import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http, { type Server } from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type tls from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { DiscordClient, sanitizeDiscordUrl } from '../src/adapters/discord/client.js';
import { AppLogger, redactLogValue } from '../src/logger.js';

interface RunningServer {
  server: Server;
  port: number;
  close: () => Promise<void>;
}

async function startHttpServer(handler: http.RequestListener): Promise<RunningServer> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as net.AddressInfo;
  return {
    server,
    port: address.port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeIdleConnections?.();
      }),
  };
}

describe('DiscordClient (Bot REST, Webhooks, 429 retry, multipart, CONNECT proxy, redaction)', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const fn = closers.pop()!;
      await fn();
    }
  });

  it('sends Bot Token Authorization header on GET /users/@me and POST /channels/{id}/messages', async () => {
    const seen: Array<{ method?: string; path: string; auth?: string; ua?: string; body?: string }> = [];

    const api = await startHttpServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const body = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      seen.push({
        method: req.method,
        path: url.pathname,
        auth: req.headers.authorization,
        ua: req.headers['user-agent'],
        body,
      });

      if (url.pathname === '/api/v10/users/@me') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: '900100200300400500', username: 'orca-bot', bot: true }));
        return;
      }
      if (url.pathname === '/api/v10/channels/123456789012345678/messages') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: '111222333444555666', channel_id: '123456789012345678' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    closers.push(api.close);

    const client = new DiscordClient({
      botToken: 'mock-bot-token-value-12345',
      apiBaseUrl: `http://127.0.0.1:${api.port}/api/v10`,
    });

    const user = await client.getCurrentUser();
    expect(user).toEqual({ id: '900100200300400500', username: 'orca-bot', bot: true });

    const sent = await client.sendMessage('123456789012345678', { content: 'Hello **Discord**' });
    expect(sent).toEqual({
      messageId: '111222333444555666',
      channelId: '123456789012345678',
      deliveryMethod: 'discord_bot_rest',
    });

    expect(seen).toHaveLength(2);
    expect(seen[0]?.auth).toBe('Bot mock-bot-token-value-12345');
    expect(seen[0]?.ua).toContain('orca-im-bridge');
    expect(seen[1]?.auth).toBe('Bot mock-bot-token-value-12345');
    expect(JSON.parse(seen[1]!.body!)).toEqual({ content: 'Hello **Discord**' });

    // Non-snowflake channel IDs must be rejected before making any network call
    await expect(client.sendChannelMessage('../users/@me', { content: 'x' })).rejects.toThrow(
      /Invalid Discord channel ID/,
    );
    expect(seen).toHaveLength(2);
  });

  it('delivers via Webhook with ?wait=true (preserving existing query params) and falls back to Bot REST for unmapped channels', async () => {
    const requests: Array<{ path: string; search: string; auth?: string; body: string }> = [];

    const api = await startHttpServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      requests.push({
        path: url.pathname,
        search: url.search,
        auth: req.headers.authorization,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: `msg-${requests.length}`, channel_id: '222333444555666777' }));
    });
    closers.push(api.close);

    const webhookUrl = `http://127.0.0.1:${api.port}/api/webhooks/998877665544332211/secretWebhookTokenXYZ?thread_id=555`;
    const client = new DiscordClient({
      botToken: 'hybrid-bot-token-secret',
      webhooks: {
        '222333444555666777': webhookUrl,
      },
      apiBaseUrl: `http://127.0.0.1:${api.port}/api/v10`,
    });

    const viaHook = await client.sendMessage('222333444555666777', { content: 'Webhook message' });
    expect(viaHook.deliveryMethod).toBe('discord_webhook');
    expect(viaHook.messageId).toBe('msg-1');
    expect(requests[0]?.auth).toBeUndefined();
    expect(requests[0]?.search).toContain('thread_id=555');
    expect(requests[0]?.search).toContain('wait=true');

    const viaBot = await client.sendMessage('333444555666777888', { content: 'Bot message' });
    expect(viaBot.deliveryMethod).toBe('discord_bot_rest');
    expect(viaBot.messageId).toBe('msg-2');
    expect(requests[1]?.auth).toBe('Bot hybrid-bot-token-secret');
  });

  it('handles HTTP 429 retry_after (JSON & header) and transient 5xx with deterministic backoff', async () => {
    let attempts = 0;
    const sleeps: number[] = [];

    const api = await startHttpServer((_req, res) => {
      attempts += 1;
      if (attempts === 1) {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '5' });
        res.end(JSON.stringify({ message: 'You are being rate limited.', retry_after: 1.25, global: false }));
        return;
      }
      if (attempts === 2) {
        res.writeHead(429, { 'Content-Type': 'text/plain', 'Retry-After': '2' });
        res.end('rate limited');
        return;
      }
      if (attempts === 3) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Service Unavailable' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'delivered-after-retries', channel_id: '123456789012345678' }));
    });
    closers.push(api.close);

    const client = new DiscordClient({
      botToken: 'retry-bot-token',
      apiBaseUrl: `http://127.0.0.1:${api.port}/api/v10`,
      maxRetries: 4,
      retryBaseDelayMs: 100,
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
      logger: new AppLogger({ level: 'silent' }),
    });

    const sent = await client.sendMessage('123456789012345678', { content: 'Retry test' });
    expect(sent.messageId).toBe('delivered-after-retries');
    expect(attempts).toBe(4);
    // Attempt 1 -> JSON retry_after=1.25s (1250ms); Attempt 2 -> header Retry-After=2s (2000ms); Attempt 3 -> 503 exp backoff (100 * 2^2 = 400ms)
    expect(sleeps).toEqual([1250, 2000, 400]);
  });

  it('uploads local attachments as multipart/form-data (payload_json + files[0])', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'discord-multipart-'));
    closers.push(() => rm(tmpDir, { recursive: true, force: true }));

    const imgPath = join(tmpDir, 'preview.png');
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await writeFile(imgPath, pngBytes);

    let receivedContentType = '';
    let receivedRaw = Buffer.alloc(0);

    const api = await startHttpServer(async (req, res) => {
      receivedContentType = req.headers['content-type'] ?? '';
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      receivedRaw = Buffer.concat(chunks);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'media-msg-1', channel_id: '123456789012345678' }));
    });
    closers.push(api.close);

    const client = new DiscordClient({
      botToken: 'media-bot-token',
      apiBaseUrl: `http://127.0.0.1:${api.port}/api/v10`,
    });

    const res = await client.sendMessage('123456789012345678', {
      content: 'Daily cover chart',
      media: { type: 'image', filePath: imgPath },
    });

    expect(res.messageId).toBe('media-msg-1');
    expect(res.deliveryMethod).toBe('discord_bot_rest_media');
    expect(receivedContentType).toMatch(/^multipart\/form-data; boundary=/);

    const bodyText = receivedRaw.toString('utf8');
    expect(bodyText).toContain('name="payload_json"');
    expect(bodyText).toContain('"content":"Daily cover chart"');
    expect(bodyText).toContain('"filename":"preview.png"');
    expect(bodyText).toContain('name="files[0]"; filename="preview.png"');
    expect(bodyText).toContain('Content-Type: image/png');
    expect(receivedRaw.includes(pngBytes)).toBe(true);

    // Missing file returns clean 400 INVALID_REQUEST
    await expect(
      client.sendMessage('123456789012345678', {
        media: { type: 'file', filePath: join(tmpDir, 'nonexistent.bin') },
      }),
    ).rejects.toThrow(/Failed to read Discord attachment/);
  });

  it('routes HTTPS requests strictly through authenticated HTTP CONNECT proxy with zero direct fallback', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'discord-https-proxy-'));
    closers.push(() => rm(tmp, { recursive: true, force: true }));

    const keyPath = join(tmp, 'server.key');
    const certPath = join(tmp, 'server.crt');

    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-days',
        '1',
        '-subj',
        '/CN=discord-proxy-only.invalid',
        '-addext',
        'subjectAltName=DNS:discord-proxy-only.invalid',
      ],
      { stdio: 'ignore' },
    );

    const [key, cert] = await Promise.all([readFile(keyPath), readFile(certPath)]);
    const seenPaths: string[] = [];

    const httpsApi = https.createServer({ key, cert }, (req, res) => {
      const tlsSocket = req.socket as tls.TLSSocket;
      expect(tlsSocket.servername).toBe('discord-proxy-only.invalid');
      const url = new URL(req.url ?? '/', 'https://discord-proxy-only.invalid');
      seenPaths.push(url.pathname);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (url.pathname === '/api/v10/users/@me') {
        res.end(JSON.stringify({ id: '900100200300400500', username: 'proxied-bot' }));
        return;
      }
      res.end(JSON.stringify({ id: 'proxied-msg-1', channel_id: '123456789012345678' }));
    });
    await new Promise<void>((resolve) => httpsApi.listen(0, '127.0.0.1', resolve));
    const httpsPort = (httpsApi.address() as net.AddressInfo).port;
    closers.push(
      () =>
        new Promise<void>((resolve, reject) => {
          httpsApi.close((err) => (err ? reject(err) : resolve()));
          httpsApi.closeIdleConnections?.();
        }),
    );

    const expectedAuth = `Basic ${Buffer.from('puser:psecret123').toString('base64')}`;
    const connectTargets: string[] = [];
    let rejectConnect = false;

    const proxyServer = http.createServer((_req, res) => {
      res.writeHead(405);
      res.end();
    });
    proxyServer.on('connect', (req, clientSocket, head) => {
      if (req.headers['proxy-authorization'] !== expectedAuth) {
        clientSocket.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
        clientSocket.destroy();
        return;
      }
      if (rejectConnect || req.url !== 'discord-proxy-only.invalid:443') {
        clientSocket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        clientSocket.destroy();
        return;
      }
      connectTargets.push(req.url);
      const upstream = net.connect(httpsPort, '127.0.0.1', () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstream.destroy());
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
    const proxyPort = (proxyServer.address() as net.AddressInfo).port;
    closers.push(
      () =>
        new Promise<void>((resolve, reject) => {
          proxyServer.close((err) => (err ? reject(err) : resolve()));
          proxyServer.closeIdleConnections?.();
        }),
    );

    let directFetchCalls = 0;
    const client = new DiscordClient({
      botToken: 'proxy-bot-secret',
      apiBaseUrl: 'https://discord-proxy-only.invalid/api/v10',
      outboundProxyUrl: `http://puser:psecret123@127.0.0.1:${proxyPort}`,
      tlsCa: cert,
      fetchFn: async () => {
        directFetchCalls += 1;
        throw new Error('Direct fetch must never be called when outboundProxyUrl is set');
      },
    });

    const user = await client.getCurrentUser();
    expect(user.username).toBe('proxied-bot');

    const sent = await client.sendMessage('123456789012345678', { content: 'Hello via CONNECT' });
    expect(sent.messageId).toBe('proxied-msg-1');
    expect(directFetchCalls).toBe(0);
    expect(connectTargets).toEqual([
      'discord-proxy-only.invalid:443',
      'discord-proxy-only.invalid:443',
    ]);
    expect(seenPaths).toEqual([
      '/api/v10/users/@me',
      '/api/v10/channels/123456789012345678/messages',
    ]);

    rejectConnect = true;
    await expect(client.sendMessage('123456789012345678', { content: 'blocked' })).rejects.toThrow(
      /CONNECT rejected.*403/,
    );
    expect(directFetchCalls).toBe(0);
  });

  it('strictly redacts botToken, webhook token segment, and proxy credentials in errors and logs', async () => {
    const botSecret = 'MTIzNDU2Nzg5.SUPER_SECRET_BOT_TOKEN_ABC';
    const webhookSecret = 'wHk_SUPER_SECRET_TOKEN_987654321';
    const proxyPass = 'Pr0xySuperSecretPass!';
    const rawWebhookUrl = `https://discord.example.test/api/webhooks/123456789012345678/${webhookSecret}`;
    const rawProxyUrl = `http://proxyUser:${encodeURIComponent(proxyPass)}@proxy.example.internal:3128`;

    const logChunks: string[] = [];
    const logger = new AppLogger({
      level: 'debug',
      scope: 'test',
      sink: {
        write(chunk: string) {
          logChunks.push(chunk);
        },
      },
    });

    const client = new DiscordClient({
      botToken: botSecret,
      webhooks: { '123456789012345678': rawWebhookUrl },
      outboundProxyUrl: rawProxyUrl,
      maxRetries: 0,
      logger,
      // Simulate upstream error message accidentally echoing secrets back
      fetchFn: async () => {
        throw new Error(
          `Failed talking to ${rawWebhookUrl} with Bot ${botSecret} via ${rawProxyUrl}`,
        );
      },
    });

    // Trigger failure directly on sanitizeDiscordUrl and client.scrubSecrets
    const sanitizedUrl = sanitizeDiscordUrl(rawWebhookUrl);
    expect(sanitizedUrl).toContain('/api/webhooks/123456789012345678/[REDACTED]');
    expect(sanitizedUrl).not.toContain(webhookSecret);

    // Trigger error on direct fetch path (without proxy) to verify error scrubbing
    const directClient = new DiscordClient({
      botToken: botSecret,
      webhooks: { '123456789012345678': rawWebhookUrl },
      maxRetries: 0,
      logger,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            code: 50001,
            message: `Echoed leak: Bot ${botSecret} / ${rawWebhookUrl} / ${rawProxyUrl}`,
          }),
          { status: 403, headers: { 'Content-Type': 'application/json' } },
        ),
    });

    let caughtMessage = '';
    try {
      await directClient.sendMessage('123456789012345678', { content: 'test' });
    } catch (error) {
      caughtMessage = error instanceof Error ? error.message : String(error);
    }

    expect(caughtMessage).not.toBe('');
    expect(caughtMessage).not.toContain(botSecret);
    expect(caughtMessage).not.toContain(webhookSecret);
    expect(caughtMessage).not.toContain(proxyPass);
    expect(caughtMessage).toContain('[REDACTED]');

    // Also verify AppLogger + redactLogValue scrub Discord webhook & Bot headers
    logger.error(`Leaked in msg: ${rawWebhookUrl} Bot ${botSecret} ${rawProxyUrl}`, {
      botToken: botSecret,
      webhookUrl: rawWebhookUrl,
      proxy: rawProxyUrl,
      err: new Error(`Fail ${rawWebhookUrl} Bot ${botSecret}`),
    });

    const allLogs = logChunks.join('\n');
    expect(allLogs).not.toContain(botSecret);
    expect(allLogs).not.toContain(webhookSecret);
    expect(allLogs).not.toContain(proxyPass);
    expect(allLogs).not.toContain(encodeURIComponent(proxyPass));

    const redacted = JSON.stringify(
      redactLogValue({
        botToken: botSecret,
        url: rawWebhookUrl,
        proxy: rawProxyUrl,
      }),
    );
    expect(redacted).not.toContain(botSecret);
    expect(redacted).not.toContain(webhookSecret);
    expect(redacted).not.toContain(proxyPass);

    // Ensure proxy-configured client also scrubs proxy credentials on scrubSecrets
    const scrubbedProxyErr = client.scrubSecrets(
      `Proxy error ${rawProxyUrl} ${proxyPass} ${botSecret} ${rawWebhookUrl}`,
    );
    expect(scrubbedProxyErr).not.toContain(botSecret);
    expect(scrubbedProxyErr).not.toContain(webhookSecret);
    expect(scrubbedProxyErr).not.toContain(proxyPass);
  });
});
