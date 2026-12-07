import type { AppLogger } from '../logger.js';
import {
  BridgeError,
  type AdapterStatus,
  type IMAdapter,
  type InboundMessage,
  type InboundMessageHandler,
} from './types.js';

export function formatReplyToken(adapterName: string, opaqueId: string): string {
  return `${adapterName}:${opaqueId}`;
}

export function parseReplyTokenAdapter(replyToken?: string): string | undefined {
  if (!replyToken) {
    return undefined;
  }
  const idx = replyToken.indexOf(':');
  if (idx <= 0) {
    return undefined;
  }
  const prefix = replyToken.slice(0, idx).trim();
  return prefix.length > 0 ? prefix : undefined;
}

export interface AdapterRegistryOptions {
  defaultAdapter?: string;
  logger?: AppLogger;
}

/**
 * Central registry managing active IM adapters, lifecycle hooks, and inbound message fan-out.
 */
export class AdapterRegistry {
  private readonly adapters = new Map<string, IMAdapter>();
  private readonly adapterUnsubscribers = new Map<string, () => void>();
  private readonly listeners = new Set<InboundMessageHandler>();
  private readonly defaultAdapter?: string;
  private readonly logger?: AppLogger;

  constructor(options: AdapterRegistryOptions = {}) {
    this.defaultAdapter = options.defaultAdapter;
    this.logger = options.logger?.child('registry');
  }

  register(adapter: IMAdapter): void {
    if (this.adapters.has(adapter.name)) {
      throw new Error(`Adapter "${adapter.name}" is already registered`);
    }
    const unsub = adapter.onMessage(async (message) => {
      await this.dispatchInbound(message);
    });
    this.adapters.set(adapter.name, adapter);
    this.adapterUnsubscribers.set(adapter.name, unsub);
  }

  unregister(name: string): boolean {
    const unsub = this.adapterUnsubscribers.get(name);
    if (unsub) {
      unsub();
      this.adapterUnsubscribers.delete(name);
    }
    return this.adapters.delete(name);
  }

  get(name: string): IMAdapter | undefined {
    return this.adapters.get(name);
  }

  require(name?: string): IMAdapter {
    if (name !== undefined && name.trim() !== '') {
      const target = this.adapters.get(name);
      if (!target) {
        const available = this.listNames();
        throw new BridgeError(
          'ADAPTER_NOT_FOUND',
          404,
          `Adapter "${name}" is not registered (available: ${available.length ? available.join(', ') : 'none'})`,
        );
      }
      return target;
    }

    if (this.defaultAdapter) {
      const def = this.adapters.get(this.defaultAdapter);
      if (def) {
        return def;
      }
    }

    if (this.adapters.size === 1) {
      const sole = this.adapters.values().next().value;
      if (sole) {
        return sole;
      }
    }

    const available = this.listNames();
    throw new BridgeError(
      'ADAPTER_NOT_FOUND',
      404,
      available.length === 0
        ? 'No IM adapters are registered'
        : `Could not resolve default adapter (configured="${this.defaultAdapter ?? 'none'}", available: ${available.join(', ')})`,
    );
  }

  list(): IMAdapter[] {
    return Array.from(this.adapters.values());
  }

  listNames(): string[] {
    return Array.from(this.adapters.keys());
  }

  onMessage(handler: InboundMessageHandler): () => void {
    this.listeners.add(handler);
    return () => {
      this.listeners.delete(handler);
    };
  }

  async startAll(): Promise<void> {
    await Promise.all(this.list().map((adapter) => adapter.start()));
  }

  async stopAll(): Promise<void> {
    const results = await Promise.allSettled(this.list().map((adapter) => adapter.stop()));
    const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failed) {
      throw failed.reason instanceof Error ? failed.reason : new Error(String(failed.reason));
    }
  }

  statuses(): AdapterStatus[] {
    return this.list().map((adapter) => adapter.status());
  }

  private async dispatchInbound(message: InboundMessage): Promise<void> {
    const results = await Promise.allSettled(
      Array.from(this.listeners).map(async (listener) => listener(message)),
    );
    for (const result of results) {
      if (result.status === 'rejected') {
        this.logger?.warn('Inbound message listener failed', {
          adapter: message.adapter,
          messageId: message.messageId,
          error: result.reason instanceof Error ? result.reason.message : String(result.reason),
        });
      }
    }
  }
}
