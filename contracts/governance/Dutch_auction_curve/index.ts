/**
 * Lazy Dutch auction curve loader with keyset pagination (issue #1937).
 *
 * Auction lists can be large and only a few auctions are viewed per request.
 * The repository loads one keyset page at a time from a source, caches records
 * on demand, and computes a point on the curve only when a caller asks for it.
 * Cursors are opaque strings over `(startTime, auctionId)`, so pages stay
 * stable while new auctions are appended.
 */
import {
  computeDutchAuctionPrice,
  dutchAuctionFloorPrice,
  DutchAuctionCurveError,
  isDutchAuctionExpired,
} from '../../accrual/Dutch_auction_curve';

export { DutchAuctionCurveError } from '../../accrual/Dutch_auction_curve';

export type DutchAuctionStatus = 'active' | 'settled' | 'expired';

export interface DutchAuctionCurveRecord {
  auctionId: string;
  pool: string;
  /** Starting price as an unsigned integer string. */
  startPrice: string;
  /** Floor as basis points of startPrice, 1..=10_000. */
  minPriceBps: number;
  startTime: number;
  durationSeconds: number;
  status?: DutchAuctionStatus;
}

export interface DutchAuctionCursor {
  startTime: number;
  auctionId: string;
}

export interface DutchAuctionCurvePageRequest {
  /** Page size; defaults to 20, capped at 100. */
  limit?: number;
  /** Opaque cursor from the previous page, or a cursor object. */
  cursor?: string | DutchAuctionCursor | null;
}

export interface DutchAuctionCurvePage {
  readonly items: readonly DutchAuctionCurveRecord[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
  readonly loaded: number;
  readonly cacheHits: number;
  readonly cacheSize: number;
}

export interface DutchAuctionCurvePoint {
  readonly auctionId: string;
  readonly nowSeconds: number;
  readonly price: bigint;
  readonly floorPrice: bigint;
  readonly expired: boolean;
}

export interface DutchAuctionCurveSource {
  /** Return records strictly after `after`, in ascending key order. */
  fetchPage(request: {
    after?: DutchAuctionCursor;
    limit: number;
  }): Promise<readonly DutchAuctionCurveRecord[]>;
  /** Optional direct lookup; when absent the repository pages lazily. */
  fetchById?(auctionId: string): Promise<DutchAuctionCurveRecord | undefined>;
}

export interface DutchAuctionCurveHooks {
  onPageLoaded?(event: {
    requested: number;
    loaded: number;
    hasMore: boolean;
    cacheHits: number;
  }): void;
  onCacheHit?(auctionId: string): void;
  onRejected?(code: string, detail?: string): void;
}

export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;

const IDENTIFIER = /^[A-Za-z0-9:_-]{1,128}$/;
const INTEGER = /^(0|[1-9]\d{0,38})$/;
const CURSOR_TOKEN = /^[A-Za-z0-9_-]{1,512}$/;

function reject(
  hooks: DutchAuctionCurveHooks,
  code: string,
  message: string,
  detail?: string,
): never {
  hooks.onRejected?.(code, detail);
  throw new DutchAuctionCurveError(
    code as ConstructorParameters<typeof DutchAuctionCurveError>[0],
    message,
  );
}

/** Validates and normalises one auction curve record. */
export function normalizeCurveRecord(record: DutchAuctionCurveRecord): DutchAuctionCurveRecord {
  if (
    !record ||
    typeof record !== 'object' ||
    !IDENTIFIER.test(String(record.auctionId ?? '')) ||
    !IDENTIFIER.test(String(record.pool ?? ''))
  ) {
    throw new DutchAuctionCurveError(
      'INVALID_CURVE',
      'auctionId and pool must be valid identifiers',
    );
  }
  if (
    typeof record.startPrice !== 'string' ||
    !INTEGER.test(record.startPrice) ||
    BigInt(record.startPrice) <= 0n
  ) {
    throw new DutchAuctionCurveError('INVALID_PRICE', 'startPrice must be a positive integer string');
  }
  if (
    !Number.isInteger(record.minPriceBps) ||
    record.minPriceBps < 1 ||
    record.minPriceBps > 10_000
  ) {
    throw new DutchAuctionCurveError('INVALID_CURVE', 'minPriceBps must be in 1..=10000');
  }
  if (!Number.isSafeInteger(record.startTime) || record.startTime < 0) {
    throw new DutchAuctionCurveError('INVALID_TIME', 'startTime must be a non-negative integer');
  }
  if (!Number.isSafeInteger(record.durationSeconds) || record.durationSeconds <= 0) {
    throw new DutchAuctionCurveError('INVALID_TIME', 'durationSeconds must be a positive integer');
  }
  if (
    record.status !== undefined &&
    !['active', 'settled', 'expired'].includes(record.status)
  ) {
    throw new DutchAuctionCurveError('INVALID_CURVE', 'unknown auction status');
  }
  return Object.freeze({
    auctionId: record.auctionId,
    pool: record.pool,
    startPrice: record.startPrice,
    minPriceBps: record.minPriceBps,
    startTime: record.startTime,
    durationSeconds: record.durationSeconds,
    ...(record.status !== undefined ? { status: record.status } : {}),
  });
}

/** Ascending keyset order: startTime first, then auctionId. */
export function compareAuctionKeys(
  a: Pick<DutchAuctionCursor, 'startTime' | 'auctionId'>,
  b: Pick<DutchAuctionCursor, 'startTime' | 'auctionId'>,
): number {
  if (a.startTime !== b.startTime) return a.startTime - b.startTime;
  if (a.auctionId === b.auctionId) return 0;
  return a.auctionId < b.auctionId ? -1 : 1;
}

function validateCursor(cursor: DutchAuctionCursor): DutchAuctionCursor {
  if (
    !cursor ||
    typeof cursor !== 'object' ||
    !Number.isSafeInteger(cursor.startTime) ||
    cursor.startTime < 0 ||
    typeof cursor.auctionId !== 'string' ||
    !IDENTIFIER.test(cursor.auctionId)
  ) {
    throw new DutchAuctionCurveError('INVALID_CURSOR', 'malformed auction cursor');
  }
  return { startTime: cursor.startTime, auctionId: cursor.auctionId };
}

export function encodeDutchAuctionCursor(cursor: DutchAuctionCursor): string {
  const valid = validateCursor(cursor);
  return Buffer.from(JSON.stringify([valid.startTime, valid.auctionId])).toString('base64url');
}

export function decodeDutchAuctionCursor(token: string): DutchAuctionCursor {
  if (typeof token !== 'string' || !CURSOR_TOKEN.test(token)) {
    throw new DutchAuctionCurveError('INVALID_CURSOR', 'malformed auction cursor token');
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
    if (!Array.isArray(parsed) || parsed.length !== 2) {
      throw new DutchAuctionCurveError('INVALID_CURSOR', 'malformed auction cursor payload');
    }
    return validateCursor({ startTime: parsed[0] as number, auctionId: parsed[1] as string });
  } catch (error) {
    if (error instanceof DutchAuctionCurveError) throw error;
    throw new DutchAuctionCurveError('INVALID_CURSOR', 'malformed auction cursor token');
  }
}

function parseRecordPrice(record: DutchAuctionCurveRecord): bigint {
  if (!INTEGER.test(record.startPrice) || BigInt(record.startPrice) <= 0n) {
    throw new DutchAuctionCurveError('INVALID_PRICE', 'startPrice must be a positive integer string');
  }
  return BigInt(record.startPrice);
}

/**
 * In-memory keyset source for tests and local runs. Records are sorted once;
 * each `fetchPage` returns only the requested slice after the cursor.
 */
export class InMemoryDutchAuctionCurveSource implements DutchAuctionCurveSource {
  private readonly records: readonly DutchAuctionCurveRecord[];
  private readonly byId: ReadonlyMap<string, DutchAuctionCurveRecord>;

  constructor(records: readonly DutchAuctionCurveRecord[]) {
    const normalized = records.map(normalizeCurveRecord);
    const byId = new Map<string, DutchAuctionCurveRecord>();
    for (const record of normalized) {
      if (byId.has(record.auctionId)) {
        throw new DutchAuctionCurveError(
          'DUPLICATE_AUCTION',
          `auction ${record.auctionId} appears more than once`,
        );
      }
      byId.set(record.auctionId, record);
    }
    normalized.sort(compareAuctionKeys);
    for (let i = 1; i < normalized.length; i += 1) {
      if (compareAuctionKeys(normalized[i - 1]!, normalized[i]!) === 0) {
        throw new DutchAuctionCurveError('DUPLICATE_AUCTION', 'duplicate auction key');
      }
    }
    this.records = Object.freeze(normalized);
    this.byId = byId;
  }

  async fetchPage(request: {
    after?: DutchAuctionCursor;
    limit: number;
  }): Promise<readonly DutchAuctionCurveRecord[]> {
    const after = request.after ? validateCursor(request.after) : undefined;
    const start = after
      ? this.records.findIndex((record) => compareAuctionKeys(record, after) > 0)
      : 0;
    if (start < 0) return [];
    return this.records.slice(start, start + request.limit);
  }

  async fetchById(auctionId: string): Promise<DutchAuctionCurveRecord | undefined> {
    return this.byId.get(auctionId);
  }
}

export function createInMemoryDutchAuctionCurveSource(
  records: readonly DutchAuctionCurveRecord[],
): InMemoryDutchAuctionCurveSource {
  return new InMemoryDutchAuctionCurveSource(records);
}

/**
 * Keyset-paginated, lazily caching view over a Dutch auction curve source.
 */
export class LazyDutchAuctionCurveRepository {
  private readonly cache = new Map<string, DutchAuctionCurveRecord>();

  constructor(
    private readonly source: DutchAuctionCurveSource,
    private readonly hooks: DutchAuctionCurveHooks = {},
  ) {}

  /** Returns cached record count without loading anything. */
  get cacheSize(): number {
    return this.cache.size;
  }

  async getPage(request: DutchAuctionCurvePageRequest = {}): Promise<DutchAuctionCurvePage> {
    const limit = request.limit ?? DEFAULT_PAGE_SIZE;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
      return reject(
        this.hooks,
        'INVALID_LIMIT',
        `limit must be an integer in 1..=${MAX_PAGE_SIZE}`,
        String(limit),
      );
    }
    let after: DutchAuctionCursor | undefined;
    try {
      if (typeof request.cursor === 'string') {
        after = decodeDutchAuctionCursor(request.cursor);
      } else if (request.cursor !== undefined && request.cursor !== null) {
        after = validateCursor(request.cursor);
      }
    } catch (error) {
      const code = error instanceof DutchAuctionCurveError ? error.code : 'INVALID_CURSOR';
      this.hooks.onRejected?.(code, typeof request.cursor === 'string' ? request.cursor : undefined);
      throw error;
    }

    let fetched: readonly DutchAuctionCurveRecord[];
    try {
      fetched = await this.source.fetchPage({
        ...(after ? { after } : {}),
        limit: limit + 1,
      });
    } catch (error) {
      this.hooks.onRejected?.('SOURCE_ERROR', error instanceof Error ? error.message : String(error));
      throw error;
    }

    let previous: DutchAuctionCursor | undefined = after;
    const normalized: DutchAuctionCurveRecord[] = [];
    let cacheHits = 0;
    for (const raw of fetched) {
      let record: DutchAuctionCurveRecord;
      try {
        record = normalizeCurveRecord(raw);
      } catch (error) {
        const code = error instanceof DutchAuctionCurveError ? error.code : 'INVALID_CURVE';
        this.hooks.onRejected?.(code, raw?.auctionId);
        throw error;
      }
      if (previous && compareAuctionKeys(record, previous) <= 0) {
        this.hooks.onRejected?.('OUT_OF_ORDER', record.auctionId);
        throw new DutchAuctionCurveError(
          'OUT_OF_ORDER',
          `source returned ${record.auctionId} at or before the cursor`,
        );
      }
      previous = { startTime: record.startTime, auctionId: record.auctionId };
      if (this.cache.has(record.auctionId)) {
        cacheHits += 1;
        this.hooks.onCacheHit?.(record.auctionId);
      } else {
        this.cache.set(record.auctionId, record);
      }
      normalized.push(this.cache.get(record.auctionId)!);
    }

    const hasMore = normalized.length > limit;
    const items = hasMore ? normalized.slice(0, limit) : normalized;
    const last = items[items.length - 1];
    const nextCursor = hasMore && last
      ? encodeDutchAuctionCursor({ startTime: last.startTime, auctionId: last.auctionId })
      : null;
    this.hooks.onPageLoaded?.({
      requested: limit,
      loaded: normalized.length,
      hasMore,
      cacheHits,
    });
    return Object.freeze({
      items: Object.freeze([...items]),
      nextCursor,
      hasMore,
      loaded: normalized.length,
      cacheHits,
      cacheSize: this.cache.size,
    });
  }

  /** Loads one record on demand, using the id lookup or lazy key page scan. */
  async getRecord(auctionId: string): Promise<DutchAuctionCurveRecord> {
    if (!IDENTIFIER.test(auctionId)) {
      return reject(this.hooks, 'NOT_FOUND', 'invalid auctionId', auctionId);
    }
    const cached = this.cache.get(auctionId);
    if (cached) {
      this.hooks.onCacheHit?.(auctionId);
      return cached;
    }
    if (this.source.fetchById) {
      let raw: DutchAuctionCurveRecord | undefined;
      try {
        raw = await this.source.fetchById(auctionId);
      } catch (error) {
        this.hooks.onRejected?.('SOURCE_ERROR', error instanceof Error ? error.message : String(error));
        throw error;
      }
      if (!raw) return reject(this.hooks, 'NOT_FOUND', `no auction ${auctionId}`, auctionId);
      const record = normalizeCurveRecord(raw);
      if (record.auctionId !== auctionId) {
        return reject(this.hooks, 'OUT_OF_ORDER', 'source returned a different auction', auctionId);
      }
      this.cache.set(auctionId, record);
      this.hooks.onPageLoaded?.({ requested: 1, loaded: 1, hasMore: false, cacheHits: 0 });
      return record;
    }

    let cursor: DutchAuctionCursor | undefined;
    for (;;) {
      let rawPage: readonly DutchAuctionCurveRecord[];
      try {
        rawPage = await this.source.fetchPage({
          ...(cursor ? { after: cursor } : {}),
          limit: MAX_PAGE_SIZE,
        });
      } catch (error) {
        this.hooks.onRejected?.('SOURCE_ERROR', error instanceof Error ? error.message : String(error));
        throw error;
      }
      let previous: DutchAuctionCursor | undefined = cursor;
      for (const raw of rawPage) {
        const record = normalizeCurveRecord(raw);
        if (previous && compareAuctionKeys(record, previous) <= 0) {
          return reject(this.hooks, 'OUT_OF_ORDER', 'source page is out of order', auctionId);
        }
        previous = { startTime: record.startTime, auctionId: record.auctionId };
        if (!this.cache.has(record.auctionId)) this.cache.set(record.auctionId, record);
        if (record.auctionId === auctionId) {
          this.hooks.onPageLoaded?.({
            requested: MAX_PAGE_SIZE,
            loaded: rawPage.length,
            hasMore: rawPage.length === MAX_PAGE_SIZE,
            cacheHits: 0,
          });
          return record;
        }
      }
      if (rawPage.length < MAX_PAGE_SIZE || !previous) break;
      cursor = previous;
    }
    return reject(this.hooks, 'NOT_FOUND', `no auction ${auctionId}`, auctionId);
  }

  /** Lazily resolves an auction and computes its price at `nowSeconds`. */
  async getPrice(auctionId: string, nowSeconds: number): Promise<DutchAuctionCurvePoint> {
    const record = await this.getRecord(auctionId);
    const startPrice = parseRecordPrice(record);
    const config = {
      startPrice,
      minPriceBps: record.minPriceBps,
      startTime: record.startTime,
      durationSeconds: record.durationSeconds,
    };
    const price = computeDutchAuctionPrice(config, nowSeconds);
    return Object.freeze({
      auctionId,
      nowSeconds,
      price,
      floorPrice: dutchAuctionFloorPrice(startPrice, record.minPriceBps),
      expired: isDutchAuctionExpired(config, nowSeconds),
    });
  }
}
