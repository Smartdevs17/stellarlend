# contracts/params (issue #1760)

`ParameterRegistry` replaces scattered `Map<address, (i128, i128, ...)>` values
with one typed, validated value object. It is deliberately storage-agnostic:
contracts persist the whole registry under a single key and wrap mutations in
their own governance checks, which keeps the invariants in one place.

## Invariants

- `0 < collateral_factor_bps <= liquidation_threshold_bps <= 10_000`
- `reserve_factor_bps <= 5_000`
- `borrow_cap == 0` means unlimited; negative caps are rejected
- updates are atomic — an invalid replacement leaves the old entry intact
- frozen (disabled) assets contribute no borrowing power

## Usage

```rust
use stellarlend_params::registry::{AssetParameters, ParameterRegistry};

let mut registry = ParameterRegistry::new();
registry.register(AssetParameters::new(1, 7_500, 8_300, 1_000, 0, 1)?)?;
assert_eq!(registry.borrow_capacity(1, 20_000)?, 15_000);
```

`contracts/pool/src/config.rs` embeds this registry in `PoolConfig`, so a pool
has one typed configuration object instead of per-asset globals.

## Validation

```bash
cargo test --manifest-path contracts/params/Cargo.toml
```

## Timelocked updates

`src/update.rs` adds commit → delay → apply semantics on top of the registry,
closing the gap where a privileged caller could move risk parameters
instantly:

- `UpdateQueue::schedule` dry-runs the payload against the current registry,
  so invalid or hostile updates are rejected at commit time, and enforces a
  delay between 1 hour and 30 days.
- `UpdateQueue::execute` applies the change only inside its execution window
  (`eta ..= eta + 14 days`) and re-validates against the registry as it is
  *now* — if the registry drifted, nothing is mutated and the stale entry is
  discarded.
- Updates left unexecuted past the window expire (`purge_expired`); at most
  one update per asset is pending at a time, and `cancel` withdraws it.

```rust
use stellarlend_params::{AssetParametersUpdate, UpdateQueue, MIN_UPDATE_DELAY_SECS};

let mut queue = UpdateQueue::new();
let pending = queue.schedule(
    &registry, 1, AssetParametersUpdate::collateral_factor(7_000),
    now, MIN_UPDATE_DELAY_SECS,
)?;
// ... after `pending.eta` has passed:
queue.execute(&mut registry, 1, later)?;
```
