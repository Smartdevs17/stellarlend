/**
 * Liquidation-aware voting weight (issue #1886).
 *
 * Staked tokens can also back a borrow position. When that position becomes
 * liquidatable, the tokens are about to be seized. Letting them vote would let
 * a borrower spend governance power they are on the point of losing, for
 * example to vote against a parameter change that would liquidate them.
 *
 * This module removes that collateral from the balance before the governance
 * weight (and its staged rollout, see `contracts/governance/voting_weight.ts`)
 * is applied. It adds no weight formula of its own.
 */
import {
  VotingWeightError,
  validateBalance,
  type VoterBalance,
  type VotingWeightRollout,
  type WeightResult,
} from '../../governance/voting_weight';

/** Health factor of exactly 1.0, in bps. Below this a position is liquidatable. */
export const LIQUIDATION_THRESHOLD_BPS = 10_000;

export interface CollateralPosition {
  readonly voter: string;
  /** Staked tokens pledged as collateral to this position. */
  readonly pledged: bigint;
  /** Health factor in bps; < 10_000 means liquidatable. */
  readonly healthFactorBps: number;
}

export interface AdjustedBalance {
  readonly balance: VoterBalance;
  /** Tokens removed from voting because their position is liquidatable. */
  readonly excluded: bigint;
}

export function isLiquidatable(position: CollateralPosition): boolean {
  return position.healthFactorBps < LIQUIDATION_THRESHOLD_BPS;
}

/**
 * Removes collateral in liquidatable positions from a voter's staked balance.
 * Pledges above the staked balance are clamped, so the result is never negative.
 */
export function excludeLiquidatableCollateral(
  input: VoterBalance,
  positions: readonly CollateralPosition[],
): AdjustedBalance {
  const balance = validateBalance(input);
  let excluded = 0n;
  for (const p of positions) {
    if (p.voter !== balance.voter) continue;
    if (typeof p.pledged !== 'bigint' || p.pledged < 0n || !Number.isInteger(p.healthFactorBps) || p.healthFactorBps < 0) {
      throw new VotingWeightError('INVALID_INPUT', `invalid collateral position for ${p.voter}`);
    }
    if (isLiquidatable(p)) excluded += p.pledged;
  }
  if (excluded > balance.staked) excluded = balance.staked;
  return Object.freeze({ balance: Object.freeze({ ...balance, staked: balance.staked - excluded }), excluded });
}

export interface LiquidationWeightResult extends WeightResult {
  readonly excluded: bigint;
}

export interface LiquidationWeightMetrics {
  increment(name: string, labels?: Readonly<Record<string, string>>): void;
}

/** Weight for a voter on a proposal, after liquidatable collateral is removed. */
export function liquidationAwareWeight(
  rollout: VotingWeightRollout,
  proposalId: string,
  balance: VoterBalance,
  positions: readonly CollateralPosition[],
  now: number,
  metrics?: LiquidationWeightMetrics,
): LiquidationWeightResult {
  const adjusted = excludeLiquidatableCollateral(balance, positions);
  if (adjusted.excluded > 0n) {
    try {
      metrics?.increment('voting_weight.liquidation_excluded', { proposal: proposalId });
    } catch {
      // Metrics must not affect weights.
    }
  }
  const result = rollout.weightFor(proposalId, adjusted.balance, now);
  return Object.freeze({ ...result, excluded: adjusted.excluded });
}
