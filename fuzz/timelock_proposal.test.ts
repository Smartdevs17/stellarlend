import { describe, expect, it } from 'vitest';
import { prng, runTimelockProposalFuzz } from './timelock_proposal';

describe('timelock proposal fuzz (#1933)', () => {
  it.each([1, 42, 1933])('seed %i passes 500 iterations', (seed) => {
    const report = runTimelockProposalFuzz({ seed, iterations: 500 });
    expect(report.failures).toEqual([]);
    expect(report.passed).toBe(true);
  });

  it('is deterministic for a seed', () => {
    const a = prng(1933);
    const b = prng(1933);
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
  });
});
