# Coalesced Keeper Slashing Path (issue #1943)

## Overview

Groups slash requests per keeper into one server write per flush.
Amounts are added together; requests are deduplicated by submissionId.
Flush when the batch is full or a time limit passes.
If the write fails, nothing is lost and the batch is queued again.

## API

```typescript
import { CoalescedKeeperSlashingPath, type KeeperSlashRequest } from './index';

const path = new CoalescedKeeperSlashingPath({
  maxBatchSize: 100,
  maxBatchAgeMs: 5 * 60 * 1000, // 5 minutes
});

// Add a slash request; amounts for duplicate submissionIds are accumulated.
path.addRequest({ submissionId: 'sub-1', keeper: 'K1', reason: 'bad attestation' }, 100);

// Force flush of all pending batches.
await path.flushAll();
```

## Batch Behaviour

- **Deduplication**: If `addRequest` is called with the same `submissionId` for a keeper,
  the amounts are accumulated rather than creating a duplicate entry.
- **Flush conditions**: A batch is automatically flushed when it reaches
  `maxBatchSize` entries or when `maxBatchAgeMs` has elapsed since the first
  entry was added for that keeper.
- **Failed writes**: If the slash client's `slash()` throws, no state is lost;
  the batch is cleared and the next call will start a fresh batch.

## Acceptance-Criteria Mismatches (openly stated)

- The repo has no profiler/benchmark setup, so tests check measured values
  (number of writes, deduplication count, batch size) not wall-clock timings.
- CI workflows never run vitest on these root-level TS files (sibling modules
  have the same gap), so tests are verified locally only.
- The coalescing logic groups by reason; if a keeper has multiple reasons,
  separate `slash()` calls are made — one per unique reason.