import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { BaseMessage, SendMsgBody, WSClientEventMap, WsFrame, WsFrameHeaders } from '@wecom/aibot-node-sdk';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdapterRegistry } from '../src/adapters/registry.js';
import { WeComAdapter, type WeComWsClientLike } from '../src/adapters/wecom/index.js';
import { BridgeService } from '../src/bridge/service.js';
import { HttpBridgeClient } from '../src/control/client.js';
import { ControlHttpServer } from '../src/control/server.js';
import { AppLogger } from '../src/logger.js';
import { createImBridgeMcpServer } from '../src/mcp/server.js';
import { ChatStore } from '../src/store/chat-store.js';
import { utf8ByteLength } from '../src/utils/markdown-chunker.js';
import { WebhookForwarder, type OrcaWebhookPayload } from '../src/webhook/index.js';
import { MockWeComMediaMethods } from './helpers/wecom-ws.js';

class IntegrationMockWeComWs extends MockWeComMediaMethods implements WeComWsClientLike {
  isConnected = false;
  sendMessageCalls: Array<{ chatId: string; body: SendMsgBody }> = [];
  replyStreamCalls: Array<{ reqId: string; content: string; finish?: boolean }> = [];
  private readonly handlers = new Map<string, Set<(...args: unknown[]) => void>>();

  connect(): this {
    this.isConnected = true;
    return this;
  }

  disconnect(): void {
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
    _streamId: string,
    content: string,
    finish?: boolean,
  ): Promise<WsFrame> {
    this.replyStreamCalls.push({ reqId: frame.headers.req_id, content, finish });
    return { headers: { req_id: frame.headers.req_id }, errcode: 0, errmsg: 'ok' };
  }

  async sendMessage(chatid: string, body: SendMsgBody): Promise<WsFrame> {
    this.sendMessageCalls.push({ chatId: chatid, body });
    return { headers: { req_id: 'ws-send-1' }, errcode: 0, errmsg: 'ok' };
  }
}

const silentLogger = new AppLogger({ level: 'silent' });
const cleanupCallbacks: Array<() => Promise<void>> = [];

function parseToolResultJson<T = Record<string, unknown>>(result: unknown): T {
  const content = (result as { content?: Array<{ type?: string; text?: string }> })?.content;
  const text = content?.[0]?.text;
  if (!text) {
    throw new Error('Expected non-empty text content from MCP tool result');
  }
  return JSON.parse(text) as T;
}

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    const fn = cleanupCallbacks.pop();
    if (fn) await fn();
  }
});

describe('Control HTTP API + MCP Server End-to-End Integration', () => {
  it('forwards inbound WeCom events to Orca webhook and exposes 4 working MCP tools over HTTP control API', async () => {
    const webhookPayloads: OrcaWebhookPayload[] = [];
    const responseUrlBodies: string[] = [];

    // Local mock server serving both Orca webhook receiver and WeCom response_url
    const mockServer: Server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      if (req.url === '/orca-webhook') {
        webhookPayloads.push(JSON.parse(raw) as OrcaWebhookPayload);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      if (req.url === '/wecom-response-url') {
        responseUrlBodies.push(raw);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"errcode":0,"errmsg":"ok"}');
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
    cleanupCallbacks.push(
      () =>
        new Promise<void>((resolve) => {
          mockServer.close(() => resolve());
          mockServer.closeIdleConnections?.();
        }),
    );

    const mockPort = (mockServer.address() as AddressInfo).port;
    const orcaWebhookUrl = `http://127.0.0.1:${mockPort}/orca-webhook`;
    const wecomResponseUrl = `http://127.0.0.1:${mockPort}/wecom-response-url`;

    const mockWs = new IntegrationMockWeComWs();
    const wecomAdapter = new WeComAdapter({
      botId: 'bot-e2e',
      secret: 'sec-e2e',
      chunkDelayMs: 0,
      logger: silentLogger,
      wsClientFactory: () => mockWs,
    });

    const registry = new AdapterRegistry({ defaultAdapter: 'wecom', logger: silentLogger });
    registry.register(wecomAdapter);

    const chatStore = new ChatStore({
      storePath: null,
      initialChats: [
        { adapter: 'wecom', chatId: 'wrOpsGroup', chatType: 'group', label: 'Ops Alerts' },
      ],
      logger: silentLogger,
    });

    const webhookForwarder = new WebhookForwarder({
      targets: [
        {
          name: 'orca-local',
          url: orcaWebhookUrl,
          timeoutMs: 5000,
          maxRetries: 1,
          retryBaseDelayMs: 10,
        },
      ],
      logger: silentLogger,
    });

    const service = new BridgeService({
      registry,
      chatStore,
      webhookForwarder,
      defaultAdapter: 'wecom',
      logger: silentLogger,
    });
    await service.start();
    cleanupCallbacks.push(() => service.stop());

    mockWs.emitEvent('connected');
    mockWs.emitEvent('authenticated');

    const controlServer = new ControlHttpServer({
      service,
      host: '127.0.0.1',
      port: 0,
      token: 'local-secret-token',
      logger: silentLogger,
    });
    const controlAddr = await controlServer.start();
    cleanupCallbacks.push(() => controlServer.stop());

    // Verify /health is open and /v1/* rejects unauthorized callers
    const healthRes = await fetch(`${controlAddr.url}/health`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ ok: true });

    const unauthRes = await fetch(`${controlAddr.url}/v1/status`);
    expect(unauthRes.status).toBe(401);

    const wrongAuthRes = await fetch(`${controlAddr.url}/v1/status`, {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    expect(wrongAuthRes.status).toBe(401);

    // Connect MCP Client <-> MCP Server via InMemoryTransport backed by HttpBridgeClient
    const bridgeClient = new HttpBridgeClient({
      baseUrl: controlAddr.url,
      token: 'local-secret-token',
    });
    const mcpServer = createImBridgeMcpServer(bridgeClient);
    const mcpClient = new Client({ name: 'test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);
    cleanupCallbacks.push(async () => {
      await mcpClient.close();
      await mcpServer.close();
    });

    // 1. Verify exact 4 MCP tools & annotations
    const toolsResult = await mcpClient.listTools();
    const toolNames = toolsResult.tools.map((t) => t.name).sort();
    expect(toolNames).toEqual([
      'im_bridge_status',
      'im_list_chats',
      'im_reply_message',
      'im_send_message',
    ]);
    const statusTool = toolsResult.tools.find((t) => t.name === 'im_bridge_status');
    expect(statusTool?.annotations?.readOnlyHint).toBe(true);

    // 2. Simulate inbound WeCom group message -> verify Orca webhook delivery
    mockWs.emitEvent('message', {
      cmd: 'aibot_msg_callback',
      headers: { req_id: 'req-e2e-1' },
      body: {
        msgid: 'msg-e2e-1',
        aibotid: 'bot-e2e',
        chatid: 'wrOpsGroup',
        chattype: 'group',
        from: { userid: 'alice' },
        create_time: 1_700_000_500,
        response_url: wecomResponseUrl,
        msgtype: 'text',
        text: { content: '@bot check prod alerts' },
      } as BaseMessage,
    });

    await vi.waitFor(() => {
      expect(webhookPayloads).toHaveLength(1);
    });

    const delivered = webhookPayloads[0]!;
    expect(delivered).toMatchObject({
      event: 'im.message',
      adapter: 'wecom',
      chat_id: 'wrOpsGroup',
      chat_type: 'group',
      chat_label: 'Ops Alerts',
      sender_id: 'alice',
      message_id: 'msg-e2e-1',
      text: '@bot check prod alerts',
      subject: 'wecom:wrOpsGroup',
    });
    expect(delivered.reply_token).toMatch(/^wecom:/);

    // 3. Call im_bridge_status
    const statusCall = await mcpClient.callTool({ name: 'im_bridge_status', arguments: {} });
    expect(statusCall.isError).toBeFalsy();
    const parsedStatus = parseToolResultJson<{
      ok: boolean;
      adapters: Array<{ adapter: string; connected: boolean; state: string }>;
    }>(statusCall);
    expect(parsedStatus.ok).toBe(true);
    expect(parsedStatus.adapters[0]).toMatchObject({
      adapter: 'wecom',
      connected: true,
      state: 'connected',
    });

    // 4. Call im_list_chats
    const listCall = await mcpClient.callTool({
      name: 'im_list_chats',
      arguments: { adapter: 'wecom', chat_type: 'group' },
    });
    expect(listCall.isError).toBeFalsy();
    const parsedChats = parseToolResultJson<{
      count: number;
      chats: Array<Record<string, unknown>>;
    }>(listCall);
    expect(parsedChats.count).toBe(1);
    expect(parsedChats.chats[0]).toMatchObject({
      adapter: 'wecom',
      chat_id: 'wrOpsGroup',
      chat_type: 'group',
      label: 'Ops Alerts',
      last_sender_id: 'alice',
      source: 'configured',
    });

    // 5. Call im_reply_message using reply_token from webhook payload
    const replyCall = await mcpClient.callTool({
      name: 'im_reply_message',
      arguments: {
        reply_token: delivered.reply_token,
        text: 'All green!',
      },
    });
    expect(replyCall.isError).toBeFalsy();
    const parsedReply = parseToolResultJson(replyCall);
    expect(parsedReply).toEqual({
      ok: true,
      adapter: 'wecom',
      chatId: 'wrOpsGroup',
      deliveryMethod: 'aibot_respond_msg',
      messageId: 'req-e2e-1',
    });
    expect(responseUrlBodies).toHaveLength(0);
    expect(mockWs.replyStreamCalls).toContainEqual({ reqId: 'req-e2e-1', content: 'All green!', finish: true });

    // 6. Call im_send_message proactively
    const sendCall = await mcpClient.callTool({
      name: 'im_send_message',
      arguments: {
        chat_id: 'wrOpsGroup',
        text: 'Proactive update',
      },
    });
    expect(sendCall.isError).toBeFalsy();
    const parsedSend = parseToolResultJson(sendCall);
    expect(parsedSend).toMatchObject({
      ok: true,
      adapter: 'wecom',
      chatId: 'wrOpsGroup',
      deliveryMethod: 'aibot_send_msg',
    });
    expect(mockWs.sendMessageCalls).toEqual([
      {
        chatId: 'wrOpsGroup',
        body: { msgtype: 'markdown', markdown: { content: 'Proactive update' } },
      },
    ]);

    // 7. Verify MCP tool error paths return isError: true
    const badAdapterCall = await mcpClient.callTool({
      name: 'im_send_message',
      arguments: {
        adapter: 'nonexistent',
        chat_id: 'wrOpsGroup',
        text: 'hello',
      },
    });
    expect(badAdapterCall.isError).toBe(true);

    const missingTargetReply = await mcpClient.callTool({
      name: 'im_reply_message',
      arguments: {
        text: 'orphan reply',
      },
    });
    expect(missingTargetReply.isError).toBe(true);

    // 8. Multi-chunk long CJK Markdown table reply via MCP im_reply_message
    mockWs.emitEvent('message', {
      cmd: 'aibot_msg_callback',
      headers: { req_id: 'req-e2e-long' },
      body: {
        msgid: 'msg-e2e-long',
        aibotid: 'bot-e2e',
        chatid: 'wrOpsGroup',
        chattype: 'group',
        from: { userid: 'bob' },
        response_url: wecomResponseUrl,
        msgtype: 'text',
        text: { content: '@bot send weekly table' },
      } as BaseMessage,
    });

    await vi.waitFor(() => {
      expect(webhookPayloads).toHaveLength(2);
    });

    mockWs.sendMessageCalls.length = 0;
    responseUrlBodies.length = 0;

    const longMarkdownReport = [
      '# 周报汇总',
      '',
      '| 模块 | 负责人 | 周报详情与核心进展 |',
      '| --- | --- | --- |',
      ...Array.from(
        { length: 45 },
        (_, idx) => `| 子系统-${idx + 1} | 张三 | 第${idx + 1}周完成企业微信长消息分片与表格表头自动延续测试验证 |`,
      ),
    ].join('\n');
    expect(utf8ByteLength(longMarkdownReport)).toBeGreaterThan(4096);

    const longReplyCall = await mcpClient.callTool({
      name: 'im_reply_message',
      arguments: {
        reply_token: webhookPayloads[1]!.reply_token,
        text: longMarkdownReport,
      },
    });
    expect(longReplyCall.isError).toBeFalsy();
    const parsedLongReply = parseToolResultJson<{
      ok: boolean;
      deliveryMethod: string;
      chunkCount?: number;
      deliveryMethods?: string[];
    }>(longReplyCall);

    expect(parsedLongReply.ok).toBe(true);
    expect(parsedLongReply.deliveryMethod).toBe('aibot_respond_msg');
    expect(parsedLongReply.chunkCount).toBeGreaterThan(1);
    expect(responseUrlBodies).toHaveLength(0);
    expect(mockWs.sendMessageCalls).toHaveLength(parsedLongReply.chunkCount! - 1);

    expect(utf8ByteLength(mockWs.replyStreamCalls.at(-1)!.content)).toBeLessThanOrEqual(4000);
    for (const sent of mockWs.sendMessageCalls) {
      expect(sent.chatId).toBe('wrOpsGroup');
      expect(sent.body.msgtype).toBe('markdown');
      if (sent.body.msgtype === 'markdown') {
        expect(utf8ByteLength(sent.body.markdown.content)).toBeLessThanOrEqual(4000);
        expect(sent.body.markdown.content).toContain('| 模块 | 负责人 | 周报详情与核心进展 |\n| --- | --- | --- |');
      }
    }

    // Native media survives the MCP -> control API -> service boundary.
    const mediaDir = await mkdtemp(join(tmpdir(), 'wecom-mcp-media-'));
    cleanupCallbacks.push(() => rm(mediaDir, { recursive: true, force: true }));
    const mediaPath = join(mediaDir, 'report.txt');
    await writeFile(mediaPath, 'offline report');
    const mediaSend = await mcpClient.callTool({
      name: 'im_send_message',
      arguments: { chat_id: 'explicit-user', media_path: mediaPath, media_type: 'file' },
    });
    expect(mediaSend.isError).toBeFalsy();
    expect(mockWs.sendMediaMessage).toHaveBeenCalledWith('explicit-user', 'file', 'uploaded-media');

    const mediaReply = await mcpClient.callTool({
      name: 'im_reply_message',
      arguments: { reply_token: webhookPayloads[1]!.reply_token, media_path: mediaPath, media_type: 'image', text: '附件说明' },
    });
    expect(mediaReply.isError).toBeFalsy();
    expect(mockWs.replyMedia).toHaveBeenCalledWith({ headers: { req_id: 'req-e2e-long' } }, 'image', 'uploaded-media');
    expect(mockWs.replyStreamCalls.at(-1)).toMatchObject({ reqId: 'req-e2e-long', content: '附件说明' });

    const captionCalls = mockWs.replyStreamCalls.length;
    mockWs.replyMedia.mockRejectedValueOnce({ headers: { req_id: 'req-e2e-long' }, errcode: 50001 });
    const mediaFailure = await mcpClient.callTool({
      name: 'im_reply_message',
      arguments: { reply_token: webhookPayloads[1]!.reply_token, media_path: mediaPath, text: 'must not send' },
    });
    expect(mediaFailure.isError).toBe(true);
    expect(mediaFailure.content).toEqual([expect.objectContaining({ text: expect.stringContaining('errcode=50001') })]);
    expect(mockWs.replyStreamCalls).toHaveLength(captionCalls);
    expect(responseUrlBodies).toHaveLength(0);
  });
});
