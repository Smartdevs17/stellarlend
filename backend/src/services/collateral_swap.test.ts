import { describe, expect, it } from 'vitest';
import {
  CollateralSwapBoundaryService,
  CollateralSwapError,
  normalizeCollateralSwapRequest,
  quoteCollateralSwap,
} from './collateral_swap';

describe('collateral_swap typed boundary (#1914)', () => {
  it('normalises valid inputs, enforces router egress, and quotes health-safe swaps', () => {
    const events: string[] = [];
    const service = new CollateralSwapBoundaryService(
      { allowedHosts: ['router.stellarlend.test'] },
      {
        logger: {
          info: (ev) => events.push(ev),
          warn: (ev) => events.push(ev),
        },
      },
    );

    const plan = service.plan(
      {
        account: 'user-1',
        fromAsset: 'xlm',
        toAsset: 'usdc',
        amountIn: '1000',
        minAmountOut: 495n,
        maxSlippageBps: 100,
        routerUrl: 'https://router.stellarlend.test/v1/quote',
      },
      {
        fromPrice: 1_000_000n,
        toPrice: 2_000_000n,
        feeBps: 50,
        fromHaircutBps: 1_000,
        toHaircutBps: 500,
        otherCollateralAdjustedValue: 100_000_000n,
        debtValue: 500_000_000n,
        minHealthFactorBps: 10_000,
      },
    );

    expect(plan.request.fromAsset).toBe('XLM');
    expect(plan.request.toAsset).toBe('USDC');
    expect(plan.grossOut).toBe(500n);
    expect(plan.feeAmount).toBe(2n);
    expect(plan.expectedOut).toBe(498n);
    expect(plan.effectiveSlippageBps).toBe(40);
    expect(plan.postHealthFactorBps).toBeGreaterThanOrEqual(10_000);
    expect(events).toEqual(['collateral_swap.normalized', 'collateral_swap.quoted']);
  });

  it('rejects malformed amounts, identical assets, disallowed routers, slippage violations, and unsafe health', () => {
    expect(() =>
      normalizeCollateralSwapRequest({
        account: 'user-1',
        fromAsset: 'xlm',
        toAsset: 'XLM',
        amountIn: 100,
        minAmountOut: 90,
        maxSlippageBps: 100,
      }),
    ).toThrow(CollateralSwapError);

    expect(() =>
      normalizeCollateralSwapRequest({
        account: 'user-1',
        fromAsset: 'xlm',
        toAsset: 'usdc',
        amountIn: '10.5',
        minAmountOut: 1,
        maxSlippageBps: 100,
      }),
    ).toThrow(CollateralSwapError);

    expect(() =>
      normalizeCollateralSwapRequest(
        {
          account: 'user-1',
          fromAsset: 'xlm',
          toAsset: 'usdc',
          amountIn: 100,
          minAmountOut: 1,
          maxSlippageBps: 100,
          routerUrl: 'https://127.0.0.1/quote',
        },
        { allowedHosts: ['router.stellarlend.test'] },
      ),
    ).toThrow(CollateralSwapError);

    const normalized = normalizeCollateralSwapRequest({
      account: 'user-1',
      fromAsset: 'xlm',
      toAsset: 'usdc',
      amountIn: 1_000n,
      minAmountOut: 900n,
      maxSlippageBps: 200,
    });

    expect(() =>
      quoteCollateralSwap(normalized, {
        fromPrice: 1_000n,
        toPrice: 1_000n,
        feeBps: 500,
      }),
    ).toThrow(CollateralSwapError);

    expect(() =>
      quoteCollateralSwap(
        normalizeCollateralSwapRequest({
          account: 'user-2',
          fromAsset: 'usdc',
          toAsset: 'xlm',
          amountIn: 1_000n,
          minAmountOut: 990n,
          maxSlippageBps: 100,
        }),
        {
          fromPrice: 1_000n,
          toPrice: 1_000n,
          feeBps: 10,
          fromHaircutBps: 0,
          toHaircutBps: 5_000,
          otherCollateralAdjustedValue: 0n,
          debtValue: 900_000n,
          minHealthFactorBps: 10_000,
        },
      ),
    ).toThrow(CollateralSwapError);
  });
});
