import { AppLogger } from '../../logger.js';
import {
  BridgeError,
  type AdapterConfiguredChat,
  type AdapterConnectionState,
  type AdapterStatus,
  type ChatType,
  type IMAdapter,
  type InboundMessageHandler,
  type OutboundMessage,
  type OutboundTarget,
  type ReplyOptions,
  type SendResult,
} from '../types.js';
import {
  chunkDiscordMessage,
  DEFAULT_DISCORD_MAX_EMBEDS_PER_MESSAGE,
  DEFAULT_DISCORD_MAX_MESSAGE_CHARS,
} from './chunker.js';
import { DiscordClient, isValidDiscordSnowflake } from './client.js';

export type DiscordChannelConfigEntry =
  | string
  | {
      label: string;
      chatType?: ChatType;
    };

export interface DiscordAdapterOptions {
  botToken?: string;
  webhooks?: Record<string, string>;
  defaultChatId?: string;
  defaultChatLabel?: string;
  channels?: Record<string, DiscordChannelConfigEntry>;
  knownChats?: Record<string, DiscordChannelConfigEntry>;
  allowedChannels?: string[];
  outboundProxyUrl?: string;
  apiBaseUrl?: string;
  tlsCa?: string | Buffer | Array<string | Buffer>;
  maxMessageChars?: number;
  maxEmbedsPerMessage?: number;
  addPartPrefix?: boolean;
  chunkDelayMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  maxRetryAfterMs?: number;
  requestTimeoutMs?: number;
  verifyOnStart?: boolean;
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  now?: () => number;
  logger?: AppLogger;
}

const DEFAULT_CHUNK_DELAY_MS = 350;
const ADAPTER_NAME = 'discord';

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildConfiguredChats(
  channels?: Record<string, DiscordChannelConfigEntry>,
  knownChats?: Record<string, DiscordChannelConfigEntry>,
): AdapterConfiguredChat[] {
  const merged = new Map<string, AdapterConfiguredChat>();

  const ingest = (entries?: Record<string, DiscordChannelConfigEntry>) => {
    if (!entries) return;
    for (const [rawId, entry] of Object.entries(entries)) {
      const chatId = rawId.trim();
      if (!chatId) continue;
      if (typeof entry === 'string') {
        const label = entry.trim();
        merged.set(chatId, {
          chatId,
          chatType: 'group',
          ...(label ? { label } : {}),
        });
      } else {
        const label = entry.label.trim();
        merged.set(chatId, {
          chatId,
          chatType: entry.chatType ?? 'group',
          ...(label ? { label } : {}),
        });
      }
    }
  };

  ingest(knownChats);
  ingest(channels);
  return Array.from(merged.values());
}

/**
 * Pure outbound Discord REST API v10 & Webhook adapter.
 *
 * Intentionally does NOT open a Discord Gateway WebSocket connection so it never
 * competes with Orca's native Discord Gateway integration or causes duplicate replies.
 */
export class DiscordAdapter implements IMAdapter {
  readonly name = ADAPTER_NAME;
  readonly defaultChatId?: string;
  readonly defaultChatLabel?: string;
  readonly defaultChatType: ChatType = 'group';
  readonly configuredChats: readonly AdapterConfiguredChat[];

  private readonly logger: AppLogger;
  private readonly client: DiscordClient;
  private readonly listeners = new Set<InboundMessageHandler>();
  private readonly allowedChannels?: Set<string>;
  private readonly maxMessageChars: number;
  private readonly maxEmbedsPerMessage: number;
  private readonly addPartPrefix: boolean;
  private readonly chunkDelayMs: number;
  private readonly verifyOnStart: boolean;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly now: () => number;

  private state: AdapterConnectionState = 'stopped';
  private startedAt?: string;
  private lastEventAt?: string;
  private lastError?: string;
  private botUserId?: string;
  private botUsername?: string;
  private authVerified = false;
  private degraded = false;

  constructor(options: DiscordAdapterOptions) {
    this.defaultChatId = options.defaultChatId?.trim() || undefined;
    this.defaultChatLabel = options.defaultChatLabel?.trim() || undefined;
    this.configuredChats = buildConfiguredChats(options.channels, options.knownChats);
    this.logger = (options.logger ?? new AppLogger()).child('discord');
    this.maxMessageChars = options.maxMessageChars ?? DEFAULT_DISCORD_MAX_MESSAGE_CHARS;
    this.maxEmbedsPerMessage = options.maxEmbedsPerMessage ?? DEFAULT_DISCORD_MAX_EMBEDS_PER_MESSAGE;
    this.addPartPrefix = options.addPartPrefix ?? false;
    this.chunkDelayMs = options.chunkDelayMs ?? DEFAULT_CHUNK_DELAY_MS;
    this.verifyOnStart = options.verifyOnStart ?? true;
    this.sleepFn = options.sleepFn ?? defaultSleep;
    this.now = options.now ?? Date.now;

    if (options.allowedChannels !== undefined) {
      this.allowedChannels = new Set(
        options.allowedChannels.map((c) => c.trim()).filter((c) => c.length > 0),
      );
    }

    this.client = new DiscordClient({
      botToken: options.botToken,
      webhooks: options.webhooks,
      apiBaseUrl: options.apiBaseUrl,
      outboundProxyUrl: options.outboundProxyUrl,
      tlsCa: options.tlsCa,
      requestTimeoutMs: options.requestTimeoutMs,
      maxRetries: options.maxRetries,
      retryBaseDelayMs: options.retryBaseDelayMs,
      maxRetryAfterMs: options.maxRetryAfterMs,
      fetchFn: options.fetchFn,
      sleepFn: options.sleepFn,
      logger: this.logger,
    });
  }

  get accountId(): string {
    return this.botUserId ? `discord:${this.botUserId}` : 'discord';
  }

  onMessage(handler: InboundMessageHandler): () => void {
    this.listeners.add(handler);
    return () => {
      this.listeners.delete(handler);
    };
  }

  async start(): Promise<void> {
    if (this.state === 'connected') {
      return;
    }

    this.state = 'connecting';
    this.startedAt = new Date(this.now()).toISOString();
    this.lastError = undefined;
    this.degraded = false;

    if (this.client.hasBotToken() && this.verifyOnStart) {
      try {
        const user = await this.client.getCurrentUser();
        this.botUserId = user.id;
        this.botUsername = user.username;
        this.authVerified = true;
        this.degraded = false;
        this.state = 'connected';
        this.logger.info('Discord adapter started (Bot REST verified)', {
          mode: this.deliveryMode(),
          botUserId: this.botUserId,
          botUsername: this.botUsername,
          webhookChannels: this.client.webhookChannelIds().length,
          proxyConfigured: this.client.hasProxy(),
          maxMessageChars: this.maxMessageChars,
          maxEmbedsPerMessage: this.maxEmbedsPerMessage,
        });
        return;
      } catch (error) {
        // Non-fatal startup degradation: do NOT block other adapters (e.g. wecom-app);
        // outbound sends can still attempt delivery and recover automatically.
        const rawMsg = error instanceof Error ? error.message : String(error);
        const sanitized = this.client.scrubSecrets(rawMsg);
        this.authVerified = false;
        this.degraded = true;
        this.state = 'error';
        this.lastError = sanitized;
        this.logger.warn(
          'Discord startup token verification failed; continuing in degraded mode so other adapters stay available',
          {
            mode: this.deliveryMode(),
            proxyConfigured: this.client.hasProxy(),
            error: sanitized,
          },
        );
        return;
      }
    }

    this.state = 'connected';
    this.logger.info('Discord adapter started', {
      mode: this.deliveryMode(),
      webhookChannels: this.client.webhookChannelIds().length,
      proxyConfigured: this.client.hasProxy(),
      maxMessageChars: this.maxMessageChars,
      maxEmbedsPerMessage: this.maxEmbedsPerMessage,
    });
  }

  async stop(): Promise<void> {
    this.state = 'stopped';
  }

  async reply(
    _replyToken: string,
    content: OutboundMessage,
    options?: ReplyOptions,
  ): Promise<SendResult> {
    const targetChatId = options?.fallbackTarget?.chatId?.trim() || this.defaultChatId;
    if (!targetChatId) {
      throw new BridgeError(
        'REPLY_TOKEN_NOT_FOUND',
        404,
        'Discord adapter is outbound-only and has no cached reply_token; specify chat_id or configure defaultChatId',
      );
    }

    return this.send(
      {
        chatId: targetChatId,
        chatType: options?.fallbackTarget?.chatType ?? 'group',
      },
      content,
    );
  }

  async send(target: OutboundTarget, content: OutboundMessage): Promise<SendResult> {
    if (this.state === 'stopped') {
      throw new BridgeError('ADAPTER_DISCONNECTED', 503, 'Discord adapter is not running');
    }

    const chatId = target.chatId.trim();
    if (!chatId) {
      throw new BridgeError('INVALID_REQUEST', 400, 'Target chatId is required');
    }

    this.assertChannelAllowed(chatId);

    const hasWebhook = this.client.hasWebhook(chatId);
    if (!hasWebhook) {
      if (!this.client.hasBotToken()) {
        throw new BridgeError(
          'INVALID_REQUEST',
          400,
          `No Discord webhook configured for channel "${chatId}" and no botToken is set`,
        );
      }
      if (!isValidDiscordSnowflake(chatId)) {
        throw new BridgeError(
          'INVALID_REQUEST',
          400,
          `Invalid Discord channel ID "${chatId}" (expected 17-20 digit snowflake)`,
        );
      }
    }

    const rawText = content.text ?? '';
    const chunks =
      rawText.trim().length > 0
        ? chunkDiscordMessage(rawText, {
            maxMessageChars: this.maxMessageChars,
            maxEmbedsPerMessage: this.maxEmbedsPerMessage,
            addPartPrefix: this.addPartPrefix,
          })
        : [];

    if (chunks.length === 0 && !content.media) {
      throw new BridgeError('INVALID_REQUEST', 400, 'Either text or media is required');
    }

    const messageIds: string[] = [];
    const deliveryMethods: string[] = [];

    try {
      if (chunks.length === 0 && content.media) {
        const res = await this.client.sendMessage(chatId, { media: content.media });
        if (res.messageId) {
          messageIds.push(res.messageId);
        }
        deliveryMethods.push(res.deliveryMethod);
      } else {
        for (let idx = 0; idx < chunks.length; idx += 1) {
          if (idx > 0 && this.chunkDelayMs > 0) {
            await this.sleepFn(this.chunkDelayMs);
          }
          const res = await this.client.sendMessage(chatId, {
            content: chunks[idx]!,
            ...(idx === 0 && content.media ? { media: content.media } : {}),
          });
          if (res.messageId) {
            messageIds.push(res.messageId);
          }
          deliveryMethods.push(res.deliveryMethod);
        }
      }
    } catch (error) {
      const rawMsg = error instanceof Error ? error.message : String(error);
      const sanitized = this.client.scrubSecrets(rawMsg);
      this.lastError = sanitized;
      if (error instanceof BridgeError) {
        throw new BridgeError(error.code, error.statusCode, sanitized);
      }
      throw new BridgeError('UPSTREAM_ERROR', 502, sanitized);
    }

    this.lastEventAt = new Date(this.now()).toISOString();
    if (this.degraded || this.state === 'error') {
      this.degraded = false;
      this.state = 'connected';
      this.lastError = undefined;
    }

    return {
      ok: true,
      adapter: this.name,
      chatId,
      deliveryMethod: deliveryMethods[0]!,
      ...(messageIds[0]
        ? {
            messageId: messageIds[0],
            providerMessageId: messageIds[0],
          }
        : {}),
      chunkCount: deliveryMethods.length,
      ...(messageIds.length > 0
        ? {
            messageIds,
            providerMessageIds: messageIds,
          }
        : {}),
      deliveryMethods,
    };
  }

  status(): AdapterStatus {
    return {
      adapter: this.name,
      accountId: this.accountId,
      connected: this.state === 'connected',
      state: this.state,
      ...(this.startedAt ? { startedAt: this.startedAt } : {}),
      ...(this.lastEventAt ? { lastEventAt: this.lastEventAt } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
      details: {
        mode: this.deliveryMode(),
        botConfigured: this.client.hasBotToken(),
        authVerified: this.authVerified,
        degraded: this.degraded,
        ...(this.botUserId ? { botUserId: this.botUserId } : {}),
        ...(this.botUsername ? { botUsername: this.botUsername } : {}),
        webhookChannelCount: this.client.webhookChannelIds().length,
        proxyConfigured: this.client.hasProxy(),
        defaultChatConfigured: Boolean(this.defaultChatId),
        knownChatsCount: this.configuredChats.length,
        allowedChannelsCount: this.allowedChannels ? this.allowedChannels.size : null,
        maxMessageChars: this.maxMessageChars,
        maxEmbedsPerMessage: this.maxEmbedsPerMessage,
        addPartPrefix: this.addPartPrefix,
        chunkDelayMs: this.chunkDelayMs,
      },
    };
  }

  private deliveryMode(): 'bot-rest' | 'webhook' | 'hybrid' {
    const hasBot = this.client.hasBotToken();
    const hasHooks = this.client.webhookChannelIds().length > 0;
    if (hasBot && hasHooks) return 'hybrid';
    if (hasBot) return 'bot-rest';
    return 'webhook';
  }

  private assertChannelAllowed(chatId: string): void {
    if (this.allowedChannels === undefined) {
      return;
    }
    if (!this.allowedChannels.has(chatId)) {
      throw new BridgeError(
        'UNAUTHORIZED',
        403,
        `Discord channel "${chatId}" is not in allowedChannels`,
      );
    }
  }
}
