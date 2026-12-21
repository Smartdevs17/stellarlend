import { describe, expect, it } from 'vitest';
import { prng, runDelegateRecordFuzz } from './index';

describe('delegate record review fuzz (#1935)', () => {
  it.each([1, 42, 1935])('seed %i passes 500 iterations', (seed) => {
    const report = runDelegateRecordFuzz({ seed, iterations: 500 });
    expect(report.failures).toEqual([]);
    expect(report.passed).toBe(true);
  });

  it('is deterministic for a seed', () => {
    const a = prng(19);
    const b = prng(19);
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
  });
});
