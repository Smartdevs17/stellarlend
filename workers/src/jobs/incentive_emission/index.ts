/**
 * Issue #1912 — incentive emission job behind a single clock.
 *
 * Each tick reads the injected clock exactly once and accrues every active
 * schedule to that same second, so schedules processed late in a batch never
 * see a different "now" from those processed early. All emission maths lives
 * in `contracts/migration/incentive_emission.ts`; this job only loads state,
 * persists the result, publishes deltas, and reports.
 *
 * Publishing uses an outbox: the new state and its emission event are saved
 * in one compare-and-set, then published, then marked published. A publish
 * failure leaves the event in the outbox and the next tick retries it, so a
 * crash or bus outage can delay rewards but never drop or double-count them.
 */

import type { Logger, Metrics } from '../../../../backend/src/services/gracePeriodAlerts';
import {
  accrueAt,
  IncentiveEmissionError,
  readClock,
  systemClock,
  type EmissionClock,
  type EmissionSchedule,
  type EmissionState,
} from '../../../../contracts/migration/incentive_emission';

export interface EmissionEvent {
  /** `${scheduleId}:${from}`; unique because each state has one successor. */
  readonly id: string;
  readonly scheduleId: string;
  readonly amount: bigint;
  readonly from: number;
  readonly to: number;
}

export interface EmissionStore {
  /** Schedules that are not yet exhausted, with their current state. */
  loadActive(): Promise<ReadonlyArray<{ schedule: EmissionSchedule; state: EmissionState }>>;
  /**
   * Atomically persists `next` and, when given, adds `event` to the outbox,
   * only if the stored state still equals `previous` (compare-and-set).
   * Returns false when another worker got there first.
   */
  save(previous: EmissionState, next: EmissionState, exhausted: boolean, event: EmissionEvent | null): Promise<boolean>;
  /** Outbox events saved but not yet published, oldest first. */
  loadUnpublished(): Promise<ReadonlyArray<EmissionEvent>>;
  markPublished(eventId: string): Promise<void>;
}

export interface EmissionSink {
  /** Publishes emitted rewards. Must be idempotent on `event.id`. */
  publish(event: EmissionEvent): Promise<void>;
}

export interface EmissionJobOptions {
  clock?: EmissionClock;
  logger?: Logger;
  metrics?: Metrics;
}

export interface EmissionJobError {
  scheduleId: string;
  code: string;
  message: string;
}

export interface EmissionReport {
  now: number;
  processed: number;
  emitted: bigint;
  exhausted: number;
  conflicts: number;
  published: number;
  /** Events left in the outbox for the next tick. */
  pending: number;
  failed: number;
  errors: EmissionJobError[];
}

const noOpLogger: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const noOpMetrics: Metrics = { increment: () => undefined, observe: () => undefined };

/** Run one emission tick. A failing schedule never aborts the rest of the batch. */
export async function runIncentiveEmission(
  store: EmissionStore,
  sink: EmissionSink,
  options: EmissionJobOptions = {},
): Promise<EmissionReport> {
  const logger = options.logger ?? noOpLogger;
  const metrics = options.metrics ?? noOpMetrics;
  const now = readClock(options.clock ?? systemClock);
  const report: EmissionReport = { now, processed: 0, emitted: 0n, exhausted: 0, conflicts: 0, published: 0, pending: 0, failed: 0, errors: [] };

  let active: Awaited<ReturnType<EmissionStore['loadActive']>>;
  try {
    active = await store.loadActive();
  } catch (error) {
    logger.error('Incentive emission could not load schedules', { error: messageOf(error) });
    metrics.increment('incentive_emission.source_error');
    throw error;
  }

  for (const { schedule, state } of active) {
    try {
      const accrual = accrueAt(schedule, state, now);
      if (accrual.state === state) {
        report.processed += 1;
        continue;
      }
      const event: EmissionEvent | null =
        accrual.delta > 0n
          ? { id: `${schedule.id}:${state.lastAccrualTime}`, scheduleId: schedule.id, amount: accrual.delta, from: state.lastAccrualTime, to: now }
          : null;
      if (!(await store.save(state, accrual.state, accrual.exhausted, event))) {
        report.conflicts += 1;
        metrics.increment('incentive_emission.conflict', { schedule: schedule.id });
        logger.warn('Emission state changed concurrently; skipped', { scheduleId: schedule.id });
        continue;
      }
      report.processed += 1;
      if (event) {
        report.emitted += event.amount;
        metrics.observe('incentive_emission.emitted', Number(event.amount), { schedule: schedule.id });
      }
      if (accrual.exhausted) {
        report.exhausted += 1;
        logger.info('Emission schedule exhausted', { scheduleId: schedule.id, emitted: accrual.state.emitted.toString() });
      }
    } catch (error) {
      const code = error instanceof IncentiveEmissionError ? error.code : 'UNEXPECTED';
      report.failed += 1;
      report.errors.push({ scheduleId: schedule.id, code, message: messageOf(error) });
      metrics.increment('incentive_emission.failed', { schedule: schedule.id, code });
      logger.error('Emission tick failed for schedule', { scheduleId: schedule.id, code, error: messageOf(error) });
    }
  }

  await drainOutbox(store, sink, report, logger, metrics);

  metrics.increment('incentive_emission.tick', { outcome: report.failed === 0 ? 'ok' : 'partial' });
  logger.info('Incentive emission tick complete', {
    now,
    processed: report.processed,
    emitted: report.emitted.toString(),
    exhausted: report.exhausted,
    conflicts: report.conflicts,
    published: report.published,
    pending: report.pending,
    failed: report.failed,
  });
  return report;
}

/** Publishes outbox events in order; stops at the first failure to keep order. */
async function drainOutbox(
  store: EmissionStore,
  sink: EmissionSink,
  report: EmissionReport,
  logger: Logger,
  metrics: Metrics,
): Promise<void> {
  let events: ReadonlyArray<EmissionEvent>;
  try {
    events = await store.loadUnpublished();
  } catch (error) {
    report.failed += 1;
    report.errors.push({ scheduleId: '*', code: 'OUTBOX_UNAVAILABLE', message: messageOf(error) });
    metrics.increment('incentive_emission.outbox_error');
    logger.error('Emission outbox could not be read', { error: messageOf(error) });
    return;
  }
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]!;
    try {
      await sink.publish(event);
      await store.markPublished(event.id);
      report.published += 1;
    } catch (error) {
      report.pending = events.length - i;
      report.failed += 1;
      report.errors.push({ scheduleId: event.scheduleId, code: 'PUBLISH_FAILED', message: messageOf(error) });
      metrics.increment('incentive_emission.publish_failed', { schedule: event.scheduleId });
      logger.warn('Emission event left in outbox for retry', { eventId: event.id, error: messageOf(error) });
      return;
    }
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
