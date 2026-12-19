# contracts/auction/volatility_replay

`no_std` nonce-bound replay guard for auction volatility feed updates (issue #1985).

## Guarantees

- **Domain separation**: Rejects snapshots signed for a different auction/feed `domain_tag`.
- **Monotonic nonces**: Rejects zero, duplicate, or regressed nonces, and caps nonce jumps via `max_nonce_gap`.
- **Epoch monotonicity**: Prevents epoch rollback across updates.
- **Freshness window**: Rejects stale snapshots (`now - ts > max_staleness_secs`) and future timestamps (`ts > now + max_clock_skew_secs`).
- **Volatility bounds**: Rejects out-of-range basis-point readings (`> max_volatility_bps`).

## Validation

```bash
cargo test --manifest-path contracts/auction/volatility_replay/Cargo.toml
```
