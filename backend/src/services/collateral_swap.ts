/**
 * Typed boundary for collateral swap requests and risk-checked quotes (issue #1914).
 *
 * Normalises untrusted / loosely typed swap inputs at a single boundary before
 * any rebalancing calculation or router call runs:
 * - enforces strict asset identifiers and rejects identical from/to assets
 * - parses positive integer `bigint` amounts without floats or whitespace slop
 * - validates slippage/fee basis points and optional AMM router egress via
 *   `assertEgressAllowed` from `../lib/volatility_replay`
 * - checks minimum expected output, max slippage, and post-swap health factor
 * - emits structured logs, metrics, and callbacks on every decision
 */
import {
  assertEgressAllowed,
  EgressDeniedError,
  type EgressAllowListConfig,
} from '../lib/volatility_replay';

export const BPS_DENOMINATOR = 10_000n;
export const MAX_SWAP_SLIPPAGE_BPS = 5_000;
export const MAX_SWAP_FEE_BPS = 1_000;
export const MAX_HAIRCUT_BPS = 9_000;
export const MAX_SWAP_AMOUNT = (1n << 127n) - 1n;

const ACCOUNT_RE = /^[A-Za-z0-9:_-]{1,128}$/;
const ASSET_RE = /^[A-Za-z0-9:_-]{1,64}$/;
const STRICT_UINT_RE = /^(0|[1-9]\d{0,38})$/;

export type CollateralSwapErrorCode =
  | 'INVALID_ACCOUNT'
  | 'INVALID_ASSET'
  | 'IDENTICAL_ASSETS'
  | 'INVALID_AMOUNT'
  | 'INVALID_SLIPPAGE'
  | 'INVALID_QUOTE'
  | 'DISALLOWED_ROUTER'
  | 'SLIPPAGE_EXCEEDED'
  | 'UNSAFE_HEALTH_FACTOR';

export class CollateralSwapError extends Error {
  constructor(
    public readonly code: CollateralSwapErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'CollateralSwapError';
  }
}

export interface RawCollateralSwapInput {
  readonly account: unknown;
  readonly fromAsset: unknown;
  readonly toAsset: unknown;
  readonly amountIn: unknown;
  readonly minAmountOut: unknown;
  readonly maxSlippageBps: unknown;
  readonly routerUrl?: unknown;
}

export interface NormalizedCollateralSwapRequest {
  readonly account: string;
  readonly fromAsset: string;
  readonly toAsset: string;
  readonly amountIn: bigint;
  readonly minAmountOut: bigint;
  readonly maxSlippageBps: number;
  readonly routerUrl?: string;
}

export interface CollateralSwapMarketQuote {
  readonly fromPrice: bigint;
  readonly toPrice: bigint;
  readonly feeBps: number;
  readonly fromHaircutBps?: number;
  readonly toHaircutBps?: number;
  readonly otherCollateralAdjustedValue?: bigint;
  readonly debtValue?: bigint;
  readonly minHealthFactorBps?: number;
}

export interface CollateralSwapPlan {
  readonly request: NormalizedCollateralSwapRequest;
  readonly grossOut: bigint;
  readonly feeAmount: bigint;
  readonly expectedOut: bigint;
  readonly effectiveSlippageBps: number;
  readonly preHealthFactorBps: number | null;
  readonly postHealthFactorBps: number | null;
}

export interface CollateralSwapLogger {
  info(event: string, fields: Record<string, unknown>): void;
  warn(event: string, fields: Record<string, unknown>): void;
}

export interface CollateralSwapMetrics {
  increment(name: string, labels?: Record<string, string>): void;
}

export interface CollateralSwapHooks {
  readonly logger?: CollateralSwapLogger;
  readonly metrics?: CollateralSwapMetrics;
  onNormalized?(request: NormalizedCollateralSwapRequest): void;
  onQuoted?(plan: CollateralSwapPlan): void;
  onRejected?(code: CollateralSwapErrorCode, detail?: string): void;
}

const noopLogger: CollateralSwapLogger = { info: () => {}, warn: () => {} };
const noopMetrics: CollateralSwapMetrics = { increment: () => {} };

function rejectSwap(
  hooks: CollateralSwapHooks,
  code: CollateralSwapErrorCode,
  message: string,
  detail?: string,
): never {
  hooks.onRejected?.(code, detail);
  hooks.metrics?.increment('collateral_swap.rejected', { code });
  hooks.logger?.warn('collateral_swap.rejected', { code, detail, message });
  throw new CollateralSwapError(code, message);
}

/** Parses strict positive integer swap amount from bigint, safe integer, or canonical string. */
export function parsePositiveSwapAmount(value: unknown, field = 'amount'): bigint {
  let parsed: bigint;
  if (typeof value === 'bigint') {
    parsed = value;
  } else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new CollateralSwapError('INVALID_AMOUNT', `${field} must be a safe integer`);
    }
    parsed = BigInt(value);
  } else if (typeof value === 'string') {
    if (!STRICT_UINT_RE.test(value)) {
      throw new CollateralSwapError(
        'INVALID_AMOUNT',
        `${field} must be a canonical decimal integer string`,
      );
    }
    parsed = BigInt(value);
  } else {
    throw new CollateralSwapError('INVALID_AMOUNT', `${field} must be bigint, integer, or string`);
  }

  if (parsed <= 0n || parsed > MAX_SWAP_AMOUNT) {
    throw new CollateralSwapError('INVALID_AMOUNT', `${field} must be in 1..=${MAX_SWAP_AMOUNT}`);
  }
  return parsed;
}

/** Normalises and validates an untyped swap payload into a frozen domain value. */
export function normalizeCollateralSwapRequest(
  raw: RawCollateralSwapInput,
  egressPolicy?: EgressAllowListConfig,
  hooks: CollateralSwapHooks = {},
): NormalizedCollateralSwapRequest {
  if (!raw || typeof raw !== 'object') {
    return rejectSwap(hooks, 'INVALID_ACCOUNT', 'swap input must be an object');
  }
  if (typeof raw.account !== 'string' || !ACCOUNT_RE.test(raw.account)) {
    return rejectSwap(hooks, 'INVALID_ACCOUNT', 'account must be a valid identifier');
  }
  if (typeof raw.fromAsset !== 'string' || !ASSET_RE.test(raw.fromAsset)) {
    return rejectSwap(hooks, 'INVALID_ASSET', 'fromAsset must be a valid asset identifier');
  }
  if (typeof raw.toAsset !== 'string' || !ASSET_RE.test(raw.toAsset)) {
    return rejectSwap(hooks, 'INVALID_ASSET', 'toAsset must be a valid asset identifier');
  }

  const fromAsset = raw.fromAsset.toUpperCase();
  const toAsset = raw.toAsset.toUpperCase();
  if (fromAsset === toAsset) {
    return rejectSwap(hooks, 'IDENTICAL_ASSETS', 'fromAsset and toAsset must differ', fromAsset);
  }

  let amountIn: bigint;
  let minAmountOut: bigint;
  try {
    amountIn = parsePositiveSwapAmount(raw.amountIn, 'amountIn');
    minAmountOut = parsePositiveSwapAmount(raw.minAmountOut, 'minAmountOut');
  } catch (error) {
    const code = error instanceof CollateralSwapError ? error.code : 'INVALID_AMOUNT';
    return rejectSwap(hooks, code, error instanceof Error ? error.message : String(error));
  }

  if (
    typeof raw.maxSlippageBps !== 'number' ||
    !Number.isInteger(raw.maxSlippageBps) ||
    raw.maxSlippageBps < 0 ||
    raw.maxSlippageBps > MAX_SWAP_SLIPPAGE_BPS
  ) {
    return rejectSwap(
      hooks,
      'INVALID_SLIPPAGE',
      `maxSlippageBps must be an integer in 0..=${MAX_SWAP_SLIPPAGE_BPS}`,
    );
  }

  let routerUrl: string | undefined;
  if (raw.routerUrl !== undefined) {
    if (typeof raw.routerUrl !== 'string') {
      return rejectSwap(hooks, 'DISALLOWED_ROUTER', 'routerUrl must be a string URL');
    }
    if (!egressPolicy) {
      return rejectSwap(
        hooks,
        'DISALLOWED_ROUTER',
        'routerUrl requires an explicit egress allow-list policy',
      );
    }
    try {
      routerUrl = assertEgressAllowed(raw.routerUrl, egressPolicy).toString();
    } catch (error) {
      const reason = error instanceof EgressDeniedError ? error.reason : String(error);
      return rejectSwap(hooks, 'DISALLOWED_ROUTER', `router egress denied: ${reason}`, reason);
    }
  }

  const normalized: NormalizedCollateralSwapRequest = Object.freeze({
    account: raw.account,
    fromAsset,
    toAsset,
    amountIn,
    minAmountOut,
    maxSlippageBps: raw.maxSlippageBps,
    ...(routerUrl !== undefined ? { routerUrl } : {}),
  });
  hooks.metrics?.increment('collateral_swap.normalized', { fromAsset, toAsset });
  hooks.logger?.info('collateral_swap.normalized', {
    account: normalized.account,
    fromAsset,
    toAsset,
    maxSlippageBps: normalized.maxSlippageBps,
  });
  hooks.onNormalized?.(normalized);
  return normalized;
}

function assertNonNegativeBps(name: string, value: number, max: number, hooks: CollateralSwapHooks): number {
  if (!Number.isInteger(value) || value < 0 || value > max) {
    rejectSwap(hooks, 'INVALID_QUOTE', `${name} must be an integer in 0..=${max}`);
  }
  return value;
}

function healthBps(adjustedCollateral: bigint, debt: bigint): number | null {
  if (debt === 0n) return null;
  return Number((adjustedCollateral * BPS_DENOMINATOR) / debt);
}

/**
 * Evaluates a normalised swap request against market pricing, slippage limits,
 * and post-swap collateral health factor bounds.
 */
export function quoteCollateralSwap(
  request: NormalizedCollateralSwapRequest,
  quote: CollateralSwapMarketQuote,
  hooks: CollateralSwapHooks = {},
): CollateralSwapPlan {
  if (
    !quote ||
    typeof quote !== 'object' ||
    typeof quote.fromPrice !== 'bigint' ||
    quote.fromPrice <= 0n ||
    typeof quote.toPrice !== 'bigint' ||
    quote.toPrice <= 0n
  ) {
    return rejectSwap(hooks, 'INVALID_QUOTE', 'fromPrice and toPrice must be positive bigints');
  }

  const feeBps = assertNonNegativeBps('feeBps', quote.feeBps, MAX_SWAP_FEE_BPS, hooks);
  const fromHaircutBps = assertNonNegativeBps(
    'fromHaircutBps',
    quote.fromHaircutBps ?? 0,
    MAX_HAIRCUT_BPS,
    hooks,
  );
  const toHaircutBps = assertNonNegativeBps(
    'toHaircutBps',
    quote.toHaircutBps ?? 0,
    MAX_HAIRCUT_BPS,
    hooks,
  );
  const otherCollateralAdjustedValue = quote.otherCollateralAdjustedValue ?? 0n;
  const debtValue = quote.debtValue ?? 0n;
  if (otherCollateralAdjustedValue < 0n || debtValue < 0n) {
    return rejectSwap(hooks, 'INVALID_QUOTE', 'collateral and debt values must be non-negative');
  }
  const minHealthFactorBps = quote.minHealthFactorBps ?? 10_000;
  if (!Number.isInteger(minHealthFactorBps) || minHealthFactorBps < 10_000) {
    return rejectSwap(hooks, 'INVALID_QUOTE', 'minHealthFactorBps must be >= 10000');
  }

  const grossOut = (request.amountIn * quote.fromPrice) / quote.toPrice;
  if (grossOut <= 0n) {
    return rejectSwap(hooks, 'SLIPPAGE_EXCEEDED', 'swap produces zero gross output');
  }
  const feeAmount = (grossOut * BigInt(feeBps)) / BPS_DENOMINATOR;
  const expectedOut = grossOut - feeAmount;
  const effectiveSlippageBps = Number(((grossOut - expectedOut) * BPS_DENOMINATOR) / grossOut);

  if (expectedOut < request.minAmountOut || effectiveSlippageBps > request.maxSlippageBps) {
    return rejectSwap(
      hooks,
      'SLIPPAGE_EXCEEDED',
      `expectedOut=${expectedOut} min=${request.minAmountOut} slippageBps=${effectiveSlippageBps}`,
    );
  }

  const fromValueBefore = request.amountIn * quote.fromPrice;
  const toValueAfter = expectedOut * quote.toPrice;
  const fromAdjusted =
    (fromValueBefore * (BPS_DENOMINATOR - BigInt(fromHaircutBps))) / BPS_DENOMINATOR;
  const toAdjusted =
    (toValueAfter * (BPS_DENOMINATOR - BigInt(toHaircutBps))) / BPS_DENOMINATOR;

  const preHealthFactorBps = healthBps(otherCollateralAdjustedValue + fromAdjusted, debtValue);
  const postHealthFactorBps = healthBps(otherCollateralAdjustedValue + toAdjusted, debtValue);

  if (postHealthFactorBps !== null && postHealthFactorBps < minHealthFactorBps) {
    return rejectSwap(
      hooks,
      'UNSAFE_HEALTH_FACTOR',
      `post-swap health factor ${postHealthFactorBps}bps below ${minHealthFactorBps}bps`,
    );
  }

  const plan: CollateralSwapPlan = Object.freeze({
    request,
    grossOut,
    feeAmount,
    expectedOut,
    effectiveSlippageBps,
    preHealthFactorBps,
    postHealthFactorBps,
  });

  const logger = hooks.logger ?? noopLogger;
  const metrics = hooks.metrics ?? noopMetrics;
  metrics.increment('collateral_swap.quoted', {
    fromAsset: request.fromAsset,
    toAsset: request.toAsset,
  });
  logger.info('collateral_swap.quoted', {
    account: request.account,
    fromAsset: request.fromAsset,
    toAsset: request.toAsset,
    effectiveSlippageBps,
    postHealthFactorBps,
  });
  hooks.onQuoted?.(plan);
  return plan;
}

/** Convenience facade owning normalisation + quoting behind one typed boundary. */
export class CollateralSwapBoundaryService {
  constructor(
    private readonly egressPolicy?: EgressAllowListConfig,
    private readonly hooks: CollateralSwapHooks = {},
  ) {}

  normalize(raw: RawCollateralSwapInput): NormalizedCollateralSwapRequest {
    return normalizeCollateralSwapRequest(raw, this.egressPolicy, this.hooks);
  }

  plan(raw: RawCollateralSwapInput, quote: CollateralSwapMarketQuote): CollateralSwapPlan {
    const normalized = this.normalize(raw);
    return quoteCollateralSwap(normalized, quote, this.hooks);
  }
}
