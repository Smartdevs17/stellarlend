# Sealed Bid Runbook (#1938)

`contracts/governance/sealed_bid.ts` runs the commit/reveal sealed-bid flow
and exposes the covering indexes and winner memo used by the persistent store.

## Commit / reveal flow

1. **Commit.** A bidder computes
   `sealedBidCommitment(auctionId, bidder, amount, salt)` (SHA-256 of the
   canonical JSON payload) and calls `book.commit(...)` before the commit
   deadline. The book stores only the commitment, not the amount.
   One commitment per bidder per auction; duplicate commitments, closed
   commits and malformed commitments are refused.
2. **Reveal.** Inside `[revealStart, revealEnd]` the bidder calls
   `book.reveal(...)` with amount and salt. The book checks the window, the
   commitment match and that the bid was not already revealed. Too early,
   closed, mismatched and repeated reveals are refused with their own codes.
3. **Finalize.** After the reveal window, `finalizeAuction(auctionId, now,
   revealEnd)` returns the winner. Equal amounts break ties by earlier
   `revealedAt`, then by lower bidder id. No revealed bids returns
   `NO_REVEALED_BIDS`; calling before the window ends returns
   `REVEAL_WINDOW_OPEN`.

## Covering indexes

The in-memory book keeps two covering indexes so hot reads do not scan all
bids:

- `(auctionId, status, amount DESC, revealedAt ASC, bidder ASC)` top entry,
  maintained on each reveal, so the winner is O(1).
- `(auctionId, bidder)` commitment/status entry, so reveal lookup is O(1).

`SEALED_BID_COVERING_INDEXES_SQL` in `sealed_bid.ts` defines the matching
Postgres table and covering indexes (`INCLUDE` columns mean index-only scans):

```sql
CREATE INDEX IF NOT EXISTS idx_sealed_bids_auction_status_amount
  ON sealed_bids (auction_id, status, amount DESC, revealed_at ASC, bidder ASC)
  INCLUDE (commitment, committed_at);

CREATE INDEX IF NOT EXISTS idx_sealed_bids_auction_bidder_status
  ON sealed_bids (auction_id, bidder)
  INCLUDE (commitment, status, amount, committed_at, revealed_at);
```

## Memoization and observability

- `getHighestRevealed(auctionId)` returns the memoized winner on a hit. A
  reveal invalidates that auction's memo entry; a new commitment does not.
- `getIndexStats()` reports `memoHits`, `memoMisses`, `memoSize`,
  `topIndexSize` and `auctionCount`. Monitor hit rate after warm-up; a low hit
  rate means callers should reuse the book or a reveal is invalidating often.
- Hooks: `onCommitted`, `onRevealed`, `onWinnerComputed(winner, memoHit)` and
  `onRejected(code, auctionId, bidder)`. Wire them to logs/metrics/traces.

## Failure modes

| Code | Cause | Response |
| --- | --- | --- |
| `COMMIT_CLOSED` | Commit after deadline | Bidder missed the window |
| `DUPLICATE_BID` | Second commit by same bidder | Keep the first commitment |
| `REVEAL_TOO_EARLY` / `REVEAL_WINDOW_CLOSED` | Reveal outside window | Bid cannot be counted |
| `REVEAL_MISMATCH` | Amount/salt do not match commitment | Treat as invalid reveal |
| `ALREADY_REVEALED` | Repeated reveal | Ignore duplicate |
| `REVEAL_WINDOW_OPEN` | Finalize before window ends | Wait for `revealEnd` |
| `NO_REVEALED_BIDS` | Finalize with no reveals | No winner; handle per pool policy |

## Validation

```bash
npx vitest run contracts/governance/sealed_bid.test.ts
```
