import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http, { type Server } from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type tls from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { WeComAppClient } from '../src/adapters/wecom-app/index.js';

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

describe('WeComAppClient (offline mock HTTP + CONNECT proxy)', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const fn = closers.pop()!;
      await fn();
    }
  });

  it('deduplicates concurrent gettoken calls, refreshes early, and retries once on errcode 42001', async () => {
    let tokenCalls = 0;
    let sendCalls = 0;
    let nowMs = 1_000_000;

    const api = await startHttpServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/cgi-bin/gettoken') {
        tokenCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            errcode: 0,
            errmsg: 'ok',
            access_token: `tok-${tokenCalls}`,
            expires_in: 7200,
          }),
        );
        return;
      }
      if (url.pathname === '/cgi-bin/message/send') {
        sendCalls += 1;
        const tok = url.searchParams.get('access_token');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (sendCalls === 1 && tok === 'tok-1') {
          res.end(JSON.stringify({ errcode: 42001, errmsg: 'access_token expired' }));
          return;
        }
        res.end(JSON.stringify({ errcode: 0, errmsg: 'ok', msgid: `msg-${sendCalls}-${tok}` }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    closers.push(api.close);

    const client = new WeComAppClient({
      corpId: 'ww-mock',
      agentId: 1000002,
      secret: 'mock-secret',
      apiBaseUrl: `http://127.0.0.1:${api.port}`,
      tokenRefreshMarginSec: 600,
      now: () => nowMs,
    });

    // Single-flight concurrent token fetch
    const [t1, t2, t3] = await Promise.all([
      client.getAccessToken(),
      client.getAccessToken(),
      client.getAccessToken(),
    ]);
    expect(t1).toBe('tok-1');
    expect(t2).toBe('tok-1');
    expect(t3).toBe('tok-1');
    expect(tokenCalls).toBe(1);

    // First send returns 42001 -> invalidates cache, refreshes to tok-2, retries once
    const sent = await client.sendText('user01', 'hello');
    expect(sent.messageId).toBe('msg-2-tok-2');
    expect(tokenCalls).toBe(2);

    // Advance within refresh margin (7200 - 600 = 6600s) -> triggers proactive refresh
    nowMs += 6601 * 1000;
    const t4 = await client.getAccessToken();
    expect(t4).toBe('tok-3');
    expect(tokenCalls).toBe(3);
  });

  it('surfaces clear diagnostics for errcode 60020 trusted IP mismatch and supports media upload/download', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wecom-app-client-'));
    closers.push(() => rm(tmp, { recursive: true, force: true }));
    const sampleImg = join(tmp, 'sample.png');
    await writeFile(sampleImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));

    let return60020 = false;
    const api = await startHttpServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/cgi-bin/gettoken') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errcode: 0, access_token: 'tok-media', expires_in: 7200 }));
        return;
      }
      if (url.pathname === '/cgi-bin/media/upload') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errcode: 0, type: 'image', media_id: 'media-123' }));
        return;
      }
      if (url.pathname === '/cgi-bin/media/get') {
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Disposition': 'attachment; filename="pic.png"',
        });
        res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        return;
      }
      if (url.pathname === '/cgi-bin/message/send') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (return60020) {
          res.end(JSON.stringify({ errcode: 60020, errmsg: 'not allow to access from your ip, from ip: 203.0.113.10' }));
          return;
        }
        res.end(JSON.stringify({ errcode: 0, msgid: 'img-msg-1' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    closers.push(api.close);

    const client = new WeComAppClient({
      corpId: 'ww-mock',
      agentId: 1000002,
      secret: 'mock-secret',
      apiBaseUrl: `http://127.0.0.1:${api.port}`,
    });

    const uploaded = await client.uploadMedia('image', sampleImg);
    expect(uploaded.mediaId).toBe('media-123');
    const sentMedia = await client.sendMedia('user01', 'image', uploaded.mediaId);
    expect(sentMedia.messageId).toBe('img-msg-1');

    const downloaded = await client.downloadMedia('media-123', 1024 * 1024);
    expect(downloaded.contentType).toBe('image/png');
    expect(downloaded.filename).toBe('pic.png');
    expect(downloaded.data.length).toBe(4);

    return60020 = true;
    await expect(client.sendText('user01', 'blocked')).rejects.toThrow(/60020.*203\.0\.113\.10/);
  });

  it('routes outbound API calls through an authenticated HTTP CONNECT proxy', async () => {
    const api = await startHttpServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/cgi-bin/gettoken') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errcode: 0, access_token: 'tok-via-proxy', expires_in: 7200 }));
        return;
      }
      if (url.pathname === '/cgi-bin/message/send') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errcode: 0, msgid: 'proxied-msg-1' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    closers.push(api.close);

    const expectedAuth = `Basic ${Buffer.from('puser:ppass').toString('base64')}`;
    let connectCount = 0;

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
      connectCount += 1;
      const [host, portStr] = (req.url ?? '').split(':');
      const upstream = net.connect(Number(portStr), host!, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) {
          upstream.write(head);
        }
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

    const client = new WeComAppClient({
      corpId: 'ww-mock',
      agentId: 1000002,
      secret: 'mock-secret',
      apiBaseUrl: `http://127.0.0.1:${api.port}`,
      outboundProxyUrl: `http://puser:ppass@127.0.0.1:${proxyPort}`,
    });

    const sent = await client.sendText('user01', 'via proxy');
    expect(sent.messageId).toBe('proxied-msg-1');
    expect(connectCount).toBe(2); // gettoken + message/send

    const badAuthClient = new WeComAppClient({
      corpId: 'ww-mock',
      agentId: 1000002,
      secret: 'mock-secret',
      apiBaseUrl: `http://127.0.0.1:${api.port}`,
      outboundProxyUrl: `http://puser:wrong@127.0.0.1:${proxyPort}`,
    });
    await expect(badAuthClient.getAccessToken()).rejects.toThrow(/407/);
  });

  it('forces ALL HTTPS endpoints (gettoken, message/send, media/upload, media/get) through CONNECT tunnel without direct fallback', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wecom-https-proxy-'));
    closers.push(() => rm(tmp, { recursive: true, force: true }));

    const keyPath = join(tmp, 'server.key');
    const certPath = join(tmp, 'server.crt');
    const sampleImg = join(tmp, 'img.png');
    await writeFile(sampleImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));

    execFileSync('openssl', [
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
      '/CN=wecom-proxy-only.invalid',
      '-addext',
      'subjectAltName=DNS:wecom-proxy-only.invalid',
    ], { stdio: 'ignore' });

    const [key, cert] = await Promise.all([readFile(keyPath), readFile(certPath)]);
    const seenRequests: Array<{ path: string; host?: string; servername?: string | false | null }> = [];

    const httpsApi = https.createServer({ key, cert }, (req, res) => {
      const tlsSocket = req.socket as tls.TLSSocket;
      const url = new URL(req.url ?? '/', 'https://wecom-proxy-only.invalid');
      seenRequests.push({
        path: url.pathname,
        host: req.headers.host,
        servername: tlsSocket.servername,
      });

      if (url.pathname === '/cgi-bin/gettoken') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errcode: 0, access_token: 'https-tok-1', expires_in: 7200 }));
        return;
      }
      if (url.pathname === '/cgi-bin/message/send') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errcode: 0, msgid: 'https-msg-1' }));
        return;
      }
      if (url.pathname === '/cgi-bin/media/upload') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errcode: 0, type: 'image', media_id: 'https-media-1' }));
        return;
      }
      if (url.pathname === '/cgi-bin/media/get') {
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Disposition': 'attachment; filename="proxy.png"',
        });
        res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        return;
      }
      res.writeHead(404);
      res.end();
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

    const expectedAuth = `Basic ${Buffer.from('puser:ppass').toString('base64')}`;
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
      if (rejectConnect) {
        clientSocket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        clientSocket.destroy();
        return;
      }
      connectTargets.push(req.url ?? '');
      // Only tunnel the unresolvable .invalid host to our local HTTPS server;
      // if client ever bypassed proxy, direct DNS lookup for .invalid would fail.
      if (req.url !== 'wecom-proxy-only.invalid:443') {
        clientSocket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        clientSocket.destroy();
        return;
      }
      const upstream = net.connect(httpsPort, '127.0.0.1', () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) {
          upstream.write(head);
        }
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
    const client = new WeComAppClient({
      corpId: 'ww-mock',
      agentId: 1000002,
      secret: 'mock-secret',
      apiBaseUrl: 'https://wecom-proxy-only.invalid',
      outboundProxyUrl: `http://puser:ppass@127.0.0.1:${proxyPort}`,
      tlsCa: cert,
      fetchFn: async () => {
        directFetchCalls += 1;
        throw new Error('Direct fetch must never be called when outboundProxyUrl is set');
      },
    });

    const token = await client.getAccessToken();
    expect(token).toBe('https-tok-1');

    const sent = await client.sendText('user01', 'hello via https tunnel');
    expect(sent.messageId).toBe('https-msg-1');

    const uploaded = await client.uploadMedia('image', sampleImg);
    expect(uploaded.mediaId).toBe('https-media-1');

    const downloaded = await client.downloadMedia('https-media-1', 1024 * 1024);
    expect(downloaded.filename).toBe('proxy.png');
    expect(downloaded.data.length).toBe(4);

    expect(directFetchCalls).toBe(0);
    expect(connectTargets).toEqual([
      'wecom-proxy-only.invalid:443',
      'wecom-proxy-only.invalid:443',
      'wecom-proxy-only.invalid:443',
      'wecom-proxy-only.invalid:443',
    ]);
    expect(seenRequests.map((r) => r.path)).toEqual([
      '/cgi-bin/gettoken',
      '/cgi-bin/message/send',
      '/cgi-bin/media/upload',
      '/cgi-bin/media/get',
    ]);
    for (const r of seenRequests) {
      expect(r.host).toBe('wecom-proxy-only.invalid');
      expect(r.servername).toBe('wecom-proxy-only.invalid');
    }

    // Proxy rejection must fail hard and never silently downgrade to direct connection
    rejectConnect = true;
    await expect(client.sendText('user01', 'must-not-bypass')).rejects.toThrow(/CONNECT rejected.*403/);
    expect(directFetchCalls).toBe(0);
  });
});
