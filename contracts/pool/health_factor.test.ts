import { describe, expect, it } from 'vitest';
import {
  HealthFactorError,
  HealthFactorLimiter,
  MAX_CALLS_CEILING,
  MAX_DESCRIPTION_LENGTH,
  MAX_OPEN_REPORTS,
  MAX_TRACKED_CALLERS,
  MAX_WINDOW_SECS,
  computeHealthFactor,
  type HealthFactorLimiterConfig,
  type HealthFactorRejection,
} from './health_factor';

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
/** Distinct, well-formed Stellar account address for each `n`. */
const account = (n: number) => {
  let rest = n;
  let digits = '';
  do {
    digits = BASE32.charAt(rest % 32) + digits;
    rest = Math.floor(rest / 32);
  } while (rest > 0);
  return `G${digits.padStart(55, 'A')}`;
};
const ALICE = account(1);
const BOB = account(2);
const MALLORY = account(9);

const config = (overrides: Partial<HealthFactorLimiterConfig> = {}): HealthFactorLimiterConfig => ({
  maxCallsPerWindow: 3,
  windowSecs: 60,
  throttledMaxCalls: 1,
  reportQuorum: 3,
  reportCooldownSecs: 86_400,
  ...overrides,
});

function setup(overrides: Partial<HealthFactorLimiterConfig> = {}) {
  const logs: Array<[string, string, Record<string, unknown>]> = [];
  const counters: string[] = [];
  const gauges: Record<string, number> = {};
  const limiter = new HealthFactorLimiter(
    config(overrides),
    {
      info: (event, fields) => logs.push(['info', event, fields]),
      warn: (event, fields) => logs.push(['warn', event, fields]),
    },
    {
      increment: (name, labels) => counters.push(labels ? `${name}:${Object.values(labels).join(',')}` : name),
      gauge: (name, value) => {
        gauges[name] = value;
      },
    },
  );
  return { limiter, logs, counters, gauges };
}

const errorOf = (fn: () => unknown): HealthFactorError | undefined => {
  try {
    fn();
  } catch (error) {
    if (error instanceof HealthFactorError) return error;
    throw error;
  }
  return undefined;
};
const codeOf = (fn: () => unknown): HealthFactorRejection | undefined => errorOf(fn)?.code;

describe('health factor math (#1977)', () => {
  it('computes the health factor in bps with integer math', () => {
    expect(computeHealthFactor(10_000n, 0n, 8_000)).toBeNull();
    expect(computeHealthFactor(10_000n, 8_000n, 8_000)).toBe(10_000n);
    expect(computeHealthFactor(10_000n, 8_001n, 8_000)).toBe(9_998n);
    expect(computeHealthFactor(0n, 1n, 8_000)).toBe(0n);
  });

  it('refuses negative amounts and out-of-range thresholds', () => {
    expect(() => computeHealthFactor(-1n, 1n, 8_000)).toThrow(RangeError);
    expect(() => computeHealthFactor(1n, -1n, 8_000)).toThrow(RangeError);
    for (const bad of [0, 10_001, -5, 1.5, Number.NaN, Infinity]) {
      expect(() => computeHealthFactor(1n, 1n, bad)).toThrow(RangeError);
    }
  });
});

describe('health factor rate limit (#1977)', () => {
  it('allows calls up to the limit, then refuses with a retry hint until the window resets', () => {
    const { limiter } = setup();
    expect([2, 1, 0].map(() => limiter.checkAndRecord(ALICE, 100).remainingCalls)).toEqual([2, 1, 0]);
    expect(() => limiter.checkAndRecord(ALICE, 130)).toThrow(HealthFactorError);
    const limited = errorOf(() => limiter.checkAndRecord(ALICE, 159));
    expect(limited?.code).toBe('rate_limited');
    expect(limited?.retryAfterSecs).toBe(1);
    expect(limiter.checkAndRecord(ALICE, 160).remainingCalls).toBe(2);
  });

  it('keeps callers isolated', () => {
    const { limiter } = setup();
    for (let i = 0; i < 3; i++) limiter.checkAndRecord(ALICE, 0);
    expect(codeOf(() => limiter.checkAndRecord(ALICE, 1))).toBe('rate_limited');
    expect(limiter.checkAndRecord(BOB, 1).remainingCalls).toBe(2);
  });

  it('returns the health factor with the remaining budget', () => {
    const { limiter } = setup();
    expect(limiter.queryHealthFactor(ALICE, 10_000n, 8_000n, 8_000, 0)).toEqual({
      bps: 10_000n,
      liquidatable: false,
      remainingCalls: 2,
      throttled: false,
    });
    expect(limiter.queryHealthFactor(ALICE, 10_000n, 8_001n, 8_000, 0)).toMatchObject({ bps: 9_998n, liquidatable: true });
    expect(limiter.queryHealthFactor(ALICE, 10_000n, 0n, 8_000, 0)).toMatchObject({ bps: null, liquidatable: false });
  });

  it('counts invalid requests against the allowance so they cannot be used to dodge the limit', () => {
    const { limiter } = setup();
    expect(codeOf(() => limiter.queryHealthFactor(ALICE, -1n, 5n, 8_000, 0))).toBe('invalid_amount');
    expect(codeOf(() => limiter.queryHealthFactor(ALICE, 5n, 5n, 0, 0))).toBe('invalid_threshold');
    expect(codeOf(() => limiter.queryHealthFactor(ALICE, 5n, 5n, 10_001, 0))).toBe('invalid_threshold');
    expect(codeOf(() => limiter.queryHealthFactor(ALICE, 5n, 5n, 8_000, 0))).toBe('rate_limited');
  });

  it('refuses hostile callers and clocks without keying on them', () => {
    const { limiter } = setup();
    for (const bad of ['', 'not-an-address', ALICE + 'X', ALICE.toLowerCase(), '__proto__']) {
      expect(codeOf(() => limiter.checkAndRecord(bad, 0))).toBe('invalid_caller');
    }
    expect(codeOf(() => limiter.checkAndRecord(undefined as unknown as string, 0))).toBe('invalid_caller');
    for (const bad of [-1, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(codeOf(() => limiter.checkAndRecord(ALICE, bad))).toBe('invalid_time');
    }
    expect(limiter.trackedCallers).toBe(0);
  });

  it('keeps caller tracking bounded', () => {
    const { limiter } = setup();
    for (let n = 0; n < MAX_TRACKED_CALLERS * 3; n++) limiter.checkAndRecord(account(1_000 + n), n);
    expect(limiter.trackedCallers).toBe(MAX_TRACKED_CALLERS);
    const newest = account(1_000 + MAX_TRACKED_CALLERS * 3 - 1);
    expect(limiter.checkAndRecord(newest, MAX_TRACKED_CALLERS * 3).remainingCalls).toBe(1);
  });
});

describe('abuse-report intake (#1977)', () => {
  const file = (limiter: HealthFactorLimiter, reporter: string, subject = MALLORY, reasonCode = 1, now = 10) =>
    limiter.fileReport({ reporter, subject, reasonCode, description: ' polling every block ' }, now);

  it('files a report with a trimmed description and tracks it', () => {
    const { limiter } = setup();
    expect(file(limiter, ALICE)).toMatchObject({ id: 1, reason: 'excessive_polling', description: 'polling every block' });
    expect(limiter.openReports).toBe(1);
    expect(limiter.openReportsAgainst(MALLORY)).toBe(1);
  });

  it('throttles, but never blocks, a caller once enough distinct reporters have open reports', () => {
    const { limiter, logs, counters } = setup();
    file(limiter, account(1));
    file(limiter, account(2), MALLORY, 2);
    expect(limiter.isThrottled(MALLORY)).toBe(false);
    file(limiter, account(3), MALLORY, 3);
    expect(limiter.isThrottled(MALLORY)).toBe(true);
    expect(logs.some(([level, event]) => level === 'warn' && event === 'health_factor_caller_throttled')).toBe(true);
    expect(counters).toContain('health_factor_throttles_total');

    expect(limiter.checkAndRecord(MALLORY, 20)).toEqual({ remainingCalls: 0, throttled: true });
    expect(codeOf(() => limiter.checkAndRecord(MALLORY, 21))).toBe('rate_limited');
    expect(limiter.checkAndRecord(BOB, 21).throttled).toBe(false);
  });

  it('does not add up reports against different callers', () => {
    const { limiter } = setup();
    file(limiter, account(1), account(7));
    file(limiter, account(2), account(8));
    file(limiter, account(3), MALLORY);
    for (const subject of [account(7), account(8), MALLORY]) expect(limiter.isThrottled(subject)).toBe(false);
  });

  it('lets one reporter hold one open report and rate-limits repeat reporters', () => {
    const { limiter } = setup();
    file(limiter, ALICE);
    expect(codeOf(() => file(limiter, ALICE, MALLORY, 2, 20))).toBe('duplicate_reporter');
    expect(codeOf(() => file(limiter, ALICE, BOB, 2, 20))).toBe('duplicate_reporter');
    limiter.resolveReport(true, 1);
    const waiting = errorOf(() => file(limiter, ALICE, MALLORY, 2, 30));
    expect(waiting?.code).toBe('reporter_rate_limited');
    expect(waiting?.retryAfterSecs).toBe(86_380);
    expect(file(limiter, ALICE, MALLORY, 2, 10 + 86_400).id).toBe(2);
  });

  it('refuses hostile report input', () => {
    const { limiter } = setup();
    const reject = (input: Parameters<HealthFactorLimiter['fileReport']>[0]) => codeOf(() => limiter.fileReport(input, 10));
    const base = { reporter: ALICE, subject: MALLORY, reasonCode: 1 };
    expect(reject({ ...base, reasonCode: 0 })).toBe('invalid_reason');
    expect(reject({ ...base, reasonCode: 4 })).toBe('invalid_reason');
    expect(reject({ ...base, reasonCode: 1.5 })).toBe('invalid_reason');
    expect(reject({ ...base, reasonCode: 'constructor' as unknown as number })).toBe('invalid_reason');
    expect(reject({ ...base, reporter: 'nope' })).toBe('invalid_reporter');
    expect(reject({ ...base, subject: 'nope' })).toBe('invalid_subject');
    expect(reject({ ...base, subject: ALICE })).toBe('self_report');
    expect(reject({ ...base, description: 'x'.repeat(MAX_DESCRIPTION_LENGTH + 1) })).toBe('invalid_description');
    expect(reject({ ...base, description: 'bad\u0000text' })).toBe('invalid_description');
    expect(codeOf(() => limiter.fileReport(base, -1))).toBe('invalid_time');
    expect(limiter.openReports).toBe(0);
    expect(limiter.fileReport({ ...base, description: 'x'.repeat(MAX_DESCRIPTION_LENGTH) }, 10).id).toBe(1);
  });

  it('keeps report intake bounded', () => {
    const { limiter } = setup({ reportCooldownSecs: 0 });
    for (let n = 0; n < MAX_OPEN_REPORTS; n++) file(limiter, account(100 + n));
    expect(codeOf(() => file(limiter, account(500)))).toBe('intake_full');
    expect(limiter.openReports).toBe(MAX_OPEN_REPORTS);
  });

  it('lets only the admin resolve reports, which lifts the throttle', () => {
    const { limiter } = setup();
    for (let n = 1; n <= 3; n++) file(limiter, account(n));
    expect(codeOf(() => limiter.resolveReport(false, 1))).toBe('unauthorized_admin');
    expect(limiter.isThrottled(MALLORY)).toBe(true);
    limiter.resolveReport(true, 1);
    expect(limiter.isThrottled(MALLORY)).toBe(false);
    expect(codeOf(() => limiter.resolveReport(true, 1))).toBe('unknown_report');
    expect(codeOf(() => limiter.resolveReport(true, 99))).toBe('unknown_report');
  });

  it('turns throttling off when the quorum is 0', () => {
    const { limiter } = setup({ reportQuorum: 0 });
    for (let n = 1; n <= 5; n++) file(limiter, account(n));
    expect(limiter.isThrottled(MALLORY)).toBe(false);
  });
});

describe('limit configuration (#1977)', () => {
  it('refuses out-of-bounds configuration at construction', () => {
    const bad: Array<Partial<HealthFactorLimiterConfig>> = [
      { maxCallsPerWindow: 0 },
      { maxCallsPerWindow: MAX_CALLS_CEILING + 1 },
      { maxCallsPerWindow: 1.5 },
      { windowSecs: 0 },
      { windowSecs: MAX_WINDOW_SECS + 1 },
      { throttledMaxCalls: 0 },
      { throttledMaxCalls: 4 },
      { reportQuorum: -1 },
      { reportQuorum: MAX_OPEN_REPORTS + 1 },
      { reportCooldownSecs: -1 },
      { windowSecs: Number.NaN },
    ];
    for (const overrides of bad) {
      expect(codeOf(() => new HealthFactorLimiter(config(overrides)))).toBe('invalid_config');
    }
    expect(() => new HealthFactorLimiter(config({ reportQuorum: 0 }))).not.toThrow();
  });

  it('lets only the admin retune limits, and only within bounds', () => {
    const { limiter } = setup();
    const next = { maxCallsPerWindow: 10, windowSecs: 120, throttledMaxCalls: 2 };
    expect(codeOf(() => limiter.updateLimits(false, next))).toBe('unauthorized_admin');
    expect(codeOf(() => limiter.updateLimits(true, { ...next, maxCallsPerWindow: 0 }))).toBe('invalid_config');
    expect(codeOf(() => limiter.updateLimits(true, { ...next, throttledMaxCalls: 11 }))).toBe('invalid_config');
    expect(limiter.limits).toEqual(config());
    limiter.updateLimits(true, next);
    expect(limiter.limits).toEqual(config(next));
  });
});

describe('observability (#1977)', () => {
  it('logs and counts rejections, calls and reports without leaking descriptions', () => {
    const { limiter, logs, counters, gauges } = setup();
    for (let i = 0; i < 3; i++) limiter.checkAndRecord(ALICE, 0);
    expect(codeOf(() => limiter.checkAndRecord(ALICE, 1))).toBe('rate_limited');
    limiter.fileReport({ reporter: BOB, subject: ALICE, reasonCode: 2, description: 'private note 12345' }, 5);
    expect(codeOf(() => limiter.resolveReport(false, 1))).toBe('unauthorized_admin');
    limiter.resolveReport(true, 1);

    expect(counters).toContain('health_factor_calls_total:false');
    expect(counters).toContain('health_factor_rate_limited_total:false');
    expect(counters).toContain('health_factor_rejections_total:rate_limited');
    expect(counters).toContain('health_factor_abuse_reports_total:liquidation_sniping');
    expect(counters).toContain('health_factor_rejections_total:unauthorized_admin');
    expect(gauges.health_factor_abuse_reports_open).toBe(0);
    const events = logs.map(([, event]) => event);
    expect(events).toEqual(
      expect.arrayContaining(['health_factor_rejected', 'abuse_report_filed', 'abuse_report_resolve_rejected', 'abuse_report_resolved']),
    );
    expect(JSON.stringify(logs)).not.toContain('private note');
  });
});
