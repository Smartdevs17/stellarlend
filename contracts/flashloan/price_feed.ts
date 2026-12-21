/**
 * Issue #1994 — documented price feed manifest with pre-push validation.
 *
 * `contracts/pool/price_feed/feeds.json` is the single documented source of
 * truth for which oracle feeds price each pool asset, and with what freshness
 * and deviation bounds. Flash loans value borrowed assets with these feeds,
 * so a typo in that file (a missing fallback, a staleness window shorter than
 * the heartbeat) would only surface on-chain. This module:
 *
 *   - `validateManifest`   — rejects malformed manifests with actionable messages
 *   - `checkQuote`         — the off-chain mirror of `contracts/oracle` staleness
 *                            rules, plus decimals and deviation checks
 *   - `resolveFlashLoanQuote` — primary-then-fallback selection for flash loans
 *   - CLI                  — run by `.husky/pre-push`; exits 1 on any error
 *
 *   node --experimental-strip-types contracts/flashloan/price_feed.ts [manifest] [--json]
 *
 * Documentation: contracts/pool/price_feed/README.md
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

export interface FeedDefaults {
  maxStalenessSeconds: number;
  maxFutureSkewSeconds: number;
}

export interface FeedConfig {
  asset: string;
  decimals: number;
  primary: string;
  fallback?: string;
  heartbeatSeconds: number;
  maxStalenessSeconds?: number;
  maxDeviationBps: number;
  flashLoanEnabled: boolean;
}

export interface FeedManifest {
  version: 1;
  defaults: FeedDefaults;
  sources: string[];
  feeds: FeedConfig[];
}

export interface Finding {
  path: string;
  message: string;
}

export interface ValidationReport {
  ok: boolean;
  errors: Finding[];
  warnings: Finding[];
  feeds: number;
  flashLoanFeeds: number;
}

export interface PriceQuote {
  price: bigint;
  decimals: number;
  /** Unix seconds when the source observed the price. */
  timestamp: number;
}

/** Error codes mirror `OracleError` in contracts/oracle/src/lib.rs where they overlap. */
export type QuoteErrorCode =
  | 'PriceZeroOrNegative'
  | 'TimestampInFuture'
  | 'PriceStale'
  | 'DecimalsMismatch'
  | 'DeviationExceeded';

export type QuoteCheck =
  | { ok: true; price: bigint; ageSeconds: number }
  | { ok: false; code: QuoteErrorCode; message: string };

export type FlashLoanQuote =
  | { ok: true; price: bigint; source: 'primary' | 'fallback' }
  | { ok: false; code: QuoteErrorCode | 'FlashLoanDisabled' | 'NoQuote'; message: string };

export interface Logger {
  info(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

/** Matches `DEFAULT_MAX_STALENESS_SECONDS` and the 30s future skew in contracts/oracle. */
export const ONCHAIN_DEFAULTS: FeedDefaults = { maxStalenessSeconds: 300, maxFutureSkewSeconds: 30 };
export const MAX_STALENESS_CEILING_SECONDS = 86_400;
export const MAX_FUTURE_SKEW_CEILING_SECONDS = 300;
export const MAX_DECIMALS = 18;

export const DEFAULT_MANIFEST_PATH = fileURLToPath(
  new URL('../pool/price_feed/feeds.json', import.meta.url),
);

const ASSET_CODE = /^[A-Z0-9]{1,12}$/;
const SOURCE_ID = /^[a-z][a-z0-9_-]{0,31}$/;
const TOP_LEVEL_KEYS = ['version', 'defaults', 'sources', 'feeds'];
const DEFAULT_KEYS = ['maxStalenessSeconds', 'maxFutureSkewSeconds'];
const FEED_KEYS = [
  'asset',
  'decimals',
  'primary',
  'fallback',
  'heartbeatSeconds',
  'maxStalenessSeconds',
  'maxDeviationBps',
  'flashLoanEnabled',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPositiveInt(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) > 0;
}

function unknownKeys(value: Record<string, unknown>, allowed: string[], path: string, errors: Finding[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      errors.push({ path: `${path}.${key}`, message: `unknown key (allowed: ${allowed.join(', ')})` });
    }
  }
}

/** Validate a parsed manifest. Never throws; every problem becomes a finding. */
export function validateManifest(input: unknown): ValidationReport {
  const errors: Finding[] = [];
  const warnings: Finding[] = [];
  const report = (feeds = 0, flashLoanFeeds = 0): ValidationReport => ({
    ok: errors.length === 0,
    errors,
    warnings,
    feeds,
    flashLoanFeeds,
  });

  if (!isRecord(input)) {
    errors.push({ path: '$', message: 'manifest must be a JSON object' });
    return report();
  }
  unknownKeys(input, TOP_LEVEL_KEYS, '$', errors);

  if (input.version !== 1) {
    errors.push({ path: '$.version', message: 'version must be 1' });
  }

  let defaults = ONCHAIN_DEFAULTS;
  if (!isRecord(input.defaults)) {
    errors.push({ path: '$.defaults', message: 'defaults must be an object' });
  } else {
    unknownKeys(input.defaults, DEFAULT_KEYS, '$.defaults', errors);
    const { maxStalenessSeconds, maxFutureSkewSeconds } = input.defaults;
    if (!isPositiveInt(maxStalenessSeconds) || maxStalenessSeconds > MAX_STALENESS_CEILING_SECONDS) {
      errors.push({
        path: '$.defaults.maxStalenessSeconds',
        message: `must be an integer in 1..${MAX_STALENESS_CEILING_SECONDS}`,
      });
    }
    if (!isPositiveInt(maxFutureSkewSeconds) || maxFutureSkewSeconds > MAX_FUTURE_SKEW_CEILING_SECONDS) {
      errors.push({
        path: '$.defaults.maxFutureSkewSeconds',
        message: `must be an integer in 1..${MAX_FUTURE_SKEW_CEILING_SECONDS}`,
      });
    }
    if (isPositiveInt(maxStalenessSeconds) && isPositiveInt(maxFutureSkewSeconds)) {
      defaults = { maxStalenessSeconds, maxFutureSkewSeconds };
    }
  }

  const sources: string[] = [];
  if (!Array.isArray(input.sources) || input.sources.length === 0) {
    errors.push({ path: '$.sources', message: 'sources must be a non-empty array' });
  } else {
    input.sources.forEach((source, i) => {
      if (typeof source !== 'string' || !SOURCE_ID.test(source)) {
        errors.push({ path: `$.sources[${i}]`, message: 'source ids are lowercase identifiers (a-z, 0-9, _ or -)' });
      } else if (sources.includes(source)) {
        errors.push({ path: `$.sources[${i}]`, message: `duplicate source "${source}"` });
      } else {
        sources.push(source);
      }
    });
  }

  if (!Array.isArray(input.feeds) || input.feeds.length === 0) {
    errors.push({ path: '$.feeds', message: 'feeds must be a non-empty array' });
    return report();
  }

  const seenAssets = new Set<string>();
  let flashLoanFeeds = 0;
  input.feeds.forEach((feed, i) => {
    const path = `$.feeds[${i}]`;
    if (!isRecord(feed)) {
      errors.push({ path, message: 'feed must be an object' });
      return;
    }
    unknownKeys(feed, FEED_KEYS, path, errors);
    const label = typeof feed.asset === 'string' ? feed.asset : `#${i}`;

    if (typeof feed.asset !== 'string' || !ASSET_CODE.test(feed.asset)) {
      errors.push({ path: `${path}.asset`, message: 'asset must be an uppercase asset code of 1-12 characters' });
    } else if (seenAssets.has(feed.asset)) {
      errors.push({ path: `${path}.asset`, message: `duplicate feed for ${feed.asset}` });
    } else {
      seenAssets.add(feed.asset);
    }

    if (!Number.isInteger(feed.decimals) || (feed.decimals as number) < 0 || (feed.decimals as number) > MAX_DECIMALS) {
      errors.push({ path: `${path}.decimals`, message: `${label}: decimals must be an integer in 0..${MAX_DECIMALS}` });
    }

    if (typeof feed.primary !== 'string' || !sources.includes(feed.primary)) {
      errors.push({ path: `${path}.primary`, message: `${label}: primary must name a declared source` });
    }
    if (feed.fallback !== undefined) {
      if (typeof feed.fallback !== 'string' || !sources.includes(feed.fallback)) {
        errors.push({ path: `${path}.fallback`, message: `${label}: fallback must name a declared source` });
      } else if (feed.fallback === feed.primary) {
        errors.push({ path: `${path}.fallback`, message: `${label}: fallback must differ from primary` });
      }
    }

    const staleness = feed.maxStalenessSeconds ?? defaults.maxStalenessSeconds;
    if (!isPositiveInt(staleness) || staleness > MAX_STALENESS_CEILING_SECONDS) {
      errors.push({
        path: `${path}.maxStalenessSeconds`,
        message: `${label}: must be an integer in 1..${MAX_STALENESS_CEILING_SECONDS}`,
      });
    }
    if (!isPositiveInt(feed.heartbeatSeconds)) {
      errors.push({ path: `${path}.heartbeatSeconds`, message: `${label}: heartbeatSeconds must be a positive integer` });
    } else if (isPositiveInt(staleness)) {
      if (staleness < feed.heartbeatSeconds) {
        errors.push({
          path: `${path}.maxStalenessSeconds`,
          message: `${label}: staleness window (${staleness}s) is shorter than the heartbeat (${feed.heartbeatSeconds}s); every quote would be stale`,
        });
      } else if (staleness < feed.heartbeatSeconds * 2) {
        warnings.push({
          path: `${path}.maxStalenessSeconds`,
          message: `${label}: a single missed heartbeat makes the feed stale; consider >= ${feed.heartbeatSeconds * 2}s`,
        });
      }
    }

    if (
      !Number.isInteger(feed.maxDeviationBps) ||
      (feed.maxDeviationBps as number) < 1 ||
      (feed.maxDeviationBps as number) > 10_000
    ) {
      errors.push({ path: `${path}.maxDeviationBps`, message: `${label}: maxDeviationBps must be an integer in 1..10000` });
    }

    if (typeof feed.flashLoanEnabled !== 'boolean') {
      errors.push({ path: `${path}.flashLoanEnabled`, message: `${label}: flashLoanEnabled must be true or false` });
    } else if (feed.flashLoanEnabled) {
      flashLoanFeeds += 1;
      if (feed.fallback === undefined) {
        errors.push({
          path: `${path}.fallback`,
          message: `${label}: flash-loan feeds need a fallback source so one outage cannot halt flash loans`,
        });
      }
    }
  });

  return report(input.feeds.length, flashLoanFeeds);
}

/** Effective staleness window for a feed. */
export function stalenessFor(feed: FeedConfig, defaults: FeedDefaults = ONCHAIN_DEFAULTS): number {
  return feed.maxStalenessSeconds ?? defaults.maxStalenessSeconds;
}

/**
 * Check one quote against a feed. Staleness is inclusive like the contract:
 * `age == window` passes, `age > window` is stale.
 */
export function checkQuote(
  feed: FeedConfig,
  quote: PriceQuote,
  nowSeconds: number,
  options: { defaults?: FeedDefaults; reference?: bigint } = {},
): QuoteCheck {
  const defaults = options.defaults ?? ONCHAIN_DEFAULTS;
  if (quote.price <= 0n) {
    return { ok: false, code: 'PriceZeroOrNegative', message: `${feed.asset}: price must be positive` };
  }
  if (quote.timestamp > nowSeconds + defaults.maxFutureSkewSeconds) {
    return {
      ok: false,
      code: 'TimestampInFuture',
      message: `${feed.asset}: quote is ${quote.timestamp - nowSeconds}s in the future (limit ${defaults.maxFutureSkewSeconds}s)`,
    };
  }
  const age = Math.max(0, nowSeconds - quote.timestamp);
  const window = stalenessFor(feed, defaults);
  if (age > window) {
    return { ok: false, code: 'PriceStale', message: `${feed.asset}: quote is ${age}s old (limit ${window}s)` };
  }
  if (quote.decimals !== feed.decimals) {
    return {
      ok: false,
      code: 'DecimalsMismatch',
      message: `${feed.asset}: quote has ${quote.decimals} decimals, feed declares ${feed.decimals}`,
    };
  }
  if (options.reference !== undefined && options.reference > 0n) {
    const diff = quote.price > options.reference ? quote.price - options.reference : options.reference - quote.price;
    const deviationBps = (diff * 10_000n) / options.reference;
    if (deviationBps > BigInt(feed.maxDeviationBps)) {
      return {
        ok: false,
        code: 'DeviationExceeded',
        message: `${feed.asset}: quote deviates ${deviationBps} bps from reference (limit ${feed.maxDeviationBps} bps)`,
      };
    }
  }
  return { ok: true, price: quote.price, ageSeconds: age };
}

/**
 * Pick the price a flash loan may use: the primary quote if it passes, else
 * the fallback. When both fail the primary failure is reported, since that is
 * the source operators look at first.
 */
export function resolveFlashLoanQuote(
  feed: FeedConfig,
  quotes: { primary?: PriceQuote; fallback?: PriceQuote },
  nowSeconds: number,
  options: { defaults?: FeedDefaults; reference?: bigint } = {},
): FlashLoanQuote {
  if (!feed.flashLoanEnabled) {
    return { ok: false, code: 'FlashLoanDisabled', message: `${feed.asset}: flash loans are disabled for this feed` };
  }
  let firstFailure: QuoteCheck | undefined;
  for (const source of ['primary', 'fallback'] as const) {
    const quote = quotes[source];
    if (!quote) continue;
    const result = checkQuote(feed, quote, nowSeconds, options);
    if (result.ok) {
      return { ok: true, price: result.price, source };
    }
    firstFailure ??= result;
  }
  if (firstFailure && !firstFailure.ok) {
    return firstFailure;
  }
  return { ok: false, code: 'NoQuote', message: `${feed.asset}: no quote from primary or fallback` };
}

/** Read, parse and validate a manifest file. Parse failures become errors. */
export function validateManifestFile(path: string, logger?: Logger): ValidationReport {
  let result: ValidationReport;
  try {
    result = validateManifest(JSON.parse(readFileSync(path, 'utf8')));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    result = { ok: false, errors: [{ path: '$', message: `cannot read manifest: ${message}` }], warnings: [], feeds: 0, flashLoanFeeds: 0 };
  }
  const fields = {
    manifest: path,
    feeds: result.feeds,
    flashLoanFeeds: result.flashLoanFeeds,
    errors: result.errors.length,
    warnings: result.warnings.length,
  };
  if (result.ok) logger?.info('price_feed.validate', fields);
  else logger?.error('price_feed.validate', fields);
  return result;
}

/** CLI entry; returns the process exit code. */
export function main(argv: string[], out: (line: string) => void = console.log, err: (line: string) => void = console.error): number {
  const json = argv.includes('--json');
  const manifest = argv.find((arg) => !arg.startsWith('--')) ?? DEFAULT_MANIFEST_PATH;
  const logger: Logger = {
    info: (message, fields) => err(JSON.stringify({ level: 'info', message, ...fields })),
    error: (message, fields) => err(JSON.stringify({ level: 'error', message, ...fields })),
  };
  const result = validateManifestFile(manifest, logger);
  if (json) {
    out(JSON.stringify(result, null, 2));
  } else {
    for (const finding of result.errors) out(`error   ${finding.path}: ${finding.message}`);
    for (const finding of result.warnings) out(`warning ${finding.path}: ${finding.message}`);
    out(
      result.ok
        ? `price feed manifest OK: ${result.feeds} feeds (${result.flashLoanFeeds} flash-loan enabled), ${result.warnings.length} warnings`
        : `price feed manifest INVALID: ${result.errors.length} errors. See contracts/pool/price_feed/README.md`,
    );
  }
  return result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
