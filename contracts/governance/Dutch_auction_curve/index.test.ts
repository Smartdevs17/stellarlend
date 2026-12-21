import { describe, expect, it, vi } from 'vitest';
import {
  computeDutchAuctionPrice,
  DutchAuctionCurveError,
  dutchAuctionFloorPrice,
} from '../../accrual/Dutch_auction_curve';
import {
  createInMemoryDutchAuctionCurveSource,
  decodeDutchAuctionCursor,
  encodeDutchAuctionCursor,
  LazyDutchAuctionCurveRepository,
  type DutchAuctionCurveRecord,
  type DutchAuctionCurveSource,
} from './index';

function record(overrides: Partial<DutchAuctionCurveRecord> = {}): DutchAuctionCurveRecord {
  return {
    auctionId: 'auction-a',
    pool: 'pool-1',
    startPrice: '10000',
    minPriceBps: 5_000,
    startTime: 100,
    durationSeconds: 100,
    ...overrides,
  };
}

const records: DutchAuctionCurveRecord[] = [
  record({ auctionId: 'auction-b', startTime: 100 }),
  record({ auctionId: 'auction-a', startTime: 100 }),
  record({ auctionId: 'auction-c', startTime: 200, startPrice: '20000' }),
];

describe('Dutch auction curve math (#1937)', () => {
  it('falls linearly from startPrice to the floored floor price', () => {
    const config = { startPrice: 10_000n, minPriceBps: 5_000, startTime: 100, durationSeconds: 100 };
    expect(computeDutchAuctionPrice(config, 100)).toBe(10_000n);
    expect(computeDutchAuctionPrice(config, 150)).toBe(7_500n);
    expect(computeDutchAuctionPrice(config, 200)).toBe(5_000n);
    expect(computeDutchAuctionPrice(config, 250)).toBe(5_000n);
    expect(dutchAuctionFloorPrice(10_001n, 5_000)).toBe(5_000n);
  });

  it('floors the discount and never goes below the floor', () => {
    const config = { startPrice: 101n, minPriceBps: 5_000, startTime: 0, durationSeconds: 100 };
    expect(dutchAuctionFloorPrice(101n, 5_000)).toBe(50n);
    expect(computeDutchAuctionPrice(config, 50)).toBe(76n);
    for (let now = 0; now <= 120; now += 1) {
      expect(computeDutchAuctionPrice(config, now)).toBeGreaterThanOrEqual(50n);
    }
  });

  it('rejects invalid curve parameters and times', () => {
    expect(() => dutchAuctionFloorPrice(0n, 5_000)).toThrow(DutchAuctionCurveError);
    expect(() => dutchAuctionFloorPrice(10n, 0)).toThrow(DutchAuctionCurveError);
    expect(() =>
      computeDutchAuctionPrice({ startPrice: 10n, minPriceBps: 10_001, startTime: 0, durationSeconds: 1 }, 0),
    ).toThrow(DutchAuctionCurveError);
    expect(() =>
      computeDutchAuctionPrice({ startPrice: 10n, minPriceBps: 5_000, startTime: 0, durationSeconds: 0 }, 0),
    ).toThrow(DutchAuctionCurveError);
    expect(() =>
      computeDutchAuctionPrice({ startPrice: 10n, minPriceBps: 5_000, startTime: 0, durationSeconds: 1 }, -1),
    ).toThrow(DutchAuctionCurveError);
  });
});

describe('Dutch auction curve keyset pagination (#1937)', () => {
  it('pages in stable (startTime, auctionId) order with an opaque cursor', async () => {
    const repo = new LazyDutchAuctionCurveRepository(createInMemoryDutchAuctionCurveSource(records));
    const page1 = await repo.getPage({ limit: 2 });
    expect(page1.items.map((item) => item.auctionId)).toEqual(['auction-a', 'auction-b']);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).not.toBeNull();

    const page2 = await repo.getPage({ limit: 2, cursor: page1.nextCursor! });
    expect(page2.items.map((item) => item.auctionId)).toEqual(['auction-c']);
    expect(page2.hasMore).toBe(false);
    expect(page2.nextCursor).toBeNull();

    // A cursor object works the same as its encoded token.
    const direct = await repo.getPage({
      limit: 1,
      cursor: { startTime: 100, auctionId: 'auction-a' },
    });
    expect(direct.items.map((item) => item.auctionId)).toEqual(['auction-b']);
  });

  it('refuses malformed cursors and out-of-range page sizes', async () => {
    const repo = new LazyDutchAuctionCurveRepository(createInMemoryDutchAuctionCurveSource(records));
    await expect(repo.getPage({ limit: 0 })).rejects.toMatchObject({ code: 'INVALID_LIMIT' });
    await expect(repo.getPage({ limit: 101 })).rejects.toMatchObject({ code: 'INVALID_LIMIT' });
    await expect(repo.getPage({ cursor: 'not a cursor!' })).rejects.toMatchObject({
      code: 'INVALID_CURSOR',
    });
    const bad = Buffer.from(JSON.stringify([100])).toString('base64url');
    expect(() => decodeDutchAuctionCursor(bad)).toThrow(DutchAuctionCurveError);
    const valid = encodeDutchAuctionCursor({ startTime: 100, auctionId: 'auction-a' });
    expect(decodeDutchAuctionCursor(valid)).toEqual({ startTime: 100, auctionId: 'auction-a' });
  });

  it('lazy-loads only the record needed for a price and caches it', async () => {
    const pageSpy = vi.fn();
    const idSpy = vi.fn(async (auctionId: string) =>
      records.find((item) => item.auctionId === auctionId),
    );
    const source: DutchAuctionCurveSource = {
      fetchPage: async (request) => {
        pageSpy(request);
        return [];
      },
      fetchById: idSpy,
    };
    const hooks = { onPageLoaded: vi.fn(), onCacheHit: vi.fn() };
    const repo = new LazyDutchAuctionCurveRepository(source, hooks);
    expect(repo.cacheSize).toBe(0);

    const point = await repo.getPrice('auction-b', 150);
    expect(point.price).toBe(7_500n);
    expect(point.floorPrice).toBe(5_000n);
    expect(point.expired).toBe(false);
    expect(idSpy).toHaveBeenCalledTimes(1);
    expect(pageSpy).not.toHaveBeenCalled();
    expect(repo.cacheSize).toBe(1);

    await repo.getPrice('auction-b', 200);
    expect(idSpy).toHaveBeenCalledTimes(1);
    expect(hooks.onCacheHit).toHaveBeenCalledWith('auction-b');
    expect((await repo.getPrice('auction-b', 200)).expired).toBe(true);
  });

  it('falls back to lazy key-page scanning when the source has no by-id lookup', async () => {
    const source = createInMemoryDutchAuctionCurveSource(records);
    const pageOnly: DutchAuctionCurveSource = { fetchPage: (request) => source.fetchPage(request) };
    const repo = new LazyDutchAuctionCurveRepository(pageOnly);
    expect((await repo.getRecord('auction-c')).auctionId).toBe('auction-c');
    expect(repo.cacheSize).toBe(3);
    await expect(repo.getRecord('missing')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('rejects out-of-order source pages and invalid records', async () => {
    const rejected: string[] = [];
    const source: DutchAuctionCurveSource = {
      fetchPage: async () => [record({ auctionId: 'auction-z', startTime: 50 }), record({ auctionId: 'auction-a', startTime: 10 })],
    };
    const repo = new LazyDutchAuctionCurveRepository(source, {
      onRejected: (code) => rejected.push(code),
    });
    await expect(repo.getPage({ limit: 5 })).rejects.toMatchObject({ code: 'OUT_OF_ORDER' });
    expect(rejected).toContain('OUT_OF_ORDER');

    const badSource: DutchAuctionCurveSource = {
      fetchPage: async () => [record({ startPrice: '0' })],
    };
    const badRepo = new LazyDutchAuctionCurveRepository(badSource);
    await expect(badRepo.getPage({ limit: 1 })).rejects.toMatchObject({ code: 'INVALID_PRICE' });
  });
});
