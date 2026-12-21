/**
 * Collateral haircut: egress allow-list for price sources, auction policy
 * parity, ADR references, and a deterministic fuzz sweep of the haircut
 * invariants (issues #1975, #1990).
 * Mirrors `contracts/oracle/collateral_haircut` and `contracts/auction/collateral_haircut`.
 *
 * ADRs:
 * - `docs/adr/0001-record-architecture-decisions.md`
 * - `docs/adr/0002-auction-collateral-haircut.md`
 *
 * Price fetches may reach only the host bound to an allow-listed source id.
 * URL checks reuse `assertEgressAllowed` (https only, no credentials, no
 * private, loopback or link-local hosts), so there is one egress policy in
 * the codebase.
 */
import {
  assertEgressAllowed,
  EgressDeniedError,
  type VolatilityReplayMetricsHook,
} from '../backend/src/lib/volatility_replay';

export const BPS_DENOMINATOR = 10_000n;
export const MAX_HAIRCUT_BPS = 9_000;
export const PRICE_SCALE = 10_000_000n;

export const ADR_LINKS = {
  adrProcess: 'docs/adr/0001-record-architecture-decisions.md',
  auctionCollateralHaircut: 'docs/adr/0002-auction-collateral-haircut.md',
} as const;

export interface PriceSource {
  id: number;
  /** Exact host (optionally `host:port`) this source may be fetched from. */
  host: string;
}

export interface HaircutEgressConfig {
  sources: readonly PriceSource[];
  metrics?: VolatilityReplayMetricsHook;
}

/**
 * Validate that `url` may be fetched for `sourceId`: the source must be
 * allow-listed and the URL must point at *that source's* host, so one approved
 * source cannot be used to reach another approved host under its name.
 */
export function assertPriceSourceEgress(sourceId: number, url: string, config: HaircutEgressConfig): URL {
  const source = config.sources.find((s) => s.id === sourceId);
  if (!source) {
    config.metrics?.onEgressDenied?.(url, `source_not_allowlisted:${sourceId}`);
    throw new EgressDeniedError(url, `source_not_allowlisted:${sourceId}`);
  }
  return assertEgressAllowed(url, { allowedHosts: [source.host], metrics: config.metrics });
}

export function haircutValue(amount: bigint, price: bigint, haircutBps: number): bigint {
  if (amount < 0n || price <= 0n) throw new RangeError('amount must be >= 0 and price > 0');
  if (!Number.isInteger(haircutBps) || haircutBps < 0 || haircutBps > MAX_HAIRCUT_BPS) {
    throw new RangeError(`haircut must be 0..=${MAX_HAIRCUT_BPS} bps`);
  }
  const gross = (amount * price) / PRICE_SCALE;
  return (gross * (BPS_DENOMINATOR - BigInt(haircutBps))) / BPS_DENOMINATOR;
}

export interface HaircutFuzzReport {
  iterations: number;
  passed: boolean;
  failures: string[];
}

export interface HaircutFuzzHooks {
  onFuzzCompleted?: (report: HaircutFuzzReport) => void;
  onInvariantViolation?: (failure: string) => void;
}

export interface AuctionHaircutPolicy {
  minHaircutBps: number;
  baseHaircutBps: number;
  maxVolatilitySurchargeBps: number;
  maxPriceAgeSecs: number;
}

export interface AuctionValuation {
  grossValue: bigint;
  haircutValue: bigint;
  discountAmount: bigint;
  effectiveHaircutBps: number;
}

export interface AuctionHaircutHooks {
  onAuctionValuation?: (valuation: AuctionValuation) => void;
  onPolicyRejected?: (reason: string) => void;
}

export function effectiveAuctionHaircutBps(
  policy: AuctionHaircutPolicy,
  volatilitySurchargeBps: number,
): number {
  if (
    !Number.isInteger(policy.minHaircutBps) ||
    policy.minHaircutBps < 0 ||
    policy.minHaircutBps > MAX_HAIRCUT_BPS
  ) {
    throw new RangeError(`minHaircutBps must be 0..=${MAX_HAIRCUT_BPS}`);
  }
  if (
    !Number.isInteger(policy.baseHaircutBps) ||
    policy.baseHaircutBps < policy.minHaircutBps ||
    policy.baseHaircutBps > MAX_HAIRCUT_BPS
  ) {
    throw new RangeError(`baseHaircutBps must be ${policy.minHaircutBps}..=${MAX_HAIRCUT_BPS}`);
  }
  if (
    !Number.isInteger(policy.maxVolatilitySurchargeBps) ||
    policy.maxVolatilitySurchargeBps < 0 ||
    policy.maxVolatilitySurchargeBps > MAX_HAIRCUT_BPS ||
    !Number.isInteger(policy.maxPriceAgeSecs) ||
    policy.maxPriceAgeSecs <= 0
  ) {
    throw new RangeError('invalid auction haircut policy');
  }
  if (
    !Number.isInteger(volatilitySurchargeBps) ||
    volatilitySurchargeBps < 0 ||
    volatilitySurchargeBps > policy.maxVolatilitySurchargeBps
  ) {
    throw new RangeError(`volatilitySurchargeBps must be 0..=${policy.maxVolatilitySurchargeBps}`);
  }
  return Math.min(policy.baseHaircutBps + volatilitySurchargeBps, MAX_HAIRCUT_BPS);
}

/**
 * Pure BigInt mirror of `contracts/auction/collateral_haircut` valuation.
 * Emits observability hooks on acceptance or rejection.
 */
export function evaluateAuctionHaircut(
  policy: AuctionHaircutPolicy,
  params: {
    amount: bigint;
    price: bigint;
    publishedAtSecs: number;
    nowSecs: number;
    volatilitySurchargeBps: number;
  },
  hooks?: AuctionHaircutHooks,
): AuctionValuation {
  const reject = (err: Error, reason: string): never => {
    hooks?.onPolicyRejected?.(reason);
    throw err;
  };

  if (params.publishedAtSecs > params.nowSecs) {
    reject(new RangeError('price timestamp is in the future'), 'price_from_future');
  }
  const ageSecs = params.nowSecs - params.publishedAtSecs;
  if (ageSecs > policy.maxPriceAgeSecs) {
    reject(
      new RangeError(`price age ${ageSecs}s exceeds maxPriceAgeSecs ${policy.maxPriceAgeSecs}s`),
      `stale_price:${ageSecs}`,
    );
  }

  let effectiveHaircutBps: number;
  try {
    effectiveHaircutBps = effectiveAuctionHaircutBps(policy, params.volatilitySurchargeBps);
  } catch (err) {
    hooks?.onPolicyRejected?.((err as Error).message);
    throw err;
  }

  let haircutVal: bigint;
  try {
    haircutVal = haircutValue(params.amount, params.price, effectiveHaircutBps);
  } catch (err) {
    hooks?.onPolicyRejected?.((err as Error).message);
    throw err;
  }

  const grossValue = (params.amount * params.price) / PRICE_SCALE;
  const valuation: AuctionValuation = {
    grossValue,
    haircutValue: haircutVal,
    discountAmount: grossValue - haircutVal,
    effectiveHaircutBps,
  };
  hooks?.onAuctionValuation?.(valuation);
  return valuation;
}

/** Deterministic xorshift so CI failures reproduce from the seed alone. */
function rng(seed: number): () => number {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 0x1_0000_0000;
  };
}

/**
 * Invariants: haircut value never exceeds gross value, is monotonic
 * (non-increasing) in the haircut and non-decreasing in the amount.
 */
export function runHaircutFuzz({
  seed,
  iterations,
  hooks,
}: {
  seed: number;
  iterations: number;
  hooks?: HaircutFuzzHooks;
}): HaircutFuzzReport {
  const next = rng(seed);
  const failures: string[] = [];
  const recordFailure = (msg: string) => {
    failures.push(msg);
    hooks?.onInvariantViolation?.(msg);
  };
  for (let i = 0; i < iterations; i++) {
    const amount = BigInt(Math.floor(next() * 1e12));
    const price = BigInt(1 + Math.floor(next() * 1e10));
    const haircut = Math.floor(next() * (MAX_HAIRCUT_BPS + 1));
    const value = haircutValue(amount, price, haircut);
    const gross = (amount * price) / PRICE_SCALE;
    if (value < 0n || value > gross) recordFailure(`bounds: amount=${amount} price=${price} haircut=${haircut}`);
    if (haircut < MAX_HAIRCUT_BPS && haircutValue(amount, price, haircut + 1) > value) {
      recordFailure(`haircut monotonicity: amount=${amount} price=${price} haircut=${haircut}`);
    }
    if (haircutValue(amount + 1n, price, haircut) < value) {
      recordFailure(`amount monotonicity: amount=${amount} price=${price} haircut=${haircut}`);
    }
  }
  const report: HaircutFuzzReport = { iterations, passed: failures.length === 0, failures };
  hooks?.onFuzzCompleted?.(report);
  return report;
}
