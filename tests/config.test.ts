import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadBridgeConfig, loadMcpClientConfig } from '../src/config/index.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('config loader', () => {
  it('loads JSON file and overlays environment variables cleanly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orca-im-bridge-cfg-'));
    tempDirs.push(dir);
    const cfgPath = join(dir, 'bridge.json');

    await writeFile(
      cfgPath,
      JSON.stringify({
        defaultAdapter: 'wecom',
        control: { host: '127.0.0.1', port: 4190 },
        adapters: {
          wecom: { enabled: true, botId: 'file-bot', secret: 'file-sec' },
        },
        chats: [
          { adapter: 'wecom', chatId: 'wr1', chatType: 'group', label: 'Alerts' },
        ],
      }),
      'utf8',
    );

    const cfg = loadBridgeConfig({
      configPath: cfgPath,
      env: {
        WECOM_BOT_SECRET: 'env-sec',
        ORCA_WEBHOOK_URL: 'https://orca.example.com/hook-1, https://orca.example.com/hook-2',
        ORCA_WEBHOOK_SECRET: 'hook-hmac',
        ORCA_WEBHOOK_HEADER_NAME: 'X-Hook-Key',
        ORCA_WEBHOOK_HEADER_VALUE: 'val-1',
        BRIDGE_CONTROL_PORT: '5123',
        BRIDGE_CONTROL_TOKEN: 'ctl-tok',
        BRIDGE_CHAT_STORE_PATH: 'null',
        LOG_LEVEL: 'debug',
      },
    });

    expect(cfg.adapters.wecom?.botId).toBe('file-bot');
    expect(cfg.adapters.wecom?.secret).toBe('env-sec');
    expect(cfg.control).toEqual({ host: '127.0.0.1', port: 5123, token: 'ctl-tok' });
    expect(cfg.chatStorePath).toBeNull();
    expect(cfg.logLevel).toBe('debug');
    expect(cfg.chats).toHaveLength(1);
    expect(cfg.webhooks).toHaveLength(2);
    expect(cfg.webhooks[0]).toMatchObject({
      name: 'orca-env-1',
      url: 'https://orca.example.com/hook-1',
      signingSecret: 'hook-hmac',
      headers: { 'X-Hook-Key': 'val-1' },
    });
  });

  it('rejects missing config file or incomplete WeCom credentials', () => {
    expect(() =>
      loadBridgeConfig({
        configPath: '/nonexistent/path/config.json',
        env: {},
      }),
    ).toThrow(/Config file not found/);

    expect(() =>
      loadBridgeConfig({
        cwd: tmpdir(),
        env: { WECOM_BOT_ID: 'only-id' },
      }),
    ).toThrow(/Invalid bridge configuration/);
  });

  it('resolves MCP client config from options and environment variables', () => {
    const def = loadMcpClientConfig({ env: {} });
    expect(def.bridgeUrl).toBe('http://127.0.0.1:4190');
    expect(def.timeoutMs).toBe(15_000);

    const fromEnv = loadMcpClientConfig({
      env: {
        BRIDGE_CONTROL_URL: 'http://127.0.0.1:4999',
        BRIDGE_CONTROL_TOKEN: 'tok',
        BRIDGE_CONTROL_TIMEOUT_MS: '5000',
      },
    });
    expect(fromEnv).toEqual({
      bridgeUrl: 'http://127.0.0.1:4999',
      token: 'tok',
      timeoutMs: 5000,
      logLevel: 'info',
    });
  });

  it('loads and validates WeCom chunking settings from JSON and env vars', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orca-im-bridge-chunk-cfg-'));
    tempDirs.push(dir);
    const cfgPath = join(dir, 'bridge.json');

    await writeFile(
      cfgPath,
      JSON.stringify({
        adapters: {
          wecom: {
            enabled: true,
            botId: 'bot-1',
            secret: 'sec-1',
            maxMarkdownBytes: 3800,
            chunkDelayMs: 200,
          },
        },
      }),
      'utf8',
    );

    const fromFile = loadBridgeConfig({ configPath: cfgPath, env: {} });
    expect(fromFile.adapters.wecom?.maxMarkdownBytes).toBe(3800);
    expect(fromFile.adapters.wecom?.chunkDelayMs).toBe(200);

    const overriddenByEnv = loadBridgeConfig({
      configPath: cfgPath,
      env: {
        WECOM_MAX_MARKDOWN_BYTES: '4096',
        WECOM_CHUNK_DELAY_MS: '0',
      },
    });
    expect(overriddenByEnv.adapters.wecom?.maxMarkdownBytes).toBe(4096);
    expect(overriddenByEnv.adapters.wecom?.chunkDelayMs).toBe(0);

    expect(() =>
      loadBridgeConfig({
        cwd: tmpdir(),
        env: {
          WECOM_BOT_ID: 'b',
          WECOM_BOT_SECRET: 's',
          WECOM_MAX_MARKDOWN_BYTES: '32',
        },
      }),
    ).toThrow(/Invalid bridge configuration/);

    expect(() =>
      loadBridgeConfig({
        cwd: tmpdir(),
        env: {
          WECOM_BOT_ID: 'b',
          WECOM_BOT_SECRET: 's',
          WECOM_CHUNK_DELAY_MS: '-5',
        },
      }),
    ).toThrow(/Invalid bridge configuration/);

    expect(() =>
      loadBridgeConfig({
        cwd: tmpdir(),
        env: {
          WECOM_BOT_ID: 'b',
          WECOM_BOT_SECRET: 's',
          WECOM_MAX_MARKDOWN_BYTES: 'abc',
        },
      }),
    ).toThrow(/Invalid integer for WECOM_MAX_MARKDOWN_BYTES/);
  });
});
