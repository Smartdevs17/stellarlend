# Oracle TWAP Window (#1913)

Normalised piecewise-constant integer TWAP evaluation divided into three
reviewable stages in `backend/src/lib/oracle_TWAP_window/index.ts`, with
flashloan spot-deviation enforcement in `contracts/flashloan/oracle_TWAP_window.ts`.

## Stages

1. `normalizeTwapWindowPolicy`: validates `windowSeconds`, `minObservations`,
   `maxStalenessSeconds`, and `maxDeviationBps`.
2. `sliceTwapWindowObservations`: enforces monotonic non-future observations
   and separates the pre-window anchor from active window points.
3. `computeTwapWindow`: computes integer `bigint` TWAP, enforces observation
   and freshness minimums, scores spot deviation, and emits structured metrics.

## Validation

```bash
npx vitest run backend/src/lib/oracle_TWAP_window contracts/flashloan/oracle_TWAP_window.test.ts
```
