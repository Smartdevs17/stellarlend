# contracts/governance/reserve_factor

Governance-owned reserve factor with a persistence boundary (issue #1907). The
module used to live under `contracts/admin/reserve_factor` with a second,
duplicated TypeScript copy inside `fuzz/reserve_factor.ts`; both are folded
into this one home:

- Rust domain core and boundary: `src/lib.rs`
  (`cargo` crate `stellarlend-reserve-factor`, `no_std`)
- TypeScript mirror of the same invariants: `index.ts`
- TypeScript tests: `index.test.ts`
- Property/fuzz harness driving the mirror: `fuzz/reserve_factor.ts`
  (tests in `fuzz/reserve_factor.test.ts`)

## Domain core (pure)

- **Exact conservation**: `protocol_reserve + supplier_yield == accrued_interest`
  for every non-negative interest amount.
- **Supplier-safe rounding**: `protocol_reserve = floor(accrued_interest * factor_bps / 10_000)`.
- **Guardrails**: updates require an admin actor, must not exceed
  `max_factor_bps` (default 5_000 bps), must stay inside `max_step_bps`
  (default 1_000 bps) per change, and must respect `min_update_interval_secs`
  (default 3_600 s). Planning (`plan_update` / `planReserveFactorUpdate`)
  returns the next state; it never mutates the given one.
- **CI bounds**: `ci_validate_config` (Rust) and `validateReserveFactorConfig`
  (TypeScript) reject inconsistent configurations before anything is persisted.

## Persistence boundary

Everything that survives a restart crosses one interface:

```ts
interface ReserveFactorStore {
  loadState(assetId): Promise<ReserveFactorState | undefined>;
  saveState(state): Promise<void>;
  findUpdate(updateId): Promise<ReserveFactorUpdateRecord | undefined>;
  listUpdates(assetId): Promise<ReserveFactorUpdateRecord[]>;
  appendUpdate(record): Promise<void>;
}
```

`ReserveFactorGovernor` is the only writer:

- `initializeReserveFactor` writes the genesis state (version 1) once;
  re-initializing an asset returns the persisted state with
  `alreadyInitialized: true` and journals nothing.
- `applyUpdate` loads the persisted state, plans the next one, then persists
  the new state plus one append-only journal record
  (`fromFactorBps`, `toFactorBps`, `appliedBy`, `resultingVersion`).
  Replaying the same `updateId` with the same target returns the stored record
  and leaves the store unchanged; the same id with a different target fails
  with `UPDATE_CONFLICT` instead of overwriting history.
- `splitAccruedInterest` reloads the factor from the store for every split, so
  a split can never run against a stale cached factor.
- `verifyPersistence` cross-checks the persisted state against the journal:
  versions line up, each record starts where the previous one landed, the head
  matches the stored factor, and a reload reproduces the canonical state.
  A drifted store reports `false` and, in TypeScript, emits
  `reserve_factor.persistence_mismatch`.

The Rust mirror exposes the same boundary as the `ReserveFactorStore` trait
with a bounded, allocation-free `MemoryReserveFactorStore`, and
`ReserveFactorGovernor` over it with the same idempotency and cross-check
semantics.

## Observability

Every outcome reports one event and bumps counters, so logs and metrics
backends can follow the surface without reading storage:

| Event / counter | Meaning |
| --- | --- |
| `reserve_factor.initialized` / `assetsInitialized` | Genesis state persisted for an asset |
| `reserve_factor.update_applied` / `updatesApplied`, `updatesReplayed` | An update crossed the boundary; `replayed: true` marks an idempotent retry |
| `reserve_factor.update_rejected` / `updatesRejected` | Admin, cap, step, cooldown, bounds or unknown-asset rejection, with the typed code |
| `reserve_factor.split` / `splitsComputed` | Interest split taken from the persisted factor |
| `reserve_factor.persistence_mismatch` / `persistenceMismatches` | State and journal disagree; page the governance on-call |

## Validation

```bash
make reserve-factor-check   # clippy + strict TypeScript type-check
make reserve-factor-test    # cargo tests + vitest for both suites
make reserve-factor-docs    # assert the docs files exist
```

Equivalent raw commands:

```bash
cargo test --manifest-path contracts/governance/reserve_factor/Cargo.toml
npx vitest run contracts/governance/reserve_factor/index.test.ts \
  fuzz/reserve_factor.test.ts
```

See `docs/reserve.md` for the protocol-level reserve behaviour this module
implements.
