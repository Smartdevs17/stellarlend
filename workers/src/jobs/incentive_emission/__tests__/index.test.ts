import {
  initialState,
  manualClock,
  validateSchedule,
  type EmissionSchedule,
  type EmissionState,
} from '../../../../../contracts/migration/incentive_emission';
import { runIncentiveEmission, type EmissionEvent, type EmissionSink, type EmissionStore } from '../index';

const a = validateSchedule({ id: 'a', startTime: 100, endTime: 200, ratePerSecond: 2n, budget: 1_000n });
const b = validateSchedule({ id: 'b', startTime: 150, endTime: 160, ratePerSecond: 1n, budget: 10n });

/** In-memory store with a compare-and-set state table and an outbox. */
function memoryStore(rows: Array<{ schedule: EmissionSchedule; state: EmissionState }>) {
  const outbox: EmissionEvent[] = [];
  const exhausted = new Set<string>();
  const store: EmissionStore = {
    loadActive: async () => rows.filter((r) => !exhausted.has(r.schedule.id)),
    save: async (prev, next, done, event) => {
      const row = rows.find((r) => r.state === prev);
      if (!row) return false;
      row.state = next;
      if (done) exhausted.add(row.schedule.id);
      if (event) outbox.push(event);
      return true;
    },
    loadUnpublished: async () => [...outbox],
    markPublished: async (id) => {
      outbox.splice(outbox.findIndex((e) => e.id === id), 1);
    },
  };
  return { store, outbox, rows, exhausted };
}

function sinkRecorder(failTimes = 0) {
  const published: EmissionEvent[] = [];
  let failures = failTimes;
  const sink: EmissionSink = {
    publish: async (event) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error('bus down');
      }
      published.push(event);
    },
  };
  return { sink, published };
}

function observability() {
  const counters: string[] = [];
  const logs: string[] = [];
  return {
    counters,
    logs,
    metrics: { increment: (n: string) => void counters.push(n), observe: () => undefined },
    logger: {
      info: (m: string) => void logs.push(`info:${m}`),
      warn: (m: string) => void logs.push(`warn:${m}`),
      error: (m: string) => void logs.push(`error:${m}`),
    },
  };
}

describe('incentive emission job (#1912)', () => {
  it('reads the clock once and accrues every schedule to that second', async () => {
    const mem = memoryStore([
      { schedule: a, state: initialState(a) },
      { schedule: b, state: initialState(b) },
    ]);
    const { sink, published } = sinkRecorder();
    let reads = 0;
    const clock = { nowSeconds: () => (reads++, 170) };
    const report = await runIncentiveEmission(mem.store, sink, { clock });
    expect(reads).toBe(1);
    expect(report).toMatchObject({ now: 170, processed: 2, emitted: 150n, exhausted: 1, published: 2, pending: 0, failed: 0 });
    expect(published).toEqual([
      { id: 'a:100', scheduleId: 'a', amount: 140n, from: 100, to: 170 },
      { id: 'b:150', scheduleId: 'b', amount: 10n, from: 150, to: 170 },
    ]);
    expect(mem.outbox).toEqual([]);
    expect([...mem.exhausted]).toEqual(['b']);
  });

  it('writes nothing to the outbox when nothing accrued', async () => {
    const mem = memoryStore([{ schedule: a, state: initialState(a) }]);
    const { sink, published } = sinkRecorder();
    const report = await runIncentiveEmission(mem.store, sink, { clock: manualClock(50) });
    expect(report).toMatchObject({ processed: 1, emitted: 0n, published: 0 });
    expect(published).toEqual([]);
  });

  it('keeps a failed publish in the outbox and delivers it exactly once on the next tick', async () => {
    const mem = memoryStore([{ schedule: a, state: initialState(a) }]);
    const { sink, published } = sinkRecorder(1);
    const obs = observability();
    const clock = manualClock(110);

    const first = await runIncentiveEmission(mem.store, sink, { clock, ...obs });
    expect(first).toMatchObject({ emitted: 20n, published: 0, pending: 1, failed: 1 });
    expect(first.errors[0]).toMatchObject({ code: 'PUBLISH_FAILED', message: 'bus down' });
    expect(mem.rows[0]!.state.emitted).toBe(20n);
    expect(obs.counters).toContain('incentive_emission.publish_failed');

    clock.advance(10);
    const second = await runIncentiveEmission(mem.store, sink, { clock, ...obs });
    expect(second).toMatchObject({ emitted: 20n, published: 2, pending: 0, failed: 0 });
    expect(published.map((e) => [e.id, e.amount])).toEqual([
      ['a:100', 20n],
      ['a:110', 20n],
    ]);
  });

  it('isolates a clock regression on one schedule from the rest of the batch', async () => {
    const mem = memoryStore([
      { schedule: a, state: { ...initialState(a), lastAccrualTime: 190 } },
      { schedule: b, state: initialState(b) },
    ]);
    const obs = observability();
    const report = await runIncentiveEmission(mem.store, sinkRecorder().sink, { clock: manualClock(155), ...obs });
    expect(report).toMatchObject({ processed: 1, failed: 1 });
    expect(report.errors[0]).toMatchObject({ scheduleId: 'a', code: 'CLOCK_REGRESSION' });
    expect(obs.counters).toContain('incentive_emission.failed');
    expect(obs.logs).toContain('error:Emission tick failed for schedule');
  });

  it('skips a schedule another worker already advanced', async () => {
    const mem = memoryStore([]);
    const obs = observability();
    const store: EmissionStore = { ...mem.store, loadActive: async () => [{ schedule: a, state: initialState(a) }], save: async () => false };
    const { sink, published } = sinkRecorder();
    const report = await runIncentiveEmission(store, sink, { clock: manualClock(150), ...obs });
    expect(report).toMatchObject({ conflicts: 1, processed: 0, emitted: 0n });
    expect(published).toEqual([]);
    expect(obs.counters).toContain('incentive_emission.conflict');
  });

  it('reports an unreadable outbox without failing the accrual', async () => {
    const mem = memoryStore([{ schedule: a, state: initialState(a) }]);
    const store: EmissionStore = { ...mem.store, loadUnpublished: async () => Promise.reject(new Error('outbox')) };
    const report = await runIncentiveEmission(store, sinkRecorder().sink, { clock: manualClock(120) });
    expect(report).toMatchObject({ processed: 1, emitted: 40n });
    expect(report.errors[0]).toMatchObject({ code: 'OUTBOX_UNAVAILABLE' });
  });

  it('surfaces a store outage and rejects a clock leaking milliseconds', async () => {
    const obs = observability();
    const down: EmissionStore = {
      loadActive: async () => Promise.reject(new Error('db')),
      save: async () => true,
      loadUnpublished: async () => [],
      markPublished: async () => undefined,
    };
    await expect(runIncentiveEmission(down, sinkRecorder().sink, { clock: manualClock(1), ...obs })).rejects.toThrow('db');
    expect(obs.counters).toContain('incentive_emission.source_error');
    await expect(
      runIncentiveEmission(down, sinkRecorder().sink, { clock: { nowSeconds: () => Date.now() } }),
    ).rejects.toMatchObject({ code: 'INVALID_TIME' });
  });
});
