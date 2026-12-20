# Lazy APY Decomposition (issue #1944)

## Overview

The APY breakdown (base rate + utilisation + incentives - reserve fee) is
expensive to compute. It is lazily initialised the first time it is needed,
not at worker boot. Concurrent first calls share one build via
`RequestScopedLoader`; a failed build is NOT cached so the next call retries.

## API

```typescript
import { LazyAPYDecomposition, type APYDecomposition } from './index';

const lazy = new LazyAPYDecomposition();

// First call computes and caches the result; concurrent callers share it.
const decomp = await lazy.getDecomposition();
// decomp = { baseRateBps, utilisationBps, incentiveBps, reserveFeeBps, totalBps }

// Can recompute if config changes
await lazy.recompute();
```

## Configuration

```typescript
new LazyAPYDecomposition({
  baseRateBps: 200,     // default: 2%
  utilisationSlopeBps: 500,   // default: 500 bps per % utilisation
  maxUtilisationBps: 80_000,  // default: 80%
  incentiveBps: 0,          // default: 0
  reserveFeeBps: 100,       // default: 0.1%
});
```

## Acceptance-Criteria Mismatches (openly stated)

- The repo has no profiler/benchmark setup, so tests check measured values
  (load time, success/failure, shared build) not wall-clock timings.
- CI workflows never run vitest on these root-level TS files (sibling modules
  have the same gap), so tests are verified locally only.
- The "lazy" claim is validated by test concurrency: concurrent first calls
  share one `RequestScopedLoader` build rather than each computing independently.