/**
 * Per-minute materialization of aggregated pool stats.
 *
 * Refreshes are aligned to minute boundaries so every snapshot belongs to one
 * wall-clock minute, overlapping ticks share a single refresh, and a failed
 * refresh is logged and retried on the next tick while readers keep the last
 * good snapshot.
 */

import type { Logger } from '../../../backend/src/services/gracePeriodAlerts';
import {
  MINUTE_MS,
  type AggregatedPoolStats,
  type PoolStatsService,
} from '../../../backend/src/services/poolStats';

export interface PoolStatsRefreshOptions {
  /** Default one minute. Must be at least 1000ms. */
  intervalMs?: number;
  /** Wait for the next interval boundary before the first scheduled tick. Default true. */
  alignToInterval?: boolean;
  /** Run one refresh immediately so a cold start has data. Default true. */
  refreshOnStart?: boolean;
  logger?: Logger;
  now?: () => number;
  onRefresh?: (stats: AggregatedPoolStats) => void;
  onError?: (error: unknown) => void;
}

export interface PoolStatsRefreshScheduler {
  /** Run a refresh now; resolves to `null` when it fails. */
  runOnce(): Promise<AggregatedPoolStats | null>;
  stop(): void;
}

const noOpLogger: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

const unref = (timer: unknown) => {
  const maybe = timer as { unref?: () => void };
  if (typeof maybe.unref === 'function') maybe.unref();
};

/** Milliseconds until the next multiple of `intervalMs` after `now`. */
export function delayToNextBoundary(now: number, intervalMs: number): number {
  const remainder = now % intervalMs;
  return remainder === 0 ? intervalMs : intervalMs - remainder;
}

export function startPoolStatsRefresh(
  service: Pick<PoolStatsService, 'refresh'>,
  options: PoolStatsRefreshOptions = {},
): PoolStatsRefreshScheduler {
  const intervalMs = options.intervalMs ?? MINUTE_MS;
  if (intervalMs < 1_000) {
    throw new RangeError('intervalMs must be at least 1000');
  }
  const logger = options.logger ?? noOpLogger;
  const now = options.now ?? Date.now;

  const runOnce = async (): Promise<AggregatedPoolStats | null> => {
    try {
      const stats = await service.refresh();
      options.onRefresh?.(stats);
      return stats;
    } catch (error) {
      logger.warn('Scheduled pool stats refresh failed; will retry next tick', {
        error: error instanceof Error ? error.message : String(error),
      });
      options.onError?.(error);
      return null;
    }
  };

  let stopped = false;
  let interval: ReturnType<typeof setInterval> | null = null;
  const startInterval = () => {
    if (stopped) return;
    void runOnce();
    interval = setInterval(() => void runOnce(), intervalMs);
    unref(interval);
  };

  if (options.refreshOnStart ?? true) void runOnce();

  let alignTimer: ReturnType<typeof setTimeout> | null = null;
  if (options.alignToInterval ?? true) {
    alignTimer = setTimeout(startInterval, delayToNextBoundary(now(), intervalMs));
    unref(alignTimer);
  } else {
    interval = setInterval(() => void runOnce(), intervalMs);
    unref(interval);
  }

  return {
    runOnce,
    stop: () => {
      stopped = true;
      if (alignTimer) clearTimeout(alignTimer);
      if (interval) clearInterval(interval);
    },
  };
}
