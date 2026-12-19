# Position NFT (`contracts/risk/position_NFT`)

Tokenized lending position NFTs represent isolated collateral/debt positions on StellarLend (issue #1987).

## Lifecycle & Invariants

| Operation | Invariants Enforced |
| --- | --- |
| `mint` | Non-zero owner, unique `token_id`, valid collateral factor (`1..=10_000` bps), non-negative collateral/debt |
| `update_balances` | Non-negative collateral and debt without overflow |
| `transfer` | Caller must be current owner, non-zero recipient, `transferable == true`, and `health_factor_bps >= 10_000` |
| `burn` | Caller must be current owner and `debt_amount == 0` |

### Risk Tiers

- **Safe**: `debt_amount == 0` or `health_factor_bps >= 15_000` (150%)
- **Moderate**: `11_500 <= health_factor_bps < 15_000`
- **Elevated**: `10_000 <= health_factor_bps < 11_500`
- **Critical**: `health_factor_bps < 10_000` (transfer blocked; eligible for liquidation)

## Makefile Targets

Run Position NFT verification directly from the repository root:

```bash
make position-nft-check   # Type-check Rust crate and backend TypeScript module
make position-nft-test    # Run Rust unit tests and backend Vitest suite
make position-nft-docs    # Verify Position NFT documentation and README links
```

Or run the underlying commands directly:

```bash
cargo test --manifest-path contracts/risk/position_NFT/Cargo.toml
npx vitest run backend/src/lib/__tests__/position_NFT.test.ts
```
