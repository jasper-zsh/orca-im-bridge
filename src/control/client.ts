import { BridgeError, type BridgeErrorCode, type SendResult } from '../adapters/types.js';
import type {
  BridgeService,
  BridgeStatus,
  ReplyMessageInput,
  SendMessageInput,
} from '../bridge/service.js';
import { DEFAULT_CONTROL_SEND_TIMEOUT_MS, DEFAULT_CONTROL_TIMEOUT_MS } from '../config/index.js';
import type { ChatRecord, ListChatsFilter } from '../store/chat-store.js';

export interface BridgeClient {
  sendMessage(input: SendMessageInput): Promise<SendResult>;
  replyMessage(input: ReplyMessageInput): Promise<SendResult>;
  listChats(filter?: ListChatsFilter): Promise<ChatRecord[]>;
  getStatus(): Promise<BridgeStatus>;
}

/**
 * In-process `BridgeClient` adapter wrapping a `BridgeService` instance directly.
 */
export class DirectBridgeClient implements BridgeClient {
  constructor(private readonly service: BridgeService) {}

  async sendMessage(input: SendMessageInput): Promise<SendResult> {
    return this.service.sendMessage(input);
  }

  async replyMessage(input: ReplyMessageInput): Promise<SendResult> {
    return this.service.replyMessage(input);
  }

  async listChats(filter?: ListChatsFilter): Promise<ChatRecord[]> {
    return this.service.listChats(filter);
  }

  async getStatus(): Promise<BridgeStatus> {
    return this.service.getStatus();
  }
}

export interface HttpBridgeClientOptions {
  baseUrl: string;
  token?: string;
  /** Timeout for fast control queries such as /v1/status and /v1/chats (default: 15000ms). */
  timeoutMs?: number;
  /** Timeout for multi-chunk outbound delivery routes /v1/messages/send and /v1/messages/reply (default: 90000ms). */
  sendTimeoutMs?: number;
  fetchFn?: typeof fetch;
}

/**
 * HTTP client used by the standalone MCP stdio server to invoke the running bridge daemon.
 */
export class HttpBridgeClient implements BridgeClient {
  private readonly baseUrl: string;
  private readonly token?: string;
  private readonly timeoutMs: number;
  private readonly sendTimeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: HttpBridgeClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.token = options.token;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
    this.sendTimeoutMs =
      options.sendTimeoutMs ?? Math.max(this.timeoutMs, DEFAULT_CONTROL_SEND_TIMEOUT_MS);
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async sendMessage(input: SendMessageInput): Promise<SendResult> {
    return this.request<SendResult>(
      'POST',
      '/v1/messages/send',
      {
        ...(input.adapter ? { adapter: input.adapter } : {}),
        ...(input.chatId ? { chat_id: input.chatId } : {}),
        ...(input.chatType ? { chat_type: input.chatType } : {}),
        ...(input.text ? { text: input.text } : {}),
        ...(input.format ? { format: input.format } : {}),
        ...(input.media ? { media_path: input.media.filePath, media_type: input.media.type } : {}),
      },
      this.sendTimeoutMs,
    );
  }

  async replyMessage(input: ReplyMessageInput): Promise<SendResult> {
    return this.request<SendResult>(
      'POST',
      '/v1/messages/reply',
      {
        ...(input.adapter ? { adapter: input.adapter } : {}),
        ...(input.replyToken ? { reply_token: input.replyToken } : {}),
        ...(input.chatId ? { chat_id: input.chatId } : {}),
        ...(input.chatType ? { chat_type: input.chatType } : {}),
        ...(input.text ? { text: input.text } : {}),
        ...(input.format ? { format: input.format } : {}),
        ...(input.media ? { media_path: input.media.filePath, media_type: input.media.type } : {}),
      },
      this.sendTimeoutMs,
    );
  }

  async listChats(filter: ListChatsFilter = {}): Promise<ChatRecord[]> {
    const params = new URLSearchParams();
    if (filter.adapter) params.set('adapter', filter.adapter);
    if (filter.chatType) params.set('chat_type', filter.chatType);
    if (filter.limit !== undefined) params.set('limit', String(filter.limit));

    const query = params.toString();
    const path = query ? `/v1/chats?${query}` : '/v1/chats';
    const data = await this.request<{ chats: ChatRecord[] }>('GET', path, undefined, this.timeoutMs);
    return data.chats;
  }

  async getStatus(): Promise<BridgeStatus> {
    return this.request<BridgeStatus>('GET', '/v1/status', undefined, this.timeoutMs);
  }

  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    timeoutMs: number = this.timeoutMs,
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {};
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const isTimeout =
        error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      if (isTimeout) {
        throw new BridgeError(
          'UPSTREAM_ERROR',
          504,
          `Bridge daemon request ${method} ${path} at ${this.baseUrl} timed out after ${timeoutMs}ms (${reason}).`,
        );
      }
      throw new BridgeError(
        'UPSTREAM_ERROR',
        503,
        `Cannot reach bridge daemon at ${this.baseUrl} (${reason}). Start it with "orca-im-bridge bridge".`,
      );
    }

    const rawText = await response.text().catch(() => '');
    let parsed: unknown;
    if (rawText.trim() !== '') {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = undefined;
      }
    }

    if (!response.ok) {
      const errObj =
        typeof parsed === 'object' && parsed !== null && 'error' in parsed
          ? (parsed as { error?: { code?: string; message?: string } }).error
          : undefined;
      const code = (errObj?.code as BridgeErrorCode | undefined) ?? 'UPSTREAM_ERROR';
      const message = errObj?.message ?? `Bridge control API returned HTTP ${response.status}`;
      throw new BridgeError(code, response.status, message);
    }

    return parsed as T;
  }
}
