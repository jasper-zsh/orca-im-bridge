#!/usr/bin/env node
import { DiscordAdapter } from './adapters/discord/adapter.js';
import { AdapterRegistry } from './adapters/registry.js';
import { WeComAppAdapter } from './adapters/wecom-app/adapter.js';
import { WeComAdapter } from './adapters/wecom/adapter.js';
import { BridgeService } from './bridge/service.js';
import { DEFAULT_CONTROL_PORT, loadBridgeConfig, loadMcpClientConfig } from './config/index.js';
import { HttpBridgeClient } from './control/client.js';
import { ControlHttpServer } from './control/server.js';
import { AppLogger } from './logger.js';
import { startMcpStdioServer } from './mcp/server.js';
import { ChatStore } from './store/chat-store.js';
import { WebhookForwarder } from './webhook/forwarder.js';

interface ParsedCliArgs {
  command?: string;
  configPath?: string;
  bridgeUrl?: string;
  token?: string;
  help: boolean;
}

function printUsage(): void {
  const usage = [
    'orca-im-bridge - Extensible IM bridge (MCP + Webhook) for Orca',
    '',
    'Usage:',
    '  orca-im-bridge bridge [--config <path>]',
    '  orca-im-bridge mcp [--bridge-url <url>] [--token <token>]',
    '',
    'Options:',
    '  --config <path>       Path to JSON config file (or BRIDGE_CONFIG_PATH)',
    `  --bridge-url <url>    Bridge control HTTP URL for MCP mode (default http://127.0.0.1:${DEFAULT_CONTROL_PORT})`,
    '  --token <token>       Bearer token for bridge control HTTP API (or BRIDGE_CONTROL_TOKEN)',
    '  -h, --help            Show this help message',
  ].join('\n');
  process.stderr.write(`${usage}\n`);
}

function parseArgs(argv: string[]): ParsedCliArgs {
  const parsed: ParsedCliArgs = { help: false };
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg === '-h' || arg === '--help') {
      parsed.help = true;
    } else if (arg === '--config') {
      const value = argv[i + 1];
      if (!value) throw new Error('Missing value for --config');
      parsed.configPath = value;
      i += 1;
    } else if (arg === '--bridge-url') {
      const value = argv[i + 1];
      if (!value) throw new Error('Missing value for --bridge-url');
      parsed.bridgeUrl = value;
      i += 1;
    } else if (arg === '--token') {
      const value = argv[i + 1];
      if (!value) throw new Error('Missing value for --token');
      parsed.token = value;
      i += 1;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  parsed.command = positional[0];
  return parsed;
}

async function runBridgeCommand(configPath?: string): Promise<void> {
  const config = loadBridgeConfig({ configPath });
  const logger = new AppLogger({ level: config.logLevel, scope: 'orca-im-bridge' });

  const registry = new AdapterRegistry({
    defaultAdapter: config.defaultAdapter,
    logger,
  });

  if (config.adapters.wecom?.enabled) {
    const wecomCfg = config.adapters.wecom;
    registry.register(
      new WeComAdapter({
        botId: wecomCfg.botId,
        secret: wecomCfg.secret,
        wsUrl: wecomCfg.wsUrl,
        heartbeatIntervalMs: wecomCfg.heartbeatIntervalMs,
        reconnectIntervalMs: wecomCfg.reconnectIntervalMs,
        maxReconnectAttempts: wecomCfg.maxReconnectAttempts,
        responseUrlTtlMs: wecomCfg.responseUrlTtlMs,
        respondMsgTtlMs: wecomCfg.respondMsgTtlMs,
        fallbackRetentionMs: wecomCfg.fallbackRetentionMs,
        maxReplyTokens: wecomCfg.maxReplyTokens,
        dedupeTtlMs: wecomCfg.dedupeTtlMs,
        maxMarkdownBytes: wecomCfg.maxMarkdownBytes,
        chunkDelayMs: wecomCfg.chunkDelayMs,
        logger,
      }),
    );
  }

  if (config.adapters.wecomApp?.enabled) {
    const appCfg = config.adapters.wecomApp;
    registry.register(
      new WeComAppAdapter({
        corpId: appCfg.corpId,
        agentId: appCfg.agentId,
        secret: appCfg.secret,
        token: appCfg.token,
        encodingAesKey: appCfg.encodingAesKey,
        allowedUsers: appCfg.allowedUsers,
        defaultChatId: appCfg.defaultChatId,
        defaultChatLabel: appCfg.defaultChatLabel,
        callback: appCfg.callback,
        outboundProxyUrl: appCfg.outboundProxyUrl,
        apiBaseUrl: appCfg.apiBaseUrl,
        renderMode: appCfg.renderMode,
        maxTextBytes: appCfg.maxTextBytes,
        chunkDelayMs: appCfg.chunkDelayMs,
        tokenRefreshMarginSec: appCfg.tokenRefreshMarginSec,
        dedupeTtlMs: appCfg.dedupeTtlMs,
        dedupeMaxEntries: appCfg.dedupeMaxEntries,
        mediaDir: appCfg.mediaDir,
        mediaRetentionHours: appCfg.mediaRetentionHours,
        mediaMaxDownloadBytes: appCfg.mediaMaxDownloadBytes,
        requestTimeoutMs: appCfg.requestTimeoutMs,
        logger,
      }),
    );
  }

  if (config.adapters.discord?.enabled) {
    const discordCfg = config.adapters.discord;
    registry.register(
      new DiscordAdapter({
        botToken: discordCfg.botToken,
        webhooks: discordCfg.webhooks,
        defaultChatId: discordCfg.defaultChatId,
        defaultChatLabel: discordCfg.defaultChatLabel,
        channels: discordCfg.channels,
        knownChats: discordCfg.knownChats,
        allowedChannels: discordCfg.allowedChannels,
        outboundProxyUrl: discordCfg.outboundProxyUrl,
        apiBaseUrl: discordCfg.apiBaseUrl,
        maxMessageChars: discordCfg.maxMessageChars,
        maxEmbedsPerMessage: discordCfg.maxEmbedsPerMessage,
        addPartPrefix: discordCfg.addPartPrefix,
        chunkDelayMs: discordCfg.chunkDelayMs,
        maxRetries: discordCfg.maxRetries,
        requestTimeoutMs: discordCfg.requestTimeoutMs,
        verifyOnStart: discordCfg.verifyOnStart,
        logger,
      }),
    );
  }

  if (registry.list().length === 0) {
    logger.warn('No IM adapters are enabled; bridge control API will run without active IM connections');
  }
  if (config.webhooks.length === 0) {
    logger.warn('No Orca webhook targets configured; inbound messages will only update the chat store');
  }

  const chatStore = new ChatStore({
    storePath: config.chatStorePath,
    initialChats: config.chats,
    logger,
  });
  const webhookForwarder = new WebhookForwarder({
    targets: config.webhooks,
    logger,
  });
  const service = new BridgeService({
    registry,
    chatStore,
    webhookForwarder,
    defaultAdapter: config.defaultAdapter,
    logger,
  });
  const controlServer = new ControlHttpServer({
    service,
    host: config.control.host,
    port: config.control.port,
    token: config.control.token,
    ...(config.control.sendTimeoutMs !== undefined
      ? { requestTimeoutMs: config.control.sendTimeoutMs + 30_000 }
      : {}),
    logger,
  });

  await service.start();
  const address = await controlServer.start();
  logger.info('Bridge daemon ready', {
    controlUrl: address.url,
    adapters: registry.listNames(),
    webhooks: webhookForwarder.targetCount(),
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('Shutting down bridge daemon', { signal });
    try {
      await controlServer.stop();
      await service.stop();
      process.exit(0);
    } catch (error) {
      logger.error('Error during bridge shutdown', {
        error: error instanceof Error ? error.message : String(error),
      });
      process.exit(1);
    }
  };

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

async function runMcpCommand(options: { bridgeUrl?: string; token?: string }): Promise<void> {
  const clientConfig = loadMcpClientConfig({
    bridgeUrl: options.bridgeUrl,
    token: options.token,
  });
  const logger = new AppLogger({ level: clientConfig.logLevel, scope: 'orca-im-mcp' });
  const client = new HttpBridgeClient({
    baseUrl: clientConfig.bridgeUrl,
    token: clientConfig.token,
    timeoutMs: clientConfig.timeoutMs,
    sendTimeoutMs: clientConfig.sendTimeoutMs,
  });

  const server = await startMcpStdioServer(client);
  logger.info('MCP stdio server connected', { bridgeUrl: clientConfig.bridgeUrl });

  const shutdown = async () => {
    await server.close().catch(() => {});
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.command) {
    printUsage();
    process.exit(args.help ? 0 : 1);
  }

  if (args.command === 'bridge') {
    await runBridgeCommand(args.configPath);
    return;
  }
  if (args.command === 'mcp') {
    await runMcpCommand({ bridgeUrl: args.bridgeUrl, token: args.token });
    return;
  }

  throw new Error(`Unknown command "${args.command}". Expected "bridge" or "mcp".`);
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`orca-im-bridge error: ${message}\n`);
  process.exit(1);
});
