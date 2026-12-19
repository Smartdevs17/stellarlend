import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CrossPoolMigrationError,
  CrossPoolMigrationOrchestrator,
  MAX_FEE_BPS,
  NO_DEBT_HEALTH_FACTOR,
  type CrossPoolMigrationConfig,
  type CrossPoolMigrationRequest,
} from '../cross_pool_migration.ts';

function baseConfig(over: Partial<CrossPoolMigrationConfig> = {}): CrossPoolMigrationConfig {
  return {
    minAmount: 1_000n,
    maxAmount: 1_000_000n,
    feeBps: 10n,
    flashloanPremiumBps: 5n,
    cooldownSecs: 60,
    paused: false,
    ...over,
  };
}

function baseRequest(over: Partial<CrossPoolMigrationRequest> = {}): CrossPoolMigrationRequest {
  return {
    borrowerAddress: 'GBORROWER',
    sourcePool: 1,
    destinationPool: 2,
    amount: 100_000n,
    sourceCollateralAfter: 20_000n,
    sourceDebt: 10_000n,
    liquidationThresholdBps: 8_000n,
    lastMigrationSecs: 100,
    nowSecs: 200,
    ...over,
  };
}

function assertMigrationError(fn: () => unknown, expectedCode: string): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof CrossPoolMigrationError);
    assert.equal(err.code, expectedCode);
    return true;
  });
}

test('previews and executes a valid migration with Rust-exact math and hooks', async () => {
  const previewed: bigint[] = [];
  const executed: string[] = [];

  const orchestrator = new CrossPoolMigrationOrchestrator(baseConfig(), {
    onMigrationPreviewed: (e) => previewed.push(e.quote.netCollateralCredited),
    onMigrationExecuted: (e) => executed.push(e.txHash),
  });

  const receipt = await orchestrator.execute(baseRequest(), async () => ({
    migrationId: 'mig-1',
    txHash: '0xabc',
  }));

  assert.equal(receipt.migrationId, 'mig-1');
  assert.equal(receipt.txHash, '0xabc');
  assert.equal(receipt.quote.grossAmount, 100_000n);
  assert.equal(receipt.quote.protocolFee, 100n);
  assert.equal(receipt.quote.flashloanPremium, 50n);
  assert.equal(receipt.quote.netCollateralCredited, 99_850n);
  assert.equal(receipt.quote.sourceHealthFactorBps, 16_000n);
  assert.deepEqual(previewed, [99_850n]);
  assert.deepEqual(executed, ['0xabc']);

  const noDebtQuote = orchestrator.preview(baseRequest({ sourceDebt: 0n }));
  assert.equal(noDebtQuote.sourceHealthFactorBps, NO_DEBT_HEALTH_FACTOR);
});

test('rejects unhealthy source positions, cooldowns, bounds, same pool, and pause', () => {
  const rejected: string[] = [];
  const orchestrator = new CrossPoolMigrationOrchestrator(baseConfig(), {
    onMigrationRejected: (e) => rejected.push(e.code),
  });

  assertMigrationError(
    () => orchestrator.preview(baseRequest({ sourceCollateralAfter: 10_000n, sourceDebt: 10_000n })),
    'UNHEALTHY_SOURCE_POSITION',
  );
  assertMigrationError(
    () => orchestrator.preview(baseRequest({ nowSecs: 145 })),
    'COOLDOWN_NOT_ELAPSED',
  );
  assertMigrationError(
    () => orchestrator.preview(baseRequest({ destinationPool: 1 })),
    'SAME_POOL',
  );
  assertMigrationError(
    () => orchestrator.preview(baseRequest({ amount: 999n })),
    'BELOW_MINIMUM',
  );
  assertMigrationError(
    () => orchestrator.preview(baseRequest({ amount: 1_000_001n })),
    'ABOVE_MAXIMUM',
  );
  assertMigrationError(
    () => orchestrator.preview(baseRequest({ amount: 0n })),
    'INVALID_AMOUNT',
  );

  const paused = new CrossPoolMigrationOrchestrator(baseConfig({ paused: true }), {
    onMigrationRejected: (e) => rejected.push(e.code),
  });
  assertMigrationError(() => paused.preview(baseRequest()), 'PAUSED');

  assert.deepEqual(rejected, [
    'UNHEALTHY_SOURCE_POSITION',
    'COOLDOWN_NOT_ELAPSED',
    'SAME_POOL',
    'BELOW_MINIMUM',
    'ABOVE_MAXIMUM',
    'INVALID_AMOUNT',
    'PAUSED',
  ]);
});

test('validates config and emits failure hook when executor throws', async () => {
  assertMigrationError(
    () => new CrossPoolMigrationOrchestrator(baseConfig({ feeBps: MAX_FEE_BPS + 1n })),
    'INVALID_CONFIG',
  );

  const failures: string[] = [];
  const orchestrator = new CrossPoolMigrationOrchestrator(baseConfig(), {
    onMigrationFailed: (e) => failures.push(e.error),
  });

  await assert.rejects(
    () =>
      orchestrator.execute(baseRequest(), async () => {
        throw new Error('rpc timeout');
      }),
    (err: unknown) => {
      assert.ok(err instanceof CrossPoolMigrationError);
      assert.equal(err.code, 'EXECUTION_FAILED');
      return true;
    },
  );
  assert.deepEqual(failures, ['rpc timeout']);
});
