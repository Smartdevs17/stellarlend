import { describe, expect, it, vi } from 'vitest';
import {
  PositionUpgradeEventCache,
  PositionUpgradeEventCacheError,
  type PositionUpgradeEvent,
  type PositionUpgradeEventMetric,
} from './index';

function event(id: string, overrides: Partial<PositionUpgradeEvent> = {}): PositionUpgradeEvent {
  return {
    id,
    positionId: `pos-${id}`,
    fromVersion: 1,
    toVersion: 2,
    occurredAt: 1_000,
    ...overrides,
  };
}

function setup(options: { maxEntries?: number; ttlSeconds?: number } = {}) {
  const metrics: PositionUpgradeEventMetric[] = [];
  let now = 100;
  const cache = new PositionUpgradeEventCache({
    maxEntries: options.maxEntries ?? 2,
    ttlSeconds: options.ttlSeconds ?? 10,
    nowSeconds: () => now,
    onMetric: (metric) => metrics.push(metric),
  });
  return {
    cache,
    metrics,
    setNow: (value: number) => {
      now = value;
    },
  };
}

describe('position upgrade event cache (#1939)', () => {
  it('caches events and records hit and miss metrics', () => {
    const { cache, metrics } = setup();
    expect(cache.get('missing')).toBeUndefined();
    const stored = cache.set('k1', event('e1'));
    expect(stored).toMatchObject({ id: 'e1', positionId: 'pos-e1' });
    expect(Object.isFrozen(stored)).toBe(true);
    expect(cache.get('k1')).toEqual(stored);
    expect(cache.has('k1')).toBe(true);
    expect(cache.getMetrics()).toMatchObject({
      hits: 1,
      misses: 1,
      evictions: 0,
      sets: 1,
      size: 1,
      maxEntries: 2,
      ttlSeconds: 10,
    });
    expect(metrics.map((metric) => metric.type)).toEqual(['miss', 'set', 'hit']);
    expect(metrics[0]).toMatchObject({ key: 'missing', at: 100 });
  });

  it('evicts the least recently used entry when at capacity', () => {
    const { cache, metrics } = setup({ maxEntries: 2 });
    cache.set('a', event('a'));
    cache.set('b', event('b'));
    expect(cache.get('a')?.id).toBe('a');
    cache.set('c', event('c'));
    expect(cache.get('a')?.id).toBe('a');
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('c')?.id).toBe('c');
    expect(cache.getMetrics()).toMatchObject({
      hits: 3,
      misses: 1,
      evictions: 1,
      sets: 3,
      size: 2,
    });
    expect(metrics.find((metric) => metric.type === 'evict')).toMatchObject({
      key: 'b',
      reason: 'capacity',
    });
  });

  it('expires entries by the injectable clock and prunes them', () => {
    const { cache, metrics, setNow } = setup({ maxEntries: 5, ttlSeconds: 10 });
    cache.set('short', event('short'), 5);
    cache.set('long', event('long'));
    setNow(104);
    expect(cache.get('short')?.id).toBe('short');
    setNow(105);
    expect(cache.get('short')).toBeUndefined();
    expect(metrics.filter((metric) => metric.type === 'evict')).toEqual([
      { type: 'evict', key: 'short', at: 105, reason: 'ttl' },
    ]);
    expect(cache.get('long')?.id).toBe('long');
    setNow(110);
    expect(cache.get('long')).toBeUndefined();
    expect(cache.prune()).toBe(0);
    cache.set('soon', event('soon'), 2);
    setNow(112);
    expect(cache.prune()).toBe(1);
  });

  it('overwrites existing keys without growing or evicting', () => {
    const { cache } = setup({ maxEntries: 2 });
    cache.set('a', event('a'));
    cache.set('a', event('a2', { toVersion: 3 }));
    expect(cache.size).toBe(1);
    expect(cache.get('a')?.id).toBe('a2');
    expect(cache.getMetrics().evictions).toBe(0);
    expect(cache.delete('a')).toBe(true);
    expect(cache.delete('a')).toBe(false);
    expect(cache.size).toBe(0);
  });

  it('validates keys, events, ttl and options', () => {
    const { cache } = setup();
    expect(() => cache.get('')).toThrow(PositionUpgradeEventCacheError);
    expect(() => cache.set('k', { ...event('bad'), id: '' })).toThrow(/needs id/);
    expect(() => cache.set('k', { ...event('bad'), toVersion: -1 })).toThrow(/needs id/);
    expect(() => cache.set('k', event('ok'), 0)).toThrow(/ttlSeconds/);
    try {
      cache.get('');
    } catch (error) {
      expect((error as PositionUpgradeEventCacheError).code).toBe('INVALID_KEY');
    }
    expect(() => new PositionUpgradeEventCache({ maxEntries: 0 })).toThrow(/maxEntries/);
    expect(() => new PositionUpgradeEventCache({ ttlSeconds: Number.NaN })).toThrow(/ttlSeconds/);
  });

  it('isolates clock and metric hook failures', () => {
    const cache = new PositionUpgradeEventCache({
      nowSeconds: () => -1,
    });
    expect(() => cache.get('k')).toThrow(/clock/);
    const failingMetric = vi.fn(() => {
      throw new Error('metric down');
    });
    const healthy = new PositionUpgradeEventCache({
      nowSeconds: () => 1,
      onMetric: failingMetric,
    });
    expect(healthy.set('k', event('k'))).toMatchObject({ id: 'k' });
    expect(failingMetric).toHaveBeenCalled();
  });
});
