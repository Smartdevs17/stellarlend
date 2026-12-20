# APY Decomposition with Scheduled Retries (#1905)

`contracts/admin/APY_decomposition/index.ts` owns the supplier/borrower APY
decomposition and the bounded retry scheduler. `contracts/governance/APY_decomposition.ts`
is the governance-actor binding over the same service. There is one
implementation of the math and retry state machine; the governance wrapper only
adds explicit actor authorization and governance-scoped events.

## Decomposition model

Every rate is an integer number of basis points (`1 bps = 0.01%`, denominator
`10_000`). The pure `decomposeApy(input, computedAtMs)` function:

| Value                 | Formula                                               |
| --------------------- | ----------------------------------------------------- |
| `grossInterestBps`    | `floor(borrowApyBps * utilizationBps / 10_000)`       |
| `reserveShareBps`     | `floor(grossInterestBps * reserveFactorBps / 10_000)` |
| `supplierInterestBps` | `grossInterestBps - reserveShareBps`                  |
| `totalApyBps`         | `supplierInterestBps + supplyIncentiveApyBps`         |
| `netCostBps`          | `borrowApyBps - borrowIncentiveApyBps`                |

`components` is the additive supplier breakdown and always sums to
`supply.totalApyBps`:

1. `borrow_interest_at_utilization`: `+grossInterestBps`
2. `reserve_factor_deduction`: `-reserveShareBps` (`0` rather than `-0` when zero)
3. `supply_incentives`: `+supplyIncentiveApyBps`

Inputs are validated before any arithmetic: `pool`/`asset` must match
`/^[A-Za-z0-9:_.-]{1,128}$/`, `borrowApyBps` and the optional incentives are
integers in `[0, MAX_APY_BPS]` (`1_000_000`), and `utilizationBps` /
`reserveFactorBps` are integers in `[0, 10_000]`. Missing incentives default
to `0`. The normalized input, supply/borrow breakdowns, snapshot and each
component entry are frozen with `Object.freeze`. `computedAtMs` must be a
non-negative safe integer.

## Retry scheduler

`ApyDecompositionService` accepts a partial `ApyRetryPolicy` (merged over
`DEFAULT_APY_RETRY_POLICY`):

```ts
{
  maxAttempts: 5,
  initialDelayMs: 1_000,
  maxDelayMs: 60_000,
  multiplier: 2,
  jitterRatio: 0, // 0..1; symmetric spread around the exponential base
}
```

`computeRetryDelayMs(policy, failedAttempts, random)` computes
`floor(initialDelayMs * multiplier ** (failedAttempts - 1))`, caps it at
`maxDelayMs`, then applies symmetric jitter when `jitterRatio > 0`. Invalid
policies, non-integer attempt counters, negative delays, `maxDelayMs <
initialDelayMs`, a multiplier below `1`, or a jitter ratio outside `[0, 1]`
throw `INVALID_POLICY`.

Job lifecycle (`enqueue({ pool, asset, input? })`):

- A pinned `input` is used as-is after its `pool`/`asset` identity is checked
  against the target. Without a pinned input, `loadInput(pool, asset)` is
  called on **every attempt** so retries observe fresh market state.
- Active jobs for the same `${pool}:${asset}` key are deduplicated and share
  one promise; enqueueing after a terminal state starts a fresh run.
- Plain exceptions from `loadInput` become `LOAD_FAILED`; plain exceptions from
  `publish` become `PUBLISH_FAILED`. Only those two codes are retryable.
  Validation errors, missing bindings (`NO_INPUT_SOURCE`, `NO_PUBLISHER`),
  identity mismatches, clock errors and typed non-retryable errors fail
  immediately without scheduling timers.
- A retryable failure schedules the next attempt through the injectable
  `schedule(callback, delayMs)` binding (default `setTimeout`/`clearTimeout`),
  records `nextAttemptAtMs`, and increments `retriesScheduled`. Once
  `maxAttempts` is reached, the job rejects with `ATTEMPTS_EXHAUSTED` whose
  `cause` is the last failure.
- `cancel(pool, asset)` marks the job cancelled, cancels any pending timer and
  rejects the job promise with `CANCELLED`. A timer callback that fires later
  is ignored; a publication already in flight resolves into a no-op, so a
  cancelled job never reports success.
- `shutdown()` cancels every active job. Terminal jobs are retained for
  inspection up to `MAX_TRACKED_JOBS` (256), pruning the oldest terminal job
  before adding another.

## Mock-friendly bindings

All I/O and time dependencies are injected, so tests and local runs need no
real market source, publisher or timers:

```ts
import {
  ApyDecompositionService,
  type ApyDecompositionEvent,
} from "./contracts/admin/APY_decomposition/index";

const timers: Array<{ run: () => void; delayMs: number }> = [];
const events: ApyDecompositionEvent[] = [];

const service = new ApyDecompositionService(
  { maxAttempts: 3, initialDelayMs: 100, maxDelayMs: 1_000 },
  {
    loadInput: async (pool, asset) => mockOracle.read(pool, asset),
    publish: async (snapshot) => mockPublisher.write(snapshot),
    nowMs: () => fakeClock.now(),
    schedule: (callback, delayMs) => {
      const timer = { run: callback, delayMs };
      timers.push(timer);
      return () => {
        timer.run = () => {};
      };
    },
    random: () => 0.5,
    onEvent: (event) => events.push(event),
  },
);

await service.enqueue({ pool: "pool-usdc", asset: "USDC" });
```

`nowMs` must return a non-negative safe integer; a throwing or invalid clock
produces `INVALID_CLOCK`. Binding exceptions from `onEvent` are caught and
ignored so a broken log/metric sink cannot change job state. The same holds
for governance `onEvent` and a throwing `isGovernanceActor` predicate (which
fails closed as `UNAUTHORIZED`).

## Governance binding

`createGovernanceApyDecomposition({ policy?, bindings?, governanceActors?,
isGovernanceActor?, nowMs?, onEvent? })` (or `new GovernanceApyDecompositionController`)
requires an explicit actor for `requestDecomposition`, `requestBatch`, `cancel`,
`getJob`, `listJobs` and `getMetrics`. An empty/omitted allow-list and no
predicate denies everyone; a predicate is authoritative when supplied. Each
`requestDecomposition(actor, pool, asset, input?)` forwards to the service,
which owns retries and deduplication. `requestBatch` normalizes and validates
every target (including pinned input identities) before enqueueing any job, so
a malformed batch never partially starts work. Unauthorized calls throw
`UNAUTHORIZED` without touching the queue.

## Observability hooks

`ApyDecompositionEvent` is a structured union:

- `attempt_started`, `attempt_failed` (`code`, `retryable`, `willRetry`),
  `retry_scheduled` (`delayMs`, `nextAttemptAtMs`), `published` (component
  totals), `retry_exhausted` (`attempts`, final `code`) and `cancelled`.
- `rejected` for invalid `enqueue`/`cancel` calls before a job starts.

`service.getMetrics()` returns frozen counters: `runs`, `deduplicated`,
`attempts`, `published`, `failed` (terminal non-retryable or scheduling
failures), `exhausted` (bounded retry exhaustion), `retriesScheduled`,
`cancelled` and `activeJobs`. Wire `onEvent` to logs/metrics/traces and alert
on `retry_exhausted`, rising `exhausted`, or `rejected` with
`INVALID_INPUT`/`INVALID_CLOCK`.

## Failure modes

| Code                               | Retryable | Meaning / response                                                      |
| ---------------------------------- | --------- | ----------------------------------------------------------------------- |
| `INVALID_INPUT`                    | No        | Input or normalized snapshot failed validation                          |
| `INVALID_TARGET`                   | No        | Target malformed or pinned input belongs to another pool/asset          |
| `INVALID_POLICY`                   | No        | Retry policy or attempt counter invalid                                 |
| `INVALID_CLOCK`                    | No        | `nowMs` threw or returned a non-safe/non-negative value                 |
| `NO_INPUT_SOURCE` / `NO_PUBLISHER` | No        | Required binding was not wired                                          |
| `LOAD_FAILED`                      | Yes       | `loadInput` rejected or returned unusable data                          |
| `PUBLISH_FAILED`                   | Yes       | `publish` rejected                                                      |
| `RETRY_SCHEDULE_FAILED`            | No        | Injected scheduler threw while arming a retry                           |
| `ATTEMPTS_EXHAUSTED`               | No        | `maxAttempts` retryable failures occurred; `cause` holds the last error |
| `CANCELLED`                        | No        | Operator or governance actor cancelled the job                          |
| `UNAUTHORIZED`                     | No        | Caller is not an authorized governance actor                            |
| `UNEXPECTED_FAILURE`               | No        | Fallback wrapper for unexpected non-typed failures                      |

## Validation

```bash
npx --yes vitest@1.6.1 run contracts/admin/APY_decomposition/index.test.ts
npx --yes -p typescript@5.4.5 tsc --noEmit --strict --noUncheckedIndexedAccess --noImplicitReturns --noFallthroughCasesInSwitch --target ES2022 --module ESNext --moduleResolution bundler --skipLibCheck \
  contracts/admin/APY_decomposition/index.ts \
  contracts/governance/APY_decomposition.ts \
  contracts/admin/APY_decomposition/index.test.ts
```
