import { describe, expect, it, vi } from 'vitest';
import { LazyAPYDecomposition, type APYDecomposition } from './index';

describe('lazy APY decomposition (#1944)', () => {
  it('computes APY decomposition on first call', async () => {
    const lazy = new LazyAPYDecomposition();

    const decomp = await lazy.getDecomposition();

    expect(decomp).toMatchObject({
      baseRateBps: 200,
      incentiveBps: 0,
      reserveFeeBps: 100,
      totalBps: 100, // 200 + 0 + 0 - 100
    });
  });

  it('shares one build across concurrent callers', async () => {
    const lazy = new LazyAPYDecomposition();
    const calls = Promise.all([lazy.getDecomposition(), lazy.getDecomposition(), lazy.getDecomposition()]);

    const decomps = await calls;
    expect(decomps).toHaveLength(3);

    // All should return the same decomposition object (shared loader)
    const first = decomps[0];
    for (let i = 1; i < decomps.length; i += 1) {
      expect(decomps[i]).toEqual(first);
    }
  });

  it('reports load timing via callback', async () => {
    const callback = vi.fn();
    const lazy = new LazyAPYDecomposition({}, callback);

    await lazy.getDecomposition();
    await lazy.getDecomposition();

    // callback was called at least once with (success, decomposition, loadTimeMs)
    expect(callback).toHaveBeenCalled();
    const lastCall = callback.mock.lastCall;
    expect(lastCall).toHaveLength(3);
    expect(typeof lastCall[0]).toBe('boolean');
    expect(typeof lastCall[1]).toBe('object');
    expect(typeof lastCall[2]).toBe('number');
  });

  it('allows config overrides', async () => {
    const lazy = new LazyAPYDecomposition({
      baseRateBps: 150,
      incentiveBps: 50,
      reserveFeeBps: 50,
    });

    const decomp = await lazy.getDecomposition();

    expect(decomp.baseRateBps).toBe(150);
    expect(decomp.incentiveBps).toBe(50);
    expect(decomp.reserveFeeBps).toBe(50);
    // totalBps = 150 + utilisation + 50 - 50 = utilisation + 150
    expect(decomp.totalBps).toBeGreaterThan(100);
  });
});