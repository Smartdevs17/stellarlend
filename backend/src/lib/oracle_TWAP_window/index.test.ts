import { describe, expect, it } from 'vitest';
import {
  computeTwapWindow,
  normalizeTwapWindowPolicy,
  OracleTwapWindowError,
  OracleTwapWindowMonitor,
  sliceTwapWindowObservations,
} from './index';

describe('oracle_TWAP_window reviewable module (#1913)', () => {
  it('computes exact integer time-weighted price with pre-window anchor carrying in', () => {
    const observations = [
      { timestampSecs: 500, price: 1_000n },
      { timestampSecs: 1_300, price: 2_000n },
      { timestampSecs: 1_600, price: 2_000n },
      { timestampSecs: 1_900, price: 4_000n },
    ];
    // Window at nowSecs = 2_000 with windowSeconds = 1_000 => [1_000, 2_000]
    // Segments: [1000..1300]=300*1000 + [1300..1600]=300*2000 + [1600..1900]=300*2000 + [1900..2000]=100*4000
    // Sum = 300_000 + 600_000 + 600_000 + 400_000 = 1_900_000 / 1_000 = 1_900
    const evalResult = computeTwapWindow('xlm', observations, 2_000n, 2_000, {
      windowSeconds: 1_000,
      minObservations: 3,
      maxStalenessSeconds: 200,
      maxDeviationBps: 1_000,
    });

    expect(evalResult.asset).toBe('XLM');
    expect(evalResult.twapPrice).toBe(1_900n);
    expect(evalResult.coveredSeconds).toBe(1_000);
    expect(evalResult.observationCount).toBe(3);
    expect(evalResult.deviationExceeded).toBe(false);
  });

  it('rejects insufficient observations, stale windows, out-of-order samples, and excessive deviation', () => {
    const policy = normalizeTwapWindowPolicy({
      windowSeconds: 600,
      minObservations: 2,
      maxStalenessSeconds: 60,
      maxDeviationBps: 500,
      enforceDeviation: true,
    });

    expect(() =>
      sliceTwapWindowObservations(
        [
          { timestampSecs: 1_200, price: 100n },
          { timestampSecs: 1_100, price: 100n },
        ],
        1_300,
        policy,
      ),
    ).toThrow(OracleTwapWindowError);

    expect(() =>
      computeTwapWindow('usdc', [{ timestampSecs: 1_290, price: 1_000n }], 1_000n, 1_300, policy),
    ).toThrow(OracleTwapWindowError);

    expect(() =>
      computeTwapWindow(
        'usdc',
        [
          { timestampSecs: 1_000, price: 1_000n },
          { timestampSecs: 1_100, price: 1_000n },
        ],
        1_000n,
        1_250,
        policy,
      ),
    ).toThrow(OracleTwapWindowError);

    expect(() =>
      computeTwapWindow(
        'usdc',
        [
          { timestampSecs: 1_200, price: 1_000n },
          { timestampSecs: 1_280, price: 1_000n },
        ],
        1_200n,
        1_300,
        policy,
      ),
    ).toThrow(OracleTwapWindowError);
  });

  it('prunes old observations while retaining a single entry anchor in OracleTwapWindowMonitor', () => {
    const logs: string[] = [];
    const monitor = new OracleTwapWindowMonitor(
      { windowSeconds: 100, minObservations: 2, maxStalenessSeconds: 50 },
      {
        logger: {
          info: (ev) => logs.push(ev),
          warn: (ev) => logs.push(ev),
        },
      },
    );

    monitor.record('XLM', 100n, 800);
    monitor.record('XLM', 120n, 920);
    monitor.record('XLM', 140n, 970);
    monitor.record('XLM', 160n, 1_000);

    expect(monitor.observationCount('XLM')).toBeLessThanOrEqual(4);
    const result = monitor.evaluate('XLM', 150n, 1_010);
    expect(result.observationCount).toBe(3);
    expect(logs).toContain('oracle.twap_window.evaluated');
  });
});
