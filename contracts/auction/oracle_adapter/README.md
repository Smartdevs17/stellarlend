# Oracle adapter

This crate defines the canonical trait based oracle adapter for StellarLend.
`PriceSource` lets production contract clients and test sources share the same
`OracleAdapter` validation, fallback, and telemetry behavior. The portal module
at `developer-portal/app/oracle_adapter.ts` applies the matching contract to
portal handlers.

## Behavior

- Quotes must match the requested asset, have a positive price and timestamp
  that is not in the future, use at most 18 decimals, and report confidence
  from 0 through 10,000 bps.
- An optional maximum age is measured against the current ledger timestamp;
  exactly the maximum age is accepted.
- Fetch errors and invalid or stale primary quotes try the fallback when one is
  configured. Fallback quotes receive the same validation. The final error is
  returned and failure telemetry is emitted if no quote is accepted.
- Telemetry records accepted source, fallback attempts, and final failures.

## Run tests

```sh
cargo test --manifest-path contracts/auction/oracle_adapter/Cargo.toml
cargo test --manifest-path contracts/mock_oracle/Cargo.toml
```
