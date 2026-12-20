import { describe, expect, it } from 'vitest';
import {
  createReviewableDutchAuctionSchedule,
  defaultAuctionReviewCheckpoints,
  DutchAuctionCurveError,
  evaluateDutchAuctionStage,
  sampleDutchAuctionTrajectory,
} from './index';

describe('split Dutch auction curve module (#1909)', () => {
  it('separates schedule creation, stage evaluation, and trajectory review cleanly', () => {
    const schedule = createReviewableDutchAuctionSchedule('auction-xlm-1', {
      startPrice: 10_000n,
      minPriceBps: 4_000,
      startTime: 1_000,
      durationSeconds: 400,
    });

    expect(schedule.floorPrice).toBe(4_000n);
    expect(schedule.endTime).toBe(1_400);
    expect(schedule.totalDiscount).toBe(6_000n);

    const before = evaluateDutchAuctionStage(schedule, 900);
    expect(before.phase).toBe('before_start');
    expect(before.price).toBe(10_000n);
    expect(before.progressBps).toBe(0);

    const midpoint = evaluateDutchAuctionStage(schedule, 1_200);
    expect(midpoint.phase).toBe('decaying');
    expect(midpoint.price).toBe(7_000n);
    expect(midpoint.discountApplied).toBe(3_000n);
    expect(midpoint.elapsedSeconds).toBe(200);
    expect(midpoint.remainingSeconds).toBe(200);
    expect(midpoint.progressBps).toBe(5_000);

    const expired = evaluateDutchAuctionStage(schedule, 1_500);
    expect(expired.phase).toBe('at_floor');
    expect(expired.price).toBe(4_000n);
    expect(expired.progressBps).toBe(10_000);

    const checkpoints = defaultAuctionReviewCheckpoints(schedule);
    const report = sampleDutchAuctionTrajectory(schedule, checkpoints);
    expect(report.monotonicNonIncreasing).toBe(true);
    expect(report.respectsFloor).toBe(true);
  });

  it('rejects invalid identifiers, empty trajectories, and out-of-order timestamps', () => {
    expect(() =>
      createReviewableDutchAuctionSchedule('invalid id with spaces', {
        startPrice: 1_000n,
        minPriceBps: 5_000,
        startTime: 0,
        durationSeconds: 100,
      }),
    ).toThrow(DutchAuctionCurveError);

    const schedule = createReviewableDutchAuctionSchedule('auction-valid', {
      startPrice: 1_000n,
      minPriceBps: 5_000,
      startTime: 100,
      durationSeconds: 100,
    });

    expect(() => sampleDutchAuctionTrajectory(schedule, [])).toThrow(DutchAuctionCurveError);
    expect(() => sampleDutchAuctionTrajectory(schedule, [150, 120])).toThrow(DutchAuctionCurveError);
  });
});
