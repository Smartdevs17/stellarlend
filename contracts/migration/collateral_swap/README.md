# Collateral swap router allow-list

The migration contract routes swaps only through an admin-managed allow-list
of at most 16 router contracts. The configured admin must authorize every
allow-list change; adding an existing router or removing a missing router is
idempotent. Borrowers authorize each swap, and swaps reject identical assets,
non-positive inputs or output floors, and router results below the requested
minimum. A successful swap emits a `CSWAP` event. Router changes emit
`CSROUTER` events.

The off-chain quote request must separately use
`fetchCollateralSwapQuote` from `contracts/rate_model/collateral_swap.ts`.
That helper validates each destination against configured HTTPS hosts before
network access, requires manual redirect handling, and revalidates every
redirect target. Egress allow/deny decisions flow through the existing
`VolatilityReplayMetricsHook`.

Configure both allow-lists from trusted deployment configuration. Removing a
router immediately prevents future swaps through it; removing a quote host
immediately prevents new requests to that host.

## Validation

```bash
cargo test --manifest-path contracts/migration/collateral_swap/Cargo.toml
npx vitest run contracts/rate_model/collateral_swap.test.ts
```
