# Collateral haircut review (#1884)

A collateral haircut change only takes effect after people other than the
proposer approve it.

- **Rules:** `contracts/rate_model/collateral_haircut.ts` (`HaircutReviewBook`)
- **Job:** `workers/src/jobs/collateral_haircut/index.ts` (`runCollateralHaircutReview`)

## Review rules

```
pending -> approved -> applied
pending -> rejected | expired
approved -> expired
```

| Rule | Default |
| --- | --- |
| Approvals to **raise** a haircut (the conservative direction) | 1 |
| Approvals to **lower** a haircut (adds borrowing power) | 2 |
| Extra approval when the move is at least `largeChangeBps` | +1 at 1000 bps |
| Review and apply window (`ttlSeconds`) | 3 days |

Other rules:

- Proposers cannot review their own change (`SELF_REVIEW`).
- Only listed reviewers can act (`UNAUTHORIZED_REVIEWER`).
- Each reviewer counts once (`ALREADY_REVIEWED`).
- A rejection needs a reason, and it records who rejected and why.
- A proposal needs a rationale of at least 10 characters.
- Haircuts must be in `0..=9000` bps, the same bound as
  `contracts/oracle/collateral_haircut`.
- An asset can have only one open proposal.
- A proposal is refused at creation if there are not enough reviewers, other
  than the proposer, to approve it.
- `apply` checks the live haircut against the value reviewers saw.
  If it differs, the change is refused with `STALE_BASELINE`.

## Job

Each tick does three things:

1. `expireDue(now)`: proposals past their window move to `expired`, and the
   proposer is notified.
2. For each approved proposal, `HaircutStore.compareAndSet(asset, fromBps, toBps)`
   runs first, then `apply`.
   - If the live value moved, the proposal stays `approved` and a `stale`
     notice goes out so a human can decide.
   - If the store fails, the error is recorded and the next tick retries.
3. For each pending proposal, a `review_requested` notice goes out listing the
   reviewers who still need to act. Its key is
   `<id>:review:<approvalCount>`, so notifiers can deduplicate reminders.

A notifier failure is logged and counted. It never blocks an apply.

## Observability

- Review book: `onEvent` receives `proposed`, `approval_recorded`,
  `transition` and `rejected_action` events. A failing hook never changes an
  outcome.
- Job counters: `collateral_haircut.applied{asset}`, `.expired{asset}`,
  `.stale_baseline{asset}`, `.failed{code}`, `.notice{kind}`,
  `.notice_failed{kind}`.
- Job gauge: `collateral_haircut.pending`.

## Validation

```bash
npx vitest run --globals contracts/rate_model/collateral_haircut.test.ts workers/src/jobs/collateral_haircut
```
