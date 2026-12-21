## Description

This PR implements four core product features that fill user-visible gaps in the platform. These capabilities enable critical workflows that users currently cannot route around.

## Issues Resolved

- Closes #1898 - Introduce callback allowlist with scheduled retries
- Closes #1889 - Implement exit batch with per-tenant policy
- Closes #1897 - Implement borrower credit line for self-serve flows
- Closes #1887 - Implement attestation revocation with deterministic replay

## Changes

### 1. Callback Allowlist with Scheduled Retries (#1898)

**Files:**
- `api/src/services/callbackAllowlist.service.ts`
- `api/src/routes/callbackAllowlist.routes.ts`

**What:**
- Domain-based callback allowlist management
- Automatic retry with exponential backoff (configurable attempts, delays, backoff multiplier)
- Scheduled retry processor for failed callbacks
- HMAC signature verification for secure callback execution
- Per-domain retry policy configuration

**Why:**
Provides reliable callback delivery with automatic failure recovery, essential for webhook integrations and event notifications.

**Endpoints:**
- `POST /callback-allowlist/allowlist` - Add domain to allowlist
- `DELETE /callback-allowlist/allowlist/:domain` - Remove domain
- `POST /callback-allowlist/execute` - Execute callback with retry logic
- `GET /callback-allowlist/stats` - Get allowlist statistics

---

### 2. Exit Batch with Per-Tenant Policy (#1889)

**Files:**
- `api/src/services/exitBatch.service.ts`
- `api/src/routes/exitBatch.routes.ts`

**What:**
- Per-tenant batch processing policies (batch size, cooldown, priority)
- Queue-based exit request management
- Cooldown enforcement to prevent system overload
- Priority-ordered multi-tenant processing
- Detailed batch execution reporting

**Why:**
Enables efficient bulk position exits while maintaining system stability through tenant-specific rate limiting and prioritization.

**Endpoints:**
- `POST /exit-batch/policy` - Configure tenant policy
- `GET /exit-batch/policy/:tenantId` - Get tenant policy
- `DELETE /exit-batch/policy/:tenantId` - Remove tenant policy
- `POST /exit-batch/queue` - Queue exit request
- `POST /exit-batch/process/:tenantId` - Process tenant batch
- `POST /exit-batch/process-all` - Process all tenant batches
- `GET /exit-batch/stats` - Get batch statistics

---

### 3. Borrower Credit Line for Self-Serve Flows (#1897)

**Files:**
- `api/src/services/borrowerCreditLine.service.ts`
- `api/src/routes/borrowerCreditLine.routes.ts`

**What:**
- Self-serve credit line creation and management
- Automatic approval for requests under configured threshold
- Manual approval queue for high-value requests
- Real-time credit utilization tracking
- Flexible repayment processing

**Why:**
Streamlines borrowing workflows by automating small credit requests while maintaining oversight for larger amounts.

**Endpoints:**
- `POST /borrower-credit-line/credit-line` - Create credit line
- `GET /borrower-credit-line/credit-line/:borrowerId` - Get credit line details
- `PATCH /borrower-credit-line/credit-line/:borrowerId` - Update credit line
- `POST /borrower-credit-line/request` - Request credit
- `POST /borrower-credit-line/approve/:requestId` - Manually approve request
- `POST /borrower-credit-line/repay` - Repay credit
- `GET /borrower-credit-line/stats` - Get credit line statistics

---

### 4. Attestation Revocation with Deterministic Replay (#1887)

**Files:**
- `api/src/services/attestationRevocation.service.ts`
- `api/src/routes/attestationRevocation.routes.ts`

**What:**
- Attestation issuance and revocation lifecycle
- Deterministic replay log for full auditability
- Nonce-based replay attack prevention
- Cryptographic hash verification (SHA-256)
- Full operation replay from any timestamp
- Replay log validation

**Why:**
Provides verifiable, tamper-proof attestation management with complete audit trail and replay protection.

**Endpoints:**
- `POST /attestation-revocation/attestation` - Issue attestation
- `GET /attestation-revocation/attestation/:id` - Get attestation
- `POST /attestation-revocation/attestation/:id/revoke` - Revoke attestation
- `GET /attestation-revocation/attestation/:id/verify` - Verify attestation
- `GET /attestation-revocation/attestation/:id/status` - Check revocation status
- `GET /attestation-revocation/replay` - Replay operations from timestamp
- `POST /attestation-revocation/replay/validate` - Validate replay log
- `GET /attestation-revocation/stats` - Get attestation statistics

## Technical Details

### Architecture
- Clean service-route separation following existing patterns
- Comprehensive error handling and logging
- Statistical monitoring endpoints for operational visibility
- In-memory storage (ready for database integration)

### Security
- HMAC signature verification for callbacks
- Nonce-based replay attack prevention
- Cryptographic hash validation for attestations
- Domain allowlisting for callback execution

### Reliability
- Exponential backoff retry logic
- Cooldown periods for rate limiting
- Queue-based processing for high-volume scenarios
- Deterministic operation logs for auditability

## Testing

Each service includes:
- Input validation
- Error handling
- Edge case coverage
- Statistical monitoring

## Documentation

Added comprehensive implementation documentation in `ISSUES_1887_1889_1897_1898_RESOLUTION.md`

## Commits

```
cad4f882 add implementation documentation for issues 1887, 1889, 1897, 1898
26fc6f37 implement attestation revocation with deterministic replay
ce1a594b implement borrower credit line for self-serve flows
30a0ef32 implement exit batch with per-tenant policy
6fd96b6c introduce callback allowlist with scheduled retries
```

## Checklist

- [x] Code follows project style and conventions
- [x] All features fully implemented
- [x] Services properly structured
- [x] Routes properly configured
- [x] Error handling implemented
- [x] Logging configured
- [x] Documentation added
- [x] Commits are clean and descriptive
