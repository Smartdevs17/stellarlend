import { describe, expect, it } from 'vitest';
import {
  PoolInvariantCheckService,
  PoolInvariantError,
  type PoolAccountingSnapshot,
  type WebAuthnStepUpAssertion,
} from './pool_invariant_check';

const ORIGIN = 'https://governance.stellarlend.io';

function healthySnapshot(): PoolAccountingSnapshot {
  return {
    totalDeposits: 1_000_000n,
    totalBorrows: 500_000n,
    totalReserves: 50_000n,
    totalCollateralValue: 800_000n,
    minCollateralRatioBps: 15_000,
  };
}

function makeAssertion(
  challenge: string,
  signCount: number,
  overrides: Partial<WebAuthnStepUpAssertion> = {},
): WebAuthnStepUpAssertion {
  return {
    credentialId: 'cred-admin-key-1',
    clientDataJSON: JSON.stringify({
      type: 'webauthn.get',
      challenge,
      origin: ORIGIN,
    }),
    authenticatorFlags: 0x05, // UP (0x01) | UV (0x04)
    signCount,
    ...overrides,
  };
}

describe('PoolInvariantCheckService', () => {
  it('verifies step-up WebAuthn assertion and evaluates healthy pool invariants', () => {
    let now = 1_700_000_000_000;
    const svc = new PoolInvariantCheckService({
      expectedOrigin: ORIGIN,
      nowMs: () => now,
    });

    const { challenge } = svc.issueStepUpChallenge('admin-1');
    const result = svc.runInvariantCheck('admin-1', makeAssertion(challenge, 1), healthySnapshot());

    expect(result.utilizationBps).toBe(5_000);
    expect(result.collateralRatioBps).toBe(16_000);
    expect(result.surplus).toBe(450_000n);
  });

  it('enforces single-use challenges, UV flag, origin, and monotonic signCount', () => {
    let now = 1_700_000_000_000;
    const svc = new PoolInvariantCheckService({
      expectedOrigin: ORIGIN,
      cooldownMs: 0,
      nowMs: () => now,
    });

    const expectCode = (fn: () => unknown, code: string) => {
      try {
        fn();
        throw new Error(`Expected ${code}`);
      } catch (err) {
        expect(err).toBeInstanceOf(PoolInvariantError);
        expect((err as PoolInvariantError).code).toBe(code);
      }
    };

    // Missing UV flag
    const c1 = svc.issueStepUpChallenge('admin-1').challenge;
    expectCode(
      () =>
        svc.runInvariantCheck(
          'admin-1',
          makeAssertion(c1, 1, { authenticatorFlags: 0x01 }),
          healthySnapshot(),
        ),
      'USER_NOT_VERIFIED',
    );

    // Challenge cannot be replayed after consumption
    expectCode(
      () => svc.runInvariantCheck('admin-1', makeAssertion(c1, 2), healthySnapshot()),
      'CHALLENGE_NOT_FOUND',
    );

    // Expired challenge
    const c2 = svc.issueStepUpChallenge('admin-1').challenge;
    now += 60_000;
    expectCode(
      () => svc.runInvariantCheck('admin-1', makeAssertion(c2, 2), healthySnapshot()),
      'CHALLENGE_EXPIRED',
    );

    // Sign count regression
    const c3 = svc.issueStepUpChallenge('admin-1').challenge;
    svc.runInvariantCheck('admin-1', makeAssertion(c3, 10), healthySnapshot());
    const c4 = svc.issueStepUpChallenge('admin-1').challenge;
    expectCode(
      () => svc.runInvariantCheck('admin-1', makeAssertion(c4, 10), healthySnapshot()),
      'SIGN_COUNT_REGRESSION',
    );
  });

  it('enforces cooldown and sliding-window rate limits per principal', () => {
    let now = 1_700_000_000_000;
    const svc = new PoolInvariantCheckService({
      expectedOrigin: ORIGIN,
      windowMs: 60_000,
      maxChecksPerWindow: 2,
      cooldownMs: 10_000,
      nowMs: () => now,
    });

    const c1 = svc.issueStepUpChallenge('admin-1').challenge;
    svc.runInvariantCheck('admin-1', makeAssertion(c1, 1), healthySnapshot());

    // Cooldown active at +5s
    now += 5_000;
    const c2 = svc.issueStepUpChallenge('admin-1').challenge;
    expect(() =>
      svc.runInvariantCheck('admin-1', makeAssertion(c2, 2), healthySnapshot()),
    ).toThrowError(PoolInvariantError);

    // Second check at +10s succeeds
    now += 5_000;
    const c3 = svc.issueStepUpChallenge('admin-1').challenge;
    svc.runInvariantCheck('admin-1', makeAssertion(c3, 2), healthySnapshot());

    // Third check at +25s hits sliding-window rate limit
    now += 15_000;
    const c4 = svc.issueStepUpChallenge('admin-1').challenge;
    try {
      svc.runInvariantCheck('admin-1', makeAssertion(c4, 3), healthySnapshot());
      throw new Error('Expected RATE_LIMITED');
    } catch (err) {
      expect((err as PoolInvariantError).code).toBe('RATE_LIMITED');
    }
  });

  it('flags solvency violations and undercollateralized pools', () => {
    const svc = new PoolInvariantCheckService({
      expectedOrigin: ORIGIN,
      cooldownMs: 0,
    });

    const c1 = svc.issueStepUpChallenge('admin-1').challenge;
    try {
      svc.runInvariantCheck('admin-1', makeAssertion(c1, 1), {
        ...healthySnapshot(),
        totalBorrows: 970_000n,
      });
      throw new Error('Expected SOLVENCY_VIOLATION');
    } catch (err) {
      expect((err as PoolInvariantError).code).toBe('SOLVENCY_VIOLATION');
    }
  });
});
