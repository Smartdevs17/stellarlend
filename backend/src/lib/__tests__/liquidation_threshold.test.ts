import { describe, expect, it } from 'vitest';
import {
  LiquidationThresholdError,
  LiquidationThresholdGuard,
  MAX_DESCRIPTION_LENGTH,
  MAX_OPEN_REPORTS,
  type ThresholdLogger,
  type ThresholdMetrics,
} from '../liquidation_threshold';

/** A distinct, well-formed Stellar account id for reporter `n`. */
const account = (n: number) => {
  const letters = [Math.floor(n / 676) % 26, Math.floor(n / 26) % 26, n % 26].map((d) => String.fromCharCode(65 + d)).join('');
  return `G${'A'.repeat(52)}${letters}`;
};

function setup(overrides: Partial<ConstructorParameters<typeof LiquidationThresholdGuard>[0]> = {}) {
  const logs: Array<[string, string, Record<string, unknown>]> = [];
  const counters: Record<string, number> = {};
  const logger: ThresholdLogger = {
    info: (e, f) => logs.push(['info', e, f]),
    warn: (e, f) => logs.push(['warn', e, f]),
  };
  const metrics: ThresholdMetrics = {
    increment: (name, labels) => {
      const key = labels ? `${name}{${Object.values(labels).join(',')}}` : name;
      counters[key] = (counters[key] ?? 0) + 1;
    },
    gauge: (name, value) => {
      counters[name] = value;
    },
  };
  const guard = new LiquidationThresholdGuard(
    { thresholdBps: 8_000, collateralFactorBps: 7_500, maxStepBps: 500, minUpdateIntervalSecs: 3_600, freezeQuorum: 3, reportCooldownSecs: 86_400, ...overrides },
    1_000,
    logger,
    metrics,
  );
  return { guard, logs, counters };
}

const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    if (error instanceof LiquidationThresholdError) return error.code;
    throw error;
  }
  return undefined;
};

describe('liquidation threshold guard (#1973)', () => {
  it('refuses an out-of-bounds configuration', () => {
    expect(() => setup({ thresholdBps: 7_600 })).toThrow(LiquidationThresholdError);
    expect(() => setup({ thresholdBps: 9_600 })).toThrow(LiquidationThresholdError);
  });

  it('applies a valid admin update and logs it', () => {
    const { guard, logs, counters } = setup();
    guard.update(true, 8_300, 5_000);
    expect(guard.threshold).toBe(8_300);
    expect(logs).toContainEqual(['info', 'liquidation_threshold_updated', { fromBps: 8_000, toBps: 8_300 }]);
    expect(counters.liquidation_threshold_updates_total).toBe(1);
  });

  it('enforces admin, bounds, cooldown and step guardrails', () => {
    const { guard, counters } = setup();
    expect(codeOf(() => guard.update(false, 8_100, 5_000))).toBe('unauthorized_admin');
    expect(codeOf(() => guard.update(true, 7_600, 5_000))).toBe('out_of_bounds');
    expect(codeOf(() => guard.update(true, 8_100, 2_000))).toBe('cooldown');
    expect(codeOf(() => guard.update(true, 8_600, 5_000))).toBe('step_too_large');
    expect(guard.threshold).toBe(8_000);
    expect(counters['liquidation_threshold_rejections_total{unauthorized_admin}']).toBe(1);
  });

  it('a quorum of reports freezes lowering, not raising, until resolved', () => {
    const { guard, logs, counters } = setup();
    for (const n of [1, 2, 3]) guard.fileReport({ reporter: account(n), reasonCode: 1 }, 10);
    expect(guard.frozen).toBe(true);
    expect(logs.some(([level, event]) => level === 'warn' && event === 'liquidation_threshold_frozen')).toBe(true);
    expect(counters.liquidation_threshold_freezes_total).toBe(1);
    expect(codeOf(() => guard.update(true, 7_800, 5_000))).toBe('frozen_by_reports');
    guard.update(true, 8_200, 5_000);

    expect(codeOf(() => guard.resolveReport(false, 1))).toBe('unauthorized_admin');
    guard.resolveReport(true, 1);
    expect(guard.frozen).toBe(false);
    expect(codeOf(() => guard.resolveReport(true, 1))).toBe('unknown_report');
    guard.update(true, 7_800, 9_000);
    expect(guard.threshold).toBe(7_800);
  });

  it('one reporter cannot reach quorum alone', () => {
    const { guard } = setup();
    guard.fileReport({ reporter: account(1), reasonCode: 2 }, 10);
    expect(codeOf(() => guard.fileReport({ reporter: account(1), reasonCode: 2 }, 20))).toBe('duplicate_reporter');
    guard.resolveReport(true, 1);
    expect(codeOf(() => guard.fileReport({ reporter: account(1), reasonCode: 2 }, 30))).toBe('reporter_rate_limited');
    expect(guard.fileReport({ reporter: account(1), reasonCode: 2 }, 10 + 86_400).id).toBe(2);
  });

  it('refuses hostile report input without logging its text', () => {
    const { guard, logs } = setup();
    expect(codeOf(() => guard.fileReport({ reporter: account(1), reasonCode: 9 }, 10))).toBe('invalid_reason');
    expect(codeOf(() => guard.fileReport({ reporter: account(1), reasonCode: 1.5 }, 10))).toBe('invalid_reason');
    expect(codeOf(() => guard.fileReport({ reporter: 'not-an-address', reasonCode: 1 }, 10))).toBe('invalid_reporter');
    expect(codeOf(() => guard.fileReport({ reporter: account(1), reasonCode: 1, description: 'x'.repeat(MAX_DESCRIPTION_LENGTH + 1) }, 10))).toBe('invalid_description');
    expect(codeOf(() => guard.fileReport({ reporter: account(1), reasonCode: 1, description: 'fake\u0000log' }, 10))).toBe('invalid_description');
    const secret = 'my secret note';
    guard.fileReport({ reporter: account(1), reasonCode: 1, description: secret }, 10);
    expect(JSON.stringify(logs)).not.toContain(secret);
  });

  it('bounds the number of open reports', () => {
    const { guard } = setup({ freezeQuorum: 0 });
    for (let n = 0; n < MAX_OPEN_REPORTS; n++) guard.fileReport({ reporter: account(n), reasonCode: 1 }, 10);
    expect(codeOf(() => guard.fileReport({ reporter: account(999), reasonCode: 1 }, 10))).toBe('intake_full');
    expect(guard.frozen).toBe(false);
  });

  it('checks liquidatability with integer math', () => {
    const { guard } = setup();
    expect(guard.isLiquidatable(10_000n, 8_000n)).toBe(false);
    expect(guard.isLiquidatable(10_000n, 8_001n)).toBe(true);
    expect(() => guard.isLiquidatable(-1n, 0n)).toThrow(RangeError);
  });
});
