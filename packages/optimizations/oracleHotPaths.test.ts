import { describe, expect, it } from 'vitest';
import { encodeWithSchema, IncrementalOracleCache, replayBatches } from './oracleHotPaths';

describe('oracle hot paths', () => {
  it('returns cached values within TTL and evicts expired ones (#1945)', () => {
    const cache = new IncrementalOracleCache<number>(100, 2);
    cache.set('x', 42, 0);
    expect(cache.get('x', 50)).toBe(42);
    expect(cache.get('x', 101)).toBeUndefined();
  });

  it('encodes numeric fields as exact strings (#1946/#1947)', () => {
    expect(encodeWithSchema({ id: 1, amount: 9007199254740993n, note: 'x' }, ['amount'])).toEqual({
      id: 1,
      amount: '9007199254740993',
      note: 'x',
    });
  });

  it('streams replay in ordered batches (#1948)', () => {
    expect(replayBatches([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  });
});
