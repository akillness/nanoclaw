import fs from 'fs';
import path from 'path';

import {
  ASSISTANT_NAME,
  CREDENTIAL_PROXY_PORT,
  IDLE_TIMEOUT,
  POLL_INTERVAL,
  TIMEZONE,
} from './config.js';
import { startCredentialProxy } from './credential-proxy.js';
import './channels/index.js';
import {
  getChannelFactory,
  getRegisteredChannelNames,
} from './channels/registry.js';
import {
  ContainerOutput,
  runContainerAgent,
  writeGroupsSnapshot,
  writeTasksSnapshot,
} from './container-runner.js';
import {
  cleanupOrphans,
  ensureContainerRuntimeRunning,
  PROXY_BIND_HOST,
} from './container-runtime.js';
import {
  deleteSession,
  getAllChats,
  getAllRegisteredGroups,
  getAllSessions,
  getAllTasks,
  getMessagesSince,
  getNewMessages,
  getRegisteredGroup,
  getRouterState,
  initDatabase,
  setRegisteredGroup,
  setRouterState,
  setSession,
  storeChatMetadata,
  storeMessage,
} from './db.js';
import { GroupQueue } from './group-queue.js';
import { resolveGroupFolderPath } from './group-folder.js';
import { startIpcWatcher } from './ipc.js';
import { findChannel, formatMessages, formatOutbound } from './router.js';
import {
  restoreRemoteControl,
  startRemoteControl,
  stopRemoteControl,
} from './remote-control.js';
import {
  getActiveClaudeAuthSlot,
  getClaudeAuthSlots,
  getClaudeAuthStrategy,
  getClaudeSessionKey,
  getClaudeSlotRouterKey,
  shouldReuseSession,
} from './session-routing.js';
import {
  isSenderAllowed,
  isTriggerAllowed,
  loadSenderAllowlist,
  shouldDropMessage,
} from './sender-allowlist.js';
import { startSchedulerLoop } from './task-scheduler.js';
import { Channel, NewMessage, RegisteredGroup } from './types.js';
import { logger } from './logger.js';
import {
  extractMeetingMinutesCommandInput,
  generateMeetingMinutesArtifact,
} from './meeting-minutes.js';

// Re-export for backwards compatibility during refactor
export { escapeXml, formatMessages } from './router.js';

let lastTimestamp = '';
let sessions: Record<string, string> = {};
let registeredGroups: Record<string, RegisteredGroup> = {};
let lastAgentTimestamp: Record<string, string> = {};
let messageLoopRunning = false;
const PROGRESS_STATUS_KEY = 'agent-progress';

const channels: Channel[] = [];
const queue = new GroupQueue();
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

function getJidRoot(jid: string): string {
  const separatorIndex = jid.indexOf('::');
  return separatorIndex >= 0 ? jid.slice(0, separatorIndex) : jid;
}

function stripAddressPrefix(text: string, token: string): string {
  return text
    .replace(
      new RegExp(`^\\s*${escapeRegex(token)}(?=\\s|$|[,:-])\\s*`, 'i'),
      '',
    )
    .trimStart();
}

function extractMeetingMinutesRequest(
  group: RegisteredGroup,
  messages: NewMessage[],
): string | null {
  const contents = messages.map((message) =>
    stripAddressPrefix(message.content, group.trigger),
  );
  return extractMeetingMinutesCommandInput(contents);
}

function resolveRelayTargetFromText(
  sourceJid: string,
  text: string,
  sourceGroup?: string,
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

function getGroupTriggerPattern(group: RegisteredGroup): RegExp {
  return new RegExp(`^${escapeRegex(group.trigger)}\\b`, 'i');
}

function setActiveClaudeAuthSlot(group: RegisteredGroup, slot: string): void {
  setRouterState(getClaudeSlotRouterKey(group.folder), slot);
}

function getNextClaudeAuthSlot(
  group: RegisteredGroup,
  currentSlot: string | undefined,
  attemptedSlots: Set<string>,
): string | undefined {
  const slots = getClaudeAuthSlots(group);
  if (slots.length < 2 || getClaudeAuthStrategy(group) !== 'sticky-failover') {
    return undefined;
  }

  const currentIndex =
    currentSlot != null ? Math.max(slots.indexOf(currentSlot), 0) : 0;
  for (let i = 1; i <= slots.length; i += 1) {
    const candidate = slots[(currentIndex + i) % slots.length];
    if (!attemptedSlots.has(candidate)) return candidate;
  }
  return undefined;
}

function isClaudeFailoverText(text: string | undefined): boolean {
  if (!text) return false;
  const normalized = text.toLowerCase();
  return (
    normalized.includes("you've hit your limit") ||
    normalized.includes('rate limit') ||
    normalized.includes('429') ||
    normalized.includes('invalid api key') ||
    normalized.includes('authentication_error') ||
    normalized.includes('unauthorized') ||
    normalized.includes('forbidden') ||
    normalized.includes('oauth')
  );
}

function shouldFailoverClaudeOutput(output: ContainerOutput): boolean {
  return (
    isClaudeFailoverText(output.error) ||
    isClaudeFailoverText(
      typeof output.result === 'string' ? output.result : undefined,
    )
  );
}

function isClaudeMissingSessionText(text: string | undefined): boolean {
  if (!text) return false;
  const normalized = text.toLowerCase();
  return normalized.includes('no conversation found with session id');
}

function isCodexContextOverflowText(text: string | undefined): boolean {
  if (!text) return false;
  const normalized = text.toLowerCase();
  return (
    normalized.includes('context window exceeded') ||
    normalized.includes("ran out of room in the model's context window") ||
    normalized.includes('start a new thread')
  );
}

function getFallbackGroup(group: RegisteredGroup): RegisteredGroup | undefined {
  const config = group.containerConfig;
  const fallbackProvider = config?.fallbackProvider;
  if (!fallbackProvider) return undefined;

  const primaryProvider = config?.provider === 'codex' ? 'codex' : 'claude';
  const fallbackModel = config?.fallbackModel?.trim();
  if (!fallbackModel && fallbackProvider === primaryProvider) {
    return undefined;
  }

  return {
    ...group,
    containerConfig: {
      ...config,
      provider: fallbackProvider,
      model: fallbackModel || config?.model,
      fallbackProvider: undefined,
      fallbackModel: undefined,
      claudeAuthSlots:
        fallbackProvider === 'claude' ? config?.claudeAuthSlots : undefined,
      claudeAuthStrategy:
        fallbackProvider === 'claude' ? config?.claudeAuthStrategy : undefined,
    },
  };
}

function loadState(): void {
  lastTimestamp = getRouterState('last_timestamp') || '';
  const agentTs = getRouterState('last_agent_timestamp');
  try {
    lastAgentTimestamp = agentTs ? JSON.parse(agentTs) : {};
  } catch {
    logger.warn('Corrupted last_agent_timestamp in DB, resetting');
    lastAgentTimestamp = {};
  }
  sessions = getAllSessions();
  registeredGroups = getAllRegisteredGroups();
  logger.info(
    { groupCount: Object.keys(registeredGroups).length },
    'State loaded',
  );
}

function saveState(): void {
  setRouterState('last_timestamp', lastTimestamp);
  setRouterState('last_agent_timestamp', JSON.stringify(lastAgentTimestamp));
}

function registerGroup(jid: string, group: RegisteredGroup): void {
  let groupDir: string;
  try {
    groupDir = resolveGroupFolderPath(group.folder);
  } catch (err) {
    logger.warn(
      { jid, folder: group.folder, err },
      'Rejecting group registration with invalid folder',
    );
    return;
  }

  registeredGroups[jid] = group;
  setRegisteredGroup(jid, group);

  // Create group folder
  fs.mkdirSync(path.join(groupDir, 'logs'), { recursive: true });

  logger.info(
    { jid, name: group.name, folder: group.folder },
    'Group registered',
  );

  refreshGroupSnapshots();
}

/**
 * Get available groups list for the agent.
 * Returns groups ordered by most recent activity.
 */
export function getAvailableGroups(): import('./container-runner.js').AvailableGroup[] {
  const chats = getAllChats();
  const registeredJids = new Set(Object.keys(registeredGroups));

  return chats
    .filter((c) => c.jid !== '__group_sync__' && c.is_group)
    .map((c) => ({
      jid: c.jid,
      name: c.name,
      lastActivity: c.last_message_time,
      isRegistered: registeredJids.has(c.jid),
    }));
}

function refreshGroupSnapshots(): void {
  const availableGroups = getAvailableGroups();
  const registeredJids = new Set(Object.keys(registeredGroups));

  for (const group of Object.values(registeredGroups)) {
    writeGroupsSnapshot(
      group.folder,
      group.isMain === true,
      availableGroups,
      registeredJids,
    );
  }
}

/** @internal - exported for testing */
export function _setRegisteredGroups(
  groups: Record<string, RegisteredGroup>,
): void {
  registeredGroups = groups;
}

/**
 * Process all pending messages for a group.
 * Called by the GroupQueue when it's this group's turn.
 */
async function processGroupMessages(chatJid: string): Promise<boolean> {
  const group = registeredGroups[chatJid];
  if (!group) return true;
  const fallbackGroup = getFallbackGroup(group);

  const channel = findChannel(channels, chatJid);
  if (!channel) {
    logger.warn({ chatJid }, 'No channel owns JID, skipping messages');
    return true;
  }

  const isMainGroup = group.isMain === true;

  const sinceTimestamp = lastAgentTimestamp[chatJid] || '';
  const missedMessages = getMessagesSince(
    chatJid,
    sinceTimestamp,
    ASSISTANT_NAME,
  );

  if (missedMessages.length === 0) return true;

  // For non-main groups, check if trigger is required and present
  if (!isMainGroup && group.requiresTrigger !== false) {
    const allowlistCfg = loadSenderAllowlist();
    const triggerPattern = getGroupTriggerPattern(group);
    const hasTrigger = missedMessages.some(
      (m) =>
        triggerPattern.test(m.content.trim()) &&
        (m.is_from_me || isTriggerAllowed(chatJid, m.sender, allowlistCfg)),
    );
    if (!hasTrigger) return true;
  }

  const prompt = formatMessages(missedMessages, TIMEZONE);

  // Advance cursor so the piping path in startMessageLoop won't re-fetch
  // these messages. Save the old cursor so we can roll back on error.
  const previousCursor = lastAgentTimestamp[chatJid] || '';
  lastAgentTimestamp[chatJid] =
    missedMessages[missedMessages.length - 1].timestamp;
  saveState();

  logger.info(
    { group: group.name, messageCount: missedMessages.length },
    'Processing messages',
  );

  const localMeetingMinutesRequest = extractMeetingMinutesRequest(
    group,
    missedMessages,
  );
  if (localMeetingMinutesRequest !== null) {
    await channel.setTyping?.(chatJid, true);
    try {
      const artifact = generateMeetingMinutesArtifact(
        localMeetingMinutesRequest,
      );
      await channel.sendMessage(
        chatJid,
        `${artifact.markdown}\n저장 경로: ${artifact.filePath}\n처리 시간: ${artifact.durationMs}ms`,
      );
      logger.info(
        {
          group: group.name,
          chatJid,
          filePath: artifact.filePath,
          durationMs: artifact.durationMs,
        },
        'Handled meeting minutes request locally',
      );
      return true;
    } catch (err) {
      await channel.setTyping?.(chatJid, false);
      lastAgentTimestamp[chatJid] = previousCursor;
      saveState();
      logger.error(
        { group: group.name, chatJid, err },
        'Local meeting minutes generation failed',
      );
      return false;
    } finally {
      await channel.setTyping?.(chatJid, false);
    }
  }

  const startedAt = Date.now();
  let statusMessageCount = 0;
  let progressStatusFinalized = false;

  // Track idle timer for closing stdin when agent is idle
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let progressTimeout: ReturnType<typeof setTimeout> | null = null;
  let progressInterval: ReturnType<typeof setTimeout> | null = null;

  const upsertProgressStatus = async (text: string) => {
    if (channel.upsertStatusMessage) {
      await channel.upsertStatusMessage(chatJid, PROGRESS_STATUS_KEY, text);
      return;
    }
    await channel.sendMessage(chatJid, text);
  };

  const finalizeProgressStatus = async (
    text: string,
    createIfMissing = false,
  ) => {
    if (progressStatusFinalized) return;
    progressStatusFinalized = true;
    if (channel.finalizeStatusMessage && !createIfMissing) {
      await channel.finalizeStatusMessage(chatJid, PROGRESS_STATUS_KEY, text);
      return;
    }
    if (channel.upsertStatusMessage) {
      await channel.upsertStatusMessage(chatJid, PROGRESS_STATUS_KEY, text);
      return;
    }
    await channel.sendMessage(chatJid, text);
  };

  const sendProgressUpdate = async () => {
    if (outputSentToUser || hadError) return;
    const elapsedSeconds = Math.max(
      1,
      Math.round((Date.now() - startedAt) / 1000),
    );
    const text =
      statusMessageCount === 0
        ? `작업 접수됨. 현재 처리 중입니다. (${elapsedSeconds}s)`
        : `아직 작업 중입니다. 진행 시간: ${elapsedSeconds}s`;
    statusMessageCount += 1;
    await upsertProgressStatus(text);
  };

  const stopProgressUpdates = () => {
    if (progressTimeout) clearTimeout(progressTimeout);
    if (progressInterval) clearInterval(progressInterval);
  };

  const startProgressUpdates = () => {
    progressTimeout = setTimeout(() => {
      void sendProgressUpdate();
      progressInterval = setInterval(() => {
        void sendProgressUpdate();
      }, 30000);
    }, 8000);
  };

  const resetIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      logger.debug(
        { group: group.name },
        'Idle timeout, closing container stdin',
      );
      queue.closeStdin(chatJid);
    }, IDLE_TIMEOUT);
  };

  const withVisibleResponseContract = (basePrompt: string) => {
    const contract = `

[RESPONSE CONTRACT]
- 작업을 끝냈거나 부분 완료했다면 사용자에게 보낼 한국어 본문을 반드시 남길 것
- 최소 포함 항목: current state, blocker(if any), next owner or next action
- <internal> 블록만 출력하고 종료하지 말 것
- empty success로 끝내지 말 것`;

    if (basePrompt.includes('[RESPONSE CONTRACT]')) {
      return basePrompt;
    }

    return `${basePrompt.trim()}\n${contract}`;
  };

  await channel.setTyping?.(chatJid, true);
  let hadError = false;
  let outputSentToUser = false;
  startProgressUpdates();

  const output = await runAgent(
    group,
    withVisibleResponseContract(prompt),
    chatJid,
    async (result) => {
      // Streaming output callback — called for each agent result
      if (result.result) {
        const raw =
          typeof result.result === 'string'
            ? result.result
            : JSON.stringify(result.result);
        // Strip <internal>...</internal> blocks — agent uses these for internal reasoning
        const text = raw.replace(/<internal>[\s\S]*?<\/internal>/g, '').trim();
        logger.info(
          { group: group.name },
          `Agent output: ${raw.slice(0, 200)}`,
        );
        if (text) {
          stopProgressUpdates();
          await finalizeProgressStatus('작업 완료. 최종 응답을 전송했습니다.');
          await channel.sendMessage(chatJid, text);
          outputSentToUser = true;
        }
        // Only reset idle timer on actual results, not session-update markers (result: null)
        resetIdleTimer();
      }

      if (result.status === 'success' && !result.result) {
        stopProgressUpdates();
        if (fallbackGroup) {
          await upsertProgressStatus(
            '주 응답 경로에서 본문이 없어 대체 모델로 이어서 처리 중입니다.',
          );
        } else {
          await finalizeProgressStatus(
            '작업 완료. 사용자에게 전송할 본문 없이 세션만 갱신되었습니다.',
            true,
          );
        }
        queue.closeStdin(chatJid);
      }

      if (result.status === 'success') {
        queue.notifyIdle(chatJid);
      }

      if (result.status === 'error') {
        hadError = true;
      }
    },
  );

  await channel.setTyping?.(chatJid, false);
  if (idleTimer) clearTimeout(idleTimer);
  stopProgressUpdates();

  if (output === 'success' && !outputSentToUser && !hadError) {
    if (fallbackGroup) {
      logger.warn(
        {
          group: group.name,
          fallbackProvider: fallbackGroup.containerConfig?.provider,
          fallbackModel: fallbackGroup.containerConfig?.model,
        },
        'Primary provider completed without user-visible output, invoking fallback provider',
      );
      await upsertProgressStatus(
        `주 응답 경로에서 본문이 없어 대체 모델(${fallbackGroup.containerConfig?.provider}:${fallbackGroup.containerConfig?.model || 'default'})로 재시도 중입니다.`,
      );
      await channel.setTyping?.(chatJid, true);
      startProgressUpdates();

      const fallbackOutput = await runAgent(
        fallbackGroup,
        withVisibleResponseContract(prompt),
        chatJid,
        async (result) => {
          if (result.result) {
            const raw =
              typeof result.result === 'string'
                ? result.result
                : JSON.stringify(result.result);
            const text = raw
              .replace(/<internal>[\s\S]*?<\/internal>/g, '')
              .trim();
            logger.info(
              { group: fallbackGroup.name },
              `Fallback agent output: ${raw.slice(0, 200)}`,
            );
            if (text) {
              stopProgressUpdates();
              await finalizeProgressStatus(
                '작업 완료. 최종 응답을 전송했습니다.',
              );
              await channel.sendMessage(chatJid, text);
              outputSentToUser = true;
            }
            resetIdleTimer();
          }

          if (result.status === 'success' && !result.result) {
            stopProgressUpdates();
            queue.closeStdin(chatJid);
          }

          if (result.status === 'success') {
            queue.notifyIdle(chatJid);
          }

          if (result.status === 'error') {
            hadError = true;
          }
        },
      );

      await channel.setTyping?.(chatJid, false);
      if (idleTimer) clearTimeout(idleTimer);
      stopProgressUpdates();

      if (fallbackOutput === 'success' && !outputSentToUser && !hadError) {
        logger.warn(
          {
            group: group.name,
            chatJid,
            fallbackProvider: fallbackGroup.containerConfig?.provider,
          },
          'Fallback provider completed without user-visible output',
        );
        await finalizeProgressStatus(
          '작업 완료. 본문이 비어 있어 안내 메시지를 전송했습니다.',
        );
        await channel.sendMessage(
          chatJid,
          '주 응답 경로와 대체 모델 모두 작업은 끝냈지만 사용자에게 보낼 본문 생성에 실패했습니다. 원인은 요청이 모호해서라기보다 응답 본문이 비어 종료된 것이며, 현재 상태·blocker·next step을 강제하는 복구 규칙이 필요합니다.',
        );
        outputSentToUser = true;
        return true;
      }

      if (fallbackOutput === 'error' || hadError) {
        await finalizeProgressStatus(
          '작업 실패. 재시도하거나 로그를 확인해 주세요.',
        );
        if (outputSentToUser) {
          logger.warn(
            { group: group.name },
            'Fallback agent error after output was sent, skipping cursor rollback to prevent duplicates',
          );
          return true;
        }
        lastAgentTimestamp[chatJid] = previousCursor;
        saveState();
        logger.warn(
          {
            group: group.name,
            fallbackProvider: fallbackGroup.containerConfig?.provider,
          },
          'Fallback provider error, rolled back message cursor for retry',
        );
        return false;
      }

      return true;
    }

    logger.warn(
      { group: group.name, chatJid },
      'Agent completed without user-visible output',
    );
    await finalizeProgressStatus(
      '작업 완료. 본문이 비어 있어 안내 메시지를 전송했습니다.',
    );
    await channel.sendMessage(
      chatJid,
      '작업은 완료됐지만 사용자에게 보낼 본문 생성에 실패했습니다. 새 세션 재시도까지 했지만 visible response가 비어 있었고, 현재는 응답 계약을 더 강하게 적용해 복구가 필요합니다.',
    );
    outputSentToUser = true;
  }

  if (output === 'error' || hadError) {
    await finalizeProgressStatus(
      '작업 실패. 재시도하거나 로그를 확인해 주세요.',
    );
    // If we already sent output to the user, don't roll back the cursor —
    // the user got their response and re-processing would send duplicates.
    if (outputSentToUser) {
      logger.warn(
        { group: group.name },
        'Agent error after output was sent, skipping cursor rollback to prevent duplicates',
      );
      return true;
    }
    // Roll back cursor so retries can re-process these messages
    lastAgentTimestamp[chatJid] = previousCursor;
    saveState();
    logger.warn(
      { group: group.name },
      'Agent error, rolled back message cursor for retry',
    );
    return false;
  }

  return true;
}

async function runAgent(
  group: RegisteredGroup,
  prompt: string,
  chatJid: string,
  onOutput?: (output: ContainerOutput) => Promise<void>,
): Promise<'success' | 'error'> {
  const isMain = group.isMain === true;
  const provider =
    group.containerConfig?.provider === 'codex' ? 'codex' : 'claude';
  const initialSlot =
    provider === 'claude'
      ? getActiveClaudeAuthSlot(group, getRouterState)
      : undefined;
  const attemptedSlots = new Set<string>();

  // Update tasks snapshot for container to read (filtered by group)
  const tasks = getAllTasks();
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

  // Update available groups snapshot (main group only can see all groups)
  const availableGroups = getAvailableGroups();
  writeGroupsSnapshot(
    group.folder,
    isMain,
    availableGroups,
    new Set(Object.keys(registeredGroups)),
  );

  const executeAttempt = async (
    claudeAuthSlot?: string,
  ): Promise<{ status: 'success' | 'error'; failoverTriggered: boolean }> => {
    const sessionKey =
      provider === 'claude'
        ? getClaudeSessionKey(group.folder, claudeAuthSlot)
        : group.folder;
    const reuseSession = shouldReuseSession(group, provider);
    const sessionId = reuseSession ? sessions[sessionKey] : undefined;
    let failoverTriggered = false;
    let codexSessionReset = false;
    let claudeSessionReset = false;
    let emittedVisibleOutput = false;
    let sawClaudeEmptySuccess = false;

    const wrappedOnOutput = onOutput
      ? async (output: ContainerOutput) => {
          if (output.newSessionId && reuseSession) {
            sessions[sessionKey] = output.newSessionId;
            setSession(sessionKey, output.newSessionId);
          }

          if (
            typeof output.result === 'string' &&
            output.result.trim().length > 0
          ) {
            emittedVisibleOutput = true;
          }

          if (
            provider === 'claude' &&
            output.status === 'success' &&
            output.result == null
          ) {
            sawClaudeEmptySuccess = true;
          }

          if (
            provider === 'claude' &&
            output.status === 'error' &&
            sawClaudeEmptySuccess &&
            isClaudeMissingSessionText(output.error)
          ) {
            return;
          }

          if (
            provider === 'claude' &&
            getClaudeAuthSlots(group).length > 1 &&
            shouldFailoverClaudeOutput(output)
          ) {
            failoverTriggered = true;
            return;
          }

          await onOutput(output);
        }
      : undefined;

    const runAttempt = (currentSessionId?: string) =>
      runContainerAgent(
        group,
        {
          prompt,
          sessionId: currentSessionId,
          groupFolder: group.folder,
          chatJid,
          isMain,
          assistantName: ASSISTANT_NAME,
          claudeAuthSlot,
        },
        (proc, containerName) =>
          queue.registerProcess(chatJid, proc, containerName, group.folder),
        wrappedOnOutput,
      );

    try {
      let output = await runAttempt(sessionId);

      if (
        provider === 'claude' &&
        sessionId &&
        output.status === 'success' &&
        output.result == null &&
        !emittedVisibleOutput
      ) {
        logger.warn(
          { group: group.name, sessionKey },
          'Claude session completed with no visible output, resetting and retrying fresh thread',
        );
        delete sessions[sessionKey];
        deleteSession(sessionKey);
        claudeSessionReset = true;
        output = await runAttempt(undefined);
      }

      if (
        provider === 'claude' &&
        sessionId &&
        output.status === 'error' &&
        isClaudeMissingSessionText(output.error)
      ) {
        logger.warn(
          { group: group.name, sessionKey },
          'Claude session became invalid, resetting and retrying fresh thread',
        );
        delete sessions[sessionKey];
        deleteSession(sessionKey);
        claudeSessionReset = true;
        output = await runAttempt(undefined);
      }

      if (
        provider === 'codex' &&
        sessionId &&
        output.status === 'error' &&
        isCodexContextOverflowText(output.error)
      ) {
        logger.warn(
          { group: group.name, sessionKey },
          'Codex session exceeded context window, resetting and retrying fresh thread',
        );
        delete sessions[sessionKey];
        deleteSession(sessionKey);
        codexSessionReset = true;
        output = await runAttempt(undefined);
      }

      if (
        provider === 'codex' &&
        sessionId &&
        output.status === 'error' &&
        output.error?.includes('Codex timed out after')
      ) {
        logger.warn(
          { group: group.name, sessionKey },
          'Codex session timed out, resetting and retrying fresh thread',
        );
        delete sessions[sessionKey];
        deleteSession(sessionKey);
        codexSessionReset = true;
        output = await runAttempt(undefined);
      }

      if (output.newSessionId && reuseSession) {
        sessions[sessionKey] = output.newSessionId;
        setSession(sessionKey, output.newSessionId);
      }

      if (
        provider === 'claude' &&
        getClaudeAuthSlots(group).length > 1 &&
        shouldFailoverClaudeOutput(output)
      ) {
        failoverTriggered = true;
      }

      if (output.status === 'error') {
        logger.error(
          {
            group: group.name,
            error: output.error,
            claudeAuthSlot,
            codexSessionReset,
            claudeSessionReset,
          },
          'Container agent error',
        );
        return { status: 'error', failoverTriggered };
      }

      if (codexSessionReset) {
        logger.info(
          { group: group.name, sessionKey, newSessionId: output.newSessionId },
          'Codex session reset recovery succeeded with fresh thread',
        );
      }

      if (claudeSessionReset) {
        logger.info(
          { group: group.name, sessionKey, newSessionId: output.newSessionId },
          'Claude session reset recovery succeeded with fresh thread',
        );
      }

      return { status: 'success', failoverTriggered };
    } catch (err) {
      logger.error({ group: group.name, err, claudeAuthSlot }, 'Agent error');
      return { status: 'error', failoverTriggered };
    }
  };

  let currentSlot = initialSlot;
  while (true) {
    if (currentSlot) attemptedSlots.add(currentSlot);
    const attempt = await executeAttempt(currentSlot);
    if (
      provider === 'claude' &&
      getClaudeAuthSlots(group).length > 1 &&
      attempt.failoverTriggered
    ) {
      const nextSlot = getNextClaudeAuthSlot(
        group,
        currentSlot,
        attemptedSlots,
      );
      if (nextSlot) {
        logger.warn(
          { group: group.name, fromSlot: currentSlot, toSlot: nextSlot },
          'Claude auth slot failover triggered',
        );
        setActiveClaudeAuthSlot(group, nextSlot);
        currentSlot = nextSlot;
        continue;
      }
    }

    if (provider === 'claude' && currentSlot) {
      setActiveClaudeAuthSlot(group, currentSlot);
    }
    return attempt.status;
  }
}

async function startMessageLoop(): Promise<void> {
  if (messageLoopRunning) {
    logger.debug('Message loop already running, skipping duplicate start');
    return;
  }
  messageLoopRunning = true;

  logger.info(`NanoClaw running (trigger: @${ASSISTANT_NAME})`);

  while (true) {
    try {
      const jids = Object.keys(registeredGroups);
      const { messages, newTimestamp } = getNewMessages(
        jids,
        lastTimestamp,
        ASSISTANT_NAME,
      );

      if (messages.length > 0) {
        logger.info({ count: messages.length }, 'New messages');

        // Advance the "seen" cursor for all messages immediately
        lastTimestamp = newTimestamp;
        saveState();

        // Deduplicate by group
        const messagesByGroup = new Map<string, NewMessage[]>();
        for (const msg of messages) {
          const existing = messagesByGroup.get(msg.chat_jid);
          if (existing) {
            existing.push(msg);
          } else {
            messagesByGroup.set(msg.chat_jid, [msg]);
          }
        }

        for (const [chatJid, groupMessages] of messagesByGroup) {
          const group = registeredGroups[chatJid];
          if (!group) continue;

          const channel = findChannel(channels, chatJid);
          if (!channel) {
            logger.warn({ chatJid }, 'No channel owns JID, skipping messages');
            continue;
          }

          const isMainGroup = group.isMain === true;
          const needsTrigger = !isMainGroup && group.requiresTrigger !== false;

          // For non-main groups, only act on trigger messages.
          // Non-trigger messages accumulate in DB and get pulled as
          // context when a trigger eventually arrives.
          if (needsTrigger) {
            const allowlistCfg = loadSenderAllowlist();
            const triggerPattern = getGroupTriggerPattern(group);
            const hasTrigger = groupMessages.some(
              (m) =>
                triggerPattern.test(m.content.trim()) &&
                (m.is_from_me ||
                  isTriggerAllowed(chatJid, m.sender, allowlistCfg)),
            );
            if (!hasTrigger) continue;
          }

          // Pull all messages since lastAgentTimestamp so non-trigger
          // context that accumulated between triggers is included.
          const allPending = getMessagesSince(
            chatJid,
            lastAgentTimestamp[chatJid] || '',
            ASSISTANT_NAME,
          );
          const messagesToSend =
            allPending.length > 0 ? allPending : groupMessages;
          const formatted = formatMessages(messagesToSend, TIMEZONE);

          if (queue.sendMessage(chatJid, formatted)) {
            logger.debug(
              { chatJid, count: messagesToSend.length },
              'Piped messages to active container',
            );
            lastAgentTimestamp[chatJid] =
              messagesToSend[messagesToSend.length - 1].timestamp;
            saveState();
            logger.info(
              { chatJid, group: group.name, count: messagesToSend.length },
              'Continuing previous in-flight work with new message context',
            );
            const progressPromise = channel.upsertStatusMessage
              ? channel.upsertStatusMessage(
                  chatJid,
                  PROGRESS_STATUS_KEY,
                  '이전 작업을 이어서 진행 중입니다. 새 요청을 반영했습니다.',
                )
              : channel.sendMessage(
                  chatJid,
                  '이전 작업을 이어서 진행 중입니다. 새 요청을 반영했습니다.',
                );
            progressPromise.catch((err) =>
              logger.warn(
                { chatJid, err },
                'Failed to send in-progress continuation status',
              ),
            );
            // Show typing indicator while the container processes the piped message
            channel
              .setTyping?.(chatJid, true)
              ?.catch((err) =>
                logger.warn({ chatJid, err }, 'Failed to set typing indicator'),
              );
          } else {
            // No active container — enqueue for a new one
            queue.enqueueMessageCheck(chatJid);
          }
        }
      }
    } catch (err) {
      logger.error({ err }, 'Error in message loop');
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL));
  }
}

/**
 * Startup recovery: check for unprocessed messages in registered groups.
 * Handles crash between advancing lastTimestamp and processing messages.
 */
function recoverPendingMessages(): void {
  for (const [chatJid, group] of Object.entries(registeredGroups)) {
    const sinceTimestamp = lastAgentTimestamp[chatJid] || '';
    const pending = getMessagesSince(chatJid, sinceTimestamp, ASSISTANT_NAME);
    if (pending.length > 0) {
      logger.info(
        { group: group.name, pendingCount: pending.length },
        'Recovery: found unprocessed messages',
      );
      queue.enqueueMessageCheck(chatJid);
    }
  }
}

function ensureContainerSystemRunning(): void {
  ensureContainerRuntimeRunning();
  cleanupOrphans();
}

async function main(): Promise<void> {
  ensureContainerSystemRunning();
  initDatabase();
  logger.info('Database initialized');
  loadState();
  restoreRemoteControl();
  refreshGroupSnapshots();

  // Start credential proxy (containers route API calls through this)
  const proxyServer = await startCredentialProxy(
    CREDENTIAL_PROXY_PORT,
    PROXY_BIND_HOST,
  );

  // Graceful shutdown handlers
  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'Shutdown signal received');
    proxyServer.close();
    await queue.shutdown(10000);
    for (const ch of channels) await ch.disconnect();
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  // Handle /remote-control and /remote-control-end commands
  async function handleRemoteControl(
    command: string,
    chatJid: string,
    msg: NewMessage,
  ): Promise<void> {
    const group = registeredGroups[chatJid];
    if (!group?.isMain) {
      logger.warn(
        { chatJid, sender: msg.sender },
        'Remote control rejected: not main group',
      );
      return;
    }

    const channel = findChannel(channels, chatJid);
    if (!channel) return;

    if (command === '/remote-control') {
      const result = await startRemoteControl(
        msg.sender,
        chatJid,
        process.cwd(),
      );
      if (result.ok) {
        await channel.sendMessage(chatJid, result.url);
      } else {
        await channel.sendMessage(
          chatJid,
          `Remote Control failed: ${result.error}`,
        );
      }
    } else {
      const result = stopRemoteControl();
      if (result.ok) {
        await channel.sendMessage(chatJid, 'Remote Control session ended.');
      } else {
        await channel.sendMessage(chatJid, result.error);
      }
    }
  }

  // Channel callbacks (shared by all channels)
  const channelOpts = {
    onMessage: (chatJid: string, msg: NewMessage) => {
      // Remote control commands — intercept before storage
      const trimmed = msg.content.trim();
      if (trimmed === '/remote-control' || trimmed === '/remote-control-end') {
        handleRemoteControl(trimmed, chatJid, msg).catch((err) =>
          logger.error({ err, chatJid }, 'Remote control command error'),
        );
        return;
      }

      // Sender allowlist drop mode: discard messages from denied senders before storing
      if (!msg.is_from_me && !msg.is_bot_message && registeredGroups[chatJid]) {
        const cfg = loadSenderAllowlist();
        if (
          shouldDropMessage(chatJid, cfg) &&
          !isSenderAllowed(chatJid, msg.sender, cfg)
        ) {
          if (cfg.logDenied) {
            logger.debug(
              { chatJid, sender: msg.sender },
              'sender-allowlist: dropping message (drop mode)',
            );
          }
          return;
        }
      }
      storeMessage(msg);
    },
    onChatMetadata: (
      chatJid: string,
      timestamp: string,
      name?: string,
      channel?: string,
      isGroup?: boolean,
    ) => storeChatMetadata(chatJid, timestamp, name, channel, isGroup),
    registeredGroups: () => registeredGroups,
  };

  // Create and connect all registered channels.
  // Each channel self-registers via the barrel import above.
  // Factories return null when credentials are missing, so unconfigured channels are skipped.
  for (const channelName of getRegisteredChannelNames()) {
    const factory = getChannelFactory(channelName)!;
    const channel = factory(channelOpts);
    if (!channel) {
      logger.warn(
        { channel: channelName },
        'Channel installed but credentials missing — skipping. Check .env or re-run the channel skill.',
      );
      continue;
    }
    channels.push(channel);
    await channel.connect();
  }
  if (channels.length === 0) {
    logger.fatal('No channels connected');
    process.exit(1);
  }

  // Start subsystems (independently of connection handler)
  startSchedulerLoop({
    registeredGroups: () => registeredGroups,
    getSessions: () => sessions,
    queue,
    onProcess: (groupJid, proc, containerName, groupFolder) =>
      queue.registerProcess(groupJid, proc, containerName, groupFolder),
    sendMessage: async (jid, rawText) => {
      const channel = findChannel(channels, jid);
      if (!channel) {
        logger.warn({ jid }, 'No channel owns JID, cannot send message');
        return;
      }
      const text = formatOutbound(rawText);
      if (text) await channel.sendMessage(jid, text);
    },
  });
  startIpcWatcher({
    sendMessage: async (jid, text, sourceGroup) => {
      const relay = resolveRelayTargetFromText(jid, text, sourceGroup);
      if (relay) {
        const sourceEntry = Object.entries(registeredGroups).find(
          ([, group]) => group.folder === sourceGroup,
        );
        const sourceName = sourceEntry?.[1]?.name || sourceGroup || 'system';
        const now = new Date().toISOString();

        storeChatMetadata(relay.targetJid, now);
        storeMessage({
          id: `ipc-${sourceGroup || 'system'}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          chat_jid: relay.targetJid,
          sender: `ipc:${sourceGroup || 'system'}`,
          sender_name: sourceName,
          content: relay.text,
          timestamp: now,
          is_from_me: false,
          is_bot_message: false,
        });
        queue.enqueueMessageCheck(relay.targetJid);
        logger.info(
          { sourceGroup, sourceJid: jid, targetJid: relay.targetJid },
          'IPC send_message rerouted to internal relay',
        );
        return;
      }

      const channel = findChannel(channels, jid);
      if (!channel) throw new Error(`No channel for JID: ${jid}`);
      return channel.sendMessage(jid, text);
    },
    injectMessage: (jid, text, sourceGroup, sender) => {
      const now = new Date().toISOString();
      const sourceEntry = Object.entries(registeredGroups).find(
        ([, group]) => group.folder === sourceGroup,
      );
      const sourceName = sourceEntry?.[1]?.name || sourceGroup;

      storeChatMetadata(jid, now);
      storeMessage({
        id: `ipc-${sourceGroup}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        chat_jid: jid,
        sender: `ipc:${sourceGroup}`,
        sender_name: sender || sourceName,
        content: text,
        timestamp: now,
        is_from_me: false,
        is_bot_message: false,
      });
      queue.enqueueMessageCheck(jid);
    },
    registeredGroups: () => registeredGroups,
    registerGroup,
    syncGroups: async (force: boolean) => {
      await Promise.all(
        channels
          .filter((ch) => ch.syncGroups)
          .map((ch) => ch.syncGroups!(force)),
      );
    },
    getAvailableGroups,
    writeGroupsSnapshot: (gf, im, ag, rj) =>
      writeGroupsSnapshot(gf, im, ag, rj),
  });
  queue.setProcessMessagesFn(processGroupMessages);
  recoverPendingMessages();
  startMessageLoop().catch((err) => {
    logger.fatal({ err }, 'Message loop crashed unexpectedly');
    process.exit(1);
  });
}

// Guard: only run when executed directly, not when imported by tests
const isDirectRun =
  process.argv[1] &&
  new URL(import.meta.url).pathname ===
    new URL(`file://${process.argv[1]}`).pathname;

if (isDirectRun) {
  main().catch((err) => {
    logger.error({ err }, 'Failed to start NanoClaw');
    process.exit(1);
  });
}
