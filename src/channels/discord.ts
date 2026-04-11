import {
  Client,
  Events,
  GatewayIntentBits,
  Message,
  TextChannel,
} from 'discord.js';
import fs from 'fs';
import path from 'path';

import { ASSISTANT_NAME } from '../config.js';
import { readEnvFile } from '../env.js';
import { resolveGroupFolderPath } from '../group-folder.js';
import { logger } from '../logger.js';
import { registerChannel, ChannelOpts } from './registry.js';
import {
  Channel,
  OnChatMetadata,
  OnInboundMessage,
  RegisteredGroup,
} from '../types.js';

export interface DiscordChannelOpts {
  onMessage: OnInboundMessage;
  onChatMetadata: OnChatMetadata;
  registeredGroups: () => Record<string, RegisteredGroup>;
}

interface DiscordBotConfig {
  key: string;
  token: string;
  trigger: string;
  aliases?: string[];
}

interface DiscordBotRuntime extends DiscordBotConfig {
  client: Client | null;
}

interface StatusMessageRef {
  channelId: string;
  botKey: string;
  messageId: string;
}

const DEFAULT_BOT_KEY = 'main';
const DEFAULT_CHANNEL_BOT_KEY = 'nanoclaw_pd';

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildTriggerPattern(trigger: string): RegExp {
  return new RegExp(`^${escapeRegex(trigger)}\\b`, 'i');
}

function buildAddressPrefixPattern(token: string): RegExp {
  return new RegExp(`^\\s*${escapeRegex(token)}(?=\\s|$|[,:-])\\s*`, 'i');
}

function normalizeName(value: string | null | undefined): string {
  return (value || '').toLowerCase().replace(/[^a-z0-9가-힣_]/g, '');
}

function getBotAddressCandidates(
  bot: DiscordBotConfig,
  botUsername?: string | null,
  botGuildDisplayName?: string | null,
): string[] {
  const values = [
    bot.trigger,
    bot.trigger.replace(/^@/, ''),
    ...(bot.aliases ?? []),
    botUsername || '',
    botUsername ? `@${botUsername}` : '',
    botGuildDisplayName || '',
    botGuildDisplayName ? `@${botGuildDisplayName}` : '',
  ];
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function stripTextAddressPrefix(
  content: string,
  bot: DiscordBotConfig,
  botUsername?: string | null,
  botGuildDisplayName?: string | null,
): string {
  const candidates = getBotAddressCandidates(
    bot,
    botUsername,
    botGuildDisplayName,
  ).sort((a, b) => b.length - a.length);
  let next = content;
  for (const candidate of candidates) {
    next = next.replace(buildAddressPrefixPattern(candidate), '').trimStart();
  }
  return next;
}

function sanitizeFileName(name: string): string {
  const trimmed = name.trim();
  const safe = trimmed.replace(/[^A-Za-z0-9._-]+/g, '_');
  return safe || 'attachment';
}

function describeAttachmentKind(
  contentType: string | null | undefined,
): string {
  const normalized = contentType || '';
  if (normalized.startsWith('image/')) return 'Image';
  if (normalized.startsWith('video/')) return 'Video';
  if (normalized.startsWith('audio/')) return 'Audio';
  return 'File';
}

async function downloadAttachmentToGroup(
  group: RegisteredGroup,
  messageId: string,
  attachment: {
    name?: string | null;
    url?: string | null;
    contentType?: string | null;
  },
): Promise<string | null> {
  if (!attachment.url) return null;

  const groupDir = resolveGroupFolderPath(group.folder);
  const attachmentsDir = path.join(groupDir, 'attachments', 'discord');
  fs.mkdirSync(attachmentsDir, { recursive: true });

  const baseName = sanitizeFileName(attachment.name || 'attachment');
  const targetName = `${messageId}-${baseName}`;
  const targetPath = path.join(attachmentsDir, targetName);

  const response = await fetch(attachment.url);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} while downloading ${baseName}`);
  }

  const bytes = Buffer.from(await response.arrayBuffer());
  fs.writeFileSync(targetPath, bytes);

  return path.posix.join('attachments', 'discord', targetName);
}

async function formatAttachmentForMessage(
  group: RegisteredGroup | undefined,
  messageId: string,
  attachment: {
    name?: string | null;
    url?: string | null;
    contentType?: string | null;
  },
): Promise<string> {
  const kind = describeAttachmentKind(attachment.contentType);
  const displayName = attachment.name || 'attachment';

  if (!group) {
    return `[${kind}: ${displayName}]`;
  }

  try {
    const relativePath = await downloadAttachmentToGroup(
      group,
      messageId,
      attachment,
    );
    if (!relativePath) {
      return `[${kind}: ${displayName}]`;
    }
    return `[${kind}: ${displayName} | saved: ${relativePath} | workspace: /workspace/group/${relativePath}]`;
  } catch (err) {
    logger.warn(
      {
        group: group.folder,
        attachment: displayName,
        err: err instanceof Error ? err.message : String(err),
      },
      'Failed to download Discord attachment',
    );
    return `[${kind}: ${displayName}]`;
  }
}

function normalizeBotConfigs(
  configOrToken: string | DiscordBotConfig[],
): DiscordBotConfig[] {
  if (typeof configOrToken === 'string') {
    return [
      {
        key: DEFAULT_BOT_KEY,
        token: configOrToken,
        trigger: `@${ASSISTANT_NAME}`,
        aliases: [],
      },
    ];
  }

  return configOrToken.filter((config) => config.token.trim() !== '');
}

function parseLogicalJid(jid: string): { channelId: string; botKey: string } {
  const match = /^dc:([^:]+)(?:::([A-Za-z0-9_-]+))?$/.exec(jid);
  if (!match) {
    return { channelId: jid.replace(/^dc:/, ''), botKey: DEFAULT_BOT_KEY };
  }

  return {
    channelId: match[1],
    botKey: match[2] || DEFAULT_BOT_KEY,
  };
}

function toLogicalJid(channelId: string, botKey: string): string {
  return botKey === DEFAULT_BOT_KEY
    ? `dc:${channelId}`
    : `dc:${channelId}::${botKey}`;
}

function getBotGuildDisplayName(
  bot: DiscordBotRuntime,
  message: Message,
): string | undefined {
  const guildMember = (message.guild as any)?.members?.me;
  const displayName =
    guildMember?.displayName || guildMember?.nickname || undefined;
  return typeof displayName === 'string' && displayName.trim()
    ? displayName.trim()
    : undefined;
}

function isMessageAddressedToBot(
  bot: DiscordBotRuntime,
  content: string,
  message: Message,
): boolean {
  if (!bot.client?.user) return false;

  const botId = bot.client.user.id;
  const botUsername = bot.client.user.username;
  const botGuildDisplayName = getBotGuildDisplayName(bot, message);
  const normalizedContent = normalizeName(content);
  const normalizedCandidates = getBotAddressCandidates(
    bot,
    botUsername,
    botGuildDisplayName,
  ).map((value) => normalizeName(value.replace(/^@/, '')));
  const normalizedBotUsername = normalizeName(botUsername);
  const mentionsMatchingRole =
    'roles' in message.mentions &&
    message.mentions.roles.some((role) => {
      const normalizedRoleName = normalizeName(role.name);
      return normalizedCandidates.some(
        (candidate) =>
          normalizedRoleName.includes(candidate) ||
          normalizedRoleName.includes(normalizedBotUsername),
      );
    });

  return (
    message.mentions.users.has(botId) ||
    content.includes(`<@${botId}>`) ||
    content.includes(`<@!${botId}>`) ||
    mentionsMatchingRole ||
    normalizedCandidates.some((candidate) =>
      normalizedContent.startsWith(candidate),
    ) ||
    normalizedContent.startsWith(normalizedBotUsername)
  );
}

function getConfiguredBots(): DiscordBotConfig[] {
  const envVars = readEnvFile([
    'DISCORD_BOT_TOKEN',
    'DISCORD_BOT_TOKEN_NANOCLAW_PD',
    'DISCORD_BOT_TOKEN_NANOCLAW_AI',
    'DISCORD_BOT_TOKEN_NANOCLAW_NEWS',
    'DISCORD_BOT_TOKEN_NANOCLAW_ENGINE',
  ]);

  const configs: DiscordBotConfig[] = [];
  const pdToken =
    process.env.DISCORD_BOT_TOKEN_NANOCLAW_PD ||
    envVars.DISCORD_BOT_TOKEN_NANOCLAW_PD ||
    process.env.DISCORD_BOT_TOKEN ||
    envVars.DISCORD_BOT_TOKEN ||
    '';

  if (pdToken) {
    configs.push({
      key: 'nanoclaw_pd',
      token: pdToken,
      trigger: '@nanoclaw_pd',
      aliases: [
        '@pd',
        'pd',
        '@pm',
        'pm',
        '@피디',
        '피디',
        '@피디가재',
        '피디가재',
      ],
    });
  }

  const multiBotSpecs = [
    {
      key: 'nanoclaw_ai',
      envKey: 'DISCORD_BOT_TOKEN_NANOCLAW_AI',
      trigger: '@nanoclaw_ai',
      aliases: ['@ai', 'ai', '@에이아이', '에이아이', '@AI가재', 'AI가재'],
    },
    {
      key: 'nanoclaw_news',
      envKey: 'DISCORD_BOT_TOKEN_NANOCLAW_NEWS',
      trigger: '@nanoclaw_news',
      aliases: ['@news', 'news', '@뉴스', '뉴스', '@뉴스가재', '뉴스가재'],
    },
    {
      key: 'nanoclaw_engine',
      envKey: 'DISCORD_BOT_TOKEN_NANOCLAW_ENGINE',
      trigger: '@nanoclaw_engine',
      aliases: ['@engine', 'engine', '@엔진', '엔진', '@엔진가재', '엔진가재'],
    },
  ] as const;

  for (const spec of multiBotSpecs) {
    const token = process.env[spec.envKey] || envVars[spec.envKey] || '';
    if (!token) continue;
    configs.push({
      key: spec.key,
      token,
      trigger: spec.trigger,
      aliases: [...spec.aliases],
    });
  }

  return configs;
}

export class DiscordChannel implements Channel {
  name = 'discord';

  private readonly opts: DiscordChannelOpts;
  private readonly bots: Map<string, DiscordBotRuntime>;
  private readonly statusMessages = new Map<string, StatusMessageRef>();

  constructor(
    botConfigOrToken: string | DiscordBotConfig[],
    opts: DiscordChannelOpts,
  ) {
    this.opts = opts;
    this.bots = new Map(
      normalizeBotConfigs(botConfigOrToken).map((config) => [
        config.key,
        { ...config, client: null },
      ]),
    );
  }

  async connect(): Promise<void> {
    if (this.bots.size === 0) {
      logger.warn('Discord: no configured bot tokens');
      return;
    }

    await Promise.all(
      [...this.bots.values()].map((bot) => this.connectBot(bot)),
    );
  }

  private async connectBot(bot: DiscordBotRuntime): Promise<void> {
    const client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.DirectMessages,
      ],
    });

    bot.client = client;

    client.on(Events.MessageCreate, async (message: Message) => {
      await this.handleMessage(bot, message);
    });

    client.on(Events.Error, (err) => {
      logger.error(
        { botKey: bot.key, err: err.message },
        'Discord client error',
      );
    });

    await new Promise<void>((resolve, reject) => {
      client.once(Events.ClientReady, (readyClient) => {
        logger.info(
          {
            botKey: bot.key,
            username: readyClient.user.tag,
            id: readyClient.user.id,
          },
          'Discord bot connected',
        );
        console.log(`\n  Discord bot (${bot.key}): ${readyClient.user.tag}`);
        resolve();
      });

      client.login(bot.token).catch(reject);
    });
  }

  private async handleMessage(
    bot: DiscordBotRuntime,
    message: Message,
  ): Promise<void> {
    if (message.author.bot) return;

    const channelId = message.channelId;
    let content = message.content;
    const timestamp = message.createdAt.toISOString();
    const senderName =
      message.member?.displayName ||
      message.author.displayName ||
      message.author.username;
    const sender = message.author.id;
    const msgId = message.id;

    let chatName: string;
    if (message.guild) {
      const textChannel = message.channel as TextChannel;
      chatName = `${message.guild.name} #${textChannel.name}`;
    } else {
      chatName = senderName;
    }

    const addressedBot = [...this.bots.values()].find((candidate) =>
      isMessageAddressedToBot(candidate, content, message),
    );
    const fallbackBotKey = this.bots.has(DEFAULT_CHANNEL_BOT_KEY)
      ? DEFAULT_CHANNEL_BOT_KEY
      : bot.key;
    const isDefaultRoute = !addressedBot && bot.key === fallbackBotKey;

    if (addressedBot && addressedBot.key !== bot.key) {
      return;
    }

    if (!addressedBot && !isDefaultRoute) {
      logger.debug(
        { botKey: bot.key, channelId, chatName },
        'Ignored Discord message reserved for default bot',
      );
      return;
    }

    const routedBotKey = addressedBot?.key || fallbackBotKey;
    const chatJid = toLogicalJid(channelId, routedBotKey);
    const group = this.opts.registeredGroups()[chatJid];

    if (addressedBot?.client?.user) {
      const botId = addressedBot.client.user.id;
      const botUsername = addressedBot.client.user.username;
      const botGuildDisplayName = getBotGuildDisplayName(addressedBot, message);
      content = content
        .replace(new RegExp(`<@!?${botId}>`, 'g'), '')
        .replace(/<@&\d+>/g, '')
        .trim();
      content = stripTextAddressPrefix(
        content,
        addressedBot,
        botUsername,
        botGuildDisplayName,
      );
      const triggerPattern = buildTriggerPattern(addressedBot.trigger);
      if (!triggerPattern.test(content)) {
        content = content
          ? `${addressedBot.trigger} ${content}`
          : addressedBot.trigger;
      }
    }

    if (message.attachments.size > 0) {
      const attachmentDescriptions = await Promise.all(
        [...message.attachments.values()].map((att) =>
          formatAttachmentForMessage(group, msgId, att),
        ),
      );
      content = content
        ? `${content}\n${attachmentDescriptions.join('\n')}`
        : attachmentDescriptions.join('\n');
    }

    if (message.reference?.messageId) {
      try {
        const repliedTo = await message.channel.messages.fetch(
          message.reference.messageId,
        );
        const replyAuthor =
          repliedTo.member?.displayName ||
          repliedTo.author.displayName ||
          repliedTo.author.username;
        content = `[Reply to ${replyAuthor}] ${content}`;
      } catch {
        // Referenced message may have been deleted.
      }
    }

    const isGroup = message.guild !== null;
    this.opts.onChatMetadata(chatJid, timestamp, chatName, 'discord', isGroup);

    if (!group) {
      logger.debug(
        { botKey: bot.key, chatJid, chatName },
        'Message from unregistered Discord channel',
      );
      return;
    }

    if (group.requiresTrigger !== false && !addressedBot && !isDefaultRoute) {
      logger.debug(
        { botKey: bot.key, routedBotKey, chatJid, chatName },
        'Ignored Discord message not addressed to this bot',
      );
      return;
    }

    this.opts.onMessage(chatJid, {
      id: `${msgId}:${routedBotKey}`,
      chat_jid: chatJid,
      sender,
      sender_name: senderName,
      content,
      timestamp,
      is_from_me: false,
    });

    logger.info(
      { botKey: bot.key, routedBotKey, chatJid, chatName, sender: senderName },
      'Discord message stored',
    );
  }

  async sendMessage(jid: string, text: string): Promise<void> {
    const { channelId, botKey } = parseLogicalJid(jid);
    const client = this.bots.get(botKey)?.client;
    if (!client) {
      logger.warn({ jid, botKey }, 'Discord client not initialized');
      return;
    }

    try {
      const channel = await client.channels.fetch(channelId);
      if (!channel || !('send' in channel)) {
        logger.warn(
          { jid, botKey },
          'Discord channel not found or not text-based',
        );
        return;
      }

      const textChannel = channel as TextChannel;
      const maxLength = 2000;
      if (text.length <= maxLength) {
        await textChannel.send(text);
      } else {
        for (let i = 0; i < text.length; i += maxLength) {
          await textChannel.send(text.slice(i, i + maxLength));
        }
      }
      logger.info({ jid, botKey, length: text.length }, 'Discord message sent');
    } catch (err) {
      logger.error({ jid, botKey, err }, 'Failed to send Discord message');
    }
  }

  async upsertStatusMessage(
    jid: string,
    key: string,
    text: string,
  ): Promise<void> {
    const statusKey = `${jid}::${key}`;
    const { channelId, botKey } = parseLogicalJid(jid);
    const client = this.bots.get(botKey)?.client;
    if (!client) {
      logger.warn({ jid, botKey }, 'Discord client not initialized');
      return;
    }

    try {
      const channel = await client.channels.fetch(channelId);
      if (!channel || !('send' in channel) || !('messages' in channel)) {
        logger.warn(
          { jid, botKey },
          'Discord channel not found or not text-based',
        );
        return;
      }

      const textChannel = channel as TextChannel;
      const existing = this.statusMessages.get(statusKey);
      if (existing) {
        const message = await textChannel.messages.fetch(existing.messageId);
        await message.edit(text);
        logger.info({ jid, botKey, key }, 'Discord status message edited');
        return;
      }

      const sent = await textChannel.send(text);
      this.statusMessages.set(statusKey, {
        channelId,
        botKey,
        messageId: sent.id,
      });
      logger.info({ jid, botKey, key }, 'Discord status message created');
    } catch (err) {
      this.statusMessages.delete(statusKey);
      logger.error(
        { jid, botKey, key, err },
        'Failed to upsert Discord status message',
      );
    }
  }

  async finalizeStatusMessage(
    jid: string,
    key: string,
    text: string,
  ): Promise<void> {
    const statusKey = `${jid}::${key}`;
    const existing = this.statusMessages.get(statusKey);
    if (!existing) return;
    await this.upsertStatusMessage(jid, key, text);
  }

  isConnected(): boolean {
    return [...this.bots.values()].some(
      (bot) => bot.client !== null && bot.client.isReady(),
    );
  }

  ownsJid(jid: string): boolean {
    return jid.startsWith('dc:');
  }

  async disconnect(): Promise<void> {
    for (const bot of this.bots.values()) {
      if (!bot.client) continue;
      bot.client.destroy();
      bot.client = null;
    }
    logger.info('Discord bots stopped');
  }

  async setTyping(jid: string, isTyping: boolean): Promise<void> {
    if (!isTyping) return;

    const { channelId, botKey } = parseLogicalJid(jid);
    const client = this.bots.get(botKey)?.client;
    if (!client) return;

    try {
      const channel = await client.channels.fetch(channelId);
      if (channel && 'sendTyping' in channel) {
        await (channel as TextChannel).sendTyping();
      }
    } catch (err) {
      logger.debug(
        { jid, botKey, err },
        'Failed to send Discord typing indicator',
      );
    }
  }
}

registerChannel('discord', (opts: ChannelOpts) => {
  const bots = getConfiguredBots();
  if (bots.length === 0) {
    logger.warn('Discord: no bot tokens configured');
    return null;
  }

  return new DiscordChannel(bots, opts);
});
