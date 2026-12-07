import type { WebhookFilters, WebhookTargetConfig } from '../config/index.js';
import { AppLogger } from '../logger.js';
import { signWebhookPayload, type OrcaWebhookPayload } from './payload.js';

const MAX_RETRY_AFTER_MS = 30_000;

export interface WebhookDeliveryResult {
  targetName: string;
  url: string;
  ok: boolean;
  skipped?: boolean;
  statusCode?: number;
  attempts: number;
  error?: string;
}

export interface WebhookForwarderOptions {
  targets: WebhookTargetConfig[];
  logger?: AppLogger;
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function matchesFilters(filters: WebhookFilters | undefined, payload: OrcaWebhookPayload): boolean {
  if (!filters) {
    return true;
  }
  if (filters.adapters && filters.adapters.length > 0 && !filters.adapters.includes(payload.adapter)) {
    return false;
  }
  if (filters.chatTypes && filters.chatTypes.length > 0 && !filters.chatTypes.includes(payload.chat_type)) {
    return false;
  }
  if (filters.chatIds && filters.chatIds.length > 0 && !filters.chatIds.includes(payload.chat_id)) {
    return false;
  }
  return true;
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function resolveRetryDelayMs(
  response: Response | undefined,
  attempt: number,
  baseDelayMs: number,
): number {
  const retryAfter = response?.headers.get('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(Math.trunc(seconds * 1000), MAX_RETRY_AFTER_MS);
    }
  }
  return Math.min(baseDelayMs * Math.pow(2, attempt), MAX_RETRY_AFTER_MS);
}

/**
 * Delivers normalized inbound IM events to configured Orca `webhook.call` URLs
 * with optional HMAC signatures, custom headers, filtering, and retry backoff.
 */
export class WebhookForwarder {
  private readonly targets: WebhookTargetConfig[];
  private readonly logger: AppLogger;
  private readonly fetchFn: typeof fetch;
  private readonly sleepFn: (ms: number) => Promise<void>;

  constructor(options: WebhookForwarderOptions) {
    this.targets = options.targets;
    this.logger = (options.logger ?? new AppLogger()).child('webhook');
    this.fetchFn = options.fetchFn ?? fetch;
    this.sleepFn = options.sleepFn ?? defaultSleep;
  }

  targetCount(): number {
    return this.targets.length;
  }

  async forward(payload: OrcaWebhookPayload): Promise<WebhookDeliveryResult[]> {
    if (this.targets.length === 0) {
      this.logger.warn('No Orca webhook targets configured; inbound message dropped from webhook forwarding', {
        adapter: payload.adapter,
        chatId: payload.chat_id,
        messageId: payload.message_id,
      });
      return [];
    }

    const rawBody = JSON.stringify(payload);
    return Promise.all(this.targets.map((target, index) => this.deliverToTarget(target, index, payload, rawBody)));
  }

  private async deliverToTarget(
    target: WebhookTargetConfig,
    index: number,
    payload: OrcaWebhookPayload,
    rawBody: string,
  ): Promise<WebhookDeliveryResult> {
    const targetName = target.name ?? `webhook-${index + 1}`;
    if (!matchesFilters(target.filters, payload)) {
      return {
        targetName,
        url: target.url,
        ok: true,
        skipped: true,
        attempts: 0,
      };
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': 'orca-im-bridge/0.1.0',
      'X-Orca-IM-Event': payload.event,
      'X-Orca-IM-Adapter': payload.adapter,
      'X-Orca-IM-Delivery': payload.message_id,
      ...(target.headers ?? {}),
    };

    if (target.signingSecret) {
      const signatureHeader = target.signatureHeader ?? 'X-Orca-IM-Signature';
      headers[signatureHeader] = signWebhookPayload(rawBody, target.signingSecret);
    }

    const maxAttempts = target.maxRetries + 1;
    let lastError = 'Unknown delivery error';
    let lastStatus: number | undefined;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      let response: Response | undefined;
      try {
        response = await this.fetchFn(target.url, {
          method: 'POST',
          headers,
          body: rawBody,
          signal: AbortSignal.timeout(target.timeoutMs),
        });
        lastStatus = response.status;

        if (response.ok) {
          this.logger.info('Forwarded IM message to Orca webhook', {
            target: targetName,
            adapter: payload.adapter,
            chatId: payload.chat_id,
            messageId: payload.message_id,
            statusCode: response.status,
            attempts: attempt + 1,
          });
          return {
            targetName,
            url: target.url,
            ok: true,
            statusCode: response.status,
            attempts: attempt + 1,
          };
        }

        const errText = await response.text().catch(() => '');
        lastError = `HTTP ${response.status}${errText ? `: ${errText.slice(0, 200)}` : ''}`;

        if (!isRetryableStatus(response.status) || attempt + 1 >= maxAttempts) {
          this.logger.error('Orca webhook delivery failed permanently', {
            target: targetName,
            adapter: payload.adapter,
            chatId: payload.chat_id,
            messageId: payload.message_id,
            statusCode: response.status,
            attempts: attempt + 1,
            error: lastError,
          });
          return {
            targetName,
            url: target.url,
            ok: false,
            statusCode: response.status,
            attempts: attempt + 1,
            error: lastError,
          };
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        if (attempt + 1 >= maxAttempts) {
          this.logger.error('Orca webhook delivery exhausted retries', {
            target: targetName,
            adapter: payload.adapter,
            chatId: payload.chat_id,
            messageId: payload.message_id,
            attempts: attempt + 1,
            error: lastError,
          });
          return {
            targetName,
            url: target.url,
            ok: false,
            ...(lastStatus !== undefined ? { statusCode: lastStatus } : {}),
            attempts: attempt + 1,
            error: lastError,
          };
        }
      }

      const delayMs = resolveRetryDelayMs(response, attempt, target.retryBaseDelayMs);
      this.logger.warn('Orca webhook delivery failed; scheduling retry', {
        target: targetName,
        attempt: attempt + 1,
        nextRetryMs: delayMs,
        error: lastError,
      });
      await this.sleepFn(delayMs);
    }

    return {
      targetName,
      url: target.url,
      ok: false,
      ...(lastStatus !== undefined ? { statusCode: lastStatus } : {}),
      attempts: maxAttempts,
      error: lastError,
    };
  }
}
