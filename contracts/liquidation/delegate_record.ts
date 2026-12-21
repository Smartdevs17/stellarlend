/**
 * Reviewable delegate-record workflow (issue #1935).
 *
 * A delegate record is a request from a delegator that lets another account
 * act with a small set of scopes until an expiry time. Every record starts in
 * `pending` and needs a distinct reviewer to approve or reject it before it can
 * be used. Transitions are append-only, versioned and audited, so a record can
 * be reviewed from its history alone.
 */
import { createHash } from 'node:crypto';

export type DelegateScope = 'read' | 'borrow' | 'repay' | 'liquidate';

export type DelegateRecordStatus =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'revoked'
  | 'expired';

export type DelegateRecordErrorCode =
  | 'INVALID_RECORD'
  | 'INVALID_SCOPE'
  | 'INVALID_TTL'
  | 'DUPLICATE_RECORD'
  | 'NOT_FOUND'
  | 'INVALID_TRANSITION'
  | 'REVIEWER_NOT_ALLOWED'
  | 'SELF_REVIEW'
  | 'EXPIRED'
  | 'MAX_ACTIVE_RECORDS';

export class DelegateRecordError extends Error {
  constructor(
    public readonly code: DelegateRecordErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'DelegateRecordError';
  }
}

export interface DelegateRecordDraft {
  delegator: string;
  delegatee: string;
  scopes: readonly DelegateScope[];
  /** Optional integer string limit; omitted means the full allowance. */
  maxAmount?: string;
  createdAt: number;
  expiresAt: number;
  note?: string;
}

export interface DelegateRecordTransition {
  from: DelegateRecordStatus | 'new';
  to: DelegateRecordStatus;
  at: number;
  actor: string;
  note?: string;
}

export interface DelegateRecord {
  readonly id: string;
  readonly delegator: string;
  readonly delegatee: string;
  readonly scopes: readonly DelegateScope[];
  readonly maxAmount?: string;
  readonly status: DelegateRecordStatus;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly reviewedAt?: number;
  readonly reviewer?: string;
  readonly reviewNote?: string;
  readonly version: number;
  readonly history: readonly DelegateRecordTransition[];
}

export interface DelegateRecordPolicy {
  /** Longest accepted lifetime, in seconds. */
  maxTtlSeconds: number;
  /** Largest number of pending or approved records kept per delegator. */
  maxActivePerDelegator: number;
  /** Optional reviewer allow-list; when omitted any distinct account may review. */
  allowedReviewers?: readonly string[];
}

export const DEFAULT_DELEGATE_RECORD_POLICY: DelegateRecordPolicy = {
  maxTtlSeconds: 7 * 24 * 3_600,
  maxActivePerDelegator: 32,
};

export interface DelegateRecordHooks {
  onSubmitted?(record: DelegateRecord): void;
  onReviewed?(record: DelegateRecord, outcome: 'approved' | 'rejected'): void;
  onRevoked?(record: DelegateRecord): void;
  onExpired?(record: DelegateRecord): void;
  onRejected?(code: DelegateRecordErrorCode, recordId?: string): void;
}

const SCOPES: readonly DelegateScope[] = ['read', 'borrow', 'repay', 'liquidate'];
const IDENTIFIER = /^[A-Za-z0-9:_-]{1,128}$/;
const INTEGER = /^(0|[1-9]\d{0,38})$/;

function canonicalDraft(draft: DelegateRecordDraft): string {
  return JSON.stringify([
    'stellarlend:delegate-record:v1',
    draft.delegator,
    draft.delegatee,
    [...draft.scopes].sort(),
    draft.maxAmount ?? null,
    draft.createdAt,
    draft.expiresAt,
    draft.note ?? null,
  ]);
}

function assertDraft(draft: DelegateRecordDraft, policy: DelegateRecordPolicy): void {
  if (
    !draft ||
    typeof draft.delegator !== 'string' ||
    typeof draft.delegatee !== 'string' ||
    !IDENTIFIER.test(draft.delegator) ||
    !IDENTIFIER.test(draft.delegatee) ||
    draft.delegator === draft.delegatee
  ) {
    throw new DelegateRecordError(
      'INVALID_RECORD',
      'delegator and delegatee must be distinct valid identifiers',
    );
  }
  if (!Array.isArray(draft.scopes) || draft.scopes.length === 0) {
    throw new DelegateRecordError('INVALID_SCOPE', 'at least one scope is required');
  }
  if (draft.scopes.some((scope) => !SCOPES.includes(scope))) {
    throw new DelegateRecordError('INVALID_SCOPE', 'unknown delegate scope');
  }
  if (
    draft.maxAmount !== undefined &&
    (typeof draft.maxAmount !== 'string' || !INTEGER.test(draft.maxAmount))
  ) {
    throw new DelegateRecordError('INVALID_RECORD', 'maxAmount must be an unsigned integer string');
  }
  if (
    !Number.isSafeInteger(draft.createdAt) ||
    draft.createdAt < 0 ||
    !Number.isSafeInteger(draft.expiresAt) ||
    draft.expiresAt <= draft.createdAt
  ) {
    throw new DelegateRecordError('INVALID_TTL', 'expiresAt must be after createdAt');
  }
  if (draft.expiresAt - draft.createdAt > policy.maxTtlSeconds) {
    throw new DelegateRecordError(
      'INVALID_TTL',
      `delegate record ttl must not exceed ${policy.maxTtlSeconds}s`,
    );
  }
  if (draft.note !== undefined && (typeof draft.note !== 'string' || draft.note.length > 512)) {
    throw new DelegateRecordError('INVALID_RECORD', 'note must be at most 512 characters');
  }
}

function freezeRecord(record: DelegateRecord): DelegateRecord {
  return Object.freeze({
    ...record,
    scopes: Object.freeze([...record.scopes]),
    history: Object.freeze(record.history.map((step) => Object.freeze({ ...step }))),
  });
}

/** Validates a delegate-record draft without storing it. */
export function validateDelegateRecordDraft(
  draft: DelegateRecordDraft,
  policy: DelegateRecordPolicy = DEFAULT_DELEGATE_RECORD_POLICY,
): void {
  assertDraft(draft, policy);
}

/**
 * In-memory delegate-record registry with a two-step review flow.
 *
 * `submit` only creates a `pending` record. `approve` and `reject` require a
 * distinct reviewer, and only an approved, unexpired record can be consumed by
 * `isUsable` / `consume`.
 */
export class ReviewableDelegateRecordService {
  private readonly records = new Map<string, DelegateRecord>();
  private readonly consumed = new Set<string>();
  private readonly policy: DelegateRecordPolicy;
  private readonly hooks: DelegateRecordHooks;

  constructor(
    policy: Partial<DelegateRecordPolicy> = {},
    hooks: DelegateRecordHooks = {},
  ) {
    const merged = { ...DEFAULT_DELEGATE_RECORD_POLICY, ...policy };
    if (
      !Number.isSafeInteger(merged.maxTtlSeconds) ||
      merged.maxTtlSeconds <= 0 ||
      !Number.isSafeInteger(merged.maxActivePerDelegator) ||
      merged.maxActivePerDelegator <= 0
    ) {
      throw new DelegateRecordError('INVALID_TTL', 'policy limits must be positive integers');
    }
    this.policy = merged;
    this.hooks = hooks;
  }

  submit(draft: DelegateRecordDraft): DelegateRecord {
    try {
      assertDraft(draft, this.policy);
      const id = createHash('sha256').update(canonicalDraft(draft)).digest('hex').slice(0, 32);
      if (this.records.has(id)) {
        throw new DelegateRecordError('DUPLICATE_RECORD', 'delegate record already exists');
      }
      const activeForDelegator = [...this.records.values()].filter(
        (record) =>
          record.delegator === draft.delegator &&
          (record.status === 'pending' || record.status === 'approved'),
      ).length;
      if (activeForDelegator >= this.policy.maxActivePerDelegator) {
        throw new DelegateRecordError(
          'MAX_ACTIVE_RECORDS',
          `delegator already has ${this.policy.maxActivePerDelegator} active records`,
        );
      }
      const record = freezeRecord({
        id,
        delegator: draft.delegator,
        delegatee: draft.delegatee,
        scopes: [...new Set(draft.scopes)],
        maxAmount: draft.maxAmount,
        status: 'pending',
        createdAt: draft.createdAt,
        expiresAt: draft.expiresAt,
        version: 1,
        history: [
          {
            from: 'new',
            to: 'pending',
            at: draft.createdAt,
            actor: draft.delegator,
            note: draft.note,
          },
        ],
      });
      this.records.set(id, record);
      this.hooks.onSubmitted?.(record);
      return record;
    } catch (error) {
      this.hooks.onRejected?.(
        error instanceof DelegateRecordError ? error.code : 'INVALID_RECORD',
      );
      throw error;
    }
  }

  get(id: string): DelegateRecord | undefined {
    return this.records.get(id);
  }

  listForDelegator(delegator: string): readonly DelegateRecord[] {
    return [...this.records.values()]
      .filter((record) => record.delegator === delegator)
      .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  }

  approve(id: string, reviewer: string, now: number, note?: string): DelegateRecord {
    return this.review(id, reviewer, 'approved', now, note);
  }

  reject(id: string, reviewer: string, now: number, note?: string): DelegateRecord {
    return this.review(id, reviewer, 'rejected', now, note);
  }

  revoke(id: string, actor: string, now: number, note?: string): DelegateRecord {
    try {
      const current = this.requireRecord(id);
      if (current.status !== 'approved' && current.status !== 'pending') {
        throw new DelegateRecordError(
          'INVALID_TRANSITION',
          `cannot revoke a ${current.status} delegate record`,
        );
      }
      if (actor !== current.delegator) {
        throw new DelegateRecordError('REVIEWER_NOT_ALLOWED', 'only the delegator can revoke');
      }
      const next = this.transition(current, 'revoked', actor, now, note);
      this.hooks.onRevoked?.(next);
      return next;
    } catch (error) {
      this.rejectWith(error, id);
      throw error;
    }
  }

  /** Marks an approved record as expired once the clock reaches expiresAt. */
  expire(id: string, now: number): DelegateRecord {
    try {
      const current = this.requireRecord(id);
      if (current.status !== 'approved' || now < current.expiresAt) {
        throw new DelegateRecordError('INVALID_TRANSITION', 'record is not yet expired');
      }
      const next = this.transition(current, 'expired', 'system', now);
      this.hooks.onExpired?.(next);
      return next;
    } catch (error) {
      this.rejectWith(error, id);
      throw error;
    }
  }

  /** Returns true only when the record is approved, unexpired and unconsumed. */
  isUsable(id: string, delegatee: string, scope: DelegateScope, now: number): boolean {
    const record = this.records.get(id);
    return Boolean(
      record &&
        record.status === 'approved' &&
        record.delegatee === delegatee &&
        record.scopes.includes(scope) &&
        now < record.expiresAt &&
        !this.consumed.has(id),
    );
  }

  /** Uses an approved record once; a second use fails with INVALID_TRANSITION. */
  consume(id: string, delegatee: string, scope: DelegateScope, now: number): DelegateRecord {
    try {
      const record = this.requireRecord(id);
      if (record.status === 'expired' || (record.status === 'approved' && now >= record.expiresAt)) {
        throw new DelegateRecordError('EXPIRED', 'delegate record has expired');
      }
      if (record.status !== 'approved') {
        throw new DelegateRecordError(
          'INVALID_TRANSITION',
          `cannot consume a ${record.status} delegate record`,
        );
      }
      if (!this.isUsable(id, delegatee, scope, now)) {
        if (this.consumed.has(id)) {
          throw new DelegateRecordError('INVALID_TRANSITION', 'delegate record already consumed');
        }
        throw new DelegateRecordError(
          'INVALID_RECORD',
          'delegatee or scope does not match the approved record',
        );
      }
      this.consumed.add(id);
      return record;
    } catch (error) {
      this.rejectWith(error, id);
      throw error;
    }
  }

  private review(
    id: string,
    reviewer: string,
    outcome: 'approved' | 'rejected',
    now: number,
    note?: string,
  ): DelegateRecord {
    try {
      const current = this.requireRecord(id);
      if (current.status !== 'pending') {
        throw new DelegateRecordError(
          'INVALID_TRANSITION',
          `cannot ${outcome === 'approved' ? 'approve' : 'reject'} a ${current.status} record`,
        );
      }
      if (now < current.createdAt || now >= current.expiresAt) {
        throw new DelegateRecordError('EXPIRED', 'record is outside its review window');
      }
      if (typeof reviewer !== 'string' || !IDENTIFIER.test(reviewer)) {
        throw new DelegateRecordError('REVIEWER_NOT_ALLOWED', 'reviewer is not a valid identifier');
      }
      if (reviewer === current.delegator || reviewer === current.delegatee) {
        throw new DelegateRecordError('SELF_REVIEW', 'reviewer must be a third account');
      }
      if (
        this.policy.allowedReviewers &&
        !this.policy.allowedReviewers.includes(reviewer)
      ) {
        throw new DelegateRecordError('REVIEWER_NOT_ALLOWED', 'reviewer is not allow-listed');
      }
      if (note !== undefined && (typeof note !== 'string' || note.length > 512)) {
        throw new DelegateRecordError('INVALID_RECORD', 'note must be at most 512 characters');
      }
      const next = this.transition(current, outcome, reviewer, now, note, {
        reviewer,
        reviewedAt: now,
        reviewNote: note,
      });
      this.hooks.onReviewed?.(next, outcome);
      return next;
    } catch (error) {
      this.rejectWith(error, id);
      throw error;
    }
  }

  private transition(
    current: DelegateRecord,
    status: DelegateRecordStatus,
    actor: string,
    at: number,
    note?: string,
    extra: Partial<Pick<DelegateRecord, 'reviewedAt' | 'reviewer' | 'reviewNote'>> = {},
  ): DelegateRecord {
    if (!Number.isSafeInteger(at) || at < current.createdAt) {
      throw new DelegateRecordError('INVALID_RECORD', 'transition time must not move backwards');
    }
    const next = freezeRecord({
      ...current,
      ...extra,
      status,
      version: current.version + 1,
      history: [
        ...current.history,
        {
          from: current.status,
          to: status,
          at,
          actor,
          ...(note !== undefined ? { note } : {}),
        },
      ],
    });
    this.records.set(current.id, next);
    return next;
  }

  private requireRecord(id: string): DelegateRecord {
    const record = this.records.get(id);
    if (!record) throw new DelegateRecordError('NOT_FOUND', `no delegate record ${id}`);
    return record;
  }

  private rejectWith(error: unknown, id?: string): void {
    if (error instanceof DelegateRecordError) {
      this.hooks.onRejected?.(error.code, id);
    }
  }
}
