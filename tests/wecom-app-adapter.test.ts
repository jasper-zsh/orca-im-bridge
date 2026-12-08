import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http, { type Server } from 'node:http';
import type net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AdapterRegistry } from '../src/adapters/registry.js';
import {
  computeWeComSignature,
  encryptWeComMessage,
  WeComAppAdapter,
} from '../src/adapters/wecom-app/index.js';
import { BridgeService } from '../src/bridge/service.js';
import { loadBridgeConfig } from '../src/config/index.js';
import { DirectBridgeClient, HttpBridgeClient } from '../src/control/client.js';
import { ControlHttpServer } from '../src/control/server.js';
import { AppLogger, redactLogValue } from '../src/logger.js';
import { ChatStore } from '../src/store/chat-store.js';
import { WebhookForwarder } from '../src/webhook/forwarder.js';

const TEST_CORP_ID = 'wwtestcorp999';
const TEST_AGENT_ID = 1000009;
const TEST_TOKEN = 'test-callback-token-xyz';
const TEST_AES_KEY = randomBytes(32).toString('base64').replace(/=+$/, '');
const TEST_CALLBACK_PATH = '/wecom-app/random-unit-test-path/callback';

async function startMockWeComApi() {
  const sentPayloads: Array<Record<string, unknown>> = [];
  const server: Server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/cgi-bin/gettoken') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ errcode: 0, access_token: 'mock-access-token', expires_in: 7200 }));
      return;
    }
    if (url.pathname === '/cgi-bin/message/send') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      sentPayloads.push(parsed);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ errcode: 0, msgid: `sent-${sentPayloads.length}` }));
      return;
    }
    if (url.pathname === '/cgi-bin/media/get') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
      return;
    }
    if (url.pathname === '/cgi-bin/media/upload') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ errcode: 0, type: 'image', media_id: 'uploaded-media-99' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    sentPayloads,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeIdleConnections?.();
      }),
  };
}

describe('WeComAppAdapter end-to-end (offline callbacks, dedup, defaultChatId, redaction)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('handles GET echostr, fast POST ACK, MsgId dedup, allowlist, image download, and defaultChatId push', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'wecom-app-e2e-'));
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }));
    const mediaDir = join(tmpDir, 'media');
    const mockApi = await startMockWeComApi();
    cleanups.push(mockApi.close);

    const adapter = new WeComAppAdapter({
      corpId: TEST_CORP_ID,
      agentId: TEST_AGENT_ID,
      secret: 'mock-app-secret',
      token: TEST_TOKEN,
      encodingAesKey: TEST_AES_KEY,
      allowedUsers: ['owner01'],
      defaultChatId: 'owner01',
      defaultChatLabel: 'Owner WeChat',
      callback: {
        listenHost: '127.0.0.1',
        listenPort: 0,
        path: TEST_CALLBACK_PATH,
      },
      apiBaseUrl: `http://127.0.0.1:${mockApi.port}`,
      renderMode: 'wechat-plugin-text',
      maxTextBytes: 2000,
      chunkDelayMs: 0,
      mediaDir,
      logger: new AppLogger({ level: 'silent' }),
    });

    const registry = new AdapterRegistry({ defaultAdapter: 'wecom-app' });
    registry.register(adapter);
    const chatStore = new ChatStore({ storePath: null });
    const receivedWebhooks: Array<Record<string, unknown>> = [];
    const webhookForwarder = new WebhookForwarder({
      targets: [{ name: 'test-hook', url: 'https://hook.example.test/wecom', timeoutMs: 5000, maxRetries: 0, retryBaseDelayMs: 10 }],
      fetchFn: async (_url, init) => {
        // Simulate a slow downstream Orca webhook to verify callback ACK is non-blocking
        await new Promise((resolve) => setTimeout(resolve, 120));
        receivedWebhooks.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response('ok', { status: 200 });
      },
      logger: new AppLogger({ level: 'silent' }),
    });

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
      token: 'ctrl-secret',
      logger: new AppLogger({ level: 'silent' }),
    });

    await service.start();
    const controlAddr = await controlServer.start();
    cleanups.push(async () => {
      await controlServer.stop();
      await service.stop();
    });

    const cbAddr = adapter.getCallbackAddress();
    expect(cbAddr).toBeDefined();
    const cbBase = `http://127.0.0.1:${cbAddr!.port}`;

    // 1. Cold-start ChatStore pre-registration + proactive push without chat_id
    const chats = service.listChats({ adapter: 'wecom-app' });
    expect(chats).toHaveLength(1);
    expect(chats[0]?.chatId).toBe('owner01');
    expect(chats[0]?.label).toBe('Owner WeChat');

    const httpClient = new HttpBridgeClient({ baseUrl: controlAddr.url, token: 'ctrl-secret' });
    const proactiveRes = await httpClient.sendMessage({
      text: '# Alert\n- **CPU** ok',
      format: 'markdown',
    });
    expect(proactiveRes.ok).toBe(true);
    expect(proactiveRes.chatId).toBe('owner01');
    expect(mockApi.sentPayloads[0]?.msgtype).toBe('text');
    expect((mockApi.sentPayloads[0]?.text as { content: string }).content).toContain('【Alert】');
    expect((mockApi.sentPayloads[0]?.text as { content: string }).content).not.toContain('**');

    // 2. Wrong callback path returns 404
    const wrongPathRes = await fetch(`${cbBase}/`);
    expect(wrongPathRes.status).toBe(404);

    // 3. GET echostr verification succeeds and rejects tampered signature
    const echostrPlain = 'verify-echo-987654';
    const echostrEnc = encryptWeComMessage({
      encodingAesKey: TEST_AES_KEY,
      corpId: TEST_CORP_ID,
      plaintext: echostrPlain,
    });
    const ts = '1700000100';
    const nonce = 'nonce-abc';
    const getSig = computeWeComSignature(TEST_TOKEN, ts, nonce, echostrEnc);
    const getUrl = `${cbBase}${TEST_CALLBACK_PATH}?msg_signature=${getSig}&timestamp=${ts}&nonce=${nonce}&echostr=${encodeURIComponent(echostrEnc)}`;
    const verifyRes = await fetch(getUrl);
    expect(verifyRes.status).toBe(200);
    expect(await verifyRes.text()).toBe(echostrPlain);

    // Also tolerate literal unencoded '+' in Base64 echostr query strings
    const plusPlain = 'verify-echo-plus-test';
    let plusEnc = '';
    for (let attempt = 0; attempt < 64; attempt += 1) {
      const candidate = encryptWeComMessage({
        encodingAesKey: TEST_AES_KEY,
        corpId: TEST_CORP_ID,
        plaintext: plusPlain,
      });
      if (candidate.includes('+')) {
        plusEnc = candidate;
        break;
      }
    }
    expect(plusEnc).toContain('+');
    const plusSig = computeWeComSignature(TEST_TOKEN, ts, nonce, plusEnc);
    const unencodedPlusQuery = encodeURIComponent(plusEnc).replace(/%2B/g, '+');
    const plusVerifyRes = await fetch(
      `${cbBase}${TEST_CALLBACK_PATH}?msg_signature=${plusSig}&timestamp=${ts}&nonce=${nonce}&echostr=${unencodedPlusQuery}`,
    );
    expect(plusVerifyRes.status).toBe(200);
    expect(await plusVerifyRes.text()).toBe(plusPlain);

    const badVerifyRes = await fetch(
      `${cbBase}${TEST_CALLBACK_PATH}?msg_signature=${'0'.repeat(40)}&timestamp=${ts}&nonce=${nonce}&echostr=${encodeURIComponent(echostrEnc)}`,
    );
    expect(badVerifyRes.status).toBe(403);

    // 4. Helper to POST encrypted XML
    const postXml = async (plainXml: string) => {
      const enc = encryptWeComMessage({
        encodingAesKey: TEST_AES_KEY,
        corpId: TEST_CORP_ID,
        plaintext: plainXml,
      });
      const sig = computeWeComSignature(TEST_TOKEN, ts, nonce, enc);
      const body = `<xml><ToUserName><![CDATA[${TEST_CORP_ID}]]></ToUserName><Encrypt><![CDATA[${enc}]]></Encrypt><AgentID><![CDATA[${TEST_AGENT_ID}]]></AgentID></xml>`;
      return fetch(`${cbBase}${TEST_CALLBACK_PATH}?msg_signature=${sig}&timestamp=${ts}&nonce=${nonce}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/xml' },
        body,
      });
    };

    // 5. Fast ACK (< 100ms despite 120ms downstream webhook) + MsgId dedup
    const textXml = `<xml><ToUserName><![CDATA[${TEST_CORP_ID}]]></ToUserName><FromUserName><![CDATA[owner01]]></FromUserName><CreateTime>1700000101</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[hello from wechat]]></Content><MsgId>msg-dup-1</MsgId><AgentID>${TEST_AGENT_ID}</AgentID></xml>`;
    const t0 = Date.now();
    const postRes1 = await postXml(textXml);
    const ackMs = Date.now() - t0;
    expect(postRes1.status).toBe(200);
    expect(await postRes1.text()).toBe('');
    expect(ackMs).toBeLessThan(100);

    // Duplicate retry with identical MsgId should be ignored
    const postResDup = await postXml(textXml);
    expect(postResDup.status).toBe(200);

    // Unauthorized sender should be silently dropped
    const unauthXml = `<xml><ToUserName><![CDATA[${TEST_CORP_ID}]]></ToUserName><FromUserName><![CDATA[stranger99]]></FromUserName><CreateTime>1700000102</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[sneaky]]></Content><MsgId>msg-unauth-1</MsgId><AgentID>${TEST_AGENT_ID}</AgentID></xml>`;
    expect((await postXml(unauthXml)).status).toBe(200);

    // Mismatched AgentID should return 403
    const badAgentXml = `<xml><ToUserName><![CDATA[${TEST_CORP_ID}]]></ToUserName><FromUserName><![CDATA[owner01]]></FromUserName><CreateTime>1700000103</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[wrong agent]]></Content><MsgId>msg-bad-agent</MsgId><AgentID>9999999</AgentID></xml>`;
    expect((await postXml(badAgentXml)).status).toBe(403);

    // Inbound image downloads to mediaDir
    const imgXml = `<xml><ToUserName><![CDATA[${TEST_CORP_ID}]]></ToUserName><FromUserName><![CDATA[owner01]]></FromUserName><CreateTime>1700000104</CreateTime><MsgType><![CDATA[image]]></MsgType><MediaId><![CDATA[mid-img-1]]></MediaId><MsgId>msg-img-1</MsgId><AgentID>${TEST_AGENT_ID}</AgentID></xml>`;
    expect((await postXml(imgXml)).status).toBe(200);

    // Wait for async webhook fan-out
    await new Promise((resolve) => setTimeout(resolve, 260));
    expect(receivedWebhooks).toHaveLength(2);
    expect(receivedWebhooks[0]?.adapter).toBe('wecom-app');
    expect(receivedWebhooks[0]?.text).toBe('hello from wechat');

    const imgWebhook = receivedWebhooks[1]!;
    const attachments = imgWebhook.attachments as Array<{ filePath: string; type: string }>;
    expect(attachments).toHaveLength(1);
    expect(attachments[0]?.type).toBe('image');
    expect(existsSync(attachments[0]!.filePath)).toBe(true);

    // 6. Reply via reply_token + outbound image attachment
    const replyToken = String(receivedWebhooks[0]?.reply_token);
    const outImg = join(tmpDir, 'out.png');
    await writeFile(outImg, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const directClient = new DirectBridgeClient(service);
    const replyRes = await directClient.replyMessage({
      replyToken,
      text: 'Reply back to personal WeChat',
      media: { type: 'image', filePath: outImg },
    });
    expect(replyRes.ok).toBe(true);
    expect(replyRes.chunkCount).toBe(2);
    expect(mockApi.sentPayloads.some((p) => p.msgtype === 'image')).toBe(true);
  });

  it('loads wecomApp config cleanly via env vars and redacts secrets & proxy passwords in logs', () => {
    const cfg = loadBridgeConfig({
      env: {
        BRIDGE_DEFAULT_ADAPTER: 'wecom-app',
        WECOM_APP_CORP_ID: TEST_CORP_ID,
        WECOM_APP_AGENT_ID: String(TEST_AGENT_ID),
        WECOM_APP_SECRET: 'super-secret-value',
        WECOM_APP_TOKEN: TEST_TOKEN,
        WECOM_APP_ENCODING_AES_KEY: TEST_AES_KEY,
        WECOM_APP_ALLOWED_USERS: 'alice,bob',
        WECOM_APP_DEFAULT_CHAT_ID: 'alice',
        WECOM_APP_OUTBOUND_PROXY_URL: 'http://proxyUser:proxyPass123@proxy.example.internal:3128',
      },
    });
    expect(cfg.adapters.wecomApp?.agentId).toBe(TEST_AGENT_ID);
    expect(cfg.adapters.wecomApp?.allowedUsers).toEqual(['alice', 'bob']);
    expect(cfg.adapters.wecomApp?.renderMode).toBe('wechat-plugin-text');

    const redacted = JSON.stringify(
      redactLogValue({
        secret: 'super-secret-value',
        encodingAesKey: TEST_AES_KEY,
        proxy: 'http://proxyUser:proxyPass123@proxy.example.internal:3128',
        err: new Error('Request failed: https://api.example.com/x?access_token=abc999&corpsecret=xyz888'),
      }),
    );
    expect(redacted).not.toContain('super-secret-value');
    expect(redacted).not.toContain(TEST_AES_KEY);
    expect(redacted).not.toContain('proxyPass123');
    expect(redacted).not.toContain('abc999');
    expect(redacted).not.toContain('xyz888');
    expect(redacted).toContain('proxy.example.internal:3128');
  });
});
