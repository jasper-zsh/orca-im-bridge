import { EventEmitter } from 'node:events';
import type { WSClient, WsFrame } from '@wecom/aibot-node-sdk';
import { vi } from 'vitest';

export const ack = (reqId = 'send-ack', errcode = 0): WsFrame => ({ headers: { req_id: reqId }, errcode });

export class MockWeComMediaMethods extends EventEmitter {
  uploadMedia = vi.fn<WSClient['uploadMedia']>(async (_buffer, options) => ({
    type: options.type, media_id: 'uploaded-media', created_at: '2000-01-01T00:00:00Z',
  }));
  replyMedia = vi.fn<WSClient['replyMedia']>(async (frame) => ack(frame.headers.req_id));
  sendMediaMessage = vi.fn<WSClient['sendMediaMessage']>(async () => ack('media-ack'));
}

export class MockWeComWs extends MockWeComMediaMethods {
  isConnected = false;
  connect(): this { this.isConnected = true; return this; }
  disconnect(): void { this.isConnected = false; }
  replyStream = vi.fn<WSClient['replyStream']>(async (frame) => ack(frame.headers.req_id));
  sendMessage = vi.fn<WSClient['sendMessage']>(async () => ack('text-ack'));
}
