import http from 'node:http';
import https from 'node:https';
import type { Socket } from 'node:net';
import tls from 'node:tls';

export interface OutboundHttpResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: Buffer;
}

export interface ConnectProxyRequestOptions {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  headers?: Record<string, string>;
  body?: Buffer;
  timeoutMs: number;
  maxResponseBytes?: number;
  tlsCa?: string | Buffer | Array<string | Buffer>;
}

function buildProxyAuthHeader(proxyUrl: URL): string | undefined {
  if (!proxyUrl.username && !proxyUrl.password) {
    return undefined;
  }
  const user = decodeURIComponent(proxyUrl.username);
  const pass = decodeURIComponent(proxyUrl.password);
  return `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
}

/**
 * Opens an HTTP CONNECT tunnel through an optional outbound HTTP/HTTPS proxy
 * using pure Node.js stdlib (`node:http` / `node:https` / `node:tls`).
 */
export async function openConnectTunnel(
  proxyUrl: URL,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
): Promise<Socket> {
  const isHttpsProxy = proxyUrl.protocol === 'https:';
  const proxyPort = proxyUrl.port ? Number(proxyUrl.port) : isHttpsProxy ? 443 : 80;
  const authority = `${targetHost}:${targetPort}`;
  const headers: Record<string, string> = {
    Host: authority,
  };
  const auth = buildProxyAuthHeader(proxyUrl);
  if (auth) {
    headers['Proxy-Authorization'] = auth;
  }

  return new Promise<Socket>((resolve, reject) => {
    const requester = isHttpsProxy ? https.request : http.request;
    const req = requester({
      hostname: proxyUrl.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: authority,
      headers,
      timeout: timeoutMs,
    });

    const onError = (error: Error) => {
      reject(new Error(`Outbound proxy CONNECT failed (${proxyUrl.host}): ${error.message}`));
    };

    req.once('error', onError);
    req.once('timeout', () => {
      req.destroy(new Error(`Outbound proxy CONNECT timed out after ${timeoutMs}ms`));
    });
    req.once('connect', (res, socket, head) => {
      req.off('error', onError);
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(
          new Error(
            `Outbound proxy CONNECT rejected target ${authority} with HTTP ${res.statusCode ?? 0}`,
          ),
        );
        return;
      }
      if (head.length > 0) {
        socket.unshift(head);
      }
      resolve(socket);
    });
    req.end();
  });
}

class SingleTunnelHttpsAgent extends https.Agent {
  private used = false;
  private tlsSocket?: tls.TLSSocket;

  constructor(
    private readonly tunnelSocket: Socket,
    private readonly servername: string,
    private readonly ca?: string | Buffer | Array<string | Buffer>,
  ) {
    super({ keepAlive: false, maxSockets: 1 });
  }

  override createConnection(): tls.TLSSocket {
    if (this.used) {
      throw new Error('Outbound HTTPS proxy tunnel agent cannot be reused');
    }
    this.used = true;
    this.tlsSocket = tls.connect({
      socket: this.tunnelSocket,
      servername: this.servername,
      ...(this.ca ? { ca: this.ca } : {}),
    });
    return this.tlsSocket;
  }

  cleanup(): void {
    if (this.tlsSocket && !this.tlsSocket.destroyed) {
      this.tlsSocket.destroy();
    }
    if (!this.tunnelSocket.destroyed) {
      this.tunnelSocket.destroy();
    }
    this.destroy();
  }
}

class SingleTunnelHttpAgent extends http.Agent {
  private used = false;

  constructor(private readonly tunnelSocket: Socket) {
    super({ keepAlive: false, maxSockets: 1 });
  }

  override createConnection(): Socket {
    if (this.used) {
      throw new Error('Outbound HTTP proxy tunnel agent cannot be reused');
    }
    this.used = true;
    return this.tunnelSocket;
  }

  cleanup(): void {
    if (!this.tunnelSocket.destroyed) {
      this.tunnelSocket.destroy();
    }
    this.destroy();
  }
}

/**
 * Executes an HTTP/HTTPS request strictly through an established HTTP CONNECT
 * proxy tunnel, never silently falling back to a direct connection.
 */
export async function requestViaConnectProxy(
  proxyUrl: URL,
  targetUrl: URL,
  options: ConnectProxyRequestOptions,
): Promise<OutboundHttpResponse> {
  const isHttpsTarget = targetUrl.protocol === 'https:';
  const targetPort = targetUrl.port ? Number(targetUrl.port) : isHttpsTarget ? 443 : 80;
  const tunnelSocket = await openConnectTunnel(
    proxyUrl,
    targetUrl.hostname,
    targetPort,
    options.timeoutMs,
  );

  const reqHeaders: Record<string, string> = {
    ...(options.headers ?? {}),
  };
  if (options.body !== undefined) {
    reqHeaders['Content-Length'] = String(options.body.length);
  }

  return new Promise<OutboundHttpResponse>((resolve, reject) => {
    // Node's https.request({ agent: false, createConnection }) ignores options.createConnection
    // and dials the target directly via a default https.Agent. Always supply a dedicated
    // Agent subclass whose createConnection() binds strictly to the established CONNECT socket.
    const tunnelAgent = isHttpsTarget
      ? new SingleTunnelHttpsAgent(tunnelSocket, targetUrl.hostname, options.tlsCa)
      : new SingleTunnelHttpAgent(tunnelSocket);

    const cleanup = () => {
      tunnelAgent.cleanup();
    };

    const requester = isHttpsTarget ? https.request : http.request;
    const req = requester({
      hostname: targetUrl.hostname,
      port: targetPort,
      path: `${targetUrl.pathname}${targetUrl.search}`,
      method: options.method,
      headers: reqHeaders,
      agent: tunnelAgent,
      timeout: options.timeoutMs,
    });

    req.once('error', (error) => {
      cleanup();
      reject(error);
    });
    req.once('timeout', () => {
      req.destroy(new Error(`Request timed out after ${options.timeoutMs}ms`));
    });
    req.once('response', (res) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      const maxBytes = options.maxResponseBytes ?? 16 * 1024 * 1024;

      res.on('data', (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > maxBytes) {
          req.destroy(new Error(`Response exceeded maximum size of ${maxBytes} bytes`));
          return;
        }
        chunks.push(buf);
      });
      res.once('error', (error) => {
        cleanup();
        reject(error);
      });
      res.once('end', () => {
        const normalizedHeaders: Record<string, string> = {};
        for (const [key, val] of Object.entries(res.headers)) {
          if (typeof val === 'string') {
            normalizedHeaders[key.toLowerCase()] = val;
          } else if (Array.isArray(val)) {
            normalizedHeaders[key.toLowerCase()] = val.join(', ');
          }
        }
        cleanup();
        resolve({
          statusCode: res.statusCode ?? 0,
          headers: normalizedHeaders,
          body: Buffer.concat(chunks),
        });
      });
    });

    if (options.body) {
      req.write(options.body);
    }
    req.end();
  });
}
