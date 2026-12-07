import type { BaseMessage, SendMsgBody, WSClientEventMap, WsFrame, WsFrameHeaders } from '@wecom/aibot-node-sdk';
import { describe, expect, it, vi } from 'vitest';
import { BridgeError, type InboundMessage } from '../src/adapters/types.js';
import { WeComAdapter, type WeComWsClientLike } from '../src/adapters/wecom/index.js';
import { AppLogger } from '../src/logger.js';

class MockWeComWsClient implements WeComWsClientLike {
  isConnected = false;
  connectCalls = 0;
  disconnectCalls = 0;
  replyStreamCalls: Array<{ reqId: string; streamId: string; content: string; finish?: boolean }> = [];
  sendMessageCalls: Array<{ chatId: string; body: SendMsgBody }> = [];
  replyStreamImpl?: (
    frame: WsFrameHeaders,
    streamId: string,
    content: string,
    finish?: boolean,
  ) => Promise<WsFrame>;
  sendMessageImpl?: (chatid: string, body: SendMsgBody) => Promise<WsFrame>;

  private readonly handlers = new Map<string, Set<(...args: unknown[]) => void>>();

  connect(): this {
    this.connectCalls += 1;
    this.isConnected = true;
    return this;
  }

  disconnect(): void {
    this.disconnectCalls += 1;
    this.isConnected = false;
  }

  on(event: string, listener: (...args: any[]) => void): this {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    set.add(listener);
    return this;
  }

  off(event: string, listener: (...args: any[]) => void): this {
    this.handlers.get(event)?.delete(listener);
    return this;
  }

  removeAllListeners(event?: keyof WSClientEventMap): this {
    if (event) {
      this.handlers.delete(String(event));
    } else {
      this.handlers.clear();
    }
    return this;
  }

  emitEvent<K extends keyof WSClientEventMap>(
    event: K,
    ...args: Parameters<WSClientEventMap[K]>
  ): void {
    for (const listener of this.handlers.get(String(event)) ?? []) {
      listener(...args);
    }
  }

  async replyStream(
    frame: WsFrameHeaders,
    streamId: string,
    content: string,
    finish?: boolean,
  ): Promise<WsFrame> {
    this.replyStreamCalls.push({
      reqId: frame.headers.req_id,
      streamId,
      content,
      finish,
    });
    if (this.replyStreamImpl) {
      return this.replyStreamImpl(frame, streamId, content, finish);
    }
    return {
      headers: { req_id: frame.headers.req_id },
      errcode: 0,
      errmsg: 'ok',
    };
  }

  async sendMessage(chatid: string, body: SendMsgBody): Promise<WsFrame> {
    this.sendMessageCalls.push({ chatId: chatid, body });
    if (this.sendMessageImpl) {
      return this.sendMessageImpl(chatid, body);
    }
    return {
      headers: { req_id: 'send-ack-1' },
      errcode: 0,
      errmsg: 'ok',
    };
  }
}

const silentLogger = new AppLogger({ level: 'silent' });

describe('WeComAdapter', () => {
  it('normalizes group, direct, voice, mixed, image, and quoted messages and deduplicates msgid', async () => {
    const mockWs = new MockWeComWsClient();
    let now = 1_700_000_000_000;
    const adapter = new WeComAdapter({
      botId: 'bot-1',
      secret: 'sec-1',
      logger: silentLogger,
      wsClientFactory: () => mockWs,
      nowFn: () => now,
      dedupeTtlMs: 60_000,
    });

    const received: InboundMessage[] = [];
    adapter.onMessage((msg) => {
      received.push(msg);
    });

    await adapter.start();
    mockWs.emitEvent('connected');
    mockWs.emitEvent('authenticated');
    expect(adapter.status().state).toBe('connected');
    expect(adapter.status().connected).toBe(true);

    // 1. Group text message with seconds timestamp + quote
    mockWs.emitEvent('message', {
      cmd: 'aibot_msg_callback',
      headers: { req_id: 'req-1' },
      body: {
        msgid: 'msg-group-1',
        aibotid: 'bot-1',
        chatid: 'wrGroup123',
        chattype: 'group',
        from: { userid: 'alice' },
        create_time: 1_700_000_123,
        response_url: 'https://qyapi.weixin.qq.com/response/abc',
        msgtype: 'text',
        text: { content: '@bot status?' },
        quote: {
          msgtype: 'text',
          text: { content: 'previous post' },
        },
      } as BaseMessage,
    });

    // Duplicate msgid ignored
    mockWs.emitEvent('message', {
      cmd: 'aibot_msg_callback',
      headers: { req_id: 'req-1-dup' },
      body: {
        msgid: 'msg-group-1',
        aibotid: 'bot-1',
        chatid: 'wrGroup123',
        chattype: 'group',
        from: { userid: 'alice' },
        msgtype: 'text',
        text: { content: '@bot status?' },
      } as BaseMessage,
    });

    // 2. Direct message without chatid (falls back to from.userid)
    mockWs.emitEvent('message', {
      cmd: 'aibot_msg_callback',
      headers: { req_id: 'req-2' },
      body: {
        msgid: 'msg-dm-1',
        aibotid: 'bot-1',
        chattype: 'single',
        from: { userid: 'bob' },
        msgtype: 'voice',
        voice: { content: 'voice transcript' },
      } as BaseMessage,
    });

    // 3. Mixed message
    mockWs.emitEvent('message', {
      cmd: 'aibot_msg_callback',
      headers: { req_id: 'req-3' },
      body: {
        msgid: 'msg-mixed-1',
        aibotid: 'bot-1',
        chattype: 'single',
        from: { userid: 'carol' },
        msgtype: 'mixed',
        mixed: {
          msg_item: [
            { msgtype: 'text', text: { content: 'line 1' } },
            { msgtype: 'image', image: { url: 'https://example.com/1.png' } },
          ],
        },
      } as BaseMessage,
    });

    // 4. Image message
    mockWs.emitEvent('message', {
      cmd: 'aibot_msg_callback',
      headers: { req_id: 'req-4' },
      body: {
        msgid: 'msg-img-1',
        aibotid: 'bot-1',
        chattype: 'single',
        from: { userid: 'dave' },
        msgtype: 'image',
        image: { url: 'https://example.com/2.png' },
      } as BaseMessage,
    });

    // 5. Malformed message without msgid -> ignored
    mockWs.emitEvent('message', {
      cmd: 'aibot_msg_callback',
      headers: { req_id: 'req-bad' },
      body: {
        aibotid: 'bot-1',
        chattype: 'single',
        from: { userid: 'eve' },
        msgtype: 'text',
        text: { content: 'ignored' },
      } as unknown as BaseMessage,
    });

    await vi.waitFor(() => {
      expect(received).toHaveLength(4);
    });

    expect(received[0]).toMatchObject({
      adapter: 'wecom',
      accountId: 'bot-1',
      chatId: 'wrGroup123',
      chatType: 'group',
      senderId: 'alice',
      messageId: 'msg-group-1',
      text: '[quote: previous post]\n@bot status?',
      timestamp: 1_700_000_123_000,
    });
    expect(received[0]?.replyToken).toMatch(/^wecom:/);

    expect(received[1]).toMatchObject({
      chatId: 'bob',
      chatType: 'direct',
      senderId: 'bob',
      text: 'voice transcript',
      timestamp: now,
    });

    expect(received[2]).toMatchObject({
      chatId: 'carol',
      text: 'line 1\n[image]',
    });

    expect(received[3]).toMatchObject({
      chatId: 'dave',
      text: '[image]',
    });

    // After dedupe TTL passes, same msgid is accepted again
    now += 61_000;
    mockWs.emitEvent('message', {
      cmd: 'aibot_msg_callback',
      headers: { req_id: 'req-1-later' },
      body: {
        msgid: 'msg-group-1',
        aibotid: 'bot-1',
        chatid: 'wrGroup123',
        chattype: 'group',
        from: { userid: 'alice' },
        msgtype: 'text',
        text: { content: 'resent' },
      } as BaseMessage,
    });

    await vi.waitFor(() => {
      expect(received).toHaveLength(5);
    });

    await adapter.stop();
    expect(adapter.status().state).toBe('stopped');
  });

  it('uses 3-tier reply fallback: response_url -> aibot_respond_msg -> aibot_send_msg', async () => {
    const mockWs = new MockWeComWsClient();
    let now = 1_000_000;
    const fetchCalls: Array<{ url: string; body: string }> = [];
    const fetchMock: typeof fetch = async (input, init) => {
      fetchCalls.push({ url: String(input), body: String(init?.body ?? '') });
      return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const adapter = new WeComAdapter({
      botId: 'bot-1',
      secret: 'sec-1',
      logger: silentLogger,
      wsClientFactory: () => mockWs,
      fetchFn: fetchMock,
      nowFn: () => now,
      responseUrlTtlMs: 30_000,
      respondMsgTtlMs: 10_000,
      fallbackRetentionMs: 120_000,
    });

    const received: InboundMessage[] = [];
    adapter.onMessage((msg) => {
      received.push(msg);
    });
    await adapter.start();

    mockWs.emitEvent('message', {
      cmd: 'aibot_msg_callback',
      headers: { req_id: 'req-ctx-1' },
      body: {
        msgid: 'm-1',
        aibotid: 'bot-1',
        chatid: 'wrGroup99',
        chattype: 'group',
        from: { userid: 'u1' },
        response_url: 'https://qyapi.weixin.qq.com/cgi-bin/aibot/response?code=xyz',
        msgtype: 'text',
        text: { content: 'hi' },
      } as BaseMessage,
    });

    await vi.waitFor(() => expect(received).toHaveLength(1));
    const token1 = received[0]!.replyToken;

    // Tier 1: response_url succeeds on first reply
    const res1 = await adapter.reply(token1, { text: 'first reply' });
    expect(res1.deliveryMethod).toBe('response_url');
    expect(fetchCalls).toHaveLength(1);
    expect(JSON.parse(fetchCalls[0]!.body)).toEqual({
      msgtype: 'markdown',
      markdown: { content: 'first reply' },
    });

    // Tier 2: second reply with same token falls back to aibot_respond_msg (response_url already used)
    const res2 = await adapter.reply(token1, { text: 'second reply' });
    expect(res2.deliveryMethod).toBe('aibot_respond_msg');
    expect(mockWs.replyStreamCalls).toHaveLength(1);
    expect(mockWs.replyStreamCalls[0]).toMatchObject({
      reqId: 'req-ctx-1',
      content: 'second reply',
      finish: true,
    });

    // Tier 3: third reply with same token falls back to proactive aibot_send_msg
    const res3 = await adapter.reply(token1, { text: 'third reply' });
    expect(res3.deliveryMethod).toBe('aibot_send_msg');
    expect(mockWs.sendMessageCalls).toHaveLength(1);
    expect(mockWs.sendMessageCalls[0]).toEqual({
      chatId: 'wrGroup99',
      body: { msgtype: 'markdown', markdown: { content: 'third reply' } },
    });

    // Also test TTL expiration waterfall on a fresh message
    mockWs.emitEvent('message', {
      cmd: 'aibot_msg_callback',
      headers: { req_id: 'req-ctx-2' },
      body: {
        msgid: 'm-2',
        aibotid: 'bot-1',
        chattype: 'single',
        from: { userid: 'u2' },
        response_url: 'https://qyapi.weixin.qq.com/cgi-bin/aibot/response?code=expired',
        msgtype: 'text',
        text: { content: 'hi again' },
      } as BaseMessage,
    });
    await vi.waitFor(() => expect(received).toHaveLength(2));
    const token2 = received[1]!.replyToken;

    // Advance beyond both responseUrlTtlMs (30s) and respondMsgTtlMs (10s), within fallbackRetentionMs (120s)
    now += 40_000;
    const resExpiredCtx = await adapter.reply(token2, { text: 'late reply' });
    expect(resExpiredCtx.deliveryMethod).toBe('aibot_send_msg');
    expect(mockWs.sendMessageCalls[1]).toEqual({
      chatId: 'u2',
      body: { msgtype: 'markdown', markdown: { content: 'late reply' } },
    });

    // Advance beyond fallbackRetentionMs -> token gone
    now += 200_000;
    await expect(adapter.reply(token2, { text: 'too late' })).rejects.toMatchObject({
      code: 'REPLY_TOKEN_NOT_FOUND',
      statusCode: 404,
    });

    // With explicit fallbackTarget, expired token still sends proactively
    const resFallback = await adapter.reply(
      token2,
      { text: 'recovered' },
      { fallbackTarget: { chatId: 'u2', chatType: 'direct' } },
    );
    expect(resFallback.deliveryMethod).toBe('aibot_send_msg');
    expect(resFallback.chatId).toBe('u2');
  });

  it('falls back to WS when response_url returns non-zero errcode or HTTP error, and surfaces disconnect/upstream errors', async () => {
    const mockWs = new MockWeComWsClient();
    const fetchMock: typeof fetch = async () =>
      new Response(JSON.stringify({ errcode: 40008, errmsg: 'invalid response_url' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });

    const adapter = new WeComAdapter({
      botId: 'bot-1',
      secret: 'sec-1',
      logger: silentLogger,
      wsClientFactory: () => mockWs,
      fetchFn: fetchMock,
    });

    const received: InboundMessage[] = [];
    adapter.onMessage((msg) => {
      received.push(msg);
    });
    await adapter.start();

    mockWs.emitEvent('message', {
      cmd: 'aibot_msg_callback',
      headers: { req_id: 'req-fall' },
      body: {
        msgid: 'm-fall',
        aibotid: 'bot-1',
        chattype: 'single',
        from: { userid: 'u9' },
        response_url: 'https://qyapi.weixin.qq.com/bad',
        msgtype: 'text',
        text: { content: 'hello' },
      } as BaseMessage,
    });
    await vi.waitFor(() => expect(received).toHaveLength(1));

    const result = await adapter.reply(received[0]!.replyToken, { text: 'fallback answer' });
    expect(result.deliveryMethod).toBe('aibot_respond_msg');

    // Upstream non-zero ack on sendMessage
    mockWs.sendMessageImpl = async () => ({
      headers: { req_id: 'err' },
      errcode: 50001,
      errmsg: 'rate limited',
    });
    await expect(adapter.send({ chatId: 'u9' }, { text: 'ping' })).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
      statusCode: 502,
    });

    // Disconnected error
    mockWs.disconnect();
    await expect(adapter.send({ chatId: 'u9' }, { text: 'ping' })).rejects.toThrowError(BridgeError);
    await expect(adapter.send({ chatId: 'u9' }, { text: 'ping' })).rejects.toMatchObject({
      code: 'ADAPTER_DISCONNECTED',
      statusCode: 503,
    });
  });

  it('constructs with the real @wecom/aibot-node-sdk WSClient without connecting prematurely', () => {
    const adapter = new WeComAdapter({
      botId: 'real-sdk-bot',
      secret: 'real-sdk-secret',
      logger: silentLogger,
    });
    expect(adapter.status()).toMatchObject({
      adapter: 'wecom',
      accountId: 'real-sdk-bot',
      connected: false,
      state: 'stopped',
    });
  });
});
