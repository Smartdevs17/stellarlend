import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BorrowCapError,
  BorrowCapPolicyManager,
  type BorrowCapLogger,
  type BorrowCapMetrics,
  type BorrowCapTracer,
} from '../borrow_cap';

function createFixture() {
  const logs: Array<[string, string, Record<string, unknown>]> = [];
  const counters: Record<string, number> = {};
  const spans: string[] = [];

  const logger: BorrowCapLogger = {
    info: (event, fields) => logs.push(['info', event, fields]),
    warn: (event, fields) => logs.push(['warn', event, fields]),
  };
  const metrics: BorrowCapMetrics = {
    increment: (name, labels) => {
      const k = labels ? `${name}:${Object.values(labels).join(',')}` : name;
      counters[k] = (counters[k] ?? 0) + 1;
    },
    gauge: (name, value) => {
      counters[name] = value;
    },
  };
  const tracer: BorrowCapTracer = {
    startSpan: (name) => ({
      setAttribute: () => {},
      end: () => spans.push(name),
    }),
  };

  const manager = new BorrowCapPolicyManager(logger, metrics, tracer, 60);
  manager.upsertPoolCap(true, {
    poolId: 'xlm-usdc',
    assetCode: 'USDC',
    globalCapStroops: 500_000n,
    defaultTenantShareBps: 2_000, // 100,000n default per-tenant cap
    softWarningBps: 8_500,
  });

  return { manager, logs, counters, spans };
}

const errCode = (fn: () => unknown) => {
  try {
    fn();
  } catch (err) {
    if (err instanceof BorrowCapError) return err.code;
    throw err;
  }
  return undefined;
};

describe('BorrowCapPolicyManager per-tenant policy (#1871)', () => {
  it('enforces admin auth and parameter validation on pool and tenant policy mutations', () => {
    const { manager } = createFixture();
    assert.equal(
      errCode(() =>
        manager.upsertPoolCap(false, {
          poolId: 'xlm-usdc',
          assetCode: 'USDC',
          globalCapStroops: 100n,
          defaultTenantShareBps: 1_000,
          softWarningBps: 8_000,
        }),
      ),
      'UNAUTHORIZED_ADMIN',
    );
    assert.equal(
      errCode(() =>
        manager.upsertTenantPolicy(true, {
          tenantId: 'tenant-1',
          poolId: 'missing-pool',
          tier: 'standard',
        }),
      ),
      'UNKNOWN_POOL',
    );
  });

  it('tracks reservations, prevents concurrent double-draws, commits debt, and releases repayments', () => {
    const { manager, logs, counters, spans } = createFixture();

    const r1 = manager.reserveBorrow('xlm-usdc', 'tenant-alpha', 60_000n, 1_000);
    assert.equal(r1.softWarning, false);

    // In-flight reservation counts against tenant cap (60k + 50k > 100k)
    assert.equal(errCode(() => manager.reserveBorrow('xlm-usdc', 'tenant-alpha', 50_000n, 1_010)), 'TENANT_CAP_EXCEEDED');

    // Soft-warning draw (60k + 30k = 90k -> 9000 bps >= 8500 bps)
    const r2 = manager.reserveBorrow('xlm-usdc', 'tenant-alpha', 30_000n, 1_015);
    assert.equal(r2.softWarning, true);

    manager.commitReservation(r1.reservationId, 1_020);
    // r2 expires after TTL (60s) -> headroom recovers automatically
    const snapAfterExpiry = manager.getTenantSnapshot('xlm-usdc', 'tenant-alpha', 1_080);
    assert.equal(snapAfterExpiry.settledBorrowed, 60_000n);
    assert.equal(snapAfterExpiry.reservedInFlight, 0n);
    assert.equal(snapAfterExpiry.availableHeadroom, 40_000n);

    manager.releaseRepayment('xlm-usdc', 'tenant-alpha', 25_000n);
    assert.equal(manager.getTenantSnapshot('xlm-usdc', 'tenant-alpha', 1_085).settledBorrowed, 35_000n);
    assert.ok(logs.some(([lvl, ev]) => lvl === 'warn' && ev === 'borrow_cap.soft_warning'));
    assert.ok(counters['borrow_cap_commits_total:xlm-usdc'] === 1);
    assert.ok(spans.includes('backend.borrow_cap.reserve'));
  });

  it('honors institutional overrides, cooldowns, single-draw ceilings, suspension, and global pool cap', () => {
    const { manager } = createFixture();
    manager.upsertTenantPolicy(true, {
      tenantId: 'inst-desk',
      poolId: 'xlm-usdc',
      tier: 'institutional',
      hardCapStroops: 450_000n,
      maxSingleDrawStroops: 250_000n,
      cooldownSecs: 120,
      expiresAtSecs: 9_000,
    });

    assert.equal(errCode(() => manager.reserveBorrow('xlm-usdc', 'inst-desk', 300_000n, 2_000)), 'SINGLE_DRAW_EXCEEDED');
    const first = manager.reserveBorrow('xlm-usdc', 'inst-desk', 250_000n, 2_000);
    manager.commitReservation(first.reservationId, 2_010);

    // Cooldown blocks second draw within 120s
    assert.equal(errCode(() => manager.reserveBorrow('xlm-usdc', 'inst-desk', 150_000n, 2_050)), 'COOLDOWN_ACTIVE');
    const second = manager.reserveBorrow('xlm-usdc', 'inst-desk', 200_000n, 2_200);
    manager.commitReservation(second.reservationId, 2_205);

    // Global pool cap is 500k; 450k used by inst-desk -> another tenant asking 80k hits POOL_CAP_EXCEEDED
    assert.equal(errCode(() => manager.reserveBorrow('xlm-usdc', 'tenant-beta', 80_000n, 2_210)), 'POOL_CAP_EXCEEDED');

    manager.setTenantSuspended(true, 'xlm-usdc', 'tenant-beta', true);
    assert.equal(errCode(() => manager.reserveBorrow('xlm-usdc', 'tenant-beta', 10_000n, 2_220)), 'TENANT_SUSPENDED');
    assert.equal(errCode(() => manager.reserveBorrow('xlm-usdc', 'inst-desk', 1_000n, 9_500)), 'POLICY_EXPIRED');
  });
});
