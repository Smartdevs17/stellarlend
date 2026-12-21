/**
 * Dutch auction curve math (issue #1937).
 *
 * A Dutch auction starts at `startPrice` and falls linearly to
 * `floor(startPrice * minPriceBps / 10_000)` over `durationSeconds`. Integer
 * division floors the discount, so the curve never dips below the floor price
 * and a price is always a whole unit of the asset.
 */

export const BPS_DENOMINATOR = 10_000n;

export type DutchAuctionCurveErrorCode =
  | 'INVALID_CURVE'
  | 'INVALID_PRICE'
  | 'INVALID_TIME'
  | 'INVALID_CURSOR'
  | 'INVALID_LIMIT'
  | 'NOT_FOUND'
  | 'OUT_OF_ORDER'
  | 'DUPLICATE_AUCTION';

export class DutchAuctionCurveError extends Error {
  constructor(
    public readonly code: DutchAuctionCurveErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'DutchAuctionCurveError';
  }
}

export interface DutchAuctionCurveConfig {
  /** Starting price in the asset's smallest unit; must be positive. */
  startPrice: bigint;
  /** Floor as basis points of startPrice, 1..=10_000. */
  minPriceBps: number;
  /** Auction start, in Unix seconds. */
  startTime: number;
  /** Positive lifetime, in seconds. */
  durationSeconds: number;
}

/** Validates curve parameters and throws on any out-of-range value. */
export function validateDutchAuctionCurve(config: DutchAuctionCurveConfig): void {
  if (!config || typeof config !== 'object') {
    throw new DutchAuctionCurveError('INVALID_CURVE', 'curve config is required');
  }
  if (typeof config.startPrice !== 'bigint' || config.startPrice <= 0n) {
    throw new DutchAuctionCurveError('INVALID_PRICE', 'startPrice must be a positive bigint');
  }
  if (
    !Number.isInteger(config.minPriceBps) ||
    config.minPriceBps < 1 ||
    config.minPriceBps > Number(BPS_DENOMINATOR)
  ) {
    throw new DutchAuctionCurveError(
      'INVALID_CURVE',
      `minPriceBps must be an integer in 1..=${BPS_DENOMINATOR}`,
    );
  }
  if (!Number.isSafeInteger(config.startTime) || config.startTime < 0) {
    throw new DutchAuctionCurveError('INVALID_TIME', 'startTime must be a non-negative integer');
  }
  if (!Number.isSafeInteger(config.durationSeconds) || config.durationSeconds <= 0) {
    throw new DutchAuctionCurveError('INVALID_TIME', 'durationSeconds must be a positive integer');
  }
}

/** Lowest price the curve can reach, floored to whole units. */
export function dutchAuctionFloorPrice(startPrice: bigint, minPriceBps: number): bigint {
  if (typeof startPrice !== 'bigint' || startPrice <= 0n) {
    throw new DutchAuctionCurveError('INVALID_PRICE', 'startPrice must be a positive bigint');
  }
  if (!Number.isInteger(minPriceBps) || minPriceBps < 1 || minPriceBps > Number(BPS_DENOMINATOR)) {
    throw new DutchAuctionCurveError(
      'INVALID_CURVE',
      `minPriceBps must be an integer in 1..=${BPS_DENOMINATOR}`,
    );
  }
  return (startPrice * BigInt(minPriceBps)) / BPS_DENOMINATOR;
}

/**
 * Price at `nowSeconds`.
 *
 * Before the start the price is `startPrice`. At or after the end it is the
 * floor price. In between the discount is
 * `floor((startPrice - floor) * elapsed / duration)`.
 */
export function computeDutchAuctionPrice(
  config: DutchAuctionCurveConfig,
  nowSeconds: number,
): bigint {
  validateDutchAuctionCurve(config);
  if (!Number.isSafeInteger(nowSeconds) || nowSeconds < 0) {
    throw new DutchAuctionCurveError('INVALID_TIME', 'nowSeconds must be a non-negative integer');
  }
  const endTime = config.startTime + config.durationSeconds;
  if (!Number.isSafeInteger(endTime)) {
    throw new DutchAuctionCurveError('INVALID_TIME', 'auction end time overflows');
  }
  const floorPrice = dutchAuctionFloorPrice(config.startPrice, config.minPriceBps);
  if (nowSeconds <= config.startTime) return config.startPrice;
  if (nowSeconds >= endTime) return floorPrice;
  const elapsed = BigInt(nowSeconds - config.startTime);
  const totalDiscount = config.startPrice - floorPrice;
  const discount = (totalDiscount * elapsed) / BigInt(config.durationSeconds);
  return config.startPrice - discount;
}

export function isDutchAuctionExpired(
  config: Pick<DutchAuctionCurveConfig, 'startTime' | 'durationSeconds'>,
  nowSeconds: number,
): boolean {
  if (!Number.isSafeInteger(nowSeconds) || nowSeconds < 0) {
    throw new DutchAuctionCurveError('INVALID_TIME', 'nowSeconds must be a non-negative integer');
  }
  return nowSeconds >= config.startTime + config.durationSeconds;
}
