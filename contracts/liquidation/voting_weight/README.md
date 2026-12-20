# Voting weight with staged rollout (#1886)

- **Weight and rollout:** `contracts/governance/voting_weight.ts`
- **Liquidation exclusion:** `contracts/liquidation/voting_weight/index.ts`

## Weight

- **Legacy weight:** one vote per staked token.
- **Boosted weight:** `staked × (1 + (maxBoost − 1) × min(remainingLock, maxLockSeconds) / maxLockSeconds)`,
  floored. It is never below legacy weight. `maxBoostBps` must be in
  `10000..=100000`, that is 1x to 10x.

## Staged rollout (`VotingWeightRollout`)

```
legacy -> shadow -> canary -> full     advance(actor): one step at a time
any    -> legacy                       rollback(actor)
```

| Stage | Weight used | Notes |
| --- | --- | --- |
| `legacy` | legacy | |
| `shadow` | legacy | Boosted weight is computed alongside. Each voter's divergence is emitted. |
| `canary` | boosted for `canaryBps` of voters, legacy for the rest | Bucketing is deterministic: `sha256(salt:voter)`. |
| `full` | boosted | |

**Safety rules**

- `advance` out of `shadow` is refused with `DIVERGENCE_TOO_HIGH` if any
  observed voter diverged by more than `maxDivergenceBps`. Re-entering `shadow`
  resets the observation.
- `openProposal(id)` pins the live stage to the proposal.
  `weightFor(id, …)` always uses that pinned stage, so advancing or rolling
  back never changes the weights of a vote already in progress.
- `weightFor` on a proposal that was never opened fails with
  `UNKNOWN_PROPOSAL`.

## Liquidation exclusion

Staked tokens pledged to a position with health factor below 1.0
(`healthFactorBps < 10000`) are about to be seized. A borrower could
otherwise use that voting power to block a parameter change that would
liquidate them.

`liquidationAwareWeight(rollout, proposalId, balance, positions, now)` handles
this:

1. It removes those pledges from the staked balance. Pledges larger than the
   stake are clamped, so weight never goes negative.
2. It then applies the proposal's pinned rollout stage.
3. It returns the weight together with `excluded`.

## Observability

- `onEvent` receives `stage_changed`, `stage_change_refused` (with its error
  code and actor) and `divergence` (per voter, in shadow).
- `voting_weight.liquidation_excluded{proposal}` counts weights that had
  collateral removed.
- A failing hook or metrics sink never changes a weight or a stage.

## Validation

```bash
npx vitest run contracts/governance/voting_weight.test.ts contracts/liquidation/voting_weight
```
