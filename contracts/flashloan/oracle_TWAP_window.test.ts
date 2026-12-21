import { describe, expect, it } from 'vitest';
import { FlashloanOracleTwapGuard, OracleTwapWindowError } from './oracle_TWAP_window';

describe('flashloan oracle_TWAP_window guard (#1913)', () => {
  it('permits flashloan valuation within TWAP deviation policy and rejects spot spikes', () => {
    const guard = new FlashloanOracleTwapGuard({
      windowSeconds: 600,
      minObservations: 2,
      maxStalenessSeconds: 60,
      maxDeviationBps: 300,
    });

    guard.recordObservation('XLM', 1_000n, 1_000);
    guard.recordObservation('XLM', 1_020n, 1_100);
    guard.recordObservation('XLM', 1_010n, 1_200);

    const safe = guard.assertSafeForFlashloan({
      asset: 'XLM',
      spotPrice: 1_025n,
      nowSecs: 1_220,
    });
    expect(safe.deviationExceeded).toBe(false);

    expect(() =>
      guard.assertSafeForFlashloan({
        asset: 'XLM',
        spotPrice: 1_200n,
        nowSecs: 1_220,
      }),
    ).toThrow(OracleTwapWindowError);
  });

  it('supports stateless observation slices when passed explicitly', () => {
    const guard = new FlashloanOracleTwapGuard({
      windowSeconds: 300,
      minObservations: 2,
      maxStalenessSeconds: 30,
      maxDeviationBps: 500,
    });

    const evalRes = guard.assertSafeForFlashloan({
      asset: 'USDC',
      spotPrice: 10_000_000n,
      nowSecs: 2_010,
      observations: [
        { timestampSecs: 1_800, price: 10_000_000n },
        { timestampSecs: 2_000, price: 10_000_000n },
      ],
    });
    expect(evalRes.twapPrice).toBe(10_000_000n);
  });
});
