/**
 * Bounded LRU + TTL cache for position upgrade events (issue #1939).
 *
 * The cache is keyed by a string and bounded by `maxEntries`. Reads refresh
 * recency (LRU) without extending the entry TTL. Expired entries are removed
 * on read, by `prune`, or when capacity evicts them. Time comes from an
 * injectable clock. Every hit, miss, eviction and write is counted in
 * `getMetrics()` and emitted through the optional `onMetric` hook.
 */

export type PositionUpgradeEventCacheErrorCode =
  | 'INVALID_KEY'
  | 'INVALID_EVENT'
  | 'INVALID_OPTIONS'
  | 'INVALID_TTL'
  | 'INVALID_TIME';

export class PositionUpgradeEventCacheError extends Error {
  constructor(
    public readonly code: PositionUpgradeEventCacheErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'PositionUpgradeEventCacheError';
  }
}

export interface PositionUpgradeEvent {
  readonly id: string;
  readonly positionId: string;
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly occurredAt: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface PositionUpgradeEventCacheOptions {
  /** Maximum number of entries retained; oldest unused entry is evicted. */
  readonly maxEntries?: number;
  /** Default entry lifetime in seconds. */
  readonly ttlSeconds?: number;
  /** Injectable clock returning seconds. */
  readonly nowSeconds?: () => number;
  readonly onMetric?: (metric: PositionUpgradeEventMetric) => void;
}

export type PositionUpgradeEventEvictReason = 'capacity' | 'ttl';

export interface PositionUpgradeEventMetric {
  readonly type: 'hit' | 'miss' | 'evict' | 'set';
  readonly key: string;
  readonly at: number;
  readonly reason?: PositionUpgradeEventEvictReason;
}

export interface PositionUpgradeEventCacheMetrics {
  readonly hits: number;
  readonly misses: number;
  readonly evictions: number;
  readonly sets: number;
  readonly size: number;
  readonly maxEntries: number;
  readonly ttlSeconds: number;
}

interface CacheEntry {
  readonly event: PositionUpgradeEvent;
  readonly expiresAt: number;
}

function isPositiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function isPositiveFinite(value: number): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isNonNegativeSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function validateEvent(event: PositionUpgradeEvent): void {
  if (
    !event ||
    typeof event !== 'object' ||
    typeof event.id !== 'string' ||
    event.id.length === 0 ||
    typeof event.positionId !== 'string' ||
    event.positionId.length === 0 ||
    !isNonNegativeSafeInteger(event.fromVersion) ||
    !isNonNegativeSafeInteger(event.toVersion) ||
    !isNonNegativeSafeInteger(event.occurredAt)
  ) {
    throw new PositionUpgradeEventCacheError(
      'INVALID_EVENT',
      'position upgrade event needs id, positionId, versions and occurredAt',
    );
  }
}

export class PositionUpgradeEventCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly maxEntries: number;
  private readonly ttlSeconds: number;
  private readonly nowSeconds: () => number;
  private readonly onMetric?: (metric: PositionUpgradeEventMetric) => void;
  private readonly counters = {
    hits: 0,
    misses: 0,
    evictions: 0,
    sets: 0,
  };

  constructor(options: PositionUpgradeEventCacheOptions = {}) {
    const maxEntries = options.maxEntries ?? 256;
    const ttlSeconds = options.ttlSeconds ?? 300;
    if (!isPositiveInteger(maxEntries) || !isPositiveFinite(ttlSeconds)) {
      throw new PositionUpgradeEventCacheError(
        'INVALID_OPTIONS',
        'maxEntries must be a positive integer and ttlSeconds must be positive',
      );
    }
    this.maxEntries = maxEntries;
    this.ttlSeconds = ttlSeconds;
    this.nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1_000));
    this.onMetric = options.onMetric;
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string): PositionUpgradeEvent | undefined {
    this.assertKey(key);
    const now = this.now();
    const entry = this.entries.get(key);
    if (!entry) {
      this.counters.misses += 1;
      this.emit({ type: 'miss', key, at: now });
      return undefined;
    }
    if (now >= entry.expiresAt) {
      this.entries.delete(key);
      this.counters.misses += 1;
      this.counters.evictions += 1;
      this.emit({ type: 'miss', key, at: now });
      this.emit({ type: 'evict', key, at: now, reason: 'ttl' });
      return undefined;
    }
    // Refresh recency: Map iteration order is insertion order.
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.counters.hits += 1;
    this.emit({ type: 'hit', key, at: now });
    return entry.event;
  }

  set(
    key: string,
    event: PositionUpgradeEvent,
    ttlSeconds: number = this.ttlSeconds,
  ): PositionUpgradeEvent {
    this.assertKey(key);
    validateEvent(event);
    if (!isPositiveFinite(ttlSeconds)) {
      throw new PositionUpgradeEventCacheError(
        'INVALID_TTL',
        'ttlSeconds must be a positive finite number',
      );
    }
    const now = this.now();
    if (this.entries.has(key)) {
      this.entries.delete(key);
    }
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
      this.counters.evictions += 1;
      this.emit({ type: 'evict', key: oldest, at: now, reason: 'capacity' });
    }
    const stored = Object.freeze({
      ...event,
      ...(event.metadata !== undefined ? { metadata: Object.freeze({ ...event.metadata }) } : {}),
    });
    this.entries.set(key, { event: stored, expiresAt: now + ttlSeconds });
    this.counters.sets += 1;
    this.emit({ type: 'set', key, at: now });
    return stored;
  }

  has(key: string): boolean {
    this.assertKey(key);
    const entry = this.entries.get(key);
    if (!entry) return false;
    const now = this.now();
    if (now >= entry.expiresAt) {
      this.entries.delete(key);
      this.counters.evictions += 1;
      this.emit({ type: 'evict', key, at: now, reason: 'ttl' });
      return false;
    }
    return true;
  }

  delete(key: string): boolean {
    this.assertKey(key);
    return this.entries.delete(key);
  }

  /** Removes all expired entries and returns how many were removed. */
  prune(): number {
    const now = this.now();
    let removed = 0;
    for (const [key, entry] of [...this.entries]) {
      if (now >= entry.expiresAt) {
        this.entries.delete(key);
        this.counters.evictions += 1;
        removed += 1;
        this.emit({ type: 'evict', key, at: now, reason: 'ttl' });
      }
    }
    return removed;
  }

  clear(): void {
    this.entries.clear();
  }

  getMetrics(): PositionUpgradeEventCacheMetrics {
    return Object.freeze({
      hits: this.counters.hits,
      misses: this.counters.misses,
      evictions: this.counters.evictions,
      sets: this.counters.sets,
      size: this.entries.size,
      maxEntries: this.maxEntries,
      ttlSeconds: this.ttlSeconds,
    });
  }

  private assertKey(key: string): void {
    if (typeof key !== 'string' || key.length === 0) {
      throw new PositionUpgradeEventCacheError(
        'INVALID_KEY',
        'cache key must be a non-empty string',
      );
    }
  }

  private now(): number {
    const now = this.nowSeconds();
    if (!isNonNegativeSafeInteger(now)) {
      throw new PositionUpgradeEventCacheError(
        'INVALID_TIME',
        'clock must return a non-negative safe integer',
      );
    }
    return now;
  }

  private emit(metric: PositionUpgradeEventMetric): void {
    try {
      this.onMetric?.(metric);
    } catch {
      // Observability sinks must never change cache behaviour.
    }
  }
}
