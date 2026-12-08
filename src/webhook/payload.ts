import { createHmac } from 'node:crypto';
import type { ChatType, InboundAttachment, InboundMessage } from '../adapters/types.js';

/**
 * Flat top-level JSON payload designed for Orca `webhook.call`
 * `where=`, `pick=`, and `subject-from=subject` filters.
 */
export interface OrcaWebhookPayload {
  event: 'im.message';
  adapter: string;
  account_id: string;
  chat_id: string;
  chat_type: ChatType;
  chat_label?: string;
  sender_id: string;
  sender_name?: string;
  message_id: string;
  reply_token: string;
  text: string;
  attachments?: InboundAttachment[];
  timestamp: string;
  timestamp_ms: number;
  subject: string;
}

export function buildOrcaWebhookPayload(
  message: InboundMessage,
  options: { chatLabel?: string } = {},
): OrcaWebhookPayload {
  return {
    event: 'im.message',
    adapter: message.adapter,
    account_id: message.accountId,
    chat_id: message.chatId,
    chat_type: message.chatType,
    ...(options.chatLabel ? { chat_label: options.chatLabel } : {}),
    sender_id: message.senderId,
    ...(message.senderName ? { sender_name: message.senderName } : {}),
    message_id: message.messageId,
    reply_token: message.replyToken,
    text: message.text,
    ...(message.attachments && message.attachments.length > 0
      ? { attachments: message.attachments }
      : {}),
    timestamp: new Date(message.timestamp).toISOString(),
    timestamp_ms: message.timestamp,
    subject: `${message.adapter}:${message.chatId}`,
  };
}

export function signWebhookPayload(rawBody: string, secret: string): string {
  const digest = createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
  return `sha256=${digest}`;
}
