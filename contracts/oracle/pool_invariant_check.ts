/**
 * Issue #1995 — automated pool invariant check with pre-push validation.
 *
 * Checks lending-pool snapshots (accounting totals, indices, risk parameters
 * and oracle prices) against the invariants the contracts must preserve.
 * Snapshots are JSON files; the committed set under
 * `contracts/risk/pool_invariant_check/snapshots/` is checked on every
 * `git push` by `.husky/pre-push`.
 *
 *   node --experimental-strip-types contracts/oracle/pool_invariant_check.ts [file|dir ...] [--json]
 *
 * With no paths the committed snapshot directory is checked. The exit code is 1
 * when any invariant is violated (warnings never fail the run).
 *
 * Documentation: contracts/risk/pool_invariant_check/README.md
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const RAY = 10n ** 27n;
export const BPS = 10_000n;
export const DEFAULT_MAX_PRICE_AGE_SECONDS = 300;
export const MAX_FUTURE_SKEW_SECONDS = 30;
const USD_DECIMALS = 18n;

export const DEFAULT_SNAPSHOT_DIR = fileURLToPath(
  new URL('../risk/pool_invariant_check/snapshots', import.meta.url),
);

export interface PriceSnapshot {
  value: string;
  decimals: number;
  timestamp: number;
}

export interface AssetSnapshot {
  asset: string;
  decimals: number;
  totalSupplied: string;
  totalBorrowed: string;
  cash: string;
  reserves: string;
  supplyIndex: string;
  borrowIndex: string;
  utilizationBps: number;
  collateralFactorBps: number;
  liquidationThresholdBps: number;
  price: PriceSnapshot;
}

export interface PositionSnapshot {
  id: string;
  owner: string;
  supplied: Record<string, string>;
  borrowed: Record<string, string>;
}

export interface PoolSnapshot {
  pool: string;
  timestamp: number;
  maxPriceAgeSeconds?: number;
  assets: AssetSnapshot[];
  positions: PositionSnapshot[];
}

export type InvariantCode =
  | 'schema'
  | 'amounts.non_negative'
  | 'liquidity.borrow_le_supply'
  | 'liquidity.cash_balance'
  | 'accounting.supplied_sum'
  | 'accounting.borrowed_sum'
  | 'utilization.matches'
  | 'index.floor'
  | 'index.borrow_ge_supply'
  | 'index.monotonic'
  | 'risk.params'
  | 'oracle.price_positive'
  | 'oracle.price_stale'
  | 'oracle.price_future'
  | 'oracle.unknown_asset'
  | 'solvency.bad_debt'
  | 'solvency.liquidatable';

export interface Violation {
  code: InvariantCode;
  severity: 'error' | 'warning';
  pool: string;
  subject: string;
  message: string;
}

export interface CheckReport {
  ok: boolean;
  snapshots: number;
  errors: Violation[];
  warnings: Violation[];
  /** Count per invariant code; export these as metrics. */
  byCode: Partial<Record<InvariantCode, number>>;
}

export interface Logger {
  info(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

const INTEGER = /^(0|[1-9][0-9]*)$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBps(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 10_000;
}

/** Normalise an amount to 18-decimal USD using its oracle price. */
export function usdValue(amount: bigint, assetDecimals: number, price: PriceSnapshot): bigint {
  const scale = 10n ** BigInt(assetDecimals + price.decimals);
  return (amount * BigInt(price.value) * 10n ** USD_DECIMALS) / scale;
}

function formatUsd(value: bigint): string {
  const whole = value / 10n ** USD_DECIMALS;
  const cents = (value % 10n ** USD_DECIMALS) / 10n ** (USD_DECIMALS - 2n);
  return `$${whole}.${cents.toString().padStart(2, '0')}`;
}

class Collector {
  readonly errors: Violation[] = [];
  readonly warnings: Violation[] = [];
  readonly byCode: Partial<Record<InvariantCode, number>> = {};

  private readonly pool: string;

  constructor(pool: string) {
    this.pool = pool;
  }

  add(code: InvariantCode, subject: string, message: string, severity: 'error' | 'warning' = 'error'): void {
    (severity === 'error' ? this.errors : this.warnings).push({ code, severity, pool: this.pool, subject, message });
    this.byCode[code] = (this.byCode[code] ?? 0) + 1;
  }
}

/** Parse an amount field, recording a violation when it is not a non-negative integer. */
function amount(c: Collector, subject: string, field: string, raw: unknown): bigint | null {
  if (typeof raw !== 'string' || !INTEGER.test(raw)) {
    c.add('amounts.non_negative', subject, `${field} must be a non-negative integer string, got ${JSON.stringify(raw)}`);
    return null;
  }
  return BigInt(raw);
}

function schemaErrors(input: unknown): string[] {
  if (!isRecord(input)) return ['snapshot must be a JSON object'];
  const problems: string[] = [];
  if (typeof input.pool !== 'string' || input.pool.length === 0) problems.push('pool must be a non-empty string');
  if (!Number.isInteger(input.timestamp) || (input.timestamp as number) <= 0) problems.push('timestamp must be a positive integer');
  if (input.maxPriceAgeSeconds !== undefined && (!Number.isInteger(input.maxPriceAgeSeconds) || (input.maxPriceAgeSeconds as number) <= 0)) {
    problems.push('maxPriceAgeSeconds must be a positive integer');
  }
  if (!Array.isArray(input.assets) || input.assets.length === 0) {
    problems.push('assets must be a non-empty array');
  } else {
    input.assets.forEach((a, i) => {
      if (!isRecord(a) || typeof a.asset !== 'string' || !a.asset) problems.push(`assets[${i}].asset is required`);
      else {
        if (!Number.isInteger(a.decimals) || (a.decimals as number) < 0 || (a.decimals as number) > 18) problems.push(`${a.asset}: decimals must be 0..18`);
        if (!isRecord(a.price) || !Number.isInteger(a.price.decimals) || (a.price.decimals as number) < 0 || (a.price.decimals as number) > 18 || !Number.isInteger(a.price.timestamp)) {
          problems.push(`${a.asset}: price needs value, decimals (0..18) and timestamp`);
        }
        for (const key of ['utilizationBps', 'collateralFactorBps', 'liquidationThresholdBps']) {
          if (!isBps(a[key])) problems.push(`${a.asset}: ${key} must be an integer in 0..10000`);
        }
      }
    });
  }
  if (!Array.isArray(input.positions)) {
    problems.push('positions must be an array');
  } else {
    input.positions.forEach((p, i) => {
      if (!isRecord(p) || typeof p.id !== 'string' || !isRecord(p.supplied) || !isRecord(p.borrowed)) {
        problems.push(`positions[${i}] needs id, supplied and borrowed`);
      }
    });
  }
  return problems;
}

/** Check one snapshot in isolation. */
export function checkSnapshot(input: unknown): CheckReport {
  const pool = isRecord(input) && typeof input.pool === 'string' ? input.pool : '<unknown>';
  const c = new Collector(pool);
  const problems = schemaErrors(input);
  if (problems.length > 0) {
    for (const problem of problems) c.add('schema', pool, problem);
    return finish(c, 1);
  }
  const snapshot = input as PoolSnapshot;
  const maxAge = snapshot.maxPriceAgeSeconds ?? DEFAULT_MAX_PRICE_AGE_SECONDS;
  const assets = new Map<string, AssetSnapshot>();
  const suppliedSums = new Map<string, bigint>();
  const borrowedSums = new Map<string, bigint>();

  for (const a of snapshot.assets) {
    assets.set(a.asset, a);
    suppliedSums.set(a.asset, 0n);
    borrowedSums.set(a.asset, 0n);
    const supplied = amount(c, a.asset, 'totalSupplied', a.totalSupplied);
    const borrowed = amount(c, a.asset, 'totalBorrowed', a.totalBorrowed);
    const cash = amount(c, a.asset, 'cash', a.cash);
    const reserves = amount(c, a.asset, 'reserves', a.reserves);
    const supplyIndex = amount(c, a.asset, 'supplyIndex', a.supplyIndex);
    const borrowIndex = amount(c, a.asset, 'borrowIndex', a.borrowIndex);
    const price = amount(c, a.asset, 'price.value', a.price.value);

    if (supplied !== null && borrowed !== null) {
      if (borrowed > supplied) {
        c.add('liquidity.borrow_le_supply', a.asset, `totalBorrowed ${borrowed} exceeds totalSupplied ${supplied}`);
      }
      const expectedUtil = supplied === 0n ? 0n : (borrowed * BPS) / supplied;
      if (BigInt(a.utilizationBps) !== expectedUtil) {
        c.add('utilization.matches', a.asset, `utilizationBps is ${a.utilizationBps}, totals imply ${expectedUtil}`);
      }
      if (cash !== null && reserves !== null && cash !== supplied - borrowed + reserves) {
        c.add(
          'liquidity.cash_balance',
          a.asset,
          `cash ${cash} != totalSupplied - totalBorrowed + reserves (${supplied - borrowed + reserves})`,
        );
      }
    }
    for (const [name, index] of [['supplyIndex', supplyIndex], ['borrowIndex', borrowIndex]] as const) {
      if (index !== null && index < RAY) c.add('index.floor', a.asset, `${name} ${index} is below 1 RAY (1e27)`);
    }
    if (supplyIndex !== null && borrowIndex !== null && borrowIndex < supplyIndex) {
      c.add('index.borrow_ge_supply', a.asset, 'borrowIndex is below supplyIndex; lenders would earn more than borrowers pay');
    }
    if (a.collateralFactorBps > a.liquidationThresholdBps) {
      c.add('risk.params', a.asset, `collateralFactorBps ${a.collateralFactorBps} exceeds liquidationThresholdBps ${a.liquidationThresholdBps}`);
    }
    if (price !== null && price === 0n) c.add('oracle.price_positive', a.asset, 'price must be positive');
    const age = snapshot.timestamp - a.price.timestamp;
    if (age > maxAge) c.add('oracle.price_stale', a.asset, `price is ${age}s old at snapshot time (limit ${maxAge}s)`);
    if (-age > MAX_FUTURE_SKEW_SECONDS) c.add('oracle.price_future', a.asset, `price timestamp is ${-age}s after the snapshot`);
  }

  for (const p of snapshot.positions) {
    let collateralUsd = 0n;
    let weightedUsd = 0n;
    let debtUsd = 0n;
    let priced = true;
    for (const [side, book, sums] of [['supplied', p.supplied, suppliedSums], ['borrowed', p.borrowed, borrowedSums]] as const) {
      for (const [assetCode, raw] of Object.entries(book)) {
        const value = amount(c, `position ${p.id}`, `${side}.${assetCode}`, raw);
        const asset = assets.get(assetCode);
        if (!asset) {
          c.add('oracle.unknown_asset', `position ${p.id}`, `${side} references ${assetCode}, which has no asset entry or price`);
          priced = false;
          continue;
        }
        if (value === null) {
          priced = false;
          continue;
        }
        sums.set(assetCode, (sums.get(assetCode) ?? 0n) + value);
        if (!INTEGER.test(asset.price.value)) {
          priced = false;
          continue;
        }
        const usd = usdValue(value, asset.decimals, asset.price);
        if (side === 'supplied') {
          collateralUsd += usd;
          weightedUsd += (usd * BigInt(asset.liquidationThresholdBps)) / BPS;
        } else {
          debtUsd += usd;
        }
      }
    }
    if (!priced || debtUsd === 0n) continue;
    if (collateralUsd < debtUsd) {
      c.add('solvency.bad_debt', `position ${p.id}`, `debt ${formatUsd(debtUsd)} exceeds collateral ${formatUsd(collateralUsd)}`);
    } else if (weightedUsd < debtUsd) {
      c.add(
        'solvency.liquidatable',
        `position ${p.id}`,
        `debt ${formatUsd(debtUsd)} exceeds liquidation-weighted collateral ${formatUsd(weightedUsd)}`,
        'warning',
      );
    }
  }

  for (const a of snapshot.assets) {
    for (const [field, sums, code] of [
      ['totalSupplied', suppliedSums, 'accounting.supplied_sum'],
      ['totalBorrowed', borrowedSums, 'accounting.borrowed_sum'],
    ] as const) {
      const total = a[field];
      const sum = sums.get(a.asset) ?? 0n;
      if (INTEGER.test(total) && BigInt(total) !== sum) {
        c.add(code, a.asset, `${field} ${total} != sum over positions ${sum}`);
      }
    }
  }

  return finish(c, 1);
}

/** Check that indices never decrease between consecutive snapshots of one pool. */
export function checkSequence(snapshots: readonly PoolSnapshot[]): CheckReport {
  const c = new Collector(snapshots[0]?.pool ?? '<unknown>');
  const ordered = [...snapshots].sort((a, b) => a.timestamp - b.timestamp);
  for (let i = 1; i < ordered.length; i += 1) {
    const prev = ordered[i - 1]!;
    const next = ordered[i]!;
    if (prev.timestamp === next.timestamp) {
      c.add('index.monotonic', next.pool, `two snapshots share timestamp ${next.timestamp}`);
      continue;
    }
    for (const asset of next.assets) {
      const before = prev.assets.find((a) => a.asset === asset.asset);
      if (!before) continue;
      for (const field of ['supplyIndex', 'borrowIndex'] as const) {
        if (!INTEGER.test(before[field]) || !INTEGER.test(asset[field])) continue;
        if (BigInt(asset[field]) < BigInt(before[field])) {
          c.add('index.monotonic', asset.asset, `${field} decreased between ${prev.timestamp} and ${next.timestamp}`);
        }
      }
    }
  }
  return finish(c, 0);
}

function finish(c: Collector, snapshots: number): CheckReport {
  return { ok: c.errors.length === 0, snapshots, errors: c.errors, warnings: c.warnings, byCode: c.byCode };
}

export function mergeReports(reports: readonly CheckReport[]): CheckReport {
  const merged: CheckReport = { ok: true, snapshots: 0, errors: [], warnings: [], byCode: {} };
  for (const r of reports) {
    merged.snapshots += r.snapshots;
    merged.errors.push(...r.errors);
    merged.warnings.push(...r.warnings);
    for (const [code, n] of Object.entries(r.byCode) as Array<[InvariantCode, number]>) {
      merged.byCode[code] = (merged.byCode[code] ?? 0) + n;
    }
  }
  merged.ok = merged.errors.length === 0;
  return merged;
}

/** Expand files and directories (non-recursive) into sorted `.json` paths. */
export function collectSnapshotFiles(paths: readonly string[]): string[] {
  const files: string[] = [];
  for (const path of paths) {
    if (statSync(path).isDirectory()) {
      for (const name of readdirSync(path).sort()) {
        if (name.endsWith('.json')) files.push(join(path, name));
      }
    } else {
      files.push(path);
    }
  }
  return files;
}

/** Load and check files, including per-pool index monotonicity across them. */
export function checkFiles(paths: readonly string[], logger?: Logger): CheckReport {
  const reports: CheckReport[] = [];
  const byPool = new Map<string, PoolSnapshot[]>();
  let files: string[] = [];
  try {
    files = collectSnapshotFiles(paths);
  } catch (error) {
    const c = new Collector('<io>');
    c.add('schema', '<io>', `cannot read snapshots: ${error instanceof Error ? error.message : String(error)}`);
    reports.push(finish(c, 0));
  }
  for (const file of files) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      const c = new Collector(file);
      c.add('schema', file, `cannot parse: ${error instanceof Error ? error.message : String(error)}`);
      reports.push(finish(c, 1));
      continue;
    }
    const report = checkSnapshot(parsed);
    reports.push(report);
    const fields = { file, errors: report.errors.length, warnings: report.warnings.length, byCode: report.byCode };
    if (report.ok) logger?.info('pool_invariant.snapshot', fields);
    else logger?.error('pool_invariant.snapshot', fields);
    if (!report.byCode.schema) {
      const snapshot = parsed as PoolSnapshot;
      byPool.set(snapshot.pool, [...(byPool.get(snapshot.pool) ?? []), snapshot]);
    }
  }
  for (const snapshots of byPool.values()) {
    if (snapshots.length > 1) reports.push(checkSequence(snapshots));
  }
  if (files.length === 0 && reports.length === 0) {
    const c = new Collector('<io>');
    c.add('schema', '<io>', 'no snapshot files found');
    reports.push(finish(c, 0));
  }
  const merged = mergeReports(reports);
  const summary = { snapshots: merged.snapshots, errors: merged.errors.length, warnings: merged.warnings.length, byCode: merged.byCode };
  if (merged.ok) logger?.info('pool_invariant.check', summary);
  else logger?.error('pool_invariant.check', summary);
  return merged;
}

/** CLI entry; returns the process exit code. */
export function main(argv: string[], out: (line: string) => void = console.log, err: (line: string) => void = console.error): number {
  const json = argv.includes('--json');
  const paths = argv.filter((arg) => !arg.startsWith('--'));
  const logger: Logger = {
    info: (message, fields) => err(JSON.stringify({ level: 'info', message, ...fields })),
    error: (message, fields) => err(JSON.stringify({ level: 'error', message, ...fields })),
  };
  const report = checkFiles(paths.length > 0 ? paths : [DEFAULT_SNAPSHOT_DIR], logger);
  if (json) {
    out(JSON.stringify(report, null, 2));
  } else {
    for (const v of [...report.errors, ...report.warnings]) {
      out(`${v.severity.padEnd(7)} [${v.code}] ${v.pool} ${v.subject}: ${v.message}`);
    }
    out(
      report.ok
        ? `pool invariants OK: ${report.snapshots} snapshots, ${report.warnings.length} warnings`
        : `pool invariants VIOLATED: ${report.errors.length} errors. See contracts/risk/pool_invariant_check/README.md`,
    );
  }
  return report.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
