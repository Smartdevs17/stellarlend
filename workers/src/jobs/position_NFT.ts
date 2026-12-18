/**
 * Issue #1993 — publish position NFT metadata with a zero-config dev loop.
 *
 * Every open lending position is represented by a position NFT whose metadata
 * (collateral, debt, health factor, risk tier) must track the position. This
 * job reads positions from an injected source, renders deterministic metadata,
 * and publishes it to an injected store:
 *
 *   - new position            → `published`
 *   - metadata changed        → `updated`
 *   - metadata identical      → `unchanged` (no write; content-hash dedupe)
 *   - position closed/liquidated and NFT still live → `retired`
 *   - malformed record        → `skipped` (never reaches the store)
 *   - store write throws      → `failed` (the rest of the batch continues)
 *
 * The module has no runtime dependencies beyond `node:crypto`, so it runs in
 * the worker process, in tests, and directly from the command line:
 *
 *   node --experimental-strip-types workers/src/jobs/position_NFT.ts
 *
 * With no configuration that command starts the dev loop against seeded
 * in-memory positions and store. See `ops/runbooks/position_NFT/README.md`.
 */

import { createHash } from 'node:crypto';

export type PositionStatus = 'open' | 'closed' | 'liquidated';
export type RiskTier = 'healthy' | 'watch' | 'at_risk' | 'liquidatable' | 'no_debt';

export interface PositionRecord {
  positionId: string;
  owner: string;
  collateralAsset: string;
  debtAsset: string;
  /** Base units as a decimal integer string (i128-safe). */
  collateralAmount: string;
  debtAmount: string;
  collateralValueUsd: number;
  debtValueUsd: number;
  /** Liquidation threshold in basis points (1..10_000). */
  liquidationThresholdBps: number;
  status: PositionStatus;
  /** Unix seconds of the last on-chain change. */
  updatedAt: number;
}

export interface NftAttribute {
  trait_type: string;
  value: string | number;
}

export interface PositionNftMetadata {
  tokenId: string;
  positionId: string;
  owner: string;
  name: string;
  description: string;
  attributes: NftAttribute[];
  /** sha256 of the canonical metadata body; used for dedupe. */
  contentHash: string;
}

export interface StoredPositionNft {
  metadata: PositionNftMetadata;
  retired: boolean;
}

export interface PositionNftSource {
  listPositions(): Promise<readonly PositionRecord[]>;
}

export interface PositionNftStore {
  get(tokenId: string): Promise<StoredPositionNft | undefined>;
  put(metadata: PositionNftMetadata): Promise<void>;
  retire(tokenId: string, reason: PositionStatus): Promise<void>;
}

export interface JobLogger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

/** Same shape as the grace-period job metrics, so one adapter serves both. */
export interface JobMetrics {
  increment(name: string, labels?: Record<string, string>): void;
  observe(name: string, value: number): void;
}

export interface PositionNftError {
  positionId: string;
  message: string;
}

export interface PositionNftReport {
  scanned: number;
  published: number;
  updated: number;
  unchanged: number;
  retired: number;
  skipped: number;
  failed: number;
  sourceError?: string;
  errors: PositionNftError[];
  startedAt: number;
  finishedAt: number;
}

export interface RunOptions {
  logger?: JobLogger;
  metrics?: JobMetrics;
  now?: () => number;
}

export interface SchedulerOptions extends RunOptions {
  /** Default 30s. Timers are unref'd so they never hold a process open. */
  intervalMs?: number;
  onReport?: (report: PositionNftReport) => void;
}

export interface PositionNftScheduler {
  runOnce(): Promise<PositionNftReport>;
  stop(): void;
}

export const DEFAULT_INTERVAL_MS = 30_000;
export const MIN_INTERVAL_MS = 1_000;

const noOpLogger: JobLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

const noOpMetrics: JobMetrics = {
  increment: () => undefined,
  observe: () => undefined,
};

const INTEGER_STRING = /^(0|[1-9][0-9]*)$/;
const STATUSES: readonly PositionStatus[] = ['open', 'closed', 'liquidated'];

function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Deterministic token id: stable across restarts and hosts. */
export function tokenIdFor(owner: string, positionId: string): string {
  return sha256(`${owner}:${positionId}`).slice(0, 32);
}

/** Reject malformed records before they reach the store. */
export function validatePosition(position: PositionRecord): string | null {
  if (typeof position.positionId !== 'string' || position.positionId.length === 0) {
    return 'positionId must be a non-empty string';
  }
  if (typeof position.owner !== 'string' || position.owner.length === 0) {
    return 'owner must be a non-empty string';
  }
  if (!position.collateralAsset || !position.debtAsset) {
    return 'collateralAsset and debtAsset are required';
  }
  if (!INTEGER_STRING.test(position.collateralAmount) || !INTEGER_STRING.test(position.debtAmount)) {
    return 'amounts must be non-negative integer strings';
  }
  if (
    !Number.isFinite(position.collateralValueUsd) ||
    position.collateralValueUsd < 0 ||
    !Number.isFinite(position.debtValueUsd) ||
    position.debtValueUsd < 0
  ) {
    return 'USD values must be finite and non-negative';
  }
  if (
    !Number.isInteger(position.liquidationThresholdBps) ||
    position.liquidationThresholdBps <= 0 ||
    position.liquidationThresholdBps > 10_000
  ) {
    return 'liquidationThresholdBps must be an integer in 1..10000';
  }
  if (!STATUSES.includes(position.status)) {
    return `status must be one of ${STATUSES.join(', ')}`;
  }
  if (!Number.isInteger(position.updatedAt) || position.updatedAt < 0) {
    return 'updatedAt must be a non-negative integer (unix seconds)';
  }
  return null;
}

/** Health factor = collateral × threshold / debt; `null` when there is no debt. */
export function healthFactor(position: PositionRecord): number | null {
  if (position.debtValueUsd === 0) {
    return null;
  }
  const weighted = (position.collateralValueUsd * position.liquidationThresholdBps) / 10_000;
  return Math.floor((weighted / position.debtValueUsd) * 10_000) / 10_000;
}

export function riskTier(hf: number | null): RiskTier {
  if (hf === null) return 'no_debt';
  if (hf < 1) return 'liquidatable';
  if (hf < 1.1) return 'at_risk';
  if (hf < 1.5) return 'watch';
  return 'healthy';
}

/** Render metadata. Pure and deterministic: same input → same contentHash. */
export function renderMetadata(position: PositionRecord): PositionNftMetadata {
  const hf = healthFactor(position);
  const tier = riskTier(hf);
  const tokenId = tokenIdFor(position.owner, position.positionId);
  const attributes: NftAttribute[] = [
    { trait_type: 'collateral_asset', value: position.collateralAsset },
    { trait_type: 'collateral_amount', value: position.collateralAmount },
    { trait_type: 'debt_asset', value: position.debtAsset },
    { trait_type: 'debt_amount', value: position.debtAmount },
    { trait_type: 'health_factor', value: hf === null ? 'none' : hf.toFixed(4) },
    { trait_type: 'risk_tier', value: tier },
    { trait_type: 'liquidation_threshold_bps', value: position.liquidationThresholdBps },
    { trait_type: 'updated_at', value: position.updatedAt },
  ];
  const body = {
    tokenId,
    positionId: position.positionId,
    owner: position.owner,
    name: `StellarLend Position #${position.positionId}`,
    description:
      `${position.collateralAsset} collateral backing ${position.debtAsset} debt ` +
      `(risk tier: ${tier}).`,
    attributes,
  };
  return { ...body, contentHash: sha256(JSON.stringify(body)) };
}

/** Run one publish pass. Per-position failures never abort the batch. */
export async function runPositionNftJob(
  source: PositionNftSource,
  store: PositionNftStore,
  options: RunOptions = {},
): Promise<PositionNftReport> {
  const logger = options.logger ?? noOpLogger;
  const metrics = options.metrics ?? noOpMetrics;
  const now = options.now ?? Date.now;
  const startedAt = now();
  const report: PositionNftReport = {
    scanned: 0,
    published: 0,
    updated: 0,
    unchanged: 0,
    retired: 0,
    skipped: 0,
    failed: 0,
    errors: [],
    startedAt,
    finishedAt: startedAt,
  };

  const finish = (): PositionNftReport => {
    report.finishedAt = now();
    metrics.observe('position_nft.run.duration_ms', report.finishedAt - startedAt);
    const level = report.failed > 0 || report.sourceError ? 'warn' : 'info';
    logger[level]('position_nft.run', {
      scanned: report.scanned,
      published: report.published,
      updated: report.updated,
      unchanged: report.unchanged,
      retired: report.retired,
      skipped: report.skipped,
      failed: report.failed,
      durationMs: report.finishedAt - startedAt,
    });
    return report;
  };

  let positions: readonly PositionRecord[];
  try {
    positions = await source.listPositions();
  } catch (error) {
    report.sourceError = errorMessage(error);
    logger.error('position_nft.source_error', { error: report.sourceError });
    metrics.increment('position_nft.source_error');
    return finish();
  }

  for (const position of positions) {
    report.scanned += 1;
    const invalid = validatePosition(position);
    if (invalid) {
      report.skipped += 1;
      metrics.increment('position_nft.skipped');
      logger.warn('position_nft.invalid_position', {
        positionId: String(position?.positionId ?? ''),
        reason: invalid,
      });
      continue;
    }

    const tokenId = tokenIdFor(position.owner, position.positionId);
    try {
      const existing = await store.get(tokenId);

      if (position.status !== 'open') {
        if (existing && !existing.retired) {
          await store.retire(tokenId, position.status);
          report.retired += 1;
          metrics.increment('position_nft.retired', { reason: position.status });
          logger.info('position_nft.retired', { tokenId, positionId: position.positionId, reason: position.status });
        } else {
          report.unchanged += 1;
        }
        continue;
      }

      const metadata = renderMetadata(position);
      if (existing && !existing.retired && existing.metadata.contentHash === metadata.contentHash) {
        report.unchanged += 1;
        metrics.increment('position_nft.unchanged');
        continue;
      }

      await store.put(metadata);
      const outcome = existing && !existing.retired ? 'updated' : 'published';
      report[outcome] += 1;
      metrics.increment(`position_nft.${outcome}`);
      logger.info(`position_nft.${outcome}`, {
        tokenId,
        positionId: position.positionId,
        contentHash: metadata.contentHash,
      });
    } catch (error) {
      const message = errorMessage(error);
      report.failed += 1;
      report.errors.push({ positionId: position.positionId, message });
      metrics.increment('position_nft.failed');
      logger.error('position_nft.publish_failed', { tokenId, positionId: position.positionId, error: message });
    }
  }

  return finish();
}

/** Periodic runner. Overlapping ticks share one in-flight run. */
export function startPositionNftJob(
  source: PositionNftSource,
  store: PositionNftStore,
  options: SchedulerOptions = {},
): PositionNftScheduler {
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  if (!Number.isInteger(intervalMs) || intervalMs < MIN_INTERVAL_MS) {
    throw new RangeError(`intervalMs must be an integer >= ${MIN_INTERVAL_MS}`);
  }
  const logger = options.logger ?? noOpLogger;
  let inFlight: Promise<PositionNftReport> | null = null;

  const runOnce = (): Promise<PositionNftReport> => {
    if (!inFlight) {
      inFlight = runPositionNftJob(source, store, options)
        .then((report) => {
          options.onReport?.(report);
          return report;
        })
        .finally(() => {
          inFlight = null;
        });
    }
    return inFlight;
  };

  const timer = setInterval(() => {
    runOnce().catch((error: unknown) => {
      logger.error('position_nft.tick_failed', { error: errorMessage(error) });
    });
  }, intervalMs);
  timer.unref?.();

  return {
    runOnce,
    stop: () => clearInterval(timer),
  };
}

// ---------------------------------------------------------------------------
// Zero-config dev loop
// ---------------------------------------------------------------------------

export interface DevConfig {
  intervalMs: number;
  runOnce: boolean;
}

/** Read optional env overrides; every value has a working default. */
export function resolveDevConfig(env: Record<string, string | undefined> = {}): DevConfig {
  const rawInterval = env.POSITION_NFT_INTERVAL_MS;
  let intervalMs = 5_000;
  if (rawInterval !== undefined && rawInterval !== '') {
    intervalMs = Number(rawInterval);
    if (!Number.isInteger(intervalMs) || intervalMs < MIN_INTERVAL_MS) {
      throw new RangeError(`POSITION_NFT_INTERVAL_MS must be an integer >= ${MIN_INTERVAL_MS}`);
    }
  }
  const runOnce = env.POSITION_NFT_RUN_ONCE === '1' || env.POSITION_NFT_RUN_ONCE === 'true';
  return { intervalMs, runOnce };
}

/** In-memory store: the default dev sink, also handy in tests. */
export class InMemoryPositionNftStore implements PositionNftStore {
  readonly records = new Map<string, StoredPositionNft>();

  async get(tokenId: string): Promise<StoredPositionNft | undefined> {
    return this.records.get(tokenId);
  }

  async put(metadata: PositionNftMetadata): Promise<void> {
    this.records.set(metadata.tokenId, { metadata, retired: false });
  }

  async retire(tokenId: string, _reason: PositionStatus): Promise<void> {
    const existing = this.records.get(tokenId);
    if (existing) {
      this.records.set(tokenId, { ...existing, retired: true });
    }
  }
}

/**
 * Seeded positions whose prices drift on every read, so each dev-loop tick
 * shows publishes, updates, a tier change, and a retirement.
 */
export function createDevSource(): PositionNftSource {
  let tick = 0;
  return {
    async listPositions(): Promise<readonly PositionRecord[]> {
      tick += 1;
      const xlmPrice = 0.12 - tick * 0.01;
      return [
        {
          positionId: '1',
          owner: 'GDEVOWNERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA1',
          collateralAsset: 'XLM',
          debtAsset: 'USDC',
          collateralAmount: '100000000000',
          debtAmount: '6000000000',
          collateralValueUsd: 10_000 * Math.max(xlmPrice, 0.01),
          debtValueUsd: 600,
          liquidationThresholdBps: 8_300,
          status: 'open',
          updatedAt: 1_700_000_000 + tick,
        },
        {
          positionId: '2',
          owner: 'GDEVOWNERBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB2',
          collateralAsset: 'USDC',
          debtAsset: 'XLM',
          collateralAmount: '50000000000',
          debtAmount: '0',
          collateralValueUsd: 5_000,
          debtValueUsd: 0,
          liquidationThresholdBps: 9_000,
          status: tick >= 3 ? 'closed' : 'open',
          updatedAt: 1_700_000_000,
        },
      ];
    },
  };
}

export const consoleJsonLogger: JobLogger = {
  info: (message, fields) => console.log(JSON.stringify({ level: 'info', message, ...fields })),
  warn: (message, fields) => console.warn(JSON.stringify({ level: 'warn', message, ...fields })),
  error: (message, fields) => console.error(JSON.stringify({ level: 'error', message, ...fields })),
};

/** Start the dev loop. Returns the scheduler so callers can stop it. */
export async function runDevLoop(
  env: Record<string, string | undefined> = {},
  logger: JobLogger = consoleJsonLogger,
): Promise<PositionNftScheduler> {
  const config = resolveDevConfig(env);
  const scheduler = startPositionNftJob(createDevSource(), new InMemoryPositionNftStore(), {
    intervalMs: config.intervalMs,
    logger,
  });
  logger.info('position_nft.dev_loop_started', { intervalMs: config.intervalMs, runOnce: config.runOnce });
  await scheduler.runOnce();
  if (config.runOnce) {
    scheduler.stop();
  }
  return scheduler;
}

// CLI entry point, exercised manually and by the runbook dev loop.
/* istanbul ignore if */
if (/position_NFT\.(ts|js)$/.test(process.argv[1] ?? '')) {
  runDevLoop(process.env)
    .then((scheduler) => {
      const keepAlive = resolveDevConfig(process.env).runOnce ? null : setInterval(() => undefined, 1 << 30);
      const shutdown = (): void => {
        scheduler.stop();
        if (keepAlive) clearInterval(keepAlive);
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    })
    .catch((error: unknown) => {
      consoleJsonLogger.error('position_nft.dev_loop_failed', { error: errorMessage(error) });
      process.exitCode = 1;
    });
}
