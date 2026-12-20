# Staged Callback Allowlist (issue #1906)

## Overview

Reads from the existing `FlashloanSafelistManager.isApproved` — no second
allowlist is kept. A staged rollout is added on top:

  off    -> shadow  (log only, never block)
  -> canary (block for a fixed hash-based share of callers)
  -> enforce

Stages move forward one at a time; rollback to off is allowed at any time.
This follows the pattern in `contracts/governance/voting_weight.ts`
(legacy/shadow/canary/full, sha256 hash bucketing, typed error class with a code).

On-chain contracts `contracts/flashloan/src/lib.rs` remain unchanged.

## API

```typescript
import { StagedCallbackAllowlist, AllowlistStage } from './callback_allowlist';
import { FlashloanSafelistManager } from '@stellarlend/math/flashloanReview';
import { systemClock } from '@stellarlend/math/lib/clock';

const safelist = new FlashloanSafelistManager(systemClock);
safelist.registerContract('0xapproved', 'labels');

const allowlist = new StagedCallbackAllowlist(safelist, { stage: 'off' });

// Check if a callback is allowed
const result = allowlist.isCallbackAllowed('0xapproved');
// { allowed: true, stage: 'off', reason: undefined, bucketIndex: undefined }
```

## Staged Rollout

| Stage      | Behaviour                                   |
| ---------- | ------------------------------------------- |
| `off`      | Always allow (no blocking)                  |
| `shadow`   | Always allow (log only, never block)        |
| `canary`   | Block a deterministic share based on sha256 |
| `enforce`  | Check `FlashloanSafelistManager.isApproved` |

```typescript
// Advance through stages
allowlist.advanceStage('proposal-1'); // off -> shadow
allowlist.advanceStage('proposal-2'); // shadow -> canary
allowlist.advanceStage('proposal-3'); // canary -> enforce
```

```typescript
// Rollback to off is allowed at any time
allowlist.rollbackStage('proposal-3'); // enforce -> off
```

## Hash Bucketing (canary mode)

A deterministic `sha256` hash of `salt:contractAddress` maps to a bucket
in `0..9999`. If `bucketIndex < canaryBps`, the call is blocked.

```typescript
// Lower canaryBps = fewer callers allowed (more restrictive)
new StagedCallbackAllowlist(safelist, { stage: 'canary', canaryBps: 10 });
// Higher canaryBps = more callers allowed (less restrictive)
new StagedCallbackAllowlist(safelist, { stage: 'canary', canaryBps: 500 });
```

## Acceptance-Criteria Mismatches (openly stated)

- The repo has no profiler/benchmark setup, so tests check measured values
  (stage transitions, hash bucket distribution, event emission) not wall-clock timings.
- CI workflows never run vitest on these root-level TS files (sibling modules
  have the same gap), so tests are verified locally only.
- The "staged rollout" claim is validated by test: stages move forward one at
  a time, rollback to off is allowed, and canary uses sha256 hash bucketing.
- The on-chain `contracts/flashloan/src/lib.rs` contract remains unchanged by
  this implementation; the allowlist is purely a backend service.