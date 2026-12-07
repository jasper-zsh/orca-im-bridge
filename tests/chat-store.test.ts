import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { InboundMessage } from '../src/adapters/types.js';
import { AppLogger } from '../src/logger.js';
import { ChatStore } from '../src/store/chat-store.js';

const tempDirs: string[] = [];
const silentLogger = new AppLogger({ level: 'silent' });

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('ChatStore', () => {
  it('merges configured chats, tracks discovered chats, persists atomically, and filters/sorts cleanly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orca-im-bridge-store-'));
    tempDirs.push(dir);
    const storePath = join(dir, 'nested', 'chats.json');

    const store = new ChatStore({
      storePath,
      initialChats: [
        {
          adapter: 'wecom',
          chatId: 'wrOps',
          chatType: 'group',
          label: 'Ops Room',
        },
        {
          adapter: 'wechat',
          chatId: 'wxUser1',
          chatType: 'direct',
          label: 'Founder',
        },
      ],
      logger: silentLogger,
    });

    await store.load();
    expect(store.count()).toBe(2);

    const inboundGroup: InboundMessage = {
      adapter: 'wecom',
      accountId: 'bot-1',
      chatId: 'wrOps',
      chatType: 'group',
      senderId: 'alice',
      messageId: 'm1',
      text: 'hi',
      replyToken: 'wecom:1',
      timestamp: 1_700_000_010_000,
    };
    const inboundDiscovered: InboundMessage = {
      adapter: 'wecom',
      accountId: 'bot-1',
      chatId: 'bob',
      chatType: 'direct',
      senderId: 'bob',
      messageId: 'm2',
      text: 'ping',
      replyToken: 'wecom:2',
      timestamp: 1_700_000_020_000,
    };

    const updatedConfigured = store.recordInbound(inboundGroup);
    expect(updatedConfigured.label).toBe('Ops Room');
    expect(updatedConfigured.source).toBe('configured');

    const discovered = store.recordInbound(inboundDiscovered);
    expect(discovered.source).toBe('discovered');

    await store.flush();

    // New instance reloads persisted discovered chats and preserves configured labels
    const reloaded = new ChatStore({
      storePath,
      initialChats: [
        {
          adapter: 'wecom',
          chatId: 'wrOps',
          chatType: 'group',
          label: 'Ops Room Updated',
        },
      ],
      logger: silentLogger,
    });
    await reloaded.load();

    expect(reloaded.count()).toBe(3);
    const all = reloaded.list();
    // Sorted newest lastSeenAt first (bob -> wrOps -> never-seen wxUser1)
    expect(all.map((c) => c.chatId)).toEqual(['bob', 'wrOps', 'wxUser1']);
    expect(reloaded.get('wecom', 'wrOps')?.label).toBe('Ops Room Updated');

    expect(reloaded.list({ adapter: 'wecom', chatType: 'group' })).toHaveLength(1);
    expect(reloaded.list({ limit: 2 })).toHaveLength(2);
  });
});
