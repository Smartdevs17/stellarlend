import { describe, expect, it } from 'vitest';
import type { Clock } from '../clock';
import {
  VolatilityReplayError,
  VolatilityReplayGuard,
  signVolatilityPayload,
  type VolatilityPayload,
} from '../volatility_replay';

function fakeClock(initialSecs = 1_700_000_000): Clock & { advanceSecs(s: number): void } {
  let secs = initialSecs;
  return {
    nowMilliseconds: () => secs * 1_000,
    nowSeconds: () => secs,
    nowDate: () => new Date(secs * 1_000),
    advanceSecs(s: number) {
      secs += s;
    },
  };
}

const SECRET = 'test-auction-volatility-hmac-secret';
const DOMAIN = 'stellarlend:auction:volatility:v1';

function buildSigned(
  overrides: Partial<Omit<VolatilityPayload, 'signatureHex'>> = {},
  secret = SECRET,
): VolatilityPayload {
  const base: Omit<VolatilityPayload, 'signatureHex'> = {
    domainTag: DOMAIN,
    feedId: 'XLM-USDC',
    epoch: 1,
    nonce: 1,
    volatilityBps: 1_250,
    timestampSecs: 1_700_000_000,
    ...overrides,
  };
  return {
    ...base,
    signatureHex: signVolatilityPayload(base, secret),
  };
}

describe('VolatilityReplayGuard', () => {
  it('accepts signed monotonic payloads and emits observability events', () => {
    const clock = fakeClock();
    const logs: string[] = [];
    const counters: Array<{ name: string; labels?: Record<string, string | number> }> = [];

    const guard = new VolatilityReplayGuard({
      domainTag: DOMAIN,
      hmacSecret: SECRET,
      clock,
      logger: {
        info: (e) => logs.push(`info:${e}`),
        warn: (e) => logs.push(`warn:${e}`),
        error: (e) => logs.push(`error:${e}`),
      },
      metrics: {
        increment: (name, labels) => counters.push({ name, labels }),
      },
    });

    expect(guard.verifyAndConsume(buildSigned({ nonce: 1, volatilityBps: 1_200 }))).toBe(1_200);
    clock.advanceSecs(5);
    expect(
      guard.verifyAndConsume(buildSigned({ nonce: 2, volatilityBps: 1_500, timestampSecs: clock.nowSeconds() })),
    ).toBe(1_500);

    expect(guard.getFeedState('XLM-USDC')).toEqual({
      feedId: 'XLM-USDC',
      lastEpoch: 1,
      lastNonce: 2,
      lastTimestampSecs: 1_700_000_005,
      seenCount: 2,
    });
    expect(logs).toEqual([
      'info:auction.volatility_replay.accepted',
      'info:auction.volatility_replay.accepted',
    ]);
    expect(counters).toHaveLength(2);
  });

  it('rejects duplicate nonces, regressed nonces, and forged signatures', () => {
    const clock = fakeClock();
    const guard = new VolatilityReplayGuard({
      domainTag: DOMAIN,
      hmacSecret: SECRET,
      clock,
    });

    guard.verifyAndConsume(buildSigned({ nonce: 3 }));

    expect(() => guard.verifyAndConsume(buildSigned({ nonce: 3 }))).toThrowError(
      VolatilityReplayError,
    );
    try {
      guard.verifyAndConsume(buildSigned({ nonce: 2 }));
    } catch (err) {
      expect(err).toBeInstanceOf(VolatilityReplayError);
      expect((err as VolatilityReplayError).code).toBe('NONCE_REPLAY');
    }

    try {
      guard.verifyAndConsume(buildSigned({ nonce: 4 }, 'wrong-secret'));
    } catch (err) {
      expect((err as VolatilityReplayError).code).toBe('INVALID_SIGNATURE');
    }
  });

  it('rejects domain mismatch, stale timestamps, future skew, excessive nonce gap, and out-of-bounds volatility', () => {
    const clock = fakeClock();
    const guard = new VolatilityReplayGuard({
      domainTag: DOMAIN,
      hmacSecret: SECRET,
      maxVolatilityBps: 3_000,
      maxStalenessSecs: 30,
      maxClockSkewSecs: 5,
      maxNonceGap: 4,
      clock,
    });

    const expectCode = (payload: VolatilityPayload, expected: string) => {
      try {
        guard.verifyAndConsume(payload);
        throw new Error(`Expected ${expected}`);
      } catch (err) {
        expect(err).toBeInstanceOf(VolatilityReplayError);
        expect((err as VolatilityReplayError).code).toBe(expected);
      }
    };

    expectCode(buildSigned({ domainTag: 'other-domain', nonce: 1 }), 'DOMAIN_MISMATCH');
    expectCode(buildSigned({ nonce: 0 }), 'ZERO_NONCE');
    expectCode(buildSigned({ nonce: 1, timestampSecs: clock.nowSeconds() - 60 }), 'STALE_SNAPSHOT');
    expectCode(buildSigned({ nonce: 1, timestampSecs: clock.nowSeconds() + 20 }), 'FUTURE_TIMESTAMP');
    expectCode(buildSigned({ nonce: 1, volatilityBps: 3_001 }), 'VOLATILITY_OUT_OF_BOUNDS');

    guard.verifyAndConsume(buildSigned({ nonce: 1 }));
    expectCode(buildSigned({ nonce: 10 }), 'NONCE_GAP_TOO_LARGE');
  });
});
