/**
 * Cursor-paginated liquidation scan.
 *
 * A scan walks every open position in fixed-size pages using an opaque,
 * source-issued cursor (keyset pagination), instead of loading the whole
 * position set in one call. Memory per scan is bounded by `pageSize`, a slow
 * page only delays the scan instead of timing out a single huge query, and a
 * scan that stops early (page budget, source error) reports the cursor it
 * stopped at so the next run resumes there instead of starting over.
 *
 * The service owns no I/O: positions come from an injected
 * {@link CursorPositionSource} and liquidatable positions are reported to the
 * caller, so it runs unchanged in tests, the API and the worker.
 */

import type { Logger, Metrics, PositionSnapshot } from './gracePeriodAlerts';

/** One page of positions and the cursor for the page after it. */
export interface PositionPage {
  positions: readonly PositionSnapshot[];
  /** Opaque cursor for the next page; `null` once the last page is returned. */
  nextCursor: string | null;
}

/** Source of open positions in a stable order, read one page at a time. */
export interface CursorPositionSource {
  listPositions(request: { cursor: string | null; limit: number }): Promise<PositionPage>;
}

export interface LiquidationCandidate {
  address: string;
  asset: string;
  healthFactor: number;
  collateralValue: number;
  debtValue: number;
}

export type ScanStopReason =
  /** Every page was read. */
  | 'exhausted'
  /** The page budget ran out; resume from `nextCursor`. */
  | 'max_pages'
  /** A page could not be read after retries; resume from `nextCursor`. */
  | 'source_error'
  /** The source returned the cursor it was given, which would loop forever. */
  | 'cursor_stalled';

export interface LiquidationScanOptions {
  /** Positions per page. Default 200, clamped to `[1, MAX_PAGE_SIZE]`. */
  pageSize?: number;
  /** Pages read before the scan yields. Default 10 000. */
  maxPages?: number;
  /** Health factor below which a position is liquidatable. Default 1. */
  threshold?: number;
  /** Cursor to resume from; `null` (default) starts at the first page. */
  startCursor?: string | null;
  /** Extra attempts per page after a failed read. Default 2. */
  maxRetries?: number;
  /**
   * Called for each liquidatable position as it is found. When set, the
   * report keeps only the count, so memory stays bounded by `pageSize`.
   */
  onCandidate?: (candidate: LiquidationCandidate) => void | Promise<void>;
  logger?: Logger;
  metrics?: Metrics;
  now?: () => number;
}

export interface LiquidationScanReport {
  pages: number;
  scanned: number;
  skipped: number;
  candidateCount: number;
  /** Liquidatable positions, unless `onCandidate` consumed them. */
  candidates: LiquidationCandidate[];
  stopReason: ScanStopReason;
  /** `true` when every page was read. */
  complete: boolean;
  /** Where to resume when the scan stopped early; `null` when complete. */
  nextCursor: string | null;
  error?: string;
  startedAt: number;
  finishedAt: number;
}

export const DEFAULT_PAGE_SIZE = 200;
export const MAX_PAGE_SIZE = 1_000;
export const DEFAULT_MAX_PAGES = 10_000;

const noOpLogger: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const noOpMetrics: Metrics = { increment: () => undefined, observe: () => undefined };

function clampPageSize(pageSize: number | undefined): number {
  if (pageSize === undefined || !Number.isFinite(pageSize)) return DEFAULT_PAGE_SIZE;
  return Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(pageSize)));
}

/** Reject malformed snapshots before they are judged. */
export function isScannablePosition(position: PositionSnapshot | null | undefined): position is PositionSnapshot {
  return (
    !!position &&
    typeof position.address === 'string' &&
    position.address.length > 0 &&
    typeof position.asset === 'string' &&
    position.asset.length > 0 &&
    Number.isFinite(position.healthFactor) &&
    position.healthFactor >= 0 &&
    Number.isFinite(position.collateralValue) &&
    position.collateralValue >= 0 &&
    Number.isFinite(position.debtValue) &&
    position.debtValue > 0
  );
}

async function readPage(
  source: CursorPositionSource,
  cursor: string | null,
  limit: number,
  maxRetries: number,
  logger: Logger,
  metrics: Metrics,
): Promise<PositionPage> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return await source.listPositions({ cursor, limit });
    } catch (error) {
      lastError = error;
      metrics.increment('liquidation.scan.page_error');
      logger.warn('Liquidation scan page read failed', {
        cursor,
        attempt: attempt + 1,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  throw lastError;
}

/**
 * Scan open positions page by page and report the liquidatable ones.
 * A failed page read stops the scan with a resumable cursor; it never throws.
 */
export async function scanLiquidations(
  source: CursorPositionSource,
  options: LiquidationScanOptions = {},
): Promise<LiquidationScanReport> {
  const logger = options.logger ?? noOpLogger;
  const metrics = options.metrics ?? noOpMetrics;
  const now = options.now ?? Date.now;
  const pageSize = clampPageSize(options.pageSize);
  const maxPages = Math.max(1, Math.floor(options.maxPages ?? DEFAULT_MAX_PAGES));
  const threshold = options.threshold ?? 1;
  const maxRetries = Math.max(0, Math.floor(options.maxRetries ?? 2));

  const startedAt = now();
  const report: LiquidationScanReport = {
    pages: 0,
    scanned: 0,
    skipped: 0,
    candidateCount: 0,
    candidates: [],
    stopReason: 'exhausted',
    complete: false,
    nextCursor: null,
    startedAt,
    finishedAt: startedAt,
  };

  let cursor: string | null = options.startCursor ?? null;
  for (;;) {
    if (report.pages >= maxPages) {
      report.stopReason = 'max_pages';
      report.nextCursor = cursor;
      break;
    }

    const pageStartedAt = now();
    let page: PositionPage;
    try {
      page = await readPage(source, cursor, pageSize, maxRetries, logger, metrics);
    } catch (error) {
      report.stopReason = 'source_error';
      report.nextCursor = cursor;
      report.error = error instanceof Error ? error.message : String(error);
      logger.error('Liquidation scan stopped: page could not be read', { cursor, error: report.error });
      break;
    }
    metrics.observe('liquidation.scan.page_ms', now() - pageStartedAt);
    report.pages += 1;

    if (page.positions.length > pageSize) {
      logger.warn('Position source returned more rows than requested', {
        requested: pageSize,
        returned: page.positions.length,
      });
    }

    for (const position of page.positions) {
      report.scanned += 1;
      if (!isScannablePosition(position)) {
        report.skipped += 1;
        continue;
      }
      if (position.healthFactor >= threshold) continue;
      const candidate: LiquidationCandidate = {
        address: position.address,
        asset: position.asset,
        healthFactor: position.healthFactor,
        collateralValue: position.collateralValue,
        debtValue: position.debtValue,
      };
      report.candidateCount += 1;
      if (options.onCandidate) {
        await options.onCandidate(candidate);
      } else {
        report.candidates.push(candidate);
      }
    }

    if (page.nextCursor === null) {
      report.stopReason = 'exhausted';
      report.complete = true;
      report.nextCursor = null;
      break;
    }
    if (page.nextCursor === cursor) {
      report.stopReason = 'cursor_stalled';
      report.nextCursor = cursor;
      report.error = 'position source returned the same cursor twice';
      logger.error('Liquidation scan stopped: cursor did not advance', { cursor });
      break;
    }
    cursor = page.nextCursor;
  }

  report.finishedAt = now();
  metrics.increment('liquidation.scan.completed', { stop_reason: report.stopReason });
  metrics.observe('liquidation.scan.duration_ms', report.finishedAt - startedAt);
  metrics.observe('liquidation.scan.pages', report.pages);
  logger.info('Liquidation scan finished', {
    pages: report.pages,
    scanned: report.scanned,
    skipped: report.skipped,
    candidates: report.candidateCount,
    stopReason: report.stopReason,
  });
  return report;
}
