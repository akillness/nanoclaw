import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { _initTestDatabase, createTask, getTaskById } from './db.js';
import {
  _resetSchedulerLoopForTests,
  computeNextRun,
  normalizeRecurringTaskSchedules,
  startSchedulerLoop,
} from './task-scheduler.js';

describe('task scheduler', () => {
  beforeEach(() => {
    _initTestDatabase();
    _resetSchedulerLoopForTests();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('pauses due tasks with invalid group folders to prevent retry churn', async () => {
    createTask({
      id: 'task-invalid-folder',
      group_folder: '../../outside',
      chat_jid: 'bad@g.us',
      prompt: 'run',
      schedule_type: 'once',
      schedule_value: '2026-02-22T00:00:00.000Z',
      context_mode: 'isolated',
      next_run: new Date(Date.now() - 60_000).toISOString(),
      status: 'active',
      created_at: '2026-02-22T00:00:00.000Z',
    });

    const enqueueTask = vi.fn(
      (_groupJid: string, _taskId: string, fn: () => Promise<void>) => {
        void fn();
      },
    );

    startSchedulerLoop({
      registeredGroups: () => ({}),
      getSessions: () => ({}),
      queue: { enqueueTask, enqueueTaskOnQueue: enqueueTask } as any,
      onProcess: () => {},
      sendMessage: async () => {},
    });

    await vi.advanceTimersByTimeAsync(10);

    const task = getTaskById('task-invalid-folder');
    expect(task?.status).toBe('paused');
  });

  it('computeNextRun anchors interval tasks to scheduled time to prevent drift', () => {
    const scheduledTime = new Date(Date.now() - 2000).toISOString(); // 2s ago
    const task = {
      id: 'drift-test',
      group_folder: 'test',
      chat_jid: 'test@g.us',
      prompt: 'test',
      schedule_type: 'interval' as const,
      schedule_value: '60000', // 1 minute
      context_mode: 'isolated' as const,
      next_run: scheduledTime,
      last_run: null,
      last_result: null,
      status: 'active' as const,
      created_at: '2026-01-01T00:00:00.000Z',
    };

    const nextRun = computeNextRun(task);
    expect(nextRun).not.toBeNull();

    // Should be anchored to scheduledTime + 60s, NOT Date.now() + 60s
    const expected = new Date(scheduledTime).getTime() + 60000;
    expect(new Date(nextRun!).getTime()).toBe(expected);
  });

  it('computeNextRun returns null for once-tasks', () => {
    const task = {
      id: 'once-test',
      group_folder: 'test',
      chat_jid: 'test@g.us',
      prompt: 'test',
      schedule_type: 'once' as const,
      schedule_value: '2026-01-01T00:00:00.000Z',
      context_mode: 'isolated' as const,
      next_run: new Date(Date.now() - 1000).toISOString(),
      last_run: null,
      last_result: null,
      status: 'active' as const,
      created_at: '2026-01-01T00:00:00.000Z',
    };

    expect(computeNextRun(task)).toBeNull();
  });

  it('computeNextRun skips missed intervals without infinite loop', () => {
    // Task was due 10 intervals ago (missed)
    const ms = 60000;
    const missedBy = ms * 10;
    const scheduledTime = new Date(Date.now() - missedBy).toISOString();

    const task = {
      id: 'skip-test',
      group_folder: 'test',
      chat_jid: 'test@g.us',
      prompt: 'test',
      schedule_type: 'interval' as const,
      schedule_value: String(ms),
      context_mode: 'isolated' as const,
      next_run: scheduledTime,
      last_run: null,
      last_result: null,
      status: 'active' as const,
      created_at: '2026-01-01T00:00:00.000Z',
    };

    const nextRun = computeNextRun(task);
    expect(nextRun).not.toBeNull();
    // Must be in the future
    expect(new Date(nextRun!).getTime()).toBeGreaterThan(Date.now());
    // Must be aligned to the original schedule grid
    const offset =
      (new Date(nextRun!).getTime() - new Date(scheduledTime).getTime()) % ms;
    expect(offset).toBe(0);
  });

  it('does not skip overdue recurring tasks during normalization', () => {
    createTask({
      id: 'stale-cron',
      group_folder: 'test',
      chat_jid: 'test@g.us',
      prompt: 'test',
      schedule_type: 'cron',
      schedule_value: '*/10 * * * *',
      context_mode: 'isolated',
      next_run: '2026-03-21T00:00:00.000Z',
      status: 'active',
      created_at: '2026-03-21T00:00:00.000Z',
    });

    const originalNextRun = getTaskById('stale-cron')!.next_run;
    const result = normalizeRecurringTaskSchedules();

    expect(result.normalized).toBe(0);
    expect(getTaskById('stale-cron')!.next_run).toBe(originalNextRun);
    expect(getTaskById('stale-cron')!.status).toBe('active');
  });

  it('enqueues overdue cron tasks instead of normalizing them away', async () => {
    createTask({
      id: 'overdue-cron',
      group_folder: 'nanoclaw_pd',
      chat_jid: 'dc:test::nanoclaw_pd',
      prompt: 'run overdue cron',
      schedule_type: 'cron',
      schedule_value: '*/10 * * * *',
      context_mode: 'isolated',
      next_run: new Date(Date.now() - 60_000).toISOString(),
      status: 'active',
      created_at: '2026-03-21T00:00:00.000Z',
    });

    const queue = {
      enqueueTaskOnQueue: vi.fn(
        (_groupJid: string, _taskId: string, _fn: () => Promise<void>) => {},
      ),
      closeStdin: vi.fn(),
      notifyIdle: vi.fn(),
    } as any;

    startSchedulerLoop({
      registeredGroups: () => ({
        'dc:test::nanoclaw_pd': {
          name: 'PD',
          folder: 'nanoclaw_pd',
          trigger: '@nanoclaw_pd',
          added_at: '2026-03-21T00:00:00.000Z',
        },
      }),
      getSessions: () => ({}),
      queue,
      onProcess: () => {},
      sendMessage: async () => {},
    });

    await vi.advanceTimersByTimeAsync(10);

    expect(queue.enqueueTaskOnQueue).toHaveBeenCalledTimes(1);
    expect(queue.enqueueTaskOnQueue.mock.calls[0][1]).toBe('overdue-cron');
    expect(
      new Date(getTaskById('overdue-cron')!.next_run!).getTime(),
    ).toBeGreaterThan(Date.now());
  });

  it('does not repeatedly enqueue a recurring task while it is already in flight', async () => {
    createTask({
      id: 'once-in-flight',
      group_folder: 'nanoclaw_pd',
      chat_jid: 'dc:test::nanoclaw_pd',
      prompt: 'run',
      schedule_type: 'once',
      schedule_value: '2026-03-21T00:00:00.000Z',
      context_mode: 'isolated',
      next_run: new Date(Date.now() - 1_000).toISOString(),
      status: 'active',
      created_at: '2026-03-21T00:00:00.000Z',
    });

    const queue = {
      enqueueTaskOnQueue: vi.fn(
        (_groupJid: string, _taskId: string, _fn: () => Promise<void>) => {},
      ),
      closeStdin: vi.fn(),
      notifyIdle: vi.fn(),
    } as any;

    startSchedulerLoop({
      registeredGroups: () => ({
        'dc:test::nanoclaw_pd': {
          name: 'PD',
          folder: 'nanoclaw_pd',
          trigger: '@nanoclaw_pd',
          added_at: '2026-03-21T00:00:00.000Z',
        },
      }),
      getSessions: () => ({}),
      queue,
      onProcess: () => {},
      sendMessage: async () => {},
    });

    await vi.advanceTimersByTimeAsync(10);
    expect(queue.enqueueTaskOnQueue).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(queue.enqueueTaskOnQueue).toHaveBeenCalledTimes(1);
  });
});
