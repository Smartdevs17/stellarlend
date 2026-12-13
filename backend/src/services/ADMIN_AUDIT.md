# Pool admin tamper-evident audit trail (issue #1778)

`backend/src/services/audit.ts` records privileged pool operations in an append-only SHA-256 chain. `backend/src/lib/tamperChain.ts` owns canonical serialization, hash linking, verification, and bounded retention.

## Recording an action

Instantiate one service per process and call `recordAction` from the trusted admin command handler. Resolve the actor from the authenticated principal, not from request payload fields. Record both successful and failed attempts, and call it with the final operation outcome.

```ts
import { createPoolAdminAuditService } from './audit';

export const poolAdminAudit = createPoolAdminAuditService({
  maxEntries: 10_000,
  logger,
  metrics,
});

// After authorization and execution of a privileged operation:
poolAdminAudit.recordAction({
  action: 'POOL_PAUSED',
  actor: authenticatedAdmin.publicKey,
  status: 'success',
  resource: poolAddress,
  transactionHash,
  requestId,
  details: { beforeState, afterState },
});
```

Action names are application-defined but should be stable identifiers. `details` must contain JSON-safe data only; never include private keys, credentials, bearer tokens, or other secrets. The service emits structured `pool.admin.audit_recorded` / `pool.admin.audit_integrity_failure` logs and the `pool_admin_audit_recorded_total`, `pool_admin_audit_record_failed_total`, and `pool_admin_audit_verification_total` counters.

## Verification and retention

Call `poolAdminAudit.verify()` during health checks or scheduled integrity checks. A failed result includes the first invalid sequence and a reason. Export `snapshot()` for archival or external verification. The bounded in-memory chain advances a checkpoint when entries are evicted, so the retained tail remains verifiable without pretending that the first retained entry is genesis.

## Security and deployment limits

This implementation is process-local and in-memory: it detects modification, deletion, or reordering relative to the service's trusted checkpoint while that process state is available. It does **not** provide durability across restarts, cross-process ordering, or protection against an attacker who can rewrite both the process memory and its checkpoint. Production deployments should persist snapshots/checkpoints in access-controlled append-only storage and periodically publish checkpoint hashes to an independent trust domain. Do not treat this in-memory service as a replacement for durable database/WORM audit retention.
