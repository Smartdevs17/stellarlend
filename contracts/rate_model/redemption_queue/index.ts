import { createHash } from 'node:crypto';

export const REDEMPTION_QUEUE_VERSION = 1;
export const DEFAULT_MAX_DELIVERY_ATTEMPTS = 3;
const IDENTIFIER = /^[A-Za-z0-9:_.-]{1,128}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9:_./-]{8,128}$/;

export type RedemptionStatus = 'queued' | 'processing' | 'delivered' | 'failed' | 'cancelled';
export type RedemptionErrorCode =
  | 'INVALID_REQUEST' | 'INVALID_POLICY' | 'INVALID_CLOCK' | 'IDEMPOTENCY_CONFLICT'
  | 'NOT_FOUND' | 'NOT_UNLOCKED' | 'ALREADY_CANCELLED'
  | 'ALREADY_PROCESSING' | 'ATTEMPTS_EXHAUSTED' | 'NO_DELIVERY_HANDLER'
  | 'DELIVERY_FAILED' | 'INVALID_RECEIPT' | 'UNAUTHORIZED';

export class RedemptionQueueError extends Error {
  constructor(readonly code: RedemptionErrorCode, message: string, readonly cause?: unknown) {
    super(message);
    this.name = 'RedemptionQueueError';
  }
}

export interface RedemptionRequest {
  readonly userAddress: string;
  readonly assetAddress: string;
  /** Positive integer amount in the asset's smallest unit. */
  readonly amount: bigint;
  readonly cooldownSeconds: number;
  /** Stable caller-generated key. Reuse it when retrying the same request. */
  readonly idempotencyKey: string;
}

export interface RedemptionItem {
  readonly id: string;
  readonly userAddress: string;
  readonly assetAddress: string;
  readonly amount: string;
  readonly idempotencyKey: string;
  readonly requestedAtMs: number;
  readonly unlockAtMs: number;
  readonly status: RedemptionStatus;
  readonly attempts: number;
  readonly deliveryKey: string;
  readonly receipt?: string;
  readonly lastError?: string;
  readonly deliveredAtMs?: number;
}

export interface RedemptionDeliveryInput extends RedemptionItem {}

export interface RedemptionQueueEvent {
  readonly type: 'enqueued' | 'deduplicated' | 'delivery_started' | 'delivered'
    | 'delivery_failed' | 'cancelled' | 'rejected';
  readonly redemptionId?: string;
  readonly userAddress?: string;
  readonly atMs: number;
  readonly attempt?: number;
  readonly code?: RedemptionErrorCode;
}

export interface RedemptionQueueBindings {
  readonly nowMs?: () => number;
  /**
   * The receiver MUST persist/deduplicate deliveryKey atomically with its
   * side effect. The same key is supplied on every retry.
   */
  readonly deliver?: (item: RedemptionDeliveryInput, deliveryKey: string) => Promise<string>;
  readonly onEvent?: (event: RedemptionQueueEvent) => void;
}

export interface RedemptionQueuePolicy {
  readonly maxDeliveryAttempts: number;
  readonly maxCooldownSeconds: number;
}

export const DEFAULT_REDEMPTION_QUEUE_POLICY: RedemptionQueuePolicy = Object.freeze({
  maxDeliveryAttempts: DEFAULT_MAX_DELIVERY_ATTEMPTS,
  maxCooldownSeconds: 365 * 24 * 60 * 60,
});

function fail(code: RedemptionErrorCode, message: string): never {
  throw new RedemptionQueueError(code, message);
}

function safeNow(clock: () => number): number {
  let value: number;
  try { value = clock(); } catch (error) {
    throw new RedemptionQueueError('INVALID_CLOCK', 'clock failed', error);
  }
  if (!Number.isSafeInteger(value) || value < 0) fail('INVALID_CLOCK', 'clock must return a non-negative safe integer');
  return value;
}

function snapshot(item: RedemptionItem): RedemptionItem {
  return Object.freeze({ ...item });
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function requestFingerprint(request: RedemptionRequest): string {
  return digest(JSON.stringify([
    'stellarlend:redemption-request:v1',
    request.userAddress,
    request.assetAddress,
    request.amount.toString(),
    request.cooldownSeconds,
  ]));
}

interface MutableItem {
  id: string;
  userAddress: string;
  assetAddress: string;
  amount: string;
  idempotencyKey: string;
  requestedAtMs: number;
  unlockAtMs: number;
  status: RedemptionStatus;
  attempts: number;
  deliveryKey: string;
  receipt?: string;
  lastError?: string;
  deliveredAtMs?: number;
}

/**
 * In-memory redemption state machine. Production deployments should keep this
 * service behind a single-writer/persistent store and make the delivery
 * receiver idempotent using the stable deliveryKey passed to its binding.
 */
export class RedemptionQueueService {
  private readonly items = new Map<string, MutableItem>();
  private readonly idempotency = new Map<string, { id: string; fingerprint: string }>();
  private readonly inFlight = new Map<string, Promise<RedemptionItem>>();
  private readonly policy: RedemptionQueuePolicy;
  private readonly nowMs: () => number;
  private readonly deliverBinding?: RedemptionQueueBindings['deliver'];
  private readonly onEvent?: RedemptionQueueBindings['onEvent'];

  constructor(policy: Partial<RedemptionQueuePolicy> = {}, bindings: RedemptionQueueBindings = {}) {
    const normalized = { ...DEFAULT_REDEMPTION_QUEUE_POLICY, ...policy };
    if (!Number.isSafeInteger(normalized.maxDeliveryAttempts) || normalized.maxDeliveryAttempts < 1
      || !Number.isSafeInteger(normalized.maxCooldownSeconds) || normalized.maxCooldownSeconds < 0) {
      fail('INVALID_POLICY', 'delivery attempts must be >= 1 and cooldown must be >= 0');
    }
    if (bindings.nowMs !== undefined && typeof bindings.nowMs !== 'function') fail('INVALID_POLICY', 'nowMs must be a function');
    if (bindings.deliver !== undefined && typeof bindings.deliver !== 'function') fail('INVALID_POLICY', 'deliver must be a function');
    if (bindings.onEvent !== undefined && typeof bindings.onEvent !== 'function') fail('INVALID_POLICY', 'onEvent must be a function');
    this.policy = Object.freeze(normalized);
    this.nowMs = bindings.nowMs ?? Date.now;
    this.deliverBinding = bindings.deliver;
    this.onEvent = bindings.onEvent;
  }

  enqueue(request: RedemptionRequest): RedemptionItem {
    try {
      if (!request || typeof request !== 'object' || typeof request.amount !== 'bigint' || request.amount <= 0n
        || !IDENTIFIER.test(String(request.userAddress ?? ''))
        || !IDENTIFIER.test(String(request.assetAddress ?? ''))
        || !IDEMPOTENCY_KEY.test(String(request.idempotencyKey ?? ''))
        || !Number.isSafeInteger(request.cooldownSeconds) || request.cooldownSeconds < 0
        || request.cooldownSeconds > this.policy.maxCooldownSeconds) {
        fail('INVALID_REQUEST', 'request requires valid addresses, a positive bigint amount, a bounded cooldown and an 8-128 character idempotency key');
      }
      const now = safeNow(this.nowMs);
      const scope = digest(JSON.stringify([request.userAddress, request.idempotencyKey]));
      const fingerprint = requestFingerprint(request);
      const prior = this.idempotency.get(scope);
      if (prior) {
        if (prior.fingerprint !== fingerprint) fail('IDEMPOTENCY_CONFLICT', 'idempotency key was already used with a different redemption payload');
        const existing = this.items.get(prior.id);
        if (!existing) fail('INVALID_REQUEST', 'idempotency index is inconsistent');
        this.emit({ type: 'deduplicated', redemptionId: existing.id, userAddress: existing.userAddress, atMs: now });
        return snapshot(existing);
      }

      const id = digest(JSON.stringify(['stellarlend:redemption:v1', scope, fingerprint]));
      const item: MutableItem = {
        id,
        userAddress: request.userAddress,
        assetAddress: request.assetAddress,
        amount: request.amount.toString(),
        idempotencyKey: request.idempotencyKey,
        requestedAtMs: now,
        unlockAtMs: now + request.cooldownSeconds * 1_000,
        status: 'queued',
        attempts: 0,
        deliveryKey: `stellarlend:redemption:v1:${id}`,
      };
      if (!Number.isSafeInteger(item.unlockAtMs)) fail('INVALID_REQUEST', 'unlock timestamp exceeds safe integer range');
      this.items.set(id, item);
      this.idempotency.set(scope, { id, fingerprint });
      this.emit({ type: 'enqueued', redemptionId: id, userAddress: item.userAddress, atMs: now });
      return snapshot(item);
    } catch (error) {
      this.rejected(error);
      throw error;
    }
  }

  async deliver(id: string): Promise<RedemptionItem> {
    const existingFlight = this.inFlight.get(id);
    if (existingFlight) return existingFlight;
    const item = this.requireItem(id);
    if (item.status === 'delivered') return snapshot(item);
    if (item.status === 'cancelled') fail('ALREADY_CANCELLED', 'cancelled redemption cannot be delivered');
    if (item.status === 'processing') fail('ALREADY_PROCESSING', 'redemption is already processing');
    const startedAtMs = safeNow(this.nowMs);
    if (startedAtMs < item.unlockAtMs) fail('NOT_UNLOCKED', 'redemption cooldown has not elapsed');
    if (item.attempts >= this.policy.maxDeliveryAttempts) fail('ATTEMPTS_EXHAUSTED', 'maximum delivery attempts reached');
    if (!this.deliverBinding) fail('NO_DELIVERY_HANDLER', 'no redemption delivery handler is configured');

    item.status = 'processing';
    item.attempts += 1;
    this.emit({ type: 'delivery_started', redemptionId: id, userAddress: item.userAddress, atMs: startedAtMs, attempt: item.attempts });
    const pending = this.performDelivery(item, startedAtMs);
    this.inFlight.set(id, pending);
    try { return await pending; } finally { this.inFlight.delete(id); }
  }

  private async performDelivery(item: MutableItem, startedAtMs: number): Promise<RedemptionItem> {
    try {
      const receipt = await this.deliverBinding!(snapshot(item), item.deliveryKey);
      if (typeof receipt !== 'string' || receipt.trim().length === 0 || receipt.length > 512) {
        throw new RedemptionQueueError('INVALID_RECEIPT', 'delivery handler must return a non-empty receipt of at most 512 characters');
      }
      item.status = 'delivered';
      item.receipt = receipt;
      item.deliveredAtMs = (() => { try { return safeNow(this.nowMs); } catch { return startedAtMs; } })();
      item.lastError = undefined;
      this.emit({ type: 'delivered', redemptionId: item.id, userAddress: item.userAddress, atMs: item.deliveredAtMs, attempt: item.attempts });
      return snapshot(item);
    } catch (error) {
      item.status = 'failed';
      item.lastError = error instanceof Error ? error.message : String(error);
      const code = error instanceof RedemptionQueueError ? error.code : 'DELIVERY_FAILED';
      this.emit({ type: 'delivery_failed', redemptionId: item.id, userAddress: item.userAddress, atMs: (() => { try { return safeNow(this.nowMs); } catch { return startedAtMs; } })(), attempt: item.attempts, code });
      throw error instanceof RedemptionQueueError ? error : new RedemptionQueueError('DELIVERY_FAILED', 'redemption delivery failed', error);
    }
  }

  retry(id: string): Promise<RedemptionItem> {
    const item = this.requireItem(id);
    if (item.status !== 'failed') fail('INVALID_REQUEST', 'only failed redemptions can be retried');
    return this.deliver(id);
  }

  cancel(id: string): boolean {
    const item = this.requireItem(id);
    if (item.status === 'cancelled') return false;
    if (item.status !== 'queued' && item.status !== 'failed') fail('ALREADY_PROCESSING', 'only queued or failed redemptions can be cancelled');
    item.status = 'cancelled';
    this.emit({ type: 'cancelled', redemptionId: id, userAddress: item.userAddress, atMs: safeNow(this.nowMs) });
    return true;
  }

  get(id: string): RedemptionItem | undefined {
    const item = this.items.get(id);
    return item ? snapshot(item) : undefined;
  }

  list(userAddress?: string): readonly RedemptionItem[] {
    return Object.freeze([...this.items.values()]
      .filter((item) => userAddress === undefined || item.userAddress === userAddress)
      .sort((a, b) => a.requestedAtMs - b.requestedAtMs || a.id.localeCompare(b.id))
      .map(snapshot));
  }

  getMetrics(): Readonly<Record<RedemptionStatus, number>> {
    const counts: Record<RedemptionStatus, number> = { queued: 0, processing: 0, delivered: 0, failed: 0, cancelled: 0 };
    for (const item of this.items.values()) counts[item.status] += 1;
    return Object.freeze(counts);
  }

  private requireItem(id: string): MutableItem {
    const item = this.items.get(id);
    if (!item) fail('NOT_FOUND', `redemption ${String(id)} was not found`);
    return item;
  }

  private emit(event: RedemptionQueueEvent): void {
    try { this.onEvent?.(Object.freeze(event)); } catch { /* observers cannot change queue state */ }
  }

  private rejected(error: unknown): void {
    this.emit({
      type: 'rejected',
      atMs: (() => { try { return safeNow(this.nowMs); } catch { return 0; } })(),
      code: error instanceof RedemptionQueueError ? error.code : 'INVALID_REQUEST',
    });
  }
}
