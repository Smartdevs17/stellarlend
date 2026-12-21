import { describe, expect, it } from 'vitest';
import {
  SEALED_BID_COVERING_INDEXES_SQL,
  SealedBidBook,
  SealedBidError,
  sealedBidCommitment,
} from './sealed_bid';

const AUCTION = 'auction-1';
const SALT = 'salt-1';
const commitment = (bidder: string, amount: string, auctionId = AUCTION, salt = SALT) =>
  sealedBidCommitment(auctionId, bidder, amount, salt);

function setup() {
  const events: string[] = [];
  const book = new SealedBidBook({
    onCommitted: (bid) => events.push(`committed:${bid.bidder}`),
    onRevealed: (bid) => events.push(`revealed:${bid.bidder}`),
    onWinnerComputed: (winner, hit) => events.push(`winner:${winner.bidder}:${hit ? 'hit' : 'miss'}`),
    onRejected: (code, auctionId, bidder) => events.push(`rejected:${code}:${auctionId}:${bidder}`),
  });
  return { book, events };
}

function commitAndReveal(
  book: SealedBidBook,
  bidder: string,
  amount: string,
  times: { commitAt: number; revealAt: number; revealStart?: number; revealEnd?: number },
  auctionId = AUCTION,
) {
  book.commit({
    auctionId,
    bidder,
    commitment: commitment(bidder, amount, auctionId),
    now: times.commitAt,
    commitDeadline: 100,
  });
  return book.reveal({
    auctionId,
    bidder,
    amount,
    salt: SALT,
    now: times.revealAt,
    revealStart: times.revealStart ?? 101,
    revealEnd: times.revealEnd ?? 200,
  });
}

describe('sealed bid commit and reveal (#1938)', () => {
  it('binds a commitment to auction, bidder, amount and salt', () => {
    const digest = commitment('alice', '500');
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(commitment('alice', '500', 'auction-2')).not.toBe(digest);
    expect(commitment('bob', '500')).not.toBe(digest);
    expect(commitment('alice', '501')).not.toBe(digest);
    expect(commitment('alice', '500', AUCTION, 'salt-2')).not.toBe(digest);
    expect(() => sealedBidCommitment(AUCTION, 'alice', '0', SALT)).toThrow(SealedBidError);
    expect(() => sealedBidCommitment(AUCTION, 'alice', '500', '')).toThrow(SealedBidError);
  });

  it('accepts one commitment per bidder before the deadline and refuses duplicates', () => {
    const { book, events } = setup();
    const bid = book.commit({
      auctionId: AUCTION,
      bidder: 'alice',
      commitment: commitment('alice', '500'),
      now: 10,
      commitDeadline: 100,
    });
    expect(bid.status).toBe('committed');
    expect(book.getBid(AUCTION, 'alice')?.amount).toBeUndefined();
    expect(() =>
      book.commit({
        auctionId: AUCTION,
        bidder: 'alice',
        commitment: commitment('alice', '600'),
        now: 11,
        commitDeadline: 100,
      }),
    ).toThrow(/already committed/);
    expect(() =>
      book.commit({
        auctionId: AUCTION,
        bidder: 'bob',
        commitment: commitment('bob', '600'),
        now: 101,
        commitDeadline: 100,
      }),
    ).toThrow(/deadline/);
    expect(() =>
      book.commit({ auctionId: AUCTION, bidder: 'bob', commitment: 'nope', now: 10 }),
    ).toThrow(/64 lowercase/);
    expect(events).toContain('rejected:DUPLICATE_BID:auction-1:alice');
    expect(events).toContain('rejected:COMMIT_CLOSED:auction-1:bob');
  });

  it('reveals only in the window with the matching amount and salt, once', () => {
    const { book } = setup();
    book.commit({
      auctionId: AUCTION,
      bidder: 'alice',
      commitment: commitment('alice', '500'),
      now: 10,
      commitDeadline: 100,
    });
    const base = { auctionId: AUCTION, bidder: 'alice', salt: SALT };
    expect(() => book.reveal({ ...base, amount: '500', now: 100, revealStart: 101, revealEnd: 200 })).toThrow(
      /not opened/,
    );
    expect(() => book.reveal({ ...base, amount: '500', now: 201, revealStart: 101, revealEnd: 200 })).toThrow(
      /closed/,
    );
    expect(() => book.reveal({ ...base, amount: '501', now: 110, revealStart: 101, revealEnd: 200 })).toThrow(
      /match the commitment/,
    );
    const revealed = book.reveal({ ...base, amount: '500', now: 110, revealStart: 101, revealEnd: 200 });
    expect(revealed.status).toBe('revealed');
    expect(revealed.amount).toBe('500');
    expect(revealed.revealedAt).toBe(110);
    expect(() => book.reveal({ ...base, amount: '500', now: 111, revealStart: 101, revealEnd: 200 })).toThrow(
      /already been revealed/,
    );
  });
});

describe('sealed bid memoized winner and covering indexes (#1938)', () => {
  it('picks the highest revealed bid, breaks ties canonically, and memoizes until the next reveal', () => {
    const { book, events } = setup();
    commitAndReveal(book, 'alice', '500', { commitAt: 10, revealAt: 110 });
    commitAndReveal(book, 'bob', '700', { commitAt: 11, revealAt: 111 });

    // A commitment does not change the winner or invalidate the memo.
    book.commit({
      auctionId: AUCTION,
      bidder: 'carol',
      commitment: commitment('carol', '900'),
      now: 20,
      commitDeadline: 100,
    });

    const first = book.getHighestRevealed(AUCTION);
    expect(first).toMatchObject({ bidder: 'bob', amount: '700' });
    const second = book.getHighestRevealed(AUCTION);
    expect(second).toEqual(first);
    expect(book.getIndexStats()).toMatchObject({ memoHits: 1, memoMisses: 1, memoSize: 1 });

    // A higher reveal invalidates the memo and changes the answer.
    book.reveal({
      auctionId: AUCTION,
      bidder: 'carol',
      amount: '900',
      salt: SALT,
      now: 120,
      revealStart: 101,
      revealEnd: 200,
    });
    expect(book.getHighestRevealed(AUCTION)).toMatchObject({ bidder: 'carol', amount: '900' });
    expect(book.getIndexStats()).toMatchObject({ memoHits: 1, memoMisses: 2 });
    expect(events.filter((event) => event.startsWith('winner:'))).toEqual([
      'winner:bob:miss',
      'winner:bob:hit',
      'winner:carol:miss',
    ]);
  });

  it('breaks equal amounts by earlier reveal, then by lower bidder id', () => {
    const { book } = setup();
    commitAndReveal(book, 'dave', '700', { commitAt: 10, revealAt: 111 });
    commitAndReveal(book, 'carol', '700', { commitAt: 11, revealAt: 110 });
    expect(book.getHighestRevealed(AUCTION)).toMatchObject({ bidder: 'carol' });

    const tie = setup().book;
    commitAndReveal(tie, 'zoe', '700', { commitAt: 10, revealAt: 110 });
    commitAndReveal(tie, 'amy', '700', { commitAt: 11, revealAt: 110 });
    expect(tie.getHighestRevealed(AUCTION)).toMatchObject({ bidder: 'amy', amount: '700' });
  });

  it('finalizes only after the reveal window and refuses auctions without revealed bids', () => {
    const { book } = setup();
    commitAndReveal(book, 'alice', '500', { commitAt: 10, revealAt: 110 });
    expect(() => book.finalizeAuction(AUCTION, 199, 200)).toThrow(/still open/);
    expect(book.finalizeAuction(AUCTION, 200, 200)).toMatchObject({ bidder: 'alice', amount: '500' });
    expect(() => book.finalizeAuction('empty-auction', 200, 200)).toThrow(/no revealed bids/);
  });

  it('lists bids and exposes covering-index SQL and observability stats', () => {
    const { book } = setup();
    commitAndReveal(book, 'alice', '500', { commitAt: 10, revealAt: 110 });
    expect(book.listBids(AUCTION)).toHaveLength(1);
    expect(book.listBids(AUCTION, 'committed')).toHaveLength(0);
    expect(book.listBids(AUCTION, 'revealed')).toHaveLength(1);
    expect(SEALED_BID_COVERING_INDEXES_SQL).toContain('INCLUDE (commitment, committed_at)');
    expect(SEALED_BID_COVERING_INDEXES_SQL).toContain('amount DESC, revealed_at ASC, bidder ASC');
    expect(book.getIndexStats()).toMatchObject({ auctionCount: 1, topIndexSize: 1, memoSize: 0 });
  });
});
