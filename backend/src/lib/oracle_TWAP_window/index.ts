/**
 * Reviewable oracle TWAP window module (issue #1913).
 *
 * Splits TWAP evaluation into small, deterministic stages using bigint integer
 * math (no floating-point price accumulation):
 * 1. `normalizeTwapWindowPolicy` — validates window, staleness, min points,
 *    and max spot deviation bounds.
 * 2. `sliceTwapWindowObservations` — validates timestamps and positive bigint
 *    prices, rejects out-of-order or future samples, and extracts the active
 *    window plus its entry anchor.
 * 3. `computeTwapWindow` — computes piecewise-constant time-weighted price,
 *    checks staleness and deviation vs spot, and emits logs/metrics hooks.
 */

export const BPS_DENOMINATOR = 10_000n;
const ASSET_RE = /^[A-Za-z0-9:_-]{1,64}$/;

export type OracleTwapWindowErrorCode =
  | 'INVALID_ASSET'
  | 'INVALID_POLICY'
  | 'INVALID_OBSERVATION'
  | 'INVALID_SPOT_PRICE'
  | 'INSUFFICIENT_OBSERVATIONS'
  | 'STALE_WINDOW'
  | 'DEVIATION_EXCEEDED';

export class OracleTwapWindowError extends Error {
  constructor(
    public readonly code: OracleTwapWindowErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'OracleTwapWindowError';
  }
}

export interface TwapWindowPolicyInput {
  /** Sliding TWAP lookback window in seconds (default 1800). */
  readonly windowSeconds?: number;
  /** Minimum in-window observations required to publish a TWAP (default 3). */
  readonly minObservations?: number;
  /** Maximum age in seconds allowed for the newest observation (default 120). */
  readonly maxStalenessSeconds?: number;
  /** Maximum spot vs TWAP divergence in basis points (default 500 = 5%). */
  readonly maxDeviationBps?: number;
  /** Throw DEVIATION_EXCEEDED when spot diverges beyond maxDeviationBps (default false). */
  readonly enforceDeviation?: boolean;
}

export interface NormalizedTwapWindowPolicy {
  readonly windowSeconds: number;
  readonly minObservations: number;
  readonly maxStalenessSeconds: number;
  readonly maxDeviationBps: number;
  readonly enforceDeviation: boolean;
}

export interface TwapObservation {
  readonly timestampSecs: number;
  readonly price: bigint;
}

export interface SlicedTwapWindow {
  readonly windowStartSecs: number;
  readonly windowEndSecs: number;
  readonly anchor?: TwapObservation;
  readonly inWindow: readonly TwapObservation[];
}

export interface TwapWindowEvaluation {
  readonly asset: string;
  readonly twapPrice: bigint;
  readonly spotPrice: bigint;
  readonly deviationBps: number;
  readonly deviationExceeded: boolean;
  readonly observationCount: number;
  readonly newestTimestampSecs: number;
  readonly coveredSeconds: number;
  readonly windowSeconds: number;
}

export interface TwapWindowLogger {
  info(event: string, fields: Record<string, unknown>): void;
  warn(event: string, fields: Record<string, unknown>): void;
}

export interface TwapWindowMetrics {
  increment(name: string, labels?: Record<string, string>): void;
  gauge(name: string, value: number, labels?: Record<string, string>): void;
}

export interface TwapWindowHooks {
  readonly logger?: TwapWindowLogger;
  readonly metrics?: TwapWindowMetrics;
  onEvaluated?(evaluation: TwapWindowEvaluation): void;
  onRejected?(code: OracleTwapWindowErrorCode, asset: string): void;
}

export const DEFAULT_TWAP_WINDOW_POLICY: NormalizedTwapWindowPolicy = Object.freeze({
  windowSeconds: 1_800,
  minObservations: 3,
  maxStalenessSeconds: 120,
  maxDeviationBps: 500,
  enforceDeviation: false,
});

const noopLogger: TwapWindowLogger = { info: () => {}, warn: () => {} };
const noopMetrics: TwapWindowMetrics = { increment: () => {}, gauge: () => {} };

function assertPositiveAsset(asset: string, hooks?: TwapWindowHooks): string {
  if (typeof asset !== 'string' || !ASSET_RE.test(asset)) {
    hooks?.onRejected?.('INVALID_ASSET', String(asset));
    throw new OracleTwapWindowError('INVALID_ASSET', 'asset identifier must match ^[A-Za-z0-9:_-]{1,64}$');
  }
  return asset.toUpperCase();
}

/** Stage 1: Validate and normalize TWAP window policy limits. */
export function normalizeTwapWindowPolicy(
  policy: TwapWindowPolicyInput = {},
): NormalizedTwapWindowPolicy {
  const merged = { ...DEFAULT_TWAP_WINDOW_POLICY, ...policy };
  if (!Number.isSafeInteger(merged.windowSeconds) || merged.windowSeconds <= 0) {
    throw new OracleTwapWindowError('INVALID_POLICY', 'windowSeconds must be a positive integer');
  }
  if (!Number.isSafeInteger(merged.minObservations) || merged.minObservations < 1) {
    throw new OracleTwapWindowError('INVALID_POLICY', 'minObservations must be >= 1');
  }
  if (
    !Number.isSafeInteger(merged.maxStalenessSeconds) ||
    merged.maxStalenessSeconds < 0 ||
    merged.maxStalenessSeconds > merged.windowSeconds
  ) {
    throw new OracleTwapWindowError(
      'INVALID_POLICY',
      'maxStalenessSeconds must be in 0..=windowSeconds',
    );
  }
  if (
    !Number.isInteger(merged.maxDeviationBps) ||
    merged.maxDeviationBps < 0 ||
    merged.maxDeviationBps > Number(BPS_DENOMINATOR)
  ) {
    throw new OracleTwapWindowError('INVALID_POLICY', 'maxDeviationBps must be in 0..=10000');
  }
  return Object.freeze({
    windowSeconds: merged.windowSeconds,
    minObservations: merged.minObservations,
    maxStalenessSeconds: merged.maxStalenessSeconds,
    maxDeviationBps: merged.maxDeviationBps,
    enforceDeviation: Boolean(merged.enforceDeviation),
  });
}

/**
 * Stage 2: Validate chronological observations and slice `[nowSecs - windowSeconds, nowSecs]`
 * plus the most recent pre-window anchor observation for exact time weighting.
 */
export function sliceTwapWindowObservations(
  observations: readonly TwapObservation[],
  nowSecs: number,
  policy: NormalizedTwapWindowPolicy,
): SlicedTwapWindow {
  if (!Number.isSafeInteger(nowSecs) || nowSecs < 0) {
    throw new OracleTwapWindowError('INVALID_OBSERVATION', 'nowSecs must be a non-negative integer');
  }
  if (!Array.isArray(observations)) {
    throw new OracleTwapWindowError('INVALID_OBSERVATION', 'observations must be an array');
  }

  const windowStartSecs = Math.max(0, nowSecs - policy.windowSeconds);
  let prevTs: number | undefined;
  let anchor: TwapObservation | undefined;
  const inWindow: TwapObservation[] = [];

  for (const raw of observations) {
    if (
      !raw ||
      typeof raw !== 'object' ||
      !Number.isSafeInteger(raw.timestampSecs) ||
      raw.timestampSecs < 0 ||
      typeof raw.price !== 'bigint' ||
      raw.price <= 0n
    ) {
      throw new OracleTwapWindowError(
        'INVALID_OBSERVATION',
        'each observation requires non-negative integer timestampSecs and positive bigint price',
      );
    }
    if (raw.timestampSecs > nowSecs) {
      throw new OracleTwapWindowError(
        'INVALID_OBSERVATION',
        'observation timestamp cannot exceed evaluation timestamp',
      );
    }
    if (prevTs !== undefined && raw.timestampSecs < prevTs) {
      throw new OracleTwapWindowError(
        'INVALID_OBSERVATION',
        'observations must be ordered by non-decreasing timestampSecs',
      );
    }
    prevTs = raw.timestampSecs;
    const frozen = Object.freeze({ timestampSecs: raw.timestampSecs, price: raw.price });
    if (frozen.timestampSecs < windowStartSecs) {
      anchor = frozen;
    } else {
      inWindow.push(frozen);
    }
  }

  return Object.freeze({
    windowStartSecs,
    windowEndSecs: nowSecs,
    ...(anchor ? { anchor } : {}),
    inWindow: Object.freeze(inWindow),
  });
}

/**
 * Stage 3: Compute the time-weighted average price over the sliced window,
 * validate observation count & freshness, and score spot divergence.
 */
export function computeTwapWindow(
  asset: string,
  observations: readonly TwapObservation[],
  spotPrice: bigint,
  nowSecs: number,
  policyInput: TwapWindowPolicyInput = {},
  hooks: TwapWindowHooks = {},
): TwapWindowEvaluation {
  const logger = hooks.logger ?? noopLogger;
  const metrics = hooks.metrics ?? noopMetrics;
  const normalizedAsset = assertPositiveAsset(asset, hooks);

  const fail = (code: OracleTwapWindowErrorCode, message: string): never => {
    hooks.onRejected?.(code, normalizedAsset);
    metrics.increment('oracle.twap_window.rejected', { asset: normalizedAsset, code });
    logger.warn('oracle.twap_window.rejected', { asset: normalizedAsset, code, message });
    throw new OracleTwapWindowError(code, message);
  };

  if (typeof spotPrice !== 'bigint' || spotPrice <= 0n) {
    return fail('INVALID_SPOT_PRICE', 'spotPrice must be a positive bigint');
  }

  let policy: NormalizedTwapWindowPolicy;
  let sliced: SlicedTwapWindow;
  try {
    policy = normalizeTwapWindowPolicy(policyInput);
    sliced = sliceTwapWindowObservations(observations, nowSecs, policy);
  } catch (error) {
    const code = error instanceof OracleTwapWindowError ? error.code : 'INVALID_OBSERVATION';
    return fail(code, error instanceof Error ? error.message : String(error));
  }

  if (sliced.inWindow.length < policy.minObservations) {
    return fail(
      'INSUFFICIENT_OBSERVATIONS',
      `need at least ${policy.minObservations} observations in window, got ${sliced.inWindow.length}`,
    );
  }

  const newest = sliced.inWindow[sliced.inWindow.length - 1]!;
  if (nowSecs - newest.timestampSecs > policy.maxStalenessSeconds) {
    return fail(
      'STALE_WINDOW',
      `newest observation is ${nowSecs - newest.timestampSecs}s old (max ${policy.maxStalenessSeconds}s)`,
    );
  }

  let weightedSum = 0n;
  let totalWeight = 0n;

  if (sliced.anchor && sliced.inWindow[0]!.timestampSecs > sliced.windowStartSecs) {
    const dt = BigInt(sliced.inWindow[0]!.timestampSecs - sliced.windowStartSecs);
    weightedSum += sliced.anchor.price * dt;
    totalWeight += dt;
  }

  for (let i = 0; i < sliced.inWindow.length; i += 1) {
    const current = sliced.inWindow[i]!;
    const nextTs =
      i + 1 < sliced.inWindow.length ? sliced.inWindow[i + 1]!.timestampSecs : nowSecs;
    const dt = BigInt(nextTs - current.timestampSecs);
    if (dt > 0n) {
      weightedSum += current.price * dt;
      totalWeight += dt;
    }
  }

  const twapPrice =
    totalWeight > 0n
      ? weightedSum / totalWeight
      : sliced.inWindow.reduce((acc, item) => acc + item.price, 0n) / BigInt(sliced.inWindow.length);

  const delta = spotPrice >= twapPrice ? spotPrice - twapPrice : twapPrice - spotPrice;
  const deviationBps = Number((delta * BPS_DENOMINATOR) / twapPrice);
  const deviationExceeded = deviationBps > policy.maxDeviationBps;

  if (deviationExceeded && policy.enforceDeviation) {
    return fail(
      'DEVIATION_EXCEEDED',
      `spot price diverges ${deviationBps}bps from TWAP (limit ${policy.maxDeviationBps}bps)`,
    );
  }

  const evaluation: TwapWindowEvaluation = Object.freeze({
    asset: normalizedAsset,
    twapPrice,
    spotPrice,
    deviationBps,
    deviationExceeded,
    observationCount: sliced.inWindow.length,
    newestTimestampSecs: newest.timestampSecs,
    coveredSeconds: Number(totalWeight),
    windowSeconds: policy.windowSeconds,
  });

  metrics.increment('oracle.twap_window.evaluated', { asset: normalizedAsset });
  metrics.gauge('oracle.twap_window.deviation_bps', deviationBps, { asset: normalizedAsset });
  logger.info('oracle.twap_window.evaluated', {
    asset: normalizedAsset,
    observationCount: evaluation.observationCount,
    deviationBps,
    deviationExceeded,
  });
  hooks.onEvaluated?.(evaluation);
  return evaluation;
}

/**
 * Stateful bounded-history TWAP window monitor per asset.
 */
export class OracleTwapWindowMonitor {
  private readonly policy: NormalizedTwapWindowPolicy;
  private readonly historyByAsset = new Map<string, TwapObservation[]>();

  constructor(
    policy: TwapWindowPolicyInput = {},
    private readonly hooks: TwapWindowHooks = {},
    private readonly maxObservationsPerAsset = 1_024,
  ) {
    this.policy = normalizeTwapWindowPolicy(policy);
    if (!Number.isSafeInteger(maxObservationsPerAsset) || maxObservationsPerAsset < 1) {
      throw new OracleTwapWindowError(
        'INVALID_POLICY',
        'maxObservationsPerAsset must be >= 1',
      );
    }
  }

  record(asset: string, price: bigint, timestampSecs: number): void {
    const normalizedAsset = assertPositiveAsset(asset, this.hooks);
    if (!Number.isSafeInteger(timestampSecs) || timestampSecs < 0 || typeof price !== 'bigint' || price <= 0n) {
      this.hooks.onRejected?.('INVALID_OBSERVATION', normalizedAsset);
      throw new OracleTwapWindowError(
        'INVALID_OBSERVATION',
        'record requires non-negative integer timestampSecs and positive bigint price',
      );
    }
    const list = this.historyByAsset.get(normalizedAsset) ?? [];
    const last = list[list.length - 1];
    if (last && timestampSecs < last.timestampSecs) {
      this.hooks.onRejected?.('INVALID_OBSERVATION', normalizedAsset);
      throw new OracleTwapWindowError(
        'INVALID_OBSERVATION',
        'observations must arrive in non-decreasing timestamp order',
      );
    }
    list.push(Object.freeze({ timestampSecs, price }));
    const retentionCutoff = Math.max(0, timestampSecs - this.policy.windowSeconds);
    // Keep at most one anchor strictly before the sliding window.
    while (list.length > 2 && list[1]!.timestampSecs < retentionCutoff) {
      list.shift();
    }
    while (list.length > this.maxObservationsPerAsset) {
      list.shift();
    }
    this.historyByAsset.set(normalizedAsset, list);
  }

  evaluate(asset: string, spotPrice: bigint, nowSecs: number): TwapWindowEvaluation {
    const normalizedAsset = assertPositiveAsset(asset, this.hooks);
    const all = this.historyByAsset.get(normalizedAsset) ?? [];
    const upToNow = all.filter((obs) => obs.timestampSecs <= nowSecs);
    return computeTwapWindow(normalizedAsset, upToNow, spotPrice, nowSecs, this.policy, this.hooks);
  }

  observationCount(asset: string): number {
    const normalizedAsset = assertPositiveAsset(asset, this.hooks);
    return this.historyByAsset.get(normalizedAsset)?.length ?? 0;
  }
}
