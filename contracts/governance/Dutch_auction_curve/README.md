# Dutch Auction Curve (#1937)

The curve price math lives in `contracts/accrual/Dutch_auction_curve.ts`. The
lazy loader and keyset pagination live in
`contracts/governance/Dutch_auction_curve/index.ts`.

## Price curve

- Start price is used at or before `startTime`.
- Floor price is `floor(startPrice * minPriceBps / 10_000)`.
- At or after `startTime + durationSeconds` the price is the floor.
- Before the end, price is
  `startPrice - floor((startPrice - floorPrice) * elapsed / durationSeconds)`.
- `startPrice` must be a positive `bigint`, `minPriceBps` in `1..=10000`,
  `startTime >= 0`, `durationSeconds > 0`, and `nowSeconds >= 0`.

## Lazy keyset pagination

`LazyDutchAuctionCurveRepository` reads records only when a page or a price is
requested. Pages are ordered by `(startTime, auctionId)` ascending and use an
opaque cursor token (`base64url(JSON [startTime, auctionId])`). A page asks the
source for `limit + 1` rows to detect `hasMore` without a count query.

- `limit` defaults to 20 and is capped at 100.
- Malformed tokens or cursor objects are refused with `INVALID_CURSOR`.
- Rows at or before the cursor, duplicate or out-of-range rows fail with
  `OUT_OF_ORDER` / `INVALID_*`, so a bad source cannot corrupt paging.
- `getRecord` checks the in-memory cache first, then `source.fetchById` when
  provided, else scans keyset pages lazily.
- `getPrice` resolves one record and computes the curve point. Cached records
  emit `onCacheHit`; page loads emit `onPageLoaded`; rejections emit
  `onRejected` with the error code.
- `InMemoryDutchAuctionCurveSource` is a sorted keyset source for tests,
  local runs and mock-friendly bindings.

## Validation

```bash
npx vitest run contracts/governance/Dutch_auction_curve
```
