/**
 * Collateral haircut changes with human-in-the-loop review (issue #1884).
 *
 * A haircut change is a proposal that one or more people other than the
 * proposer must approve before it takes effect. The number of approvals
 * depends on how far the change moves the haircut and in which direction.
 * Raising a haircut is the conservative direction, so it needs fewer
 * approvals; lowering one adds borrowing power, so it needs more.
 *
 *   pending -> approved -> applied
 *   pending -> rejected | expired
 *   approved -> expired          (if it is not applied in time)
 *
 * The haircut bounds and the value maths come from `fuzz/collateral_haircut`,
 * which mirrors `contracts/oracle/collateral_haircut`.
 */
import { haircutValue, MAX_HAIRCUT_BPS } from '../../fuzz/collateral_haircut';

export { haircutValue, MAX_HAIRCUT_BPS };

export type HaircutProposalStatus = 'pending' | 'approved' | 'applied' | 'rejected' | 'expired';

export const HAIRCUT_TRANSITIONS: Readonly<Record<HaircutProposalStatus, readonly HaircutProposalStatus[]>> =
  Object.freeze({
    pending: Object.freeze(['approved', 'rejected', 'expired'] as const),
    approved: Object.freeze(['applied', 'expired'] as const),
    applied: Object.freeze([] as const),
    rejected: Object.freeze([] as const),
    expired: Object.freeze([] as const),
  });

export type HaircutReviewErrorCode =
  | 'INVALID_PROPOSAL'
  | 'DUPLICATE_PROPOSAL'
  | 'NOT_FOUND'
  | 'UNAUTHORIZED_REVIEWER'
  | 'SELF_REVIEW'
  | 'ALREADY_REVIEWED'
  | 'INVALID_TRANSITION'
  | 'PROPOSAL_EXPIRED'
  | 'STALE_BASELINE';

export class HaircutReviewError extends Error {
  constructor(
    public readonly code: HaircutReviewErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'HaircutReviewError';
  }
}

export interface HaircutReviewPolicy {
  /** Accounts allowed to approve or reject. */
  readonly reviewers: ReadonlySet<string>;
  /** Approvals needed to raise a haircut (default 1). */
  readonly approvalsToRaise?: number;
  /** Approvals needed to lower a haircut (default 2). */
  readonly approvalsToLower?: number;
  /** A move of at least this many bps needs one extra approval (default 1000). */
  readonly largeChangeBps?: number;
  /** How long a proposal stays open for review and for apply, in seconds (default 3 days). */
  readonly ttlSeconds?: number;
}

export interface HaircutProposal {
  readonly id: string;
  readonly asset: string;
  readonly proposer: string;
  readonly rationale: string;
  /** The haircut the proposer saw. Apply refuses if the live value has moved. */
  readonly fromBps: number;
  readonly toBps: number;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly requiredApprovals: number;
  readonly approvals: readonly string[];
  readonly status: HaircutProposalStatus;
  readonly rejectedBy?: string;
  readonly rejectionReason?: string;
}

export type HaircutReviewEvent =
  | { type: 'proposed'; proposal: HaircutProposal }
  | { type: 'approval_recorded'; proposal: HaircutProposal; reviewer: string }
  | { type: 'transition'; proposal: HaircutProposal; from: HaircutProposalStatus; to: HaircutProposalStatus }
  | { type: 'rejected_action'; proposalId: string; code: HaircutReviewErrorCode; actor?: string };

export interface HaircutReviewOptions {
  policy: HaircutReviewPolicy;
  onEvent?: (event: HaircutReviewEvent) => void;
}

const DEFAULT_TTL_SECONDS = 3 * 24 * 60 * 60;

/** Approvals a move from `fromBps` to `toBps` needs under `policy`. */
export function requiredApprovals(fromBps: number, toBps: number, policy: HaircutReviewPolicy): number {
  const base = toBps >= fromBps ? (policy.approvalsToRaise ?? 1) : (policy.approvalsToLower ?? 2);
  const large = Math.abs(toBps - fromBps) >= (policy.largeChangeBps ?? 1_000) ? 1 : 0;
  return Math.max(1, base + large);
}

/** In-memory review book. Persistence adapters can snapshot `list()`. */
export class HaircutReviewBook {
  private readonly proposals = new Map<string, HaircutProposal>();

  constructor(private readonly options: HaircutReviewOptions) {
    const p = options.policy;
    const counts = [p.approvalsToRaise ?? 1, p.approvalsToLower ?? 2];
    if (counts.some((n) => !Number.isInteger(n) || n < 1) || p.reviewers.size < Math.max(...counts)) {
      throw new HaircutReviewError(
        'INVALID_PROPOSAL',
        'policy needs integer approval counts >= 1 and enough reviewers to meet the largest one',
      );
    }
  }

  get(id: string): HaircutProposal | undefined {
    return this.proposals.get(id);
  }

  list(): HaircutProposal[] {
    return [...this.proposals.values()];
  }

  propose(input: {
    id: string;
    asset: string;
    proposer: string;
    rationale: string;
    fromBps: number;
    toBps: number;
    now: number;
  }): HaircutProposal {
    const fail = (msg: string): never => this.refuse(input?.id ?? '', 'INVALID_PROPOSAL', msg, input?.proposer);
    if (!input || !input.id || !input.asset || !input.proposer) fail('id, asset and proposer are required');
    if (typeof input.rationale !== 'string' || input.rationale.trim().length < 10) {
      fail('rationale must explain the change (at least 10 characters)');
    }
    for (const bps of [input.fromBps, input.toBps]) {
      if (!Number.isInteger(bps) || bps < 0 || bps > MAX_HAIRCUT_BPS) fail(`haircut must be 0..=${MAX_HAIRCUT_BPS} bps`);
    }
    if (input.fromBps === input.toBps) fail('proposal does not change the haircut');
    if (!Number.isSafeInteger(input.now) || input.now < 0) fail('now must be Unix seconds');
    if (this.proposals.has(input.id)) this.refuse(input.id, 'DUPLICATE_PROPOSAL', 'proposal id already used', input.proposer);
    const open = this.list().find((p) => p.asset === input.asset && (p.status === 'pending' || p.status === 'approved'));
    if (open) this.refuse(input.id, 'DUPLICATE_PROPOSAL', `asset already has open proposal ${open.id}`, input.proposer);

    const required = requiredApprovals(input.fromBps, input.toBps, this.options.policy);
    const eligible = [...this.options.policy.reviewers].filter((r) => r !== input.proposer).length;
    if (eligible < required) fail(`needs ${required} approvals but only ${eligible} reviewers can approve`);

    const ttl = this.options.policy.ttlSeconds ?? DEFAULT_TTL_SECONDS;
    const proposal: HaircutProposal = Object.freeze({
      id: input.id,
      asset: input.asset,
      proposer: input.proposer,
      rationale: input.rationale.trim(),
      fromBps: input.fromBps,
      toBps: input.toBps,
      createdAt: input.now,
      expiresAt: input.now + ttl,
      requiredApprovals: required,
      approvals: Object.freeze([]),
      status: 'pending',
    });
    this.proposals.set(proposal.id, proposal);
    this.emit({ type: 'proposed', proposal });
    return proposal;
  }

  approve(id: string, reviewer: string, now: number): HaircutProposal {
    const proposal = this.reviewable(id, reviewer, now);
    if (proposal.approvals.includes(reviewer)) this.refuse(id, 'ALREADY_REVIEWED', 'reviewer already approved', reviewer);
    let next: HaircutProposal = Object.freeze({ ...proposal, approvals: Object.freeze([...proposal.approvals, reviewer]) });
    this.proposals.set(id, next);
    this.emit({ type: 'approval_recorded', proposal: next, reviewer });
    if (next.approvals.length >= next.requiredApprovals) next = this.transition(next, 'approved');
    return next;
  }

  reject(id: string, reviewer: string, reason: string, now: number): HaircutProposal {
    const proposal = this.reviewable(id, reviewer, now);
    if (typeof reason !== 'string' || reason.trim().length === 0) {
      this.refuse(id, 'INVALID_PROPOSAL', 'a rejection needs a reason', reviewer);
    }
    return this.transition(proposal, 'rejected', { rejectedBy: reviewer, rejectionReason: reason.trim() });
  }

  /**
   * Applies an approved proposal. `liveBps` is the haircut currently in force;
   * if it differs from what the proposer saw, the proposal is refused so a
   * reviewed delta is never applied on top of a different baseline.
   */
  apply(id: string, liveBps: number, now: number): HaircutProposal {
    const proposal = this.mustGet(id);
    if (proposal.status !== 'approved') this.refuse(id, 'INVALID_TRANSITION', `cannot apply a ${proposal.status} proposal`);
    if (now >= proposal.expiresAt) {
      this.transition(proposal, 'expired');
      this.refuse(id, 'PROPOSAL_EXPIRED', 'approved proposal was not applied in time');
    }
    if (liveBps !== proposal.fromBps) {
      this.refuse(id, 'STALE_BASELINE', `live haircut ${liveBps} differs from reviewed baseline ${proposal.fromBps}`);
    }
    return this.transition(proposal, 'applied');
  }

  /** Expires every open proposal past its deadline. Returns the expired ones. */
  expireDue(now: number): HaircutProposal[] {
    return this.list()
      .filter((p) => (p.status === 'pending' || p.status === 'approved') && now >= p.expiresAt)
      .map((p) => this.transition(p, 'expired'));
  }

  private reviewable(id: string, reviewer: string, now: number): HaircutProposal {
    const proposal = this.mustGet(id);
    if (!this.options.policy.reviewers.has(reviewer)) this.refuse(id, 'UNAUTHORIZED_REVIEWER', 'not a reviewer', reviewer);
    if (reviewer === proposal.proposer) this.refuse(id, 'SELF_REVIEW', 'proposers cannot review their own change', reviewer);
    if (proposal.status !== 'pending') this.refuse(id, 'INVALID_TRANSITION', `proposal is ${proposal.status}`, reviewer);
    if (now >= proposal.expiresAt) {
      this.transition(proposal, 'expired');
      this.refuse(id, 'PROPOSAL_EXPIRED', 'review window has closed', reviewer);
    }
    return proposal;
  }

  private mustGet(id: string): HaircutProposal {
    const proposal = this.proposals.get(id);
    if (!proposal) this.refuse(id, 'NOT_FOUND', `no proposal ${id}`);
    return proposal!;
  }

  private transition(
    proposal: HaircutProposal,
    to: HaircutProposalStatus,
    extra: Partial<HaircutProposal> = {},
  ): HaircutProposal {
    if (!HAIRCUT_TRANSITIONS[proposal.status].includes(to)) {
      this.refuse(proposal.id, 'INVALID_TRANSITION', `${proposal.status} -> ${to} is not allowed`);
    }
    const next: HaircutProposal = Object.freeze({ ...proposal, ...extra, status: to });
    this.proposals.set(next.id, next);
    this.emit({ type: 'transition', proposal: next, from: proposal.status, to });
    return next;
  }

  private refuse(proposalId: string, code: HaircutReviewErrorCode, message: string, actor?: string): never {
    this.emit({ type: 'rejected_action', proposalId, code, actor });
    throw new HaircutReviewError(code, message);
  }

  private emit(event: HaircutReviewEvent): void {
    try {
      this.options.onEvent?.(event);
    } catch {
      // Observability hooks must never change review outcomes.
    }
  }
}
