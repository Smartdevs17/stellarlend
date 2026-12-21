/**
 * Sealed-bid commit/reveal auction with memoized winner lookup (issue #1938).
 *
 * Bidders commit to `sha256(auctionId, bidder, amount, salt)` before the
 * commit deadline, then reveal the amount and salt inside the reveal window.
 * The book keeps two covering indexes in memory:
 *
 * - `(auctionId, bidder)` -> commitment/status, for O(1) reveal lookup
 * - `(auctionId, status, amount DESC, revealedAt ASC, bidder ASC)` top
 *   entry, maintained on reveal, so the highest revealed bid is O(1)
 *
 * Winner lookups are memoized per auction until the next reveal invalidates
 * the entry. `SEALED_BID_COVERING_INDEXES_SQL` mirrors the same access paths
 * for the persistent store; the runbook is in `ops/runbooks/sealed_bid/`.
 */
import { createHash } from 'node:crypto';

export type SealedBidStatus = 'committed' | 'revealed';

export type SealedBidErrorCode =
  | 'INVALID_BID'
  | 'INVALID_AUCTION'
  | 'INVALID_AMOUNT'
  | 'INVALID_SALT'
  | 'INVALID_COMMITMENT'
  | 'DUPLICATE_BID'
  | 'COMMIT_CLOSED'
  | 'NOT_FOUND'
  | 'REVEAL_TOO_EARLY'
  | 'REVEAL_WINDOW_CLOSED'
  | 'REVEAL_MISMATCH'
  | 'ALREADY_REVEALED'
  | 'NO_REVEALED_BIDS'
  | 'REVEAL_WINDOW_OPEN';

export class SealedBidError extends Error {
  constructor(
    public readonly code: SealedBidErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'SealedBidError';
  }
}

export interface SealedBid {
  readonly auctionId: string;
  readonly bidder: string;
  readonly commitment: string;
  readonly committedAt: number;
  readonly status: SealedBidStatus;
  /** Present only after reveal. */
  readonly amount?: string;
  readonly revealedAt?: number;
}

export interface SealedBidWinner {
  readonly auctionId: string;
  readonly bidder: string;
  readonly amount: string;
  readonly revealedAt: number;
}

export interface SealedBidHooks {
  onCommitted?(bid: SealedBid): void;
  onRevealed?(bid: SealedBid): void;
  onWinnerComputed?(winner: SealedBidWinner, memoHit: boolean): void;
  onRejected?(code: SealedBidErrorCode, auctionId?: string, bidder?: string): void;
}

export interface SealedBidIndexStats {
  memoHits: number;
  memoMisses: number;
  memoSize: number;
  topIndexSize: number;
  auctionCount: number;
}

const IDENTIFIER = /^[A-Za-z0-9:_.-]{1,128}$/;
const INTEGER = /^(0|[1-9]\d{0,38})$/;
const COMMITMENT = /^[0-9a-f]{64}$/;
const SALT = /^[A-Za-z0-9:_.-]{1,128}$/;

/** Canonical commitment digest: fixed field order, amount as a decimal string. */
export function sealedBidCommitment(
  auctionId: string,
  bidder: string,
  amount: string,
  salt: string,
): string {
  if (!IDENTIFIER.test(auctionId) || !IDENTIFIER.test(bidder)) {
    throw new SealedBidError('INVALID_BID', 'auctionId and bidder must be valid identifiers');
  }
  if (typeof amount !== 'string' || !INTEGER.test(amount) || BigInt(amount) <= 0n) {
    throw new SealedBidError('INVALID_AMOUNT', 'amount must be a positive integer string');
  }
  if (typeof salt !== 'string' || !SALT.test(salt)) {
    throw new SealedBidError('INVALID_SALT', 'salt must be 1..=128 identifier characters');
  }
  return createHash('sha256')
    .update(JSON.stringify(['stellarlend:sealed-bid:v1', auctionId, bidder, amount, salt]))
    .digest('hex');
}

/**
 * Postgres covering indexes mirroring the in-memory access paths.
 * The first index answers "highest revealed bid for auction" without a heap
 * fetch for amount/revealedAt/bidder; the second answers commit/reveal lookup
 * by `(auction_id, bidder)`.
 */
export const SEALED_BID_COVERING_INDEXES_SQL = `
CREATE TABLE IF NOT EXISTS sealed_bids (
  auction_id    TEXT        NOT NULL,
  bidder        TEXT        NOT NULL,
  commitment    CHAR(64)    NOT NULL,
  status        TEXT        NOT NULL CHECK (status IN ('committed', 'revealed')),
  amount        NUMERIC(39) NULL,
  committed_at  BIGINT      NOT NULL,
  revealed_at   BIGINT      NULL,
  PRIMARY KEY (auction_id, bidder)
);

CREATE INDEX IF NOT EXISTS idx_sealed_bids_auction_status_amount
  ON sealed_bids (auction_id, status, amount DESC, revealed_at ASC, bidder ASC)
  INCLUDE (commitment, committed_at);

CREATE INDEX IF NOT EXISTS idx_sealed_bids_auction_bidder_status
  ON sealed_bids (auction_id, bidder)
  INCLUDE (commitment, status, amount, committed_at, revealed_at);
`.trim();

interface TopEntry {
  bidder: string;
  amount: bigint;
  revealedAt: number;
}

function isBetter(candidate: TopEntry, current: TopEntry | undefined): boolean {
  if (!current) return true;
  if (candidate.amount !== current.amount) return candidate.amount > current.amount;
  if (candidate.revealedAt !== current.revealedAt) return candidate.revealedAt < current.revealedAt;
  return candidate.bidder < current.bidder;
}

/**
 * In-memory sealed-bid book with covering indexes and an invalidated winner
 * memo. One instance may hold bids for many auctions.
 */
export class SealedBidBook {
  private readonly bids = new Map<string, Map<string, SealedBid>>();
  private readonly topRevealed = new Map<string, TopEntry>();
  private readonly winnerMemo = new Map<string, SealedBidWinner>();
  private memoHits = 0;
  private memoMisses = 0;

  constructor(private readonly hooks: SealedBidHooks = {}) {}

  commit(input: {
    auctionId: string;
    bidder: string;
    commitment: string;
    now: number;
    commitDeadline?: number;
  }): SealedBid {
    try {
      if (!IDENTIFIER.test(String(input.auctionId ?? '')) || !IDENTIFIER.test(String(input.bidder ?? ''))) {
        throw new SealedBidError('INVALID_BID', 'auctionId and bidder must be valid identifiers');
      }
      if (typeof input.commitment !== 'string' || !COMMITMENT.test(input.commitment)) {
        throw new SealedBidError('INVALID_COMMITMENT', 'commitment must be 64 lowercase hex characters');
      }
      if (!Number.isSafeInteger(input.now) || input.now < 0) {
        throw new SealedBidError('INVALID_BID', 'commit time must be a non-negative integer');
      }
      if (
        input.commitDeadline !== undefined &&
        (!Number.isSafeInteger(input.commitDeadline) || input.commitDeadline < 0)
      ) {
        throw new SealedBidError('INVALID_AUCTION', 'commitDeadline must be a non-negative integer');
      }
      if (input.commitDeadline !== undefined && input.now > input.commitDeadline) {
        throw new SealedBidError('COMMIT_CLOSED', 'commit deadline has passed');
      }
      const auction = this.ensureAuction(input.auctionId);
      if (auction.has(input.bidder)) {
        throw new SealedBidError('DUPLICATE_BID', 'bidder already committed to this auction');
      }
      const bid: SealedBid = Object.freeze({
        auctionId: input.auctionId,
        bidder: input.bidder,
        commitment: input.commitment,
        committedAt: input.now,
        status: 'committed',
      });
      auction.set(input.bidder, bid);
      // A new commitment cannot change the revealed winner, so the memo stays valid.
      this.hooks.onCommitted?.(bid);
      return bid;
    } catch (error) {
      this.rejectWith(error, input?.auctionId, input?.bidder);
      throw error;
    }
  }

  reveal(input: {
    auctionId: string;
    bidder: string;
    amount: string;
    salt: string;
    now: number;
    revealStart: number;
    revealEnd: number;
  }): SealedBid {
    try {
      if (!IDENTIFIER.test(String(input.auctionId ?? '')) || !IDENTIFIER.test(String(input.bidder ?? ''))) {
        throw new SealedBidError('INVALID_BID', 'auctionId and bidder must be valid identifiers');
      }
      if (
        !Number.isSafeInteger(input.revealStart) ||
        !Number.isSafeInteger(input.revealEnd) ||
        input.revealStart < 0 ||
        input.revealEnd < input.revealStart ||
        !Number.isSafeInteger(input.now) ||
        input.now < 0
      ) {
        throw new SealedBidError('INVALID_AUCTION', 'invalid reveal window or reveal time');
      }
      const current = this.bids.get(input.auctionId)?.get(input.bidder);
      if (!current) throw new SealedBidError('NOT_FOUND', 'no committed bid for this bidder');
      if (current.status === 'revealed') {
        throw new SealedBidError('ALREADY_REVEALED', 'bid has already been revealed');
      }
      if (input.now < input.revealStart) {
        throw new SealedBidError('REVEAL_TOO_EARLY', 'reveal window has not opened');
      }
      if (input.now > input.revealEnd) {
        throw new SealedBidError('REVEAL_WINDOW_CLOSED', 'reveal window has closed');
      }
      const expected = sealedBidCommitment(input.auctionId, input.bidder, input.amount, input.salt);
      if (expected !== current.commitment) {
        throw new SealedBidError('REVEAL_MISMATCH', 'amount and salt do not match the commitment');
      }
      const revealed: SealedBid = Object.freeze({
        ...current,
        status: 'revealed',
        amount: input.amount,
        revealedAt: input.now,
      });
      this.bids.get(input.auctionId)!.set(input.bidder, revealed);
      const candidate: TopEntry = {
        bidder: input.bidder,
        amount: BigInt(input.amount),
        revealedAt: input.now,
      };
      if (isBetter(candidate, this.topRevealed.get(input.auctionId))) {
        this.topRevealed.set(input.auctionId, candidate);
      }
      // Any reveal can change the winner, so the memo entry is invalidated.
      this.winnerMemo.delete(input.auctionId);
      this.hooks.onRevealed?.(revealed);
      return revealed;
    } catch (error) {
      this.rejectWith(error, input?.auctionId, input?.bidder);
      throw error;
    }
  }

  getBid(auctionId: string, bidder: string): SealedBid | undefined {
    return this.bids.get(auctionId)?.get(bidder);
  }

  listBids(auctionId: string, status?: SealedBidStatus): readonly SealedBid[] {
    const auction = this.bids.get(auctionId);
    if (!auction) return [];
    return [...auction.values()]
      .filter((bid) => status === undefined || bid.status === status)
      .sort((a, b) => a.committedAt - b.committedAt || a.bidder.localeCompare(b.bidder));
  }

  /**
   * Highest revealed bid for an auction, answered from the memo when valid and
   * otherwise from the covering top-entry index. Returns undefined when no bid
   * has been revealed yet.
   */
  getHighestRevealed(auctionId: string): SealedBidWinner | undefined {
    const memo = this.winnerMemo.get(auctionId);
    if (memo) {
      this.memoHits += 1;
      this.hooks.onWinnerComputed?.(memo, true);
      return memo;
    }
    const top = this.topRevealed.get(auctionId);
    if (!top) return undefined;
    this.memoMisses += 1;
    const winner: SealedBidWinner = Object.freeze({
      auctionId,
      bidder: top.bidder,
      amount: top.amount.toString(),
      revealedAt: top.revealedAt,
    });
    this.winnerMemo.set(auctionId, winner);
    this.hooks.onWinnerComputed?.(winner, false);
    return winner;
  }

  /** Finalizes an auction after the reveal window and returns the winner. */
  finalizeAuction(auctionId: string, now: number, revealEnd: number): SealedBidWinner {
    try {
      if (!IDENTIFIER.test(String(auctionId ?? ''))) {
        throw new SealedBidError('INVALID_AUCTION', 'auctionId must be a valid identifier');
      }
      if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(revealEnd) || revealEnd < 0) {
        throw new SealedBidError('INVALID_AUCTION', 'invalid finalization time');
      }
      if (now < revealEnd) {
        throw new SealedBidError('REVEAL_WINDOW_OPEN', 'reveal window is still open');
      }
      const winner = this.getHighestRevealed(auctionId);
      if (!winner) {
        throw new SealedBidError('NO_REVEALED_BIDS', 'auction has no revealed bids');
      }
      return winner;
    } catch (error) {
      this.rejectWith(error, auctionId);
      throw error;
    }
  }

  getIndexStats(): SealedBidIndexStats {
    return {
      memoHits: this.memoHits,
      memoMisses: this.memoMisses,
      memoSize: this.winnerMemo.size,
      topIndexSize: this.topRevealed.size,
      auctionCount: this.bids.size,
    };
  }

  private ensureAuction(auctionId: string): Map<string, SealedBid> {
    let auction = this.bids.get(auctionId);
    if (!auction) {
      auction = new Map<string, SealedBid>();
      this.bids.set(auctionId, auction);
    }
    return auction;
  }

  private rejectWith(error: unknown, auctionId?: string, bidder?: string): void {
    if (error instanceof SealedBidError) {
      this.hooks.onRejected?.(error.code, auctionId, bidder);
    }
  }
}
