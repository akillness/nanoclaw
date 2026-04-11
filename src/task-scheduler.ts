import { ChildProcess } from 'child_process';
import { CronExpressionParser } from 'cron-parser';
import fs from 'fs';

import { ASSISTANT_NAME, SCHEDULER_POLL_INTERVAL, TIMEZONE } from './config.js';
import {
  ContainerOutput,
  runContainerAgent,
  writeTasksSnapshot,
} from './container-runner.js';
import {
  deleteSession,
  getAllTasks,
  getDueTasks,
  getRouterState,
  getTaskById,
  logTaskRun,
  setSession,
  updateTask,
  updateTaskAfterRun,
} from './db.js';
import { GroupQueue } from './group-queue.js';
import { resolveGroupFolderPath } from './group-folder.js';
import { logger } from './logger.js';
import { getGroupSessionKey, shouldReuseSession } from './session-routing.js';
import { RegisteredGroup, ScheduledTask } from './types.js';

const inFlightTaskIds = new Set<string>();

/**
 * Compute the next run time for a recurring task, anchored to the
 * task's scheduled time rather than Date.now() to prevent cumulative
 * drift on interval-based tasks.
 *
 * Co-authored-by: @community-pr-601
 */
export function computeNextRun(task: ScheduledTask): string | null {
  if (task.schedule_type === 'once') return null;

  const now = Date.now();

  if (task.schedule_type === 'cron') {
    const interval = CronExpressionParser.parse(task.schedule_value, {
      tz: TIMEZONE,
    });
    return interval.next().toISOString();
  }

  if (task.schedule_type === 'interval') {
    const ms = parseInt(task.schedule_value, 10);
    if (!ms || ms <= 0) {
      // Guard against malformed interval that would cause an infinite loop
      logger.warn(
        { taskId: task.id, value: task.schedule_value },
        'Invalid interval value',
      );
      return new Date(now + 60_000).toISOString();
    }
    // Anchor to the scheduled time, not now, to prevent drift.
    // Skip past any missed intervals so we always land in the future.
    let next = new Date(task.next_run!).getTime() + ms;
    while (next <= now) {
      next += ms;
    }
    return new Date(next).toISOString();
  }

  return null;
}

export function normalizeRecurringTaskSchedules(): {
  normalized: number;
  pausedLegacyOnce: number;
} {
  const now = Date.now();
  let pausedLegacyOnce = 0;

  for (const task of getAllTasks()) {
    if (task.status !== 'active' || !task.next_run) continue;

    const nextRunTime = new Date(task.next_run).getTime();
    if (!Number.isFinite(nextRunTime) || nextRunTime > now) continue;

    if (task.schedule_type === 'once') {
      if (now - nextRunTime > 6 * 60 * 60 * 1000) {
        updateTask(task.id, { status: 'paused' });
        pausedLegacyOnce += 1;
      }
    }
  }

  // Intentionally do NOT advance overdue recurring tasks here.
  // If we rewrite cron/interval next_run before the main loop claims them,
  // they silently skip execution after downtime or scheduler lag.
  // The scheduler loop should enqueue the due run first, then reserve the
  // following slot once the task is claimed.
  return { normalized: 0, pausedLegacyOnce };
}

export interface SchedulerDependencies {
  registeredGroups: () => Record<string, RegisteredGroup>;
  getSessions: () => Record<string, string>;
  queue: GroupQueue;
  onProcess: (
    groupJid: string,
    proc: ChildProcess,
    containerName: string,
    groupFolder: string,
  ) => void;
  sendMessage: (jid: string, text: string) => Promise<void>;
}

function getTaskQueueKey(groupFolder: string): string {
  return `__task__:${groupFolder}`;
}

function refreshTasksSnapshots(deps: SchedulerDependencies): void {
  const tasks = getAllTasks();
  const groups = Object.values(deps.registeredGroups());

  for (const group of groups) {
    const isMain = group.isMain === true;
    writeTasksSnapshot(
      group.folder,
      isMain,
      tasks.map((t) => ({
        id: t.id,
        groupFolder: t.group_folder,
        prompt: t.prompt,
        schedule_type: t.schedule_type,
        schedule_value: t.schedule_value,
        status: t.status,
        next_run: t.next_run,
      })),
    );
  }
}

function isClaudeMissingSessionText(text: string | undefined): boolean {
  if (!text) return false;
  return text.toLowerCase().includes('no conversation found with session id');
}

async function runTask(
  task: ScheduledTask,
  deps: SchedulerDependencies,
): Promise<void> {
  const startTime = Date.now();
  let groupDir: string;
  try {
    groupDir = resolveGroupFolderPath(task.group_folder);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    // Stop retry churn for malformed legacy rows.
    updateTask(task.id, { status: 'paused' });
    logger.error(
      { taskId: task.id, groupFolder: task.group_folder, error },
      'Task has invalid group folder',
    );
    logTaskRun({
      task_id: task.id,
      run_at: new Date().toISOString(),
      duration_ms: Date.now() - startTime,
      status: 'error',
      result: null,
      error,
    });
    return;
  }
  fs.mkdirSync(groupDir, { recursive: true });

  logger.info(
    { taskId: task.id, group: task.group_folder },
    'Running scheduled task',
  );

  const groups = deps.registeredGroups();
  const group = Object.values(groups).find(
    (g) => g.folder === task.group_folder,
  );

  if (!group) {
    logger.error(
      { taskId: task.id, groupFolder: task.group_folder },
      'Group not found for task',
    );
    logTaskRun({
      task_id: task.id,
      run_at: new Date().toISOString(),
      duration_ms: Date.now() - startTime,
      status: 'error',
      result: null,
      error: `Group not found: ${task.group_folder}`,
    });
    return;
  }

  // Update tasks snapshot for container to read (filtered by group)
  const isMain = group.isMain === true;
  const tasks = getAllTasks();
  writeTasksSnapshot(
    task.group_folder,
    isMain,
    tasks.map((t) => ({
      id: t.id,
      groupFolder: t.group_folder,
      prompt: t.prompt,
      schedule_type: t.schedule_type,
      schedule_value: t.schedule_value,
      status: t.status,
      next_run: t.next_run,
    })),
  );

  let result: string | null = null;
  let error: string | null = null;

  // For group context mode, use the group's current session, including any
  // active Claude auth slot for sticky-failover groups like nanoclaw_pd.
  const sessions = deps.getSessions();
  const sessionKey =
    task.context_mode === 'group'
      ? getGroupSessionKey(
          group,
          group.containerConfig?.provider === 'codex' ? 'codex' : 'claude',
          getRouterState,
        )
      : undefined;
  const provider =
    group.containerConfig?.provider === 'codex' ? 'codex' : 'claude';
  const reuseSession =
    task.context_mode === 'group' ? shouldReuseSession(group, provider) : false;
  const sessionId =
    sessionKey && reuseSession ? sessions[sessionKey] : undefined;
  const taskQueueKey = getTaskQueueKey(task.group_folder);

  // After the task produces a result, close the container promptly.
  // Tasks are single-turn — no need to wait IDLE_TIMEOUT (30 min) for the
  // query loop to time out. A short delay handles any final MCP calls.
  const TASK_CLOSE_DELAY_MS = 10000;
  let closeTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleClose = () => {
    if (closeTimer) return; // already scheduled
    closeTimer = setTimeout(() => {
      logger.debug({ taskId: task.id }, 'Closing task container after result');
      deps.queue.closeStdin(taskQueueKey);
    }, TASK_CLOSE_DELAY_MS);
  };

  try {
    const executeAttempt = async (currentSessionId?: string) =>
      runContainerAgent(
        group,
        {
          prompt: task.prompt,
          sessionId: currentSessionId,
          groupFolder: task.group_folder,
          chatJid: task.chat_jid,
          isMain,
          isScheduledTask: true,
          assistantName: ASSISTANT_NAME,
        },
        (proc, containerName) =>
          deps.onProcess(taskQueueKey, proc, containerName, task.group_folder),
        async (streamedOutput: ContainerOutput) => {
          if (streamedOutput.result) {
            result = streamedOutput.result;
            // Forward result to user (sendMessage handles formatting)
            await deps.sendMessage(task.chat_jid, streamedOutput.result);
            scheduleClose();
          }
          if (streamedOutput.status === 'success') {
            deps.queue.notifyIdle(taskQueueKey);
            scheduleClose(); // Close promptly even when result is null (e.g. IPC-only tasks)
          }
          if (streamedOutput.status === 'error') {
            error = streamedOutput.error || 'Unknown error';
          }
        },
      );

    let output = await executeAttempt(sessionId);

    if (
      sessionId &&
      provider === 'claude' &&
      output.status === 'error' &&
      isClaudeMissingSessionText(output.error)
    ) {
      logger.warn(
        { taskId: task.id, sessionKey },
        'Scheduled task hit invalid Claude session, resetting and retrying fresh thread',
      );
      if (sessionKey) {
        delete sessions[sessionKey];
        deleteSession(sessionKey);
      }
      output = await executeAttempt(undefined);
    }

    if (closeTimer) clearTimeout(closeTimer);

    if (output.newSessionId && sessionKey && reuseSession) {
      sessions[sessionKey] = output.newSessionId;
      setSession(sessionKey, output.newSessionId);
    }

    if (output.status === 'error') {
      error = output.error || 'Unknown error';
    } else if (output.result) {
      // Result was already forwarded to the user via the streaming callback above
      result = output.result;
    }

    logger.info(
      { taskId: task.id, durationMs: Date.now() - startTime },
      'Task completed',
    );
  } catch (err) {
    if (closeTimer) clearTimeout(closeTimer);
    error = err instanceof Error ? err.message : String(err);
    logger.error({ taskId: task.id, error }, 'Task failed');
  }

  const durationMs = Date.now() - startTime;

  logTaskRun({
    task_id: task.id,
    run_at: new Date().toISOString(),
    duration_ms: durationMs,
    status: error ? 'error' : 'success',
    result,
    error,
  });

  const nextRun = computeNextRun(task);
  const resultSummary = error
    ? `Error: ${error}`
    : result
      ? result.slice(0, 200)
      : 'Completed';
  updateTaskAfterRun(task.id, nextRun, resultSummary);
  refreshTasksSnapshots(deps);
}

let schedulerRunning = false;

export function startSchedulerLoop(deps: SchedulerDependencies): void {
  if (schedulerRunning) {
    logger.debug('Scheduler loop already running, skipping duplicate start');
    return;
  }
  schedulerRunning = true;
  logger.info('Scheduler loop started');
  const normalization = normalizeRecurringTaskSchedules();
  refreshTasksSnapshots(deps);
  if (normalization.normalized > 0 || normalization.pausedLegacyOnce > 0) {
    logger.info(normalization, 'Normalized scheduled task state on startup');
  }

  const loop = async () => {
    try {
      const loopNormalization = normalizeRecurringTaskSchedules();
      if (
        loopNormalization.normalized > 0 ||
        loopNormalization.pausedLegacyOnce > 0
      ) {
        refreshTasksSnapshots(deps);
        logger.info(
          loopNormalization,
          'Normalized scheduled task state in scheduler loop',
        );
      }

      const dueTasks = getDueTasks().filter(
        (task) => !inFlightTaskIds.has(task.id),
      );
      if (dueTasks.length > 0) {
        logger.info({ count: dueTasks.length }, 'Found due tasks');
      }

      for (const task of dueTasks) {
        // Re-check task status in case it was paused/cancelled
        const currentTask = getTaskById(task.id);
        if (!currentTask || currentTask.status !== 'active') {
          continue;
        }

        inFlightTaskIds.add(currentTask.id);

        if (currentTask.schedule_type !== 'once' && currentTask.next_run) {
          const reservedNextRun = computeNextRun(currentTask);
          if (reservedNextRun && reservedNextRun !== currentTask.next_run) {
            updateTask(currentTask.id, { next_run: reservedNextRun });
            currentTask.next_run = reservedNextRun;
            refreshTasksSnapshots(deps);
          }
        }

        deps.queue.enqueueTaskOnQueue(
          getTaskQueueKey(currentTask.group_folder),
          currentTask.id,
          async () => {
            try {
              await runTask(currentTask, deps);
            } finally {
              inFlightTaskIds.delete(currentTask.id);
            }
          },
        );
      }
    } catch (err) {
      logger.error({ err }, 'Error in scheduler loop');
    }

    setTimeout(loop, SCHEDULER_POLL_INTERVAL);
  };

  loop();
}

/** @internal - for tests only. */
export function _resetSchedulerLoopForTests(): void {
  schedulerRunning = false;
}
