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
  host: z.string().trim().min(1).default('127.0.0.1'),
  port: z.number().int().min(0).max(65535).default(DEFAULT_CONTROL_PORT),
  token: z.string().trim().min(1).optional(),
});

export const WeComAdapterConfigSchema = z.object({
  enabled: z.boolean().default(true),
  botId: z.string().trim().min(1, 'WeCom botId is required'),
  secret: z.string().trim().min(1, 'WeCom secret is required'),
  wsUrl: z.string().trim().url().optional(),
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

export const WeComAppCallbackConfigSchema = z.object({
  listenHost: z.string().trim().min(1).default('127.0.0.1'),
  listenPort: z.number().int().min(0).max(65535).default(14191),
  path: z
    .string()
    .trim()
    .min(1)
    .refine((value) => value.startsWith('/'), 'callback.path must start with "/"')
    .default('/wecom-app/callback'),
  maxBodyBytes: z.number().int().min(4096).max(4 * 1024 * 1024).default(512 * 1024),
});

export const WeComAppAdapterConfigSchema = z.object({
  enabled: z.boolean().default(true),
  corpId: z.string().trim().min(1, 'WeCom corpId is required'),
  agentId: z
    .union([
      z.number().int().positive(),
      z.string().trim().regex(/^\d+$/, 'WeCom agentId must be an integer'),
    ])
    .transform((value) => Number(value)),
  secret: z.string().trim().min(1, 'WeCom app secret is required'),
  token: z.string().trim().min(1, 'WeCom callback token is required'),
  encodingAesKey: z.string().trim().length(43, 'WeCom encodingAesKey must be 43 Base64 characters'),
  allowedUsers: z.array(z.string().trim().min(1)).default([]),
  defaultChatId: z.string().trim().min(1).optional(),
  defaultChatLabel: z.string().trim().min(1).optional(),
  callback: WeComAppCallbackConfigSchema.default({
    listenHost: '127.0.0.1',
    listenPort: 14191,
    path: '/wecom-app/callback',
    maxBodyBytes: 512 * 1024,
  }),
  outboundProxyUrl: z.string().trim().url('outboundProxyUrl must be a valid HTTP(S) URL').optional(),
  apiBaseUrl: z.string().trim().url('apiBaseUrl must be a valid HTTP(S) URL').default('https://qyapi.weixin.qq.com'),
  renderMode: z.enum(['wechat-plugin-text', 'markdown']).default('wechat-plugin-text'),
  maxTextBytes: z.number().int().min(128).max(2048).default(2000),
  chunkDelayMs: z.number().int().min(0).max(5000).default(200),
  tokenRefreshMarginSec: z.number().int().min(60).max(3600).default(600),
  dedupeTtlMs: z.number().int().min(10_000).default(10 * 60 * 1000),
  dedupeMaxEntries: z.number().int().min(64).default(2048),
  mediaDir: z.string().trim().min(1).optional(),
  mediaRetentionHours: z.number().int().min(1).default(24),
  mediaMaxDownloadBytes: z.number().int().min(1024).default(10 * 1024 * 1024),
  requestTimeoutMs: z.number().int().positive().default(15_000),
});

export const WebhookFiltersSchema = z.object({
  adapters: z.array(z.string().trim().min(1)).optional(),
  chatTypes: z.array(z.enum(['group', 'direct'])).optional(),
  chatIds: z.array(z.string().trim().min(1)).optional(),
});

export const WebhookTargetConfigSchema = z.object({
  name: z.string().trim().min(1).optional(),
  url: z.string().trim().url('Webhook url must be a valid HTTP(S) URL'),
  headers: z.record(z.string(), z.string()).optional(),
  signingSecret: z.string().trim().min(1).optional(),
  signatureHeader: z.string().trim().min(1).optional(),
  timeoutMs: z.number().int().positive().default(10_000),
  maxRetries: z.number().int().min(0).max(10).default(3),
  retryBaseDelayMs: z.number().int().positive().default(500),
  filters: WebhookFiltersSchema.optional(),
});

const WebhookTargetEntrySchema = z.preprocess(
  (value) => (typeof value === 'string' ? { url: value.trim() } : value),
  WebhookTargetConfigSchema,
);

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
      wecomApp: WeComAppAdapterConfigSchema.optional(),
    })
    .default({}),
  webhooks: z.array(WebhookTargetEntrySchema).default([]),
  chats: z.array(ConfiguredChatSchema).default([]),
});

export type ControlConfig = z.infer<typeof ControlConfigSchema>;
export type WeComAdapterConfig = z.infer<typeof WeComAdapterConfigSchema>;
export type WeComAppCallbackConfig = z.infer<typeof WeComAppCallbackConfigSchema>;
export type WeComAppAdapterConfig = z.infer<typeof WeComAppAdapterConfigSchema>;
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

  const existingWeComApp =
    typeof existingAdapters.wecomApp === 'object' &&
    existingAdapters.wecomApp !== null &&
    !Array.isArray(existingAdapters.wecomApp)
      ? { ...(existingAdapters.wecomApp as Record<string, unknown>) }
      : undefined;

  const hasWeComAppEnv = Boolean(
    env.WECOM_APP_CORP_ID ||
      env.WECOM_APP_AGENT_ID ||
      env.WECOM_APP_SECRET ||
      env.WECOM_APP_TOKEN ||
      env.WECOM_APP_ENCODING_AES_KEY ||
      env.WECOM_APP_ALLOWED_USERS ||
      env.WECOM_APP_DEFAULT_CHAT_ID ||
      env.WECOM_APP_CALLBACK_HOST ||
      env.WECOM_APP_CALLBACK_PORT ||
      env.WECOM_APP_CALLBACK_PATH ||
      env.WECOM_APP_OUTBOUND_PROXY_URL ||
      env.WECOM_APP_API_BASE_URL ||
      env.WECOM_APP_RENDER_MODE ||
      env.WECOM_APP_MAX_TEXT_BYTES ||
      env.WECOM_APP_MEDIA_DIR,
  );

  if (existingWeComApp || hasWeComAppEnv) {
    const wecomApp: Record<string, unknown> = { ...(existingWeComApp ?? {}) };
    if (env.WECOM_APP_CORP_ID) wecomApp.corpId = env.WECOM_APP_CORP_ID.trim();
    const envAgentId = parseOptionalInt(env.WECOM_APP_AGENT_ID, 'WECOM_APP_AGENT_ID');
    if (envAgentId !== undefined) wecomApp.agentId = envAgentId;
    if (env.WECOM_APP_SECRET) wecomApp.secret = env.WECOM_APP_SECRET.trim();
    if (env.WECOM_APP_TOKEN) wecomApp.token = env.WECOM_APP_TOKEN.trim();
    if (env.WECOM_APP_ENCODING_AES_KEY) {
      wecomApp.encodingAesKey = env.WECOM_APP_ENCODING_AES_KEY.trim();
    }
    if (env.WECOM_APP_ALLOWED_USERS) {
      wecomApp.allowedUsers = env.WECOM_APP_ALLOWED_USERS.split(',')
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
    }
    if (env.WECOM_APP_DEFAULT_CHAT_ID) {
      wecomApp.defaultChatId = env.WECOM_APP_DEFAULT_CHAT_ID.trim();
    }
    if (env.WECOM_APP_OUTBOUND_PROXY_URL) {
      wecomApp.outboundProxyUrl = env.WECOM_APP_OUTBOUND_PROXY_URL.trim();
    }
    if (env.WECOM_APP_API_BASE_URL) {
      wecomApp.apiBaseUrl = env.WECOM_APP_API_BASE_URL.trim();
    }
    if (env.WECOM_APP_RENDER_MODE) {
      wecomApp.renderMode = env.WECOM_APP_RENDER_MODE.trim();
    }
    const maxTextBytes = parseOptionalInt(env.WECOM_APP_MAX_TEXT_BYTES, 'WECOM_APP_MAX_TEXT_BYTES');
    if (maxTextBytes !== undefined) wecomApp.maxTextBytes = maxTextBytes;
    if (env.WECOM_APP_MEDIA_DIR) {
      wecomApp.mediaDir = env.WECOM_APP_MEDIA_DIR.trim();
    }

    const existingCallback =
      typeof wecomApp.callback === 'object' && wecomApp.callback !== null && !Array.isArray(wecomApp.callback)
        ? { ...(wecomApp.callback as Record<string, unknown>) }
        : {};
    if (env.WECOM_APP_CALLBACK_HOST) existingCallback.listenHost = env.WECOM_APP_CALLBACK_HOST.trim();
    const cbPort = parseOptionalInt(env.WECOM_APP_CALLBACK_PORT, 'WECOM_APP_CALLBACK_PORT');
    if (cbPort !== undefined) existingCallback.listenPort = cbPort;
    if (env.WECOM_APP_CALLBACK_PATH) existingCallback.path = env.WECOM_APP_CALLBACK_PATH.trim();
    if (Object.keys(existingCallback).length > 0) {
      wecomApp.callback = existingCallback;
    }

    existingAdapters.wecomApp = wecomApp;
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
    merged.webhooks = merged.webhooks.map((hook) => {
      if (typeof hook === 'string') {
        return { url: hook.trim(), signingSecret: env.ORCA_WEBHOOK_SECRET };
      }
      return typeof hook === 'object' && hook !== null && !Array.isArray(hook)
        ? { signingSecret: env.ORCA_WEBHOOK_SECRET, ...(hook as Record<string, unknown>) }
        : hook;
    });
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
