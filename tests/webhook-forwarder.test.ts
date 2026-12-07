import { createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { InboundMessage } from '../src/adapters/types.js';
import { AppLogger } from '../src/logger.js';
import {
  WebhookForwarder,
  buildOrcaWebhookPayload,
  signWebhookPayload,
} from '../src/webhook/index.js';

interface RecordedRequest {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}

const silentLogger = new AppLogger({ level: 'silent' });
const serversToClose: Server[] = [];

async function startMockWebhookServer(
  handler: (req: RecordedRequest) => { status: number; headers?: Record<string, string>; body?: string },
): Promise<{ url: string; requests: RecordedRequest[] }> {
  const requests: RecordedRequest[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const recorded: RecordedRequest = {
      method: req.method ?? 'GET',
      url: req.url ?? '/',
      headers: req.headers,
      body: Buffer.concat(chunks).toString('utf8'),
    };
    requests.push(recorded);
    const outcome = handler(recorded);
    res.writeHead(outcome.status, outcome.headers);
    res.end(outcome.body ?? '');
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  serversToClose.push(server);
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/hook`, requests };
}

afterEach(async () => {
  await Promise.all(
    serversToClose.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeIdleConnections?.();
        }),
    ),
  );
});

const sampleInbound: InboundMessage = {
  adapter: 'wecom',
  accountId: 'bot-1',
  chatId: 'wrGroupOps',
  chatType: 'group',
  senderId: 'alice',
  senderName: 'Alice',
  messageId: 'msg-123',
  text: 'Deploy status?',
  replyToken: 'wecom:tok-123',
  timestamp: 1_700_000_000_000,
};

describe('WebhookForwarder', () => {
  it('delivers flat Orca payload with custom headers and valid HMAC-SHA256 signature', async () => {
    const { url, requests } = await startMockWebhookServer(() => ({
      status: 202,
      body: 'accepted',
    }));

    const secret = 'super-signing-secret';
    const forwarder = new WebhookForwarder({
      targets: [
        {
          name: 'orca-prod',
          url,
          headers: { 'X-Orca-Custom': 'yes' },
          signingSecret: secret,
          signatureHeader: 'X-Orca-IM-Signature',
          timeoutMs: 5000,
          maxRetries: 2,
          retryBaseDelayMs: 10,
        },
      ],
      logger: silentLogger,
    });

    const payload = buildOrcaWebhookPayload(sampleInbound, { chatLabel: 'Ops Alerts' });
    const results = await forwarder.forward(payload);

    expect(results).toEqual([
      {
        targetName: 'orca-prod',
        url,
        ok: true,
        statusCode: 202,
        attempts: 1,
      },
    ]);
    expect(requests).toHaveLength(1);

    const req = requests[0]!;
    expect(req.method).toBe('POST');
    expect(req.headers['x-orca-custom']).toBe('yes');
    expect(req.headers['x-orca-im-event']).toBe('im.message');
    expect(req.headers['x-orca-im-adapter']).toBe('wecom');
    expect(req.headers['x-orca-im-delivery']).toBe('msg-123');

    const expectedSig =
      'sha256=' + createHmac('sha256', secret).update(req.body, 'utf8').digest('hex');
    expect(req.headers['x-orca-im-signature']).toBe(expectedSig);
    expect(signWebhookPayload(req.body, secret)).toBe(expectedSig);

    expect(JSON.parse(req.body)).toEqual({
      event: 'im.message',
      adapter: 'wecom',
      account_id: 'bot-1',
      chat_id: 'wrGroupOps',
      chat_type: 'group',
      chat_label: 'Ops Alerts',
      sender_id: 'alice',
      sender_name: 'Alice',
      message_id: 'msg-123',
      reply_token: 'wecom:tok-123',
      text: 'Deploy status?',
      timestamp: '2023-11-14T22:13:20.000Z',
      timestamp_ms: 1_700_000_000_000,
      subject: 'wecom:wrGroupOps',
    });
  });

  it('retries 503 and 429 (honoring Retry-After) with backoff and does not retry 401', async () => {
    let callCount = 0;
    const retryServer = await startMockWebhookServer(() => {
      callCount += 1;
      if (callCount === 1) {
        return { status: 503, body: 'unavailable' };
      }
      if (callCount === 2) {
        return { status: 429, headers: { 'Retry-After': '2' }, body: 'rate limit' };
      }
      return { status: 200, body: 'ok' };
    });

    const unauthorizedServer = await startMockWebhookServer(() => ({
      status: 401,
      body: 'bad signature',
    }));

    const sleepDelays: number[] = [];
    const forwarder = new WebhookForwarder({
      targets: [
        {
          name: 'flaky-hook',
          url: retryServer.url,
          timeoutMs: 5000,
          maxRetries: 3,
          retryBaseDelayMs: 100,
        },
        {
          name: 'auth-fail-hook',
          url: unauthorizedServer.url,
          timeoutMs: 5000,
          maxRetries: 3,
          retryBaseDelayMs: 100,
        },
        {
          name: 'filtered-out-hook',
          url: unauthorizedServer.url,
          timeoutMs: 5000,
          maxRetries: 0,
          retryBaseDelayMs: 100,
          filters: { chatTypes: ['direct'] },
        },
      ],
      logger: silentLogger,
      sleepFn: async (ms) => {
        sleepDelays.push(ms);
      },
    });

    const results = await forwarder.forward(buildOrcaWebhookPayload(sampleInbound));
    expect(results).toEqual([
      {
        targetName: 'flaky-hook',
        url: retryServer.url,
        ok: true,
        statusCode: 200,
        attempts: 3,
      },
      {
        targetName: 'auth-fail-hook',
        url: unauthorizedServer.url,
        ok: false,
        statusCode: 401,
        attempts: 1,
        error: 'HTTP 401: bad signature',
      },
      {
        targetName: 'filtered-out-hook',
        url: unauthorizedServer.url,
        ok: true,
        skipped: true,
        attempts: 0,
      },
    ]);

    expect(retryServer.requests).toHaveLength(3);
    expect(unauthorizedServer.requests).toHaveLength(1);
    expect(sleepDelays).toEqual([100, 2000]);
  });
});
