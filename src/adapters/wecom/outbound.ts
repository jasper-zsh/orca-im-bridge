import type { Logger, WsFrame } from '@wecom/aibot-node-sdk';
import type { AppLogger } from '../../logger.js';
import { BridgeError } from '../types.js';

/** A negative ACK is safe to fall back from; a lost ACK may already have delivered. */
export class WeComOperationError extends BridgeError {
  constructor(message: string, readonly outcome: 'rejected' | 'unknown') {
    super('UPSTREAM_ERROR', 502, message);
  }
}

export function assertWeComAck(ack: WsFrame | undefined, operation: string, expectedReqId?: string): void {
  const reqId = ack?.headers?.req_id;
  if (!ack || typeof reqId !== 'string' || !reqId.trim() ||
      (expectedReqId !== undefined && reqId !== expectedReqId) ||
      typeof ack.errcode !== 'number' || !Number.isFinite(ack.errcode)) {
    throw new WeComOperationError(
      `WeCom ${operation}: missing or invalid ACK; delivery unknown, do not automatically resend`, 'unknown',
    );
  }
  if (ack.errcode !== 0) {
    throw new WeComOperationError(`WeCom ${operation} rejected with errcode=${ack.errcode}`, 'rejected');
  }
}

/** SDK 1.0.7 rejects with a WsFrame on a negative ACK, and Error on timeout. */
export function wecomOperationError(error: unknown, operation: string, expectedReqId?: string): WeComOperationError {
  if (error instanceof WeComOperationError) return error;
  if (error && typeof error === 'object' && 'errcode' in error) {
    try {
      assertWeComAck(error as WsFrame, operation, expectedReqId);
    } catch (ackError) {
      if (ackError instanceof WeComOperationError) return ackError;
    }
  }
  // Never interpolate SDK errors: they can contain full frames, URLs or credentials.
  return new WeComOperationError(
    `WeCom ${operation} failed without a confirmed ACK; delivery unknown, do not automatically resend`, 'unknown',
  );
}

/** SDK free-form logs can include entire inbound frames and bearer URLs. */
export function wecomSdkLogger(logger: AppLogger): Logger {
  const write = (level: 'debug' | 'info' | 'warn' | 'error', message: string): void => {
    const event = message.startsWith('Uploading media:') ? 'media upload started'
      : message.startsWith('Upload complete:') ? 'media upload completed'
        : message.startsWith('Reply ack timeout') ? 'ACK timeout'
          : message.startsWith('Reply ack error:') ? 'ACK rejected'
            : message.startsWith('Reply ack received') ? 'ACK received' : 'event';
    logger[level](`WeCom SDK ${event}`);
  };
  return {
    debug: (message) => write('debug', message),
    info: (message) => write('info', message),
    warn: (message) => write('warn', message),
    error: (message) => write('error', message),
  };
}
