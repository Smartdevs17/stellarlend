import { HaircutReviewBook } from '../../../../../contracts/rate_model/collateral_haircut';
import { runCollateralHaircutReview, type HaircutStore, type ReviewNotice } from '../index';

const reviewers = new Set(['alice', 'bob', 'carol']);
const base = { asset: 'XLM', proposer: 'alice', rationale: 'volatility spike on XLM', fromBps: 2_000, now: 0 };

function liveStore(initial: Record<string, number>) {
  const live = { ...initial };
  const store: HaircutStore = {
    compareAndSet: async (asset, from, to) => {
      if (live[asset] !== from) return false;
      live[asset] = to;
      return true;
    },
  };
  return { live, store };
}

function harness() {
  const notices: ReviewNotice[] = [];
  const counters: string[] = [];
  return {
    notices,
    counters,
    notifier: { notify: async (n: ReviewNotice) => void notices.push(n) },
    metrics: { increment: (n: string) => void counters.push(n), observe: () => undefined },
  };
}

const at = (seconds: number) => ({ nowSeconds: () => seconds });

describe('collateral haircut review job (#1884)', () => {
  it('applies approved changes, asks for pending reviews and expires stale ones', async () => {
    const book = new HaircutReviewBook({ policy: { reviewers, ttlSeconds: 100 } });
    book.propose({ ...base, id: 'raise', toBps: 2_500 });
    book.approve('raise', 'bob', 1);
    book.propose({ ...base, id: 'lower', asset: 'USDC', toBps: 1_800 });
    book.approve('lower', 'bob', 1);
    book.propose({ ...base, id: 'old', asset: 'BTC', toBps: 2_100 });
    const { live, store } = liveStore({ XLM: 2_000, USDC: 2_000, BTC: 2_000 });
    const h = harness();

    const report = await runCollateralHaircutReview(book, store, h.notifier, { reviewers, clock: at(50), metrics: h.metrics });
    expect(report.applied).toEqual(['raise']);
    expect(live.XLM).toBe(2_500);
    expect(book.get('raise')!.status).toBe('applied');
    expect(report.reviewRequested).toEqual(['lower', 'old']);
    expect(h.notices.find((n) => n.proposal.id === 'lower')).toMatchObject({
      kind: 'review_requested',
      key: 'lower:review:1',
      awaiting: ['carol'],
    });

    const later = await runCollateralHaircutReview(book, store, h.notifier, { reviewers, clock: at(100) });
    expect(later.expired).toEqual(['lower', 'old']);
    expect(live.USDC).toBe(2_000);
  });

  it('does not apply when the live haircut moved, and leaves the proposal for humans', async () => {
    const book = new HaircutReviewBook({ policy: { reviewers } });
    book.propose({ ...base, id: 'p', toBps: 2_500 });
    book.approve('p', 'bob', 1);
    const { live, store } = liveStore({ XLM: 2_200 });
    const h = harness();
    const report = await runCollateralHaircutReview(book, store, h.notifier, { reviewers, clock: at(2), metrics: h.metrics });
    expect(report.stale).toEqual(['p']);
    expect(live.XLM).toBe(2_200);
    expect(book.get('p')!.status).toBe('approved');
    expect(h.notices[0]).toMatchObject({ kind: 'stale', key: 'p:stale' });
    expect(h.counters).toContain('collateral_haircut.stale_baseline');
  });

  it('records a store failure and keeps the proposal approved for retry', async () => {
    const book = new HaircutReviewBook({ policy: { reviewers } });
    book.propose({ ...base, id: 'p', toBps: 2_500 });
    book.approve('p', 'bob', 1);
    const store: HaircutStore = { compareAndSet: async () => Promise.reject(new Error('rpc')) };
    const report = await runCollateralHaircutReview(book, store, harness().notifier, { reviewers, clock: at(2) });
    expect(report.failed).toEqual([{ proposalId: 'p', code: 'UNEXPECTED', message: 'rpc' }]);
    expect(book.get('p')!.status).toBe('approved');
  });

  it('does not let a notifier outage block applying a change', async () => {
    const book = new HaircutReviewBook({ policy: { reviewers } });
    book.propose({ ...base, id: 'p', toBps: 2_500 });
    book.approve('p', 'bob', 1);
    const { store } = liveStore({ XLM: 2_000 });
    const h = harness();
    const report = await runCollateralHaircutReview(
      book,
      store,
      { notify: async () => Promise.reject(new Error('smtp')) },
      { reviewers, clock: at(2), metrics: h.metrics },
    );
    expect(report.applied).toEqual(['p']);
    expect(h.counters).toContain('collateral_haircut.notice_failed');
  });
});
