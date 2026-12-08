import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { ChatType, InboundMessage } from '../adapters/types.js';
import type { ConfiguredChat } from '../config/index.js';
import type { AppLogger } from '../logger.js';

export interface ChatRecord {
  adapter: string;
  chatId: string;
  chatType: ChatType;
  label?: string;
  lastSeenAt?: string;
  lastSenderId?: string;
  source: 'configured' | 'discovered';
}

export interface ListChatsFilter {
  adapter?: string;
  chatType?: ChatType;
  limit?: number;
}

export interface ChatStoreOptions {
  storePath?: string | null;
  initialChats?: ConfiguredChat[];
  logger?: AppLogger;
}

function makeChatKey(adapter: string, chatId: string): string {
  return `${adapter}:${chatId}`;
}

/**
 * Tracks configured and dynamically discovered IM chats so agents can inspect
 * valid `chat_id` targets via `im_list_chats`.
 */
export class ChatStore {
  private readonly storePath: string | null;
  private readonly initialChats: ConfiguredChat[];
  private readonly logger?: AppLogger;
  private readonly records = new Map<string, ChatRecord>();
  private saveChain: Promise<void> = Promise.resolve();

  constructor(options: ChatStoreOptions = {}) {
    this.storePath = options.storePath === undefined ? '.orca-im-bridge/chats.json' : options.storePath;
    this.initialChats = options.initialChats ?? [];
    this.logger = options.logger?.child('chat-store');

    this.applyInitialChats();
  }

  async load(): Promise<void> {
    if (this.storePath && existsSync(this.storePath)) {
      try {
        const raw = await readFile(this.storePath, 'utf8');
        const parsed: unknown = JSON.parse(raw);
        const items = Array.isArray(parsed)
          ? parsed
          : typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as { chats?: unknown }).chats)
            ? (parsed as { chats: unknown[] }).chats
            : [];

        for (const item of items) {
          if (typeof item !== 'object' || item === null) continue;
          const entry = item as Partial<ChatRecord>;
          if (
            typeof entry.adapter === 'string' &&
            entry.adapter &&
            typeof entry.chatId === 'string' &&
            entry.chatId &&
            (entry.chatType === 'group' || entry.chatType === 'direct')
          ) {
            this.records.set(makeChatKey(entry.adapter, entry.chatId), {
              adapter: entry.adapter,
              chatId: entry.chatId,
              chatType: entry.chatType,
              ...(typeof entry.label === 'string' && entry.label ? { label: entry.label } : {}),
              ...(typeof entry.lastSeenAt === 'string' && entry.lastSeenAt
                ? { lastSeenAt: entry.lastSeenAt }
                : {}),
              ...(typeof entry.lastSenderId === 'string' && entry.lastSenderId
                ? { lastSenderId: entry.lastSenderId }
                : {}),
              source: entry.source === 'configured' ? 'configured' : 'discovered',
            });
          }
        }
      } catch (error) {
        this.logger?.warn('Failed to load chat store from disk; starting with configured chats', {
          storePath: this.storePath,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    this.applyInitialChats();
  }

  recordInbound(message: InboundMessage): ChatRecord {
    const key = makeChatKey(message.adapter, message.chatId);
    const existing = this.records.get(key);
    const record: ChatRecord = {
      adapter: message.adapter,
      chatId: message.chatId,
      chatType: message.chatType,
      ...(existing?.label ? { label: existing.label } : {}),
      lastSeenAt: new Date(message.timestamp).toISOString(),
      lastSenderId: message.senderId,
      source: existing?.source === 'configured' ? 'configured' : 'discovered',
    };

    this.records.set(key, record);
    this.scheduleSave();
    return record;
  }

  ensureConfiguredChat(chat: ConfiguredChat): ChatRecord {
    const key = makeChatKey(chat.adapter, chat.chatId);
    const existing = this.records.get(key);
    const record: ChatRecord = {
      adapter: chat.adapter,
      chatId: chat.chatId,
      chatType: chat.chatType,
      ...(chat.label ? { label: chat.label } : existing?.label ? { label: existing.label } : {}),
      ...(existing?.lastSeenAt ? { lastSeenAt: existing.lastSeenAt } : {}),
      ...(existing?.lastSenderId ? { lastSenderId: existing.lastSenderId } : {}),
      source: 'configured',
    };
    this.records.set(key, record);
    return record;
  }

  get(adapter: string, chatId: string): ChatRecord | undefined {
    return this.records.get(makeChatKey(adapter, chatId));
  }

  list(filter: ListChatsFilter = {}): ChatRecord[] {
    let items = Array.from(this.records.values());

    if (filter.adapter) {
      items = items.filter((item) => item.adapter === filter.adapter);
    }
    if (filter.chatType) {
      items = items.filter((item) => item.chatType === filter.chatType);
    }

    items.sort((a, b) => {
      if (a.lastSeenAt && b.lastSeenAt) {
        if (a.lastSeenAt !== b.lastSeenAt) {
          return a.lastSeenAt > b.lastSeenAt ? -1 : 1;
        }
      } else if (a.lastSeenAt && !b.lastSeenAt) {
        return -1;
      } else if (!a.lastSeenAt && b.lastSeenAt) {
        return 1;
      }

      const nameA = a.label ?? a.chatId;
      const nameB = b.label ?? b.chatId;
      return nameA.localeCompare(nameB);
    });

    if (filter.limit !== undefined && filter.limit > 0) {
      return items.slice(0, filter.limit);
    }
    return items;
  }

  count(): number {
    return this.records.size;
  }

  async flush(): Promise<void> {
    await this.saveChain;
  }

  private applyInitialChats(): void {
    for (const chat of this.initialChats) {
      const key = makeChatKey(chat.adapter, chat.chatId);
      const existing = this.records.get(key);
      this.records.set(key, {
        adapter: chat.adapter,
        chatId: chat.chatId,
        chatType: chat.chatType,
        ...(chat.label ? { label: chat.label } : existing?.label ? { label: existing.label } : {}),
        ...(existing?.lastSeenAt ? { lastSeenAt: existing.lastSeenAt } : {}),
        ...(existing?.lastSenderId ? { lastSenderId: existing.lastSenderId } : {}),
        source: 'configured',
      });
    }
  }

  private scheduleSave(): void {
    if (!this.storePath) {
      return;
    }
    const targetPath = this.storePath;
    this.saveChain = this.saveChain
      .then(async () => {
        const snapshot = {
          updatedAt: new Date().toISOString(),
          chats: this.list(),
        };
        await mkdir(dirname(targetPath), { recursive: true });
        const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
        await writeFile(tmpPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
        await rename(tmpPath, targetPath);
      })
      .catch((error) => {
        this.logger?.warn('Failed to persist chat store', {
          storePath: targetPath,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }
}
