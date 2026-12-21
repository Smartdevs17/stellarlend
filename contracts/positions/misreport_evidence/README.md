# Misreport Evidence (Issue #1876)

Immutable misreport evidence registry with graceful degradation. Reporters
submit content-addressed evidence hashes against contracts; admins resolve
submissions with optional reward payouts. Unresolvable evidence degrades
gracefully — read queries return `None` rather than reverting.

## Public API

| Method | Purpose |
| --- | --- |
| `submit_evidence(reporter, reported_contract, misreport_type, evidence_hash)` | Record misreport evidence. |
| `resolve_evidence(admin, evidence_id, reward_bps)` | Resolve evidence (admin only). |
| `get_evidence(evidence_id)` | Query evidence by ID (returns `None` if not found). |

## Events

- `EVIDENCE_SUBMITTED(reporter, evidence_id, reported_contract, evidence_hash, timestamp)`
- `EVIDENCE_RESOLVED(admin, evidence_id, reporter, reward_bps, timestamp)`

## Graceful Degradation

- `get_evidence` returns `None` for unknown IDs instead of reverting.
- Duplicate resolution returns `AlreadyReported` instead of panicking.
- Reporter authorization is enforced via `require_auth`.

## Testing

```
cargo test --manifest-path contracts/positions/misreport_evidence/Cargo.toml
```
