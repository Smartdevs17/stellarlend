# Volatility Bucket with Mock-Friendly Bindings (#1916)

`contracts/migration/volatility_bucket/index.ts` is the rewritten volatility
bucket module. It keeps the legacy bucket/haircut semantics shared by
`backend/src/services/risk.ts` and `contracts/risk/src/haircut.rs` while
moving storage, sample sourcing, clock and admin checks behind explicit
bindings so migrations and tests do not need live RPC or a database.
`ops/runbooks/volatility_bucket.ts` is the operator entry point over the same
service.

## Legacy parity

| Bucket    | Default haircut (bps) |
| --------- | --------------------- |
| `LOW`     | `500`                 |
| `MEDIUM`  | `1_500`               |
| `HIGH`    | `3_000`               |
| `EXTREME` | `5_000`               |

- Asset symbols are trimmed and upper-cased (`normalizeAssetSymbol(' usdc ')`
  -> `USDC`), matching the legacy `RiskService` lookup. Symbols must match
  `/^[A-Za-z0-9:_.-]{1,128}$/`.
- Unknown assets fail safe to `EXTREME` (`5_000` bps): `getHaircutBps` and
  `applyHaircut` return the EXTREME haircut for assets with no stored profile.
- Bucket parsing is case-insensitive so legacy rows stored as `low`,
  `Medium`, or `Extreme` migrate without rewriting in place; persisted
  profiles use canonical upper-case enum values.
- `applyHaircutToValue(rawValue, haircutBps)` matches the legacy floor formula
  `rawValue * (10_000 - haircutBps) / 10_000` using `bigint`. Negative raw
  amounts throw `INVALID_AMOUNT`; haircuts must be integers in `[0, 10_000]`.
- A profile may carry `customHaircutBps` (validated `0..10_000`), which
  overrides the bucket default for haircut/liquidation math. Refreshing a
  profile preserves an existing custom haircut.

## Sample classification

A profile refresh evaluates an ordered window of `{ timestamp, price }`
samples:

- `timestamp` is a non-negative safe integer in seconds and must be strictly
  increasing (`NON_MONOTONIC_SAMPLES` otherwise).
- `price` is a positive base-10 integer encoded as a string; parsing and step
  math use `bigint` so large prices do not lose precision.
- Step return is `floor(|price_i - price_{i-1}| * 10_000 / price_{i-1})`.
  `VolatilityStats.maxAbsReturnBps` is the worst (maximum) step return and
  `meanAbsReturnBps` is the floor of the average. Values are capped at
  `Number.MAX_SAFE_INTEGER`.
- Default thresholds are `lowMaxBps: 100`, `mediumMaxBps: 500`,
  `highMaxBps: 1_500` and must be non-negative integers in strictly ascending
  order. Boundaries are inclusive: `<= low` is `LOW`, `<= medium` is
  `MEDIUM`, `<= high` is `HIGH`, anything larger is `EXTREME`.
- Defaults: `minSamples: 2`, `maxSamples: 256` (configured maximum `10_000`),
  `maxSampleAgeSeconds: 3_600`. The sample count is checked before looping so
  oversized inputs fail fast with `TOO_MANY_SAMPLES`. Sample timestamps after
  `nowSeconds` fail with `FUTURE_SAMPLES`; a latest sample older than
  `maxSampleAgeSeconds` fails with `STALE_SAMPLES`.

Pure helpers `computeVolatilityStats`, `classifyVolatility`,
`evaluateVolatilityWindow`, `normalizeVolatilityThresholds`,
`normalizeAssetSymbol`, `parseVolatilityBucket`, `normalizeCustomHaircutBps`,
`resolveHaircutBps` and `applyHaircutToValue` are exported for callers that
only need deterministic math without a service.

## Mock-friendly bindings

`VolatilityBucketService(config, bindings)` never opens a network or database
connection itself:

```ts
import {
  VolatilityBucketService,
  createMockVolatilityBucketBindings,
} from "./contracts/migration/volatility_bucket/index";

const bindings = createMockVolatilityBucketBindings({
  adminActors: ["ops"],
  nowSeconds: () => 1_000,
  samples: {
    USDC: [
      { timestamp: 900, price: "100" },
      { timestamp: 950, price: "105" },
      { timestamp: 1_000, price: "100" },
    ],
  },
});

const service = new VolatilityBucketService(
  { thresholds: { lowMaxBps: 100, mediumMaxBps: 500, highMaxBps: 1_500 } },
  bindings,
);

await service.refreshAsset(" usdc ", "ops");
await service.getHaircutBps("USDC"); // 1500 (MEDIUM)
await service.applyHaircut("USDC", 1_000n); // 850n
```

Bindings:

- `store?: VolatilityProfileStore` — `get`, `set`, optional `list` (sync or
  async). Defaults to `InMemoryVolatilityProfileStore`. Stored records are
  normalized, frozen and validated on read; corrupt or throwing stores become
  `STORE_FAILED`.
- `sampleSource?: VolatilitySampleSource` — `fetchSamples(asset, limit)`.
  Optional; refresh without one fails with `NO_SAMPLE_SOURCE`.
  `MockVolatilitySampleSource` supports `setSamples(asset, samples)` and
  `failNext(asset | '*', times)` for deterministic failure injection.
- `nowSeconds?: () => number` — Unix seconds; must return a non-negative safe
  integer or operations fail with `INVALID_CONFIG`.
- `isAdmin?: (actor) => boolean` — defaults to **deny all** and fails closed if
  the predicate throws. Wire it explicitly; `createMockVolatilityBucketBindings`
  defaults to `adminActors: ['admin']`.
- `onEvent?: (event) => void` — structured observability hook; exceptions are
  isolated from state changes.

## Service operations

All mutations require an authorized admin actor via `isAdmin`:

- `configureAsset(asset, bucket, { actor, customHaircutBps? })` — validates and
  stores a manual profile (`source: 'manual'`).
- `migrateLegacyProfiles(profiles, actor)` — accepts
  `{ assetSymbol, bucket, customHaircutBps? }` rows, normalizes assets and
  mixed-case buckets, and validates the entire batch (including duplicate
  normalized assets) before writing any record. Writes then proceed
  sequentially; a store failure mid-batch rejects with `STORE_FAILED` after
  prior records were written. Persisted profiles use `source: 'migrated'`.
- `refreshAsset(asset, actor)` — fetches samples, evaluates the window under
  the service config/clock, and persists only when the bucket changed or no
  profile exists. Existing custom haircuts are preserved. Returns
  `{ asset, changed, previousBucket, bucket, stats, profile }`.
- Read paths: `getProfile(asset)`, `listProfiles()`, `getHaircutBps(asset)`,
  `applyHaircut(asset, rawValue)` and `evaluateSamples(samples)`.
- `getConfig()` returns the frozen resolved config; `getMetrics()` returns
  `configured`, `migrated`, `refreshed`, `updated`, `unchanged` and `rejected`.

## Observability hooks

`VolatilityBucketEvent` is a structured union:

- `profile_configured` (`asset`, `bucket`, `haircutBps`, `actor`, `at`)
- `profiles_migrated` (one event per migrated asset)
- `bucket_updated` (`previousBucket`, `bucket`, `stats`, `actor`, `at`)
- `bucket_unchanged` (`bucket`, `stats`, `actor`, `at`)
- `rejected` (`operation`, optional `asset`/`actor`, `code`, `message`, `at`)

Wire `onEvent` to logs/metrics/traces. Alert on `rejected` with
`STORE_FAILED`, `SAMPLE_SOURCE_FAILED`, `STALE_SAMPLES`/`FUTURE_SAMPLES`,
`NON_MONOTONIC_SAMPLES`, or repeated `UNAUTHORIZED` attempts. A
`bucket_updated` to `EXTREME` is the key risk signal to page on; rising
`rejected` with `INVALID_LEGACY_PROFILE` means a migration batch needs fixing
before retry.

## Operator runbook

`ops/runbooks/volatility_bucket.ts` exposes `VolatilityBucketRunbook` /
`createVolatilityBucketRunbook({ actor, config?, bindings?, service? })` and
re-exports the module's constants, helpers and mock bindings.

1. **Inspect.** `status(asset)` / `statusAll(assets)` show the stored profile
   and effective haircut (unknown assets show `5000`); `listProfiles()` lists
   stored profiles.
2. **Preview a window.** `preview(asset, samples)` runs the same validation,
   stats and threshold math as a refresh without persisting anything. Use it
   to sanity-check a legacy export or a sample feed before writing.
3. **Set or migrate.** `setBucket(asset, bucket, customHaircutBps?)` writes a
   manual profile. `migrateLegacy(profiles)` validates the full batch first,
   then writes `source: 'migrated'` profiles; normalization is idempotent, so
   re-running the same export overwrites with identical values.
4. **Refresh from samples.** `refresh(asset)` or `refreshAll(assets)` fetches
   through the configured source, classifies the window and updates only
   changed buckets while keeping custom haircuts. `refreshAll` runs
   sequentially to avoid bursting the sample source.
5. **Rollback.** To revert an asset, call `setBucket(asset, previousBucket)`
   (and the previous `customHaircutBps` if one existed) using the
   `previousBucket` recorded in the `bucket_updated` event or audit log.
   Migration writes only full validated profiles, so restoring the previous
   profile row is sufficient.

Runbook mutations still flow through the service `isAdmin` predicate; read-only
`status`/`preview` remain available without mutation rights.

## Failure modes

| Code                                        | Meaning / response                                                         |
| ------------------------------------------- | -------------------------------------------------------------------------- |
| `INVALID_ASSET` / `INVALID_BUCKET`          | Malformed symbol or bucket value; fix input                                |
| `INVALID_HAIRCUT` / `INVALID_AMOUNT`        | Haircut outside `0..10_000` or negative/non-bigint raw amount              |
| `INVALID_CONFIG` / `INVALID_THRESHOLDS`     | Bad service config/binding/clock or non-ascending thresholds               |
| `INVALID_SAMPLES`                           | Malformed sample object, timestamp or price string                         |
| `INSUFFICIENT_SAMPLES` / `TOO_MANY_SAMPLES` | Window outside configured sample bounds                                    |
| `NON_MONOTONIC_SAMPLES`                     | Duplicate or decreasing timestamps; feed is out of order                   |
| `STALE_SAMPLES` / `FUTURE_SAMPLES`          | Latest sample too old or a timestamp is after `nowSeconds`                 |
| `NO_SAMPLE_SOURCE`                          | `refreshAsset` called without a `sampleSource` binding                     |
| `SAMPLE_SOURCE_FAILED`                      | `fetchSamples` rejected or returned non-array samples; check source logs   |
| `UNAUTHORIZED`                              | Actor is not approved by `isAdmin` (or it threw)                           |
| `STORE_FAILED`                              | Profile store read/write/list threw or returned a corrupt record           |
| `INVALID_LEGACY_PROFILE`                    | Legacy batch malformed, duplicate normalized asset, invalid bucket/haircut |

Rejected operations increment `metrics.rejected` and emit a `rejected` event
with the typed `code`; failed refresh/migration/configure calls do not mutate
the stored profile.

## Validation

```bash
npx --yes vitest@1.6.1 run contracts/migration/volatility_bucket/index.test.ts
npx --yes -p typescript@5.4.5 tsc --noEmit --strict --noUncheckedIndexedAccess --noImplicitReturns --noFallthroughCasesInSwitch --target ES2022 --module ESNext --moduleResolution bundler --skipLibCheck \
  contracts/migration/volatility_bucket/index.ts \
  ops/runbooks/volatility_bucket.ts \
  contracts/migration/volatility_bucket/index.test.ts
```
