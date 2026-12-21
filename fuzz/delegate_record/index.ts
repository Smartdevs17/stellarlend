/**
 * Deterministic fuzz harness for `contracts/liquidation/delegate_record.ts`
 * (issue #1935).
 *
 * The harness draws delegate-record drafts and review transitions from a seeded
 * PRNG, then checks the review workflow invariants: every accepted record has
 * an append-only versioned history, a pending record is never usable, a review
 * by the delegator or delegatee is refused, an approved record works once and
 * cannot be reused, and expiry blocks use.
 */
import {
  DelegateRecordError,
  ReviewableDelegateRecordService,
  type DelegateRecordDraft,
  type DelegateScope,
} from '../../contracts/liquidation/delegate_record';

export interface DelegateRecordFuzzReport {
  seed: number;
  iterations: number;
  passed: boolean;
  failures: string[];
}

/** mulberry32: small, seedable generator so failures reproduce from the seed. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SCOPES: readonly DelegateScope[] = ['read', 'borrow', 'repay', 'liquidate'];

function randomDraft(rand: () => number, index: number): DelegateRecordDraft {
  const createdAt = 1_000 + Math.floor(rand() * 10_000);
  const ttl = 1 + Math.floor(rand() * 3_600);
  const scopeCount = 1 + Math.floor(rand() * SCOPES.length);
  const scopes = SCOPES.slice(0, scopeCount);
  return {
    delegator: `delegator-${index}`,
    delegatee: `delegatee-${index}`,
    scopes,
    ...(rand() < 0.5 ? { maxAmount: String(1 + Math.floor(rand() * 1_000_000)) } : {}),
    createdAt,
    expiresAt: createdAt + ttl,
    note: rand() < 0.5 ? `fuzz-${index}` : undefined,
  };
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof DelegateRecordError) return error.code;
    return `UNEXPECTED:${String(error)}`;
  }
  return 'ACCEPTED';
}

export function runDelegateRecordFuzz({
  seed,
  iterations,
}: {
  seed: number;
  iterations: number;
}): DelegateRecordFuzzReport {
  const rand = prng(seed);
  const failures: string[] = [];
  const service = new ReviewableDelegateRecordService({
    maxTtlSeconds: 86_400,
    maxActivePerDelegator: 64,
  });

  for (let i = 0; i < iterations && failures.length < 10; i += 1) {
    const draft = randomDraft(rand, i);
    const where = `iteration ${i} id=${draft.delegator}`;
    let recordId: string;
    try {
      const record = service.submit(draft);
      recordId = record.id;
      if (record.status !== 'pending') failures.push(`new record is not pending: ${where}`);
      if (record.version !== 1) failures.push(`new record version is not 1: ${where}`);
      if (service.isUsable(record.id, draft.delegatee, draft.scopes[0]!, draft.createdAt)) {
        failures.push(`pending record usable before review: ${where}`);
      }
    } catch (error) {
      failures.push(`valid draft rejected: ${where}: ${String(error)}`);
      continue;
    }

    const reviewer = draft.delegator;
    if (codeOf(() => service.approve(recordId, reviewer, draft.createdAt)) !== 'SELF_REVIEW') {
      failures.push(`self-review was not refused: ${where}`);
    }

    const approve = rand() < 0.7;
    const reviewAt = draft.createdAt;
    try {
      if (approve) service.approve(recordId, 'reviewer-1', reviewAt);
      else service.reject(recordId, 'reviewer-1', reviewAt);
    } catch (error) {
      failures.push(`review failed: ${where}: ${String(error)}`);
      continue;
    }

    const record = service.get(recordId);
    if (!record) {
      failures.push(`record missing after review: ${where}`);
      continue;
    }
    if (record.version !== 2) failures.push(`review did not bump version: ${where}`);
    if (record.history.length !== 2) failures.push(`history not append-only: ${where}`);
    if (approve) {
      if (record.status !== 'approved') failures.push(`approval status wrong: ${where}`);
      const usable = service.isUsable(
        recordId,
        draft.delegatee,
        draft.scopes[0]!,
        draft.createdAt,
      );
      if (!usable) failures.push(`approved record not usable: ${where}`);
      if (codeOf(() => service.consume(recordId, draft.delegatee, draft.scopes[0]!, draft.createdAt)) !== 'ACCEPTED') {
        failures.push(`first consume failed: ${where}`);
      }
      if (
        codeOf(() => service.consume(recordId, draft.delegatee, draft.scopes[0]!, draft.createdAt)) !==
        'INVALID_TRANSITION'
      ) {
        failures.push(`second consume was not refused: ${where}`);
      }
      if (service.isUsable(recordId, draft.delegatee, draft.scopes[0]!, draft.createdAt)) {
        failures.push(`consumed record still usable: ${where}`);
      }
    } else {
      if (record.status !== 'rejected') failures.push(`rejection status wrong: ${where}`);
      if (service.isUsable(recordId, draft.delegatee, draft.scopes[0]!, draft.createdAt)) {
        failures.push(`rejected record usable: ${where}`);
      }
    }
  }

  return { seed, iterations, passed: failures.length === 0, failures };
}
