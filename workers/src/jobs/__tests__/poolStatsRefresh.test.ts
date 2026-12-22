import {
  MINUTE_MS,
  PoolStatsService,
  aggregatePoolStats,
  type PoolSnapshot,
  type PoolStatsSource,
} from '../../../../backend/src/services/poolStats';
import { delayToNextBoundary, startPoolStatsRefresh } from '../poolStatsRefresh';

const pool = (poolId: string, asset: string, supplied: number, borrowed: number, supplyBps: number, borrowBps: number): PoolSnapshot => ({
  poolId,
  asset,
  totalSupplied: supplied,
  totalBorrowed: borrowed,
  supplyApyBps: supplyBps,
  borrowApyBps: borrowBps,
});

const metricsSpy = () => {
  const increments: string[] = [];
  const observations: Array<[string, number]> = [];
  return {
    increments,
    observations,
    increment: (name: string) => increments.push(name),
    observe: (name: string, value: number) => observations.push([name, value]),
  };
};

describe('aggregatePoolStats', () => {
  it('sums per asset and weights rates by supply and borrow', () => {
    const stats = aggregatePoolStats(
      [
        pool('p1', 'XLM', 1_000, 500, 400, 800),
        pool('p2', 'XLM', 3_000, 500, 200, 1_000),
        pool('p3', 'USDC', 2_000, 0, 300, 900),
      ],
      125_000,
    );

    expect(stats.poolCount).toBe(3);
    expect(Object.keys(stats.byAsset)).toEqual(['USDC', 'XLM']);
    expect(stats.byAsset.XLM).toEqual({
      poolCount: 2,
      totalSupplied: 4_000,
      totalBorrowed: 1_000,
      utilization: 0.25,
      supplyApyBps: 250, // (400*1000 + 200*3000) / 4000
      borrowApyBps: 900, // (800*500 + 1000*500) / 1000
    });
    expect(stats.byAsset.USDC.utilization).toBe(0);
    expect(stats.byAsset.USDC.borrowApyBps).toBe(0);
    expect(stats.materializedAt).toBe(125_000);
    expect(stats.minute).toBe(120_000);
  });

  it('skips malformed and duplicate pools', () => {
    const stats = aggregatePoolStats(
      [
        pool('p1', 'XLM', 100, 10, 1, 1),
        pool('p1', 'XLM', 100, 10, 1, 1),
        pool('p2', 'XLM', Number.NaN, 0, 0, 0),
        pool('p3', '', 1, 0, 0, 0),
        pool('p4', 'XLM', 1, -1, 0, 0),
      ],
      0,
    );
    expect(stats.poolCount).toBe(1);
    expect(stats.skippedPools).toBe(4);
    expect(stats.byAsset.XLM.totalSupplied).toBe(100);
  });

  it('handles an empty pool list', () => {
    expect(aggregatePoolStats([], 0)).toEqual({ poolCount: 0, skippedPools: 0, byAsset: {}, materializedAt: 0, minute: 0 });
  });
});

describe('PoolStatsService', () => {
  const source = (pools: PoolSnapshot[]): PoolStatsSource & { calls: number } => {
    const s = {
      calls: 0,
      async listPools() {
        s.calls += 1;
        return pools;
      },
    };
    return s;
  };

  it('serves reads from the materialized snapshot without touching the source', async () => {
    const src = source([pool('p1', 'XLM', 100, 50, 100, 200)]);
    let clock = 1_000;
    const service = new PoolStatsService(src, { now: () => clock });

    expect(service.get()).toEqual({ stats: null, ageMs: null, stale: true });
    await service.refresh();
    clock += 30_000;
    for (let i = 0; i < 100; i += 1) service.get();

    expect(src.calls).toBe(1);
    const read = service.get();
    expect(read.stale).toBe(false);
    expect(read.ageMs).toBe(30_000);
    expect(read.stats?.byAsset.XLM.utilization).toBe(0.5);
  });

  it('shares one refresh between concurrent callers', async () => {
    const src = source([pool('p1', 'XLM', 1, 0, 0, 0)]);
    const service = new PoolStatsService(src);
    const [a, b] = await Promise.all([service.refresh(), service.refresh()]);
    expect(a).toBe(b);
    expect(src.calls).toBe(1);
  });

  it('keeps the last good snapshot when a refresh fails and reports it stale when old', async () => {
    let fail = false;
    let clock = 0;
    const metrics = metricsSpy();
    const service = new PoolStatsService(
      {
        async listPools() {
          if (fail) throw new Error('indexer unavailable');
          return [pool('p1', 'XLM', 100, 0, 0, 0)];
        },
      },
      { now: () => clock, maxAgeMs: 120_000, metrics },
    );
    const first = await service.refresh();

    fail = true;
    clock = 60_000;
    await expect(service.refresh()).rejects.toThrow('indexer unavailable');
    expect(service.get().stats).toBe(first);
    expect(service.get().stale).toBe(false);

    clock = 180_001;
    expect(service.get().stale).toBe(true);
    expect(metrics.increments).toEqual(expect.arrayContaining(['pool_stats.refresh.success', 'pool_stats.refresh.failure', 'pool_stats.read.stale']));
    expect(metrics.observations.map(([name]) => name)).toEqual(expect.arrayContaining(['pool_stats.refresh.duration_ms', 'pool_stats.pools']));
  });

  it('computes the first snapshot on demand', async () => {
    const src = source([pool('p1', 'XLM', 1, 0, 0, 0)]);
    const service = new PoolStatsService(src);
    const read = await service.getOrRefresh();
    expect(read.stats?.poolCount).toBe(1);
    await service.getOrRefresh();
    expect(src.calls).toBe(1);
  });
});

describe('startPoolStatsRefresh', () => {
  afterEach(() => jest.useRealTimers());

  it('computes the delay to the next interval boundary', () => {
    expect(delayToNextBoundary(0, MINUTE_MS)).toBe(MINUTE_MS);
    expect(delayToNextBoundary(15_000, MINUTE_MS)).toBe(45_000);
    expect(delayToNextBoundary(60_001, MINUTE_MS)).toBe(59_999);
  });

  it('refreshes on start, then on each minute boundary', async () => {
    jest.useFakeTimers();
    const refresh = jest.fn(async () => aggregatePoolStats([], 0));
    const scheduler = startPoolStatsRefresh({ refresh }, { now: () => 15_000 });
    expect(refresh).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(44_999);
    expect(refresh).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(1);
    expect(refresh).toHaveBeenCalledTimes(2);
    jest.advanceTimersByTime(MINUTE_MS);
    expect(refresh).toHaveBeenCalledTimes(3);

    scheduler.stop();
    jest.advanceTimersByTime(10 * MINUTE_MS);
    expect(refresh).toHaveBeenCalledTimes(3);
  });

  it('logs a failed tick and keeps the schedule running', async () => {
    jest.useFakeTimers();
    const warn = jest.fn();
    const errors: unknown[] = [];
    const refresh = jest
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue(aggregatePoolStats([], 0));
    const scheduler = startPoolStatsRefresh(
      { refresh },
      { alignToInterval: false, refreshOnStart: false, logger: { info: jest.fn(), warn, error: jest.fn() }, onError: (e) => errors.push(e) },
    );

    await expect(scheduler.runOnce()).resolves.toBeNull();
    expect(warn).toHaveBeenCalledWith('Scheduled pool stats refresh failed; will retry next tick', { error: 'boom' });
    expect(errors).toHaveLength(1);
    await expect(scheduler.runOnce()).resolves.not.toBeNull();
    scheduler.stop();
  });

  it('rejects intervals under one second', () => {
    expect(() => startPoolStatsRefresh({ refresh: jest.fn() }, { intervalMs: 500 })).toThrow(RangeError);
  });
});
