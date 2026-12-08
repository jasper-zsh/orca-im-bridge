import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONTROL_PORT, loadBridgeConfig, loadMcpClientConfig } from '../src/config/index.js';
import { DEFAULT_CONTROL_PORT as PACKAGE_DEFAULT_CONTROL_PORT } from '../src/index.js';

const WHATWG_FETCH_BAD_PORTS = new Set<number>([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540,
  548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049,
  3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697,
  10080,
]);

function collectErrorMessages(err: unknown, seen = new Set<unknown>()): string[] {
  if (err === null || err === undefined || seen.has(err)) {
    return [];
  }
  seen.add(err);
  if (typeof err !== 'object') {
    return [String(err)];
  }

  const messages: string[] = [];
  if ('message' in err && typeof (err as { message?: unknown }).message === 'string') {
    messages.push((err as { message: string }).message);
  }
  if ('cause' in err) {
    messages.push(...collectErrorMessages((err as { cause?: unknown }).cause, seen));
  }
  if ('errors' in err && Array.isArray((err as { errors?: unknown[] }).errors)) {
    for (const nested of (err as { errors: unknown[] }).errors) {
      messages.push(...collectErrorMessages(nested, seen));
    }
  }
  return messages;
}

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
        control: { host: '127.0.0.1', port: 14190 },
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
    expect(def.bridgeUrl).toBe('http://127.0.0.1:14190');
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

  it('defaults control port to 14190 and avoids WHATWG Fetch blocked ports', async () => {
    expect(DEFAULT_CONTROL_PORT).toBe(14190);
    expect(PACKAGE_DEFAULT_CONTROL_PORT).toBe(DEFAULT_CONTROL_PORT);
    expect(WHATWG_FETCH_BAD_PORTS.has(4190)).toBe(true);
    expect(WHATWG_FETCH_BAD_PORTS.has(DEFAULT_CONTROL_PORT)).toBe(false);

    const emptyDir = await mkdtemp(join(tmpdir(), 'orca-im-bridge-empty-'));
    tempDirs.push(emptyDir);

    const bridgeCfg = loadBridgeConfig({ cwd: emptyDir, env: {} });
    expect(bridgeCfg.control.port).toBe(14190);

    const mcpCfg = loadMcpClientConfig({ env: {} });
    expect(mcpCfg.bridgeUrl).toBe('http://127.0.0.1:14190');

    try {
      const res = await fetch(`http://127.0.0.1:${DEFAULT_CONTROL_PORT}/health`, {
        signal: AbortSignal.timeout(1000),
      });
      await res.body?.cancel();
      expect(res.status).toBeGreaterThanOrEqual(100);
    } catch (error) {
      const messages = collectErrorMessages(error);
      expect(messages.join(' | ')).not.toMatch(/bad port/i);
    }
  });

  it('accepts bare URL strings in webhooks and trims wecomApp credential whitespace', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orca-im-bridge-shorthand-'));
    tempDirs.push(dir);
    const cfgPath = join(dir, 'bridge.json');

    await writeFile(
      cfgPath,
      JSON.stringify({
        defaultAdapter: 'wecom-app',
        adapters: {
          wecomApp: {
            enabled: true,
            corpId: '  ww1234567890abcdef  ',
            agentId: ' 1000002 ',
            secret: '  app-secret-value  ',
            token: '  cb-token  ',
            encodingAesKey: `  ${'A'.repeat(43)}  `,
            allowedUsers: ['  alice  '],
            defaultChatId: '  alice  ',
            callback: {
              listenHost: ' 127.0.0.1 ',
              listenPort: 14191,
              path: ' /wecom-app/test/callback ',
            },
            outboundProxyUrl: ' http://proxy.example.internal:3128 ',
          },
        },
        webhooks: [
          ' https://orca.example.com/webhooks/shorthand-1 ',
          { name: 'explicit', url: 'https://orca.example.com/webhooks/explicit-2' },
        ],
      }),
      'utf8',
    );

    const cfg = loadBridgeConfig({
      configPath: cfgPath,
      env: { ORCA_WEBHOOK_SECRET: 'env-hmac-secret' },
    });

    expect(cfg.adapters.wecomApp?.corpId).toBe('ww1234567890abcdef');
    expect(cfg.adapters.wecomApp?.agentId).toBe(1000002);
    expect(cfg.adapters.wecomApp?.secret).toBe('app-secret-value');
    expect(cfg.adapters.wecomApp?.token).toBe('cb-token');
    expect(cfg.adapters.wecomApp?.encodingAesKey).toBe('A'.repeat(43));
    expect(cfg.adapters.wecomApp?.allowedUsers).toEqual(['alice']);
    expect(cfg.adapters.wecomApp?.callback.path).toBe('/wecom-app/test/callback');
    expect(cfg.webhooks).toHaveLength(2);
    expect(cfg.webhooks[0]).toMatchObject({
      url: 'https://orca.example.com/webhooks/shorthand-1',
      signingSecret: 'env-hmac-secret',
    });
    expect(cfg.webhooks[1]).toMatchObject({
      name: 'explicit',
      url: 'https://orca.example.com/webhooks/explicit-2',
      signingSecret: 'env-hmac-secret',
    });
  });
});
