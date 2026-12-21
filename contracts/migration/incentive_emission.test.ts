import { describe, expect, it } from 'vitest';
import {
  accrue,
  accrueAt,
  emittedBetween,
  IncentiveEmissionError,
  initialState,
  manualClock,
  migrateLegacySchedule,
  readClock,
  systemClock,
  validateSchedule,
  type EmissionSchedule,
} from './incentive_emission';

const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return (e as IncentiveEmissionError).code;
  }
  return 'OK';
};

const schedule: EmissionSchedule = validateSchedule({
  id: 'usdc-supply',
  startTime: 1_000,
  endTime: 2_000,
  ratePerSecond: 5n,
  budget: 5_000n,
});

describe('incentive emission clock (#1912)', () => {
  it('manual clock moves only when told and rejects non-second values', () => {
    const clock = manualClock(10);
    expect(clock.nowSeconds()).toBe(10);
    clock.advance(5);
    expect(readClock(clock)).toBe(15);
    clock.set(100);
    expect(clock.nowSeconds()).toBe(100);
    expect(code(() => clock.set(1.5))).toBe('INVALID_TIME');
    expect(code(() => clock.advance(-1))).toBe('INVALID_TIME');
    expect(code(() => manualClock(Date.now()))).toBe('INVALID_TIME');
  });

  it('system clock returns whole seconds', () => {
    const now = readClock(systemClock);
    expect(Number.isInteger(now)).toBe(true);
    expect(Math.abs(now - Date.now() / 1000)).toBeLessThan(2);
  });

  it('readClock refuses a clock that leaks milliseconds or NaN', () => {
    expect(code(() => readClock({ nowSeconds: () => Date.now() }))).toBe('INVALID_TIME');
    expect(code(() => readClock({ nowSeconds: () => Number.NaN }))).toBe('INVALID_TIME');
  });
});

describe('incentive emission schedule (#1912)', () => {
  it.each([
    [{ ...schedule, id: '' }],
    [{ ...schedule, endTime: 1_000 }],
    [{ ...schedule, startTime: 1.5 }],
    [{ ...schedule, ratePerSecond: -1n }],
    [{ ...schedule, budget: 5 as unknown as bigint }],
  ])('rejects invalid schedule %#', (input) => {
    expect(code(() => validateSchedule(input as EmissionSchedule))).toBe('INVALID_SCHEDULE');
  });

  it('emits only inside the half-open schedule window', () => {
    expect(emittedBetween(schedule, 0, 1_000)).toBe(0n);
    expect(emittedBetween(schedule, 0, 1_010)).toBe(50n);
    expect(emittedBetween(schedule, 1_990, 9_999)).toBe(50n);
    expect(emittedBetween(schedule, 1_500, 1_400)).toBe(0n);
  });

  it('accrues from the last accrual time to the clock', () => {
    const clock = manualClock(1_100);
    const first = accrue(schedule, initialState(schedule), clock);
    expect(first.delta).toBe(500n);
    expect(first.state).toEqual({ scheduleId: 'usdc-supply', lastAccrualTime: 1_100, emitted: 500n });
    clock.advance(100);
    const second = accrue(schedule, first.state, clock);
    expect(second.delta).toBe(500n);
    expect(second.state.emitted).toBe(1_000n);
    expect(second.exhausted).toBe(false);
  });

  it('is idempotent for repeated reads at the same second', () => {
    const at = accrueAt(schedule, initialState(schedule), 1_200);
    expect(accrueAt(schedule, at.state, 1_200).delta).toBe(0n);
  });

  it('caps emission at the budget and reports exhaustion', () => {
    const tight = validateSchedule({ ...schedule, budget: 120n });
    const a = accrueAt(tight, initialState(tight), 1_100);
    expect(a.delta).toBe(120n);
    expect(a.exhausted).toBe(true);
    expect(accrueAt(tight, a.state, 1_500).delta).toBe(0n);
  });

  it('reports exhaustion once the schedule has ended', () => {
    const done = accrueAt(schedule, initialState(schedule), 5_000);
    expect(done.delta).toBe(5_000n);
    expect(done.exhausted).toBe(true);
  });

  it('leaves a not-yet-started schedule untouched instead of reporting a regression', () => {
    const start = initialState(schedule);
    const early = accrueAt(schedule, start, 500);
    expect(early.state).toBe(start);
    expect(early.delta).toBe(0n);
    expect(early.exhausted).toBe(false);
  });

  it('refuses a clock that goes backwards and a mismatched state', () => {
    const a = accrueAt(schedule, initialState(schedule), 1_500);
    expect(code(() => accrueAt(schedule, a.state, 1_499))).toBe('CLOCK_REGRESSION');
    expect(code(() => accrueAt(schedule, { ...a.state, scheduleId: 'other' }, 1_600))).toBe('SCHEDULE_MISMATCH');
  });
});

describe('legacy schedule migration (#1912)', () => {
  it('converts millisecond records into seconds and keeps progress', () => {
    const migrated = migrateLegacySchedule({
      id: 'legacy',
      start: 1_700_000_000_000,
      end: 1_700_000_100_000,
      rate: '3',
      lastRun: 1_700_000_050_999,
      distributed: '150',
    });
    expect(migrated.convertedFromMillis).toBe(true);
    expect(migrated.schedule).toMatchObject({ startTime: 1_700_000_000, endTime: 1_700_000_100, budget: 300n });
    expect(migrated.state).toEqual({ scheduleId: 'legacy', lastAccrualTime: 1_700_000_050, emitted: 150n });
    expect(accrueAt(migrated.schedule, migrated.state, 1_700_000_100).delta).toBe(150n);
  });

  it('keeps second-based records as-is and honours an explicit cap', () => {
    const migrated = migrateLegacySchedule({ id: 's', start: 100, end: 200, rate: 10n, cap: '50' });
    expect(migrated.convertedFromMillis).toBe(false);
    expect(migrated.schedule.budget).toBe(50n);
    expect(migrated.state.lastAccrualTime).toBe(100);
  });

  it('clamps lastRun into the schedule window', () => {
    expect(migrateLegacySchedule({ id: 's', start: 100, end: 200, rate: 1n, lastRun: 5 }).state.lastAccrualTime).toBe(100);
    expect(migrateLegacySchedule({ id: 's', start: 100, end: 200, rate: 1n, lastRun: 999 }).state.lastAccrualTime).toBe(200);
  });

  it.each([
    [{ id: 's', start: -1, end: 200, rate: '1' }],
    [{ id: 's', start: 100, end: 200, rate: '1.5' }],
    [{ id: 's', start: 100, end: 200, rate: '1', cap: '10', distributed: '11' }],
    [{ id: '', start: 100, end: 200, rate: '1' }],
    [null],
  ])('rejects malformed legacy record %#', (legacy) => {
    expect(code(() => migrateLegacySchedule(legacy as never))).toBe('INVALID_SCHEDULE');
  });
});
