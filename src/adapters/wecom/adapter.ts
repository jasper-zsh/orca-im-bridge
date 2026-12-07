import { WSClient, generateReqId, type BaseMessage, type WSClientEventMap, type WsFrame } from '@wecom/aibot-node-sdk';
import { AppLogger } from '../../logger.js';
import {
  BridgeError,
  type AdapterConnectionState,
  type AdapterStatus,
  type IMAdapter,
  type InboundMessage,
  type InboundMessageHandler,
  type OutboundMessage,
  type OutboundTarget,
  type ReplyOptions,
  type SendResult,
} from '../types.js';
import { normalizeWeComFrame, resolveWeComTarget } from './normalizer.js';
import { WeComReplyCache } from './reply-cache.js';
import type { WeComAdapterOptions, WeComWsClientLike } from './types.js';

const DEFAULT_DEDUPE_TTL_MS = 5 * 60_000;
const MAX_DEDUPE_ENTRIES = 2000;

/**
 * WeCom (企业微信智能机器人) adapter using the official WebSocket long-connection SDK.
 */
export class WeComAdapter implements IMAdapter {
  readonly name = 'wecom';
  readonly accountId: string;

  private readonly options: WeComAdapterOptions;
  private readonly logger: AppLogger;
  private readonly wsClient: WeComWsClientLike;
  private readonly replyCache: WeComReplyCache;
  private readonly fetchFn: typeof fetch;
  private readonly nowFn: () => number;
  private readonly dedupeTtlMs: number;
  private readonly seenMessageIds = new Map<string, number>();
  private readonly listeners = new Set<InboundMessageHandler>();

  private state: AdapterConnectionState = 'stopped';
  private manualStop = true;
  private listenersBound = false;
  private startedAt?: string;
  private lastEventAt?: string;
  private lastError?: string;

  private readonly handleConnected: WSClientEventMap['connected'] = () => {
    this.touchEvent();
    if (!this.manualStop && this.state !== 'connected') {
      this.state = 'connecting';
    }
    this.logger.info('WeCom WebSocket connected; awaiting authentication');
  };

  private readonly handleAuthenticated: WSClientEventMap['authenticated'] = () => {
    this.touchEvent();
    this.state = 'connected';
    this.lastError = undefined;
    this.logger.info('WeCom AI Bot authenticated', { accountId: this.accountId });
  };

  private readonly handleDisconnected: WSClientEventMap['disconnected'] = (reason) => {
    this.touchEvent();
    if (this.manualStop) {
      this.state = 'stopped';
    } else {
      this.state = 'reconnecting';
      this.lastError = reason;
    }
    this.logger.warn('WeCom WebSocket disconnected', { reason });
  };

  private readonly handleReconnecting: WSClientEventMap['reconnecting'] = (attempt) => {
    this.touchEvent();
    if (!this.manualStop) {
      this.state = 'reconnecting';
    }
    this.logger.info('WeCom WebSocket reconnecting', { attempt });
  };

  private readonly handleError: WSClientEventMap['error'] = (error) => {
    this.touchEvent();
    this.lastError = error.message;
    if (!this.manualStop) {
      this.state = 'error';
    }
    this.logger.error('WeCom WebSocket error', { error: error.message });
  };

  private readonly handleServerKick: WSClientEventMap['event.disconnected_event'] = () => {
    this.touchEvent();
    this.state = 'error';
    this.lastError = 'Disconnected by server because a newer connection authenticated with the same botId';
    this.logger.warn(this.lastError);
  };

  private readonly handleInboundMessage: WSClientEventMap['message'] = (frame) => {
    void this.processInboundFrame(frame);
  };

  constructor(options: WeComAdapterOptions) {
    this.options = options;
    this.accountId = options.accountId ?? options.botId;
    this.logger = (options.logger ?? new AppLogger()).child('wecom');
    this.fetchFn = options.fetchFn ?? fetch;
    this.nowFn = options.nowFn ?? Date.now;
    this.dedupeTtlMs = options.dedupeTtlMs ?? DEFAULT_DEDUPE_TTL_MS;

    this.replyCache = new WeComReplyCache({
      responseUrlTtlMs: options.responseUrlTtlMs,
      respondMsgTtlMs: options.respondMsgTtlMs,
      fallbackRetentionMs: options.fallbackRetentionMs,
      maxEntries: options.maxReplyTokens,
      nowFn: this.nowFn,
    });

    const clientOptions = {
      botId: options.botId,
      secret: options.secret,
      ...(options.wsUrl ? { wsUrl: options.wsUrl } : {}),
      ...(options.heartbeatIntervalMs !== undefined
        ? { heartbeatInterval: options.heartbeatIntervalMs }
        : {}),
      ...(options.reconnectIntervalMs !== undefined
        ? { reconnectInterval: options.reconnectIntervalMs }
        : {}),
      maxReconnectAttempts: options.maxReconnectAttempts ?? -1,
      logger: this.logger.toWeComLogger(),
    };

    this.wsClient = options.wsClientFactory
      ? options.wsClientFactory(clientOptions)
      : new WSClient(clientOptions);
  }

  onMessage(handler: InboundMessageHandler): () => void {
    this.listeners.add(handler);
    return () => {
      this.listeners.delete(handler);
    };
  }

  async start(): Promise<void> {
    this.manualStop = false;
    this.startedAt ??= new Date(this.nowFn()).toISOString();
    this.state = this.wsClient.isConnected ? 'connected' : 'connecting';
    this.bindWsListeners();
    this.wsClient.connect();
  }

  async stop(): Promise<void> {
    this.manualStop = true;
    this.state = 'stopped';
    this.unbindWsListeners();
    this.wsClient.disconnect();
  }

  async reply(replyToken: string, content: OutboundMessage, options?: ReplyOptions): Promise<SendResult> {
    const ctx = this.replyCache.get(replyToken);
    if (!ctx) {
      if (options?.fallbackTarget?.chatId) {
        return this.send(options.fallbackTarget, content);
      }
      throw new BridgeError(
        'REPLY_TOKEN_NOT_FOUND',
        404,
        `Reply token "${replyToken}" was not found or has expired; pass chat_id to send proactively`,
      );
    }

    if (this.replyCache.canUseResponseUrl(ctx) && ctx.responseUrl) {
      this.replyCache.markResponseUrlUsed(replyToken);
      try {
        await this.postResponseUrl(ctx.responseUrl, content.text);
        return {
          ok: true,
          adapter: this.name,
          chatId: ctx.chatId,
          deliveryMethod: 'response_url',
        };
      } catch (error) {
        this.logger.warn('WeCom response_url reply failed; falling back to WS reply/send', {
          chatId: ctx.chatId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (this.replyCache.canUseRespondMsg(ctx) && ctx.reqId && this.wsClient.isConnected) {
      this.replyCache.markRespondMsgUsed(replyToken);
      try {
        const streamId = generateReqId('stream');
        const ack = await this.wsClient.replyStream(
          { headers: { req_id: ctx.reqId } },
          streamId,
          content.text,
          true,
        );
        this.assertAckSuccess(ack, 'aibot_respond_msg');
        return {
          ok: true,
          adapter: this.name,
          chatId: ctx.chatId,
          deliveryMethod: 'aibot_respond_msg',
          messageId: ack?.headers?.req_id,
        };
      } catch (error) {
        this.logger.warn('WeCom aibot_respond_msg failed; falling back to proactive send', {
          chatId: ctx.chatId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    const fallbackTarget: OutboundTarget = {
      chatId: options?.fallbackTarget?.chatId ?? ctx.chatId,
      chatType: options?.fallbackTarget?.chatType ?? ctx.chatType,
    };
    return this.send(fallbackTarget, content);
  }

  async send(target: OutboundTarget, content: OutboundMessage): Promise<SendResult> {
    if (!target.chatId || target.chatId.trim() === '') {
      throw new BridgeError('INVALID_REQUEST', 400, 'Target chatId is required');
    }
    if (!this.wsClient.isConnected) {
      throw new BridgeError(
        'ADAPTER_DISCONNECTED',
        503,
        'WeCom WebSocket client is not connected',
      );
    }

    try {
      const ack = await this.wsClient.sendMessage(target.chatId, {
        msgtype: 'markdown',
        markdown: { content: content.text },
      });
      this.assertAckSuccess(ack, 'aibot_send_msg');
      return {
        ok: true,
        adapter: this.name,
        chatId: target.chatId,
        deliveryMethod: 'aibot_send_msg',
        messageId: ack?.headers?.req_id,
      };
    } catch (error) {
      if (error instanceof BridgeError) {
        throw error;
      }
      throw new BridgeError(
        'UPSTREAM_ERROR',
        502,
        `WeCom send failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  status(): AdapterStatus {
    const connected = Boolean(this.wsClient.isConnected);
    const effectiveState: AdapterConnectionState = this.manualStop
      ? 'stopped'
      : connected && this.state === 'connecting'
        ? 'connected'
        : this.state;

    return {
      adapter: this.name,
      accountId: this.accountId,
      connected,
      state: effectiveState,
      ...(this.startedAt ? { startedAt: this.startedAt } : {}),
      ...(this.lastEventAt ? { lastEventAt: this.lastEventAt } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
      details: {
        cachedReplyTokens: this.replyCache.size(),
      },
    };
  }

  private bindWsListeners(): void {
    if (this.listenersBound) {
      return;
    }
    this.wsClient.on('connected', this.handleConnected);
    this.wsClient.on('authenticated', this.handleAuthenticated);
    this.wsClient.on('disconnected', this.handleDisconnected);
    this.wsClient.on('reconnecting', this.handleReconnecting);
    this.wsClient.on('error', this.handleError);
    this.wsClient.on('event.disconnected_event', this.handleServerKick);
    this.wsClient.on('message', this.handleInboundMessage);
    this.listenersBound = true;
  }

  private unbindWsListeners(): void {
    if (!this.listenersBound) {
      return;
    }
    if (this.wsClient.off) {
      this.wsClient.off('connected', this.handleConnected);
      this.wsClient.off('authenticated', this.handleAuthenticated);
      this.wsClient.off('disconnected', this.handleDisconnected);
      this.wsClient.off('reconnecting', this.handleReconnecting);
      this.wsClient.off('error', this.handleError);
      this.wsClient.off('event.disconnected_event', this.handleServerKick);
      this.wsClient.off('message', this.handleInboundMessage);
    } else if (this.wsClient.removeAllListeners) {
      this.wsClient.removeAllListeners();
    }
    this.listenersBound = false;
  }

  private async processInboundFrame(frame: WsFrame<BaseMessage>): Promise<void> {
    this.touchEvent();
    const body = frame.body;
    if (!body || typeof body.msgid !== 'string' || body.msgid.trim() === '') {
      this.logger.warn('Ignoring malformed WeCom message frame without msgid');
      return;
    }

    const messageId = body.msgid.trim();
    if (this.isDuplicateMessage(messageId)) {
      this.logger.debug('Ignoring duplicate WeCom message', { messageId });
      return;
    }

    const target = resolveWeComTarget(body);
    if (!target) {
      this.logger.warn('Ignoring WeCom message frame without sender userid', { messageId });
      return;
    }

    const replyContext = this.replyCache.save({
      reqId: frame.headers?.req_id,
      responseUrl: body.response_url,
      chatId: target.chatId,
      chatType: target.chatType,
      messageId,
    });

    const normalized = normalizeWeComFrame(frame, {
      accountId: this.accountId,
      replyToken: replyContext.replyToken,
      now: this.nowFn(),
    });
    if (!normalized) {
      return;
    }

    await this.emitMessage(normalized);
  }

  private async emitMessage(message: InboundMessage): Promise<void> {
    const results = await Promise.allSettled(
      Array.from(this.listeners).map(async (handler) => handler(message)),
    );
    for (const result of results) {
      if (result.status === 'rejected') {
        this.logger.error('WeCom inbound listener threw an error', {
          messageId: message.messageId,
          error: result.reason instanceof Error ? result.reason.message : String(result.reason),
        });
      }
    }
  }

  private isDuplicateMessage(messageId: string): boolean {
    const now = this.nowFn();
    for (const [id, expiresAt] of this.seenMessageIds) {
      if (now >= expiresAt) {
        this.seenMessageIds.delete(id);
      }
    }

    const existing = this.seenMessageIds.get(messageId);
    if (existing !== undefined && now < existing) {
      return true;
    }

    this.seenMessageIds.set(messageId, now + this.dedupeTtlMs);
    while (this.seenMessageIds.size > MAX_DEDUPE_ENTRIES) {
      const oldest = this.seenMessageIds.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.seenMessageIds.delete(oldest);
    }
    return false;
  }

  private async postResponseUrl(url: string, content: string): Promise<void> {
    const res = await this.fetchFn(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        msgtype: 'markdown',
        markdown: { content },
      }),
      signal: AbortSignal.timeout(10_000),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`);
    }

    const bodyText = await res.text().catch(() => '');
    if (bodyText.trim().startsWith('{')) {
      try {
        const parsed = JSON.parse(bodyText) as { errcode?: number; errmsg?: string };
        if (typeof parsed.errcode === 'number' && parsed.errcode !== 0) {
          throw new Error(`errcode=${parsed.errcode} errmsg=${parsed.errmsg ?? 'unknown'}`);
        }
      } catch (err) {
        if (err instanceof SyntaxError) {
          return;
        }
        throw err;
      }
    }
  }

  private assertAckSuccess(ack: WsFrame | undefined, operation: string): void {
    if (ack && typeof ack.errcode === 'number' && ack.errcode !== 0) {
      throw new BridgeError(
        'UPSTREAM_ERROR',
        502,
        `WeCom ${operation} rejected with errcode=${ack.errcode}: ${ack.errmsg ?? 'unknown error'}`,
      );
    }
  }

  private touchEvent(): void {
    this.lastEventAt = new Date(this.nowFn()).toISOString();
  }
}
