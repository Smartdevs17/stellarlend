/**
 * Backfill of insolvency flags for existing positions (issue #1885).
 *
 * When the flag first ships, positions that are already insolvent need a flag
 * without anyone being paged for history. This migration:
 *
 * - evaluates every position snapshot with the same rule as
 *   `contracts/pool/insolvency_flag`;
 * - restores flags silently, unless `notify` is set;
 * - skips invalid snapshots and reports them instead of aborting.
 *
 * It is idempotent: running it again leaves existing flags untouched.
 */
import {
  InsolvencyFlagError,
  shortfallOf,
  validatePosition,
  type InsolvencyEvent,
  type InsolvencyFlagRegistry,
  type PositionValuation,
} from '../pool/insolvency_flag';

export interface InsolvencyBackfillOptions {
  now: number;
  /** Emit `insolvency.flagged` events for backfilled flags (default false). */
  notify?: boolean;
}

export interface InsolvencyBackfillReport {
  scanned: number;
  flagged: number;
  alreadyFlagged: number;
  solvent: number;
  invalid: Array<{ index: number; account?: string; reason: string }>;
  /** Events produced when `notify` is true; dispatch them with `WebhookFanout`. */
  events: InsolvencyEvent[];
}

export function backfillInsolvencyFlags(
  positions: Iterable<PositionValuation>,
  registry: InsolvencyFlagRegistry,
  options: InsolvencyBackfillOptions,
): InsolvencyBackfillReport {
  if (!Number.isSafeInteger(options.now) || options.now < 0) throw new RangeError('now must be Unix seconds');
  const report: InsolvencyBackfillReport = { scanned: 0, flagged: 0, alreadyFlagged: 0, solvent: 0, invalid: [], events: [] };
  const seen = new Set<string>();
  let index = -1;

  for (const raw of positions) {
    index += 1;
    report.scanned += 1;
    let position: PositionValuation;
    try {
      position = validatePosition(raw);
    } catch (error) {
      const reason = error instanceof InsolvencyFlagError ? error.message : String(error);
      report.invalid.push({ index, account: typeof raw?.account === 'string' ? raw.account : undefined, reason });
      continue;
    }
    if (seen.has(position.account)) {
      report.invalid.push({ index, account: position.account, reason: 'duplicate account in snapshot' });
      continue;
    }
    seen.add(position.account);

    if (registry.get(position.account)) {
      report.alreadyFlagged += 1;
      continue;
    }
    const shortfall = shortfallOf(position);
    if (shortfall === 0n) {
      report.solvent += 1;
      continue;
    }
    if (options.notify) {
      const event = registry.evaluate(position, options.now);
      if (event) report.events.push(event);
    } else {
      registry.restore({ account: position.account, flaggedAt: options.now, shortfall });
    }
    report.flagged += 1;
  }
  return report;
}
