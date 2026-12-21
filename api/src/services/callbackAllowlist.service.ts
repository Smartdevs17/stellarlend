import { createHmac } from 'crypto';
import axios, { AxiosInstance } from 'axios';
import { Logger } from '../utils/logger';

export interface CallbackRetryConfig {
  maxAttempts: number;
  initialDelayMs: number;
  maxDelayMs: number;
  backoffMultiplier: number;
}

export interface CallbackAllowlistEntry {
  domain: string;
  enabled: boolean;
  maxRetries: number;
  addedAt: number;
  updatedAt: number;
}

export interface ScheduledCallback {
  id: string;
  url: string;
  payload: unknown;
  attempt: number;
  nextRetryAt: number;
  createdAt: number;
}

export class CallbackAllowlistService {
  private allowlist: Map<string, CallbackAllowlistEntry> = new Map();
  private pendingRetries: Map<string, ScheduledCallback> = new Map();
  private retryTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly retryConfig: CallbackRetryConfig,
    private readonly logger: Logger,
    private readonly http: AxiosInstance = axios,
  ) {}

  public addToAllowlist(domain: string, maxRetries?: number): void {
    const now = Date.now();
    this.allowlist.set(domain, {
      domain,
      enabled: true,
      maxRetries: maxRetries ?? this.retryConfig.maxAttempts,
      addedAt: this.allowlist.get(domain)?.addedAt ?? now,
      updatedAt: now,
    });
    this.logger.info('Domain added to callback allowlist', { domain });
  }

  public removeFromAllowlist(domain: string): boolean {
    const removed = this.allowlist.delete(domain);
    if (removed) {
      this.logger.info('Domain removed from callback allowlist', { domain });
    }
    return removed;
  }

  public isAllowed(url: string): boolean {
    try {
      const { hostname } = new URL(url);
      const entry = this.allowlist.get(hostname);
      return entry?.enabled ?? false;
    } catch {
      return false;
    }
  }

  public async executeCallback(url: string, payload: unknown, secret?: string): Promise<boolean> {
    if (!this.isAllowed(url)) {
      this.logger.warn('Callback URL not in allowlist', { url });
      return false;
    }

    const callbackId = `cb_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    const scheduledCallback: ScheduledCallback = {
      id: callbackId,
      url,
      payload,
      attempt: 0,
      nextRetryAt: Date.now(),
      createdAt: Date.now(),
    };

    return this.attemptCallback(scheduledCallback, secret);
  }

  private async attemptCallback(callback: ScheduledCallback, secret?: string): Promise<boolean> {
    const { hostname } = new URL(callback.url);
    const allowlistEntry = this.allowlist.get(hostname);
    if (!allowlistEntry) return false;

    const maxAttempts = allowlistEntry.maxRetries;

    while (callback.attempt < maxAttempts) {
      callback.attempt += 1;

      try {
        const body = JSON.stringify(callback.payload);
        const timestamp = Math.floor(Date.now() / 1000);
        const headers: Record<string, string> = {
          'content-type': 'application/json',
          'x-callback-id': callback.id,
          'x-callback-attempt': String(callback.attempt),
          'x-callback-timestamp': String(timestamp),
        };

        if (secret) {
          headers['x-callback-signature'] = this.signPayload(secret, timestamp, body);
        }

        await this.http.post(callback.url, body, { headers, timeout: 10000 });
        this.logger.info('Callback executed successfully', {
          id: callback.id,
          url: callback.url,
          attempt: callback.attempt,
        });
        return true;
      } catch (error: unknown) {
        const status = axios.isAxiosError(error) ? error.response?.status : undefined;
        const retryable = status === undefined || status === 429 || (status >= 500 && status < 600);

        if (!retryable || callback.attempt >= maxAttempts) {
          this.logger.error('Callback execution failed permanently', {
            id: callback.id,
            url: callback.url,
            attempt: callback.attempt,
            status,
          });
          return false;
        }

        const delayMs = Math.min(
          this.retryConfig.initialDelayMs * Math.pow(this.retryConfig.backoffMultiplier, callback.attempt - 1),
          this.retryConfig.maxDelayMs,
        );

        callback.nextRetryAt = Date.now() + delayMs;
        this.pendingRetries.set(callback.id, callback);

        this.logger.warn('Callback failed; scheduling retry', {
          id: callback.id,
          url: callback.url,
          attempt: callback.attempt,
          nextRetryAt: callback.nextRetryAt,
          status,
        });

        await this.sleep(delayMs);
      }
    }

    return false;
  }

  public startRetryProcessor(): void {
    if (this.retryTimer) return;

    this.retryTimer = setInterval(() => {
      this.processScheduledRetries();
    }, 1000);

    this.logger.info('Callback retry processor started');
  }

  public stopRetryProcessor(): void {
    if (this.retryTimer) {
      clearInterval(this.retryTimer);
      this.retryTimer = null;
      this.logger.info('Callback retry processor stopped');
    }
  }

  private async processScheduledRetries(): Promise<void> {
    const now = Date.now();
    const readyCallbacks = Array.from(this.pendingRetries.values()).filter((cb) => cb.nextRetryAt <= now);

    for (const callback of readyCallbacks) {
      this.pendingRetries.delete(callback.id);
      await this.attemptCallback(callback);
    }
  }

  private signPayload(secret: string, timestamp: number, body: string): string {
    return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
  }

  private sleep(delayMs: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, delayMs));
  }

  public getStats() {
    return {
      allowlistSize: this.allowlist.size,
      pendingRetries: this.pendingRetries.size,
      allowedDomains: Array.from(this.allowlist.values()),
    };
  }
}
