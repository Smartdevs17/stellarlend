/**
 * Reviewable Dutch auction curve module (issue #1909).
 *
 * Keeps canonical curve math in `contracts/accrual/Dutch_auction_curve.ts` and
 * splits schedule construction, point evaluation, trajectory sampling, and
 * invariant verification into small, independently reviewable stages.
 */
import {
  BPS_DENOMINATOR,
  DutchAuctionCurveError,
  computeDutchAuctionPrice,
  dutchAuctionFloorPrice,
  isDutchAuctionExpired,
  validateDutchAuctionCurve,
  type DutchAuctionCurveConfig,
  type DutchAuctionCurveErrorCode,
} from '../../accrual/Dutch_auction_curve';

export {
  BPS_DENOMINATOR,
  DutchAuctionCurveError,
  computeDutchAuctionPrice,
  dutchAuctionFloorPrice,
  isDutchAuctionExpired,
  validateDutchAuctionCurve,
  type DutchAuctionCurveConfig,
  type DutchAuctionCurveErrorCode,
};

const CURVE_ID_RE = /^[A-Za-z0-9:_.-]{1,128}$/;

export type DutchAuctionPhase = 'before_start' | 'decaying' | 'at_floor';

export interface ReviewableDutchAuctionSchedule {
  readonly id: string;
  readonly config: Readonly<DutchAuctionCurveConfig>;
  readonly floorPrice: bigint;
  readonly endTime: number;
  readonly totalDiscount: bigint;
}

export interface DutchAuctionStageQuote {
  readonly id: string;
  readonly nowSeconds: number;
  readonly phase: DutchAuctionPhase;
  readonly price: bigint;
  readonly floorPrice: bigint;
  readonly discountApplied: bigint;
  readonly elapsedSeconds: number;
  readonly remainingSeconds: number;
  readonly progressBps: number;
}

export interface DutchAuctionTrajectoryReport {
  readonly schedule: ReviewableDutchAuctionSchedule;
  readonly points: readonly DutchAuctionStageQuote[];
  readonly monotonicNonIncreasing: boolean;
  readonly respectsFloor: boolean;
}

export interface AuctionCurveReviewHooks {
  onEvaluated?(quote: DutchAuctionStageQuote): void;
  onSampled?(id: string, pointCount: number): void;
  onRejected?(code: DutchAuctionCurveErrorCode, detail?: string): void;
}

/** Stage 1: Validate parameters and freeze derived schedule bounds. */
export function createReviewableDutchAuctionSchedule(
  id: string,
  config: DutchAuctionCurveConfig,
): ReviewableDutchAuctionSchedule {
  if (typeof id !== 'string' || !CURVE_ID_RE.test(id)) {
    throw new DutchAuctionCurveError('INVALID_CURVE', 'auction curve id must be a valid identifier');
  }
  validateDutchAuctionCurve(config);
  const endTime = config.startTime + config.durationSeconds;
  if (!Number.isSafeInteger(endTime)) {
    throw new DutchAuctionCurveError('INVALID_TIME', 'auction end time overflows');
  }
  const floorPrice = dutchAuctionFloorPrice(config.startPrice, config.minPriceBps);
  const frozenConfig: Readonly<DutchAuctionCurveConfig> = Object.freeze({
    startPrice: config.startPrice,
    minPriceBps: config.minPriceBps,
    startTime: config.startTime,
    durationSeconds: config.durationSeconds,
  });
  return Object.freeze({
    id,
    config: frozenConfig,
    floorPrice,
    endTime,
    totalDiscount: frozenConfig.startPrice - floorPrice,
  });
}

/** Stage 2: Evaluate one point along a validated schedule using canonical math. */
export function evaluateDutchAuctionStage(
  schedule: ReviewableDutchAuctionSchedule,
  nowSeconds: number,
  hooks: AuctionCurveReviewHooks = {},
): DutchAuctionStageQuote {
  try {
    const price = computeDutchAuctionPrice(schedule.config, nowSeconds);
    let phase: DutchAuctionPhase;
    let elapsedSeconds: number;
    let remainingSeconds: number;
    let progressBps: number;

    if (nowSeconds <= schedule.config.startTime) {
      phase = 'before_start';
      elapsedSeconds = 0;
      remainingSeconds = schedule.endTime - schedule.config.startTime;
      progressBps = 0;
    } else if (isDutchAuctionExpired(schedule.config, nowSeconds)) {
      phase = 'at_floor';
      elapsedSeconds = schedule.config.durationSeconds;
      remainingSeconds = 0;
      progressBps = Number(BPS_DENOMINATOR);
    } else {
      phase = 'decaying';
      elapsedSeconds = nowSeconds - schedule.config.startTime;
      remainingSeconds = schedule.endTime - nowSeconds;
      progressBps = Number(
        (BigInt(elapsedSeconds) * BPS_DENOMINATOR) / BigInt(schedule.config.durationSeconds),
      );
    }

    const quote: DutchAuctionStageQuote = Object.freeze({
      id: schedule.id,
      nowSeconds,
      phase,
      price,
      floorPrice: schedule.floorPrice,
      discountApplied: schedule.config.startPrice - price,
      elapsedSeconds,
      remainingSeconds,
      progressBps,
    });
    hooks.onEvaluated?.(quote);
    return quote;
  } catch (error) {
    if (error instanceof DutchAuctionCurveError) {
      hooks.onRejected?.(error.code, schedule.id);
    }
    throw error;
  }
}

/** Stage 3: Sample ascending checkpoints across the curve and check invariants. */
export function sampleDutchAuctionTrajectory(
  schedule: ReviewableDutchAuctionSchedule,
  timestamps: readonly number[],
  hooks: AuctionCurveReviewHooks = {},
): DutchAuctionTrajectoryReport {
  if (!Array.isArray(timestamps) || timestamps.length === 0) {
    const err = new DutchAuctionCurveError(
      'INVALID_TIME',
      'at least one sample timestamp is required',
    );
    hooks.onRejected?.(err.code, schedule.id);
    throw err;
  }

  const points: DutchAuctionStageQuote[] = [];
  let prevTime: number | undefined;
  let monotonicNonIncreasing = true;
  let respectsFloor = true;

  for (const ts of timestamps) {
    if (prevTime !== undefined && ts < prevTime) {
      const err = new DutchAuctionCurveError(
        'OUT_OF_ORDER',
        'sample timestamps must be non-decreasing',
      );
      hooks.onRejected?.(err.code, schedule.id);
      throw err;
    }
    prevTime = ts;
    const quote = evaluateDutchAuctionStage(schedule, ts, hooks);
    const prevPoint = points[points.length - 1];
    if (prevPoint && quote.price > prevPoint.price) {
      monotonicNonIncreasing = false;
    }
    if (quote.price < schedule.floorPrice || quote.price > schedule.config.startPrice) {
      respectsFloor = false;
    }
    points.push(quote);
  }

  hooks.onSampled?.(schedule.id, points.length);
  return Object.freeze({
    schedule,
    points: Object.freeze(points),
    monotonicNonIncreasing,
    respectsFloor,
  });
}

/** Builds standard review checkpoints (before start, 25%, 50%, 75%, end, past end). */
export function defaultAuctionReviewCheckpoints(
  schedule: ReviewableDutchAuctionSchedule,
): readonly number[] {
  const { startTime, durationSeconds } = schedule.config;
  const q1 = startTime + Math.floor(durationSeconds / 4);
  const q2 = startTime + Math.floor(durationSeconds / 2);
  const q3 = startTime + Math.floor((durationSeconds * 3) / 4);
  const raw = [Math.max(0, startTime - 1), startTime, q1, q2, q3, schedule.endTime, schedule.endTime + 60];
  return [...new Set(raw)].sort((a, b) => a - b);
}
