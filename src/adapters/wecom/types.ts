import type {
  BaseMessage,
  SendMsgBody,
  WSClientEventMap,
  WSClientOptions,
  WsFrame,
  WsFrameHeaders,
  WSClient,
} from '@wecom/aibot-node-sdk';
import type { AppLogger } from '../../logger.js';

/**
 * Minimal subset of `@wecom/aibot-node-sdk`'s `WSClient` needed by `WeComAdapter`.
 * Keeps the adapter easy to unit test without live network connections.
 */
export interface WeComWsClientLike extends Pick<WSClient, 'uploadMedia' | 'replyMedia' | 'sendMediaMessage'> {
  readonly isConnected: boolean;
  connect(): unknown;
  disconnect(): void;
  on(event: 'connected', listener: WSClientEventMap['connected']): unknown;
  on(event: 'authenticated', listener: WSClientEventMap['authenticated']): unknown;
  on(event: 'disconnected', listener: WSClientEventMap['disconnected']): unknown;
  on(event: 'reconnecting', listener: WSClientEventMap['reconnecting']): unknown;
  on(event: 'error', listener: WSClientEventMap['error']): unknown;
  on(event: 'event.disconnected_event', listener: WSClientEventMap['event.disconnected_event']): unknown;
  on(event: 'message', listener: WSClientEventMap['message']): unknown;
  off?(event: 'connected', listener: WSClientEventMap['connected']): unknown;
  off?(event: 'authenticated', listener: WSClientEventMap['authenticated']): unknown;
  off?(event: 'disconnected', listener: WSClientEventMap['disconnected']): unknown;
  off?(event: 'reconnecting', listener: WSClientEventMap['reconnecting']): unknown;
  off?(event: 'error', listener: WSClientEventMap['error']): unknown;
  off?(event: 'event.disconnected_event', listener: WSClientEventMap['event.disconnected_event']): unknown;
  off?(event: 'message', listener: WSClientEventMap['message']): unknown;
  removeAllListeners?(event?: keyof WSClientEventMap): unknown;
  replyStream(
    frame: WsFrameHeaders,
    streamId: string,
    content: string,
    finish?: boolean,
  ): Promise<WsFrame>;
  sendMessage(chatid: string, body: SendMsgBody): Promise<WsFrame>;
}

export interface WeComAdapterOptions {
  botId: string;
  secret: string;
  accountId?: string;
  wsUrl?: string;
  heartbeatIntervalMs?: number;
  reconnectIntervalMs?: number;
  maxReconnectAttempts?: number;
  responseUrlTtlMs?: number;
  respondMsgTtlMs?: number;
  fallbackRetentionMs?: number;
  maxReplyTokens?: number;
  dedupeTtlMs?: number;
  maxMarkdownBytes?: number;
  chunkDelayMs?: number;
  logger?: AppLogger;
  wsClientFactory?: (options: WSClientOptions) => WeComWsClientLike;
  fetchFn?: typeof fetch;
  nowFn?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
}

export type WeComInboundFrame = WsFrame<BaseMessage>;
