export interface AccessTokenResponse {
  accessToken: string;
  expiresInSec: number;
}

export interface WeComAppTokenManagerOptions {
  fetcher: () => Promise<AccessTokenResponse>;
  refreshMarginSec?: number;
  now?: () => number;
}

/**
 * Single-flight concurrent-safe cache for WeCom `access_token` (7200s TTL).
 */
export class WeComAppTokenManager {
  private readonly fetcher: () => Promise<AccessTokenResponse>;
  private readonly refreshMarginMs: number;
  private readonly now: () => number;

  private cachedToken?: string;
  private expiresAtMs = 0;
  private inFlight?: Promise<string>;

  constructor(options: WeComAppTokenManagerOptions) {
    this.fetcher = options.fetcher;
    this.refreshMarginMs = (options.refreshMarginSec ?? 600) * 1000;
    this.now = options.now ?? Date.now;
  }

  async getToken(forceRefresh = false): Promise<string> {
    if (!forceRefresh && this.isValid()) {
      return this.cachedToken!;
    }

    if (this.inFlight) {
      return this.inFlight;
    }

    const promise = this.refreshInternal().finally(() => {
      if (this.inFlight === promise) {
        this.inFlight = undefined;
      }
    });
    this.inFlight = promise;
    return promise;
  }

  invalidate(staleToken?: string): void {
    if (staleToken !== undefined && this.cachedToken !== staleToken) {
      return;
    }
    this.cachedToken = undefined;
    this.expiresAtMs = 0;
  }

  isValid(): boolean {
    return Boolean(this.cachedToken) && this.now() < this.expiresAtMs - this.refreshMarginMs;
  }

  private async refreshInternal(): Promise<string> {
    const result = await this.fetcher();
    if (!result.accessToken) {
      throw new Error('WeCom gettoken returned empty access_token');
    }
    const ttlSec = Math.max(60, result.expiresInSec || 7200);
    this.cachedToken = result.accessToken;
    this.expiresAtMs = this.now() + ttlSec * 1000;
    return result.accessToken;
  }
}
