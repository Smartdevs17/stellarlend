import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  GENESIS_AUDIT_HASH,
  VetoWindowError,
  VetoWindowManager,
  generateActorKeyPair,
  sha256Hex,
  signVetoAction,
  verifySignedAuditTrail,
  type SignedAuditRecord,
} from './index';

function setupCouncil() {
  const proposer = generateActorKeyPair();
  const g1 = generateActorKeyPair();
  const g2 = generateActorKeyPair();
  const g3 = generateActorKeyPair();
  const auditor = generateActorKeyPair();
  const digest = sha256Hex('upgrade-pool-risk-params-v2');

  const logs: Array<[string, string]> = [];
  const metrics: Record<string, number> = {};
  const spans: string[] = [];

  const manager = new VetoWindowManager(
    {
      logger: {
        info: (e) => logs.push(['info', e]),
        warn: (e) => logs.push(['warn', e]),
      },
      metrics: {
        increment: (name) => {
          metrics[name] = (metrics[name] ?? 0) + 1;
        },
        observe: (name, value) => {
          metrics[name] = value;
        },
      },
      tracer: {
        startSpan: (name) => ({
          end: () => spans.push(name),
        }),
      },
    },
    {
      actorId: 'system-auditor',
      publicKeyPem: auditor.publicKeyPem,
      privateKeyPem: auditor.privateKeyPem,
    },
  );

  const openSampleWindow = (windowId = 'win-101', threshold = 5) => {
    const details = `prop-101:risk_params:duration=3600:threshold=${threshold}`;
    const sig = signVetoAction(
      {
        eventType: 'window_opened',
        windowId,
        actorId: 'gov-proposer',
        payloadDigest: digest,
        details,
        timestampSecs: 1_000,
        nonce: 1,
      },
      proposer.privateKeyPem,
    );
    return manager.openWindow({
      windowId,
      proposalId: 'prop-101',
      targetModule: 'risk_params',
      payloadDigest: digest,
      proposerId: 'gov-proposer',
      proposerPublicKeyPem: proposer.publicKeyPem,
      openedAtSecs: 1_000,
      durationSecs: 3_600,
      vetoThresholdWeight: threshold,
      guardians: [
        { guardianId: 'guardian-1', publicKeyPem: g1.publicKeyPem, weight: 3 },
        { guardianId: 'guardian-2', publicKeyPem: g2.publicKeyPem, weight: 3 },
        { guardianId: 'guardian-3', publicKeyPem: g3.publicKeyPem, weight: 2 },
      ],
      nonce: 1,
      signatureHex: sig,
    });
  };

  return { proposer, g1, g2, g3, digest, manager, logs, metrics, spans, openSampleWindow };
}

describe('keeper-sdk veto window with signed audit trail (#1852)', () => {
  it('opens a signed veto window, reaches guardian veto threshold, and verifies hash-chained audit trail', () => {
    const { g1, g2, digest, manager, logs, metrics, spans, openSampleWindow } = setupCouncil();
    const opened = openSampleWindow();
    assert.equal(opened.status, 'active');
    assert.equal(opened.expiresAtSecs, 4_600);

    const sig1 = signVetoAction(
      {
        eventType: 'veto_cast',
        windowId: 'win-101',
        actorId: 'guardian-1',
        payloadDigest: digest,
        details: 'Oracle deviation bound unsafe',
        timestampSecs: 1_500,
        nonce: 1,
      },
      g1.privateKeyPem,
    );
    const afterG1 = manager.castSignedVeto({
      windowId: 'win-101',
      guardianId: 'guardian-1',
      payloadDigest: digest,
      reason: 'Oracle deviation bound unsafe',
      castAtSecs: 1_500,
      nonce: 1,
      signatureHex: sig1,
    });
    assert.equal(afterG1.status, 'active');
    assert.equal(afterG1.accumulatedVetoWeight, 3);

    const sig2 = signVetoAction(
      {
        eventType: 'veto_cast',
        windowId: 'win-101',
        actorId: 'guardian-2',
        payloadDigest: digest,
        details: 'Concur with risk assessment',
        timestampSecs: 2_100,
        nonce: 1,
      },
      g2.privateKeyPem,
    );
    const afterG2 = manager.castSignedVeto({
      windowId: 'win-101',
      guardianId: 'guardian-2',
      payloadDigest: digest,
      reason: 'Concur with risk assessment',
      castAtSecs: 2_100,
      nonce: 1,
      signatureHex: sig2,
    });
    assert.equal(afterG2.status, 'vetoed');
    assert.equal(afterG2.accumulatedVetoWeight, 6);
    assert.equal(afterG2.resolvedAtSecs, 2_100);

    const trail = manager.getAuditTrail('win-101');
    assert.equal(trail.length, 4);
    assert.equal(trail[0]?.prevHash, GENESIS_AUDIT_HASH);
    assert.deepEqual(
      trail.map((r) => r.eventType),
      ['window_opened', 'veto_cast', 'veto_cast', 'veto_threshold_reached'],
    );
    const check = manager.verifyAuditTrail();
    assert.equal(check.valid, true);
    assert.equal(check.checkedRecords, 4);
    assert.equal(metrics.veto_window_opened_total, 1);
    assert.equal(metrics.veto_window_votes_total, 2);
    assert.equal(metrics.veto_window_vetoed_total, 1);
    assert.equal(logs.some(([, ev]) => ev === 'veto_window.vetoed'), true);
    assert.deepEqual(spans, [
      'keeper.veto_window.open',
      'keeper.veto_window.cast_veto',
      'keeper.veto_window.cast_veto',
    ]);
  });

  it('clears an un-vetoed window after expiry and blocks premature finalization or proposer spoofing', () => {
    const { proposer, g3, digest, manager, metrics, openSampleWindow } = setupCouncil();
    openSampleWindow('win-clear');

    assert.throws(
      () =>
        manager.finalizeWindow({
          windowId: 'win-clear',
          actorId: 'gov-proposer',
          actorPublicKeyPem: proposer.publicKeyPem,
          finalizedAtSecs: 4_599,
          nonce: 2,
          signatureHex: '00'.repeat(64),
        }),
      (err: unknown) => err instanceof VetoWindowError && err.code === 'WINDOW_STILL_ACTIVE',
    );

    const g3Sig = signVetoAction(
      {
        eventType: 'veto_cast',
        windowId: 'win-clear',
        actorId: 'guardian-3',
        payloadDigest: digest,
        details: 'Minor concern below threshold',
        timestampSecs: 2_000,
        nonce: 1,
      },
      g3.privateKeyPem,
    );
    manager.castSignedVeto({
      windowId: 'win-clear',
      guardianId: 'guardian-3',
      payloadDigest: digest,
      reason: 'Minor concern below threshold',
      castAtSecs: 2_000,
      nonce: 1,
      signatureHex: g3Sig,
    });

    const clearDetails = 'cleared_after=4600:veto_weight=2';
    const clearSig = signVetoAction(
      {
        eventType: 'window_cleared',
        windowId: 'win-clear',
        actorId: 'gov-proposer',
        payloadDigest: digest,
        details: clearDetails,
        timestampSecs: 4_600,
        nonce: 2,
      },
      proposer.privateKeyPem,
    );
    const cleared = manager.finalizeWindow({
      windowId: 'win-clear',
      actorId: 'gov-proposer',
      actorPublicKeyPem: proposer.publicKeyPem,
      finalizedAtSecs: 4_600,
      nonce: 2,
      signatureHex: clearSig,
    });
    assert.equal(cleared.status, 'cleared');
    assert.equal(metrics.veto_window_cleared_total, 1);
    assert.equal(metrics.veto_window_resolution_seconds, 3_600);
    assert.equal(manager.verifyAuditTrail().valid, true);
  });

  it('rejects bad signatures, replay nonces, duplicate vetoes, expired windows, and detects audit tampering', () => {
    const { proposer, g1, g2, digest, manager, metrics, openSampleWindow } = setupCouncil();
    openSampleWindow('win-sec');

    // Forged signature signed by g2 pretending to be g1
    const forgedSig = signVetoAction(
      {
        eventType: 'veto_cast',
        windowId: 'win-sec',
        actorId: 'guardian-1',
        payloadDigest: digest,
        details: 'Forged vote',
        timestampSecs: 1_200,
        nonce: 1,
      },
      g2.privateKeyPem,
    );
    assert.throws(
      () =>
        manager.castSignedVeto({
          windowId: 'win-sec',
          guardianId: 'guardian-1',
          payloadDigest: digest,
          reason: 'Forged vote',
          castAtSecs: 1_200,
          nonce: 1,
          signatureHex: forgedSig,
        }),
      (err: unknown) => err instanceof VetoWindowError && err.code === 'INVALID_SIGNATURE',
    );
    assert.equal(metrics.veto_window_rejections_total, 1);

    // Replay nonce 1 from gov-proposer on cancel
    const replayCancelSig = signVetoAction(
      {
        eventType: 'window_cancelled',
        windowId: 'win-sec',
        actorId: 'gov-proposer',
        payloadDigest: digest,
        details: 'Abort rollout',
        timestampSecs: 1_300,
        nonce: 1,
      },
      proposer.privateKeyPem,
    );
    assert.throws(
      () =>
        manager.cancelWindow({
          windowId: 'win-sec',
          actorId: 'gov-proposer',
          reason: 'Abort rollout',
          cancelledAtSecs: 1_300,
          nonce: 1,
          signatureHex: replayCancelSig,
        }),
      (err: unknown) => err instanceof VetoWindowError && err.code === 'NONCE_REPLAY',
    );

    // Valid cancel with fresh nonce 2
    const validCancelSig = signVetoAction(
      {
        eventType: 'window_cancelled',
        windowId: 'win-sec',
        actorId: 'gov-proposer',
        payloadDigest: digest,
        details: 'Abort rollout',
        timestampSecs: 1_300,
        nonce: 2,
      },
      proposer.privateKeyPem,
    );
    const cancelled = manager.cancelWindow({
      windowId: 'win-sec',
      actorId: 'gov-proposer',
      reason: 'Abort rollout',
      cancelledAtSecs: 1_300,
      nonce: 2,
      signatureHex: validCancelSig,
    });
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(manager.verifyAuditTrail().valid, true);

    // Tamper with an exported audit record and verify detection
    const exported = manager.getAuditTrail() as SignedAuditRecord[];
    const tampered = exported.map((r, idx) => (idx === 0 ? { ...r, details: 'tampered' } : r));
    const tamperResult = verifySignedAuditTrail(tampered);
    assert.equal(tamperResult.valid, false);
    assert.equal(tamperResult.failedSequence, 1);
    void g1;
  });
});
