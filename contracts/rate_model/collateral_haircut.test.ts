import { describe, expect, it } from 'vitest';
import {
  HaircutReviewBook,
  HaircutReviewError,
  requiredApprovals,
  type HaircutReviewEvent,
  type HaircutReviewPolicy,
} from './collateral_haircut';

const policy: HaircutReviewPolicy = { reviewers: new Set(['alice', 'bob', 'carol', 'dave']), ttlSeconds: 100 };

const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return (e as HaircutReviewError).code;
  }
  return 'OK';
};

function book(events: HaircutReviewEvent[] = []) {
  return new HaircutReviewBook({ policy, onEvent: (e) => void events.push(e) });
}

const base = { id: 'p1', asset: 'XLM', proposer: 'alice', rationale: 'volatility spike on XLM', fromBps: 2_000, now: 0 };

describe('collateral haircut review (#1884)', () => {
  it('needs fewer approvals to raise than to lower, plus one for large moves', () => {
    expect(requiredApprovals(2_000, 2_500, policy)).toBe(1);
    expect(requiredApprovals(2_000, 1_500, policy)).toBe(2);
    expect(requiredApprovals(2_000, 3_000, policy)).toBe(2);
    expect(requiredApprovals(2_000, 1_000, policy)).toBe(3);
  });

  it('applies a raise after one independent approval', () => {
    const events: HaircutReviewEvent[] = [];
    const b = book(events);
    b.propose({ ...base, toBps: 2_500 });
    expect(b.approve('p1', 'bob', 10).status).toBe('approved');
    expect(b.apply('p1', 2_000, 20).status).toBe('applied');
    expect(events.map((e) => e.type)).toEqual(['proposed', 'approval_recorded', 'transition', 'transition']);
  });

  it('keeps a lowering pending until the second approval', () => {
    const b = book();
    b.propose({ ...base, toBps: 1_500 });
    expect(b.approve('p1', 'bob', 1).status).toBe('pending');
    expect(code(() => b.apply('p1', 2_000, 2))).toBe('INVALID_TRANSITION');
    expect(code(() => b.approve('p1', 'bob', 2))).toBe('ALREADY_REVIEWED');
    expect(b.approve('p1', 'carol', 3)).toMatchObject({ status: 'approved', approvals: ['bob', 'carol'] });
  });

  it('refuses self-review and non-reviewers', () => {
    const events: HaircutReviewEvent[] = [];
    const b = book(events);
    b.propose({ ...base, toBps: 2_500 });
    expect(code(() => b.approve('p1', 'alice', 1))).toBe('SELF_REVIEW');
    expect(code(() => b.approve('p1', 'mallory', 1))).toBe('UNAUTHORIZED_REVIEWER');
    expect(events.filter((e) => e.type === 'rejected_action')).toHaveLength(2);
  });

  it('records a rejection with its reviewer and reason', () => {
    const b = book();
    b.propose({ ...base, toBps: 2_500 });
    expect(code(() => b.reject('p1', 'bob', '  ', 1))).toBe('INVALID_PROPOSAL');
    expect(b.reject('p1', 'bob', 'oracle already prices this in', 1)).toMatchObject({
      status: 'rejected',
      rejectedBy: 'bob',
      rejectionReason: 'oracle already prices this in',
    });
    expect(code(() => b.approve('p1', 'carol', 2))).toBe('INVALID_TRANSITION');
  });

  it('expires stale proposals on review, on apply and in a sweep', () => {
    const b = book();
    b.propose({ ...base, toBps: 2_500 });
    expect(code(() => b.approve('p1', 'bob', 100))).toBe('PROPOSAL_EXPIRED');
    expect(b.get('p1')!.status).toBe('expired');

    b.propose({ ...base, id: 'p2', toBps: 2_500 });
    b.approve('p2', 'bob', 1);
    expect(code(() => b.apply('p2', 2_000, 150))).toBe('PROPOSAL_EXPIRED');

    b.propose({ ...base, id: 'p3', toBps: 2_500, now: 200 });
    expect(b.expireDue(299)).toEqual([]);
    expect(b.expireDue(300).map((p) => p.id)).toEqual(['p3']);
  });

  it('refuses to apply onto a haircut that moved since review', () => {
    const b = book();
    b.propose({ ...base, toBps: 2_500 });
    b.approve('p1', 'bob', 1);
    expect(code(() => b.apply('p1', 2_100, 2))).toBe('STALE_BASELINE');
    expect(b.get('p1')!.status).toBe('approved');
  });

  it('allows one open proposal per asset and unique ids', () => {
    const b = book();
    b.propose({ ...base, toBps: 2_500 });
    expect(code(() => b.propose({ ...base, id: 'p2', toBps: 2_600 }))).toBe('DUPLICATE_PROPOSAL');
    expect(code(() => b.propose({ ...base, asset: 'USDC', toBps: 2_600 }))).toBe('DUPLICATE_PROPOSAL');
  });

  it.each([
    [{ ...base, toBps: 9_001 }],
    [{ ...base, toBps: 2_000 }],
    [{ ...base, toBps: 1.5 }],
    [{ ...base, toBps: 2_500, rationale: 'short' }],
    [{ ...base, toBps: 2_500, proposer: '' }],
    [{ ...base, toBps: 2_500, now: -1 }],
  ])('rejects invalid proposal %#', (input) => {
    expect(code(() => book().propose(input))).toBe('INVALID_PROPOSAL');
  });

  it('refuses a proposal that cannot collect enough independent approvals', () => {
    const small = new HaircutReviewBook({ policy: { reviewers: new Set(['alice', 'bob']) } });
    expect(code(() => small.propose({ ...base, toBps: 1_500 }))).toBe('INVALID_PROPOSAL');
    expect(code(() => new HaircutReviewBook({ policy: { reviewers: new Set(['a']), approvalsToLower: 0 } }))).toBe(
      'INVALID_PROPOSAL',
    );
  });

  it('isolates a throwing observability hook', () => {
    const b = new HaircutReviewBook({ policy, onEvent: () => { throw new Error('hook'); } });
    b.propose({ ...base, toBps: 2_500 });
    expect(b.approve('p1', 'bob', 1).status).toBe('approved');
  });
});
