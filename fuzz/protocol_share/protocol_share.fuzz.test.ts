import { describe, expect, it } from 'vitest';
import { prng, runProtocolShareFuzz } from './index';

describe('protocol share fuzz (#1972)', () => {
  it.each([1, 42, 1972])('seed %i passes 2,000 iterations', (seed) => {
    const report = runProtocolShareFuzz({ seed, iterations: 2_000 });
    expect(report.failures).toEqual([]);
    expect(report.passed).toBe(true);
  });

  it('is deterministic for a seed', () => {
    const a = prng(7);
    const b = prng(7);
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
  });
});
