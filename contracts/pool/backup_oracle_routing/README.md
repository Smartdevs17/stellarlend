# Backup oracle routing (issue #1978)

The router consumes quotes in configured source priority order and returns the first usable quote. It caps the number of configured sources at eight and refuses zero prices, future or stale timestamps, and payloads larger than 8 KiB. A bad primary quote is skipped so a valid backup can serve the request; no valid quote fails closed. Source ids are unique and ordered by the caller's configuration. Quote age is bounded to one hour, and only an admin can change the source priority or quote-age bound.

The migration-side fetch helper in `contracts/migration/backup_oracle_routing.ts` validates the source/host binding, HTTPS egress, declared Content-Length, streamed byte count, and JSON fields before a quote reaches the router. It reports accepted and rejected outcomes through callbacks without logging response bodies.

Rollback: stop invoking the backup router and use the existing primary-only path. Validation: `cargo test --manifest-path contracts/pool/backup_oracle_routing/Cargo.toml` and `npx vitest run contracts/migration/backup_oracle_routing.test.ts`.