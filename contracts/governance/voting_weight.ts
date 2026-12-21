/**
 * Lock-boosted voting weight with a staged rollout (issue #1886).
 *
 * Legacy weight is one vote per staked token. The new weight boosts tokens by
 * how long they are locked, linearly from 1x at no lock to `maxBoostBps` at
 * `maxLockSeconds`. Because this changes who wins votes, it ships in stages:
 *
 *   legacy -> shadow -> canary -> full        (forward one step at a time)
 *   any stage -> legacy                       (rollback, any time)
 *
 * - legacy: only legacy weight is used.
 * - shadow: legacy weight is used and the new weight is computed alongside,
 *   so the divergence can be watched before anything changes.
 * - canary: a deterministic `canaryBps` slice of voters gets the new weight.
 * - full: everyone gets the new weight.
 *
 * Each proposal pins the stage that was live when it opened, so a stage change
 * never moves the weights of a vote already in progress.
 */
import { createHash } from 'node:crypto';

export const BPS = 10_000n;
/** i128::MAX, the largest amount the on-chain side can hold. */
export const MAX_AMOUNT = (1n << 127n) - 1n;

export type RolloutStage = 'legacy' | 'shadow' | 'canary' | 'full';
export const ROLLOUT_ORDER: readonly RolloutStage[] = Object.freeze(['legacy', 'shadow', 'canary', 'full']);

export type VotingWeightErrorCode = 'INVALID_INPUT' | 'INVALID_STAGE_CHANGE' | 'DIVERGENCE_TOO_HIGH' | 'UNKNOWN_PROPOSAL';

export class VotingWeightError extends Error {
  constructor(
    public readonly code: VotingWeightErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'VotingWeightError';
  }
}

export interface VotingWeightParams {
  /** Lock length that earns the full boost, in seconds. */
  readonly maxLockSeconds: number;
  /** Multiplier at full lock in bps; 10_000 = 1x (no boost). */
  readonly maxBoostBps: number;
}

export interface VoterBalance {
  readonly voter: string;
  readonly staked: bigint;
  /** Unix seconds at which the stake unlocks; 0 or past means unlocked. */
  readonly lockedUntil: number;
}

export function validateParams(params: VotingWeightParams): VotingWeightParams {
  if (!Number.isSafeInteger(params?.maxLockSeconds) || params.maxLockSeconds <= 0) {
    throw new VotingWeightError('INVALID_INPUT', 'maxLockSeconds must be a positive integer');
  }
  if (!Number.isInteger(params.maxBoostBps) || params.maxBoostBps < 10_000 || params.maxBoostBps > 100_000) {
    throw new VotingWeightError('INVALID_INPUT', 'maxBoostBps must be an integer in 10000..=100000');
  }
  return params;
}

export function validateBalance(balance: VoterBalance): VoterBalance {
  if (!balance || typeof balance.voter !== 'string' || balance.voter.length === 0) {
    throw new VotingWeightError('INVALID_INPUT', 'voter is required');
  }
  if (typeof balance.staked !== 'bigint' || balance.staked < 0n || balance.staked > MAX_AMOUNT) {
    throw new VotingWeightError('INVALID_INPUT', 'staked must be a bigint in 0..=i128::MAX');
  }
  if (!Number.isSafeInteger(balance.lockedUntil) || balance.lockedUntil < 0) {
    throw new VotingWeightError('INVALID_INPUT', 'lockedUntil must be Unix seconds');
  }
  return balance;
}

export function legacyWeight(balance: VoterBalance): bigint {
  return validateBalance(balance).staked;
}

/** Lock-boosted weight, floored. Never below the legacy weight. */
export function boostedWeight(balance: VoterBalance, params: VotingWeightParams, now: number): bigint {
  const { staked, lockedUntil } = validateBalance(balance);
  const { maxLockSeconds, maxBoostBps } = validateParams(params);
  const remaining = BigInt(Math.min(Math.max(lockedUntil - now, 0), maxLockSeconds));
  const boostBps = BPS + ((BigInt(maxBoostBps) - BPS) * remaining) / BigInt(maxLockSeconds);
  return (staked * boostBps) / BPS;
}

/** Deterministic canary bucket in 0..9999, stable for a voter and salt. */
export function canaryBucket(voter: string, salt: string): number {
  return createHash('sha256').update(`${salt}:${voter}`).digest().readUInt32BE(0) % 10_000;
}

export interface RolloutConfig {
  readonly params: VotingWeightParams;
  /** Share of voters on the new weight during canary, in bps. */
  readonly canaryBps: number;
  /** Salt for canary bucketing; change it to re-draw the canary set. */
  readonly salt: string;
  /** Advancing past shadow is refused if any voter's divergence exceeds this, in bps of legacy. */
  readonly maxDivergenceBps: number;
}

export interface WeightResult {
  readonly voter: string;
  readonly weight: bigint;
  readonly source: 'legacy' | 'boosted';
  readonly legacy: bigint;
  /** Computed in every stage except legacy, so dashboards can compare. */
  readonly boosted?: bigint;
}

export type RolloutEvent =
  | { type: 'stage_changed'; from: RolloutStage; to: RolloutStage; actor: string }
  | { type: 'stage_change_refused'; to: RolloutStage; code: VotingWeightErrorCode; actor: string }
  | { type: 'divergence'; voter: string; legacy: bigint; boosted: bigint; divergenceBps: number };

export class VotingWeightRollout {
  private current: RolloutStage = 'legacy';
  private readonly pinned = new Map<string, RolloutStage>();
  private maxSeenDivergenceBps = 0;

  constructor(
    private readonly config: RolloutConfig,
    private readonly onEvent?: (event: RolloutEvent) => void,
  ) {
    validateParams(config.params);
    if (!Number.isInteger(config.canaryBps) || config.canaryBps < 1 || config.canaryBps > 9_999) {
      throw new VotingWeightError('INVALID_INPUT', 'canaryBps must be an integer in 1..=9999');
    }
    if (!Number.isInteger(config.maxDivergenceBps) || config.maxDivergenceBps < 0) {
      throw new VotingWeightError('INVALID_INPUT', 'maxDivergenceBps must be a non-negative integer');
    }
  }

  get stage(): RolloutStage {
    return this.current;
  }

  /** Largest divergence observed since the last move into shadow. */
  get observedDivergenceBps(): number {
    return this.maxSeenDivergenceBps;
  }

  /** Moves one stage forward. Leaving shadow requires observed divergence within bounds. */
  advance(actor: string): RolloutStage {
    const index = ROLLOUT_ORDER.indexOf(this.current);
    const to = ROLLOUT_ORDER[index + 1];
    if (!to) return this.refuse('full', 'INVALID_STAGE_CHANGE', actor, 'rollout is already full');
    if (this.current === 'shadow' && this.maxSeenDivergenceBps > this.config.maxDivergenceBps) {
      return this.refuse(
        to,
        'DIVERGENCE_TOO_HIGH',
        actor,
        `observed divergence ${this.maxSeenDivergenceBps} bps exceeds ${this.config.maxDivergenceBps} bps`,
      );
    }
    return this.move(to, actor);
  }

  /** Returns to legacy from any stage. */
  rollback(actor: string): RolloutStage {
    if (this.current === 'legacy') return this.refuse('legacy', 'INVALID_STAGE_CHANGE', actor, 'already on legacy');
    return this.move('legacy', actor);
  }

  /** Pins the live stage to a proposal when it opens. Re-opening keeps the first pin. */
  openProposal(proposalId: string): RolloutStage {
    if (!proposalId) throw new VotingWeightError('INVALID_INPUT', 'proposalId is required');
    if (!this.pinned.has(proposalId)) this.pinned.set(proposalId, this.current);
    return this.pinned.get(proposalId)!;
  }

  /** Weight for a voter on a proposal, using the proposal's pinned stage. */
  weightFor(proposalId: string, balance: VoterBalance, now: number): WeightResult {
    const stage = this.pinned.get(proposalId);
    if (!stage) throw new VotingWeightError('UNKNOWN_PROPOSAL', `proposal ${proposalId} was not opened`);
    return this.weightAtStage(stage, balance, now);
  }

  weightAtStage(stage: RolloutStage, balance: VoterBalance, now: number): WeightResult {
    const legacy = legacyWeight(balance);
    if (stage === 'legacy') return Object.freeze({ voter: balance.voter, weight: legacy, source: 'legacy', legacy });
    const boosted = boostedWeight(balance, this.config.params, now);
    if (stage === 'shadow') this.recordDivergence(balance.voter, legacy, boosted);
    const useBoosted = stage === 'full' || canaryBucket(balance.voter, this.config.salt) < this.config.canaryBps;
    return Object.freeze({
      voter: balance.voter,
      weight: useBoosted ? boosted : legacy,
      source: useBoosted ? 'boosted' : 'legacy',
      legacy,
      boosted,
    });
  }

  private recordDivergence(voter: string, legacy: bigint, boosted: bigint): void {
    if (legacy === 0n) return;
    const divergenceBps = Number(((boosted - legacy) * BPS) / legacy);
    if (divergenceBps > this.maxSeenDivergenceBps) this.maxSeenDivergenceBps = divergenceBps;
    this.emit({ type: 'divergence', voter, legacy, boosted, divergenceBps });
  }

  private move(to: RolloutStage, actor: string): RolloutStage {
    const from = this.current;
    this.current = to;
    if (to === 'shadow') this.maxSeenDivergenceBps = 0;
    this.emit({ type: 'stage_changed', from, to, actor });
    return to;
  }

  private refuse(to: RolloutStage, code: VotingWeightErrorCode, actor: string, message: string): never {
    this.emit({ type: 'stage_change_refused', to, code, actor });
    throw new VotingWeightError(code, message);
  }

  private emit(event: RolloutEvent): void {
    try {
      this.onEvent?.(event);
    } catch {
      // Observability hooks must never change weights or stages.
    }
  }
}
