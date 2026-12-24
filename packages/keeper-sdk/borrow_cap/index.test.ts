import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BorrowCapPolicyError,
  computeEffectiveTenantCap,
  evaluateTenantBorrowCap,
  scanPoolTenantHeadroom,
  type PoolBorrowCapConfig,
  type TenantBorrowCapPolicy,
} from './index';

const basePool: PoolBorrowCapConfig = {
  poolId: 'usdc-main',
  assetCode: 'USDC',
  globalMaxBorrowed: 1_000_000n,
  defaultTenantShareBps: 2_000, // 20% = 200,000n
  softWarningBps: 8_000,
};

describe('keeper-sdk per-tenant borrow cap policy (#1871)', () => {
  it('derives default share caps and explicit institutional overrides accurately', () => {
    assert.equal(computeEffectiveTenantCap(basePool), 200_000n);
    const instPolicy: TenantBorrowCapPolicy = {
      tenantId: 'tenant-inst',
      poolId: 'usdc-main',
      tier: 'institutional',
      hardCapStroops: 450_000n,
    };
    assert.equal(computeEffectiveTenantCap(basePool, instPolicy), 450_000n);
  });

  it('approves valid draws, triggers soft warnings near threshold, and emits telemetry', () => {
    const logs: string[] = [];
    const counters: Record<string, number> = {};
    const spans: string[] = [];

    const decision = evaluateTenantBorrowCap(
      basePool,
      {
        tenantId: 'tenant-a',
        poolId: 'usdc-main',
        requestedStroops: 70_000n,
        currentTenantBorrowed: 100_000n,
        currentPoolBorrowed: 300_000n,
        nowSecs: 5_000,
      },
      undefined,
      {
        logger: { info: (e) => logs.push(e), warn: (e) => logs.push(e) },
        metrics: {
          increment: (n) => {
            counters[n] = (counters[n] ?? 0) + 1;
          },
        },
        tracer: {
          startSpan: (name) => ({
            setAttribute: () => {},
            end: () => spans.push(name),
          }),
        },
      },
    );

    assert.equal(decision.allowed, true);
    assert.equal(decision.softWarningTriggered, true); // 170k / 200k = 8500 bps >= 8000 bps
    assert.equal(decision.remainingTenantHeadroom, 30_000n);
    assert.equal(decision.remainingPoolHeadroom, 630_000n);
    assert.deepEqual(logs, ['borrow_cap.soft_warning']);
    assert.equal(counters.borrow_cap_allowed_total, 1);
    assert.equal(counters.borrow_cap_soft_warning_total, 1);
    assert.deepEqual(spans, ['keeper.borrow_cap.evaluate']);
  });

  it('enforces freeze, suspension, expiry, cooldown, single-draw, tenant cap, and global pool cap', () => {
    assert.equal(
      evaluateTenantBorrowCap(
        { ...basePool, emergencyFrozen: true },
        { tenantId: 't1', poolId: 'usdc-main', requestedStroops: 10n, currentTenantBorrowed: 0n, currentPoolBorrowed: 0n, nowSecs: 100 },
      ).rejectionCode,
      'POOL_EMERGENCY_FROZEN',
    );

    const basePolicy: TenantBorrowCapPolicy = {
      tenantId: 't1',
      poolId: 'usdc-main',
      tier: 'isolated',
      hardCapStroops: 100_000n,
      maxSingleDrawStroops: 40_000n,
      cooldownSecs: 300,
      expiresAtSecs: 10_000,
    };

    assert.equal(
      evaluateTenantBorrowCap(
        basePool,
        { tenantId: 't1', poolId: 'usdc-main', requestedStroops: 10n, currentTenantBorrowed: 0n, currentPoolBorrowed: 0n, nowSecs: 100 },
        { ...basePolicy, suspended: true },
      ).rejectionCode,
      'TENANT_SUSPENDED',
    );

    assert.equal(
      evaluateTenantBorrowCap(
        basePool,
        { tenantId: 't1', poolId: 'usdc-main', requestedStroops: 10n, currentTenantBorrowed: 0n, currentPoolBorrowed: 0n, nowSecs: 10_000 },
        basePolicy,
      ).rejectionCode,
      'POLICY_EXPIRED',
    );

    assert.equal(
      evaluateTenantBorrowCap(
        basePool,
        {
          tenantId: 't1',
          poolId: 'usdc-main',
          requestedStroops: 10n,
          currentTenantBorrowed: 0n,
          currentPoolBorrowed: 0n,
          lastTenantBorrowAtSecs: 850,
          nowSecs: 1_000,
        },
        basePolicy,
      ).rejectionCode,
      'COOLDOWN_ACTIVE',
    );

    assert.equal(
      evaluateTenantBorrowCap(
        basePool,
        { tenantId: 't1', poolId: 'usdc-main', requestedStroops: 50_000n, currentTenantBorrowed: 0n, currentPoolBorrowed: 0n, nowSecs: 2_000 },
        basePolicy,
      ).rejectionCode,
      'SINGLE_DRAW_LIMIT_EXCEEDED',
    );

    assert.equal(
      evaluateTenantBorrowCap(
        basePool,
        { tenantId: 't1', poolId: 'usdc-main', requestedStroops: 30_000n, currentTenantBorrowed: 80_000n, currentPoolBorrowed: 80_000n, nowSecs: 2_000 },
        basePolicy,
      ).rejectionCode,
      'TENANT_CAP_EXCEEDED',
    );

    assert.equal(
      evaluateTenantBorrowCap(
        basePool,
        { tenantId: 't1', poolId: 'usdc-main', requestedStroops: 30_000n, currentTenantBorrowed: 10_000n, currentPoolBorrowed: 985_000n, nowSecs: 2_000 },
        basePolicy,
      ).rejectionCode,
      'GLOBAL_POOL_CAP_EXCEEDED',
    );

    assert.throws(
      () =>
        evaluateTenantBorrowCap(basePool, {
          tenantId: 'bad id!',
          poolId: 'usdc-main',
          requestedStroops: 10n,
          currentTenantBorrowed: 0n,
          currentPoolBorrowed: 0n,
          nowSecs: 100,
        }),
      BorrowCapPolicyError,
    );

    const reports = scanPoolTenantHeadroom(basePool, [
      { tenantId: 't-healthy', borrowedStroops: 50_000n },
      { tenantId: 't-maxed', borrowedStroops: 200_000n },
    ]);
    assert.equal(reports[0]?.exhausted, false);
    assert.equal(reports[1]?.exhausted, true);
  });
});
