import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AppLogger } from '../../logger.js';
import { decryptWeComMessage, verifyWeComSignature, WeComCryptoError } from './crypto.js';
import {
  parseWeComEncryptedEnvelope,
  parseWeComPlainMessage,
  type WeComAppPlainMessage,
} from './xml.js';

export interface WeComAppCallbackServerOptions {
  listenHost: string;
  listenPort: number;
  path: string;
  maxBodyBytes?: number;
  corpId: string;
  agentId: number;
  token: string;
  encodingAesKey: string;
  onMessage: (message: WeComAppPlainMessage) => void;
  logger?: AppLogger;
}

export interface CallbackServerAddress {
  host: string;
  port: number;
  path: string;
}

/**
 * Lightweight HTTP callback server for WeCom self-built applications.
 * Handles GET `echostr` verification and POST encrypted XML ingestion while
 * returning an immediate 200 OK empty body to stay well inside WeCom's 5s timeout.
 */
export class WeComAppCallbackServer {
  private readonly listenHost: string;
  private readonly listenPort: number;
  private readonly callbackPath: string;
  private readonly maxBodyBytes: number;
  private readonly corpId: string;
  private readonly agentId: number;
  private readonly token: string;
  private readonly encodingAesKey: string;
  private readonly onMessage: (message: WeComAppPlainMessage) => void;
  private readonly logger: AppLogger;
  private server?: Server;
  private boundPort?: number;

  constructor(options: WeComAppCallbackServerOptions) {
    this.listenHost = options.listenHost;
    this.listenPort = options.listenPort;
    this.callbackPath = options.path;
    this.maxBodyBytes = options.maxBodyBytes ?? 512 * 1024;
    this.corpId = options.corpId;
    this.agentId = options.agentId;
    this.token = options.token;
    this.encodingAesKey = options.encodingAesKey;
    this.onMessage = options.onMessage;
    this.logger = (options.logger ?? new AppLogger()).child('wecom-app-callback');
  }

  getAddress(): CallbackServerAddress | undefined {
    if (!this.server || this.boundPort === undefined) {
      return undefined;
    }
    return {
      host: this.listenHost,
      port: this.boundPort,
      path: this.callbackPath,
    };
  }

  async start(): Promise<CallbackServerAddress> {
    if (this.server && this.boundPort !== undefined) {
      return { host: this.listenHost, port: this.boundPort, path: this.callbackPath };
    }

    const server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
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
      server.listen(this.listenPort, this.listenHost);
    });

    const address = server.address() as AddressInfo | null;
    this.boundPort = address?.port ?? this.listenPort;
    this.logger.info('WeCom self-built app callback server listening', {
      host: this.listenHost,
      port: this.boundPort,
    });
    return { host: this.listenHost, port: this.boundPort, path: this.callbackPath };
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) {
      return;
    }
    this.server = undefined;
    this.boundPort = undefined;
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

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const parsedUrl = new URL(req.url ?? '/', `http://${this.listenHost}`);

    if (parsedUrl.pathname !== this.callbackPath) {
      this.sendPlain(res, 404, 'Not Found');
      return;
    }

    const msgSignature = (parsedUrl.searchParams.get('msg_signature') ?? '').trim();
    const timestamp = (parsedUrl.searchParams.get('timestamp') ?? '').trim();
    const nonce = (parsedUrl.searchParams.get('nonce') ?? '').trim();

    if (!msgSignature || !timestamp || !nonce) {
      this.sendPlain(res, 400, 'Missing signature query parameters');
      return;
    }

    if (method === 'GET') {
      // Base64 echostr never contains spaces; restore '+' before trimming in case
      // an upstream client/proxy sent unencoded leading/trailing '+' (decoded as space by URLSearchParams).
      const echostr = (parsedUrl.searchParams.get('echostr') ?? '').replace(/ /g, '+').trim();
      this.handleVerify(res, msgSignature, timestamp, nonce, echostr);
      return;
    }

    if (method === 'POST') {
      await this.handlePost(req, res, msgSignature, timestamp, nonce);
      return;
    }

    this.sendPlain(res, 405, 'Method Not Allowed');
  }

  private handleVerify(
    res: ServerResponse,
    msgSignature: string,
    timestamp: string,
    nonce: string,
    echostr: string,
  ): void {
    if (!echostr) {
      this.sendPlain(res, 400, 'Missing echostr parameter');
      return;
    }
    if (!verifyWeComSignature(this.token, timestamp, nonce, echostr, msgSignature)) {
      this.logger.warn('Rejected WeCom GET callback with invalid signature');
      this.sendPlain(res, 403, 'Invalid signature');
      return;
    }

    try {
      const plaintext = decryptWeComMessage({
        encodingAesKey: this.encodingAesKey,
        corpId: this.corpId,
        encrypted: echostr,
      });
      this.logger.info('Verified WeCom callback URL successfully');
      this.sendPlain(res, 200, plaintext);
    } catch (error) {
      this.logger.warn('Failed to decrypt WeCom GET echostr', {
        error: error instanceof Error ? error.message : String(error),
      });
      this.sendPlain(res, 403, 'Decryption failed');
    }
  }

  private async handlePost(
    req: IncomingMessage,
    res: ServerResponse,
    msgSignature: string,
    timestamp: string,
    nonce: string,
  ): Promise<void> {
    let rawXml: string;
    try {
      rawXml = await this.readTextBody(req);
    } catch (error) {
      const isTooLarge = error instanceof BodyTooLargeError;
      this.sendPlain(res, isTooLarge ? 413 : 400, isTooLarge ? 'Payload Too Large' : 'Invalid body');
      return;
    }

    let envelope;
    try {
      envelope = parseWeComEncryptedEnvelope(rawXml);
    } catch (error) {
      this.logger.warn('Failed to parse WeCom POST XML envelope', {
        error: error instanceof Error ? error.message : String(error),
      });
      this.sendPlain(res, 400, 'Invalid XML payload');
      return;
    }

    if (!verifyWeComSignature(this.token, timestamp, nonce, envelope.encrypt, msgSignature)) {
      this.logger.warn('Rejected WeCom POST callback with invalid signature');
      this.sendPlain(res, 403, 'Invalid signature');
      return;
    }

    let decryptedXml: string;
    try {
      decryptedXml = decryptWeComMessage({
        encodingAesKey: this.encodingAesKey,
        corpId: this.corpId,
        encrypted: envelope.encrypt,
      });
    } catch (error) {
      this.logger.warn('Failed to decrypt WeCom POST callback payload', {
        error: error instanceof WeComCryptoError ? error.message : String(error),
      });
      this.sendPlain(res, 403, 'Decryption failed');
      return;
    }

    let plainMessage: WeComAppPlainMessage;
    try {
      plainMessage = parseWeComPlainMessage(decryptedXml);
    } catch (error) {
      this.logger.warn('Failed to parse decrypted WeCom XML message', {
        error: error instanceof Error ? error.message : String(error),
      });
      this.sendPlain(res, 400, 'Invalid decrypted XML');
      return;
    }

    const msgAgentId = plainMessage.agentId ?? envelope.agentId;
    if (msgAgentId !== undefined && msgAgentId !== this.agentId) {
      this.logger.warn('Rejected WeCom callback for mismatched AgentID', {
        expectedAgentId: this.agentId,
        receivedAgentId: msgAgentId,
      });
      this.sendPlain(res, 403, 'AgentID mismatch');
      return;
    }

    // Acknowledge immediately with empty 200 OK to stay well inside WeCom's 5s timeout.
    this.sendPlain(res, 200, '');

    try {
      this.onMessage(plainMessage);
    } catch (error) {
      this.logger.error('WeCom callback dispatch hook threw synchronously', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async readTextBody(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > this.maxBodyBytes) {
        throw new BodyTooLargeError(`Body exceeds ${this.maxBodyBytes} bytes`);
      }
      chunks.push(buf);
    }

    return Buffer.concat(chunks).toString('utf8');
  }

  private sendPlain(res: ServerResponse, statusCode: number, body: string): void {
    const buf = Buffer.from(body, 'utf8');
    res.writeHead(statusCode, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': buf.length,
    });
    res.end(buf);
  }
}

class BodyTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BodyTooLargeError';
  }
}
