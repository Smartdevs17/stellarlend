import { describe, expect, it, vi } from 'vitest';
import {
  batchSnapshots,
  debounceGrace,
  encodeRiskBucket,
  keeperRouteChunk,
} from './governanceHotPaths';

describe('governance hot paths', () => {
  it('names route-level keeper chunks (#1957)', () => {
    expect(keeperRouteChunk('/slash/keeper')).toBe('keeper:slash/keeper');
  });

  it('encodes risk weights exactly (#1958)', () => {
    expect(encodeRiskBucket(9007199254740993n)).toBe('9007199254740993');
    expect(encodeRiskBucket(null)).toBeNull();
  });

  it('batches snapshots for Suspense (#1959)', () => {
    expect(batchSnapshots([1, 2, 3], 2)).toEqual([[1, 2], [3]]);
  });

  it('debounces grace timers (#1960)', () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const debounced = debounceGrace(fn, 100);
    debounced();
    debounced();
    vi.advanceTimersByTime(100);
    expect(fn).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });
});
