/**
 * Pure BigInt mirror of `contracts/liquidation/pool_invariant_check` (issue #1992).
 *
 * Verifies liquidation-time pool accounting, cash conservation, solvency,
 * reserve monotonicity, and collateral ratio invariants with observability hooks.
 */

export const BPS_DENOMINATOR = 10_000n;
export const NO_DEBT_CR_BPS = (1n << 127n) - 1n; // i128::MAX
const I128_MAX = (1n << 127n) - 1n;

export type LiquidationInvariantErrorCode =
  | 'INVALID_STATE'
  | 'INVALID_TRANSITION'
  | 'REPAY_EXCEEDS_BORROWS'
  | 'SEIZE_EXCEEDS_COLLATERAL'
  | 'RESERVE_SHRINKAGE'
  | 'CASH_CONSERVATION_VIOLATION'
  | 'SOLVENCY_VIOLATION'
  | 'COLLATERAL_RATIO_REGRESSION'
  | 'OVERFLOW';

export class LiquidationInvariantError extends Error {
  readonly code: LiquidationInvariantErrorCode;
  readonly details?: Readonly<Record<string, bigint | number | string>>;

  constructor(
    code: LiquidationInvariantErrorCode,
    message: string,
    details?: Readonly<Record<string, bigint | number | string>>,
  ) {
    super(message);
    this.name = 'LiquidationInvariantError';
    this.code = code;
    this.details = details;
  }
}

export interface PoolSnapshot {
  totalDeposits: bigint;
  totalBorrows: bigint;
  totalReserves: bigint;
  availableLiquidity: bigint;
  collateralValue: bigint;
}

export interface LiquidationTransition {
  repayAmount: bigint;
  seizeAmount: bigint;
  protocolFeeToReserves: bigint;
  minPostCrBps: bigint;
}

export interface InvariantReport {
  preUtilizationBps: bigint;
  postUtilizationBps: bigint;
  preCollateralRatioBps: bigint;
  postCollateralRatioBps: bigint;
  cashDelta: bigint;
}

export interface PoolInvariantHooks {
  onInvariantPassed?: (event: {
    report: InvariantReport;
    durationMs: number;
  }) => void;
  onInvariantViolated?: (event: {
    code: LiquidationInvariantErrorCode;
    message: string;
    details?: Readonly<Record<string, bigint | number | string>>;
  }) => void;
}

function fail(
  code: LiquidationInvariantErrorCode,
  message: string,
  hooks?: PoolInvariantHooks,
  details?: Readonly<Record<string, bigint | number | string>>,
): never {
  hooks?.onInvariantViolated?.({ code, message, details });
  throw new LiquidationInvariantError(code, message, details);
}

function validateSnapshot(
  s: PoolSnapshot,
  hooks?: PoolInvariantHooks,
): { utilizationBps: bigint; crBps: bigint } {
  if (
    s.totalDeposits < 0n ||
    s.totalBorrows < 0n ||
    s.totalReserves < 0n ||
    s.availableLiquidity < 0n ||
    s.collateralValue < 0n
  ) {
    fail('INVALID_STATE', 'Pool snapshot balances must be non-negative', hooks);
  }

  const liabilities = s.totalBorrows + s.totalReserves;
  if (liabilities > I128_MAX) {
    fail('OVERFLOW', 'Pool liabilities overflow i128', hooks);
  }
  if (liabilities > s.totalDeposits) {
    fail(
      'SOLVENCY_VIOLATION',
      `Borrows + reserves (${liabilities}) exceed deposits (${s.totalDeposits})`,
      hooks,
    );
  }

  const cashSum = s.availableLiquidity + s.totalBorrows;
  if (cashSum > I128_MAX) {
    fail('OVERFLOW', 'Pool cash conservation sum overflows i128', hooks);
  }
  if (cashSum !== s.totalDeposits) {
    fail(
      'CASH_CONSERVATION_VIOLATION',
      `availableLiquidity + totalBorrows (${cashSum}) != totalDeposits (${s.totalDeposits})`,
      hooks,
    );
  }

  let utilizationBps = 0n;
  if (s.totalDeposits > 0n) {
    const scaled = s.totalBorrows * BPS_DENOMINATOR;
    if (scaled > I128_MAX) {
      fail('OVERFLOW', 'Utilization calculation overflows i128', hooks);
    }
    utilizationBps = scaled / s.totalDeposits;
  }

  let crBps = NO_DEBT_CR_BPS;
  if (s.totalBorrows > 0n) {
    const scaled = s.collateralValue * BPS_DENOMINATOR;
    if (scaled > I128_MAX) {
      fail('OVERFLOW', 'Collateral ratio calculation overflows i128', hooks);
    }
    crBps = scaled / s.totalBorrows;
  }

  return { utilizationBps, crBps };
}

/**
 * Verify pre/post pool snapshots against a liquidation transition.
 * Mirrors `contracts/liquidation/pool_invariant_check::verify_liquidation_invariants`.
 */
export function verifyLiquidationInvariants(
  pre: PoolSnapshot,
  post: PoolSnapshot,
  transition: LiquidationTransition,
  hooks?: PoolInvariantHooks,
): InvariantReport {
  const startedAt = performance.now();

  if (
    transition.repayAmount <= 0n ||
    transition.seizeAmount < 0n ||
    transition.protocolFeeToReserves < 0n ||
    transition.minPostCrBps <= 0n ||
    transition.minPostCrBps > BPS_DENOMINATOR * 10n
  ) {
    fail('INVALID_TRANSITION', 'Invalid liquidation transition parameters', hooks);
  }

  const preStats = validateSnapshot(pre, hooks);
  const postStats = validateSnapshot(post, hooks);

  if (transition.repayAmount > pre.totalBorrows) {
    fail('REPAY_EXCEEDS_BORROWS', 'Repay amount exceeds pre-liquidation borrows', hooks);
  }
  if (transition.seizeAmount > pre.collateralValue) {
    fail('SEIZE_EXCEEDS_COLLATERAL', 'Seize amount exceeds pre-liquidation collateral', hooks);
  }

  const expectedBorrows = pre.totalBorrows - transition.repayAmount;
  const expectedCollateral = pre.collateralValue - transition.seizeAmount;
  if (post.totalBorrows !== expectedBorrows || post.collateralValue !== expectedCollateral) {
    fail(
      'INVALID_TRANSITION',
      'Post-liquidation borrows or collateral do not match transition deltas',
      hooks,
    );
  }

  const minReserves = pre.totalReserves + transition.protocolFeeToReserves;
  if (minReserves > I128_MAX) {
    fail('OVERFLOW', 'Expected reserves overflow i128', hooks);
  }
  if (post.totalReserves < minReserves) {
    fail('RESERVE_SHRINKAGE', 'Post-liquidation reserves fell below expected minimum', hooks);
  }

  if (
    post.totalBorrows > 0n &&
    (postStats.crBps < transition.minPostCrBps || postStats.crBps < preStats.crBps)
  ) {
    fail(
      'COLLATERAL_RATIO_REGRESSION',
      `Post CR ${postStats.crBps} bps violates floor (pre=${preStats.crBps}, min=${transition.minPostCrBps})`,
      hooks,
      {
        preCrBps: preStats.crBps,
        postCrBps: postStats.crBps,
        minRequiredBps: transition.minPostCrBps,
      },
    );
  }

  const report: InvariantReport = {
    preUtilizationBps: preStats.utilizationBps,
    postUtilizationBps: postStats.utilizationBps,
    preCollateralRatioBps: preStats.crBps,
    postCollateralRatioBps: postStats.crBps,
    cashDelta: post.availableLiquidity - pre.availableLiquidity,
  };

  hooks?.onInvariantPassed?.({
    report,
    durationMs: performance.now() - startedAt,
  });

  return report;
}
