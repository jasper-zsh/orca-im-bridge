import { describe, expect, it, vi } from 'vitest';
import {
  AdapterRegistry,
  BridgeError,
  formatReplyToken,
  parseReplyTokenAdapter,
  type AdapterStatus,
  type IMAdapter,
  type InboundMessage,
  type InboundMessageHandler,
  type OutboundMessage,
  type OutboundTarget,
  type SendResult,
} from '../src/adapters/index.js';

function createFakeAdapter(name: string, accountId = 'acc-1'): {
  adapter: IMAdapter;
  emit: (msg: InboundMessage) => void;
  started: () => boolean;
} {
  const listeners = new Set<InboundMessageHandler>();
  let isStarted = false;

  const adapter: IMAdapter = {
    name,
    accountId,
    onMessage(handler) {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
    async start() {
      isStarted = true;
    },
    async stop() {
      isStarted = false;
    },
    async reply(_token: string, _content: OutboundMessage): Promise<SendResult> {
      return { ok: true, adapter: name, chatId: 'c1', deliveryMethod: 'mock' };
    },
    async send(target: OutboundTarget, _content: OutboundMessage): Promise<SendResult> {
      return { ok: true, adapter: name, chatId: target.chatId, deliveryMethod: 'mock' };
    },
    status(): AdapterStatus {
      return {
        adapter: name,
        accountId,
        connected: isStarted,
        state: isStarted ? 'connected' : 'stopped',
      };
    },
  };

  return {
    adapter,
    emit(msg) {
      for (const listener of listeners) {
        void listener(msg);
      }
    },
    started: () => isStarted,
  };
}

describe('reply token helpers', () => {
  it('formats and parses adapter-prefixed reply tokens', () => {
    const token = formatReplyToken('wecom', 'abc-123');
    expect(token).toBe('wecom:abc-123');
    expect(parseReplyTokenAdapter(token)).toBe('wecom');
    expect(parseReplyTokenAdapter('plain-token')).toBeUndefined();
    expect(parseReplyTokenAdapter(':missing-prefix')).toBeUndefined();
    expect(parseReplyTokenAdapter(undefined)).toBeUndefined();
  });
});

describe('AdapterRegistry', () => {
  it('registers adapters, rejects duplicates, and resolves defaults', () => {
    const registry = new AdapterRegistry({ defaultAdapter: 'wecom' });
    const wecom = createFakeAdapter('wecom');
    const wechat = createFakeAdapter('wechat');

    registry.register(wecom.adapter);
    expect(() => registry.register(createFakeAdapter('wecom').adapter)).toThrow(/already registered/);

    registry.register(wechat.adapter);
    expect(registry.listNames()).toEqual(['wecom', 'wechat']);
    expect(registry.require()).toBe(wecom.adapter);
    expect(registry.require('wechat')).toBe(wechat.adapter);

    expect(() => registry.require('slack')).toThrowError(BridgeError);
    try {
      registry.require('slack');
    } catch (err) {
      expect(err).toBeInstanceOf(BridgeError);
      expect((err as BridgeError).code).toBe('ADAPTER_NOT_FOUND');
      expect((err as BridgeError).statusCode).toBe(404);
    }
  });

  it('falls back to sole adapter when no defaultAdapter is configured', () => {
    const registry = new AdapterRegistry();
    const wecom = createFakeAdapter('wecom');
    registry.register(wecom.adapter);
    expect(registry.require()).toBe(wecom.adapter);

    registry.register(createFakeAdapter('wechat').adapter);
    expect(() => registry.require()).toThrowError(BridgeError);
  });

  it('fans out inbound messages, isolates listener errors, and manages lifecycle', async () => {
    const registry = new AdapterRegistry();
    const wecom = createFakeAdapter('wecom');
    registry.register(wecom.adapter);

    const received: InboundMessage[] = [];
    const unsub1 = registry.onMessage(async (msg) => {
      received.push(msg);
    });
    registry.onMessage(() => {
      throw new Error('listener boom');
    });

    await registry.startAll();
    expect(wecom.started()).toBe(true);
    expect(registry.statuses()).toHaveLength(1);
    expect(registry.statuses()[0]?.connected).toBe(true);

    const sample: InboundMessage = {
      adapter: 'wecom',
      accountId: 'bot-1',
      chatId: 'group-1',
      chatType: 'group',
      senderId: 'user-1',
      messageId: 'msg-1',
      text: 'hello',
      replyToken: 'wecom:1',
      timestamp: 1700000000000,
    };
    wecom.emit(sample);
    await vi.waitFor(() => {
      expect(received).toHaveLength(1);
    });
    expect(received[0]).toEqual(sample);

    unsub1();
    wecom.emit({ ...sample, messageId: 'msg-2' });
    await Promise.resolve();
    expect(received).toHaveLength(1);

    await registry.stopAll();
    expect(wecom.started()).toBe(false);
    expect(registry.unregister('wecom')).toBe(true);
    expect(registry.list()).toHaveLength(0);
  });
});
