import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';

import { CronExpressionParser } from 'cron-parser';

import { DATA_DIR, IPC_POLL_INTERVAL, TIMEZONE } from './config.js';
import { AvailableGroup } from './container-runner.js';
import { createTask, deleteTask, getTaskById, updateTask } from './db.js';
import { isValidGroupFolder } from './group-folder.js';
import { logger } from './logger.js';
import { RegisteredGroup } from './types.js';

export interface IpcDeps {
  sendMessage: (
    jid: string,
    text: string,
    sourceGroup?: string,
  ) => Promise<void>;
  injectMessage: (
    jid: string,
    text: string,
    sourceGroup: string,
    sender?: string,
  ) => void;
  registeredGroups: () => Record<string, RegisteredGroup>;
  registerGroup: (jid: string, group: RegisteredGroup) => void;
  syncGroups: (force: boolean) => Promise<void>;
  getAvailableGroups: () => AvailableGroup[];
  writeGroupsSnapshot: (
    groupFolder: string,
    isMain: boolean,
    availableGroups: AvailableGroup[],
    registeredJids: Set<string>,
  ) => void;
}

let ipcWatcherRunning = false;

const DISCORD_GROUP_ALIASES: Record<string, string[]> = {
  nanoclaw_pd: [
    '@nanoclaw_pd',
    'nanoclaw_pd',
    '@pd',
    'pd',
    '@pm',
    'pm',
    '@피디',
    '피디',
    '@피디가재',
    '피디가재',
  ],
  nanoclaw_ai: [
    '@nanoclaw_ai',
    'nanoclaw_ai',
    '@ai',
    'ai',
    '@에이아이',
    '에이아이',
    '@AI가재',
    'AI가재',
  ],
  nanoclaw_news: [
    '@nanoclaw_news',
    'nanoclaw_news',
    '@news',
    'news',
    '@뉴스',
    '뉴스',
    '@뉴스가재',
    '뉴스가재',
  ],
  nanoclaw_engine: [
    '@nanoclaw_engine',
    'nanoclaw_engine',
    '@engine',
    'engine',
    '@엔진',
    '엔진',
    '@엔진가재',
    '엔진가재',
  ],
};

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripAddressPrefix(text: string, token: string): string {
  return text
    .replace(
      new RegExp(`^\\s*${escapeRegex(token)}(?=\\s|$|[,:-])\\s*`, 'i'),
      '',
    )
    .trimStart();
}

function resolveRelayTarget(
  sourceJid: string,
  text: string,
  sourceGroup: string,
  registeredGroups: Record<string, RegisteredGroup>,
): { targetJid: string; text: string } | null {
  const sourceRoot = getJidRoot(sourceJid);
  const candidates = Object.entries(registeredGroups)
    .filter(([jid, group]) => getJidRoot(jid) === sourceRoot)
    .filter(([, group]) => group.folder !== sourceGroup);

  for (const [targetJid, group] of candidates) {
    const aliases = DISCORD_GROUP_ALIASES[group.folder] || [group.trigger];
    for (const alias of aliases) {
      if (
        !text
          .trimStart()
          .match(new RegExp(`^${escapeRegex(alias)}(?=\\s|$|[,:-])`, 'i'))
      ) {
        continue;
      }
      const stripped = stripAddressPrefix(text, alias);
      return {
        targetJid,
        text: stripped || text,
      };
    }
  }

  return null;
}

function getJidRoot(jid: string): string {
  const separatorIndex = jid.indexOf('::');
  return separatorIndex >= 0 ? jid.slice(0, separatorIndex) : jid;
}

function findJidByFolder(
  registeredGroups: Record<string, RegisteredGroup>,
  folder: string,
): string | undefined {
  return Object.entries(registeredGroups).find(
    ([, group]) => group.folder === folder,
  )?.[0];
}

function buildWorkItemEnvelope(
  workItem: Record<string, unknown> | undefined,
): string {
  if (!workItem) return '';
  const filtered = Object.fromEntries(
    Object.entries(workItem).filter(
      ([, value]) => value !== undefined && value !== null && value !== '',
    ),
  );
  if (Object.keys(filtered).length === 0) return '';
  return [
    '[WORK_ITEM]',
    JSON.stringify(filtered, null, 2),
    '[/WORK_ITEM]',
    '',
  ].join('\n');
}

function writeStatusEvent(
  sourceGroup: string,
  event: Record<string, unknown>,
): void {
  const statusDir = path.join(DATA_DIR, 'ipc', sourceGroup, 'status-events');
  fs.mkdirSync(statusDir, { recursive: true });

  const entry = {
    ...event,
    recordedAt: new Date().toISOString(),
    sourceGroup,
  };

  fs.appendFileSync(
    path.join(statusDir, 'events.jsonl'),
    `${JSON.stringify(entry)}\n`,
  );

  const latestPath = path.join(statusDir, 'latest.json');
  let latest: Record<string, unknown> = {};
  try {
    latest = JSON.parse(fs.readFileSync(latestPath, 'utf-8')) as Record<
      string,
      unknown
    >;
  } catch {
    latest = {};
  }

  const workItemId =
    typeof event.workItemId === 'string' && event.workItemId
      ? event.workItemId
      : `__latest__:${sourceGroup}`;

  latest[workItemId] = entry;
  fs.writeFileSync(latestPath, JSON.stringify(latest, null, 2));
}

async function runGmailHelperRequest(sourceGroup: string, filePath: string) {
  const requestsDir = path.dirname(filePath);
  const responsesDir = path.join(path.dirname(requestsDir), 'responses');
  fs.mkdirSync(responsesDir, { recursive: true });

  const request = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as {
    id?: string;
    tool?: string;
    command?: string;
    args?: string[];
  };

  const responsePath = path.join(
    responsesDir,
    `${request.id || path.basename(filePath, '.json')}.json`,
  );

  if (request.tool !== 'gmail_helper' || !request.command) {
    fs.writeFileSync(
      responsePath,
      JSON.stringify(
        {
          ok: false,
          error: 'Unsupported host tool request',
        },
        null,
        2,
      ),
    );
    return;
  }

  const helperPath = path.join(
    process.cwd(),
    'groups',
    sourceGroup,
    'gmail_helper.py',
  );

  const argv = [helperPath, request.command, ...(request.args || [])];
  const result = await new Promise<{
    ok: boolean;
    stdout: string;
    stderr: string;
    exitCode: number;
    error?: string;
  }>((resolve) => {
    execFile(
      'python3',
      argv,
      { cwd: path.dirname(helperPath) },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          stdout: stdout.trim(),
          stderr: stderr.trim(),
          exitCode:
            typeof error?.code === 'number' ? error.code : error ? 1 : 0,
          error: error ? error.message : undefined,
        });
      },
    );
  });

  fs.writeFileSync(responsePath, JSON.stringify(result, null, 2));
}

async function runGmailHelperCommand(
  sourceGroup: string,
  command: string,
  args: string[],
) {
  const helperPath = path.join(
    process.cwd(),
    'groups',
    sourceGroup,
    'gmail_helper.py',
  );

  const argv = [helperPath, command, ...args];
  return await new Promise<{
    ok: boolean;
    stdout: string;
    stderr: string;
    exitCode: number;
    error?: string;
  }>((resolve) => {
    execFile(
      'python3',
      argv,
      { cwd: path.dirname(helperPath) },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          stdout: stdout.trim(),
          stderr: stderr.trim(),
          exitCode:
            typeof error?.code === 'number' ? error.code : error ? 1 : 0,
          error: error ? error.message : undefined,
        });
      },
    );
  });
}

export function startIpcWatcher(deps: IpcDeps): void {
  if (ipcWatcherRunning) {
    logger.debug('IPC watcher already running, skipping duplicate start');
    return;
  }
  ipcWatcherRunning = true;

  const ipcBaseDir = path.join(DATA_DIR, 'ipc');
  fs.mkdirSync(ipcBaseDir, { recursive: true });

  const processIpcFiles = async () => {
    // Scan all group IPC directories (identity determined by directory)
    let groupFolders: string[];
    try {
      groupFolders = fs.readdirSync(ipcBaseDir).filter((f) => {
        const stat = fs.statSync(path.join(ipcBaseDir, f));
        return stat.isDirectory() && f !== 'errors';
      });
    } catch (err) {
      logger.error({ err }, 'Error reading IPC base directory');
      setTimeout(processIpcFiles, IPC_POLL_INTERVAL);
      return;
    }

    const registeredGroups = deps.registeredGroups();

    // Build folder→isMain lookup from registered groups
    const folderIsMain = new Map<string, boolean>();
    for (const group of Object.values(registeredGroups)) {
      if (group.isMain) folderIsMain.set(group.folder, true);
    }

    for (const sourceGroup of groupFolders) {
      const isMain = folderIsMain.get(sourceGroup) === true;
      const messagesDir = path.join(ipcBaseDir, sourceGroup, 'messages');
      const tasksDir = path.join(ipcBaseDir, sourceGroup, 'tasks');

      // Process messages from this group's IPC directory
      try {
        if (fs.existsSync(messagesDir)) {
          const messageFiles = fs
            .readdirSync(messagesDir)
            .filter((f) => f.endsWith('.json'));
          for (const file of messageFiles) {
            const filePath = path.join(messagesDir, file);
            try {
              const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
              if (data.type === 'message' && data.chatJid && data.text) {
                // Authorization: verify this group can send to this chatJid
                const targetGroup = registeredGroups[data.chatJid];
                if (
                  isMain ||
                  (targetGroup && targetGroup.folder === sourceGroup)
                ) {
                  const relay = resolveRelayTarget(
                    data.chatJid,
                    data.text,
                    sourceGroup,
                    registeredGroups,
                  );
                  if (relay) {
                    const relayGroup = registeredGroups[relay.targetJid];
                    const relayText =
                      relayGroup?.requiresTrigger === false
                        ? relay.text
                        : `${relayGroup?.trigger || ''} ${relay.text}`.trim();
                    deps.injectMessage(relay.targetJid, relayText, sourceGroup);
                    logger.info(
                      {
                        sourceGroup,
                        sourceJid: data.chatJid,
                        targetJid: relay.targetJid,
                      },
                      'IPC message rerouted to internal relay',
                    );
                    fs.unlinkSync(filePath);
                    continue;
                  }
                  await deps.sendMessage(data.chatJid, data.text, sourceGroup);
                  logger.info(
                    { chatJid: data.chatJid, sourceGroup },
                    'IPC message sent',
                  );
                } else {
                  logger.warn(
                    { chatJid: data.chatJid, sourceGroup },
                    'Unauthorized IPC message attempt blocked',
                  );
                }
              }
              fs.unlinkSync(filePath);
            } catch (err) {
              logger.error(
                { file, sourceGroup, err },
                'Error processing IPC message',
              );
              const errorDir = path.join(ipcBaseDir, 'errors');
              fs.mkdirSync(errorDir, { recursive: true });
              fs.renameSync(
                filePath,
                path.join(errorDir, `${sourceGroup}-${file}`),
              );
            }
          }
        }
      } catch (err) {
        logger.error(
          { err, sourceGroup },
          'Error reading IPC messages directory',
        );
      }

      // Process tasks from this group's IPC directory
      try {
        if (fs.existsSync(tasksDir)) {
          const taskFiles = fs
            .readdirSync(tasksDir)
            .filter((f) => f.endsWith('.json'));
          for (const file of taskFiles) {
            const filePath = path.join(tasksDir, file);
            try {
              const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
              // Pass source group identity to processTaskIpc for authorization
              await processTaskIpc(data, sourceGroup, isMain, deps);
              fs.unlinkSync(filePath);
            } catch (err) {
              logger.error(
                { file, sourceGroup, err },
                'Error processing IPC task',
              );
              const errorDir = path.join(ipcBaseDir, 'errors');
              fs.mkdirSync(errorDir, { recursive: true });
              fs.renameSync(
                filePath,
                path.join(errorDir, `${sourceGroup}-${file}`),
              );
            }
          }
        }
      } catch (err) {
        logger.error({ err, sourceGroup }, 'Error reading IPC tasks directory');
      }

      // Process host tool requests from this group's IPC directory
      try {
        const hostToolRequestDirs = [
          path.join(
            process.cwd(),
            'groups',
            sourceGroup,
            '.host-tools',
            'requests',
          ),
          path.join(
            process.cwd(),
            'groups',
            sourceGroup,
            'host-tools',
            'requests',
          ),
        ];
        for (const hostToolRequestsDir of hostToolRequestDirs) {
          if (!fs.existsSync(hostToolRequestsDir)) continue;
          const requestFiles = fs
            .readdirSync(hostToolRequestsDir)
            .filter((f) => f.endsWith('.json'));
          for (const file of requestFiles) {
            const filePath = path.join(hostToolRequestsDir, file);
            try {
              await runGmailHelperRequest(sourceGroup, filePath);
              fs.unlinkSync(filePath);
            } catch (err) {
              logger.error(
                { file, sourceGroup, err, hostToolRequestsDir },
                'Error processing host tool request',
              );
            }
          }
        }
      } catch (err) {
        logger.error(
          { err, sourceGroup },
          'Error reading IPC host-tools directory',
        );
      }
    }

    setTimeout(processIpcFiles, IPC_POLL_INTERVAL);
  };

  processIpcFiles();
  logger.info('IPC watcher started (per-group namespaces)');
}

export async function processTaskIpc(
  data: {
    type: string;
    taskId?: string;
    prompt?: string;
    schedule_type?: string;
    schedule_value?: string;
    context_mode?: string;
    groupFolder?: string;
    chatJid?: string;
    targetJid?: string;
    text?: string;
    sender?: string;
    // For register_group
    jid?: string;
    name?: string;
    folder?: string;
    trigger?: string;
    requiresTrigger?: boolean;
    containerConfig?: RegisteredGroup['containerConfig'];
    command?: string;
    args?: string[];
    responsePath?: string;
  },
  sourceGroup: string, // Verified identity from IPC directory
  isMain: boolean, // Verified from directory path
  deps: IpcDeps,
): Promise<void> {
  const registeredGroups = deps.registeredGroups();

  switch (data.type) {
    case 'schedule_task':
      if (
        data.prompt &&
        data.schedule_type &&
        data.schedule_value &&
        data.targetJid
      ) {
        // Resolve the target group from JID
        const targetJid = data.targetJid as string;
        const targetGroupEntry = registeredGroups[targetJid];

        if (!targetGroupEntry) {
          logger.warn(
            { targetJid },
            'Cannot schedule task: target group not registered',
          );
          break;
        }

        const targetFolder = targetGroupEntry.folder;

        // Authorization: non-main groups can only schedule for themselves
        if (!isMain && targetFolder !== sourceGroup) {
          logger.warn(
            { sourceGroup, targetFolder },
            'Unauthorized schedule_task attempt blocked',
          );
          break;
        }

        const scheduleType = data.schedule_type as 'cron' | 'interval' | 'once';

        let nextRun: string | null = null;
        if (scheduleType === 'cron') {
          try {
            const interval = CronExpressionParser.parse(data.schedule_value, {
              tz: TIMEZONE,
            });
            nextRun = interval.next().toISOString();
          } catch {
            logger.warn(
              { scheduleValue: data.schedule_value },
              'Invalid cron expression',
            );
            break;
          }
        } else if (scheduleType === 'interval') {
          const ms = parseInt(data.schedule_value, 10);
          if (isNaN(ms) || ms <= 0) {
            logger.warn(
              { scheduleValue: data.schedule_value },
              'Invalid interval',
            );
            break;
          }
          nextRun = new Date(Date.now() + ms).toISOString();
        } else if (scheduleType === 'once') {
          const date = new Date(data.schedule_value);
          if (isNaN(date.getTime())) {
            logger.warn(
              { scheduleValue: data.schedule_value },
              'Invalid timestamp',
            );
            break;
          }
          nextRun = date.toISOString();
        }

        const taskId =
          data.taskId ||
          `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const contextMode =
          data.context_mode === 'group' || data.context_mode === 'isolated'
            ? data.context_mode
            : 'isolated';
        createTask({
          id: taskId,
          group_folder: targetFolder,
          chat_jid: targetJid,
          prompt: data.prompt,
          schedule_type: scheduleType,
          schedule_value: data.schedule_value,
          context_mode: contextMode,
          next_run: nextRun,
          status: 'active',
          created_at: new Date().toISOString(),
        });
        logger.info(
          { taskId, sourceGroup, targetFolder, contextMode },
          'Task created via IPC',
        );
      }
      break;

    case 'relay_message':
      if (!data.targetJid || !data.text) {
        logger.warn({ sourceGroup, data }, 'Invalid relay_message payload');
        break;
      }

      {
        const relayData = data as typeof data & {
          workItem?: Record<string, unknown>;
        };
        const sourceJid = findJidByFolder(registeredGroups, sourceGroup);
        const targetGroup = registeredGroups[data.targetJid];

        if (!sourceJid) {
          logger.warn(
            { sourceGroup, targetJid: data.targetJid },
            'relay_message blocked: source group is not registered',
          );
          break;
        }

        if (!targetGroup) {
          logger.warn(
            { sourceGroup, targetJid: data.targetJid },
            'relay_message blocked: target group not registered',
          );
          break;
        }

        const sameConversation =
          getJidRoot(sourceJid) === getJidRoot(data.targetJid);
        const isAuthorized =
          isMain || (sameConversation && targetGroup.folder !== sourceGroup);

        if (!isAuthorized) {
          logger.warn(
            { sourceGroup, sourceJid, targetJid: data.targetJid },
            'Unauthorized relay_message attempt blocked',
          );
          break;
        }

        const relayText = `${buildWorkItemEnvelope(relayData.workItem)}${
          targetGroup.requiresTrigger === false
            ? data.text
            : `${targetGroup.trigger} ${data.text}`
        }`;

        deps.injectMessage(data.targetJid, relayText, sourceGroup, data.sender);
        logger.info(
          { sourceGroup, sourceJid, targetJid: data.targetJid },
          'IPC relay_message injected',
        );
      }
      break;

    case 'status_event':
      {
        const eventData = data as typeof data & {
          event?: Record<string, unknown>;
        };
        if (!eventData.event || typeof eventData.event !== 'object') {
          logger.warn({ sourceGroup, data }, 'Invalid status_event payload');
          break;
        }
        writeStatusEvent(sourceGroup, eventData.event);
        logger.info(
          {
            sourceGroup,
            workItemId: eventData.event.workItemId,
            state: eventData.event.state,
          },
          'Structured status event recorded via IPC',
        );
      }
      break;

    case 'pause_task':
      if (data.taskId) {
        const task = getTaskById(data.taskId);
        if (task && (isMain || task.group_folder === sourceGroup)) {
          updateTask(data.taskId, { status: 'paused' });
          logger.info(
            { taskId: data.taskId, sourceGroup },
            'Task paused via IPC',
          );
        } else {
          logger.warn(
            { taskId: data.taskId, sourceGroup },
            'Unauthorized task pause attempt',
          );
        }
      }
      break;

    case 'resume_task':
      if (data.taskId) {
        const task = getTaskById(data.taskId);
        if (task && (isMain || task.group_folder === sourceGroup)) {
          updateTask(data.taskId, { status: 'active' });
          logger.info(
            { taskId: data.taskId, sourceGroup },
            'Task resumed via IPC',
          );
        } else {
          logger.warn(
            { taskId: data.taskId, sourceGroup },
            'Unauthorized task resume attempt',
          );
        }
      }
      break;

    case 'cancel_task':
      if (data.taskId) {
        const task = getTaskById(data.taskId);
        if (task && (isMain || task.group_folder === sourceGroup)) {
          deleteTask(data.taskId);
          logger.info(
            { taskId: data.taskId, sourceGroup },
            'Task cancelled via IPC',
          );
        } else {
          logger.warn(
            { taskId: data.taskId, sourceGroup },
            'Unauthorized task cancel attempt',
          );
        }
      }
      break;

    case 'gmail_helper_request':
      if (!data.command || !data.responsePath) {
        logger.warn(
          { sourceGroup, data },
          'Invalid gmail_helper_request payload',
        );
        break;
      }

      {
        const result = await runGmailHelperCommand(
          sourceGroup,
          data.command,
          data.args || [],
        );
        fs.mkdirSync(path.dirname(data.responsePath), { recursive: true });
        fs.writeFileSync(data.responsePath, JSON.stringify(result, null, 2));
        logger.info(
          { sourceGroup, command: data.command, exitCode: result.exitCode },
          'Gmail helper request processed via IPC task',
        );
      }
      break;

    case 'update_task':
      if (data.taskId) {
        const task = getTaskById(data.taskId);
        if (!task) {
          logger.warn(
            { taskId: data.taskId, sourceGroup },
            'Task not found for update',
          );
          break;
        }
        if (!isMain && task.group_folder !== sourceGroup) {
          logger.warn(
            { taskId: data.taskId, sourceGroup },
            'Unauthorized task update attempt',
          );
          break;
        }

        const updates: Parameters<typeof updateTask>[1] = {};
        if (data.prompt !== undefined) updates.prompt = data.prompt;
        if (data.schedule_type !== undefined)
          updates.schedule_type = data.schedule_type as
            | 'cron'
            | 'interval'
            | 'once';
        if (data.schedule_value !== undefined)
          updates.schedule_value = data.schedule_value;

        // Recompute next_run if schedule changed
        if (data.schedule_type || data.schedule_value) {
          const updatedTask = {
            ...task,
            ...updates,
          };
          if (updatedTask.schedule_type === 'cron') {
            try {
              const interval = CronExpressionParser.parse(
                updatedTask.schedule_value,
                { tz: TIMEZONE },
              );
              updates.next_run = interval.next().toISOString();
            } catch {
              logger.warn(
                { taskId: data.taskId, value: updatedTask.schedule_value },
                'Invalid cron in task update',
              );
              break;
            }
          } else if (updatedTask.schedule_type === 'interval') {
            const ms = parseInt(updatedTask.schedule_value, 10);
            if (!isNaN(ms) && ms > 0) {
              updates.next_run = new Date(Date.now() + ms).toISOString();
            }
          }
        }

        updateTask(data.taskId, updates);
        logger.info(
          { taskId: data.taskId, sourceGroup, updates },
          'Task updated via IPC',
        );
      }
      break;

    case 'refresh_groups':
      // Only main group can request a refresh
      if (isMain) {
        logger.info(
          { sourceGroup },
          'Group metadata refresh requested via IPC',
        );
        await deps.syncGroups(true);
        // Write updated snapshot immediately
        const availableGroups = deps.getAvailableGroups();
        deps.writeGroupsSnapshot(
          sourceGroup,
          true,
          availableGroups,
          new Set(Object.keys(registeredGroups)),
        );
      } else {
        logger.warn(
          { sourceGroup },
          'Unauthorized refresh_groups attempt blocked',
        );
      }
      break;

    case 'register_group':
      // Only main group can register new groups
      if (!isMain) {
        logger.warn(
          { sourceGroup },
          'Unauthorized register_group attempt blocked',
        );
        break;
      }
      if (data.jid && data.name && data.folder && data.trigger) {
        if (!isValidGroupFolder(data.folder)) {
          logger.warn(
            { sourceGroup, folder: data.folder },
            'Invalid register_group request - unsafe folder name',
          );
          break;
        }
        // Defense in depth: agent cannot set isMain via IPC
        deps.registerGroup(data.jid, {
          name: data.name,
          folder: data.folder,
          trigger: data.trigger,
          added_at: new Date().toISOString(),
          containerConfig: data.containerConfig,
          requiresTrigger: data.requiresTrigger,
        });
      } else {
        logger.warn(
          { data },
          'Invalid register_group request - missing required fields',
        );
      }
      break;

    default:
      logger.warn({ type: data.type }, 'Unknown IPC task type');
  }
}
