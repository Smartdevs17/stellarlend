# ADR-0002: Auction Collateral Haircut Bounds and Monotonicity

- **Status:** Accepted
- **Date:** 2026-12-19
- **Authors:** StellarLend Contributors
- **Deciders:** Smartdevs Core Team
- **Consulted:** Architecture Working Group
- **Informed:** All Contributors

## Context and Problem Statement
Liquidation auctions in StellarLend discount collateral using a haircut (`effective_haircut_bps`) before sizing bids and protocol reserves. Without hard bounds, freshness checks, and protocol-favouring rounding, two failure modes arise:
1. A misconfigured or inflated haircut (`>= 10_000 bps`) zeroes out collateral value, stalling liquidations and creating bad debt.
2. An under-bounded or stale-price haircut overvalues distressed collateral, exposing the protocol to under-collateralized auction settlement.

Additionally, engineers working across `contracts/auction/collateral_haircut`, `contracts/oracle/collateral_haircut`, and `fuzz/collateral_haircut.ts` lacked a single architectural reference explaining why these invariants exist and how off-chain fuzzing mirrors on-chain math.

## Decision Drivers
* Protocol solvency and deterministic floor rounding in the protocol's favour.
* Hard `no_std` bounds (`min_haircut_bps <= effective_haircut_bps <= MAX_HAIRCUT_BPS = 9_000`) and bounded volatility surcharges.
* Single-source egress policy for off-chain price fetches (`assertEgressAllowed`).
* Reproducible deterministic fuzzing in CI via seeded xorshift (`fuzz/collateral_haircut.ts`).

## Considered Options
1. **Bounded Haircut Policy with Volatility Surcharge Cap and Protocol-Favouring Floor Rounding:** Enforce `[min_haircut_bps, 9_000]` and `surcharge <= max_volatility_surcharge_bps` on-chain, with a pure `bigint` mirror and seeded fuzz sweep off-chain.
2. **Unbounded Dynamic Haircut from Off-Chain Keepers:** Allow keepers to submit arbitrary haircut basis points per auction.
3. **Static Per-Asset Haircut Only:** Disallow volatility surcharges during market stress.

## Decision Outcome
Chosen option: **Option 1**, because it preserves deterministic solvency bounds during normal and stressed markets while preventing both zero-floor collateral lockups and stale-price overvaluation.

### Positive Consequences
* `effective_haircut_bps` is guaranteed to remain within `[min_haircut_bps, 9_000]`.
* Rounding (`floor(floor(amount * price / PRICE_SCALE) * (10_000 - haircut_bps) / 10_000)`) never rounds up against the protocol.
* Off-chain fuzzing (`fuzz/collateral_haircut.ts`) and on-chain `no_std` logic (`contracts/auction/collateral_haircut`) share exact constants and invariants.

### Negative Consequences
* Governance must explicitly raise `max_volatility_surcharge_bps` if an extreme tail event requires a wider surcharge window (still capped at `9_000 bps`).

## Pros and Cons of the Options

### Option 1: Bounded Haircut Policy with Volatility Surcharge Cap
* Good, because invariants are enforced at compile/runtime in `no_std` Rust and pinned by deterministic fuzzing.
* Bad, because policy parameters require explicit initialization and bounds validation.

### Option 2: Unbounded Dynamic Haircut
* Good, because keepers can react immediately without policy updates.
* Bad, because a compromised or buggy keeper can set `10_000 bps` (zeroing collateral) or `0 bps` (overvaluing distressed collateral).

### Option 3: Static Per-Asset Haircut Only
* Good, because configuration is minimal.
* Bad, because it cannot absorb sudden volatility spikes without governance latency.

## Validation & Compliance
* `cargo clippy --manifest-path contracts/auction/collateral_haircut/Cargo.toml --all-targets -- -D warnings`
* `cargo test --manifest-path contracts/auction/collateral_haircut/Cargo.toml`
* `npx vitest run fuzz/collateral_haircut.test.ts`
* `fuzz/collateral_haircut.ts` exposes `ADR_LINKS` and `runHaircutFuzz` to verify bounds and monotonicity invariants across 1,000+ deterministic iterations.
