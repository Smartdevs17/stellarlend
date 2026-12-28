/**
 * Scheduled liquidation sweep over cursor-paginated positions.
 *
 * Each run reads positions page by page through `scanLiquidations` and hands
 * every liquidatable position to an injected handler as soon as it is found,
 * so no run holds the full position set in memory. A run that stops early
 * (page budget reached, source error) records its cursor, and the next run
 * resumes from it instead of re-reading pages it already covered.
 */

import type { Logger, Metrics } from '../../../backend/src/services/gracePeriodAlerts';
import {
  scanLiquidations,
  type CursorPositionSource,
  type LiquidationCandidate,
  type LiquidationScanReport,
} from '../../../backend/src/services/liquidationScan';

export interface LiquidationHandler {
  handle(candidate: LiquidationCandidate): Promise<void>;
}

export interface SweepOptions {
  pageSize?: number;
  /** Pages per run; a larger set is finished over several runs. Default 50. */
  maxPagesPerRun?: number;
  threshold?: number;
  logger?: Logger;
  metrics?: Metrics;
  now?: () => number;
}

export interface SweepReport extends LiquidationScanReport {
  /** Cursor this run started from (`null` for the start of a full pass). */
  resumedFrom: string | null;
  handled: number;
  handlerErrors: number;
}

export interface SweepSchedulerOptions extends SweepOptions {
  /** Default 60s. Timers are unref'd so they never hold a process open. */
  intervalMs?: number;
  onReport?: (report: SweepReport) => void;
}

export interface LiquidationSweepScheduler {
  runOnce(): Promise<SweepReport>;
  stop(): void;
}

const noOpLogger: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

/**
 * Create a sweeper that remembers where an unfinished pass stopped.
 * Handler errors are counted and logged; they never stop the sweep.
 */
export function createLiquidationSweep(
  source: CursorPositionSource,
  handler: LiquidationHandler,
  options: SweepOptions = {},
): { run(): Promise<SweepReport>; resumeCursor(): string | null } {
  const logger = options.logger ?? noOpLogger;
  let resumeCursor: string | null = null;

  const run = async (): Promise<SweepReport> => {
    const resumedFrom = resumeCursor;
    let handled = 0;
    let handlerErrors = 0;
    const report = await scanLiquidations(source, {
      pageSize: options.pageSize,
      maxPages: options.maxPagesPerRun ?? 50,
      threshold: options.threshold,
      startCursor: resumedFrom,
      logger: options.logger,
      metrics: options.metrics,
      now: options.now,
      onCandidate: async (candidate) => {
        try {
          await handler.handle(candidate);
          handled += 1;
        } catch (error) {
          handlerErrors += 1;
          options.metrics?.increment('liquidation.sweep.handler_error');
          logger.error('Liquidation handler failed', {
            address: candidate.address,
            asset: candidate.asset,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      },
    });
    // A finished pass starts the next run from the beginning; an unfinished
    // one (budget, source error, stalled cursor) resumes where it stopped.
    resumeCursor = report.complete ? null : report.nextCursor;
    return { ...report, resumedFrom, handled, handlerErrors };
  };

  return { run, resumeCursor: () => resumeCursor };
}

/** Start an idempotent, self-unref'ing sweep loop. Overlapping ticks share one run. */
export function startLiquidationSweep(
  source: CursorPositionSource,
  handler: LiquidationHandler,
  options: SweepSchedulerOptions = {},
): LiquidationSweepScheduler {
  const intervalMs = options.intervalMs ?? 60_000;
  if (intervalMs < 1_000) {
    throw new RangeError('intervalMs must be at least 1000');
  }
  const sweep = createLiquidationSweep(source, handler, options);

  let inFlight: Promise<SweepReport> | null = null;
  const runOnce = (): Promise<SweepReport> => {
    if (inFlight !== null) return inFlight;
    const pending = sweep
      .run()
      .then((report) => {
        options.onReport?.(report);
        return report;
      })
      .finally(() => {
        inFlight = null;
      });
    inFlight = pending;
    return pending;
  };

  void runOnce();
  const timer = setInterval(() => void runOnce(), intervalMs);
  const maybeTimer = timer as { unref?: () => void };
  if (typeof maybeTimer.unref === 'function') maybeTimer.unref();

  return { runOnce, stop: () => clearInterval(timer) };
}
