// SPDX-License-Identifier: MIT
/**
 * Reward accrual runbook (Issue #1879).
 *
 * Deterministic off-chain helper for computing and verifying reward accrual
 * against the `reward-accrual` Soroban contract. Mirrors the on-chain
 * formula exactly so operators can replay and audit accruals off-chain.
 */

import { Address, scValToNative } from "@stellar/stellar-sdk";

const SECONDS_PER_YEAR = 365n * 24n * 60n * 60n;
const PRECISION_SCALER = 1_000_000_000_000n; // 10^12

/**
 * Compute the reward accrual for a single account.
 *
 * Formula: balance * rate_bps * elapsed / (SECONDS_PER_YEAR * 10_000)
 *
 * @param balance - Account balance in base units.
 * @param rateBps - Annual reward rate in basis points (max 10,000).
 * @param elapsedSeconds - Seconds since last accrual.
 * @returns Accrued reward amount in base units.
 */
export function computeAccruedReward(
  balance: bigint,
  rateBps: number,
  elapsedSeconds: bigint,
): bigint {
  if (rateBps > 10_000) {
    throw new Error(`Invalid reward rate: ${rateBps} bps (max 10,000)`);
  }
  if (balance < 0n) {
    throw new Error(`Negative balance: ${balance}`);
  }
  if (elapsedSeconds === 0n) {
    return 0n;
  }

  const numerator =
    balance *
    BigInt(rateBps) *
    elapsedSeconds *
    PRECISION_SCALER;

  const denominator = SECONDS_PER_YEAR * 10_000n;

  return numerator / denominator;
}

/**
 * Batch compute rewards for multiple accounts.
 *
 * @param entries - Array of { account, balance, rateBps, lastAccruedAt, now }.
 * @returns Array of { account, accruedReward } or error messages.
 */
export function batchComputeRewards(
  entries: Array<{
    account: string;
    balance: bigint;
    rateBps: number;
    lastAccruedAt: bigint;
    now: bigint;
  }>,
): Array<{ account: string; accruedReward: bigint } | { account: string; error: string }> {
  return entries.map(({ account, balance, rateBps, lastAccruedAt, now }) => {
    const elapsed = now > lastAccruedAt ? now - lastAccruedAt : 0n;
    try {
      const accrued = computeAccruedReward(balance, rateBps, elapsed);
      return { account, accruedReward: accrued };
    } catch (err) {
      return { account, error: err instanceof Error ? err.message : String(err) };
    }
  });
}

/**
 * Verify an on-chain reward accrual event against off-chain computation.
 *
 * @param event - Parsed REWARD_ACCRUED event from the contract.
 * @param balance - Account balance at accrual time.
 * @param rateBps - Annual reward rate in basis points.
 * @param lastAccruedAt - Last accrual timestamp.
 * @param now - Current ledger timestamp.
 * @returns True if the on-chain amount matches the off-chain computation.
 */
export function verifyAccrualEvent(
  event: { account: string; amount: bigint; timestamp: bigint },
  balance: bigint,
  rateBps: number,
  lastAccruedAt: bigint,
  now: bigint,
): boolean {
  const expected = computeAccruedReward(
    balance,
    rateBps,
    now > lastAccruedAt ? now - lastAccruedAt : 0n,
  );
  return event.amount === expected;
}

/**
 * Parse a Stellar Address from an ScVal or string.
 */
export function parseAddress(value: string | Address): Address {
  return value instanceof Address ? value : Address.fromString(value);
}
