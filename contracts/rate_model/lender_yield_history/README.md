# Signed lender yield history (issue #1979)

History is encoded as fixed 16-byte big-endian records (`timestamp:u64`, `yield_bps:u64`). The verifier checks the declared length against the actual bytes and the 2 KiB ceiling before signature verification or decoding; only 2–128 records are accepted. Signatures cover the exact encoded bytes. Timestamps must strictly increase, cannot be in the future, and the newest record must be no older than the configured maximum age. Rates are capped at 100,000 bps.

The host must provide an Ed25519-backed `YieldHistoryVerifier`; the crate itself does not substitute a test verifier for production cryptography. `fuzz/lender_yield_history.ts` mirrors length, freshness and record validation, verifies Ed25519 signatures, and includes deterministic fuzz inputs. It records only decision codes, never the signed payload.

Rollback: stop consuming signed history and return to the existing conservative yield source. Validation: `cargo test --manifest-path contracts/rate_model/lender_yield_history/Cargo.toml` and `npx vitest run fuzz/lender_yield_history.test.ts`.