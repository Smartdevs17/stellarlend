/**
 * Aggregated pool statistics, materialized once per minute.
 *
 * Aggregating every pool on each request makes the stats endpoint's latency
 * and cost grow with the number of pools and readers. Instead, a refresh
 * computes one snapshot from the injected {@link PoolStatsSource} and readers
 * get that snapshot in O(1). A failed refresh keeps serving the last good
 * snapshot and marks it stale once it is older than `maxAgeMs`, so readers
 * can tell fresh data from a fallback.
 */

import type { Logger, Metrics } from './gracePeriodAlerts';

/** One pool as read from the chain or indexer. Amounts in the asset's base unit. */
export interface PoolSnapshot {
  poolId: string;
  asset: string;
  totalSupplied: number;
  totalBorrowed: number;
  /** Annual supply rate in basis points. */
  supplyApyBps: number;
  /** Annual borrow rate in basis points. */
  borrowApyBps: number;
}

export interface PoolStatsSource {
  listPools(): Promise<readonly PoolSnapshot[]>;
}

export interface AssetPoolStats {
  poolCount: number;
  totalSupplied: number;
  totalBorrowed: number;
  /** `totalBorrowed / totalSupplied`, 0 when nothing is supplied. */
  utilization: number;
  /** Supply-weighted supply APY, in basis points. */
  supplyApyBps: number;
  /** Borrow-weighted borrow APY, in basis points. */
  borrowApyBps: number;
}

export interface AggregatedPoolStats {
  poolCount: number;
  /** Pools rejected as malformed during aggregation. */
  skippedPools: number;
  byAsset: Record<string, AssetPoolStats>;
  /** When this snapshot was computed (ms since epoch). */
  materializedAt: number;
  /** Start of the minute this snapshot belongs to. */
  minute: number;
}

export interface PoolStatsRead {
  stats: AggregatedPoolStats | null;
  ageMs: number | null;
  /** True when there is no snapshot or it is older than `maxAgeMs`. */
  stale: boolean;
}

export interface PoolStatsServiceOptions {
  /** Age after which a snapshot is reported stale. Default 120 000 (two refreshes). */
  maxAgeMs?: number;
  logger?: Logger;
  metrics?: Metrics;
  now?: () => number;
}

export const MINUTE_MS = 60_000;

const noOpLogger: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const noOpMetrics: Metrics = { increment: () => undefined, observe: () => undefined };

function isValidPool(pool: PoolSnapshot | null | undefined): pool is PoolSnapshot {
  return (
    !!pool &&
    typeof pool.poolId === 'string' &&
    pool.poolId.length > 0 &&
    typeof pool.asset === 'string' &&
    pool.asset.length > 0 &&
    [pool.totalSupplied, pool.totalBorrowed, pool.supplyApyBps, pool.borrowApyBps].every(
      (value) => Number.isFinite(value) && value >= 0,
    )
  );
}

/** Pure aggregation of pool snapshots into per-asset totals and weighted rates. */
export function aggregatePoolStats(pools: readonly PoolSnapshot[], now: number): AggregatedPoolStats {
  const sums = new Map<
    string,
    { poolCount: number; supplied: number; borrowed: number; supplyRateWeight: number; borrowRateWeight: number }
  >();
  const seen = new Set<string>();
  let skippedPools = 0;

  for (const pool of pools) {
    // A pool listed twice (e.g. overlapping indexer pages) must count once.
    if (!isValidPool(pool) || seen.has(pool.poolId)) {
      skippedPools += 1;
      continue;
    }
    seen.add(pool.poolId);
    const entry = sums.get(pool.asset) ?? {
      poolCount: 0,
      supplied: 0,
      borrowed: 0,
      supplyRateWeight: 0,
      borrowRateWeight: 0,
    };
    entry.poolCount += 1;
    entry.supplied += pool.totalSupplied;
    entry.borrowed += pool.totalBorrowed;
    entry.supplyRateWeight += pool.supplyApyBps * pool.totalSupplied;
    entry.borrowRateWeight += pool.borrowApyBps * pool.totalBorrowed;
    sums.set(pool.asset, entry);
  }

  const byAsset: Record<string, AssetPoolStats> = {};
  for (const asset of [...sums.keys()].sort()) {
    const entry = sums.get(asset)!;
    byAsset[asset] = {
      poolCount: entry.poolCount,
      totalSupplied: entry.supplied,
      totalBorrowed: entry.borrowed,
      utilization: entry.supplied > 0 ? entry.borrowed / entry.supplied : 0,
      supplyApyBps: entry.supplied > 0 ? Math.round(entry.supplyRateWeight / entry.supplied) : 0,
      borrowApyBps: entry.borrowed > 0 ? Math.round(entry.borrowRateWeight / entry.borrowed) : 0,
    };
  }

  return {
    poolCount: seen.size,
    skippedPools,
    byAsset,
    materializedAt: now,
    minute: Math.floor(now / MINUTE_MS) * MINUTE_MS,
  };
}

export class PoolStatsService {
  private snapshot: AggregatedPoolStats | null = null;
  private inFlight: Promise<AggregatedPoolStats> | null = null;
  private readonly maxAgeMs: number;
  private readonly logger: Logger;
  private readonly metrics: Metrics;
  private readonly now: () => number;

  constructor(
    private readonly source: PoolStatsSource,
    options: PoolStatsServiceOptions = {},
  ) {
    this.maxAgeMs = options.maxAgeMs ?? 2 * MINUTE_MS;
    this.logger = options.logger ?? noOpLogger;
    this.metrics = options.metrics ?? noOpMetrics;
    this.now = options.now ?? Date.now;
  }

  /**
   * Recompute the snapshot. Concurrent callers share one computation. On
   * failure the previous snapshot is kept and the error is rethrown.
   */
  refresh(): Promise<AggregatedPoolStats> {
    if (this.inFlight) return this.inFlight;
    const startedAt = this.now();
    const run = (async () => {
      try {
        const pools = await this.source.listPools();
        const stats = aggregatePoolStats(pools, this.now());
        this.snapshot = stats;
        this.metrics.increment('pool_stats.refresh.success');
        this.metrics.observe('pool_stats.refresh.duration_ms', this.now() - startedAt);
        this.metrics.observe('pool_stats.pools', stats.poolCount);
        if (stats.skippedPools > 0) {
          this.logger.warn('Skipped malformed or duplicate pools during aggregation', {
            skipped: stats.skippedPools,
          });
        }
        return stats;
      } catch (error) {
        this.metrics.increment('pool_stats.refresh.failure');
        this.logger.error('Pool stats refresh failed; serving the previous snapshot', {
          error: error instanceof Error ? error.message : String(error),
          hasSnapshot: this.snapshot !== null,
        });
        throw error;
      }
    })().finally(() => {
      this.inFlight = null;
    });
    this.inFlight = run;
    return run;
  }

  /** The materialized snapshot, without touching the source. */
  get(): PoolStatsRead {
    const snapshot = this.snapshot;
    if (!snapshot) return { stats: null, ageMs: null, stale: true };
    const ageMs = Math.max(0, this.now() - snapshot.materializedAt);
    const stale = ageMs > this.maxAgeMs;
    if (stale) this.metrics.increment('pool_stats.read.stale');
    return { stats: snapshot, ageMs, stale };
  }

  /** The snapshot, computing the first one on demand (cold start). */
  async getOrRefresh(): Promise<PoolStatsRead> {
    if (!this.snapshot) await this.refresh();
    return this.get();
  }
}
