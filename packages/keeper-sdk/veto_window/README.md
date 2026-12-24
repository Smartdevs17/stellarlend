# Keeper SDK — Veto Window with Signed Audit Trail (`#1852`)

Provides a governance and upgrade veto-window state machine backed by an
Ed25519-signed, SHA-256 hash-chained tamper-evident audit trail for StellarLend
keepers, guardian councils, and off-chain release gates.

## Capabilities

- **Guardian Quorum Veto Enforcement**: Registers high-impact proposals with
  weighted guardian sets (`vetoThresholdWeight`), enforcing bounded veto windows
  (`openedAtSecs .. expiresAtSecs`) and immediate circuit halt once cumulative
  veto weight meets or exceeds the threshold.
- **Cryptographic Action Signatures**: Every state-changing action
  (`window_opened`, `veto_cast`, `window_cleared`, `window_cancelled`) verifies
  an Ed25519 signature over a domain-separated canonical payload
  (`stellarlend:veto-window:v1|...`) with per-actor monotonic replay nonces.
- **Tamper-Evident Hash-Chained Audit Trail**: Appends immutable
  `SignedAuditRecord` entries chained from `GENESIS_AUDIT_HASH` (`prevHash` ->
  `recordHash`). `verifySignedAuditTrail()` validates hash-chain continuity,
  monotonic sequences/timestamps, and every actor's Ed25519 signature.
- **Observability**: Structured `logger`, `metrics`, and `tracer` hooks with
  sink-error isolation so telemetry faults never disrupt guardian enforcement.

## Usage

```ts
import {
  VetoWindowManager,
  generateActorKeyPair,
  signVetoAction,
  verifySignedAuditTrail,
} from './index';
```
