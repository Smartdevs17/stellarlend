import { describe, expect, it } from 'vitest';
import {
  DelegateRecordError,
  HumanInTheLoopDelegateReview,
  validateRateModelChangeSpec,
  type RateModelChangeSpec,
  type RateModelDelegateLogEvent,
} from './index';

function baseDraft(overrides: Partial<Parameters<HumanInTheLoopDelegateReview['submitForReview']>[0]> = {}) {
  return {
    delegator: 'governance-proposer-1',
    delegatee: 'rate-operator-1',
    scopes: ['read', 'borrow'] as const,
    createdAt: 1_000,
    expiresAt: 2_000,
    note: 'adjust pool-usdc kink after utilization spike',
    ...overrides,
  };
}

function validSpec(overrides: Partial<RateModelChangeSpec> = {}): RateModelChangeSpec {
  return {
    poolId: 'pool-usdc',
    baseRateBps: 200,
    slope1Bps: 600,
    slope2Bps: 4_000,
    kinkBps: 8_000,
    ...overrides,
  };
}

describe('rate_model delegate record human-in-the-loop review (#1903)', () => {
  it('enforces pending -> human approve -> single-use execution and emits audit logs', () => {
    const logs: RateModelDelegateLogEvent[] = [];
    const workflow = new HumanInTheLoopDelegateReview(
      { allowedReviewers: ['risk-reviewer-1', 'risk-reviewer-2'] },
      { onLog: (entry) => logs.push(entry) },
    );

    const pending = workflow.submitForReview(baseDraft(), validSpec());
    expect(pending.status).toBe('pending');
    expect(pending.version).toBe(1);
    expect(workflow.listPendingForDelegator('governance-proposer-1', 1_100)).toHaveLength(1);
    expect(workflow.isUsable(pending.id, 'rate-operator-1', 'borrow', 1_100)).toBe(false);

    const approved = workflow.approveWithReview(
      pending.id,
      'risk-reviewer-1',
      1_200,
      'verified utilization curve parameters match risk memo',
    );
    expect(approved.status).toBe('approved');
    expect(approved.version).toBe(2);
    expect(workflow.listPendingForDelegator('governance-proposer-1', 1_200)).toHaveLength(0);

    const executed = workflow.executeApproved(pending.id, 'rate-operator-1', 'borrow', 1_300);
    expect(executed.spec?.poolId).toBe('pool-usdc');
    expect(workflow.auditTrail(pending.id)).toHaveLength(2);
    expect(logs.map((l) => l.event)).toEqual([
      'delegate_record.submitted',
      'delegate_record.reviewed',
      'delegate_record.executed',
    ]);

    expect(() =>
      workflow.executeApproved(pending.id, 'rate-operator-1', 'borrow', 1_301),
    ).toThrow(DelegateRecordError);
  });

  it('rejects self-review, missing human rationale, non-allowlisted reviewers, and invalid specs', () => {
    const workflow = new HumanInTheLoopDelegateReview({
      allowedReviewers: ['risk-reviewer-1'],
      minRationaleLength: 10,
    });

    expect(() =>
      workflow.submitForReview(baseDraft(), validSpec({ kinkBps: 10_000 })),
    ).toThrow(DelegateRecordError);
    expect(() =>
      validateRateModelChangeSpec(validSpec({ baseRateBps: -1 })),
    ).toThrow(DelegateRecordError);

    const pending = workflow.submitForReview(baseDraft(), validSpec());

    expect(() =>
      workflow.approveWithReview(pending.id, 'governance-proposer-1', 1_100, 'self approval attempt'),
    ).toThrow(DelegateRecordError);
    expect(() =>
      workflow.approveWithReview(pending.id, 'intruder-1', 1_100, 'unauthorised reviewer'),
    ).toThrow(DelegateRecordError);
    expect(() =>
      workflow.approveWithReview(pending.id, 'risk-reviewer-1', 1_100, 'ok'),
    ).toThrow(DelegateRecordError);

    const rejected = workflow.rejectWithReview(
      pending.id,
      'risk-reviewer-1',
      1_150,
      'slope2 spike exceeds quarterly risk tolerance',
    );
    expect(rejected.status).toBe('rejected');
    expect(workflow.isUsable(pending.id, 'rate-operator-1', 'borrow', 1_160)).toBe(false);
  });
});
