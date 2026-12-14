export type ChatType = 'group' | 'direct';

export type MessageFormat = 'text' | 'markdown';

export interface InboundAttachment {
  type: 'image' | 'file';
  filePath: string;
  mediaId?: string;
  mimeType?: string;
  sizeBytes?: number;
}

export interface OutboundMedia {
  type: 'image' | 'file';
  filePath: string;
  filename?: string;
}

export interface InboundMessage {
  adapter: string;
  accountId: string;
  chatId: string;
  chatType: ChatType;
  senderId: string;
  senderName?: string;
  messageId: string;
  text: string;
  replyToken: string;
  timestamp: number;
  attachments?: InboundAttachment[];
  raw?: unknown;
}

export interface OutboundMessage {
  text: string;
  format?: MessageFormat;
  media?: OutboundMedia;
}

export interface OutboundTarget {
  chatId: string;
  chatType?: ChatType;
}

export interface SendResult {
  ok: boolean;
  adapter: string;
  chatId: string;
  deliveryMethod: string;
  messageId?: string;
  providerMessageId?: string;
  chunkCount?: number;
  messageIds?: string[];
  providerMessageIds?: string[];
  deliveryMethods?: string[];
}

export interface ReplyOptions {
  fallbackTarget?: OutboundTarget;
}

export type AdapterConnectionState = 'stopped' | 'connecting' | 'connected' | 'reconnecting' | 'error';

export interface AdapterStatus {
  adapter: string;
  accountId: string;
  connected: boolean;
  state: AdapterConnectionState;
  startedAt?: string;
  lastEventAt?: string;
  lastError?: string;
  details?: Record<string, unknown>;
}

export type InboundMessageHandler = (message: InboundMessage) => void | Promise<void>;

export interface AdapterConfiguredChat {
  chatId: string;
  chatType: ChatType;
  label?: string;
}

/**
 * Contract implemented by each IM platform adapter (e.g. WeCom, Discord, future platforms).
 */
export interface IMAdapter {
  readonly name: string;
  readonly accountId: string;
  readonly defaultChatId?: string;
  readonly defaultChatLabel?: string;
  readonly defaultChatType?: ChatType;
  readonly configuredChats?: readonly AdapterConfiguredChat[];

  onMessage(handler: InboundMessageHandler): () => void;
  start(): Promise<void>;
  stop(): Promise<void>;
  reply(replyToken: string, content: OutboundMessage, options?: ReplyOptions): Promise<SendResult>;
  send(target: OutboundTarget, content: OutboundMessage): Promise<SendResult>;
  status(): AdapterStatus;
}

export type BridgeErrorCode =
  | 'ADAPTER_NOT_FOUND'
  | 'ADAPTER_DISCONNECTED'
  | 'REPLY_TOKEN_NOT_FOUND'
  | 'INVALID_REQUEST'
  | 'UPSTREAM_ERROR'
  | 'UNAUTHORIZED';

/**
 * Typed domain error mapped cleanly to HTTP control API status codes and MCP tool errors.
 */
export class BridgeError extends Error {
  readonly code: BridgeErrorCode;
  readonly statusCode: number;

  constructor(code: BridgeErrorCode, statusCode: number, message: string) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
    this.statusCode = statusCode;
  }
}
