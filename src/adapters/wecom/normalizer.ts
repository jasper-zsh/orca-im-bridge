import type { BaseMessage, MixedMsgItem, QuoteContent, WsFrame } from '@wecom/aibot-node-sdk';
import type { ChatType, InboundMessage } from '../types.js';

function extractMixedText(items?: MixedMsgItem[]): string {
  if (!Array.isArray(items) || items.length === 0) {
    return '';
  }
  return items
    .map((item) => {
      if (item.msgtype === 'text') {
        return item.text?.content ?? '';
      }
      if (item.msgtype === 'image') {
        return '[image]';
      }
      return `[${item.msgtype ?? 'unknown'}]`;
    })
    .filter((part) => part.length > 0)
    .join('\n');
}

function extractQuoteSummary(quote?: QuoteContent): string {
  if (!quote) {
    return '';
  }
  switch (quote.msgtype) {
    case 'text':
      return quote.text?.content ?? '';
    case 'voice':
      return quote.voice?.content ?? '';
    case 'mixed':
      return extractMixedText(quote.mixed?.msg_item);
    case 'image':
    case 'file':
      return `[${quote.msgtype}]`;
    default:
      return '';
  }
}

/**
 * Extracts a human-readable text representation from a WeCom AI Bot message body.
 */
export function extractWeComText(body: BaseMessage): string {
  let content = '';
  switch (body.msgtype) {
    case 'text': {
      const typed = body as BaseMessage & { text?: { content?: string } };
      content = typed.text?.content ?? '';
      break;
    }
    case 'voice': {
      const typed = body as BaseMessage & { voice?: { content?: string } };
      content = typed.voice?.content ?? '';
      break;
    }
    case 'mixed': {
      const typed = body as BaseMessage & { mixed?: { msg_item?: MixedMsgItem[] } };
      content = extractMixedText(typed.mixed?.msg_item);
      break;
    }
    case 'image':
    case 'file':
    case 'video':
      content = `[${body.msgtype}]`;
      break;
    default:
      content = `[${body.msgtype || 'unknown'}]`;
      break;
  }

  const quoteSummary = extractQuoteSummary(body.quote);
  if (!quoteSummary) {
    return content;
  }
  return content ? `[quote: ${quoteSummary}]\n${content}` : `[quote: ${quoteSummary}]`;
}

export function resolveWeComTarget(body: BaseMessage): { chatId: string; chatType: ChatType } | null {
  const userId = body.from?.userid?.trim();
  if (!userId) {
    return null;
  }
  const chatType: ChatType = body.chattype === 'group' ? 'group' : 'direct';
  // Direct messages in WeCom AI Bot callbacks may omit `chatid`, using `from.userid` instead.
  const chatId = body.chatid && body.chatid.trim() !== '' ? body.chatid.trim() : userId;
  return { chatId, chatType };
}

export interface NormalizeWeComOptions {
  accountId: string;
  replyToken: string;
  now?: number;
}

/**
 * Converts a WeCom WebSocket message frame into the bridge's normalized `InboundMessage`.
 */
export function normalizeWeComFrame(
  frame: WsFrame<BaseMessage>,
  options: NormalizeWeComOptions,
): InboundMessage | null {
  const body = frame.body;
  if (!body || typeof body.msgid !== 'string' || body.msgid.trim() === '') {
    return null;
  }
  const target = resolveWeComTarget(body);
  if (!target) {
    return null;
  }

  const rawTime = body.create_time;
  let timestamp = options.now ?? Date.now();
  if (typeof rawTime === 'number' && Number.isFinite(rawTime) && rawTime > 0) {
    timestamp = rawTime < 1e12 ? Math.trunc(rawTime * 1000) : Math.trunc(rawTime);
  }

  return {
    adapter: 'wecom',
    accountId: options.accountId,
    chatId: target.chatId,
    chatType: target.chatType,
    senderId: body.from.userid.trim(),
    messageId: body.msgid.trim(),
    text: extractWeComText(body),
    replyToken: options.replyToken,
    timestamp,
    raw: frame,
  };
}
