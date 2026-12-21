import { describe, expect, it, vi } from 'vitest';
import type { PositionUpgradeEvent } from '../risk/position_upgrade_event/index';
import {
  PositionUpgradeEventLoader,
  getDefaultPositionUpgradeEventLoader,
  getPositionUpgradeEventCache,
  loadPositionUpgradeEventModule,
  type PositionUpgradeEventRiskModule,
} from './position_upgrade_event';

function event(id: string): PositionUpgradeEvent {
  return {
    id,
    positionId: `pos-${id}`,
    fromVersion: 1,
    toVersion: 2,
    occurredAt: 1_000,
  };
}

async function realModule(): Promise<PositionUpgradeEventRiskModule> {
  return import('../risk/position_upgrade_event/index');
}

describe('governance position upgrade event loader (#1939)', () => {
  it('does not import until first use and shares one import promise', async () => {
    let resolveImport!: (module: PositionUpgradeEventRiskModule) => void;
    const pending = new Promise<PositionUpgradeEventRiskModule>((resolve) => {
      resolveImport = resolve;
    });
    const importer = vi.fn(() => pending);
    const loader = new PositionUpgradeEventLoader({ importer });
    expect(importer).not.toHaveBeenCalled();

    const first = loader.loadModule();
    const second = loader.loadModule();
    expect(importer).toHaveBeenCalledTimes(1);
    expect(first).toBe(second);

    const cacheFirst = loader.getCache();
    const cacheSecond = loader.getCache();
    expect(importer).toHaveBeenCalledTimes(1);
    expect(cacheFirst).toBe(cacheSecond);

    resolveImport(await realModule());
    const [module, cacheA, cacheB] = await Promise.all([first, cacheFirst, cacheSecond]);
    expect(typeof module.PositionUpgradeEventCache).toBe('function');
    expect(cacheA).toBe(cacheB);
    await expect(loader.getCache()).resolves.toBe(cacheA);
  });

  it('memoises the cache and serves get, set and metrics through the facade', async () => {
    const importer = vi.fn(realModule);
    let now = 50;
    const loader = new PositionUpgradeEventLoader({
      importer,
      cacheOptions: { maxEntries: 2, ttlSeconds: 10, nowSeconds: () => now },
    });
    expect(await loader.get('missing')).toBeUndefined();
    const stored = await loader.set('k1', event('e1'));
    expect(stored.id).toBe('e1');
    expect((await loader.get('k1'))?.id).toBe('e1');
    expect(importer).toHaveBeenCalledTimes(1);
    expect(await loader.getMetrics()).toMatchObject({ hits: 1, misses: 1, sets: 1, size: 1 });
    now = 61;
    expect(await loader.get('k1')).toBeUndefined();
    await loader.getCache();
    expect(importer).toHaveBeenCalledTimes(1);
  });

  it('lazily imports the real risk module on first use', async () => {
    const loader = new PositionUpgradeEventLoader({
      cacheOptions: { maxEntries: 1, ttlSeconds: 5, nowSeconds: () => 1 },
    });
    const module = await loader.loadModule();
    expect(module.PositionUpgradeEventCache).toBeTypeOf('function');
    await loader.set('k', event('e1'));
    expect((await loader.get('k'))?.id).toBe('e1');
  });

  it('clears a failed import so a later call can retry', async () => {
    let attempts = 0;
    const importer = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('chunk load failed');
      return realModule();
    });
    const loader = new PositionUpgradeEventLoader({ importer });
    const first = loader.loadModule();
    const second = loader.loadModule();
    expect(importer).toHaveBeenCalledTimes(1);
    await expect(first).rejects.toThrow('chunk load failed');
    await expect(second).rejects.toThrow('chunk load failed');
    const module = await loader.loadModule();
    expect(module.PositionUpgradeEventCache).toBeTypeOf('function');
    expect(importer).toHaveBeenCalledTimes(2);
    const cache = await loader.getCache();
    expect(cache).toBe(await loader.getCache());
  });

  it('exposes lazy default loader helpers', async () => {
    const loader = getDefaultPositionUpgradeEventLoader();
    expect(getDefaultPositionUpgradeEventLoader()).toBe(loader);
    const module = await loadPositionUpgradeEventModule();
    expect(module.PositionUpgradeEventCache).toBeTypeOf('function');
    const cache = await getPositionUpgradeEventCache();
    expect(cache).toBe(await loader.getCache());
  });
});
