/**
 * Human-in-the-loop delegate record workflow for rate-model changes (issue #1903).
 *
 * Builds directly on `contracts/liquidation/delegate_record.ts` rather than
 * duplicating record validation, transitions, or single-use consumption. Adds
 * bounded rate-model parameter change specs, mandatory human review rationale
 * checks, actionable pending-queue views, and structured observability hooks.
 */
import {
  DEFAULT_DELEGATE_RECORD_POLICY,
  DelegateRecordError,
  ReviewableDelegateRecordService,
  validateDelegateRecordDraft,
  type DelegateRecord,
  type DelegateRecordDraft,
  type DelegateRecordErrorCode,
  type DelegateRecordHooks,
  type DelegateRecordPolicy,
  type DelegateRecordStatus,
  type DelegateRecordTransition,
  type DelegateScope,
} from '../../liquidation/delegate_record';

export {
  DEFAULT_DELEGATE_RECORD_POLICY,
  DelegateRecordError,
  ReviewableDelegateRecordService,
  validateDelegateRecordDraft,
  type DelegateRecord,
  type DelegateRecordDraft,
  type DelegateRecordErrorCode,
  type DelegateRecordHooks,
  type DelegateRecordPolicy,
  type DelegateRecordStatus,
  type DelegateRecordTransition,
  type DelegateScope,
};

export const BPS_DENOMINATOR = 10_000;
const POOL_ID_RE = /^[A-Za-z0-9:_-]{1,128}$/;

export interface RateModelChangeSpec {
  readonly poolId: string;
  readonly baseRateBps: number;
  readonly slope1Bps: number;
  readonly slope2Bps: number;
  readonly kinkBps: number;
}

export interface HumanReviewPolicy extends Partial<DelegateRecordPolicy> {
  /** Require a non-empty review rationale when approving or rejecting (default true). */
  readonly requireRationale?: boolean;
  /** Minimum trimmed length for human review rationale (default 8). */
  readonly minRationaleLength?: number;
}

export interface RateModelDelegateLogEvent {
  readonly event:
    | 'delegate_record.submitted'
    | 'delegate_record.reviewed'
    | 'delegate_record.executed'
    | 'delegate_record.revoked'
    | 'delegate_record.expired'
    | 'delegate_record.rejected';
  readonly recordId?: string;
  readonly poolId?: string;
  readonly actor?: string;
  readonly status?: DelegateRecordStatus;
  readonly code?: DelegateRecordErrorCode;
}

export interface RateModelDelegateHooks {
  onQueuedForReview?(record: DelegateRecord, spec?: RateModelChangeSpec): void;
  onHumanDecision?(
    record: DelegateRecord,
    outcome: 'approved' | 'rejected',
    rationale?: string,
  ): void;
  onExecuted?(record: DelegateRecord, spec?: RateModelChangeSpec): void;
  onRevoked?(record: DelegateRecord): void;
  onExpired?(record: DelegateRecord): void;
  onRejected?(code: DelegateRecordErrorCode, recordId?: string): void;
  onLog?(entry: RateModelDelegateLogEvent): void;
}

export interface ReviewedDelegateExecution {
  readonly record: DelegateRecord;
  readonly spec?: RateModelChangeSpec;
}

function assertBps(name: string, value: number, min = 0, max = BPS_DENOMINATOR): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new DelegateRecordError(
      'INVALID_RECORD',
      `${name} must be an integer in ${min}..=${max}`,
    );
  }
}

/** Validates a rate-model parameter proposal attached to a delegate record. */
export function validateRateModelChangeSpec(spec: RateModelChangeSpec): RateModelChangeSpec {
  if (!spec || typeof spec !== 'object' || typeof spec.poolId !== 'string' || !POOL_ID_RE.test(spec.poolId)) {
    throw new DelegateRecordError('INVALID_RECORD', 'poolId must be a valid identifier');
  }
  assertBps('baseRateBps', spec.baseRateBps);
  assertBps('slope1Bps', spec.slope1Bps);
  assertBps('slope2Bps', spec.slope2Bps);
  assertBps('kinkBps', spec.kinkBps, 1, BPS_DENOMINATOR - 1);
  return Object.freeze({ ...spec });
}

/**
 * Coordinates two-step human-in-the-loop review over delegate records for
 * rate-model configuration changes.
 */
export class HumanInTheLoopDelegateReview {
  private readonly service: ReviewableDelegateRecordService;
  private readonly rateSpecs = new Map<string, RateModelChangeSpec>();
  private readonly requireRationale: boolean;
  private readonly minRationaleLength: number;

  constructor(
    policy: HumanReviewPolicy = {},
    private readonly hooks: RateModelDelegateHooks = {},
  ) {
    this.requireRationale = policy.requireRationale ?? true;
    const minLen = policy.minRationaleLength ?? 8;
    if (!Number.isInteger(minLen) || minLen < 0 || minLen > 512) {
      throw new DelegateRecordError(
        'INVALID_RECORD',
        'minRationaleLength must be an integer in 0..=512',
      );
    }
    this.minRationaleLength = minLen;

    this.service = new ReviewableDelegateRecordService(policy, {
      onSubmitted: (record) => {
        const spec = this.rateSpecs.get(record.id);
        this.hooks.onQueuedForReview?.(record, spec);
        this.hooks.onLog?.({
          event: 'delegate_record.submitted',
          recordId: record.id,
          ...(spec ? { poolId: spec.poolId } : {}),
          actor: record.delegator,
          status: record.status,
        });
      },
      onReviewed: (record, outcome) => {
        this.hooks.onHumanDecision?.(record, outcome, record.reviewNote);
        this.hooks.onLog?.({
          event: 'delegate_record.reviewed',
          recordId: record.id,
          ...(record.reviewer ? { actor: record.reviewer } : {}),
          status: record.status,
        });
      },
      onRevoked: (record) => {
        this.hooks.onRevoked?.(record);
        this.hooks.onLog?.({
          event: 'delegate_record.revoked',
          recordId: record.id,
          actor: record.delegator,
          status: record.status,
        });
      },
      onExpired: (record) => {
        this.hooks.onExpired?.(record);
        this.hooks.onLog?.({
          event: 'delegate_record.expired',
          recordId: record.id,
          status: record.status,
        });
      },
      onRejected: (code, recordId) => {
        this.hooks.onRejected?.(code, recordId);
        this.hooks.onLog?.({
          event: 'delegate_record.rejected',
          ...(recordId ? { recordId } : {}),
          code,
        });
      },
    });
  }

  /** Queues a new delegate record for mandatory third-party human review. */
  submitForReview(
    draft: DelegateRecordDraft,
    spec?: RateModelChangeSpec,
  ): DelegateRecord {
    try {
      const normalizedSpec = spec === undefined ? undefined : validateRateModelChangeSpec(spec);
      validateDelegateRecordDraft(draft);
      const record = this.service.submit(draft);
      if (normalizedSpec) {
        this.rateSpecs.set(record.id, normalizedSpec);
      }
      return record;
    } catch (error) {
      if (error instanceof DelegateRecordError && !spec) {
        throw error;
      }
      if (error instanceof DelegateRecordError && spec !== undefined) {
        this.hooks.onRejected?.(error.code);
        this.hooks.onLog?.({
          event: 'delegate_record.rejected',
          poolId: spec?.poolId,
          code: error.code,
        });
      }
      throw error;
    }
  }

  approveWithReview(
    id: string,
    reviewer: string,
    now: number,
    rationale?: string,
  ): DelegateRecord {
    const cleanRationale = this.assertRationale(id, rationale);
    return this.service.approve(id, reviewer, now, cleanRationale);
  }

  rejectWithReview(
    id: string,
    reviewer: string,
    now: number,
    rationale?: string,
  ): DelegateRecord {
    const cleanRationale = this.assertRationale(id, rationale);
    return this.service.reject(id, reviewer, now, cleanRationale);
  }

  revoke(id: string, actor: string, now: number, reason?: string): DelegateRecord {
    return this.service.revoke(id, actor, now, reason);
  }

  expire(id: string, now: number): DelegateRecord {
    return this.service.expire(id, now);
  }

  executeApproved(
    id: string,
    delegatee: string,
    scope: DelegateScope,
    now: number,
  ): ReviewedDelegateExecution {
    const record = this.service.consume(id, delegatee, scope, now);
    const spec = this.rateSpecs.get(id);
    this.hooks.onExecuted?.(record, spec);
    this.hooks.onLog?.({
      event: 'delegate_record.executed',
      recordId: id,
      ...(spec ? { poolId: spec.poolId } : {}),
      actor: delegatee,
      status: record.status,
    });
    return Object.freeze({ record, ...(spec ? { spec } : {}) });
  }

  get(id: string): DelegateRecord | undefined {
    return this.service.get(id);
  }

  getRateModelSpec(id: string): RateModelChangeSpec | undefined {
    return this.rateSpecs.get(id);
  }

  isUsable(id: string, delegatee: string, scope: DelegateScope, now: number): boolean {
    return this.service.isUsable(id, delegatee, scope, now);
  }

  listForDelegator(delegator: string): readonly DelegateRecord[] {
    return this.service.listForDelegator(delegator);
  }

  /** Returns pending records for `delegator` that are still inside their review window. */
  listPendingForDelegator(delegator: string, now?: number): readonly DelegateRecord[] {
    return this.service
      .listForDelegator(delegator)
      .filter((record) => record.status === 'pending' && (now === undefined || now < record.expiresAt));
  }

  /** Returns the append-only versioned review history of a delegate record. */
  auditTrail(id: string): readonly DelegateRecordTransition[] {
    const record = this.service.get(id);
    if (!record) {
      throw new DelegateRecordError('NOT_FOUND', `no delegate record ${id}`);
    }
    return record.history;
  }

  private assertRationale(id: string, rationale?: string): string | undefined {
    if (!this.requireRationale) return rationale;
    if (typeof rationale !== 'string' || rationale.trim().length < this.minRationaleLength) {
      const err = new DelegateRecordError(
        'INVALID_RECORD',
        `human review rationale must be at least ${this.minRationaleLength} non-whitespace characters`,
      );
      this.hooks.onRejected?.(err.code, id);
      this.hooks.onLog?.({
        event: 'delegate_record.rejected',
        recordId: id,
        code: err.code,
      });
      throw err;
    }
    return rationale.trim();
  }
}
