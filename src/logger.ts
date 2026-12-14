import type { Logger as WeComSdkLogger } from '@wecom/aibot-node-sdk';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

const LOG_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

const SECRET_KEY_PATTERN = /secret|token|authorization|password|apikey|api_key|encodingaeskey|aeskey|aes_key/i;

function sanitizeLogString(value: string): string {
  return value
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1***:***@')
    .replace(/([?&](?:access_token|corpsecret|secret|token)=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/(\/webhooks\/[^/\s?#]+\/)([^/\s?#]+)/gi, '$1[REDACTED]')
    .replace(/\b(Bot|Bearer)\s+[A-Za-z0-9._-]{8,}/g, '$1 [REDACTED]');
}

export interface LogSink {
  write(chunk: string): unknown;
}

export interface AppLoggerOptions {
  level?: LogLevel;
  scope?: string;
  sink?: LogSink;
}

/**
 * Recursively redacts sensitive fields from structured log metadata so
 * credentials and bearer tokens never leak to stderr logs.
 */
export function redactLogValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    return sanitizeLogString(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: sanitizeLogString(value.message),
      ...(value.stack ? { stack: sanitizeLogString(value.stack) } : {}),
    };
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      return '[Circular]';
    }
    seen.add(value);
    return value.map((item) => redactLogValue(item, seen));
  }
  if (typeof value === 'object') {
    if (seen.has(value)) {
      return '[Circular]';
    }
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_PATTERN.test(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = redactLogValue(entry, seen);
      }
    }
    return out;
  }
  return String(value);
}

/**
 * Structured JSON-lines logger that writes exclusively to stderr (or a test sink)
 * so stdout remains clean for MCP stdio JSON-RPC framing.
 */
export class AppLogger {
  private readonly level: LogLevel;
  private readonly scope: string;
  private readonly sink: LogSink;

  constructor(options: AppLoggerOptions = {}) {
    this.level = options.level ?? 'info';
    this.scope = options.scope ?? 'bridge';
    this.sink = options.sink ?? process.stderr;
  }

  child(scope: string): AppLogger {
    return new AppLogger({
      level: this.level,
      scope: `${this.scope}:${scope}`,
      sink: this.sink,
    });
  }

  debug(msg: string, meta?: Record<string, unknown>): void {
    this.log('debug', msg, meta);
  }

  info(msg: string, meta?: Record<string, unknown>): void {
    this.log('info', msg, meta);
  }

  warn(msg: string, meta?: Record<string, unknown>): void {
    this.log('warn', msg, meta);
  }

  error(msg: string, meta?: Record<string, unknown>): void {
    this.log('error', msg, meta);
  }

  /**
   * Adapts this logger to the interface expected by `@wecom/aibot-node-sdk`.
   */
  toWeComLogger(): WeComSdkLogger {
    const formatMeta = (args: unknown[]): Record<string, unknown> | undefined => {
      if (args.length === 0) {
        return undefined;
      }
      if (args.length === 1 && typeof args[0] === 'object' && args[0] !== null && !Array.isArray(args[0])) {
        return args[0] as Record<string, unknown>;
      }
      return { args };
    };

    return {
      debug: (message: string, ...args: unknown[]) => this.debug(message, formatMeta(args)),
      info: (message: string, ...args: unknown[]) => this.info(message, formatMeta(args)),
      warn: (message: string, ...args: unknown[]) => this.warn(message, formatMeta(args)),
      error: (message: string, ...args: unknown[]) => this.error(message, formatMeta(args)),
    };
  }

  private log(level: Exclude<LogLevel, 'silent'>, msg: string, meta?: Record<string, unknown>): void {
    if (LOG_PRIORITY[level] < LOG_PRIORITY[this.level]) {
      return;
    }
    const payload: Record<string, unknown> = {
      ts: new Date().toISOString(),
      level,
      scope: this.scope,
      msg: sanitizeLogString(msg),
    };
    if (meta && Object.keys(meta).length > 0) {
      payload.meta = redactLogValue(meta);
    }
    try {
      this.sink.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // Never crash the process if stderr is temporarily unavailable.
    }
  }
}
