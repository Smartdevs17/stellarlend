# Timelock Proposal Migration Runner (#1933)

`contracts/admin/timelock_proposal/index.ts` normalises a timelock proposal
into a typed state machine and migration runner.

## State machine

`PROPOSAL_TRANSITIONS` is the single transition table:

- `queued -> ready -> executed`
- `queued | ready -> cancelled | expired`
- `executed`, `cancelled` and `expired` are terminal

A proposal is created by an authorised proposer with an `eta`, a
`graceSeconds` window and an ordered list of migration steps. An authorised
executor may move it to `ready` at or after `eta`, and may execute it between
`eta` and `eta + graceSeconds` inclusive. Attempts before `eta` fail with
`ETA_NOT_REACHED`; attempts after the grace window move the proposal to
`expired` and fail with `PROPOSAL_EXPIRED`. A proposal executes at most once.

## Migration steps

Every step has a unique id and an `apply` callback. Steps run strictly in the
order supplied and each is recorded in `appliedStepIds` once it succeeds. A
throwing step fails with `STEP_FAILED` and leaves the proposal `ready`; a later
execution retry resumes from the next unapplied step without replaying earlier
ones.

## Observability

Every state transition emits a `transition` event through `onEvent`, each
applied step emits `step_applied`, and refused actions emit `rejected` with
the typed `TimelockProposalErrorCode`. Hook failures are isolated from state
changes.

## Fuzz harness

`fuzz/timelock_proposal.ts` exposes `runTimelockProposalFuzz({ seed, iterations })`
which drives seeded random operation sequences and checks that no proposal
executes before its ETA, executes twice, executes after expiry, or runs steps
out of order.

## Validation

```bash
npx vitest run contracts/admin/timelock_proposal fuzz/timelock_proposal.test.ts
```
