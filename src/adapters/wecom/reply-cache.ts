import { randomUUID } from 'node:crypto';
import { formatReplyToken } from '../registry.js';
import type { ChatType } from '../types.js';

export const DEFAULT_RESPONSE_URL_TTL_MS = 55 * 60_000;
export const DEFAULT_RESPOND_MSG_TTL_MS = 5 * 60_000;
export const DEFAULT_FALLBACK_RETENTION_MS = 24 * 60 * 60_000;
export const DEFAULT_MAX_REPLY_TOKENS = 1000;

export interface WeComReplyContext {
  replyToken: string;
  reqId?: string;
  responseUrl?: string;
  chatId: string;
  chatType: ChatType;
  messageId: string;
  createdAt: number;
  responseUrlExpiresAt: number;
  respondMsgExpiresAt: number;
  fallbackExpiresAt: number;
  responseUrlUsed: boolean;
  respondMsgUsed: boolean;
}

export interface WeComReplyCacheOptions {
  responseUrlTtlMs?: number;
  respondMsgTtlMs?: number;
  fallbackRetentionMs?: number;
  maxEntries?: number;
  nowFn?: () => number;
}

export interface SaveWeComReplyInput {
  reqId?: string;
  responseUrl?: string;
  chatId: string;
  chatType: ChatType;
  messageId: string;
}

/**
 * Bounded TTL cache mapping opaque `replyToken` values to WeCom reply channels:
 * 1) WebSocket `aibot_respond_msg` using `req_id` (reusable within its TTL)
 * 2) temporary HTTP `response_url` (~1h, single-use compatibility fallback)
 * 3) long-lived `chatId` + `chatType` metadata for proactive `aibot_send_msg` fallback
 */
export class WeComReplyCache {
  private readonly entries = new Map<string, WeComReplyContext>();
  private readonly responseUrlTtlMs: number;
  private readonly respondMsgTtlMs: number;
  private readonly fallbackRetentionMs: number;
  private readonly maxEntries: number;
  private readonly nowFn: () => number;

  constructor(options: WeComReplyCacheOptions = {}) {
    this.responseUrlTtlMs = options.responseUrlTtlMs ?? DEFAULT_RESPONSE_URL_TTL_MS;
    this.respondMsgTtlMs = options.respondMsgTtlMs ?? DEFAULT_RESPOND_MSG_TTL_MS;
    this.fallbackRetentionMs = options.fallbackRetentionMs ?? DEFAULT_FALLBACK_RETENTION_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_REPLY_TOKENS;
    this.nowFn = options.nowFn ?? Date.now;
  }

  save(input: SaveWeComReplyInput): WeComReplyContext {
    this.pruneExpired();

    const now = this.nowFn();
    const replyToken = formatReplyToken('wecom', randomUUID());
    const ctx: WeComReplyContext = {
      replyToken,
      ...(input.reqId ? { reqId: input.reqId } : {}),
      ...(input.responseUrl ? { responseUrl: input.responseUrl } : {}),
      chatId: input.chatId,
      chatType: input.chatType,
      messageId: input.messageId,
      createdAt: now,
      responseUrlExpiresAt: now + this.responseUrlTtlMs,
      respondMsgExpiresAt: now + this.respondMsgTtlMs,
      fallbackExpiresAt: now + this.fallbackRetentionMs,
      responseUrlUsed: false,
      respondMsgUsed: false,
    };

    this.entries.set(replyToken, ctx);

    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.entries.delete(oldestKey);
    }

    return ctx;
  }

  get(replyToken: string): WeComReplyContext | undefined {
    const entry = this.entries.get(replyToken);
    if (!entry) {
      return undefined;
    }
    if (this.nowFn() >= entry.fallbackExpiresAt) {
      this.entries.delete(replyToken);
      return undefined;
    }
    return entry;
  }

  canUseResponseUrl(ctx: WeComReplyContext): boolean {
    return Boolean(ctx.responseUrl) && !ctx.responseUrlUsed && this.nowFn() < ctx.responseUrlExpiresAt;
  }

  canUseRespondMsg(ctx: WeComReplyContext): boolean {
    return Boolean(ctx.reqId) && this.nowFn() < ctx.respondMsgExpiresAt;
  }

  markResponseUrlUsed(replyToken: string): void {
    const entry = this.entries.get(replyToken);
    if (entry) {
      entry.responseUrlUsed = true;
    }
  }

  markRespondMsgUsed(replyToken: string): void {
    const entry = this.entries.get(replyToken);
    if (entry) {
      entry.respondMsgUsed = true;
    }
  }

  size(): number {
    this.pruneExpired();
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }

  private pruneExpired(): void {
    const now = this.nowFn();
    for (const [token, entry] of this.entries) {
      if (now >= entry.fallbackExpiresAt) {
        this.entries.delete(token);
      }
    }
  }
}
