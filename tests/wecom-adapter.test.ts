import type { BaseMessage, SendMsgBody, WSClientEventMap, WsFrame, WsFrameHeaders } from '@wecom/aibot-node-sdk';
import { describe, expect, it, vi } from 'vitest';
import { BridgeError, type InboundMessage } from '../src/adapters/types.js';
import {
  DEFAULT_WECOM_MAX_MARKDOWN_BYTES,
  WeComAdapter,
  type WeComWsClientLike,
} from '../src/adapters/wecom/index.js';
import { AppLogger } from '../src/logger.js';
import { utf8ByteLength } from '../src/utils/markdown-chunker.js';
import { MockWeComMediaMethods } from './helpers/wecom-ws.js';

class MockWeComWsClient extends MockWeComMediaMethods implements WeComWsClientLike {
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

  it('prefers contextual WS replies, then HTTP on rejection, then the original chat on expiry', async () => {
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

    // Tier 1: contextual WS succeeds without touching response_url.
    const res1 = await adapter.reply(token1, { text: 'first reply' });
    expect(res1.deliveryMethod).toBe('aibot_respond_msg');
    expect(fetchCalls).toHaveLength(0);

    // SDK supports repeated replies on the inbound req_id while it remains valid.
    const res2 = await adapter.reply(token1, { text: 'second reply' });
    expect(res2.deliveryMethod).toBe('aibot_respond_msg');
    expect(mockWs.replyStreamCalls).toHaveLength(2);
    expect(mockWs.replyStreamCalls[1]).toMatchObject({
      reqId: 'req-ctx-1',
      content: 'second reply',
      finish: true,
    });

    // A definitive negative ACK permits the single-use HTTP compatibility fallback.
    mockWs.replyStreamImpl = async (frame) => {
      throw { headers: frame.headers, errcode: 40008, errmsg: 'rejected' };
    };
    expect((await adapter.reply(token1, { text: 'HTTP reply' })).deliveryMethod).toBe('response_url');
    expect(fetchCalls).toHaveLength(1);
    expect(JSON.parse(fetchCalls[0]!.body).markdown.content).toBe('HTTP reply');
    // Expiry sends to the cached original chat, even if an alternate fallback is supplied.
    now += 11_000;
    const res3 = await adapter.reply(token1, { text: 'third reply' }, { fallbackTarget: { chatId: 'wrong-chat' } });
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

  it('falls back to proactive WS after a rejected contextual reply and HTTP error, and surfaces disconnect/upstream errors', async () => {
    const mockWs = new MockWeComWsClient();
    mockWs.replyStreamImpl = async (frame) => { throw { headers: frame.headers, errcode: 40008 }; };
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
    expect(result.deliveryMethod).toBe('aibot_send_msg');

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
      details: {
        cachedReplyTokens: 0,
        maxMarkdownBytes: DEFAULT_WECOM_MAX_MARKDOWN_BYTES,
      },
    });
  });

  it('chunks long Markdown tables sequentially on send() with inter-chunk delay and preserves single-chunk result shape', async () => {
    const mockWs = new MockWeComWsClient();
    const sleepCalls: number[] = [];
    let sendSeq = 0;
    mockWs.sendMessageImpl = async () => {
      sendSeq += 1;
      return { headers: { req_id: `send-seq-${sendSeq}` }, errcode: 0, errmsg: 'ok' };
    };

    const adapter = new WeComAdapter({
      botId: 'bot-1',
      secret: 'sec-1',
      maxMarkdownBytes: 180,
      chunkDelayMs: 75,
      sleepFn: async (ms) => {
        sleepCalls.push(ms);
      },
      logger: silentLogger,
      wsClientFactory: () => mockWs,
    });
    await adapter.start();

    // Single-chunk send preserves exact legacy SendResult shape and performs no sleep
    const shortRes = await adapter.send({ chatId: 'wrGroup1' }, { text: 'short ok' });
    expect(shortRes).toEqual({
      ok: true,
      adapter: 'wecom',
      chatId: 'wrGroup1',
      deliveryMethod: 'aibot_send_msg',
      messageId: 'send-seq-1',
    });
    expect(sleepCalls).toEqual([]);

    // Multi-chunk table send
    const longTable = [
      '| 任务 | 状态 | 说明 |',
      '| --- | --- | --- |',
      ...Array.from({ length: 8 }, (_, i) => `| 任务${i + 1} | 完成 | 中文详情记录行_${i + 1} |`),
    ].join('\n');

    const longRes = await adapter.send({ chatId: 'wrGroup1' }, { text: longTable });
    expect(longRes.chunkCount).toBeGreaterThan(1);
    expect(mockWs.sendMessageCalls).toHaveLength(1 + longRes.chunkCount!);
    const deliveredChunks = mockWs.sendMessageCalls.slice(1).map((call) => call.body);
    expect(sleepCalls).toEqual(Array(longRes.chunkCount! - 1).fill(75));

    for (const body of deliveredChunks) {
      expect(body.msgtype).toBe('markdown');
      if (body.msgtype === 'markdown') {
        expect(utf8ByteLength(body.markdown.content)).toBeLessThanOrEqual(180);
        expect(body.markdown.content).toContain('| 任务 | 状态 | 说明 |\n| --- | --- | --- |');
      }
    }

    expect(longRes).toEqual({
      ok: true,
      adapter: 'wecom',
      chatId: 'wrGroup1',
      deliveryMethod: 'aibot_send_msg',
      messageId: 'send-seq-2',
      chunkCount: longRes.chunkCount,
      deliveryMethods: Array(longRes.chunkCount!).fill('aibot_send_msg'),
      messageIds: Array.from({ length: longRes.chunkCount! }, (_, idx) => `send-seq-${idx + 2}`),
    });
  });

  it('sends chunk 1 via contextual WS (or HTTP fallback) and chunks 2..N sequentially via proactive WS', async () => {
    const mockWs = new MockWeComWsClient();
    const fetchCalls: Array<{ url: string; content: string }> = [];
    let failResponseUrl = false;
    const sleepCalls: number[] = [];
    let sendSeq = 0;

    mockWs.sendMessageImpl = async () => {
      sendSeq += 1;
      return { headers: { req_id: `ws-msg-${sendSeq}` }, errcode: 0, errmsg: 'ok' };
    };

    const adapter = new WeComAdapter({
      botId: 'bot-1',
      secret: 'sec-1',
      maxMarkdownBytes: 180,
      chunkDelayMs: 50,
      sleepFn: async (ms) => {
        sleepCalls.push(ms);
      },
      fetchFn: async (input, init) => {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { markdown?: { content?: string } };
        fetchCalls.push({ url: String(input), content: parsed.markdown?.content ?? '' });
        if (failResponseUrl) {
          return new Response(JSON.stringify({ errcode: 40008, errmsg: 'expired' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
      logger: silentLogger,
      wsClientFactory: () => mockWs,
    });

    const received: InboundMessage[] = [];
    adapter.onMessage((msg) => {
      received.push(msg);
    });
    await adapter.start();

    const emitInbound = (msgid: string, reqId: string, responseUrl: string) => {
      mockWs.emitEvent('message', {
        cmd: 'aibot_msg_callback',
        headers: { req_id: reqId },
        body: {
          msgid,
          aibotid: 'bot-1',
          chatid: 'wrHemoryGroup',
          chattype: 'group',
          from: { userid: 'hemi' },
          response_url: responseUrl,
          msgtype: 'text',
          text: { content: 'report' },
        } as BaseMessage,
      });
    };

    const longReport = [
      '| 日期 | 新增记忆 | 摘要 |',
      '| --- | --- | --- |',
      ...Array.from({ length: 6 }, (_, i) => `| 2026-12-0${i + 1} | ${i + 3} 条 | 中文统计报告条目_${i + 1} |`),
    ].join('\n');

    // Case 1: chunk 1 via contextual WS, chunks 2..N via aibot_send_msg.
    emitInbound('m-multi-1', 'req-multi-1', 'https://qyapi.weixin.qq.com/resp/1');
    await vi.waitFor(() => expect(received).toHaveLength(1));

    const res1 = await adapter.reply(received[0]!.replyToken, { text: longReport });
    expect(res1.chunkCount).toBeGreaterThan(1);
    expect(fetchCalls).toHaveLength(0);
    expect(mockWs.replyStreamCalls).toHaveLength(1);
    expect(mockWs.sendMessageCalls).toHaveLength(res1.chunkCount! - 1);
    expect(res1.deliveryMethod).toBe('aibot_respond_msg');
    expect(res1.deliveryMethods).toEqual([
      'aibot_respond_msg',
      ...Array(res1.chunkCount! - 1).fill('aibot_send_msg'),
    ]);
    expect(res1.messageIds).toEqual(
      ['req-multi-1', ...Array.from({ length: res1.chunkCount! - 1 }, (_, i) => `ws-msg-${i + 1}`)],
    );
    expect(sleepCalls).toEqual(Array(res1.chunkCount! - 1).fill(50));
    expect(utf8ByteLength(mockWs.replyStreamCalls[0]!.content)).toBeLessThanOrEqual(180);

    // Case 2: contextual WS is explicitly rejected -> HTTP confirms chunk 1.
    mockWs.replyStreamImpl = async (frame) => { throw { headers: frame.headers, errcode: 40008 }; };
    mockWs.sendMessageCalls.length = 0;
    fetchCalls.length = 0;
    sleepCalls.length = 0;
    sendSeq = 0;

    emitInbound('m-multi-2', 'req-multi-2', 'https://qyapi.weixin.qq.com/resp/2');
    await vi.waitFor(() => expect(received).toHaveLength(2));

    const res2 = await adapter.reply(received[1]!.replyToken, { text: longReport });
    expect(fetchCalls).toHaveLength(1);
    expect(mockWs.replyStreamCalls).toHaveLength(2);
    expect(mockWs.replyStreamCalls[1]?.reqId).toBe('req-multi-2');
    expect(mockWs.sendMessageCalls).toHaveLength(res2.chunkCount! - 1);
    expect(res2.deliveryMethod).toBe('response_url');
    expect(res2.deliveryMethods).toEqual([
      'response_url',
      ...Array(res2.chunkCount! - 1).fill('aibot_send_msg'),
    ]);
    expect(res2.messageIds).toEqual([
      ...Array.from({ length: res2.chunkCount! - 1 }, (_, i) => `ws-msg-${i + 1}`),
    ]);

    // Case 3: fail fast if WS disconnected on multi-chunk reply before consuming response_url
    failResponseUrl = false;
    fetchCalls.length = 0;
    emitInbound('m-multi-3', 'req-multi-3', 'https://qyapi.weixin.qq.com/resp/3');
    await vi.waitFor(() => expect(received).toHaveLength(3));
    mockWs.disconnect();

    await expect(adapter.reply(received[2]!.replyToken, { text: longReport })).rejects.toMatchObject({
      code: 'ADAPTER_DISCONNECTED',
      statusCode: 503,
    });
    expect(fetchCalls).toHaveLength(0);

    // Case 4: mid-sequence failure reports failed chunk and delivered count
    mockWs.connect();
    let callCount = 0;
    mockWs.sendMessageImpl = async () => {
      callCount += 1;
      if (callCount === 2) {
        return { headers: { req_id: 'err-2' }, errcode: 50001, errmsg: 'rate limit' };
      }
      return { headers: { req_id: `ok-${callCount}` }, errcode: 0, errmsg: 'ok' };
    };
    await expect(adapter.send({ chatId: 'wrHemoryGroup' }, { text: longReport })).rejects.toThrow(
      /chunk 2\/\d+ \(1 chunk\(s\) already delivered\)/,
    );

    // Case 5: multi-chunk reply when response_url and respond_msg are both absent/expired falls back to aibot_send_msg for all chunks
    mockWs.sendMessageCalls.length = 0;
    mockWs.replyStreamCalls.length = 0;
    let fallbackSeq = 0;
    mockWs.sendMessageImpl = async () => {
      fallbackSeq += 1;
      return { headers: { req_id: `fb-${fallbackSeq}` }, errcode: 0, errmsg: 'ok' };
    };
    mockWs.emitEvent('message', {
      cmd: 'aibot_msg_callback',
      headers: { req_id: '' },
      body: {
        msgid: 'm-multi-noctx',
        aibotid: 'bot-1',
        chatid: 'wrHemoryGroup',
        chattype: 'group',
        from: { userid: 'hemi' },
        msgtype: 'text',
        text: { content: 'fallback' },
      } as BaseMessage,
    });
    await vi.waitFor(() => expect(received).toHaveLength(4));

    const resFallbackAll = await adapter.reply(received[3]!.replyToken, { text: longReport });
    expect(resFallbackAll.chunkCount).toBeGreaterThan(1);
    expect(resFallbackAll.deliveryMethod).toBe('aibot_send_msg');
    expect(resFallbackAll.deliveryMethods).toEqual(
      Array(resFallbackAll.chunkCount!).fill('aibot_send_msg'),
    );
    expect(mockWs.sendMessageCalls).toHaveLength(resFallbackAll.chunkCount!);
  });
});
