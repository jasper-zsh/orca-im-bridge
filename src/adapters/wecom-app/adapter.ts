import { randomUUID } from 'node:crypto';
import { mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AppLogger } from '../../logger.js';
import { chunkMarkdown } from '../../utils/markdown-chunker.js';
import { formatReplyToken } from '../registry.js';
import {
  BridgeError,
  type AdapterConnectionState,
  type AdapterStatus,
  type IMAdapter,
  type InboundAttachment,
  type InboundMessage,
  type InboundMessageHandler,
  type OutboundMessage,
  type OutboundTarget,
  type ReplyOptions,
  type SendResult,
} from '../types.js';
import { WeComAppCallbackServer, type CallbackServerAddress } from './callback-server.js';
import { WeComAppClient } from './client.js';
import {
  chunkPlainText,
  DEFAULT_WECOM_APP_MAX_TEXT_BYTES,
  renderMarkdownForWeChatPlugin,
} from './text-renderer.js';
import type { WeComAppPlainMessage } from './xml.js';

export type WeComAppRenderMode = 'wechat-plugin-text' | 'markdown';

export interface WeComAppAdapterOptions {
  corpId: string;
  agentId: number;
  secret: string;
  token: string;
  encodingAesKey: string;
  allowedUsers?: string[];
  defaultChatId?: string;
  defaultChatLabel?: string;
  callback?: {
    listenHost?: string;
    listenPort?: number;
    path?: string;
    maxBodyBytes?: number;
  };
  outboundProxyUrl?: string;
  apiBaseUrl?: string;
  renderMode?: WeComAppRenderMode;
  maxTextBytes?: number;
  chunkDelayMs?: number;
  tokenRefreshMarginSec?: number;
  dedupeTtlMs?: number;
  dedupeMaxEntries?: number;
  mediaDir?: string;
  mediaRetentionHours?: number;
  mediaMaxDownloadBytes?: number;
  requestTimeoutMs?: number;
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  now?: () => number;
  logger?: AppLogger;
}

const DEFAULT_DEDUPE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_DEDUPE_MAX_ENTRIES = 2048;
const DEFAULT_CHUNK_DELAY_MS = 200;
const DEFAULT_MEDIA_RETENTION_HOURS = 24;
const DEFAULT_MEDIA_MAX_BYTES = 10 * 1024 * 1024;
const REPLY_TOKEN_PREFIX = 'wecom-app';

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extensionFromContentType(contentType: string): string {
  const lower = contentType.toLowerCase();
  if (lower.includes('image/png')) return '.png';
  if (lower.includes('image/jpeg') || lower.includes('image/jpg')) return '.jpg';
  if (lower.includes('image/gif')) return '.gif';
  if (lower.includes('image/webp')) return '.webp';
  if (lower.includes('application/pdf')) return '.pdf';
  return '.bin';
}

/**
 * WeCom self-built application adapter (HTTP callback + server API).
 * Supports bidirectional messaging and unlimited proactive pushes in both the
 * WeCom client and personal WeChat via WeCom's WeChat Plugin (micro-workbench).
 */
export class WeComAppAdapter implements IMAdapter {
  readonly name = REPLY_TOKEN_PREFIX;
  readonly accountId: string;
  readonly defaultChatId?: string;
  readonly defaultChatLabel?: string;

  private readonly options: WeComAppAdapterOptions;
  private readonly logger: AppLogger;
  private readonly client: WeComAppClient;
  private readonly callbackServer: WeComAppCallbackServer;
  private readonly listeners = new Set<InboundMessageHandler>();
  private readonly allowedUsers: Set<string>;
  private readonly allowAllUsers: boolean;
  private readonly seenMessages = new Map<string, number>();
  private readonly replyTargets = new Map<string, { chatId: string; expiresAt: number }>();
  private readonly renderMode: WeComAppRenderMode;
  private readonly maxTextBytes: number;
  private readonly chunkDelayMs: number;
  private readonly dedupeTtlMs: number;
  private readonly dedupeMaxEntries: number;
  private readonly mediaDir?: string;
  private readonly mediaRetentionMs: number;
  private readonly mediaMaxDownloadBytes: number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly now: () => number;

  private state: AdapterConnectionState = 'stopped';
  private startedAt?: string;
  private lastEventAt?: string;
  private lastError?: string;
  private callbackAddress?: CallbackServerAddress;

  constructor(options: WeComAppAdapterOptions) {
    this.options = options;
    this.accountId = `${options.corpId}:${options.agentId}`;
    this.defaultChatId = options.defaultChatId?.trim() || undefined;
    this.defaultChatLabel = options.defaultChatLabel?.trim() || undefined;
    this.logger = (options.logger ?? new AppLogger()).child('wecom-app');
    this.renderMode = options.renderMode ?? 'wechat-plugin-text';
    this.maxTextBytes = options.maxTextBytes ?? DEFAULT_WECOM_APP_MAX_TEXT_BYTES;
    this.chunkDelayMs = options.chunkDelayMs ?? DEFAULT_CHUNK_DELAY_MS;
    this.dedupeTtlMs = options.dedupeTtlMs ?? DEFAULT_DEDUPE_TTL_MS;
    this.dedupeMaxEntries = options.dedupeMaxEntries ?? DEFAULT_DEDUPE_MAX_ENTRIES;
    this.mediaDir = options.mediaDir?.trim() || undefined;
    this.mediaRetentionMs = (options.mediaRetentionHours ?? DEFAULT_MEDIA_RETENTION_HOURS) * 3600 * 1000;
    this.mediaMaxDownloadBytes = options.mediaMaxDownloadBytes ?? DEFAULT_MEDIA_MAX_BYTES;
    this.sleepFn = options.sleepFn ?? defaultSleep;
    this.now = options.now ?? Date.now;

    const rawAllowed = (options.allowedUsers ?? []).map((u) => u.trim()).filter((u) => u.length > 0);
    this.allowAllUsers = rawAllowed.includes('*');
    this.allowedUsers = new Set(rawAllowed.filter((u) => u !== '*'));

    this.client = new WeComAppClient({
      corpId: options.corpId,
      agentId: options.agentId,
      secret: options.secret,
      apiBaseUrl: options.apiBaseUrl,
      outboundProxyUrl: options.outboundProxyUrl,
      tokenRefreshMarginSec: options.tokenRefreshMarginSec,
      requestTimeoutMs: options.requestTimeoutMs,
      fetchFn: options.fetchFn,
      now: options.now,
    });

    this.callbackServer = new WeComAppCallbackServer({
      listenHost: options.callback?.listenHost ?? '127.0.0.1',
      listenPort: options.callback?.listenPort ?? 14191,
      path: options.callback?.path ?? '/wecom-app/callback',
      maxBodyBytes: options.callback?.maxBodyBytes,
      corpId: options.corpId,
      agentId: options.agentId,
      token: options.token,
      encodingAesKey: options.encodingAesKey,
      onMessage: (msg) => {
        void this.processInboundAsync(msg);
      },
      logger: this.logger,
    });
  }

  getCallbackAddress(): CallbackServerAddress | undefined {
    return this.callbackAddress;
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
    this.lastError = undefined;
    try {
      if (this.mediaDir) {
        await mkdir(this.mediaDir, { recursive: true, mode: 0o700 });
      }
      this.callbackAddress = await this.callbackServer.start();
      this.startedAt = new Date(this.now()).toISOString();
      this.state = 'connected';
      this.logger.info('WeCom self-built app adapter started', {
        agentId: this.options.agentId,
        proxyConfigured: this.client.hasProxy(),
        renderMode: this.renderMode,
        maxTextBytes: this.maxTextBytes,
      });
    } catch (error) {
      this.state = 'error';
      this.lastError = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  async stop(): Promise<void> {
    await this.callbackServer.stop();
    this.callbackAddress = undefined;
    this.state = 'stopped';
  }

  async reply(
    replyToken: string,
    content: OutboundMessage,
    options?: ReplyOptions,
  ): Promise<SendResult> {
    const cached = this.replyTargets.get(replyToken);
    const targetChatId =
      (cached && cached.expiresAt > this.now() ? cached.chatId : undefined) ??
      options?.fallbackTarget?.chatId ??
      this.defaultChatId;

    if (!targetChatId) {
      throw new BridgeError(
        'REPLY_TOKEN_NOT_FOUND',
        404,
        'WeCom app reply_token was not found or expired and no fallback chat_id was provided',
      );
    }

    return this.send({ chatId: targetChatId, chatType: 'direct' }, content);
  }

  async send(target: OutboundTarget, content: OutboundMessage): Promise<SendResult> {
    if (this.state !== 'connected') {
      throw new BridgeError('ADAPTER_DISCONNECTED', 503, 'WeCom self-built app adapter is not running');
    }

    const chatId = target.chatId.trim();
    if (!chatId) {
      throw new BridgeError('INVALID_REQUEST', 400, 'Target chatId is required');
    }

    const messageIds: string[] = [];
    const deliveryMethods: string[] = [];

    if (content.media) {
      const uploaded = await this.client.uploadMedia(
        content.media.type,
        content.media.filePath,
        content.media.filename,
      );
      const mediaResult = await this.client.sendMedia(chatId, content.media.type, uploaded.mediaId);
      if (mediaResult.messageId) {
        messageIds.push(mediaResult.messageId);
      }
      deliveryMethods.push(`wecom_app_${content.media.type}`);
    }

    const rawText = content.text?.trim() ?? '';
    if (rawText.length > 0) {
      const useMarkdown = this.renderMode === 'markdown' && content.format === 'markdown';
      if (useMarkdown) {
        const chunks = chunkMarkdown(rawText, { maxBytes: this.maxTextBytes });
        for (let idx = 0; idx < chunks.length; idx += 1) {
          if (idx > 0 && this.chunkDelayMs > 0) {
            await this.sleepFn(this.chunkDelayMs);
          }
          const res = await this.client.sendMarkdown(chatId, chunks[idx]!);
          if (res.messageId) {
            messageIds.push(res.messageId);
          }
          deliveryMethods.push('wecom_app_markdown');
        }
      } else {
        const rendered =
          content.format === 'text' ? rawText : renderMarkdownForWeChatPlugin(rawText);
        const chunks = chunkPlainText(rendered, { maxBytes: this.maxTextBytes });
        for (let idx = 0; idx < chunks.length; idx += 1) {
          if (idx > 0 && this.chunkDelayMs > 0) {
            await this.sleepFn(this.chunkDelayMs);
          }
          const res = await this.client.sendText(chatId, chunks[idx]!);
          if (res.messageId) {
            messageIds.push(res.messageId);
          }
          deliveryMethods.push('wecom_app_text');
        }
      }
    }

    if (deliveryMethods.length === 0) {
      throw new BridgeError('INVALID_REQUEST', 400, 'Either text or media is required');
    }

    return {
      ok: true,
      adapter: this.name,
      chatId,
      deliveryMethod: deliveryMethods[0]!,
      ...(messageIds[0] ? { messageId: messageIds[0] } : {}),
      chunkCount: deliveryMethods.length,
      ...(messageIds.length > 0 ? { messageIds } : {}),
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
        agentId: this.options.agentId,
        callbackListening: Boolean(this.callbackAddress),
        callbackPort: this.callbackAddress?.port,
        proxyConfigured: this.client.hasProxy(),
        tokenValid: this.client.hasValidCachedToken(),
        renderMode: this.renderMode,
        maxTextBytes: this.maxTextBytes,
        defaultChatConfigured: Boolean(this.defaultChatId),
        allowedUsersCount: this.allowAllUsers ? -1 : this.allowedUsers.size,
      },
    };
  }

  private isUserAllowed(userId: string): boolean {
    if (this.allowAllUsers) {
      return true;
    }
    return this.allowedUsers.has(userId);
  }

  private checkAndRecordDedupe(dedupeKey: string): boolean {
    const currentNow = this.now();
    for (const [key, expiresAt] of this.seenMessages.entries()) {
      if (expiresAt <= currentNow) {
        this.seenMessages.delete(key);
      }
    }

    const existing = this.seenMessages.get(dedupeKey);
    if (existing !== undefined && existing > currentNow) {
      return true;
    }

    while (this.seenMessages.size >= this.dedupeMaxEntries) {
      const oldestKey = this.seenMessages.keys().next().value;
      if (!oldestKey) break;
      this.seenMessages.delete(oldestKey);
    }

    this.seenMessages.set(dedupeKey, currentNow + this.dedupeTtlMs);
    return false;
  }

  private storeReplyTarget(replyToken: string, chatId: string): void {
    const currentNow = this.now();
    for (const [key, entry] of this.replyTargets.entries()) {
      if (entry.expiresAt <= currentNow) {
        this.replyTargets.delete(key);
      }
    }
    while (this.replyTargets.size >= 1024) {
      const oldestKey = this.replyTargets.keys().next().value;
      if (!oldestKey) break;
      this.replyTargets.delete(oldestKey);
    }
    this.replyTargets.set(replyToken, { chatId, expiresAt: currentNow + 24 * 3600 * 1000 });
  }

  private async processInboundAsync(msg: WeComAppPlainMessage): Promise<void> {
    if (msg.msgType === 'event') {
      this.logger.debug('Ignored WeCom app event callback', {
        fromUser: msg.fromUserName,
        event: msg.event,
      });
      return;
    }

    if (!this.isUserAllowed(msg.fromUserName)) {
      this.logger.warn('Rejected WeCom app message from unauthorized sender', {
        senderId: msg.fromUserName,
        msgType: msg.msgType,
      });
      return;
    }

    const dedupeKey = msg.msgId
      ? `msg:${msg.msgId}`
      : `evt:${msg.fromUserName}:${msg.createTime}:${msg.msgType}`;
    if (this.checkAndRecordDedupe(dedupeKey)) {
      this.logger.debug('Deduplicated repeated WeCom app callback', { dedupeKey });
      return;
    }

    let text = '';
    const attachments: InboundAttachment[] = [];

    if (msg.msgType === 'text') {
      text = (msg.content ?? '').trim();
      if (!text) {
        return;
      }
    } else if (msg.msgType === 'image' && msg.mediaId) {
      if (this.mediaDir) {
        try {
          const downloaded = await this.client.downloadMedia(msg.mediaId, this.mediaMaxDownloadBytes);
          const ext = extensionFromContentType(downloaded.contentType);
          const filename = `wecom-${randomUUID()}${ext}`;
          const filePath = join(this.mediaDir, filename);
          await mkdir(this.mediaDir, { recursive: true, mode: 0o700 });
          await writeFile(filePath, downloaded.data, { mode: 0o600 });
          attachments.push({
            type: 'image',
            filePath,
            mediaId: msg.mediaId,
            mimeType: downloaded.contentType,
            sizeBytes: downloaded.data.length,
          });
          text = `[Image attached: ${filePath}]`;
          void this.cleanupOldMedia();
        } catch (error) {
          this.logger.warn('Failed to download inbound WeCom image', {
            mediaId: msg.mediaId,
            error: error instanceof Error ? error.message : String(error),
          });
          text = '[Image message received, but media download failed]';
        }
      } else {
        text = `[Image message received (mediaId=${msg.mediaId}; mediaDir not configured)]`;
      }
    } else {
      this.logger.info('Ignored unsupported WeCom app message type', {
        msgType: msg.msgType,
        senderId: msg.fromUserName,
      });
      return;
    }

    const messageId = msg.msgId ?? `${msg.fromUserName}-${msg.createTime}-${randomUUID().slice(0, 8)}`;
    const replyToken = formatReplyToken(this.name, randomUUID());
    this.storeReplyTarget(replyToken, msg.fromUserName);
    this.lastEventAt = new Date(this.now()).toISOString();

    const inbound: InboundMessage = {
      adapter: this.name,
      accountId: this.accountId,
      chatId: msg.fromUserName,
      chatType: 'direct',
      senderId: msg.fromUserName,
      messageId,
      text,
      replyToken,
      timestamp: msg.createTime * 1000,
      ...(attachments.length > 0 ? { attachments } : {}),
    };

    const results = await Promise.allSettled(
      Array.from(this.listeners).map(async (listener) => listener(inbound)),
    );
    for (const result of results) {
      if (result.status === 'rejected') {
        this.logger.warn('WeCom app inbound listener failed', {
          messageId,
          error: result.reason instanceof Error ? result.reason.message : String(result.reason),
        });
      }
    }
  }

  private async cleanupOldMedia(): Promise<void> {
    if (!this.mediaDir) {
      return;
    }
    try {
      const entries = await readdir(this.mediaDir);
      const cutoff = this.now() - this.mediaRetentionMs;
      for (const entry of entries) {
        const fullPath = join(this.mediaDir, entry);
        const info = await stat(fullPath).catch(() => null);
        if (info && info.isFile() && info.mtimeMs < cutoff) {
          await unlink(fullPath).catch(() => {});
        }
      }
    } catch {
      // Best-effort retention cleanup.
    }
  }
}
