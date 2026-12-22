import type { BaseMessage, UploadMediaFinishResult, WsFrame, WSClientOptions } from '@wecom/aibot-node-sdk';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WeComAdapter } from '../src/adapters/wecom/index.js';
import type { InboundMessage, OutboundMedia } from '../src/adapters/types.js';
import { AppLogger } from '../src/logger.js';
import { ack, MockWeComWs } from './helpers/wecom-ws.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'wecom-offline-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, '报告.txt');
  const bytes = Buffer.from('离线附件\n');
  await writeFile(path, bytes);
  const ws = new MockWeComWs();
  const http = vi.fn<typeof fetch>(async () => new Response('{"errcode":0}'));
  const clock = { now: 1_000_000 };
  const logs: string[] = [];
  let sdkOptions: WSClientOptions | undefined;
  const adapter = new WeComAdapter({
    botId: 'offline-bot', secret: 'synthetic-secret-never-log',
    wsClientFactory: (options) => { sdkOptions = options; return ws; },
    fetchFn: http, nowFn: () => clock.now,
    respondMsgTtlMs: 10_000, responseUrlTtlMs: 30_000,
    logger: new AppLogger({ level: 'debug', sink: { write: (line) => logs.push(line) } }),
    maxMarkdownBytes: 100, chunkDelayMs: 0,
  });
  const received: InboundMessage[] = [];
  adapter.onMessage((message) => { received.push(message); });
  await adapter.start();
  cleanups.push(() => adapter.stop());
  ws.emit('message', {
    cmd: 'aibot_msg_callback', headers: { req_id: 'inbound-req' },
    body: {
      msgid: 'inbound-msg', aibotid: 'offline-bot', chattype: 'single',
      from: { userid: 'original-user' }, msgtype: 'text', text: { content: 'test' },
      response_url: 'https://example.invalid/response?code=synthetic-capability',
    } as BaseMessage,
  });
  await vi.waitFor(() => expect(received).toHaveLength(1));
  return { adapter, ws, http, clock, logs, sdkOptions: sdkOptions!, token: received[0]!.replyToken, path, dir, bytes };
}

describe('WeCom native media delivery (offline)', () => {
  for (const type of ['file', 'image'] as const) {
    for (const mode of ['reply', 'send'] as const) {
      it.each(['', '请查收附件：中文说明'])(`${mode} uploads and ACKs ${type} before caption %j`, async (text) => {
        const f = await fixture();
        const media: OutboundMedia = { type, filePath: f.path, filename: '下载名.txt' };
        const result = mode === 'reply'
          ? await f.adapter.reply(f.token, { text, media }, { fallbackTarget: { chatId: 'wrong-user' } })
          : await f.adapter.send({ chatId: 'explicit-user' }, { text, media });
        expect(result.ok).toBe(true);
        expect(result.chatId).toBe(mode === 'reply' ? 'original-user' : 'explicit-user');
        expect(f.ws.uploadMedia).toHaveBeenCalledExactlyOnceWith(f.bytes, { type, filename: '下载名.txt' });
        expect(f.http).not.toHaveBeenCalled();
        if (mode === 'reply') {
          expect(f.ws.replyMedia).toHaveBeenCalledExactlyOnceWith({ headers: { req_id: 'inbound-req' } }, type, 'uploaded-media');
          expect(f.ws.sendMediaMessage).not.toHaveBeenCalled();
          expect(f.ws.replyStream).toHaveBeenCalledTimes(text ? 1 : 0);
          if (text) {
            expect(f.ws.replyStream.mock.calls[0]).toEqual([
              { headers: { req_id: 'inbound-req' } }, expect.any(String), text, true,
            ]);
            expect(f.ws.replyMedia.mock.invocationCallOrder[0]).toBeLessThan(f.ws.replyStream.mock.invocationCallOrder[0]!);
          }
        } else {
          expect(f.ws.sendMediaMessage).toHaveBeenCalledExactlyOnceWith('explicit-user', type, 'uploaded-media');
          expect(f.ws.replyMedia).not.toHaveBeenCalled();
          expect(f.ws.sendMessage).toHaveBeenCalledTimes(text ? 1 : 0);
          if (text) expect(f.ws.sendMessage).toHaveBeenCalledWith('explicit-user', { msgtype: 'markdown', markdown: { content: text } });
        }
        expect(f.ws.uploadMedia.mock.invocationCallOrder[0]).toBeLessThan(
          (mode === 'reply' ? f.ws.replyMedia : f.ws.sendMediaMessage).mock.invocationCallOrder[0]!,
        );
      });
    }
  }

  it.each(['missing', 'directory', 'empty'] as const)('rejects %s media before any upload or caption', async (kind) => {
    const f = await fixture();
    if (kind === 'empty') await writeFile(f.path, '');
    const filePath = kind === 'missing' ? join(f.dir, 'absent') : kind === 'directory' ? f.dir : f.path;
    await expect(f.adapter.reply(f.token, { text: 'must not send', media: { type: 'file', filePath } })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(f.ws.uploadMedia).not.toHaveBeenCalled();
    expect(f.ws.replyStream).not.toHaveBeenCalled();
    expect(f.http).not.toHaveBeenCalled();
  });

  it('requires WS even with a valid HTTP response URL', async () => {
    const f = await fixture();
    f.ws.disconnect();
    await expect(f.adapter.reply(f.token, { text: 'caption', media: { type: 'file', filePath: f.path } })).rejects.toMatchObject({ code: 'ADAPTER_DISCONNECTED' });
    expect(f.ws.uploadMedia).not.toHaveBeenCalled();
    expect(f.http).not.toHaveBeenCalled();
  });

  it.each(['upload-error', 'missing-media-id'] as const)('reports %s and sends neither media nor text', async (failure) => {
    const f = await fixture();
    if (failure === 'upload-error') f.ws.uploadMedia.mockRejectedValueOnce({ ...ack('upload', 50001), errmsg: 'synthetic-secret-never-log' });
    else f.ws.uploadMedia.mockResolvedValueOnce({ media_id: ' ' } as UploadMediaFinishResult);
    await expect(f.adapter.send({ chatId: 'explicit' }, { text: 'caption', media: { type: 'file', filePath: f.path } })).rejects.toMatchObject({ code: 'UPSTREAM_ERROR', message: expect.stringMatching(/attachment and caption were not sent/) });
    expect(f.ws.sendMediaMessage).not.toHaveBeenCalled();
    expect(f.ws.sendMessage).not.toHaveBeenCalled();
    expect(f.http).not.toHaveBeenCalled();
    expect(f.logs.join('')).not.toContain('synthetic-secret-never-log');
  });

  for (const mode of ['reply', 'send'] as const) {
    it.each(['negative', 'sdk-rejection', 'timeout', 'no-ack', 'no-errcode', 'no-req-id', 'wrong-req-id'] as const)(`${mode} rejects %s ACK without retry or caption`, async (failure) => {
      const f = await fixture();
      const method = mode === 'reply' ? f.ws.replyMedia : f.ws.sendMediaMessage;
      const reqId = mode === 'reply' ? 'inbound-req' : 'send-req';
      if (failure === 'sdk-rejection') method.mockRejectedValueOnce({ ...ack(reqId, 60001), errmsg: 'synthetic-secret-never-log' });
      else if (failure === 'timeout') method.mockRejectedValueOnce(new Error('ACK timeout with synthetic-secret-never-log'));
      else {
        const badAck = failure === 'negative' ? ack(reqId, 60001)
          : failure === 'no-ack' ? undefined
            : failure === 'no-errcode' ? { headers: { req_id: reqId } }
              : failure === 'no-req-id' ? { errcode: 0 }
                : ack(mode === 'reply' ? 'unrelated-req' : '');
        method.mockResolvedValueOnce(badAck as WsFrame);
      }
      const content = { text: 'caption', media: { type: 'file' as const, filePath: f.path } };
      const promise = mode === 'reply' ? f.adapter.reply(f.token, content) : f.adapter.send({ chatId: 'explicit' }, content);
      await expect(promise).rejects.toMatchObject({ code: 'UPSTREAM_ERROR', message: expect.stringContaining('attachment not confirmed') });
      expect(method).toHaveBeenCalledTimes(1);
      expect(f.ws.replyStream).not.toHaveBeenCalled();
      expect(f.ws.sendMessage).not.toHaveBeenCalled();
      expect(f.http).not.toHaveBeenCalled();
      expect(mode === 'reply' ? f.ws.sendMediaMessage : f.ws.replyMedia).not.toHaveBeenCalled();
    });

    it(`${mode} reports caption partial success without repeating confirmed media or text`, async () => {
      const f = await fixture();
      const caption = '说明文字与分片。'.repeat(30);
      const textMethod = mode === 'reply' ? f.ws.replyStream : f.ws.sendMessage;
      const reqId = mode === 'reply' ? 'inbound-req' : 'caption';
      textMethod.mockResolvedValueOnce(ack(reqId));
      textMethod.mockRejectedValueOnce({ ...ack(reqId, 50001), errmsg: 'synthetic-secret-never-log' });
      const content = { text: caption, media: { type: 'image' as const, filePath: f.path } };
      const promise = mode === 'reply' ? f.adapter.reply(f.token, content) : f.adapter.send({ chatId: 'explicit' }, content);
      await expect(promise).rejects.toMatchObject({
        code: 'UPSTREAM_ERROR', message: expect.stringMatching(/attachment ACK confirmed, 1\/\d+ caption chunk\(s\) ACK confirmed.*do not resend/),
      });
      expect(textMethod).toHaveBeenCalledTimes(2);
      expect(f.ws.uploadMedia).toHaveBeenCalledTimes(1);
      expect(mode === 'reply' ? f.ws.replyMedia : f.ws.sendMediaMessage).toHaveBeenCalledTimes(1);
      expect(f.http).not.toHaveBeenCalled();
    });
  }

  it.each([false, true])('rechecks reply expiry after upload (expiry during upload: %s) and uses original chat', async (duringUpload) => {
    const f = await fixture();
    if (duringUpload) {
      f.ws.uploadMedia.mockImplementationOnce(async (_buffer, options) => {
        f.clock.now += 11_000;
        return { type: options.type, media_id: 'late-media', created_at: '' };
      });
    } else f.clock.now += 11_000;
    const result = await f.adapter.reply(f.token, { text: 'caption', media: { type: 'file', filePath: f.path } }, { fallbackTarget: { chatId: 'wrong-user' } });
    expect(result.chatId).toBe('original-user');
    expect(f.ws.sendMediaMessage).toHaveBeenCalledWith('original-user', 'file', duringUpload ? 'late-media' : 'uploaded-media');
    expect(f.ws.sendMessage).toHaveBeenCalledWith('original-user', { msgtype: 'markdown', markdown: { content: 'caption' } });
    expect(f.ws.replyMedia).not.toHaveBeenCalled();
    expect(f.http).not.toHaveBeenCalled();
  });

  it('keeps media replies associated even after a previous contextual text ACK', async () => {
    const f = await fixture();
    await f.adapter.reply(f.token, { text: 'previous text' });
    await f.adapter.reply(f.token, { text: '', media: { type: 'file', filePath: f.path } });
    expect(f.ws.replyMedia).toHaveBeenCalledWith({ headers: { req_id: 'inbound-req' } }, 'file', 'uploaded-media');
    expect(f.ws.sendMediaMessage).not.toHaveBeenCalled();
  });

  it('reports an ACKed attachment when WS disconnects before its caption', async () => {
    const f = await fixture();
    f.ws.replyMedia.mockImplementationOnce(async (frame) => { f.ws.disconnect(); return ack(frame.headers.req_id); });
    await expect(f.adapter.reply(f.token, { text: 'caption', media: { type: 'file', filePath: f.path } })).rejects.toMatchObject({
      code: 'ADAPTER_DISCONNECTED', message: expect.stringContaining('attachment ACK confirmed, 0/1 caption chunk(s) ACK confirmed'),
    });
    expect(f.ws.replyMedia).toHaveBeenCalledTimes(1);
    expect(f.ws.replyStream).not.toHaveBeenCalled();
    expect(f.http).not.toHaveBeenCalled();
  });
});

describe('WeCom ACK and HTTP compatibility (offline)', () => {
  it.each(['', '<html>ok</html>', '{broken', '{}', 'null', '[]', '{"errcode":"0"}', '{"errcode":40008}', '{"errmsg":"ok"}'])(
    'does not accept unconfirmed HTTP body %j as success', async (body) => {
      const f = await fixture();
      f.ws.replyStream.mockRejectedValueOnce(ack('inbound-req', 40008));
      f.http.mockResolvedValueOnce(new Response(body, { status: 200 }));
      const result = await f.adapter.reply(f.token, { text: 'answer' });
      expect(result.deliveryMethod).toBe('aibot_send_msg');
      expect(f.http).toHaveBeenCalledTimes(1);
      expect(f.ws.sendMessage).toHaveBeenCalledExactlyOnceWith('original-user', { msgtype: 'markdown', markdown: { content: 'answer' } });
    },
  );

  it('accepts HTTP only after explicit errcode=0 and never duplicates confirmed text', async () => {
    const f = await fixture();
    f.ws.replyStream.mockRejectedValueOnce(ack('inbound-req', 40008));
    const result = await f.adapter.reply(f.token, { text: 'HTTP fallback' });
    expect(result.deliveryMethod).toBe('response_url');
    expect(f.ws.sendMessage).not.toHaveBeenCalled();
    expect(f.ws.replyStream.mock.invocationCallOrder[0]).toBeLessThan(f.http.mock.invocationCallOrder[0]!);
  });

  it.each(['http-error', 'no-content', 'network-error'] as const)('falls back from %s', async (failure) => {
    const f = await fixture();
    f.ws.replyStream.mockRejectedValueOnce(ack('inbound-req', 40008));
    if (failure === 'network-error') f.http.mockRejectedValueOnce(new Error('synthetic-secret-never-log'));
    else f.http.mockResolvedValueOnce(new Response(failure === 'no-content' ? null : 'sensitive body', { status: failure === 'no-content' ? 204 : 503 }));
    expect((await f.adapter.reply(f.token, { text: 'answer' })).deliveryMethod).toBe('aibot_send_msg');
    expect(f.logs.join('')).not.toContain('synthetic-secret-never-log');
    expect(f.logs.join('')).not.toContain('sensitive body');
  });

  it('supports HTTP-only text fallback while WS is disconnected', async () => {
    const f = await fixture();
    f.ws.disconnect();
    expect((await f.adapter.reply(f.token, { text: 'offline WS' })).deliveryMethod).toBe('response_url');
    expect(f.ws.replyStream).not.toHaveBeenCalled();
  });

  it.each(['reply', 'send'] as const)('does not accept missing %s ACK or resend uncertain text', async (mode) => {
    const f = await fixture();
    (mode === 'reply' ? f.ws.replyStream : f.ws.sendMessage).mockResolvedValueOnce(undefined as unknown as WsFrame);
    const promise = mode === 'reply' ? f.adapter.reply(f.token, { text: 'answer' }) : f.adapter.send({ chatId: 'explicit' }, { text: 'answer' });
    await expect(promise).rejects.toThrow(/delivery unknown, do not automatically resend/);
    expect(f.http).not.toHaveBeenCalled();
    expect(f.ws.sendMessage).toHaveBeenCalledTimes(mode === 'reply' ? 0 : 1);
  });

  it('does not leak raw SDK diagnostics, callback capability URLs or rejected-frame secrets', async () => {
    const f = await fixture();
    const unsafe = 'synthetic-secret-never-log https://example.invalid/response?code=synthetic-capability aeskey=private-key';
    for (const level of ['debug', 'info', 'warn', 'error'] as const) f.sdkOptions.logger?.[level](unsafe, { response_url: unsafe });
    f.ws.emit('error', new Error(unsafe));
    f.ws.emit('disconnected', unsafe);
    f.ws.sendMessage.mockRejectedValueOnce({ ...ack('send', 50001), errmsg: unsafe });
    const error = await f.adapter.send({ chatId: 'explicit' }, { text: 'answer' }).catch((e: unknown) => e);
    const output = JSON.stringify({ logs: f.logs, status: f.adapter.status(), error: String(error) });
    expect(output).not.toContain('synthetic-secret-never-log');
    expect(output).not.toContain('synthetic-capability');
    expect(output).not.toContain('private-key');
    expect(output).toContain('errcode=50001');
  });
});
