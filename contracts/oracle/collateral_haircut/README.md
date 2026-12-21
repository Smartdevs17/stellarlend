# contracts/oracle/collateral_haircut

`no_std` collateral haircut with allow-listed price sources (issue #1975).

## Rules

- Value = `floor(floor(amount * price / PRICE_SCALE) * (10_000 - haircut_bps) / 10_000)`.
  Rounding always favours the protocol.
- Prices are accepted only from source ids on the admin-managed allow-list
  (at most 16). A source that is not on the list, or was removed from it, is
  refused with `SourceNotAllowed`.
- Prices older than `max_price_age_secs`, or dated in the future, are refused.
- The haircut stays within `min_haircut_bps ..= MAX_HAIRCUT_BPS (9_000)`, and
  only the admin may change it or the allow-list.

The off-chain half is in `fuzz/collateral_haircut.ts`. The service that fetches
prices may only reach allow-listed HTTPS hosts: it reuses
`assertEgressAllowed` from `backend/src/lib/volatility_replay.ts`, which blocks
private and loopback hosts, credentials in URLs and plain HTTP. Each source id
is bound to exactly one host, and each allow or deny decision goes to the
metrics hook. The same file has a deterministic fuzz sweep of the haircut
invariants.

Rollback: remove a source with `disallow_source`; valuations using it then
fail closed.

## Validation

```bash
cargo test --manifest-path contracts/oracle/collateral_haircut/Cargo.toml
npx vitest run fuzz/collateral_haircut.test.ts
```
