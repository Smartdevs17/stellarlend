# Incentive emission job (#1912)

Accrues incentive emission for every active schedule, using one clock.

- **Emission maths:** `contracts/migration/incentive_emission.ts`. This is the
  only place that computes emission, caps it at the budget, and migrates legacy
  millisecond schedules into seconds.
- **Clock:** `EmissionClock` is `Pick<Clock, 'nowSeconds'>` from
  `backend/src/lib/clock.ts`, so it always returns whole Unix seconds.
  `readClock` rejects any reading that isn't whole seconds, such as
  milliseconds or `NaN`. Tests and replays use `manualClock(seconds)`.
- **Job:** `runIncentiveEmission(store, sink, { clock, logger, metrics })`.

```ts
const report = await runIncentiveEmission(store, sink, { clock: systemClock, logger, metrics });
```

## Behaviour

| Situation | Result |
| --- | --- |
| Normal tick | The clock is read **once**. Every schedule accrues up to that second. |
| Budget spent or schedule ended | `exhausted` is set on save, and the schedule drops out of `loadActive`. |
| Schedule not started yet | No-op: no write and no event. |
| Clock earlier than the last accrual | `CLOCK_REGRESSION` for that schedule only. The rest of the batch continues. |
| Another worker advanced the state | The compare-and-set fails, the conflict is counted, and nothing is published. |
| Sink down | The event stays in the outbox and is retried in order on the next tick. |
| Store down | The tick rejects and `incentive_emission.source_error` is incremented. |

State and its emission event are saved together in one compare-and-set.
Events are then published from the outbox and marked as published. Event ids
are `${scheduleId}:${from}`, so the sink can deduplicate replays.

## Observability

Counters: `incentive_emission.tick{outcome}`, `.failed{schedule,code}`,
`.conflict{schedule}`, `.publish_failed{schedule}`, `.source_error`,
`.outbox_error`.
Histogram: `incentive_emission.emitted{schedule}`.

Every tick logs `Incentive emission tick complete` with the report counts.
Failures log their schedule id and error code.

## Migrating legacy schedules

```ts
const { schedule, state, convertedFromMillis } = migrateLegacySchedule(row);
```

Timestamps above `MAX_SECONDS_TIMESTAMP` are treated as milliseconds and
floored to seconds. A missing `cap` becomes `rate × duration`. `lastRun` is
clamped into the schedule window. A `distributed` amount above the budget is
rejected.

## Validation

```bash
npx vitest run --globals contracts/migration/incentive_emission.test.ts workers/src/jobs/incentive_emission
# or, from workers/: npx jest src/jobs/incentive_emission
```
