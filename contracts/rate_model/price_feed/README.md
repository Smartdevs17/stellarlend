# Price Feed Contract (Issue #1875)

Deterministic price feed with staleness validation and admin-controlled
price updates. Designed for deterministic replay in fuzz tests and off-chain
audit verification.

## Public API

| Method | Purpose |
| --- | --- |
| `initialize(admin)` | Set the contract admin. |
| `set_price(admin, asset, price, timestamp, decimals)` | Set a price quote (admin only). |
| `get_price(asset)` | Get the current price quote with staleness check. |
| `get_admin()` | Query the admin address. |

## Events

- `PRICE_SET(asset, price, timestamp)` — emitted on every price update.

## Staleness

Quotes older than `DEFAULT_MAX_STALENESS_SECONDS` (300s / 5 minutes) are
rejected by `get_price`. Timestamps more than 30s in the future are rejected
by `set_price`.

## Testing

```
cargo test --manifest-path contracts/rate_model/price_feed/Cargo.toml
```

## Deterministic Replay

See `fuzz/price_feed.ts` for an off-chain fuzz harness that mirrors the
on-chain price validation logic.
