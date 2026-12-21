import assert from 'node:assert/strict';
import test from 'node:test';

import {
  LiquidationInvariantError,
  NO_DEBT_CR_BPS,
  verifyLiquidationInvariants,
  type LiquidationTransition,
  type PoolSnapshot,
} from './pool_invariant_check.ts';

function prePool(): PoolSnapshot {
  return {
    totalDeposits: 100_000n,
    totalBorrows: 50_000n,
    totalReserves: 5_000n,
    availableLiquidity: 50_000n,
    collateralValue: 60_000n,
  };
}

function transition(over: Partial<LiquidationTransition> = {}): LiquidationTransition {
  return {
    repayAmount: 20_000n,
    seizeAmount: 21_000n,
    protocolFeeToReserves: 500n,
    minPostCrBps: 12_500n,
    ...over,
  };
}

function assertInvariantError(fn: () => unknown, expectedCode: string): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof LiquidationInvariantError);
    assert.equal(err.code, expectedCode);
    return true;
  });
}

test('verifies valid liquidation transition and full debt repayment with hooks', () => {
  const passedReports: bigint[] = [];
  const post: PoolSnapshot = {
    totalDeposits: 100_000n,
    totalBorrows: 30_000n,
    totalReserves: 5_500n,
    availableLiquidity: 70_000n,
    collateralValue: 39_000n,
  };

  const report = verifyLiquidationInvariants(prePool(), post, transition(), {
    onInvariantPassed: (e) => passedReports.push(e.report.postCollateralRatioBps),
  });

  assert.equal(report.preUtilizationBps, 5_000n);
  assert.equal(report.postUtilizationBps, 3_000n);
  assert.equal(report.preCollateralRatioBps, 12_000n);
  assert.equal(report.postCollateralRatioBps, 13_000n);
  assert.equal(report.cashDelta, 20_000n);
  assert.deepEqual(passedReports, [13_000n]);

  const postZero: PoolSnapshot = {
    totalDeposits: 100_000n,
    totalBorrows: 0n,
    totalReserves: 6_000n,
    availableLiquidity: 100_000n,
    collateralValue: 8_000n,
  };
  const zeroReport = verifyLiquidationInvariants(
    prePool(),
    postZero,
    transition({ repayAmount: 50_000n, seizeAmount: 52_000n, protocolFeeToReserves: 1_000n }),
  );
  assert.equal(zeroReport.postCollateralRatioBps, NO_DEBT_CR_BPS);
});

test('rejects solvency, cash conservation, reserve shrinkage, and invalid state', () => {
  const violated: string[] = [];
  const hooks = {
    onInvariantViolated: (e: { code: string }) => violated.push(e.code),
  };

  assertInvariantError(
    () =>
      verifyLiquidationInvariants(
        { ...prePool(), availableLiquidity: 49_999n },
        prePool(),
        transition(),
        hooks,
      ),
    'CASH_CONSERVATION_VIOLATION',
  );
  assertInvariantError(
    () =>
      verifyLiquidationInvariants(
        { ...prePool(), totalBorrows: 96_000n, availableLiquidity: 4_000n },
        prePool(),
        transition(),
        hooks,
      ),
    'SOLVENCY_VIOLATION',
  );
  assertInvariantError(
    () =>
      verifyLiquidationInvariants(
        prePool(),
        {
          totalDeposits: 100_000n,
          totalBorrows: 30_000n,
          totalReserves: 5_400n,
          availableLiquidity: 70_000n,
          collateralValue: 39_000n,
        },
        transition(),
        hooks,
      ),
    'RESERVE_SHRINKAGE',
  );
  assertInvariantError(
    () =>
      verifyLiquidationInvariants(
        prePool(),
        { ...prePool(), totalReserves: -1n },
        transition(),
        hooks,
      ),
    'INVALID_STATE',
  );

  assert.deepEqual(violated, [
    'CASH_CONSERVATION_VIOLATION',
    'SOLVENCY_VIOLATION',
    'RESERVE_SHRINKAGE',
    'INVALID_STATE',
  ]);
});

test('rejects repay/seize bounds and collateral ratio regressions', () => {
  assertInvariantError(
    () => verifyLiquidationInvariants(prePool(), prePool(), transition({ repayAmount: 60_000n })),
    'REPAY_EXCEEDS_BORROWS',
  );
  assertInvariantError(
    () => verifyLiquidationInvariants(prePool(), prePool(), transition({ seizeAmount: 70_000n })),
    'SEIZE_EXCEEDS_COLLATERAL',
  );
  assertInvariantError(
    () =>
      verifyLiquidationInvariants(
        prePool(),
        {
          totalDeposits: 100_000n,
          totalBorrows: 30_000n,
          totalReserves: 5_500n,
          availableLiquidity: 70_000n,
          collateralValue: 35_000n,
        },
        transition({ seizeAmount: 25_000n }),
      ),
    'COLLATERAL_RATIO_REGRESSION',
  );
});
