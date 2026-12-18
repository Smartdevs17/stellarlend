/**
 * Issue #1996 — publish the pool accrual index with Makefile targets.
 *
 * Supply and borrow accrual indices (RAY = 1e27) turn scaled balances into
 * underlying amounts. Migrating positions between pools needs the index at
 * the migration time, and until now it was recomputed by hand. This module
 * computes the indices from a committed rate schedule and publishes them
 * as a deterministic snapshot:
 *
 *   contracts/migration/accrual_index/rates.json   (input, reviewed by humans)
 *   contracts/migration/accrual_index/index.json   (published output, never hand-edited)
 *
 *   make accrual-index         # recompute and write index.json
 *   make accrual-index-check   # fail if index.json is out of date
 *   make accrual-index-test    # run the tests
 *
 * Documentation: contracts/migration/accrual_index/README.md
 */

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const RAY = 10n ** 27n;
export const BPS = 10_000n;
export const SECONDS_PER_YEAR = 31_536_000n;
/** 1000 % APR: anything above is almost certainly a units mistake (bps vs %). */
export const MAX_BORROW_RATE_BPS = 100_000;

export const DEFAULT_RATES_PATH = fileURLToPath(new URL('../migration/accrual_index/rates.json', import.meta.url));
export const DEFAULT_INDEX_PATH = fileURLToPath(new URL('../migration/accrual_index/index.json', import.meta.url));

export interface RateSegment {
  /** Unix seconds; the segment runs until the next segment's `from` (or `asOf`). */
  from: number;
  /** Annual borrow rate in basis points. */
  borrowRateBps: number;
  /** Pool utilization during the segment, in basis points. */
  utilizationBps: number;
}

export interface AssetSchedule {
  asset: string;
  reserveFactorBps: number;
  segments: RateSegment[];
}

export interface RateSchedule {
  version: 1;
  asOf: number;
  assets: AssetSchedule[];
}

export interface IndexPoint {
  timestamp: number;
  supplyIndex: string;
  borrowIndex: string;
}

export interface PublishedAsset {
  asset: string;
  supplyIndex: string;
  borrowIndex: string;
  checkpoints: IndexPoint[];
}

export interface PublishedIndex {
  version: 1;
  asOf: number;
  /** sha256 of the canonical rate schedule this snapshot was computed from. */
  ratesHash: string;
  assets: PublishedAsset[];
}

export interface Logger {
  info(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export class ScheduleError extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(`invalid rate schedule:\n  - ${problems.join('\n  - ')}`);
    this.name = 'ScheduleError';
    this.problems = problems;
  }
}

const ASSET_CODE = /^[A-Z0-9]{1,12}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function intIn(value: unknown, min: number, max: number): value is number {
  return Number.isInteger(value) && (value as number) >= min && (value as number) <= max;
}

/** Validate and return a typed schedule; throws `ScheduleError` listing every problem. */
export function parseSchedule(input: unknown): RateSchedule {
  const problems: string[] = [];
  if (!isRecord(input)) throw new ScheduleError(['schedule must be a JSON object']);
  if (input.version !== 1) problems.push('version must be 1');
  const asOf = input.asOf;
  if (!intIn(asOf, 1, Number.MAX_SAFE_INTEGER)) problems.push('asOf must be a positive integer (unix seconds)');
  if (!Array.isArray(input.assets) || input.assets.length === 0) {
    problems.push('assets must be a non-empty array');
    throw new ScheduleError(problems);
  }
  const seen = new Set<string>();
  input.assets.forEach((asset, i) => {
    if (!isRecord(asset)) {
      problems.push(`assets[${i}] must be an object`);
      return;
    }
    const label = typeof asset.asset === 'string' && ASSET_CODE.test(asset.asset) ? asset.asset : `assets[${i}]`;
    if (label === `assets[${i}]`) problems.push(`assets[${i}].asset must be an uppercase asset code`);
    else if (seen.has(label)) problems.push(`${label}: duplicate asset`);
    else seen.add(label);
    if (!intIn(asset.reserveFactorBps, 0, 10_000)) problems.push(`${label}: reserveFactorBps must be an integer in 0..10000`);
    if (!Array.isArray(asset.segments) || asset.segments.length === 0) {
      problems.push(`${label}: segments must be a non-empty array`);
      return;
    }
    let previous = -Infinity;
    asset.segments.forEach((segment, j) => {
      const at = `${label}.segments[${j}]`;
      if (!isRecord(segment)) {
        problems.push(`${at} must be an object`);
        return;
      }
      if (!intIn(segment.from, 1, Number.MAX_SAFE_INTEGER)) problems.push(`${at}.from must be a positive integer`);
      else {
        if (segment.from <= previous) problems.push(`${at}.from must be after the previous segment`);
        if (typeof asOf === 'number' && segment.from > asOf) problems.push(`${at}.from is after asOf`);
        previous = segment.from;
      }
      if (!intIn(segment.borrowRateBps, 0, MAX_BORROW_RATE_BPS)) {
        problems.push(`${at}.borrowRateBps must be an integer in 0..${MAX_BORROW_RATE_BPS} (basis points, not percent)`);
      }
      if (!intIn(segment.utilizationBps, 0, 10_000)) problems.push(`${at}.utilizationBps must be an integer in 0..10000`);
    });
  });
  if (problems.length > 0) throw new ScheduleError(problems);
  return input as unknown as RateSchedule;
}

/** Per-second borrow and supply rates in RAY for one segment. */
export function perSecondRates(segment: RateSegment, reserveFactorBps: number): { borrow: bigint; supply: bigint } {
  const borrow = (BigInt(segment.borrowRateBps) * RAY) / (BPS * SECONDS_PER_YEAR);
  const supply = (borrow * BigInt(segment.utilizationBps) * (BPS - BigInt(reserveFactorBps))) / (BPS * BPS);
  return { borrow, supply };
}

/**
 * Grow an index over `seconds` at `ratePerSecond` (linear within a segment,
 * compounded at segment boundaries). Borrow indices round up and supply indices
 * round down, so rounding never favours lenders over the pool.
 */
export function grow(index: bigint, ratePerSecond: bigint, seconds: bigint, roundUp: boolean): bigint {
  const numerator = index * (RAY + ratePerSecond * seconds);
  const value = numerator / RAY;
  return roundUp && numerator % RAY !== 0n ? value + 1n : value;
}

/** Index at any time in `[segments[0].from, asOf]`. */
export function indexAt(schedule: AssetSchedule, timestamp: number): IndexPoint {
  const first = schedule.segments[0];
  if (!first || timestamp < first.from) {
    throw new RangeError(`${schedule.asset}: ${timestamp} is before the first segment`);
  }
  let supply = RAY;
  let borrow = RAY;
  for (let i = 0; i < schedule.segments.length; i += 1) {
    const segment = schedule.segments[i]!;
    if (segment.from >= timestamp) break;
    const end = Math.min(schedule.segments[i + 1]?.from ?? timestamp, timestamp);
    const seconds = BigInt(end - segment.from);
    const rates = perSecondRates(segment, schedule.reserveFactorBps);
    supply = grow(supply, rates.supply, seconds, false);
    borrow = grow(borrow, rates.borrow, seconds, true);
  }
  return { timestamp, supplyIndex: supply.toString(), borrowIndex: borrow.toString() };
}

/** Canonical hash of a schedule, independent of whitespace and key order. */
export function scheduleHash(schedule: RateSchedule): string {
  const canonical = {
    version: schedule.version,
    asOf: schedule.asOf,
    assets: schedule.assets.map((a) => ({
      asset: a.asset,
      reserveFactorBps: a.reserveFactorBps,
      segments: a.segments.map((s) => ({ from: s.from, borrowRateBps: s.borrowRateBps, utilizationBps: s.utilizationBps })),
    })),
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/** Compute the publishable snapshot. Deterministic: depends only on the schedule. */
export function computeIndex(schedule: RateSchedule): PublishedIndex {
  const assets = [...schedule.assets]
    .sort((a, b) => a.asset.localeCompare(b.asset))
    .map((asset): PublishedAsset => {
      const times = [...asset.segments.map((s) => s.from), schedule.asOf].filter((t, i, all) => all.indexOf(t) === i);
      const checkpoints = times.map((t) => indexAt(asset, t));
      const last = checkpoints[checkpoints.length - 1]!;
      return { asset: asset.asset, supplyIndex: last.supplyIndex, borrowIndex: last.borrowIndex, checkpoints };
    });
  return { version: 1, asOf: schedule.asOf, ratesHash: scheduleHash(schedule), assets };
}

/** Scaled balance stored on-chain for an underlying amount (rounds down). */
export function toScaled(amount: bigint, index: bigint): bigint {
  if (index < RAY) throw new RangeError('index must be at least 1 RAY');
  return (amount * RAY) / index;
}

/** Underlying amount for a scaled balance (rounds down). */
export function fromScaled(scaled: bigint, index: bigint): bigint {
  if (index < RAY) throw new RangeError('index must be at least 1 RAY');
  return (scaled * index) / RAY;
}

export function serialize(index: PublishedIndex): string {
  return `${JSON.stringify(index, null, 2)}\n`;
}

export function loadSchedule(path: string): RateSchedule {
  return parseSchedule(JSON.parse(readFileSync(path, 'utf8')));
}

export interface CheckResult {
  ok: boolean;
  reason?: string;
}

/** Compare a published file with a freshly computed snapshot. */
export function checkPublished(expected: PublishedIndex, publishedText: string | null): CheckResult {
  if (publishedText === null) return { ok: false, reason: 'index.json does not exist' };
  if (publishedText === serialize(expected)) return { ok: true };
  let published: Partial<PublishedIndex>;
  try {
    published = JSON.parse(publishedText) as Partial<PublishedIndex>;
  } catch {
    return { ok: false, reason: 'index.json is not valid JSON' };
  }
  if (published.ratesHash !== expected.ratesHash) {
    return { ok: false, reason: 'rates.json changed since index.json was published' };
  }
  return { ok: false, reason: 'index.json was edited by hand or produced by a different version' };
}

function readOptional(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function argValue(argv: string[], flag: string, fallback: string): string {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? argv[i + 1]! : fallback;
}

/** CLI entry; returns the process exit code. */
export function main(argv: string[], out: (line: string) => void = console.log, err: (line: string) => void = console.error): number {
  const command = argv[0];
  const ratesPath = argValue(argv, '--rates', DEFAULT_RATES_PATH);
  const indexPath = argValue(argv, '--out', DEFAULT_INDEX_PATH);
  const logger: Logger = {
    info: (message, fields) => err(JSON.stringify({ level: 'info', message, ...fields })),
    error: (message, fields) => err(JSON.stringify({ level: 'error', message, ...fields })),
  };
  if (command !== 'publish' && command !== 'check') {
    out('usage: accrual_index.ts <publish|check> [--rates rates.json] [--out index.json]');
    return 2;
  }

  let expected: PublishedIndex;
  try {
    expected = computeIndex(loadSchedule(ratesPath));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error(`accrual_index.${command}`, { rates: ratesPath, error: message });
    out(`accrual index: ${message}`);
    return 1;
  }

  const current = readOptional(indexPath);
  const fields = { rates: ratesPath, index: indexPath, asOf: expected.asOf, assets: expected.assets.length, ratesHash: expected.ratesHash };
  if (command === 'publish') {
    const changed = current !== serialize(expected);
    if (changed) writeFileSync(indexPath, serialize(expected));
    logger.info('accrual_index.publish', { ...fields, changed });
    for (const a of expected.assets) {
      out(`${a.asset.padEnd(6)} supplyIndex ${a.supplyIndex}  borrowIndex ${a.borrowIndex}`);
    }
    out(changed ? `published ${indexPath}` : `${indexPath} already up to date`);
    return 0;
  }

  const result = checkPublished(expected, current);
  if (result.ok) {
    logger.info('accrual_index.check', { ...fields, ok: true });
    out('accrual index is up to date');
    return 0;
  }
  logger.error('accrual_index.check', { ...fields, ok: false, reason: result.reason });
  out(`accrual index is out of date: ${result.reason}. Run \`make accrual-index\` and commit index.json.`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
