# Compact Stress-Test Input Encoding (issue #1941)

## Overview

"AVIF" is a misnomer carried over from the template. It refers to smaller encoded
versions of the numeric stress-test input that callers can choose between: the
original JSON format and a compact encoding with a shared dictionary for repeated
asset names.

## Encoding Format

Each scenario is stored as a short array `[assetIdx, priceShockBps, collateralAmount, debtAmount]`
where `assetIdx` indexes into a per-call dictionary of asset strings.

The dictionary is a per-call `string[]` listing each unique asset name once.
Repeated asset names share the same index, reducing the total payload.

## Usage

```typescript
import { encodeCompactRequest, decodeCompactRequest } from './index';

const req = {
  callerId: 'caller-1',
  scenarios: [
    { asset: 'XLM', priceShockBps: -2500, collateralAmount: 1000, debtAmount: 400 },
    { asset: 'XLM', priceShockBps: -1000, collateralAmount: 200, debtAmount: 150 },
    { asset: 'USDC', priceShockBps: 500, collateralAmount: 500, debtAmount: 200 },
  ],
};

const { compact, bytesSaved } = encodeCompactRequest(req);
// compact = { callerId, assetDict: ['XLM', 'USDC'], scenarios: [...] }
// bytesSaved = estimated byte difference

const decoded = decodeCompactRequest(compact);
// decoded = [StressTestScenario, StressTestScenario]
// MUST be fed through validateStressTestRequest on the caller side
```

## Acceptance-Criteria Mismatches (openly stated)

- The template uses the term "AVIF", which is an image format and makes no sense
  for numeric stress-test input. It is read as "smaller encoded versions of the
  input that callers can choose between".
- Tests check measured values (bytes saved, number of writes, number of builds),
  not timings, since the repo has no profiler/benchmark setup.
- CI workflows never run vitest on these root-level TS files (sibling modules have
  the same gap), so tests are verified locally only.