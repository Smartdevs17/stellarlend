# Auction TWAP window adapter

`OracleTwapWindowAdapter` separates TWAP window policy from oracle storage.
Implement `ObservationSource` for a contract or storage backend and pass the
adapter an ordered snapshot containing the latest observation at or before the
window start, followed by every observation through the requested end time.
The adapter applies a piecewise-constant, integer time-weighted average and
rejects invalid, stale, unordered, incomplete, or oversized snapshots.

```rust
let adapter = OracleTwapWindowAdapter::new(source, TwapWindowConfig::default())?;
let quote = adapter.compute("XLM", now_secs)?;
```

The adapter defaults to a 30-minute window, at least two observations, at most
64 observations, and a 60-second freshness bound for both the window anchor and
the latest observation. Callers can provide a `TwapTelemetry` implementation
for success and failure events.

The flash-loan TypeScript counterpart is
[`contracts/flashloan/oracle_TWAP_window.ts`](../../flashloan/oracle_TWAP_window.ts).
It uses the same window anchoring, ordering, freshness, and bounded-input rules.

## Validation

- `cargo test --manifest-path contracts/auction/oracle_TWAP_window/Cargo.toml`
- The TypeScript adapter tests run with `cd oracle && npm test`.
