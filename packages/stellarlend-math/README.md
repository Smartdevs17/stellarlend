# @stellarlend/math (issue #1759)

SDK-facing `bigint` port of `contracts/pool_math`. Every function is pure and
throws `MathError` for the same invalid inputs the Rust crate rejects. Values
use the same scales: basis points are 10,000 and interest indexes use 1e12.

```ts
import { applyBps, healthFactorBps, utilizationBps } from '@stellarlend/math';

applyBps(20_000n, 8_000n); // 16_000n
healthFactorBps(20_000n, 10_000n, 8_000n); // 16_000n
utilizationBps(4_000n, 20_000n); // 2_000n
```

Use `bigint` throughout; do not convert through `number` for on-chain amounts,
because stroop-sized values exceed `Number.MAX_SAFE_INTEGER`.

## Volatility Replay (issue #1989)

`packages/stellarlend-math/volatility_replay.ts` is a pure `bigint` mirror of
`contracts/flashloan/volatility_replay` (`u64 timestamp || i128 price`, big-endian,
24 bytes per sample, max 256 samples / 6,144 bytes). It exposes `encodeReplay`,
`decodeReplay`, `replayVolatility`, `evaluateFlashLoanGate`, and
`flashLoansAllowed`, plus optional `VolatilityReplayHooks` (`onReplayEvaluated`,
`onReplayRejected`, `onFlashLoanGateDecision`) for observability.

```ts
import { encodeReplay, evaluateFlashLoanGate } from './volatility_replay.ts';

const payload = encodeReplay([
  { timestamp: 1n, price: 10_000n },
  { timestamp: 2n, price: 10_100n },
]);
const decision = evaluateFlashLoanGate(payload.byteLength, payload, 100n);
```

## Validation

```bash
npm run build -w @stellarlend/math
npm test -w @stellarlend/math
make volatility-replay-check
make volatility-replay-test
make volatility-replay-docs
```
