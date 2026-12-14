import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { requestViaConnectProxy, type OutboundHttpResponse } from '../../utils/outbound-http.js';
import { BridgeError } from '../types.js';
import { WeComAppTokenManager } from './token-manager.js';

const TOKEN_RETRY_ERRCODES = new Set([40001, 40014, 42001]);
const IP_NOT_IN_WHITELIST_ERRCODE = 60020;

export interface WeComAppClientOptions {
  corpId: string;
  agentId: number;
  secret: string;
  apiBaseUrl?: string;
  outboundProxyUrl?: string;
  tlsCa?: string | Buffer | Array<string | Buffer>;
  tokenRefreshMarginSec?: number;
  requestTimeoutMs?: number;
  fetchFn?: typeof fetch;
  now?: () => number;
}

export interface WeComApiResult {
  errcode?: number;
  errmsg?: string;
  msgid?: string;
  media_id?: string;
  access_token?: string;
  expires_in?: number;
  invaliduser?: string;
}

export interface WeComDownloadedMedia {
  data: Buffer;
  contentType: string;
  filename?: string;
}

type HttpCallResponse = OutboundHttpResponse;

function sanitizeUrlForError(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) {
      parsed.username = '***';
      parsed.password = '***';
    }
    if (parsed.searchParams.has('access_token')) {
      parsed.searchParams.set('access_token', '[REDACTED]');
    }
    if (parsed.searchParams.has('corpsecret')) {
      parsed.searchParams.set('corpsecret', '[REDACTED]');
    }
    return parsed.toString();
  } catch {
    return '<invalid-url>';
  }
}

function buildMultipartFormData(
  fieldName: string,
  filename: string,
  contentType: string,
  fileData: Buffer,
): { body: Buffer; contentType: string } {
  const boundary = `----OrcaImBridge${randomBytes(12).toString('hex')}`;
  const safeFilename = filename.replace(/["\r\n]/g, '_');
  const header = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${fieldName}"; filename="${safeFilename}"\r\n` +
      `Content-Type: ${contentType}\r\n\r\n`,
    'utf8',
  );
  const footer = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return {
    body: Buffer.concat([header, fileData, footer]),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

function guessContentType(filename: string, mediaType: 'image' | 'file'): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.txt') || lower.endsWith('.md')) return 'text/plain; charset=utf-8';
  return mediaType === 'image' ? 'image/png' : 'application/octet-stream';
}

function parseContentDispositionFilename(headerValue?: string): string | undefined {
  if (!headerValue) {
    return undefined;
  }
  const match = /filename\*?=(?:UTF-8''|"([^"]+)"|([^;\s]+))/i.exec(headerValue);
  const raw = match?.[1] ?? match?.[2];
  return raw ? basename(raw) : undefined;
}

/**
 * WeCom self-built application HTTP API client with single-flight `access_token`
 * caching, automatic token-expiry retry, and optional CONNECT outbound proxy support.
 */
export class WeComAppClient {
  private readonly corpId: string;
  private readonly agentId: number;
  private readonly secret: string;
  private readonly apiBaseUrl: string;
  private readonly outboundProxyUrl?: URL;
  private readonly tlsCa?: string | Buffer | Array<string | Buffer>;
  private readonly requestTimeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly tokenManager: WeComAppTokenManager;

  constructor(options: WeComAppClientOptions) {
    this.corpId = options.corpId;
    this.agentId = options.agentId;
    this.secret = options.secret;
    this.apiBaseUrl = (options.apiBaseUrl ?? 'https://qyapi.weixin.qq.com').replace(/\/+$/, '');
    this.outboundProxyUrl = options.outboundProxyUrl ? new URL(options.outboundProxyUrl) : undefined;
    this.tlsCa = options.tlsCa;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
    this.fetchFn = options.fetchFn ?? fetch;

    this.tokenManager = new WeComAppTokenManager({
      fetcher: () => this.fetchAccessToken(),
      refreshMarginSec: options.tokenRefreshMarginSec,
      now: options.now,
    });
  }

  hasProxy(): boolean {
    return Boolean(this.outboundProxyUrl);
  }

  hasValidCachedToken(): boolean {
    return this.tokenManager.isValid();
  }

  async getAccessToken(forceRefresh = false): Promise<string> {
    return this.tokenManager.getToken(forceRefresh);
  }

  async sendText(toUser: string, content: string): Promise<{ messageId?: string }> {
    const res = await this.callAuthorizedJson('POST', '/cgi-bin/message/send', {
      touser: toUser,
      msgtype: 'text',
      agentid: this.agentId,
      text: { content },
    });
    return { ...(res.msgid ? { messageId: res.msgid } : {}) };
  }

  async sendMarkdown(toUser: string, content: string): Promise<{ messageId?: string }> {
    const res = await this.callAuthorizedJson('POST', '/cgi-bin/message/send', {
      touser: toUser,
      msgtype: 'markdown',
      agentid: this.agentId,
      markdown: { content },
    });
    return { ...(res.msgid ? { messageId: res.msgid } : {}) };
  }

  async sendMedia(
    toUser: string,
    type: 'image' | 'file',
    mediaId: string,
  ): Promise<{ messageId?: string }> {
    const payload =
      type === 'image'
        ? { touser: toUser, msgtype: 'image', agentid: this.agentId, image: { media_id: mediaId } }
        : { touser: toUser, msgtype: 'file', agentid: this.agentId, file: { media_id: mediaId } };
    const res = await this.callAuthorizedJson('POST', '/cgi-bin/message/send', payload);
    return { ...(res.msgid ? { messageId: res.msgid } : {}) };
  }

  async uploadMedia(
    type: 'image' | 'file',
    filePath: string,
    filename?: string,
  ): Promise<{ mediaId: string }> {
    const fileData = await readFile(filePath);
    const resolvedName = filename?.trim() || basename(filePath);
    const contentType = guessContentType(resolvedName, type);
    const multipart = buildMultipartFormData('media', resolvedName, contentType, fileData);

    const res = await this.withTokenRetry(async (accessToken) => {
      const url = `${this.apiBaseUrl}/cgi-bin/media/upload?access_token=${encodeURIComponent(accessToken)}&type=${encodeURIComponent(type)}`;
      const httpRes = await this.httpRequest('POST', url, {
        headers: { 'Content-Type': multipart.contentType },
        body: multipart.body,
      });
      return this.parseApiJson(httpRes, '/cgi-bin/media/upload');
    });

    if (!res.media_id) {
      throw new BridgeError('UPSTREAM_ERROR', 502, 'WeCom media/upload response missing media_id');
    }
    return { mediaId: res.media_id };
  }

  async downloadMedia(mediaId: string, maxBytes: number): Promise<WeComDownloadedMedia> {
    return this.withTokenRetry(async (accessToken) => {
      const url = `${this.apiBaseUrl}/cgi-bin/media/get?access_token=${encodeURIComponent(accessToken)}&media_id=${encodeURIComponent(mediaId)}`;
      const httpRes = await this.httpRequest('GET', url, { maxResponseBytes: maxBytes });
      if (httpRes.statusCode < 200 || httpRes.statusCode >= 300) {
        throw new BridgeError(
          'UPSTREAM_ERROR',
          502,
          `WeCom media/get failed with HTTP ${httpRes.statusCode}`,
        );
      }

      const contentType = httpRes.headers['content-type'] ?? 'application/octet-stream';
      if (contentType.includes('application/json') || contentType.includes('text/plain')) {
        const text = httpRes.body.toString('utf8');
        let parsed: WeComApiResult | undefined;
        try {
          parsed = JSON.parse(text) as WeComApiResult;
        } catch {
          parsed = undefined;
        }
        if (parsed && typeof parsed.errcode === 'number' && parsed.errcode !== 0) {
          throw this.createWeComApiError(parsed.errcode, parsed.errmsg ?? 'Unknown error', '/cgi-bin/media/get');
        }
      }

      return {
        data: httpRes.body,
        contentType,
        filename: parseContentDispositionFilename(httpRes.headers['content-disposition']),
      };
    });
  }

  private async fetchAccessToken(): Promise<{ accessToken: string; expiresInSec: number }> {
    const url = `${this.apiBaseUrl}/cgi-bin/gettoken?corpid=${encodeURIComponent(this.corpId)}&corpsecret=${encodeURIComponent(this.secret)}`;
    const httpRes = await this.httpRequest('GET', url);
    const parsed = this.parseApiJson(httpRes, '/cgi-bin/gettoken');
    if (parsed.errcode && parsed.errcode !== 0) {
      throw this.createWeComApiError(parsed.errcode, parsed.errmsg ?? 'gettoken failed', '/cgi-bin/gettoken');
    }
    if (!parsed.access_token) {
      throw new BridgeError('UPSTREAM_ERROR', 502, 'WeCom gettoken response missing access_token');
    }
    return {
      accessToken: parsed.access_token,
      expiresInSec: parsed.expires_in ?? 7200,
    };
  }

  private async callAuthorizedJson(
    method: 'GET' | 'POST',
    endpoint: string,
    payload?: Record<string, unknown>,
  ): Promise<WeComApiResult> {
    return this.withTokenRetry(async (accessToken) => {
      const sep = endpoint.includes('?') ? '&' : '?';
      const url = `${this.apiBaseUrl}${endpoint}${sep}access_token=${encodeURIComponent(accessToken)}`;
      const body = payload !== undefined ? Buffer.from(JSON.stringify(payload), 'utf8') : undefined;
      const httpRes = await this.httpRequest(method, url, {
        headers: body ? { 'Content-Type': 'application/json; charset=utf-8' } : undefined,
        body,
      });
      return this.parseApiJson(httpRes, endpoint);
    });
  }

  private async withTokenRetry<T>(fn: (accessToken: string) => Promise<T>): Promise<T> {
    const token = await this.tokenManager.getToken(false);
    try {
      const result = await fn(token);
      if (this.isRetryableApiResult(result)) {
        this.tokenManager.invalidate(token);
        const refreshed = await this.tokenManager.getToken(true);
        const retryResult = await fn(refreshed);
        this.assertApiSuccess(retryResult);
        return retryResult;
      }
      this.assertApiSuccess(result);
      return result;
    } catch (error) {
      if (error instanceof WeComRetryableTokenError) {
        this.tokenManager.invalidate(token);
        const refreshed = await this.tokenManager.getToken(true);
        const retryResult = await fn(refreshed);
        this.assertApiSuccess(retryResult);
        return retryResult;
      }
      throw error;
    }
  }

  private isRetryableApiResult(result: unknown): boolean {
    if (typeof result !== 'object' || result === null || !('errcode' in result)) {
      return false;
    }
    const errcode = (result as WeComApiResult).errcode;
    return typeof errcode === 'number' && TOKEN_RETRY_ERRCODES.has(errcode);
  }

  private assertApiSuccess(result: unknown): void {
    if (typeof result !== 'object' || result === null || !('errcode' in result)) {
      return;
    }
    const apiRes = result as WeComApiResult;
    if (typeof apiRes.errcode === 'number' && apiRes.errcode !== 0) {
      throw this.createWeComApiError(apiRes.errcode, apiRes.errmsg ?? 'WeCom API error', 'WeCom API');
    }
  }

  private createWeComApiError(errcode: number, errmsg: string, endpoint: string): Error {
    if (TOKEN_RETRY_ERRCODES.has(errcode)) {
      return new WeComRetryableTokenError(`WeCom ${endpoint} token error (${errcode}): ${errmsg}`);
    }
    if (errcode === IP_NOT_IN_WHITELIST_ERRCODE) {
      const ipHint = /from ip:\s*([0-9a-fA-F.:]+)/i.exec(errmsg)?.[1];
      const suffix = ipHint ? ` (egress IP reported by WeCom: ${ipHint})` : '';
      return new BridgeError(
        'UPSTREAM_ERROR',
        502,
        `WeCom ${endpoint} rejected egress IP (errcode 60020)${suffix}; check trusted IP whitelist or outboundProxyUrl`,
      );
    }
    return new BridgeError(
      'UPSTREAM_ERROR',
      502,
      `WeCom ${endpoint} error ${errcode}: ${errmsg}`,
    );
  }

  private parseApiJson(httpRes: HttpCallResponse, endpoint: string): WeComApiResult {
    if (httpRes.statusCode < 200 || httpRes.statusCode >= 300) {
      throw new BridgeError(
        'UPSTREAM_ERROR',
        502,
        `WeCom ${endpoint} returned HTTP ${httpRes.statusCode}`,
      );
    }
    try {
      return JSON.parse(httpRes.body.toString('utf8')) as WeComApiResult;
    } catch {
      throw new BridgeError('UPSTREAM_ERROR', 502, `WeCom ${endpoint} returned non-JSON response`);
    }
  }

  private async httpRequest(
    method: 'GET' | 'POST',
    rawUrl: string,
    options: {
      headers?: Record<string, string>;
      body?: Buffer;
      maxResponseBytes?: number;
    } = {},
  ): Promise<HttpCallResponse> {
    if (this.outboundProxyUrl) {
      try {
        return await requestViaConnectProxy(this.outboundProxyUrl, new URL(rawUrl), {
          method,
          headers: options.headers,
          body: options.body,
          timeoutMs: this.requestTimeoutMs,
          maxResponseBytes: options.maxResponseBytes,
          tlsCa: this.tlsCa,
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new BridgeError(
          'UPSTREAM_ERROR',
          502,
          `WeCom request via outbound proxy failed for ${sanitizeUrlForError(rawUrl)}: ${reason}`,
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
      const reason = error instanceof Error ? error.message : String(error);
      throw new BridgeError(
        'UPSTREAM_ERROR',
        502,
        `WeCom request failed for ${sanitizeUrlForError(rawUrl)}: ${reason}`,
      );
    }

    const arrayBuf = await response.arrayBuffer();
    const buf = Buffer.from(arrayBuf);
    if (options.maxResponseBytes !== undefined && buf.length > options.maxResponseBytes) {
      throw new BridgeError(
        'UPSTREAM_ERROR',
        502,
        `WeCom response exceeded maximum size of ${options.maxResponseBytes} bytes`,
      );
    }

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

class WeComRetryableTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WeComRetryableTokenError';
  }
}
