import {
  AdapterRegistry,
  parseReplyTokenAdapter,
  type AdapterStatus,
  type ChatType,
  type InboundMessage,
  type MessageFormat,
  type OutboundMedia,
  type SendResult,
} from '../adapters/index.js';
import { BridgeError } from '../adapters/types.js';
import { AppLogger } from '../logger.js';
import type { ChatRecord, ChatStore, ListChatsFilter } from '../store/chat-store.js';
import { buildOrcaWebhookPayload, type WebhookForwarder } from '../webhook/index.js';

export interface SendMessageInput {
  adapter?: string;
  chatId?: string;
  chatType?: ChatType;
  text?: string;
  format?: MessageFormat;
  media?: OutboundMedia;
}

export interface ReplyMessageInput {
  adapter?: string;
  replyToken?: string;
  chatId?: string;
  chatType?: ChatType;
  text?: string;
  format?: MessageFormat;
  media?: OutboundMedia;
}

export interface BridgeStatus {
  ok: boolean;
  startedAt?: string;
  uptimeMs: number;
  defaultAdapter: string;
  webhookTargets: number;
  knownChats: number;
  adapters: AdapterStatus[];
}

export interface BridgeServiceOptions {
  registry: AdapterRegistry;
  chatStore: ChatStore;
  webhookForwarder: WebhookForwarder;
  defaultAdapter?: string;
  logger?: AppLogger;
}

/**
 * Core bridge runtime coordinating IM adapters, chat discovery, Orca webhook
 * forwarding, and outbound/reply dispatch.
 */
export class BridgeService {
  private readonly registry: AdapterRegistry;
  private readonly chatStore: ChatStore;
  private readonly webhookForwarder: WebhookForwarder;
  private readonly defaultAdapter: string;
  private readonly logger: AppLogger;

  private unsubscribeInbound?: () => void;
  private startedAt?: number;

  constructor(options: BridgeServiceOptions) {
    this.registry = options.registry;
    this.chatStore = options.chatStore;
    this.webhookForwarder = options.webhookForwarder;
    this.defaultAdapter = options.defaultAdapter ?? 'wecom';
    this.logger = (options.logger ?? new AppLogger()).child('service');
  }

  async start(): Promise<void> {
    await this.chatStore.load();
    for (const adapter of this.registry.list()) {
      if (adapter.configuredChats) {
        for (const chat of adapter.configuredChats) {
          this.chatStore.ensureConfiguredChat({
            adapter: adapter.name,
            chatId: chat.chatId,
            chatType: chat.chatType,
            ...(chat.label ? { label: chat.label } : {}),
          });
        }
      }
      if (adapter.defaultChatId) {
        const existingDefault = adapter.configuredChats?.find(
          (chat) => chat.chatId === adapter.defaultChatId,
        );
        this.chatStore.ensureConfiguredChat({
          adapter: adapter.name,
          chatId: adapter.defaultChatId,
          chatType: existingDefault?.chatType ?? adapter.defaultChatType ?? 'direct',
          ...(adapter.defaultChatLabel
            ? { label: adapter.defaultChatLabel }
            : existingDefault?.label
              ? { label: existingDefault.label }
              : {}),
        });
      }
    }
    if (!this.unsubscribeInbound) {
      this.unsubscribeInbound = this.registry.onMessage(async (message) => {
        await this.handleInbound(message);
      });
    }
    this.startedAt ??= Date.now();
    await this.registry.startAll();
  }

  async stop(): Promise<void> {
    if (this.unsubscribeInbound) {
      this.unsubscribeInbound();
      this.unsubscribeInbound = undefined;
    }
    await this.registry.stopAll();
    await this.chatStore.flush();
  }

  async sendMessage(input: SendMessageInput): Promise<SendResult> {
    const text = input.text ?? '';
    if (text.trim() === '' && !input.media) {
      throw new BridgeError('INVALID_REQUEST', 400, 'text or media is required');
    }

    const adapter = this.registry.require(input.adapter);
    const resolvedChatId = input.chatId?.trim() || adapter.defaultChatId?.trim() || '';
    if (!resolvedChatId) {
      throw new BridgeError('INVALID_REQUEST', 400, 'chat_id is required');
    }

    const known = this.chatStore.get(adapter.name, resolvedChatId);
    const chatType = input.chatType ?? known?.chatType;

    return adapter.send(
      {
        chatId: resolvedChatId,
        ...(chatType ? { chatType } : {}),
      },
      {
        text,
        format: input.format ?? 'markdown',
        ...(input.media ? { media: input.media } : {}),
      },
    );
  }

  async replyMessage(input: ReplyMessageInput): Promise<SendResult> {
    const text = input.text ?? '';
    if (text.trim() === '' && !input.media) {
      throw new BridgeError('INVALID_REQUEST', 400, 'text or media is required');
    }

    const replyToken = input.replyToken?.trim() || undefined;
    const chatId = input.chatId?.trim() || undefined;
    if (!replyToken && !chatId) {
      throw new BridgeError('INVALID_REQUEST', 400, 'Either reply_token or chat_id is required');
    }

    const inferredAdapter = input.adapter?.trim() || parseReplyTokenAdapter(replyToken);
    const adapter = this.registry.require(inferredAdapter);

    if (!replyToken && chatId) {
      return this.sendMessage({
        adapter: adapter.name,
        chatId,
        chatType: input.chatType,
        text,
        format: input.format,
        media: input.media,
      });
    }

    const known = chatId ? this.chatStore.get(adapter.name, chatId) : undefined;
    const fallbackChatType = input.chatType ?? known?.chatType;

    return adapter.reply(
      replyToken!,
      {
        text,
        format: input.format ?? 'markdown',
        ...(input.media ? { media: input.media } : {}),
      },
      chatId
        ? {
            fallbackTarget: {
              chatId,
              ...(fallbackChatType ? { chatType: fallbackChatType } : {}),
            },
          }
        : undefined,
    );
  }

  listChats(filter: ListChatsFilter = {}): ChatRecord[] {
    return this.chatStore.list(filter);
  }

  getStatus(): BridgeStatus {
    const adapters = this.registry.statuses();
    const ok = adapters.length > 0 && adapters.some((item) => item.connected);
    return {
      ok,
      ...(this.startedAt !== undefined ? { startedAt: new Date(this.startedAt).toISOString() } : {}),
      uptimeMs: this.startedAt !== undefined ? Math.max(0, Date.now() - this.startedAt) : 0,
      defaultAdapter: this.defaultAdapter,
      webhookTargets: this.webhookForwarder.targetCount(),
      knownChats: this.chatStore.count(),
      adapters,
    };
  }

  private async handleInbound(message: InboundMessage): Promise<void> {
    const record = this.chatStore.recordInbound(message);
    const payload = buildOrcaWebhookPayload(message, {
      chatLabel: record.label,
    });
    const results = await this.webhookForwarder.forward(payload);
    const failures = results.filter((result) => !result.ok);
    if (failures.length > 0) {
      this.logger.warn('One or more Orca webhook deliveries failed', {
        adapter: message.adapter,
        chatId: message.chatId,
        messageId: message.messageId,
        failedCount: failures.length,
      });
    }
  }
}
