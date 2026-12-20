/**
 * Admin-side binding for human-in-the-loop delegate record review (issue #1903).
 *
 * Delegates state transitions, single-use consumption, and rate-model spec
 * validation to `contracts/rate_model/delegate_record`, adding explicit admin
 * reviewer roster validation and admin audit hooks.
 */
import {
  DelegateRecordError,
  HumanInTheLoopDelegateReview,
  type DelegateRecord,
  type DelegateRecordDraft,
  type DelegateRecordTransition,
  type DelegateScope,
  type HumanReviewPolicy,
  type RateModelChangeSpec,
  type RateModelDelegateHooks,
  type ReviewedDelegateExecution,
} from '../rate_model/delegate_record/index';

export { DelegateRecordError };

const ADMIN_ID_RE = /^[A-Za-z0-9:_-]{1,128}$/;

export interface AdminDelegateReviewOptions {
  /** Allow-listed human admin accounts permitted to approve or reject requests. */
  readonly adminReviewers: readonly string[];
  readonly policy?: Omit<HumanReviewPolicy, 'allowedReviewers'>;
  readonly hooks?: RateModelDelegateHooks;
}

/**
 * Admin governance controller requiring an explicit third-party admin review
 * before a delegated rate-model change can execute.
 */
export class AdminDelegateRecordController {
  private readonly workflow: HumanInTheLoopDelegateReview;
  private readonly reviewers: ReadonlySet<string>;

  constructor(options: AdminDelegateReviewOptions) {
    if (!Array.isArray(options.adminReviewers) || options.adminReviewers.length === 0) {
      throw new DelegateRecordError(
        'REVIEWER_NOT_ALLOWED',
        'at least one admin reviewer must be configured',
      );
    }
    const cleanReviewers = new Set<string>();
    for (const reviewer of options.adminReviewers) {
      if (typeof reviewer !== 'string' || !ADMIN_ID_RE.test(reviewer)) {
        throw new DelegateRecordError(
          'REVIEWER_NOT_ALLOWED',
          `invalid admin reviewer identifier: ${String(reviewer)}`,
        );
      }
      cleanReviewers.add(reviewer);
    }
    this.reviewers = cleanReviewers;
    this.workflow = new HumanInTheLoopDelegateReview(
      {
        ...options.policy,
        allowedReviewers: [...cleanReviewers],
      },
      options.hooks,
    );
  }

  get configuredReviewers(): readonly string[] {
    return [...this.reviewers];
  }

  submitProposal(draft: DelegateRecordDraft, spec?: RateModelChangeSpec): DelegateRecord {
    return this.workflow.submitForReview(draft, spec);
  }

  reviewProposal(
    recordId: string,
    adminReviewer: string,
    decision: 'approve' | 'reject',
    now: number,
    rationale: string,
  ): DelegateRecord {
    if (!this.reviewers.has(adminReviewer)) {
      throw new DelegateRecordError(
        'REVIEWER_NOT_ALLOWED',
        `account ${adminReviewer} is not in the admin reviewer set`,
      );
    }
    return decision === 'approve'
      ? this.workflow.approveWithReview(recordId, adminReviewer, now, rationale)
      : this.workflow.rejectWithReview(recordId, adminReviewer, now, rationale);
  }

  revokeProposal(
    recordId: string,
    delegator: string,
    now: number,
    reason?: string,
  ): DelegateRecord {
    return this.workflow.revoke(recordId, delegator, now, reason);
  }

  executeApprovedProposal(
    recordId: string,
    delegatee: string,
    scope: DelegateScope,
    now: number,
  ): ReviewedDelegateExecution {
    return this.workflow.executeApproved(recordId, delegatee, scope, now);
  }

  listPendingReviews(delegator: string, now?: number): readonly DelegateRecord[] {
    return this.workflow.listPendingForDelegator(delegator, now);
  }

  getAuditTrail(recordId: string): readonly DelegateRecordTransition[] {
    return this.workflow.auditTrail(recordId);
  }
}
