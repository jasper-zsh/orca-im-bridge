import { WSClient, type WsFrame } from '@wecom/aibot-node-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppLogger } from '../src/logger.js';
import { wecomOperationError } from '../src/adapters/wecom/outbound.js';

// Exercise the installed SDK's real serialization, upload and ACK queue.
// Replace only the socket write; never connect or use real credentials.
function offlineSdk() {
  const client = new WSClient({ botId: 'offline', secret: 'offline', logger: new AppLogger({ level: 'silent' }).toWeComLogger() });
  const manager = (client as unknown as { wsManager: {
    send: (frame: WsFrame) => void;
    handleReplyAck: (reqId: string, frame: WsFrame) => void;
    replyAckTimeout: number;
  } }).wsManager;
  const frames: WsFrame[] = [];
  let errcode = 0;
  let respond = true;
  manager.send = (frame) => {
    frames.push(frame);
    if (!respond) return;
    const body = frame.cmd === 'aibot_upload_media_init' ? { upload_id: 'offline-upload' }
      : frame.cmd === 'aibot_upload_media_finish' ? { media_id: 'offline-media', type: 'file' } : undefined;
    queueMicrotask(() => manager.handleReplyAck(frame.headers.req_id, {
      headers: { req_id: frame.headers.req_id }, errcode, body,
    }));
  };
  return { client, frames, manager, reject: () => { errcode = 50001; }, loseAck: () => { respond = false; } };
}

afterEach(() => vi.useRealTimers());

describe('installed @wecom/aibot-node-sdk ACK contract (offline)', () => {
  it('uploads init/chunk/finish then serializes native reply and proactive media', async () => {
    const f = offlineSdk();
    const bytes = Buffer.from('offline file');
    const uploaded = await f.client.uploadMedia(bytes, { type: 'file', filename: 'offline.txt' });
    expect(uploaded.media_id).toBe('offline-media');
    expect(f.frames.map((frame) => frame.cmd)).toEqual([
      'aibot_upload_media_init', 'aibot_upload_media_chunk', 'aibot_upload_media_finish',
    ]);
    expect(f.frames[1]!.body.base64_data).toBe(bytes.toString('base64'));
    const replyAck = await f.client.replyMedia({ headers: { req_id: 'original-req' } }, 'file', uploaded.media_id);
    expect(replyAck).toMatchObject({ headers: { req_id: 'original-req' }, errcode: 0 });
    expect(f.frames.at(-1)).toEqual({
      cmd: 'aibot_respond_msg', headers: { req_id: 'original-req' },
      body: { msgtype: 'file', file: { media_id: 'offline-media' } },
    });
    await f.client.replyStream({ headers: { req_id: 'original-req' } }, 'caption-stream', 'caption', true);
    expect(f.frames.at(-1)).toMatchObject({ cmd: 'aibot_respond_msg', headers: { req_id: 'original-req' } });
    const sendAck = await f.client.sendMediaMessage('explicit-chat', 'image', uploaded.media_id);
    expect(sendAck.errcode).toBe(0);
    expect(f.frames.at(-1)).toEqual({
      cmd: 'aibot_send_msg', headers: { req_id: sendAck.headers.req_id },
      body: { chatid: 'explicit-chat', msgtype: 'image', image: { media_id: 'offline-media' } },
    });
  });

  it('rejects with the raw negative ACK frame rather than an Error', async () => {
    const f = offlineSdk();
    f.reject();
    const failure = await f.client.replyMedia({ headers: { req_id: 'original-req' } }, 'file', 'media').catch((error: unknown) => error);
    expect(failure).not.toBeInstanceOf(Error);
    expect(failure).toEqual({ headers: { req_id: 'original-req' }, errcode: 50001, body: undefined });
    expect(wecomOperationError(failure, 'reply', 'original-req')).toMatchObject({ code: 'UPSTREAM_ERROR', outcome: 'rejected' });
  });

  it('rejects an ACK timeout with Error and leaves the delivery outcome unknown', async () => {
    vi.useFakeTimers();
    const f = offlineSdk();
    f.loseAck();
    const failure = f.client.sendMediaMessage('explicit-chat', 'file', 'media').catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(f.manager.replyAckTimeout);
    const error = await failure;
    expect(error).toBeInstanceOf(Error);
    expect(wecomOperationError(error, 'send')).toMatchObject({ outcome: 'unknown' });
  });
});
