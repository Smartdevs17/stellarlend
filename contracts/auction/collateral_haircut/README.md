# contracts/auction/collateral_haircut

`no_std` bounded collateral haircut valuation for StellarLend liquidation auctions (issue #1990).

## Architecture Decision Records (ADRs)

- [ADR-0001: Record Architecture Decisions](../../docs/adr/0001-record-architecture-decisions.md)
- [ADR-0002: Auction Collateral Haircut Bounds and Monotonicity](../../docs/adr/0002-auction-collateral-haircut.md)

## Rules

- Valuation: `floor(floor(amount * price / PRICE_SCALE) * (10_000 - effective_haircut_bps) / 10_000)`. Rounding always favours the protocol.
- `effective_haircut_bps = min(base_haircut_bps + volatility_surcharge_bps, MAX_HAIRCUT_BPS (9_000))`, with `min_haircut_bps <= base_haircut_bps <= MAX_HAIRCUT_BPS` and `volatility_surcharge_bps <= max_volatility_surcharge_bps`.
- Prices must not be from the future (`published_at_secs <= now_secs`) or older than `max_price_age_secs`.
- Off-chain parity, egress allow-listing, ADR links, and deterministic fuzzing live in [`fuzz/collateral_haircut.ts`](../../../fuzz/collateral_haircut.ts).
- Oracle-source allow-listing lives in [`contracts/oracle/collateral_haircut`](../../oracle/collateral_haircut/README.md).

## Observability

`AuctionHaircutPolicy::evaluate` returns an `AuctionValuation` struct (`gross_value`, `haircut_value`, `discount_amount`, `effective_haircut_bps`) so Soroban contract callers can emit structured valuation events without recomputing intermediate values.

## Validation

```bash
cargo clippy --manifest-path contracts/auction/collateral_haircut/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path contracts/auction/collateral_haircut/Cargo.toml
npx vitest run fuzz/collateral_haircut.test.ts
```
