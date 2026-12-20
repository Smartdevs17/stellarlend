import { describe, expect, it, vi } from 'vitest';
import {
  OracleTwapWindowAdapter,
  TwapWindowError,
  type PriceObservation,
  type TwapObservationSource,
  type TwapWindowTelemetry,
  type TwapWindowErrorCode,
} from '../../contracts/flashloan/oracle_TWAP_window';

function source(observations: readonly PriceObservation[]): TwapObservationSource {
  return {
    getObservations: () => observations,
  };
}

function expectTwapError(
  action: () => unknown,
  expectedCode: TwapWindowErrorCode
): TwapWindowError {
  try {
    action();
  } catch (error) {
    if (!(error instanceof TwapWindowError)) {
      throw error;
    }
    expect(error.code).toBe(expectedCode);
    return error;
  }
  throw new Error(`expected TWAP error ${expectedCode}`);
}

describe('flash-loan oracle TWAP window adapter (#1910)', () => {
  it('computes piecewise-constant TWAP and reports the accepted result', () => {
    const onSuccess = vi.fn();
    const onFailure = vi.fn();
    const telemetry: TwapWindowTelemetry = { onSuccess, onFailure };
    const adapter = new OracleTwapWindowAdapter(
      source([
        { price: 100n, timestampSeconds: 950 },
        { price: 200n, timestampSeconds: 1_020 },
      ]),
      {
        windowSeconds: 100,
        minObservations: 2,
        maxObservations: 4,
        maxStalenessSeconds: 100,
      },
      telemetry
    );

    const result = adapter.compute('XLM', 1_100);
    expect(result).toEqual({
      asset: 'XLM',
      twap: 180n,
      windowStartSeconds: 1_000,
      windowEndSeconds: 1_100,
      dataPoints: 2,
    });
    expect(Object.isFrozen(result)).toBe(true);
    expect(onSuccess).toHaveBeenCalledWith(result);
    expect(onFailure).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'missing window anchor',
      observations: [
        { price: 100n, timestampSeconds: 1_001 },
        { price: 200n, timestampSeconds: 1_020 },
      ],
      code: 'MISSING_WINDOW_ANCHOR',
    },
    {
      name: 'non-positive price',
      observations: [
        { price: 100n, timestampSeconds: 990 },
        { price: 0n, timestampSeconds: 1_020 },
      ],
      code: 'INVALID_PRICE',
    },
    {
      name: 'out-of-order observations',
      observations: [
        { price: 100n, timestampSeconds: 990 },
        { price: 200n, timestampSeconds: 980 },
      ],
      code: 'NON_MONOTONIC_OBSERVATIONS',
    },
    {
      name: 'future observation',
      observations: [
        { price: 100n, timestampSeconds: 990 },
        { price: 200n, timestampSeconds: 1_101 },
      ],
      code: 'FUTURE_OBSERVATION',
    },
    {
      name: 'stale latest observation',
      observations: [
        { price: 100n, timestampSeconds: 950 },
        { price: 200n, timestampSeconds: 1_020 },
      ],
      code: 'STALE_OBSERVATION',
    },
    {
      name: 'stale window anchor',
      observations: [
        { price: 100n, timestampSeconds: 850 },
        { price: 200n, timestampSeconds: 1_020 },
      ],
      code: 'STALE_OBSERVATION',
    },
  ] as const)('rejects $name with typed error', ({ observations, code }) => {
    const onFailure = vi.fn();
    const adapter = new OracleTwapWindowAdapter(
      source(observations),
      {
        windowSeconds: 100,
        minObservations: 2,
        maxObservations: 4,
        maxStalenessSeconds: 50,
      },
      { onSuccess: vi.fn(), onFailure }
    );

    expectTwapError(() => adapter.compute('XLM', 1_100), code);
    expect(onFailure).toHaveBeenCalledWith('XLM', expect.objectContaining({ code }));
  });

  it('enforces input bounds and converts source exceptions to explicit errors', () => {
    const tooMany = new OracleTwapWindowAdapter(
      source([
        { price: 100n, timestampSeconds: 950 },
        { price: 110n, timestampSeconds: 980 },
        { price: 120n, timestampSeconds: 1_000 },
        { price: 130n, timestampSeconds: 1_020 },
        { price: 140n, timestampSeconds: 1_050 },
      ]),
      { windowSeconds: 100, maxObservations: 4, maxStalenessSeconds: 100 }
    );
    expectTwapError(() => tooMany.compute('XLM', 1_100), 'TOO_MANY_OBSERVATIONS');

    const failingSource: TwapObservationSource = {
      getObservations: () => {
        throw new Error('RPC unavailable');
      },
    };
    const unavailable = new OracleTwapWindowAdapter(failingSource, {
      windowSeconds: 100,
      maxStalenessSeconds: 100,
    });
    expectTwapError(() => unavailable.compute('XLM', 1_100), 'SOURCE_UNAVAILABLE');
  });

  it('rejects invalid configuration, time, and insufficient history', () => {
    expectTwapError(
      () =>
        new OracleTwapWindowAdapter(source([]), {
          windowSeconds: 0,
        }),
      'INVALID_CONFIG'
    );

    const adapter = new OracleTwapWindowAdapter(source([]), {
      windowSeconds: 100,
    });
    expectTwapError(() => adapter.compute('XLM', 50), 'WINDOW_START_UNDERFLOW');
    expectTwapError(() => adapter.compute('XLM', 1_100), 'INSUFFICIENT_OBSERVATIONS');
  });
});
