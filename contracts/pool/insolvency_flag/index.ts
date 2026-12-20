/**
 * Insolvency flag with webhook fan-out (issue #1885).
 *
 * A position is insolvent when its debt is greater than its collateral value.
 * At that point liquidation can no longer cover the debt, so the gap is bad
 * debt. `InsolvencyFlagRegistry` keeps one flag per account:
 *
 * - The flag is raised as soon as the position is insolvent.
 * - It is cleared only once collateral covers debt plus a buffer, so a
 *   position hovering at the line does not flap.
 * - Every raise and clear is fanned out to webhook subscribers by
 *   `WebhookFanout`, which signs payloads, retries transient failures, and
 *   keeps one slow or broken subscriber from affecting the others.
 *
 * Subscriber URLs go through the repo's single egress policy
 * (`assertEgressAllowed`): https only, no embedded credentials, and no
 * private, loopback or link-local hosts.
 */
import { createHmac } from 'node:crypto';
import { assertEgressAllowed, EgressDeniedError } from '../../../backend/src/lib/volatility_replay';

export const BPS = 10_000n;
/** i128::MAX, the largest amount the on-chain side can hold. */
export const MAX_AMOUNT = (1n << 127n) - 1n;
export const SIGNATURE_HEADER = 'x-stellarlend-signature';
export const EVENT_ID_HEADER = 'x-stellarlend-event-id';

export type InsolvencyErrorCode = 'INVALID_POSITION' | 'INVALID_SUBSCRIBER' | 'DUPLICATE_SUBSCRIBER';

export class InsolvencyFlagError extends Error {
  constructor(
    public readonly code: InsolvencyErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'InsolvencyFlagError';
  }
}

export interface PositionValuation {
  readonly account: string;
  /** Collateral value after haircuts, in the pool's quote unit. */
  readonly collateralValue: bigint;
  readonly debtValue: bigint;
}

export interface InsolvencyFlag {
  readonly account: string;
  readonly flaggedAt: number;
  /** Debt minus collateral at the last evaluation. Always > 0 while flagged. */
  readonly shortfall: bigint;
}

export type InsolvencyEventType = 'insolvency.flagged' | 'insolvency.cleared';

export interface InsolvencyEvent {
  /** `${account}:${type}:${at}`; stable across retries, so receivers can deduplicate. */
  readonly id: string;
  readonly type: InsolvencyEventType;
  readonly account: string;
  readonly at: number;
  readonly collateralValue: string;
  readonly debtValue: string;
  readonly shortfall: string;
}

export function validatePosition(position: PositionValuation): PositionValuation {
  const amount = (v: unknown): boolean => typeof v === 'bigint' && v >= 0n && v <= MAX_AMOUNT;
  if (!position || typeof position.account !== 'string' || position.account.length === 0) {
    throw new InsolvencyFlagError('INVALID_POSITION', 'account is required');
  }
  if (!amount(position.collateralValue) || !amount(position.debtValue)) {
    throw new InsolvencyFlagError('INVALID_POSITION', 'values must be bigints in 0..=i128::MAX');
  }
  return position;
}

/** Debt not covered by collateral; zero when solvent. */
export function shortfallOf(position: PositionValuation): bigint {
  const gap = position.debtValue - position.collateralValue;
  return gap > 0n ? gap : 0n;
}

export interface InsolvencyRegistryOptions {
  /** Collateral must exceed debt by this much before a flag clears (default 500 = 5%). */
  readonly clearBufferBps?: number;
  /** Receives every raise and clear. Errors are swallowed; use `WebhookFanout.dispatch` for delivery. */
  readonly onEvent?: (event: InsolvencyEvent) => void;
}

export class InsolvencyFlagRegistry {
  private readonly flags = new Map<string, InsolvencyFlag>();
  private readonly clearBufferBps: bigint;

  constructor(private readonly options: InsolvencyRegistryOptions = {}) {
    const buffer = options.clearBufferBps ?? 500;
    if (!Number.isInteger(buffer) || buffer < 0 || buffer > 10_000) {
      throw new RangeError('clearBufferBps must be an integer in 0..=10000');
    }
    this.clearBufferBps = BigInt(buffer);
  }

  get(account: string): InsolvencyFlag | undefined {
    return this.flags.get(account);
  }

  flagged(): InsolvencyFlag[] {
    return [...this.flags.values()];
  }

  /** Re-evaluates one position. Returns the event it caused, if any. */
  evaluate(input: PositionValuation, now: number): InsolvencyEvent | null {
    const position = validatePosition(input);
    const shortfall = shortfallOf(position);
    const current = this.flags.get(position.account);

    if (!current && shortfall > 0n) {
      this.flags.set(position.account, Object.freeze({ account: position.account, flaggedAt: now, shortfall }));
      return this.emit('insolvency.flagged', position, shortfall, now);
    }
    if (current && shortfall > 0n) {
      this.flags.set(position.account, Object.freeze({ ...current, shortfall }));
      return null;
    }
    if (current && position.collateralValue * BPS >= position.debtValue * (BPS + this.clearBufferBps)) {
      this.flags.delete(position.account);
      return this.emit('insolvency.cleared', position, 0n, now);
    }
    return null;
  }

  /**
   * Loads an existing flag without emitting, for backfills and restarts.
   * Returns false when the account is already flagged.
   */
  restore(flag: InsolvencyFlag): boolean {
    if (this.flags.has(flag.account)) return false;
    this.flags.set(flag.account, Object.freeze({ ...flag }));
    return true;
  }

  private emit(type: InsolvencyEventType, p: PositionValuation, shortfall: bigint, at: number): InsolvencyEvent {
    const event: InsolvencyEvent = Object.freeze({
      id: `${p.account}:${type}:${at}`,
      type,
      account: p.account,
      at,
      collateralValue: p.collateralValue.toString(),
      debtValue: p.debtValue.toString(),
      shortfall: shortfall.toString(),
    });
    try {
      this.options.onEvent?.(event);
    } catch {
      // Observability hooks must never change flag state.
    }
    return event;
  }
}

// ---------------------------------------------------------------------------
// Webhook fan-out
// ---------------------------------------------------------------------------

export interface WebhookSubscriber {
  readonly id: string;
  readonly url: string;
  /** HMAC-SHA256 key for the signature header. */
  readonly secret: string;
  /** Event types to receive; all when omitted. */
  readonly events?: readonly InsolvencyEventType[];
}

export interface WebhookRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

/** Sends one request. Resolve with the HTTP status; reject on network failure. */
export type WebhookTransport = (request: WebhookRequest) => Promise<number>;

export interface WebhookDelivery {
  subscriberId: string;
  status: 'delivered' | 'failed' | 'skipped';
  attempts: number;
  httpStatus?: number;
  error?: string;
}

export interface WebhookMetrics {
  increment(name: string, labels?: Readonly<Record<string, string>>): void;
}

export interface WebhookFanoutOptions {
  transport: WebhookTransport;
  /** Attempts per subscriber, including the first (default 3). */
  maxAttempts?: number;
  /** First retry delay in ms; doubles each retry (default 200). */
  baseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  metrics?: WebhookMetrics;
}

export function signPayload(secret: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

/** 429 and 5xx are worth retrying; other 4xx mean the request itself is wrong. */
export function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

export class WebhookFanout {
  private readonly subscribers = new Map<string, WebhookSubscriber>();
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: WebhookFanoutOptions) {
    this.maxAttempts = options.maxAttempts ?? 3;
    this.baseDelayMs = options.baseDelayMs ?? 200;
    if (!Number.isInteger(this.maxAttempts) || this.maxAttempts < 1 || this.maxAttempts > 10) {
      throw new RangeError('maxAttempts must be an integer in 1..=10');
    }
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  subscribe(subscriber: WebhookSubscriber): void {
    if (!subscriber?.id || typeof subscriber.secret !== 'string' || subscriber.secret.length < 16) {
      throw new InsolvencyFlagError('INVALID_SUBSCRIBER', 'subscriber needs an id and a secret of at least 16 chars');
    }
    if (this.subscribers.has(subscriber.id)) {
      throw new InsolvencyFlagError('DUPLICATE_SUBSCRIBER', `subscriber ${subscriber.id} exists`);
    }
    try {
      const host = new URL(subscriber.url).host;
      assertEgressAllowed(subscriber.url, { allowedHosts: [host] });
    } catch (error) {
      const reason = error instanceof EgressDeniedError ? error.reason : 'invalid_url';
      throw new InsolvencyFlagError('INVALID_SUBSCRIBER', `webhook url refused: ${reason}`);
    }
    this.subscribers.set(subscriber.id, Object.freeze({ ...subscriber }));
  }

  unsubscribe(id: string): boolean {
    return this.subscribers.delete(id);
  }

  /** Delivers `event` to every matching subscriber in parallel. Never throws. */
  async dispatch(event: InsolvencyEvent): Promise<WebhookDelivery[]> {
    const body = JSON.stringify(event);
    return Promise.all(
      [...this.subscribers.values()].map((s) =>
        s.events && !s.events.includes(event.type)
          ? Promise.resolve<WebhookDelivery>({ subscriberId: s.id, status: 'skipped', attempts: 0 })
          : this.deliver(s, event, body),
      ),
    );
  }

  private async deliver(s: WebhookSubscriber, event: InsolvencyEvent, body: string): Promise<WebhookDelivery> {
    const request: WebhookRequest = {
      url: s.url,
      headers: {
        'content-type': 'application/json',
        [SIGNATURE_HEADER]: signPayload(s.secret, body),
        [EVENT_ID_HEADER]: event.id,
      },
      body,
    };
    let last: Omit<WebhookDelivery, 'subscriberId' | 'status' | 'attempts'> = {};
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      let retryable: boolean;
      try {
        const httpStatus = await this.options.transport(request);
        if (httpStatus >= 200 && httpStatus < 300) {
          this.count('insolvency_webhook.delivered', s.id, event.type);
          return { subscriberId: s.id, status: 'delivered', attempts: attempt, httpStatus };
        }
        last = { httpStatus, error: `HTTP ${httpStatus}` };
        retryable = isRetryableStatus(httpStatus);
      } catch (error) {
        last = { error: error instanceof Error ? error.message : String(error) };
        retryable = true;
      }
      if (!retryable || attempt === this.maxAttempts) {
        this.count('insolvency_webhook.failed', s.id, event.type);
        return { subscriberId: s.id, status: 'failed', attempts: attempt, ...last };
      }
      this.count('insolvency_webhook.retry', s.id, event.type);
      await this.sleep(this.baseDelayMs * 2 ** (attempt - 1));
    }
    /* istanbul ignore next -- the loop always returns */
    return { subscriberId: s.id, status: 'failed', attempts: this.maxAttempts, ...last };
  }

  private count(name: string, subscriber: string, type: InsolvencyEventType): void {
    try {
      this.options.metrics?.increment(name, { subscriber, type });
    } catch {
      // Metrics must not affect delivery.
    }
  }
}
