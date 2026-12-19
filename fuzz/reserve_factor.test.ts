import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAX_RESERVE_FACTOR_BPS,
  DEFAULT_MAX_STEP_BPS,
  ReserveFactorError,
  applyReserveFactorUpdate,
  runReserveFactorFuzz,
  splitInterest,
  validateReserveFactorConfig,
  type ReserveFactorConfig,
} from './reserve_factor';

function defaultConfig(): ReserveFactorConfig {
  return {
    factorBps: 1_000,
    maxFactorBps: DEFAULT_MAX_RESERVE_FACTOR_BPS,
    maxStepBps: DEFAULT_MAX_STEP_BPS,
    minUpdateIntervalSecs: 3_600,
    lastUpdatedSecs: 1_000,
  };
}

describe('reserve_factor fuzz & CI validation', () => {
  it('passes deterministic 1,000-iteration fuzz sweep for conservation, monotonicity, and floor rounding', () => {
    const report = runReserveFactorFuzz({ seed: 42, iterations: 1_000 });
    expect(report.passed).toBe(true);
    expect(report.failures).toEqual([]);
    expect(report.iterations).toBe(1_000);
  });

  it('enforces admin, cap, step, and cooldown guardrails on updates', () => {
    const cfg = defaultConfig();
    expect(() => validateReserveFactorConfig(cfg)).not.toThrow();

    expect(() => applyReserveFactorUpdate(cfg, false, 1_500, 5_000)).toThrowError(ReserveFactorError);
    expect(() => applyReserveFactorUpdate(cfg, true, 5_001, 5_000)).toThrowError(ReserveFactorError);
    expect(() => applyReserveFactorUpdate(cfg, true, 2_500, 5_000)).toThrowError(ReserveFactorError);
    expect(() => applyReserveFactorUpdate(cfg, true, 1_500, 2_000)).toThrowError(ReserveFactorError);

    const updated = applyReserveFactorUpdate(cfg, true, 1_800, 4_600);
    expect(updated.factorBps).toBe(1_800);
    expect(updated.lastUpdatedSecs).toBe(4_600);
  });

  it('rejects negative interest and invalid CI bounds', () => {
    expect(() => splitInterest(-1n, 1_000)).toThrowError(ReserveFactorError);
    expect(() =>
      validateReserveFactorConfig({
        ...defaultConfig(),
        factorBps: 6_000,
      }),
    ).toThrowError(ReserveFactorError);
  });
});
