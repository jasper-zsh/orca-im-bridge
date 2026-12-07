import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import type { LogLevel } from '../logger.js';

const LogLevelSchema = z.enum(['debug', 'info', 'warn', 'error', 'silent']);

/**
 * Default localhost HTTP control port.
 * Avoids WHATWG Fetch bad-port blocked ports such as 4190 (RFC 5804 ManageSieve).
 */
export const DEFAULT_CONTROL_PORT = 14190;

export const ControlConfigSchema = z.object({
  host: z.string().min(1).default('127.0.0.1'),
  port: z.number().int().min(0).max(65535).default(DEFAULT_CONTROL_PORT),
  token: z.string().min(1).optional(),
});

export const WeComAdapterConfigSchema = z.object({
  enabled: z.boolean().default(true),
  botId: z.string().min(1, 'WeCom botId is required'),
  secret: z.string().min(1, 'WeCom secret is required'),
  wsUrl: z.string().url().optional(),
  heartbeatIntervalMs: z.number().int().positive().optional(),
  reconnectIntervalMs: z.number().int().positive().optional(),
  maxReconnectAttempts: z.number().int().min(-1).optional(),
  responseUrlTtlMs: z.number().int().positive().optional(),
  respondMsgTtlMs: z.number().int().positive().optional(),
  fallbackRetentionMs: z.number().int().positive().optional(),
  maxReplyTokens: z.number().int().positive().optional(),
  dedupeTtlMs: z.number().int().positive().optional(),
  maxMarkdownBytes: z.number().int().min(64).optional(),
  chunkDelayMs: z.number().int().min(0).optional(),
});

export const WebhookFiltersSchema = z.object({
  adapters: z.array(z.string().min(1)).optional(),
  chatTypes: z.array(z.enum(['group', 'direct'])).optional(),
  chatIds: z.array(z.string().min(1)).optional(),
});

export const WebhookTargetConfigSchema = z.object({
  name: z.string().min(1).optional(),
  url: z.string().url('Webhook url must be a valid HTTP(S) URL'),
  headers: z.record(z.string(), z.string()).optional(),
  signingSecret: z.string().min(1).optional(),
  signatureHeader: z.string().min(1).optional(),
  timeoutMs: z.number().int().positive().default(10_000),
  maxRetries: z.number().int().min(0).max(10).default(3),
  retryBaseDelayMs: z.number().int().positive().default(500),
  filters: WebhookFiltersSchema.optional(),
});

export const ConfiguredChatSchema = z.object({
  adapter: z.string().min(1),
  chatId: z.string().min(1),
  chatType: z.enum(['group', 'direct']),
  label: z.string().min(1).optional(),
});

export const BridgeConfigSchema = z.object({
  defaultAdapter: z.string().min(1).default('wecom'),
  logLevel: LogLevelSchema.default('info'),
  chatStorePath: z.string().nullable().default('.orca-im-bridge/chats.json'),
  control: ControlConfigSchema.default({ host: '127.0.0.1', port: DEFAULT_CONTROL_PORT }),
  adapters: z
    .object({
      wecom: WeComAdapterConfigSchema.optional(),
    })
    .default({}),
  webhooks: z.array(WebhookTargetConfigSchema).default([]),
  chats: z.array(ConfiguredChatSchema).default([]),
});

export type ControlConfig = z.infer<typeof ControlConfigSchema>;
export type WeComAdapterConfig = z.infer<typeof WeComAdapterConfigSchema>;
export type WebhookFilters = z.infer<typeof WebhookFiltersSchema>;
export type WebhookTargetConfig = z.infer<typeof WebhookTargetConfigSchema>;
export type ConfiguredChat = z.infer<typeof ConfiguredChatSchema>;
export type BridgeConfig = z.infer<typeof BridgeConfigSchema>;

export interface LoadBridgeConfigOptions {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

export interface McpClientConfig {
  bridgeUrl: string;
  token?: string;
  timeoutMs: number;
  logLevel: LogLevel;
}

export interface LoadMcpClientConfigOptions {
  bridgeUrl?: string;
  token?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

function parseOptionalInt(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw.trim() === '') {
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isInteger(value)) {
    throw new Error(`Invalid integer for ${name}: "${raw}"`);
  }
  return value;
}

function readJsonFile(filePath: string): Record<string, unknown> {
  const raw = readFileSync(filePath, 'utf8');
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Config file must contain a JSON object: ${filePath}`);
  }
  return parsed as Record<string, unknown>;
}

/**
 * Loads bridge configuration from an optional JSON file overlaid by environment variables.
 */
export function loadBridgeConfig(options: LoadBridgeConfigOptions = {}): BridgeConfig {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const explicitPath = options.configPath ?? env.BRIDGE_CONFIG_PATH;

  let fileData: Record<string, unknown> = {};
  if (explicitPath && explicitPath.trim() !== '') {
    const resolved = resolve(cwd, explicitPath);
    if (!existsSync(resolved)) {
      throw new Error(`Config file not found: ${resolved}`);
    }
    fileData = readJsonFile(resolved);
  } else {
    const defaultPath = resolve(cwd, 'config.json');
    if (existsSync(defaultPath)) {
      fileData = readJsonFile(defaultPath);
    }
  }

  const merged: Record<string, unknown> = { ...fileData };

  if (env.BRIDGE_DEFAULT_ADAPTER) {
    merged.defaultAdapter = env.BRIDGE_DEFAULT_ADAPTER.trim();
  }
  if (env.LOG_LEVEL) {
    merged.logLevel = env.LOG_LEVEL.trim();
  }
  if (env.BRIDGE_CHAT_STORE_PATH !== undefined) {
    const trimmed = env.BRIDGE_CHAT_STORE_PATH.trim();
    merged.chatStorePath =
      trimmed === '' || trimmed.toLowerCase() === 'null' || trimmed.toLowerCase() === 'none'
        ? null
        : trimmed;
  } else if (merged.chatStorePath === '') {
    merged.chatStorePath = null;
  }

  const existingControl =
    typeof merged.control === 'object' && merged.control !== null && !Array.isArray(merged.control)
      ? { ...(merged.control as Record<string, unknown>) }
      : {};
  if (env.BRIDGE_CONTROL_HOST) {
    existingControl.host = env.BRIDGE_CONTROL_HOST.trim();
  }
  const envPort = parseOptionalInt(env.BRIDGE_CONTROL_PORT, 'BRIDGE_CONTROL_PORT');
  if (envPort !== undefined) {
    existingControl.port = envPort;
  }
  if (env.BRIDGE_CONTROL_TOKEN) {
    existingControl.token = env.BRIDGE_CONTROL_TOKEN;
  }
  merged.control = existingControl;

  const existingAdapters =
    typeof merged.adapters === 'object' && merged.adapters !== null && !Array.isArray(merged.adapters)
      ? { ...(merged.adapters as Record<string, unknown>) }
      : {};
  const existingWeCom =
    typeof existingAdapters.wecom === 'object' &&
    existingAdapters.wecom !== null &&
    !Array.isArray(existingAdapters.wecom)
      ? { ...(existingAdapters.wecom as Record<string, unknown>) }
      : undefined;

  const hasWeComEnv = Boolean(
    env.WECOM_BOT_ID ||
      env.WECOM_BOT_SECRET ||
      env.WECOM_WS_URL ||
      env.WECOM_RESPONSE_URL_TTL_MS ||
      env.WECOM_RESPOND_MSG_TTL_MS ||
      env.WECOM_MAX_MARKDOWN_BYTES ||
      env.WECOM_CHUNK_DELAY_MS,
  );

  if (existingWeCom || hasWeComEnv) {
    const wecom: Record<string, unknown> = { ...(existingWeCom ?? {}) };
    if (env.WECOM_BOT_ID) wecom.botId = env.WECOM_BOT_ID.trim();
    if (env.WECOM_BOT_SECRET) wecom.secret = env.WECOM_BOT_SECRET.trim();
    if (env.WECOM_WS_URL) wecom.wsUrl = env.WECOM_WS_URL.trim();
    const responseUrlTtl = parseOptionalInt(env.WECOM_RESPONSE_URL_TTL_MS, 'WECOM_RESPONSE_URL_TTL_MS');
    if (responseUrlTtl !== undefined) wecom.responseUrlTtlMs = responseUrlTtl;
    const respondMsgTtl = parseOptionalInt(env.WECOM_RESPOND_MSG_TTL_MS, 'WECOM_RESPOND_MSG_TTL_MS');
    if (respondMsgTtl !== undefined) wecom.respondMsgTtlMs = respondMsgTtl;
    const maxMarkdownBytes = parseOptionalInt(env.WECOM_MAX_MARKDOWN_BYTES, 'WECOM_MAX_MARKDOWN_BYTES');
    if (maxMarkdownBytes !== undefined) wecom.maxMarkdownBytes = maxMarkdownBytes;
    const chunkDelayMs = parseOptionalInt(env.WECOM_CHUNK_DELAY_MS, 'WECOM_CHUNK_DELAY_MS');
    if (chunkDelayMs !== undefined) wecom.chunkDelayMs = chunkDelayMs;
    existingAdapters.wecom = wecom;
  }
  merged.adapters = existingAdapters;

  if (env.ORCA_WEBHOOK_URL && env.ORCA_WEBHOOK_URL.trim() !== '') {
    const urls = env.ORCA_WEBHOOK_URL.split(',')
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    const customHeaders: Record<string, string> = {};
    if (env.ORCA_WEBHOOK_HEADER_NAME && env.ORCA_WEBHOOK_HEADER_VALUE !== undefined) {
      customHeaders[env.ORCA_WEBHOOK_HEADER_NAME.trim()] = env.ORCA_WEBHOOK_HEADER_VALUE;
    }

    merged.webhooks = urls.map((url, idx) => ({
      name: urls.length === 1 ? 'orca-env' : `orca-env-${idx + 1}`,
      url,
      ...(Object.keys(customHeaders).length > 0 ? { headers: customHeaders } : {}),
      ...(env.ORCA_WEBHOOK_SECRET ? { signingSecret: env.ORCA_WEBHOOK_SECRET } : {}),
    }));
  } else if (env.ORCA_WEBHOOK_SECRET && Array.isArray(merged.webhooks)) {
    merged.webhooks = merged.webhooks.map((hook) =>
      typeof hook === 'object' && hook !== null && !Array.isArray(hook)
        ? { signingSecret: env.ORCA_WEBHOOK_SECRET, ...(hook as Record<string, unknown>) }
        : hook,
    );
  }

  const parsed = BridgeConfigSchema.safeParse(merged);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid bridge configuration: ${details}`);
  }
  return parsed.data;
}

const McpClientConfigSchema = z.object({
  bridgeUrl: z.string().url('Bridge control URL must be a valid HTTP(S) URL'),
  token: z.string().min(1).optional(),
  timeoutMs: z.number().int().positive().default(15_000),
  logLevel: LogLevelSchema.default('info'),
});

/**
 * Resolves connection settings for the stdio MCP server talking to the bridge daemon.
 */
export function loadMcpClientConfig(options: LoadMcpClientConfigOptions = {}): McpClientConfig {
  const env = options.env ?? process.env;
  const host = env.BRIDGE_CONTROL_HOST?.trim() || '127.0.0.1';
  const port = env.BRIDGE_CONTROL_PORT?.trim() || String(DEFAULT_CONTROL_PORT);
  const bridgeUrl = options.bridgeUrl ?? env.BRIDGE_CONTROL_URL?.trim() ?? `http://${host}:${port}`;
  const token = options.token ?? (env.BRIDGE_CONTROL_TOKEN?.trim() || undefined);
  const timeoutMs =
    options.timeoutMs ?? parseOptionalInt(env.BRIDGE_CONTROL_TIMEOUT_MS, 'BRIDGE_CONTROL_TIMEOUT_MS') ?? 15_000;
  const logLevel = env.LOG_LEVEL?.trim() || 'info';

  const parsed = McpClientConfigSchema.safeParse({
    bridgeUrl,
    token,
    timeoutMs,
    logLevel,
  });
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid MCP client configuration: ${details}`);
  }
  return parsed.data;
}
