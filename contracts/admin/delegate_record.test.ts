import { describe, expect, it } from 'vitest';
import { AdminDelegateRecordController, DelegateRecordError } from './delegate_record';

describe('admin delegate_record controller (#1903)', () => {
  it('requires configured third-party admin reviewers before execution', () => {
    const controller = new AdminDelegateRecordController({
      adminReviewers: ['admin-alice', 'admin-bob'],
    });

    const submitted = controller.submitProposal(
      {
        delegator: 'treasury-ops',
        delegatee: 'rate-executor',
        scopes: ['borrow'],
        createdAt: 500,
        expiresAt: 1_500,
      },
      {
        poolId: 'pool-xlm',
        baseRateBps: 100,
        slope1Bps: 400,
        slope2Bps: 3_000,
        kinkBps: 7_500,
      },
    );

    expect(controller.listPendingReviews('treasury-ops', 600)).toHaveLength(1);
    expect(() =>
      controller.reviewProposal(submitted.id, 'unlisted-user', 'approve', 700, 'manual check passed'),
    ).toThrow(DelegateRecordError);

    const approved = controller.reviewProposal(
      submitted.id,
      'admin-alice',
      'approve',
      700,
      'parameters reviewed against utilization model',
    );
    expect(approved.status).toBe('approved');
    expect(controller.getAuditTrail(submitted.id)).toHaveLength(2);

    const executed = controller.executeApprovedProposal(
      submitted.id,
      'rate-executor',
      'borrow',
      800,
    );
    expect(executed.spec?.kinkBps).toBe(7_500);
  });

  it('refuses invalid admin reviewer configurations', () => {
    expect(() => new AdminDelegateRecordController({ adminReviewers: [] })).toThrow(
      DelegateRecordError,
    );
    expect(() => new AdminDelegateRecordController({ adminReviewers: ['bad reviewer!'] })).toThrow(
      DelegateRecordError,
    );
  });
});
