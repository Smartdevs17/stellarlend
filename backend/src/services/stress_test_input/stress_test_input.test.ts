import { describe, expect, it, vi } from 'vitest';
import {
  generateFuzzedStressScenarios,
  StressTestInputLimiter,
  StressTestRejectedError,
  validateStressTestRequest,
} from './index';

describe('StressTestInputLimiter & fuzz-tested inputs (#1982)', () => {
  it('enforces per-caller sliding-window rate limits and window reset', () => {
    const onAllowed = vi.fn();
    const onRejected = vi.fn();
    const limiter = new StressTestInputLimiter({
      maxRequests: 2,
      windowMs: 1000,
      onAllowed,
      onRejected,
    });

    const req = {
      callerId: 'caller-1',
      scenarios: [{ asset: 'XLM', priceShockBps: -2500, collateralAmount: 1000, debtAmount: 400 }],
    };

    limiter.admit(req, 100);
    limiter.admit(req, 200);
    expect(() => limiter.admit(req, 300)).toThrow(StressTestRejectedError);
    // After sliding window passes, requests are admitted again.
    limiter.admit(req, 1150);
    expect(onAllowed).toHaveBeenCalledTimes(3);
    expect(onRejected).toHaveBeenCalledWith('caller-1', 'rate_limited');
  });

  it('fuzz-tests 200 generated scenarios without throwing unexpected exceptions', () => {
    const scenarios = generateFuzzedStressScenarios(1982, 200);
    let accepted = 0;
    let rejected = 0;
    for (const s of scenarios) {
      try {
        validateStressTestRequest({ callerId: 'fuzz', scenarios: [s] });
        accepted += 1;
      } catch (err) {
        expect(err).toBeInstanceOf(StressTestRejectedError);
        rejected += 1;
      }
    }
    expect(accepted).toBeGreaterThan(0);
    expect(rejected).toBeGreaterThan(0);
  });
});
