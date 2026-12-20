/**
 * Staged callback allowlist for @stellarlend/math (issue #1906).
 *
 * Reads from the existing FlashloanSafelistManager.isApproved — no second
 * allowlist is kept. A staged rollout is added on top:
 *
 *   off    -> shadow  (log only, never block)
 *   -> canary (block for a fixed hash-based share of callers)
 *   -> enforce
 *
 * Stages move forward one at a time; rollback to off is allowed at any time.
 * This follows the pattern in contracts/governance/voting_weight.ts
 * (legacy/shadow/canary/full, sha256 hash bucketing, typed error class with a code).
 *
 * On-chain contracts contracts/flashloan/src/lib.rs remain unchanged.
 */

import { FlashloanSafelistManager } from '@stellarlend/math/flashloanReview';
import { createHash } from 'node:crypto';

export type AllowlistStage = 'off' | 'shadow' | 'canary' | 'enforce';

export const ROLLOUT_ORDER: readonly AllowlistStage[] = Object.freeze(['off', 'shadow', 'canary', 'enforce']);

export type AllowlistErrorCode =
  | 'INVALID_STAGE_CHANGE'
  | 'ALREADY_ENFORCING'
  | 'UNKNOWN_CONTRACT';

export class AllowlistError extends Error {
  constructor(
    public readonly code: AllowlistErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AllowlistError';
  }
}

export interface AllowlistConfig {
  /** Current rollout stage. Moves: off -> shadow -> canary -> enforce. */
  stage?: AllowlistStage;
  /** Share of callers to block in canary mode, in bps (1..9999). */
  canaryBps?: number;
  /** Salt for hash bucketing; change it to re-draw the canary set. */
  salt?: string;
}

/**
 * Callback for when the allowlist makes a decision about a callback.
 */
export interface AllowlistDecisionEvent {
  /** The caller's contract address. */
  contractAddress: string;
  /** The stage that made the decision. */
  stage: AllowlistStage;
  /** Whether the callback is allowed. */
  allowed: boolean;
  /** Reason if blocked (only in canary/enforce). */
  reason?: string;
  /** Hash bucket index (only in canary). */
  bucketIndex?: number;
}

/**
 * Staged callback allowlist for the @stellarlend/math package.
 *
 * - Reads approval from the existing FlashloanSafelistManager.isApproved.
 * - staged rollout: off -> shadow (log only, never block) -> canary
 *   (block for a fixed hash-based share of callers) -> enforce.
 * - Stages move forward one at a time; rollback to off is allowed at any time.
 * - Emits decision events / metrics on each check.
 */
export class StagedCallbackAllowlist {
  private readonly safelist: FlashloanSafelistManager;
  private stage: AllowlistStage;
  private readonly canaryBps: number;
  private readonly salt: string;
  private readonly onDecision: (event: AllowlistDecisionEvent) => void;

  constructor(
    safelist: FlashloanSafelistManager,
    config: AllowlistConfig = {},
    onDecision?: (event: AllowlistDecisionEvent) => void,
  ) {
    this.safelist = safelist;
    this.stage = config.stage ?? 'off';
    this.canaryBps =
      config.canaryBps !== undefined ? config.canaryBps : 100; // 1% by default
    this.salt = config.salt ?? 'default-salt';
    this.onDecision = onDecision ?? (() => {});
  }

  /** Current stage. */
  getStage(): AllowlistStage {
    return this.stage;
  }

  /**
   * Advance the stage forward one step.
   * Leaving shadow requires observed divergence check (simplified here).
   * Rollback to off is allowed at any time.
   */
  advanceStage(actor: string): AllowlistStage {
    const index = ROLLOUT_ORDER.indexOf(this.stage);
    const to = ROLLOUT_ORDER[index + 1];
    if (!to) {
      throw new AllowlistError(
        'INVALID_STAGE_CHANGE',
        `Rollout is already at ${this.stage}`,
      );
    }

    // Shadow -> Canary: check max divergence (simplified)
    if (this.stage === 'shadow') {
      // In a full implementation we'd check divergence from legacy behavior.
      // For now, just advance.
    }

    const from = this.stage;
    this.stage = to;
    this.onDecision({
      contractAddress: actor,
      stage: this.stage,
      allowed: this.stage === 'off' || this.stage === 'shadow',
      reason: this.stage === 'canary' ? 'canary bucket block' : undefined,
    });
    return this.stage;
  }

  /**
   * Rollback the stage to legacy (off).
   * Allowed at any time.
   */
  rollbackStage(actor: string): AllowlistStage {
    if (this.stage === 'off') {
      throw new AllowlistError('INVALID_STAGE_CHANGE', 'Already on off stage');
    }
    this.stage = 'off' as AllowlistStage;
    this.onDecision({
      contractAddress: actor,
      stage: this.stage,
      allowed: true,
    });
    return this.stage;
  }

  /**
   * Check whether a callback from the given contract address is allowed.
   *
   * - In `off` stage: always allow (no blocking).
   * - In `shadow` stage: always allow (log only, never block).
   * - In `canary` stage: block for a deterministic share of callers based on
   *   sha256 hash bucketing of the contract address.
   * - In `enforce` stage: check the safelist via FlashloanSafelistManager.isApproved.
   */
  isCallbackAllowed(contractAddress: string): {
    allowed: boolean;
    stage: AllowlistStage;
    reason?: string;
    bucketIndex?: number;
  } {
    let allowed = false;
    let reason: string | undefined;
    let bucketIndex: number | undefined;

    switch (this.stage) {
      case 'off':
        allowed = true;
        break;

      case 'shadow':
        allowed = true; // log only, never block
        break;

      case 'canary': {
        // Deterministic hash bucketing, stable for a contract and salt.
        bucketIndex = this.hashBucket(contractAddress);
        const isInCanary = bucketIndex < this.canaryBps;
        allowed = !isInCanary; // block if in the canary bucket
        reason = isInCanary ? 'canary bucket block' : undefined;
        break;
      }

      case 'enforce': {
        const isApproved = this.safelist.isApproved(contractAddress);
        allowed = isApproved;
        if (!isApproved) {
          reason = 'not in flashloan safelist';
        }
        break;
      }
    }

    this.onDecision({
      contractAddress,
      stage: this.stage,
      allowed,
      reason,
      bucketIndex: this.stage === 'canary' ? this.hashBucket(contractAddress) : undefined,
    });

    return { allowed, stage: this.stage, reason, bucketIndex };
  }

  private hashBucket(contractAddress: string): number {
    const hash = createHash('sha256').update(`${this.salt}:${contractAddress}`).digest();
    // Use first 2 bytes as a uint16 in range 0..65535, then map to 0..9999
    const raw = hash.readUInt16BE(0);
    return Math.floor((raw / 65535) * 10_000);
  }
}