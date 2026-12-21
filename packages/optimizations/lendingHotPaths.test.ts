import { describe, expect, it } from 'vitest';
import {
  flashLoanPremium,
  RequestScopedLoader,
  VariantMemo,
  withdrawCapKey,
} from './lendingHotPaths';

describe('lending hot paths', () => {
  it('builds bounded withdraw-cap keys (#1949)', () => {
    expect(withdrawCapKey('t1', 'XLM')).toBe('wc:t1:XLM');
  });

  it('computes exact flash-loan premium (#1950)', () => {
    expect(flashLoanPremium(1_000_000n, 10)).toBe(1_000n);
    expect(() => flashLoanPremium(1n, 10_001)).toThrow();
  });

  it('deduplicates concurrent loads (#1954)', async () => {
    const loader = new RequestScopedLoader<string, number>();
    let calls = 0;
    const compute = async () => {
      calls += 1;
      return 42;
    };
    const [a, b] = await Promise.all([loader.load('k', compute), loader.load('k', compute)]);
    expect(a).toBe(42);
    expect(b).toBe(42);
    expect(calls).toBe(1);
  });

  it('memoizes image variants with a bound (#1955)', () => {
    const memo = new VariantMemo<string>(2);
    let calls = 0;
    const make = () => {
      calls += 1;
      return `v${calls}`;
    };
    expect(memo.get('avif', make)).toBe('v1');
    expect(memo.get('avif', make)).toBe('v1');
    expect(calls).toBe(1);
  });
});
