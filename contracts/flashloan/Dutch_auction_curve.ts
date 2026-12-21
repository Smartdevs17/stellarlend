/**
 * Flashloan Dutch auction curve pricing adapter (issue #1909).
 *
 * Delegates all schedule validation and linear-decay curve evaluation to
 * `contracts/auction/Dutch_auction_curve`, adding flashloan settlement quotes,
 * slippage protection, optional pause-switch enforcement, and telemetry hooks.
 */
import {
  createReviewableDutchAuctionSchedule,
  DutchAuctionCurveError,
  evaluateDutchAuctionStage,
  type AuctionCurveReviewHooks,
  type DutchAuctionCurveConfig,
  type DutchAuctionStageQuote,
  type ReviewableDutchAuctionSchedule,
} from '../auction/Dutch_auction_curve/index';

export { DutchAuctionCurveError };

export const DEFAULT_PRICE_SCALE = 10_000_000n;

export type FlashloanAuctionErrorCode =
  | 'PAUSED'
  | 'AUCTION_NOT_FOUND'
  | 'INVALID_AMOUNT'
  | 'SLIPPAGE_EXCEEDED';

export class FlashloanDutchAuctionError extends Error {
  constructor(
    public readonly code: FlashloanAuctionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'FlashloanDutchAuctionError';
  }
}

export interface FlashloanPauseReader {
  isPaused(): boolean;
}

export interface FlashloanDutchAuctionQuoteRequest {
  readonly auctionId: string;
  /** Positive integer amount of auctioned collateral in smallest asset units. */
  readonly collateralAmount: bigint;
  /** Minimum acceptable proceeds in settlement asset units. */
  readonly minProceeds: bigint;
  readonly nowSeconds: number;
  /** Price fixed-point divisor (defaults to 10_000_000n). */
  readonly priceScale?: bigint;
}

export interface FlashloanDutchAuctionQuote {
  readonly auctionId: string;
  readonly collateralAmount: bigint;
  readonly proceeds: bigint;
  readonly stage: DutchAuctionStageQuote;
}

export interface FlashloanAuctionHooks {
  onQuoted?(quote: FlashloanDutchAuctionQuote): void;
  onRejected?(code: FlashloanAuctionErrorCode | string, auctionId: string): void;
  curveHooks?: AuctionCurveReviewHooks;
}

/**
 * Flashloan-scoped consumer of reviewable Dutch auction schedules.
 */
export class FlashloanDutchAuctionPricer {
  private readonly schedules = new Map<string, ReviewableDutchAuctionSchedule>();

  constructor(
    private readonly pauseGuard?: FlashloanPauseReader,
    private readonly hooks: FlashloanAuctionHooks = {},
  ) {}

  registerAuction(id: string, config: DutchAuctionCurveConfig): ReviewableDutchAuctionSchedule {
    const schedule = createReviewableDutchAuctionSchedule(id, config);
    this.schedules.set(id, schedule);
    return schedule;
  }

  getAuction(id: string): ReviewableDutchAuctionSchedule | undefined {
    return this.schedules.get(id);
  }

  quoteSettlement(request: FlashloanDutchAuctionQuoteRequest): FlashloanDutchAuctionQuote {
    if (this.pauseGuard?.isPaused()) {
      this.hooks.onRejected?.('PAUSED', request.auctionId);
      throw new FlashloanDutchAuctionError(
        'PAUSED',
        'flashloan auction quoting is disabled while flash loans are paused',
      );
    }

    const schedule = this.schedules.get(request.auctionId);
    if (!schedule) {
      this.hooks.onRejected?.('AUCTION_NOT_FOUND', request.auctionId);
      throw new FlashloanDutchAuctionError(
        'AUCTION_NOT_FOUND',
        `no Dutch auction schedule registered for ${request.auctionId}`,
      );
    }

    const priceScale = request.priceScale ?? DEFAULT_PRICE_SCALE;
    if (
      typeof request.collateralAmount !== 'bigint' ||
      request.collateralAmount <= 0n ||
      typeof request.minProceeds !== 'bigint' ||
      request.minProceeds < 0n ||
      typeof priceScale !== 'bigint' ||
      priceScale <= 0n
    ) {
      this.hooks.onRejected?.('INVALID_AMOUNT', request.auctionId);
      throw new FlashloanDutchAuctionError(
        'INVALID_AMOUNT',
        'collateralAmount, priceScale (> 0) and minProceeds (>= 0) must be valid bigints',
      );
    }

    const stage = evaluateDutchAuctionStage(schedule, request.nowSeconds, this.hooks.curveHooks);
    const proceeds = (request.collateralAmount * stage.price) / priceScale;
    if (proceeds < request.minProceeds) {
      this.hooks.onRejected?.('SLIPPAGE_EXCEEDED', request.auctionId);
      throw new FlashloanDutchAuctionError(
        'SLIPPAGE_EXCEEDED',
        `auction proceeds ${proceeds} are below minimum ${request.minProceeds}`,
      );
    }

    const quote = Object.freeze({
      auctionId: request.auctionId,
      collateralAmount: request.collateralAmount,
      proceeds,
      stage,
    });
    this.hooks.onQuoted?.(quote);
    return quote;
  }
}
