/**
 * Issue #1884 — collateral haircut review job.
 *
 * Moves haircut proposals forward on a schedule. It never decides anything a
 * human should decide. Each tick:
 *
 *   1. expires proposals whose review or apply window has closed;
 *   2. writes each approved haircut with a compare-and-set against the value
 *      reviewers saw, then marks the proposal applied;
 *   3. asks reviewers who have not acted yet to look at pending proposals.
 *
 * The review rules live in `contracts/rate_model/collateral_haircut.ts`.
 */

import { systemClock, type Clock } from '../../../../backend/src/lib/clock';
import type { Logger, Metrics } from '../../../../backend/src/services/gracePeriodAlerts';
import {
  HaircutReviewError,
  type HaircutProposal,
  type HaircutReviewBook,
} from '../../../../contracts/rate_model/collateral_haircut';

export interface HaircutStore {
  /**
   * Sets the asset's haircut to `toBps` only if it is currently `fromBps`.
   * Returns false when the live value differs.
   */
  compareAndSet(asset: string, fromBps: number, toBps: number, proposalId: string): Promise<boolean>;
}

export type ReviewNotice =
  | { kind: 'review_requested'; key: string; proposal: HaircutProposal; awaiting: string[] }
  | { kind: 'applied' | 'expired' | 'stale'; key: string; proposal: HaircutProposal };

export interface ReviewNotifier {
  /** Delivers a notice. `key` is stable per proposal state, so it can be deduplicated. */
  notify(notice: ReviewNotice): Promise<void>;
}

export interface HaircutJobOptions {
  clock?: Pick<Clock, 'nowSeconds'>;
  /** Accounts allowed to review, used to list who still needs to act. */
  reviewers: ReadonlySet<string>;
  logger?: Logger;
  metrics?: Metrics;
}

export interface HaircutJobReport {
  now: number;
  expired: string[];
  applied: string[];
  stale: string[];
  reviewRequested: string[];
  failed: Array<{ proposalId: string; code: string; message: string }>;
}

const noOpLogger: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const noOpMetrics: Metrics = { increment: () => undefined, observe: () => undefined };

export async function runCollateralHaircutReview(
  book: HaircutReviewBook,
  store: HaircutStore,
  notifier: ReviewNotifier,
  options: HaircutJobOptions,
): Promise<HaircutJobReport> {
  const logger = options.logger ?? noOpLogger;
  const metrics = options.metrics ?? noOpMetrics;
  const now = (options.clock ?? systemClock).nowSeconds();
  const report: HaircutJobReport = { now, expired: [], applied: [], stale: [], reviewRequested: [], failed: [] };

  const send = async (notice: ReviewNotice): Promise<void> => {
    try {
      await notifier.notify(notice);
      metrics.increment('collateral_haircut.notice', { kind: notice.kind });
    } catch (error) {
      metrics.increment('collateral_haircut.notice_failed', { kind: notice.kind });
      logger.warn('Haircut review notice failed', { key: notice.key, error: messageOf(error) });
    }
  };

  for (const proposal of book.expireDue(now)) {
    report.expired.push(proposal.id);
    metrics.increment('collateral_haircut.expired', { asset: proposal.asset });
    logger.warn('Haircut proposal expired without action', { proposalId: proposal.id, asset: proposal.asset });
    await send({ kind: 'expired', key: `${proposal.id}:expired`, proposal });
  }

  for (const proposal of book.list().filter((p) => p.status === 'approved')) {
    try {
      const written = await store.compareAndSet(proposal.asset, proposal.fromBps, proposal.toBps, proposal.id);
      if (!written) {
        report.stale.push(proposal.id);
        metrics.increment('collateral_haircut.stale_baseline', { asset: proposal.asset });
        logger.warn('Live haircut moved since review; not applied', { proposalId: proposal.id, asset: proposal.asset });
        await send({ kind: 'stale', key: `${proposal.id}:stale`, proposal });
        continue;
      }
      const applied = book.apply(proposal.id, proposal.fromBps, now);
      report.applied.push(applied.id);
      metrics.increment('collateral_haircut.applied', { asset: applied.asset });
      logger.info('Haircut change applied', {
        proposalId: applied.id,
        asset: applied.asset,
        fromBps: applied.fromBps,
        toBps: applied.toBps,
        approvals: applied.approvals.join(','),
      });
      await send({ kind: 'applied', key: `${applied.id}:applied`, proposal: applied });
    } catch (error) {
      const code = error instanceof HaircutReviewError ? error.code : 'UNEXPECTED';
      report.failed.push({ proposalId: proposal.id, code, message: messageOf(error) });
      metrics.increment('collateral_haircut.failed', { code });
      logger.error('Applying haircut change failed', { proposalId: proposal.id, code, error: messageOf(error) });
    }
  }

  for (const proposal of book.list().filter((p) => p.status === 'pending')) {
    const awaiting = [...options.reviewers].filter((r) => r !== proposal.proposer && !proposal.approvals.includes(r));
    report.reviewRequested.push(proposal.id);
    await send({
      kind: 'review_requested',
      key: `${proposal.id}:review:${proposal.approvals.length}`,
      proposal,
      awaiting,
    });
  }

  metrics.observe('collateral_haircut.pending', report.reviewRequested.length);
  logger.info('Collateral haircut review tick complete', {
    now,
    expired: report.expired.length,
    applied: report.applied.length,
    stale: report.stale.length,
    pending: report.reviewRequested.length,
    failed: report.failed.length,
  });
  return report;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
