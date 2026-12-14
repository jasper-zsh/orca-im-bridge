import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http, { type Server } from 'node:http';
import type net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  countExpandableEmbeds,
  DiscordAdapter,
  unicodeCharLength,
} from '../src/adapters/discord/index.js';
import { AdapterRegistry } from '../src/adapters/registry.js';
import { WeComAppAdapter } from '../src/adapters/wecom-app/index.js';
import { BridgeService } from '../src/bridge/service.js';
import {
  DEFAULT_CONTROL_SEND_TIMEOUT_MS,
  DEFAULT_CONTROL_TIMEOUT_MS,
  loadBridgeConfig,
  loadMcpClientConfig,
} from '../src/config/index.js';
import { HttpBridgeClient } from '../src/control/client.js';
import { ControlHttpServer } from '../src/control/server.js';
import { AppLogger } from '../src/logger.js';
import { createImBridgeMcpServer } from '../src/mcp/server.js';
import { ChatStore } from '../src/store/chat-store.js';
import { WebhookForwarder } from '../src/webhook/forwarder.js';

const TEST_AES_KEY = randomBytes(32).toString('base64').replace(/=+$/, '');
const CHANNEL_DAILY = '123456789012345678';
const CHANNEL_ALERTS = '234567890123456789';
const CHANNEL_OTHER = '345678901234567890';

function parseToolResultJson<T = Record<string, unknown>>(result: unknown): T {
  const content = (result as { content?: Array<{ type?: string; text?: string }> })?.content;
  const text = content?.[0]?.text;
  if (!text) {
    throw new Error('Expected non-empty text content from MCP tool result');
  }
  return JSON.parse(text) as T;
}

async function startMockDiscordAndWeComServer(options: { failMeRequests?: () => boolean } = {}) {
  const discordMessages: Array<{
    channelId?: string;
    via: 'bot' | 'webhook';
    contentType: string;
    bodyText: string;
    content?: string;
  }> = [];
  const wecomMessages: Array<Record<string, unknown>> = [];

  const server: Server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBuf = Buffer.concat(chunks);
    const rawText = rawBuf.toString('utf8');
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');

    // Discord mock routes
    if (url.pathname === '/api/v10/users/@me') {
      if (options.failMeRequests?.()) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Upstream Discord temporarily unavailable' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: '987654321098765432', username: 'orca-digest-bot', bot: true }));
      return;
    }

    const botChannelMatch = /^\/api\/v10\/channels\/(\d+)\/messages$/.exec(url.pathname);
    if (botChannelMatch) {
      const contentType = req.headers['content-type'] ?? '';
      let content: string | undefined;
      if (contentType.includes('application/json')) {
        content = (JSON.parse(rawText) as { content?: string }).content;
      }
      discordMessages.push({
        channelId: botChannelMatch[1],
        via: 'bot',
        contentType,
        bodyText: rawText,
        content,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `10000000000000000${discordMessages.length}`,
          channel_id: botChannelMatch[1],
        }),
      );
      return;
    }

    if (url.pathname.startsWith('/api/webhooks/')) {
      const contentType = req.headers['content-type'] ?? '';
      let content: string | undefined;
      if (contentType.includes('application/json')) {
        content = (JSON.parse(rawText) as { content?: string }).content;
      }
      discordMessages.push({
        via: 'webhook',
        contentType,
        bodyText: rawText,
        content,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `20000000000000000${discordMessages.length}`,
          channel_id: CHANNEL_ALERTS,
        }),
      );
      return;
    }

    // WeCom App mock routes
    if (url.pathname === '/cgi-bin/gettoken') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ errcode: 0, access_token: 'mock-wecom-tok', expires_in: 7200 }));
      return;
    }
    if (url.pathname === '/cgi-bin/message/send') {
      wecomMessages.push(JSON.parse(rawText) as Record<string, unknown>);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ errcode: 0, msgid: `wc-${wecomMessages.length}` }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    discordMessages,
    wecomMessages,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeIdleConnections?.();
      }),
  };
}

describe('DiscordAdapter & dual-adapter BridgeService / MCP integration', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('runs wecom-app and discord side-by-side over Control HTTP + MCP with cold-start channels, 28KB chunking, media upload, and zero secret leaks', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'discord-dual-e2e-'));
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }));
    const mockApi = await startMockDiscordAndWeComServer();
    cleanups.push(mockApi.close);

    const botSecret = 'MTIzNDU2Nzg5.TOP_SECRET_BOT_TOKEN_TEST';
    const webhookSecret = 'wHk_TOP_SECRET_WEBHOOK_TOKEN_TEST';

    const wecomApp = new WeComAppAdapter({
      corpId: 'ww-dual-test',
      agentId: 1000002,
      secret: 'wecom-secret',
      token: 'wecom-cb-token',
      encodingAesKey: TEST_AES_KEY,
      allowedUsers: ['owner01'],
      defaultChatId: 'owner01',
      defaultChatLabel: 'Owner Direct',
      callback: { listenHost: '127.0.0.1', listenPort: 0, path: '/wecom-app/dual/callback' },
      apiBaseUrl: `http://127.0.0.1:${mockApi.port}`,
      chunkDelayMs: 0,
      logger: new AppLogger({ level: 'silent' }),
    });

    const discord = new DiscordAdapter({
      botToken: botSecret,
      webhooks: {
        [CHANNEL_ALERTS]: `http://127.0.0.1:${mockApi.port}/api/webhooks/777777777777777777/${webhookSecret}`,
      },
      defaultChatId: CHANNEL_DAILY,
      defaultChatLabel: 'Daily Tech Report',
      channels: {
        [CHANNEL_DAILY]: 'Daily Tech Report',
        [CHANNEL_ALERTS]: 'Build Alerts',
      },
      apiBaseUrl: `http://127.0.0.1:${mockApi.port}/api/v10`,
      chunkDelayMs: 0,
      logger: new AppLogger({ level: 'silent' }),
    });

    const registry = new AdapterRegistry({
      defaultAdapter: 'wecom-app',
      logger: new AppLogger({ level: 'silent' }),
    });
    registry.register(wecomApp);
    registry.register(discord);

    const chatStore = new ChatStore({ storePath: null });
    const webhookForwarder = new WebhookForwarder({ targets: [] });
    const service = new BridgeService({
      registry,
      chatStore,
      webhookForwarder,
      defaultAdapter: 'wecom-app',
      logger: new AppLogger({ level: 'silent' }),
    });

    const controlServer = new ControlHttpServer({
      service,
      host: '127.0.0.1',
      port: 0,
      token: 'ctrl-dual-token',
      logger: new AppLogger({ level: 'silent' }),
    });

    await service.start();
    const controlAddr = await controlServer.start();
    cleanups.push(async () => {
      await controlServer.stop();
      await service.stop();
    });

    const httpClient = new HttpBridgeClient({
      baseUrl: controlAddr.url,
      token: 'ctrl-dual-token',
    });
    const mcpServer = createImBridgeMcpServer(httpClient);
    const mcpClient = new Client({ name: 'dual-test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);
    cleanups.push(async () => {
      await mcpClient.close();
      await mcpServer.close();
    });

    // 1. im_bridge_status shows both adapters healthy and zero leaked secrets
    const statusCall = await mcpClient.callTool({ name: 'im_bridge_status', arguments: {} });
    expect(statusCall.isError).toBeFalsy();
    const statusRaw = JSON.stringify(statusCall);
    expect(statusRaw).not.toContain(botSecret);
    expect(statusRaw).not.toContain(webhookSecret);

    const status = parseToolResultJson<{
      ok: boolean;
      adapters: Array<{ adapter: string; connected: boolean; details?: Record<string, unknown> }>;
    }>(statusCall);
    expect(status.ok).toBe(true);
    expect(status.adapters.map((a) => a.adapter).sort()).toEqual(['discord', 'wecom-app']);
    const discordStatus = status.adapters.find((a) => a.adapter === 'discord');
    expect(discordStatus?.connected).toBe(true);
    expect(discordStatus?.details).toMatchObject({
      mode: 'hybrid',
      authVerified: true,
      degraded: false,
      botUserId: '987654321098765432',
      botUsername: 'orca-digest-bot',
      webhookChannelCount: 1,
      knownChatsCount: 2,
    });

    // 2. im_list_chats(adapter="discord") shows pre-registered channels as group chats
    const listDiscord = await mcpClient.callTool({
      name: 'im_list_chats',
      arguments: { adapter: 'discord' },
    });
    expect(listDiscord.isError).toBeFalsy();
    const discordChats = parseToolResultJson<{
      count: number;
      chats: Array<{ adapter: string; chat_id: string; chat_type: string; label?: string }>;
    }>(listDiscord);
    expect(discordChats.count).toBe(2);
    expect(discordChats.chats).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          adapter: 'discord',
          chat_id: CHANNEL_DAILY,
          chat_type: 'group',
          label: 'Daily Tech Report',
        }),
        expect.objectContaining({
          adapter: 'discord',
          chat_id: CHANNEL_ALERTS,
          chat_type: 'group',
          label: 'Build Alerts',
        }),
      ]),
    );

    // 3. im_send_message(adapter="discord", text=<28KB report>) omitting chat_id uses defaultChatId
    const cards = Array.from({ length: 26 }, (_, idx) => {
      const n = idx + 1;
      const previews = Array.from(
        { length: n === 4 || n === 16 ? 7 : 3 },
        (__, p) => `[样片${p + 1}](https://cdn.example.test/m${n}/clip-${p + 1}.mp4)`,
      ).join(' · ');
      return [
        `### ${n}. Model-${n} 深度解析与实测评估`,
        `- 主页：[Civitai](<https://civitai.example.test/models/${1000 + n}>) · [HF](<https://hf.example.test/org/m-${n}>)`,
        `- 说明：本版本在动态一致性、画质细节、镜头平滑度与低显存量化推理方面进行了系统级优化，适用于 24GB 显存本地 ComfyUI 工作流部署。${'补充多场景对比数据、采样参数与显存占用实测记录。'.repeat(8)}`,
        `- 预览：${previews}`,
      ].join('\n');
    });
    const longReport = `# 技术日报\n\n${cards.join('\n\n')}`;
    expect(Buffer.byteLength(longReport, 'utf8')).toBeGreaterThanOrEqual(28_000);

    const sendDiscord = await mcpClient.callTool({
      name: 'im_send_message',
      arguments: {
        adapter: 'discord',
        text: longReport,
      },
    });
    expect(sendDiscord.isError).toBeFalsy();
    const sendRes = parseToolResultJson<{
      ok: boolean;
      adapter: string;
      chatId: string;
      chunkCount: number;
      providerMessageId: string;
      providerMessageIds: string[];
      messageId: string;
      messageIds: string[];
    }>(sendDiscord);

    expect(sendRes.ok).toBe(true);
    expect(sendRes.adapter).toBe('discord');
    expect(sendRes.chatId).toBe(CHANNEL_DAILY);
    expect(sendRes.chunkCount).toBeGreaterThanOrEqual(8);
    expect(sendRes.providerMessageIds).toHaveLength(sendRes.chunkCount);
    expect(sendRes.providerMessageId).toBe(sendRes.providerMessageIds[0]);
    expect(sendRes.messageId).toBe(sendRes.providerMessageId);
    expect(sendRes.messageIds).toEqual(sendRes.providerMessageIds);

    expect(mockApi.discordMessages).toHaveLength(sendRes.chunkCount);
    for (const msg of mockApi.discordMessages) {
      expect(msg.via).toBe('bot');
      expect(msg.channelId).toBe(CHANNEL_DAILY);
      expect(unicodeCharLength(msg.content!)).toBeLessThanOrEqual(1950);
      expect(countExpandableEmbeds(msg.content!)).toBeLessThanOrEqual(5);
    }

    // 4. Sending to webhook-mapped channel routes via webhook, and media_path uploads multipart
    const sampleImg = join(tmpDir, 'summary.png');
    await writeFile(sampleImg, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const sendMedia = await mcpClient.callTool({
      name: 'im_send_message',
      arguments: {
        adapter: 'discord',
        chat_id: CHANNEL_ALERTS,
        text: 'Attached build report',
        media_path: sampleImg,
        media_type: 'image',
      },
    });
    expect(sendMedia.isError).toBeFalsy();
    const mediaRes = parseToolResultJson<{
      ok: boolean;
      deliveryMethod: string;
      providerMessageId: string;
    }>(sendMedia);
    expect(mediaRes.ok).toBe(true);
    expect(mediaRes.deliveryMethod).toBe('discord_webhook_media');
    expect(mediaRes.providerMessageId).toMatch(/^20000000000000000/);

    const lastDiscordReq = mockApi.discordMessages.at(-1)!;
    expect(lastDiscordReq.via).toBe('webhook');
    expect(lastDiscordReq.contentType).toContain('multipart/form-data');
    expect(lastDiscordReq.bodyText).toContain('Attached build report');
    expect(lastDiscordReq.bodyText).toContain('summary.png');

    // 5. wecom-app continues functioning undisturbed in the same bridge
    const sendWeCom = await mcpClient.callTool({
      name: 'im_send_message',
      arguments: {
        adapter: 'wecom-app',
        text: '# Hello WeCom\n- All good',
      },
    });
    expect(sendWeCom.isError).toBeFalsy();
    expect(mockApi.wecomMessages).toHaveLength(1);
  });

  it('degrades gracefully when GET /users/@me fails at startup without blocking wecom-app, and recovers on send', async () => {
    let failMe = true;
    const mockApi = await startMockDiscordAndWeComServer({ failMeRequests: () => failMe });
    cleanups.push(mockApi.close);

    const botSecret = 'DEGRADED_BOOT_SECRET_TOKEN_XYZ';
    const wecomApp = new WeComAppAdapter({
      corpId: 'ww-degrade-test',
      agentId: 1000003,
      secret: 'wecom-sec',
      token: 'wecom-tok',
      encodingAesKey: TEST_AES_KEY,
      allowedUsers: ['owner01'],
      defaultChatId: 'owner01',
      callback: { listenHost: '127.0.0.1', listenPort: 0, path: '/wecom-app/degrade/callback' },
      apiBaseUrl: `http://127.0.0.1:${mockApi.port}`,
      chunkDelayMs: 0,
      logger: new AppLogger({ level: 'silent' }),
    });

    const discord = new DiscordAdapter({
      botToken: botSecret,
      defaultChatId: CHANNEL_DAILY,
      apiBaseUrl: `http://127.0.0.1:${mockApi.port}/api/v10`,
      maxRetries: 0,
      chunkDelayMs: 0,
      logger: new AppLogger({ level: 'silent' }),
    });

    const registry = new AdapterRegistry({ defaultAdapter: 'wecom-app' });
    registry.register(wecomApp);
    registry.register(discord);
    const service = new BridgeService({
      registry,
      chatStore: new ChatStore({ storePath: null }),
      webhookForwarder: new WebhookForwarder({ targets: [] }),
      defaultAdapter: 'wecom-app',
      logger: new AppLogger({ level: 'silent' }),
    });

    // Startup MUST NOT throw despite Discord 503
    await service.start();
    cleanups.push(() => service.stop());

    const initialStatus = service.getStatus();
    expect(initialStatus.ok).toBe(true); // wecom-app is connected!
    const dcInitial = initialStatus.adapters.find((a) => a.adapter === 'discord')!;
    expect(dcInitial.connected).toBe(false);
    expect(dcInitial.state).toBe('error');
    expect(dcInitial.details?.degraded).toBe(true);
    expect(dcInitial.details?.authVerified).toBe(false);
    expect(dcInitial.lastError).toContain('503');
    expect(JSON.stringify(dcInitial)).not.toContain(botSecret);

    // Once Discord network recovers, send() succeeds and promotes adapter back to connected
    failMe = false;
    const sent = await service.sendMessage({
      adapter: 'discord',
      text: 'Recovered delivery',
    });
    expect(sent.ok).toBe(true);
    expect(sent.providerMessageId).toBeDefined();

    const recovered = service.getStatus().adapters.find((a) => a.adapter === 'discord')!;
    expect(recovered.connected).toBe(true);
    expect(recovered.state).toBe('connected');
    expect(recovered.details?.degraded).toBe(false);
    expect(recovered.lastError).toBeUndefined();
  });

  it('enforces allowedChannels fail-closed policy and supports standalone webhook-only mode', async () => {
    const mockApi = await startMockDiscordAndWeComServer();
    cleanups.push(mockApi.close);

    // 1. Fail-closed allowlist
    const guarded = new DiscordAdapter({
      botToken: 'allowlist-bot-token',
      allowedChannels: [CHANNEL_DAILY],
      apiBaseUrl: `http://127.0.0.1:${mockApi.port}/api/v10`,
      verifyOnStart: false,
      chunkDelayMs: 0,
      logger: new AppLogger({ level: 'silent' }),
    });
    await guarded.start();

    const allowedRes = await guarded.send({ chatId: CHANNEL_DAILY }, { text: 'Allowed' });
    expect(allowedRes.ok).toBe(true);

    await expect(
      guarded.send({ chatId: CHANNEL_OTHER }, { text: 'Blocked' }),
    ).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      statusCode: 403,
    });

    await guarded.stop();

    // 2. Webhook-only standalone adapter (no botToken)
    const hookOnly = new DiscordAdapter({
      webhooks: {
        [CHANNEL_ALERTS]: `http://127.0.0.1:${mockApi.port}/api/webhooks/888888888888888888/onlyHookToken`,
      },
      defaultChatId: CHANNEL_ALERTS,
      chunkDelayMs: 0,
      logger: new AppLogger({ level: 'silent' }),
    });
    await hookOnly.start();
    expect(hookOnly.status().connected).toBe(true);
    expect(hookOnly.status().details?.mode).toBe('webhook');

    const hookRes = await hookOnly.send({ chatId: CHANNEL_ALERTS }, { text: 'Webhook-only ping' });
    expect(hookRes.ok).toBe(true);
    expect(hookRes.deliveryMethod).toBe('discord_webhook');
    expect(hookRes.providerMessageIds).toHaveLength(1);

    // Unmapped channel in webhook-only mode fails clearly
    await expect(
      hookOnly.send({ chatId: CHANNEL_OTHER }, { text: 'Missing hook' }),
    ).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
      statusCode: 400,
    });

    await hookOnly.stop();
  });

  it('uses separate fast timeoutMs for status/chats and longer sendTimeoutMs for /send and /reply', async () => {
    const slowControlServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      // Delay all routes by 220ms
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (url.pathname === '/v1/status') {
          res.end(
            JSON.stringify({
              ok: true,
              uptimeMs: 10,
              defaultAdapter: 'discord',
              webhookTargets: 0,
              knownChats: 1,
              adapters: [],
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            ok: true,
            adapter: 'discord',
            chatId: CHANNEL_DAILY,
            deliveryMethod: 'discord_bot_rest',
            chunkCount: 10,
            providerMessageId: 'm1',
            providerMessageIds: ['m1'],
          }),
        );
      }, 220);
    });
    await new Promise<void>((resolve) => slowControlServer.listen(0, '127.0.0.1', resolve));
    const port = (slowControlServer.address() as net.AddressInfo).port;
    cleanups.push(
      () =>
        new Promise<void>((resolve, reject) => {
          slowControlServer.close((err) => (err ? reject(err) : resolve()));
          slowControlServer.closeIdleConnections?.();
        }),
    );

    // Fast reads time out at 80ms, while /send and /reply succeed under 1500ms sendTimeoutMs
    const client = new HttpBridgeClient({
      baseUrl: `http://127.0.0.1:${port}`,
      timeoutMs: 80,
      sendTimeoutMs: 1500,
    });

    await expect(client.getStatus()).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
      statusCode: 504,
    });

    const sent = await client.sendMessage({
      adapter: 'discord',
      chatId: CHANNEL_DAILY,
      text: 'Long multi-chunk payload',
    });
    expect(sent.ok).toBe(true);
    expect(sent.chunkCount).toBe(10);

    const replied = await client.replyMessage({
      adapter: 'discord',
      chatId: CHANNEL_DAILY,
      text: 'Long multi-chunk reply',
    });
    expect(replied.ok).toBe(true);
  });

  it('validates Discord config combinations (discord-only, dual wecom-app+discord, env overrides, control.sendTimeoutMs)', async () => {
    expect(DEFAULT_CONTROL_TIMEOUT_MS).toBe(15_000);
    expect(DEFAULT_CONTROL_SEND_TIMEOUT_MS).toBe(90_000);

    const tmpDir = await mkdtemp(join(tmpdir(), 'discord-cfg-test-'));
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }));
    const cfgPath = join(tmpDir, 'config.json');

    await writeFile(
      cfgPath,
      JSON.stringify({
        defaultAdapter: 'wecom-app',
        control: { host: '127.0.0.1', port: 14190, sendTimeoutMs: 75000 },
        adapters: {
          wecomApp: {
            enabled: true,
            corpId: 'ww-test',
            agentId: 1000002,
            secret: 'wc-sec',
            token: 'wc-tok',
            encodingAesKey: TEST_AES_KEY,
          },
          discord: {
            enabled: true,
            botToken: '  discord-bot-tok  ',
            defaultChatId: `  ${CHANNEL_DAILY}  `,
            channels: {
              [CHANNEL_DAILY]: 'Daily Briefings',
              [CHANNEL_ALERTS]: { label: 'Owner DM', chatType: 'direct' },
            },
            allowedChannels: [CHANNEL_DAILY, CHANNEL_ALERTS],
            maxMessageChars: 1900,
            maxEmbedsPerMessage: 5,
            chunkDelayMs: 350,
          },
        },
      }),
      'utf8',
    );

    const dualCfg = loadBridgeConfig({ configPath: cfgPath, env: {} });
    expect(dualCfg.control.sendTimeoutMs).toBe(75_000);
    expect(dualCfg.adapters.wecomApp?.enabled).toBe(true);
    expect(dualCfg.adapters.discord?.botToken).toBe('discord-bot-tok');
    expect(dualCfg.adapters.discord?.defaultChatId).toBe(CHANNEL_DAILY);
    expect(dualCfg.adapters.discord?.maxMessageChars).toBe(1900);
    expect(dualCfg.adapters.discord?.addPartPrefix).toBe(false);

    // Discord-only via env vars (webhook-only)
    const hookEnvCfg = loadBridgeConfig({
      cwd: tmpDir,
      env: {
        BRIDGE_DEFAULT_ADAPTER: 'discord',
        BRIDGE_CONTROL_SEND_TIMEOUT_MS: '120000',
        DISCORD_WEBHOOKS_JSON: JSON.stringify({
          [CHANNEL_DAILY]: 'https://discord.com/api/webhooks/123456789012345678/mock-hook-tok',
        }),
        DISCORD_DEFAULT_CHAT_ID: CHANNEL_DAILY,
        DISCORD_MAX_EMBEDS_PER_MESSAGE: '4',
        DISCORD_ADD_PART_PREFIX: 'true',
      },
    });
    expect(hookEnvCfg.control.sendTimeoutMs).toBe(120_000);
    expect(hookEnvCfg.adapters.discord?.maxEmbedsPerMessage).toBe(4);
    expect(hookEnvCfg.adapters.discord?.addPartPrefix).toBe(true);

    // MCP client config reads BRIDGE_CONTROL_SEND_TIMEOUT_MS when present
    const mcpCfg = loadMcpClientConfig({
      env: {
        BRIDGE_CONTROL_TIMEOUT_MS: '10000',
        BRIDGE_CONTROL_SEND_TIMEOUT_MS: '95000',
      },
    });
    expect(mcpCfg.timeoutMs).toBe(10_000);
    expect(mcpCfg.sendTimeoutMs).toBe(95_000);

    // Enabled Discord without botToken or webhooks must be rejected
    const badCfgPath = join(tmpDir, 'bad-discord.json');
    await writeFile(
      badCfgPath,
      JSON.stringify({ adapters: { discord: { enabled: true } } }),
      'utf8',
    );
    expect(() => loadBridgeConfig({ configPath: badCfgPath, env: {} })).toThrow(
      /Discord adapter requires botToken or at least one entry in webhooks/,
    );

    // Disabled Discord without credentials is allowed
    const disabledCfgPath = join(tmpDir, 'disabled-discord.json');
    await writeFile(
      disabledCfgPath,
      JSON.stringify({ adapters: { discord: { enabled: false } } }),
      'utf8',
    );
    expect(loadBridgeConfig({ configPath: disabledCfgPath, env: {} }).adapters.discord?.enabled).toBe(
      false,
    );

    // Out-of-range maxMessageChars (> 2000) must be rejected
    expect(() =>
      loadBridgeConfig({
        cwd: tmpDir,
        env: {
          DISCORD_BOT_TOKEN: 'tok',
          DISCORD_MAX_MESSAGE_CHARS: '2500',
        },
      }),
    ).toThrow(/Invalid bridge configuration/);

    // Bundled config.example.json must stay valid against BridgeConfigSchema
    const exampleCfg = loadBridgeConfig({
      configPath: join(process.cwd(), 'config.example.json'),
      env: {},
    });
    expect(exampleCfg.adapters.discord?.enabled).toBe(false);
    expect(exampleCfg.adapters.discord?.maxMessageChars).toBe(1950);
    expect(exampleCfg.adapters.discord?.maxEmbedsPerMessage).toBe(5);
    expect(exampleCfg.control.sendTimeoutMs).toBe(90_000);
  });

  it('supports knownChats alias and outbound-only reply() fallback semantics', async () => {
    const mockApi = await startMockDiscordAndWeComServer();
    cleanups.push(mockApi.close);

    const adapter = new DiscordAdapter({
      botToken: 'known-chats-bot-token',
      knownChats: {
        [CHANNEL_DAILY]: 'Known Daily',
      },
      apiBaseUrl: `http://127.0.0.1:${mockApi.port}/api/v10`,
      verifyOnStart: false,
      chunkDelayMs: 0,
      logger: new AppLogger({ level: 'silent' }),
    });

    const registry = new AdapterRegistry({ defaultAdapter: 'discord' });
    registry.register(adapter);
    const service = new BridgeService({
      registry,
      chatStore: new ChatStore({ storePath: null }),
      webhookForwarder: new WebhookForwarder({ targets: [] }),
      defaultAdapter: 'discord',
      logger: new AppLogger({ level: 'silent' }),
    });
    await service.start();
    cleanups.push(() => service.stop());

    expect(service.listChats({ adapter: 'discord' })).toEqual([
      expect.objectContaining({
        adapter: 'discord',
        chatId: CHANNEL_DAILY,
        chatType: 'group',
        label: 'Known Daily',
      }),
    ]);

    // reply() without fallbackTarget or defaultChatId returns REPLY_TOKEN_NOT_FOUND (404)
    await expect(adapter.reply('discord:expired', { text: 'orphan' })).rejects.toMatchObject({
      code: 'REPLY_TOKEN_NOT_FOUND',
      statusCode: 404,
    });

    // reply() with fallbackTarget falls back to proactive send cleanly
    const replied = await adapter.reply(
      'discord:expired',
      { text: 'fallback reply' },
      { fallbackTarget: { chatId: CHANNEL_DAILY } },
    );
    expect(replied.ok).toBe(true);
    expect(replied.chatId).toBe(CHANNEL_DAILY);
    expect(replied.providerMessageId).toBeDefined();
  });
});
