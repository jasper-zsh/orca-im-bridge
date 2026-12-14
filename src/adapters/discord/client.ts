import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import type { AppLogger } from '../../logger.js';
import { requestViaConnectProxy, type OutboundHttpResponse } from '../../utils/outbound-http.js';
import { BridgeError, type OutboundMedia } from '../types.js';

export const DEFAULT_DISCORD_API_BASE_URL = 'https://discord.com/api/v10';
export const DEFAULT_DISCORD_USER_AGENT =
  'orca-im-bridge (https://github.com/jasper-zsh/orca-im-bridge, 0.1.0)';

const DISCORD_SNOWFLAKE_RE = /^\d{17,20}$/;

export interface DiscordUser {
  id: string;
  username: string;
  globalName?: string;
  bot?: boolean;
}

export interface DiscordSentMessage {
  messageId?: string;
  channelId?: string;
}

export interface DiscordSendPayload {
  content?: string;
  media?: OutboundMedia;
}

export interface DiscordClientOptions {
  botToken?: string;
  webhooks?: Record<string, string>;
  apiBaseUrl?: string;
  outboundProxyUrl?: string;
  tlsCa?: string | Buffer | Array<string | Buffer>;
  requestTimeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  maxRetryAfterMs?: number;
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  logger?: AppLogger;
}

interface DiscordErrorPayload {
  code?: number;
  message?: string;
  retry_after?: number;
  global?: boolean;
}

interface DiscordMessageResponse {
  id?: string;
  channel_id?: string;
}

interface DiscordUserResponse {
  id?: string;
  username?: string;
  global_name?: string | null;
  bot?: boolean;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isValidDiscordSnowflake(value: string): boolean {
  return DISCORD_SNOWFLAKE_RE.test(value.trim());
}

/**
 * Sanitizes URLs for errors/logs by redacting proxy credentials, query tokens,
 * and Discord webhook secret path segments (`/webhooks/<id>/<token>`).
 */
export function sanitizeDiscordUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) {
      parsed.username = '***';
      parsed.password = '***';
    }
    parsed.pathname = parsed.pathname.replace(/(\/webhooks\/[^/]+\/)([^/]+)/i, '$1[REDACTED]');
    for (const key of ['token', 'access_token', 'secret', 'bot_token']) {
      if (parsed.searchParams.has(key)) {
        parsed.searchParams.set(key, '[REDACTED]');
      }
    }
    return parsed.toString();
  } catch {
    return '<invalid-url>';
  }
}

function appendWaitTrue(webhookUrl: string): string {
  const parsed = new URL(webhookUrl);
  parsed.searchParams.set('wait', 'true');
  return parsed.toString();
}

function extractWebhookToken(rawUrl: string): string | undefined {
  try {
    const parsed = new URL(rawUrl);
    const match = /\/webhooks\/[^/]+\/([^/]+)/i.exec(parsed.pathname);
    return match?.[1];
  } catch {
    return undefined;
  }
}

function guessContentType(filename: string, mediaType: 'image' | 'file'): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.mp4')) return 'video/mp4';
  if (lower.endsWith('.webm')) return 'video/webm';
  if (lower.endsWith('.mov')) return 'video/quicktime';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.json')) return 'application/json; charset=utf-8';
  if (lower.endsWith('.txt') || lower.endsWith('.md')) return 'text/plain; charset=utf-8';
  return mediaType === 'image' ? 'image/png' : 'application/octet-stream';
}

function buildDiscordMultipartBody(options: {
  content?: string;
  filename: string;
  mimeType: string;
  fileData: Buffer;
}): { body: Buffer; contentType: string } {
  const boundary = `----OrcaImBridgeDiscord${randomBytes(12).toString('hex')}`;
  const safeFilename = options.filename.replace(/["\r\n]/g, '_');

  const payloadJson = JSON.stringify({
    ...(options.content !== undefined && options.content.length > 0
      ? { content: options.content }
      : {}),
    attachments: [{ id: 0, filename: safeFilename }],
  });

  const jsonPart = Buffer.from(
    `--${boundary}\r\n` +
      'Content-Disposition: form-data; name="payload_json"\r\n' +
      'Content-Type: application/json; charset=utf-8\r\n\r\n' +
      `${payloadJson}\r\n`,
    'utf8',
  );

  const fileHeader = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="files[0]"; filename="${safeFilename}"\r\n` +
      `Content-Type: ${options.mimeType}\r\n\r\n`,
    'utf8',
  );

  const footer = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');

  return {
    body: Buffer.concat([jsonPart, fileHeader, options.fileData, footer]),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

function parseJsonSafe<T>(body: Buffer): T | undefined {
  const text = body.toString('utf8').trim();
  if (!text) {
    return undefined;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

function parseRetryAfterMs(
  headers: Record<string, string>,
  errorPayload: DiscordErrorPayload | undefined,
  fallbackMs: number,
  maxRetryAfterMs: number,
): number {
  if (
    typeof errorPayload?.retry_after === 'number' &&
    Number.isFinite(errorPayload.retry_after) &&
    errorPayload.retry_after >= 0
  ) {
    return Math.min(maxRetryAfterMs, Math.ceil(errorPayload.retry_after * 1000));
  }

  const headerVal = headers['retry-after'] ?? headers['x-ratelimit-reset-after'];
  if (headerVal) {
    const asNum = Number(headerVal);
    if (Number.isFinite(asNum) && asNum >= 0) {
      return Math.min(maxRetryAfterMs, Math.ceil(asNum * 1000));
    }
    const asDate = Date.parse(headerVal);
    if (Number.isFinite(asDate)) {
      return Math.min(maxRetryAfterMs, Math.max(0, asDate - Date.now()));
    }
  }

  return Math.min(maxRetryAfterMs, fallbackMs);
}

/**
 * Pure outbound Discord REST API v10 & Webhook HTTP client.
 * Supports Bot Token REST delivery, per-channel Webhook delivery (`?wait=true`),
 * HTTP 429 `retry_after` backoff, transient 5xx/network retries, multipart file
 * uploads, optional HTTP CONNECT outbound proxy, and strict secret redaction.
 */
export class DiscordClient {
  private readonly botToken?: string;
  private readonly webhooks = new Map<string, string>();
  private readonly apiBaseUrl: string;
  private readonly outboundProxyUrl?: URL;
  private readonly tlsCa?: string | Buffer | Array<string | Buffer>;
  private readonly requestTimeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly maxRetryAfterMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly logger?: AppLogger;
  private readonly secretLiterals: string[];

  constructor(options: DiscordClientOptions) {
    this.botToken = options.botToken?.trim() || undefined;
    this.apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_DISCORD_API_BASE_URL).replace(/\/+$/, '');
    this.outboundProxyUrl = options.outboundProxyUrl ? new URL(options.outboundProxyUrl) : undefined;
    this.tlsCa = options.tlsCa;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
    this.maxRetries = options.maxRetries ?? 4;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 500;
    this.maxRetryAfterMs = options.maxRetryAfterMs ?? 30_000;
    this.fetchFn = options.fetchFn ?? fetch;
    this.sleepFn = options.sleepFn ?? defaultSleep;
    this.logger = options.logger?.child('discord-client');

    const secrets = new Set<string>();
    if (this.botToken) {
      secrets.add(this.botToken);
    }
    for (const [channelId, rawUrl] of Object.entries(options.webhooks ?? {})) {
      const cleanChannel = channelId.trim();
      const cleanUrl = rawUrl.trim();
      if (!cleanChannel || !cleanUrl) continue;
      this.webhooks.set(cleanChannel, cleanUrl);
      const tokenSeg = extractWebhookToken(cleanUrl);
      if (tokenSeg && tokenSeg.length >= 6) {
        secrets.add(tokenSeg);
      }
    }
    if (this.outboundProxyUrl) {
      if (this.outboundProxyUrl.password) {
        secrets.add(this.outboundProxyUrl.password);
        try {
          secrets.add(decodeURIComponent(this.outboundProxyUrl.password));
        } catch {
          // Ignore malformed percent-encoding.
        }
      }
      if (this.outboundProxyUrl.username && this.outboundProxyUrl.password) {
        secrets.add(`${this.outboundProxyUrl.username}:${this.outboundProxyUrl.password}`);
      }
    }
    // Longest first so partial tokens never leave remnants behind.
    this.secretLiterals = Array.from(secrets)
      .filter((s) => s.length > 0)
      .sort((a, b) => b.length - a.length);
  }

  hasProxy(): boolean {
    return Boolean(this.outboundProxyUrl);
  }

  hasBotToken(): boolean {
    return Boolean(this.botToken);
  }

  hasWebhook(channelId: string): boolean {
    return this.webhooks.has(channelId);
  }

  getWebhookUrl(channelId: string): string | undefined {
    return this.webhooks.get(channelId);
  }

  webhookChannelIds(): string[] {
    return Array.from(this.webhooks.keys());
  }

  /**
   * Scrubs all configured secrets (bot token, webhook tokens, proxy credentials)
   * and generic secret patterns from diagnostic strings.
   */
  scrubSecrets(input: string): string {
    let out = input
      .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1***:***@')
      .replace(/(\/webhooks\/[^/\s?#]+\/)([^/\s?#]+)/gi, '$1[REDACTED]')
      .replace(/\b(Bot|Bearer)\s+[A-Za-z0-9._-]{8,}/g, '$1 [REDACTED]');
    for (const literal of this.secretLiterals) {
      if (out.includes(literal)) {
        out = out.split(literal).join('[REDACTED]');
      }
    }
    return out;
  }

  async getCurrentUser(options: { maxRetries?: number } = {}): Promise<DiscordUser> {
    if (!this.botToken) {
      throw new BridgeError('INVALID_REQUEST', 400, 'Discord botToken is not configured');
    }
    const url = `${this.apiBaseUrl}/users/@me`;
    const res = await this.executeWithRetry(
      'GET',
      url,
      {
        headers: {
          Authorization: `Bot ${this.botToken}`,
          'User-Agent': DEFAULT_DISCORD_USER_AGENT,
        },
        maxRetries: options.maxRetries ?? Math.min(1, this.maxRetries),
        label: 'GET /users/@me',
      },
    );

    const parsed = parseJsonSafe<DiscordUserResponse>(res.body);
    if (!parsed?.id || !parsed.username) {
      throw new BridgeError(
        'UPSTREAM_ERROR',
        502,
        'Discord GET /users/@me response missing id or username',
      );
    }

    return {
      id: parsed.id,
      username: parsed.username,
      ...(parsed.global_name ? { globalName: parsed.global_name } : {}),
      ...(typeof parsed.bot === 'boolean' ? { bot: parsed.bot } : {}),
    };
  }

  async sendChannelMessage(
    channelId: string,
    payload: DiscordSendPayload,
  ): Promise<DiscordSentMessage> {
    if (!this.botToken) {
      throw new BridgeError('INVALID_REQUEST', 400, 'Discord botToken is not configured');
    }
    if (!isValidDiscordSnowflake(channelId)) {
      throw new BridgeError(
        'INVALID_REQUEST',
        400,
        `Invalid Discord channel ID "${channelId}" (expected 17-20 digit snowflake)`,
      );
    }

    const url = `${this.apiBaseUrl}/channels/${channelId}/messages`;
    const encoded = await this.encodePayload(payload);
    const res = await this.executeWithRetry('POST', url, {
      headers: {
        Authorization: `Bot ${this.botToken}`,
        'User-Agent': DEFAULT_DISCORD_USER_AGENT,
        'Content-Type': encoded.contentType,
      },
      body: encoded.body,
      label: `POST /channels/${channelId}/messages`,
    });

    const parsed = parseJsonSafe<DiscordMessageResponse>(res.body);
    return {
      ...(parsed?.id ? { messageId: parsed.id } : {}),
      channelId: parsed?.channel_id ?? channelId,
    };
  }

  async sendWebhookMessage(
    webhookUrl: string,
    payload: DiscordSendPayload,
  ): Promise<DiscordSentMessage> {
    const targetUrl = appendWaitTrue(webhookUrl);
    const encoded = await this.encodePayload(payload);
    const res = await this.executeWithRetry('POST', targetUrl, {
      headers: {
        'User-Agent': DEFAULT_DISCORD_USER_AGENT,
        'Content-Type': encoded.contentType,
      },
      body: encoded.body,
      label: `POST ${sanitizeDiscordUrl(targetUrl)}`,
    });

    const parsed = parseJsonSafe<DiscordMessageResponse>(res.body);
    return {
      ...(parsed?.id ? { messageId: parsed.id } : {}),
      ...(parsed?.channel_id ? { channelId: parsed.channel_id } : {}),
    };
  }

  async sendMessage(
    channelId: string,
    payload: DiscordSendPayload,
  ): Promise<DiscordSentMessage & { deliveryMethod: string }> {
    const webhookUrl = this.webhooks.get(channelId);
    if (webhookUrl) {
      const sent = await this.sendWebhookMessage(webhookUrl, payload);
      return {
        ...sent,
        deliveryMethod: payload.media ? 'discord_webhook_media' : 'discord_webhook',
      };
    }

    if (this.botToken) {
      const sent = await this.sendChannelMessage(channelId, payload);
      return {
        ...sent,
        deliveryMethod: payload.media ? 'discord_bot_rest_media' : 'discord_bot_rest',
      };
    }

    throw new BridgeError(
      'INVALID_REQUEST',
      400,
      `No Discord webhook configured for channel "${channelId}" and no botToken is set`,
    );
  }

  private async encodePayload(
    payload: DiscordSendPayload,
  ): Promise<{ body: Buffer; contentType: string }> {
    if (payload.media) {
      let fileData: Buffer;
      try {
        fileData = await readFile(payload.media.filePath);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new BridgeError(
          'INVALID_REQUEST',
          400,
          this.scrubSecrets(`Failed to read Discord attachment file "${payload.media.filePath}": ${reason}`),
        );
      }
      const filename = payload.media.filename?.trim() || basename(payload.media.filePath);
      const mimeType = guessContentType(filename, payload.media.type);
      return buildDiscordMultipartBody({
        content: payload.content,
        filename,
        mimeType,
        fileData,
      });
    }

    const content = payload.content ?? '';
    return {
      body: Buffer.from(JSON.stringify({ content }), 'utf8'),
      contentType: 'application/json; charset=utf-8',
    };
  }

  private async executeWithRetry(
    method: 'GET' | 'POST',
    rawUrl: string,
    options: {
      headers: Record<string, string>;
      body?: Buffer;
      maxRetries?: number;
      label: string;
    },
  ): Promise<OutboundHttpResponse> {
    const maxRetries = options.maxRetries ?? this.maxRetries;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      let httpRes: OutboundHttpResponse;
      try {
        httpRes = await this.httpRequest(method, rawUrl, {
          headers: options.headers,
          body: options.body,
        });
      } catch (error) {
        const message = this.scrubSecrets(error instanceof Error ? error.message : String(error));
        // Deterministic proxy CONNECT auth/policy rejections (403/407) should fail immediately.
        const isDeterministicProxyReject = /CONNECT rejected .* HTTP 40[37]\b/.test(message);
        if (!isDeterministicProxyReject && attempt < maxRetries) {
          const delayMs = Math.min(10_000, this.retryBaseDelayMs * 2 ** attempt);
          this.logger?.warn('Discord request failed transiently; retrying', {
            endpoint: options.label,
            attempt: attempt + 1,
            maxRetries,
            delayMs,
            error: message,
          });
          await this.sleepFn(delayMs);
          continue;
        }
        throw new BridgeError('UPSTREAM_ERROR', 502, message);
      }

      if (httpRes.statusCode >= 200 && httpRes.statusCode < 300) {
        return httpRes;
      }

      const errorPayload = parseJsonSafe<DiscordErrorPayload>(httpRes.body);

      if (httpRes.statusCode === 429) {
        if (attempt < maxRetries) {
          const fallbackMs = this.retryBaseDelayMs * 2 ** attempt;
          const waitMs = parseRetryAfterMs(
            httpRes.headers,
            errorPayload,
            fallbackMs,
            this.maxRetryAfterMs,
          );
          this.logger?.warn('Discord rate limited (HTTP 429); backing off', {
            endpoint: options.label,
            attempt: attempt + 1,
            maxRetries,
            retryAfterMs: waitMs,
            global: Boolean(errorPayload?.global),
          });
          await this.sleepFn(waitMs);
          continue;
        }
        throw new BridgeError(
          'UPSTREAM_ERROR',
          502,
          this.scrubSecrets(
            `Discord ${options.label} rate limited (HTTP 429) after ${maxRetries} retries`,
          ),
        );
      }

      if (httpRes.statusCode >= 500 && httpRes.statusCode <= 599) {
        if (attempt < maxRetries) {
          const delayMs = Math.min(10_000, this.retryBaseDelayMs * 2 ** attempt);
          this.logger?.warn('Discord upstream 5xx; retrying', {
            endpoint: options.label,
            statusCode: httpRes.statusCode,
            attempt: attempt + 1,
            maxRetries,
            delayMs,
          });
          await this.sleepFn(delayMs);
          continue;
        }
      }

      const detailParts: string[] = [];
      if (typeof errorPayload?.code === 'number') {
        detailParts.push(`code ${errorPayload.code}`);
      }
      if (typeof errorPayload?.message === 'string' && errorPayload.message.trim() !== '') {
        detailParts.push(errorPayload.message.trim());
      }
      const suffix = detailParts.length > 0 ? ` (${detailParts.join(': ')})` : '';
      throw new BridgeError(
        'UPSTREAM_ERROR',
        502,
        this.scrubSecrets(`Discord ${options.label} returned HTTP ${httpRes.statusCode}${suffix}`),
      );
    }

    throw new BridgeError(
      'UPSTREAM_ERROR',
      502,
      this.scrubSecrets(`Discord ${options.label} exhausted retry attempts`),
    );
  }

  private async httpRequest(
    method: 'GET' | 'POST',
    rawUrl: string,
    options: {
      headers?: Record<string, string>;
      body?: Buffer;
    } = {},
  ): Promise<OutboundHttpResponse> {
    if (this.outboundProxyUrl) {
      try {
        return await requestViaConnectProxy(this.outboundProxyUrl, new URL(rawUrl), {
          method,
          headers: options.headers,
          body: options.body,
          timeoutMs: this.requestTimeoutMs,
          tlsCa: this.tlsCa,
        });
      } catch (error) {
        const reason = this.scrubSecrets(error instanceof Error ? error.message : String(error));
        throw new Error(
          `Discord request via outbound proxy failed for ${sanitizeDiscordUrl(rawUrl)}: ${reason}`,
        );
      }
    }

    let response: Response;
    try {
      response = await this.fetchFn(rawUrl, {
        method,
        headers: options.headers,
        ...(options.body ? { body: new Uint8Array(options.body) } : {}),
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
    } catch (error) {
      const reason = this.scrubSecrets(error instanceof Error ? error.message : String(error));
      throw new Error(`Discord request failed for ${sanitizeDiscordUrl(rawUrl)}: ${reason}`);
    }

    const arrayBuf = await response.arrayBuffer();
    const buf = Buffer.from(arrayBuf);
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });

    return {
      statusCode: response.status,
      headers,
      body: buf,
    };
  }
}
