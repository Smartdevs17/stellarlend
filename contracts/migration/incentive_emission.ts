/**
 * Incentive emission behind a single clock abstraction (issue #1912).
 *
 * Emission used to be computed from whichever time source the caller had at
 * hand: ledger seconds in one place, `Date.now()` milliseconds in another,
 * and per-schedule "last run" timestamps in a third. This module is the one
 * definition of emission maths, and every read of "now" goes through
 * `EmissionClock`: the `nowSeconds` slice of the repo-wide `Clock` in
 * `backend/src/lib/clock.ts`. It always speaks Unix seconds, the same unit as
 * the Soroban ledger timestamp exposed by `contracts/clock`.
 *
 * Legacy schedules stored millisecond timestamps. `migrateLegacySchedule`
 * converts them once into the canonical seconds-based `EmissionSchedule`, so
 * nothing downstream needs to know two units exist.
 *
 * Amounts are bigint token base units; time is integer Unix seconds.
 */
import { systemClock, type Clock } from '../../backend/src/lib/clock';

export { systemClock };

/** i128::MAX, the largest amount the on-chain side can hold. */
export const MAX_AMOUNT = (1n << 127n) - 1n;
/** Any timestamp above this is treated as milliseconds by the legacy migration. */
export const MAX_SECONDS_TIMESTAMP = 100_000_000_000; // year 5138

export type IncentiveEmissionErrorCode =
  | 'INVALID_SCHEDULE'
  | 'INVALID_TIME'
  | 'CLOCK_REGRESSION'
  | 'SCHEDULE_MISMATCH';

export class IncentiveEmissionError extends Error {
  constructor(
    public readonly code: IncentiveEmissionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'IncentiveEmissionError';
  }
}

/** The single source of time for emission: whole Unix seconds. */
export type EmissionClock = Pick<Clock, 'nowSeconds'>;

/** A clock pinned to a value that tests and replays can move explicitly. */
export interface ManualClock extends EmissionClock {
  set(seconds: number): void;
  advance(seconds: number): void;
}

export function manualClock(startSeconds: number): ManualClock {
  let now = assertSeconds(startSeconds, 'startSeconds');
  return {
    nowSeconds: () => now,
    set: (seconds) => {
      now = assertSeconds(seconds, 'seconds');
    },
    advance: (seconds) => {
      now = assertSeconds(now + assertSeconds(seconds, 'advance'), 'seconds');
    },
  };
}

/** Reads the clock once and validates the value so callers never see junk. */
export function readClock(clock: EmissionClock): number {
  return assertSeconds(clock.nowSeconds(), 'clock');
}

export interface EmissionSchedule {
  readonly id: string;
  /** Inclusive start, Unix seconds. */
  readonly startTime: number;
  /** Exclusive end, Unix seconds. */
  readonly endTime: number;
  /** Tokens emitted per second while the schedule is active. */
  readonly ratePerSecond: bigint;
  /** Hard cap on total emission; emission never exceeds it. */
  readonly budget: bigint;
}

export interface EmissionState {
  readonly scheduleId: string;
  /** Last second up to which emission was accrued. */
  readonly lastAccrualTime: number;
  /** Total emitted so far; never exceeds the schedule budget. */
  readonly emitted: bigint;
}

export interface Accrual {
  readonly state: EmissionState;
  /** Newly emitted since the previous state. */
  readonly delta: bigint;
  /** True once the budget is spent or the schedule has ended. */
  readonly exhausted: boolean;
}

export function validateSchedule(input: EmissionSchedule): EmissionSchedule {
  const fail = (msg: string): never => {
    throw new IncentiveEmissionError('INVALID_SCHEDULE', msg);
  };
  if (!input || typeof input.id !== 'string' || input.id.length === 0) fail('schedule id is required');
  if (!isSeconds(input.startTime) || !isSeconds(input.endTime)) fail('start and end must be Unix seconds');
  if (input.endTime <= input.startTime) fail('endTime must be after startTime');
  if (typeof input.ratePerSecond !== 'bigint' || input.ratePerSecond < 0n || input.ratePerSecond > MAX_AMOUNT) {
    fail('ratePerSecond must be a bigint in 0..=i128::MAX');
  }
  if (typeof input.budget !== 'bigint' || input.budget < 0n || input.budget > MAX_AMOUNT) {
    fail('budget must be a bigint in 0..=i128::MAX');
  }
  return Object.freeze({ ...input });
}

/** Uncapped emission for the half-open window [from, to) clipped to the schedule. */
export function emittedBetween(schedule: EmissionSchedule, from: number, to: number): bigint {
  assertSeconds(from, 'from');
  assertSeconds(to, 'to');
  const start = Math.max(from, schedule.startTime);
  const end = Math.min(to, schedule.endTime);
  if (end <= start) return 0n;
  return BigInt(end - start) * schedule.ratePerSecond;
}

export function initialState(schedule: EmissionSchedule): EmissionState {
  return Object.freeze({ scheduleId: schedule.id, lastAccrualTime: schedule.startTime, emitted: 0n });
}

/**
 * Accrues emission from `state.lastAccrualTime` to the clock's now, capped at
 * the budget. A clock that reads earlier than the last accrual is refused
 * rather than silently clamped, because it means two time sources disagree.
 * The one exception is a schedule that has not started: its initial state is
 * returned unchanged (the same object) so callers can skip the write.
 */
export function accrue(schedule: EmissionSchedule, state: EmissionState, clock: EmissionClock): Accrual {
  return accrueAt(schedule, state, readClock(clock));
}

/** Same as `accrue`, for callers that already read the clock once per batch. */
export function accrueAt(schedule: EmissionSchedule, state: EmissionState, now: number): Accrual {
  assertSeconds(now, 'now');
  if (state.scheduleId !== schedule.id) {
    throw new IncentiveEmissionError('SCHEDULE_MISMATCH', `state ${state.scheduleId} is not for ${schedule.id}`);
  }
  if (now < state.lastAccrualTime && state.lastAccrualTime === schedule.startTime && state.emitted === 0n) {
    // Not started yet: the initial state's time is a floor, not a past reading.
    return Object.freeze({ state, delta: 0n, exhausted: schedule.budget === 0n });
  }
  if (now < state.lastAccrualTime) {
    throw new IncentiveEmissionError(
      'CLOCK_REGRESSION',
      `clock reads ${now}, earlier than last accrual ${state.lastAccrualTime}`,
    );
  }
  const remaining = schedule.budget - state.emitted;
  const raw = emittedBetween(schedule, state.lastAccrualTime, now);
  const delta = raw < remaining ? raw : remaining > 0n ? remaining : 0n;
  const next: EmissionState = Object.freeze({
    scheduleId: schedule.id,
    lastAccrualTime: now,
    emitted: state.emitted + delta,
  });
  return Object.freeze({
    state: next,
    delta,
    exhausted: next.emitted >= schedule.budget || now >= schedule.endTime,
  });
}

/** Shape written by the pre-#1912 emission code. Timestamps may be ms or s. */
export interface LegacyEmissionSchedule {
  id: string;
  start: number;
  end: number;
  /** Decimal string or bigint; per second. */
  rate: string | bigint;
  /** Optional; absent means "rate × duration". */
  cap?: string | bigint;
  lastRun?: number;
  distributed?: string | bigint;
}

export interface MigratedSchedule {
  schedule: EmissionSchedule;
  state: EmissionState;
  /** True when the legacy record used millisecond timestamps. */
  convertedFromMillis: boolean;
}

/** One-way migration from legacy records into the canonical seconds shape. */
export function migrateLegacySchedule(legacy: LegacyEmissionSchedule): MigratedSchedule {
  if (!legacy || typeof legacy !== 'object') {
    throw new IncentiveEmissionError('INVALID_SCHEDULE', 'legacy schedule must be an object');
  }
  const convertedFromMillis = legacy.start > MAX_SECONDS_TIMESTAMP || legacy.end > MAX_SECONDS_TIMESTAMP;
  const toSeconds = (t: number, field: string): number => {
    if (!Number.isSafeInteger(t) || t < 0) {
      throw new IncentiveEmissionError('INVALID_SCHEDULE', `${field} must be a non-negative integer`);
    }
    return convertedFromMillis ? Math.floor(t / 1000) : t;
  };
  const startTime = toSeconds(legacy.start, 'start');
  const endTime = toSeconds(legacy.end, 'end');
  const ratePerSecond = parseAmount(legacy.rate, 'rate');
  const budget =
    legacy.cap === undefined ? BigInt(Math.max(0, endTime - startTime)) * ratePerSecond : parseAmount(legacy.cap, 'cap');
  const schedule = validateSchedule({ id: legacy.id, startTime, endTime, ratePerSecond, budget });

  const emitted = legacy.distributed === undefined ? 0n : parseAmount(legacy.distributed, 'distributed');
  if (emitted > budget) {
    throw new IncentiveEmissionError('INVALID_SCHEDULE', 'distributed exceeds the schedule budget');
  }
  const lastAccrualTime =
    legacy.lastRun === undefined
      ? startTime
      : Math.min(Math.max(toSeconds(legacy.lastRun, 'lastRun'), startTime), endTime);
  return {
    schedule,
    state: Object.freeze({ scheduleId: schedule.id, lastAccrualTime, emitted }),
    convertedFromMillis,
  };
}

function parseAmount(value: unknown, field: string): bigint {
  let parsed: bigint | undefined;
  if (typeof value === 'bigint') parsed = value;
  else if (typeof value === 'string' && /^(0|[1-9]\d{0,38})$/.test(value)) parsed = BigInt(value);
  if (parsed === undefined || parsed < 0n || parsed > MAX_AMOUNT) {
    throw new IncentiveEmissionError('INVALID_SCHEDULE', `${field} must be an integer in 0..=i128::MAX`);
  }
  return parsed;
}

function isSeconds(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_SECONDS_TIMESTAMP;
}

function assertSeconds(value: number, field: string): number {
  if (!isSeconds(value)) {
    throw new IncentiveEmissionError('INVALID_TIME', `${field} must be whole Unix seconds, got ${String(value)}`);
  }
  return value;
}
