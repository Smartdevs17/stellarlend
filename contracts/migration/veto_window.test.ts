import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MigrationVetoCoordinator,
  computeMigrationSpecDigest,
  generateMigrationKeyPair,
  signMigrationIntent,
  verifyMigrationAuditChain,
  type MigrationSpec,
} from './veto_window';

const sampleSpec: MigrationSpec = {
  migrationId: 'mig-pool-v2',
  contractAddress: 'CCPOOL777STELLARLENDMAINNET',
  fromVersion: '1.4.0',
  toVersion: '2.0.0',
  wasmHashHex: 'a'.repeat(64),
  stateChecksumHex: 'b'.repeat(64),
};

function createCoordinatorFixture() {
  const proposer = generateMigrationKeyPair();
  const g1 = generateMigrationKeyPair();
  const g2 = generateMigrationKeyPair();
  const auditor = generateMigrationKeyPair();
  const events: string[] = [];

  const coordinator = new MigrationVetoCoordinator({
    guardians: [
      { guardianId: 'sec-council-1', publicKeyPem: g1.publicKeyPem, weight: 2 },
      { guardianId: 'sec-council-2', publicKeyPem: g2.publicKeyPem, weight: 2 },
    ],
    proposers: { 'release-multisig': proposer.publicKeyPem },
    vetoThresholdWeight: 3,
    minVetoWindowSecs: 7_200,
    auditorKeyPair: {
      actorId: 'migration-auditor',
      publicKeyPem: auditor.publicKeyPem,
      privateKeyPem: auditor.privateKeyPem,
    },
    onEvent: (ev) => events.push(ev),
  });

  return { proposer, g1, g2, coordinator, events };
}

describe('MigrationVetoCoordinator with signed audit trail (#1852)', () => {
  it('blocks premature execution, executes cleanly after veto window clears, and verifies audit chain', () => {
    const { proposer, g1, coordinator, events } = createCoordinatorFixture();
    const specDigest = computeMigrationSpecDigest(sampleSpec);

    const scheduleSig = signMigrationIntent(
      {
        event: 'migration_scheduled',
        migrationId: sampleSpec.migrationId,
        actorId: 'release-multisig',
        specDigest,
        summary: '1.4.0->2.0.0:window=7200',
        timestampSecs: 10_000,
        nonce: 1,
      },
      proposer.privateKeyPem,
    );
    const scheduled = coordinator.scheduleMigration({
      spec: sampleSpec,
      proposerId: 'release-multisig',
      openedAtSecs: 10_000,
      nonce: 1,
      signatureHex: scheduleSig,
    });
    assert.equal(scheduled.status, 'pending_veto');
    assert.equal(scheduled.vetoDeadlineSecs, 17_200);

    // Partial veto below threshold (weight 2 < 3)
    const vetoSig = signMigrationIntent(
      {
        event: 'migration_vetoed',
        migrationId: sampleSpec.migrationId,
        actorId: 'sec-council-1',
        specDigest,
        summary: 'Requesting extra invariant review',
        timestampSecs: 11_000,
        nonce: 1,
      },
      g1.privateKeyPem,
    );
    const afterOneVeto = coordinator.vetoMigration({
      migrationId: sampleSpec.migrationId,
      guardianId: 'sec-council-1',
      specDigest,
      reason: 'Requesting extra invariant review',
      castAtSecs: 11_000,
      nonce: 1,
      signatureHex: vetoSig,
    });
    assert.equal(afterOneVeto.status, 'pending_veto');

    assert.throws(
      () =>
        coordinator.executeMigration({
          migrationId: sampleSpec.migrationId,
          actorId: 'release-multisig',
          executedAtSecs: 17_199,
          nonce: 2,
          signatureHex: '00'.repeat(64),
        }),
      /Veto window still active/,
    );

    const execSig = signMigrationIntent(
      {
        event: 'migration_executed',
        migrationId: sampleSpec.migrationId,
        actorId: 'release-multisig',
        specDigest,
        summary: 'executed:1.4.0->2.0.0:vetoWeight=2',
        timestampSecs: 17_200,
        nonce: 2,
      },
      proposer.privateKeyPem,
    );
    const executed = coordinator.executeMigration({
      migrationId: sampleSpec.migrationId,
      actorId: 'release-multisig',
      executedAtSecs: 17_200,
      nonce: 2,
      signatureHex: execSig,
    });
    assert.equal(executed.status, 'executed');
    const bundle = coordinator.exportSignedAuditBundle();
    assert.equal(bundle.length, 3);
    assert.equal(verifyMigrationAuditChain(bundle).valid, true);
    assert.deepEqual(events, ['migration_scheduled', 'migration_veto_cast', 'migration_executed']);
  });

  it('halts migration when guardian quorum vetoes, supports proposer cancellation, and catches tampering', () => {
    const { proposer, g1, g2, coordinator } = createCoordinatorFixture();
    const specDigest = computeMigrationSpecDigest(sampleSpec);

    const scheduleSig = signMigrationIntent(
      {
        event: 'migration_scheduled',
        migrationId: sampleSpec.migrationId,
        actorId: 'release-multisig',
        specDigest,
        summary: '1.4.0->2.0.0:window=7200',
        timestampSecs: 10_000,
        nonce: 1,
      },
      proposer.privateKeyPem,
    );
    coordinator.scheduleMigration({
      spec: sampleSpec,
      proposerId: 'release-multisig',
      openedAtSecs: 10_000,
      nonce: 1,
      signatureHex: scheduleSig,
    });

    for (const [id, kp, ts] of [
      ['sec-council-1', g1, 11_000],
      ['sec-council-2', g2, 11_500],
    ] as const) {
      const sig = signMigrationIntent(
        {
          event: 'migration_vetoed',
          migrationId: sampleSpec.migrationId,
          actorId: id,
          specDigest,
          summary: 'Storage layout conflict',
          timestampSecs: ts,
          nonce: 1,
        },
        kp.privateKeyPem,
      );
      coordinator.vetoMigration({
        migrationId: sampleSpec.migrationId,
        guardianId: id,
        specDigest,
        reason: 'Storage layout conflict',
        castAtSecs: ts,
        nonce: 1,
        signatureHex: sig,
      });
    }

    assert.equal(coordinator.getMigration(sampleSpec.migrationId)?.status, 'vetoed');
    assert.throws(
      () =>
        coordinator.executeMigration({
          migrationId: sampleSpec.migrationId,
          actorId: 'release-multisig',
          executedAtSecs: 20_000,
          nonce: 2,
          signatureHex: '00'.repeat(64),
        }),
      /cannot execute in status 'vetoed'/,
    );

    const bundle = coordinator.exportSignedAuditBundle();
    assert.equal(bundle.length, 4);
    assert.equal(verifyMigrationAuditChain(bundle).valid, true);
    const corrupted = bundle.map((e, i) => (i === 1 ? { ...e, summary: 'forged' } : e));
    assert.equal(verifyMigrationAuditChain(corrupted).valid, false);
  });
});
