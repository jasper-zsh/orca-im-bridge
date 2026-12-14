import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { BridgeError } from '../adapters/types.js';
import type { BridgeService } from '../bridge/service.js';
import { DEFAULT_CONTROL_PORT } from '../config/index.js';
import { AppLogger } from '../logger.js';

const MAX_BODY_BYTES = 256 * 1024;

const SendBodySchema = z
  .object({
    adapter: z.string().min(1).optional(),
    chat_id: z.string().min(1).optional(),
    chat_type: z.enum(['group', 'direct']).optional(),
    text: z.string().min(1).optional(),
    format: z.enum(['text', 'markdown']).optional(),
    media_path: z.string().min(1).optional(),
    media_type: z.enum(['image', 'file']).optional(),
  })
  .refine((val) => Boolean(val.text || val.media_path), {
    message: 'Either text or media_path is required',
  });

const ReplyBodySchema = z
  .object({
    adapter: z.string().min(1).optional(),
    reply_token: z.string().min(1).optional(),
    chat_id: z.string().min(1).optional(),
    chat_type: z.enum(['group', 'direct']).optional(),
    text: z.string().min(1).optional(),
    format: z.enum(['text', 'markdown']).optional(),
    media_path: z.string().min(1).optional(),
    media_type: z.enum(['image', 'file']).optional(),
  })
  .refine((val) => Boolean(val.reply_token || val.chat_id), {
    message: 'Either reply_token or chat_id is required',
  })
  .refine((val) => Boolean(val.text || val.media_path), {
    message: 'Either text or media_path is required',
  });

export interface ControlHttpServerOptions {
  service: BridgeService;
  host?: string;
  port?: number;
  token?: string;
  requestTimeoutMs?: number;
  logger?: AppLogger;
}

export interface ControlServerAddress {
  host: string;
  port: number;
  url: string;
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/**
 * Localhost HTTP control API used by the MCP stdio process to talk to the
 * long-running bridge daemon.
 */
export class ControlHttpServer {
  private readonly service: BridgeService;
  private readonly host: string;
  private readonly port: number;
  private readonly tokenDigest?: Buffer;
  private readonly requestTimeoutMs?: number;
  private readonly logger: AppLogger;
  private server?: Server;

  constructor(options: ControlHttpServerOptions) {
    this.service = options.service;
    this.host = options.host ?? '127.0.0.1';
    this.port = options.port ?? DEFAULT_CONTROL_PORT;
    this.tokenDigest = options.token ? sha256(options.token) : undefined;
    this.requestTimeoutMs = options.requestTimeoutMs;
    this.logger = (options.logger ?? new AppLogger()).child('control-http');
  }

  async start(): Promise<ControlServerAddress> {
    if (this.server) {
      const address = this.server.address() as AddressInfo | null;
      const boundPort = address?.port ?? this.port;
      return {
        host: this.host,
        port: boundPort,
        url: `http://${this.host}:${boundPort}`,
      };
    }

    const server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    if (this.requestTimeoutMs !== undefined) {
      server.requestTimeout = Math.max(server.requestTimeout, this.requestTimeoutMs);
    }
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.port, this.host);
    });

    const address = server.address() as AddressInfo | null;
    const boundPort = address?.port ?? this.port;
    const url = `http://${this.host}:${boundPort}`;
    this.logger.info('Control HTTP server listening', { url, authEnabled: Boolean(this.tokenDigest) });
    return { host: this.host, port: boundPort, url };
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) {
      return;
    }
    this.server = undefined;
    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
      server.closeIdleConnections?.();
    });
  }

  private isAuthorized(req: IncomingMessage): boolean {
    if (!this.tokenDigest) {
      return true;
    }
    const header = req.headers.authorization;
    if (!header) {
      return false;
    }
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (!match || !match[1]) {
      return false;
    }
    return timingSafeEqual(sha256(match[1]), this.tokenDigest);
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', `http://${this.host}`);

    try {
      if (url.pathname === '/health') {
        if (method !== 'GET') {
          this.sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Use GET /health');
          return;
        }
        this.sendJson(res, 200, { ok: true });
        return;
      }

      if (url.pathname.startsWith('/v1/') && !this.isAuthorized(req)) {
        this.sendError(res, 401, 'UNAUTHORIZED', 'Missing or invalid Bearer token');
        return;
      }

      if (url.pathname === '/v1/status') {
        if (method !== 'GET') {
          this.sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Use GET /v1/status');
          return;
        }
        this.sendJson(res, 200, this.service.getStatus());
        return;
      }

      if (url.pathname === '/v1/chats') {
        if (method !== 'GET') {
          this.sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Use GET /v1/chats');
          return;
        }
        const adapter = url.searchParams.get('adapter')?.trim() || undefined;
        const rawChatType = url.searchParams.get('chat_type')?.trim();
        let chatType: 'group' | 'direct' | undefined;
        if (rawChatType) {
          if (rawChatType !== 'group' && rawChatType !== 'direct') {
            this.sendError(res, 400, 'INVALID_REQUEST', 'chat_type must be "group" or "direct"');
            return;
          }
          chatType = rawChatType;
        }

        const rawLimit = url.searchParams.get('limit');
        let limit: number | undefined;
        if (rawLimit !== null && rawLimit.trim() !== '') {
          const parsedLimit = Number(rawLimit);
          if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 500) {
            this.sendError(res, 400, 'INVALID_REQUEST', 'limit must be an integer between 1 and 500');
            return;
          }
          limit = parsedLimit;
        }

        const chats = this.service.listChats({ adapter, chatType, limit });
        this.sendJson(res, 200, { chats });
        return;
      }

      if (url.pathname === '/v1/messages/send') {
        if (method !== 'POST') {
          this.sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Use POST /v1/messages/send');
          return;
        }
        const body = await this.readJsonBody(req);
        const parsed = SendBodySchema.safeParse(body);
        if (!parsed.success) {
          this.sendError(res, 400, 'INVALID_REQUEST', this.formatZodError(parsed.error));
          return;
        }
        const result = await this.service.sendMessage({
          adapter: parsed.data.adapter,
          chatId: parsed.data.chat_id,
          chatType: parsed.data.chat_type,
          text: parsed.data.text,
          format: parsed.data.format,
          ...(parsed.data.media_path
            ? {
                media: {
                  type: parsed.data.media_type ?? 'file',
                  filePath: parsed.data.media_path,
                },
              }
            : {}),
        });
        this.sendJson(res, 200, result);
        return;
      }

      if (url.pathname === '/v1/messages/reply') {
        if (method !== 'POST') {
          this.sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Use POST /v1/messages/reply');
          return;
        }
        const body = await this.readJsonBody(req);
        const parsed = ReplyBodySchema.safeParse(body);
        if (!parsed.success) {
          this.sendError(res, 400, 'INVALID_REQUEST', this.formatZodError(parsed.error));
          return;
        }
        const result = await this.service.replyMessage({
          adapter: parsed.data.adapter,
          replyToken: parsed.data.reply_token,
          chatId: parsed.data.chat_id,
          chatType: parsed.data.chat_type,
          text: parsed.data.text,
          format: parsed.data.format,
          ...(parsed.data.media_path
            ? {
                media: {
                  type: parsed.data.media_type ?? 'file',
                  filePath: parsed.data.media_path,
                },
              }
            : {}),
        });
        this.sendJson(res, 200, result);
        return;
      }

      this.sendError(res, 404, 'NOT_FOUND', `Unknown route: ${method} ${url.pathname}`);
    } catch (error) {
      if (error instanceof BridgeError) {
        this.sendError(res, error.statusCode, error.code, error.message);
        return;
      }
      this.logger.error('Unhandled control HTTP error', {
        method,
        path: url.pathname,
        error: error instanceof Error ? error.message : String(error),
      });
      this.sendError(res, 500, 'INTERNAL_ERROR', 'Internal server error');
    }
  }

  private async readJsonBody(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > MAX_BODY_BYTES) {
        throw new BridgeError('INVALID_REQUEST', 413, `Request body exceeds ${MAX_BODY_BYTES} bytes`);
      }
      chunks.push(buf);
    }

    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (!raw) {
      throw new BridgeError('INVALID_REQUEST', 400, 'Request body must not be empty');
    }

    try {
      return JSON.parse(raw);
    } catch {
      throw new BridgeError('INVALID_REQUEST', 400, 'Request body must be valid JSON');
    }
  }

  private formatZodError(error: z.ZodError): string {
    return error.issues
      .map((issue) => `${issue.path.join('.') || '<body'}: ${issue.message}`)
      .join('; ');
  }

  private sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
  }

  private sendError(res: ServerResponse, statusCode: number, code: string, message: string): void {
    this.sendJson(res, statusCode, {
      error: {
        code,
        message,
      },
    });
  }
}
