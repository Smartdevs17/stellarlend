// SPDX-License-Identifier: MIT
/**
 * Price feed fuzz test (Issue #1875).
 *
 * Deterministic fuzz harness that mirrors the on-chain `PriceFeed` contract
 * validation logic. Used to fuzz price-setting and price-reading paths for
 * staleness, overflow, and unauthorized access edge cases.
 */

import { Address } from "@stellar/stellar-sdk";

const DEFAULT_MAX_STALENESS_SECONDS = 300n;
const MAX_FUTURE_SKEW_SECONDS = 30n;

export type PriceFeedErrorCode =
  | 'PriceStale'
  | 'PriceZeroOrNegative'
  | 'OracleNotFound'
  | 'Unauthorized';

export class PriceFeedFuzzError extends Error {
  readonly code: PriceFeedErrorCode;
  constructor(code: PriceFeedErrorCode, message: string) {
    super(message);
    this.name = 'PriceFeedFuzzError';
    this.code = code;
  }
}

export interface PriceQuote {
  price: bigint;
  timestamp: bigint;
  decimals: number;
}

export interface FuzzConfig {
  admin: string;
  maxStalenessSeconds?: bigint;
}

/**
 * In-memory price feed model mirroring the on-chain contract.
 */
export class PriceFeedModel {
  private admin: string;
  private prices = new Map<string, PriceQuote>();
  private maxStaleness: bigint;

  constructor(config: FuzzConfig) {
    this.admin = config.admin;
    this.maxStaleness = config.maxStalenessSeconds ?? DEFAULT_MAX_STALENESS_SECONDS;
  }

  /**
   * Set a price (mirrors on-chain set_price with auth check).
   */
  setPrice(
    caller: string,
    asset: string,
    price: bigint,
    timestamp: bigint,
    decimals: number,
    now: bigint,
  ): void {
    if (caller !== this.admin) {
      throw new PriceFeedFuzzError('Unauthorized', 'Caller is not the admin');
    }
    if (price <= 0n) {
      throw new PriceFeedFuzzError('PriceZeroOrNegative', 'Price must be positive');
    }
    if (timestamp > now + MAX_FUTURE_SKEW_SECONDS) {
      throw new PriceFeedFuzzError('PriceStale', 'Timestamp is in the future');
    }

    this.prices.set(asset, { price, timestamp, decimals });
  }

  /**
   * Get a price (mirrors on-chain get_price with staleness check).
   */
  getPrice(asset: string, now: bigint): PriceQuote {
    const quote = this.prices.get(asset);
    if (!quote) {
      throw new PriceFeedFuzzError('OracleNotFound', 'No price for asset');
    }
    if (now > quote.timestamp + this.maxStaleness) {
      throw new PriceFeedFuzzError('PriceStale', 'Price quote is stale');
    }
    return quote;
  }

  /**
   * Run a deterministic fuzz iteration: random price set/get sequences.
   */
  static fuzzIteration(seed: number, iterations: number): { passes: number; failures: PriceFeedFuzzError[] } {
    let seedState = seed;
    const admin = Address.fromString("GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF");
    const model = new PriceFeedModel({ admin });
    const now = 1_700_000_000n;
    let passes = 0;
    const failures: PriceFeedFuzzError[] = [];

    const xorshift = () => {
      seedState ^= seedState << 13;
      seedState ^= seedState >>> 7;
      seedState ^= seedState << 17;
      return seedState >>> 0;
    };

    for (let i = 0; i < iterations; i++) {
      const asset = `G${xorshift().toString(36).padStart(55, 'A')}`;
      const price = BigInt(xorshift() % 1_000_000 + 1);
      const timestamp = now - BigInt(xorshift() % 600);
      const decimals = (xorshift() % 19) as number;

      try {
        model.setPrice(admin, asset, price, timestamp, decimals, now);
        const quote = model.getPrice(asset, now);
        if (quote.price !== price || quote.timestamp !== timestamp) {
          failures.push(new PriceFeedFuzzError('PriceStale', 'Round-trip mismatch'));
        } else {
          passes++;
        }
      } catch (err) {
        if (err instanceof PriceFeedFuzzError) {
          failures.push(err);
        } else {
          failures.push(new PriceFeedFuzzError('PriceStale', String(err)));
        }
      }
    }

    return { passes, failures };
  }
}
