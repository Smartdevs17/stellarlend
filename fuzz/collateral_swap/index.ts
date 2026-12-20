/**
 * Deterministic seeded fuzz harness for `backend/src/services/collateral_swap.ts`
 * (issue #1914).
 *
 * Reuses `prng` from `fuzz/delegate_record` and verifies swap conservation,
 * slippage bounds, post-swap health-factor preservation, and rejection of
 * malformed or identical-asset boundary payloads.
 */
import {
  CollateralSwapBoundaryService,
  CollateralSwapError,
  quoteCollateralSwap,
  type CollateralSwapErrorCode,
} from '../../backend/src/services/collateral_swap';
import { prng } from '../delegate_record/index';

export interface CollateralSwapFuzzReport {
  readonly seed: number;
  readonly iterations: number;
  readonly passed: boolean;
  readonly failures: readonly string[];
}

const ASSETS = ['XLM', 'USDC', 'ETH', 'BTC'] as const;

function errorCodeOf(fn: () => unknown): CollateralSwapErrorCode | 'OK' | 'UNEXPECTED' {
  try {
    fn();
    return 'OK';
  } catch (error) {
    if (error instanceof CollateralSwapError) return error.code;
    return 'UNEXPECTED';
  }
}

export function runCollateralSwapFuzz({
  seed,
  iterations,
}: {
  seed: number;
  iterations: number;
}): CollateralSwapFuzzReport {
  const rand = prng(seed);
  const failures: string[] = [];
  const service = new CollateralSwapBoundaryService({
    allowedHosts: ['amm.stellarlend.test'],
  });

  for (let i = 0; i < iterations && failures.length < 10; i += 1) {
    const fromIdx = Math.floor(rand() * ASSETS.length);
    const toIdx = (fromIdx + 1 + Math.floor(rand() * (ASSETS.length - 1))) % ASSETS.length;
    const fromAsset = ASSETS[fromIdx]!;
    const toAsset = ASSETS[toIdx]!;

    const amountIn = BigInt(1_000 + Math.floor(rand() * 1_000_000));
    const fromPrice = BigInt(100 + Math.floor(rand() * 10_000));
    const toPrice = BigInt(100 + Math.floor(rand() * 10_000));
    const feeBps = Math.floor(rand() * 101); // 0..=100 bps
    const maxSlippageBps = Math.max(feeBps, 200);
    const fromHaircutBps = Math.floor(rand() * 2_000);
    const toHaircutBps = Math.min(fromHaircutBps, Math.floor(rand() * 2_000));

    // Hostile identical-asset case must always fail cleanly at boundary.
    if (
      errorCodeOf(() =>
        service.normalize({
          account: `acct-${i}`,
          fromAsset,
          toAsset: fromAsset.toLowerCase(),
          amountIn,
          minAmountOut: 1n,
          maxSlippageBps,
        }),
      ) !== 'IDENTICAL_ASSETS'
    ) {
      failures.push(`identical asset accepted at iter=${i}`);
      continue;
    }

    // Disallowed router URL must fail at boundary.
    if (
      errorCodeOf(() =>
        service.normalize({
          account: `acct-${i}`,
          fromAsset,
          toAsset,
          amountIn,
          minAmountOut: 1n,
          maxSlippageBps,
          routerUrl: 'https://localhost/quote',
        }),
      ) !== 'DISALLOWED_ROUTER'
    ) {
      failures.push(`private router URL accepted at iter=${i}`);
      continue;
    }

    let request;
    try {
      request = service.normalize({
        account: `acct-${i}`,
        fromAsset,
        toAsset,
        amountIn,
        minAmountOut: 1n,
        maxSlippageBps,
        routerUrl: 'https://amm.stellarlend.test/quote',
      });
    } catch (error) {
      failures.push(`valid normalize failed iter=${i}: ${String(error)}`);
      continue;
    }

    const expectedGross = (amountIn * fromPrice) / toPrice;
    if (expectedGross <= 0n) continue;

    try {
      const plan = quoteCollateralSwap(request, {
        fromPrice,
        toPrice,
        feeBps,
        fromHaircutBps,
        toHaircutBps,
        otherCollateralAdjustedValue: 1_000_000n,
        debtValue: 100_000n,
        minHealthFactorBps: 10_000,
      });
      if (plan.expectedOut + plan.feeAmount !== plan.grossOut) {
        failures.push(`fee conservation broken at iter=${i}`);
      }
      if (plan.expectedOut < request.minAmountOut) {
        failures.push(`minAmountOut violated at iter=${i}`);
      }
      if (plan.effectiveSlippageBps > request.maxSlippageBps) {
        failures.push(`maxSlippageBps violated at iter=${i}`);
      }
      if (plan.postHealthFactorBps !== null && plan.postHealthFactorBps < 10_000) {
        failures.push(`health factor invariant broken at iter=${i}`);
      }
    } catch (error) {
      if (!(error instanceof CollateralSwapError && error.code === 'UNSAFE_HEALTH_FACTOR')) {
        failures.push(`unexpected quote error iter=${i}: ${String(error)}`);
      }
    }
  }

  return Object.freeze({
    seed,
    iterations,
    passed: failures.length === 0,
    failures: Object.freeze(failures),
  });
}
