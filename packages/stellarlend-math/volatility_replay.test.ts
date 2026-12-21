import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MAX_REPLAY_BYTES,
  MAX_REPLAY_SAMPLES,
  SAMPLE_BYTES,
  VolatilityReplayError,
  decodeReplay,
  encodeReplay,
  evaluateFlashLoanGate,
  flashLoansAllowed,
  replayVolatility,
  type ReplaySample,
} from './volatility_replay.ts';

function assertReplayError(fn: () => unknown, expectedCode: string, expectedIndex?: number): void {
  assert.throws(
    fn,
    (err: unknown) => {
      assert.ok(err instanceof VolatilityReplayError);
      assert.equal(err.code, expectedCode);
      if (expectedIndex !== undefined) {
        assert.equal(err.details?.index, expectedIndex);
      }
      return true;
    },
  );
}

test('replays a valid window with exact Rust parity', () => {
  const input: ReplaySample[] = [
    { timestamp: 1n, price: 10_000n },
    { timestamp: 2n, price: 10_100n },
    { timestamp: 3n, price: 9_999n },
  ];
  const payload = encodeReplay(input);
  assert.equal(payload.byteLength, 3 * SAMPLE_BYTES);

  const decoded = decodeReplay(payload.byteLength, payload);
  assert.deepEqual(decoded, input);

  const stats = replayVolatility(decoded);
  assert.equal(stats.samples, 3);
  assert.equal(stats.maxAbsReturnBps, 100n);
  assert.equal(stats.meanAbsReturnBps, 100n);

  assert.equal(flashLoansAllowed(payload.byteLength, payload, 100n), true);
  assert.equal(flashLoansAllowed(payload.byteLength, payload, 99n), false);
});

test('accepts a full window at MAX_REPLAY_SAMPLES and preserves 64/128-bit precision', () => {
  const maxU64 = (1n << 64n) - 1n;
  const fullWindow: ReplaySample[] = Array.from({ length: MAX_REPLAY_SAMPLES }, (_, i) => ({
    timestamp: BigInt(i + 1),
    price: 1_000_000_000_000_000_000n,
  }));
  const payload = encodeReplay(fullWindow);
  assert.equal(payload.byteLength, MAX_REPLAY_BYTES);
  assert.equal(flashLoansAllowed(payload.byteLength, payload, 0n), true);

  const largeBoundary: ReplaySample[] = [
    { timestamp: maxU64 - 1n, price: 10_000_000_000_000_000_000n },
    { timestamp: maxU64, price: 10_000_000_000_000_000_000n },
  ];
  const largePayload = encodeReplay(largeBoundary);
  assert.deepEqual(decodeReplay(largePayload.byteLength, largePayload), largeBoundary);
});

test('enforces content-length, mismatch, and malformed payload ceilings', () => {
  const oversized = new Uint8Array(MAX_REPLAY_BYTES + SAMPLE_BYTES);
  assertReplayError(
    () => flashLoansAllowed(MAX_REPLAY_BYTES + SAMPLE_BYTES, oversized, 100n),
    'CONTENT_TOO_LARGE',
  );

  assertReplayError(() => flashLoansAllowed(48, oversized.subarray(0, 72), 100n), 'LENGTH_MISMATCH');
  assertReplayError(() => flashLoansAllowed(72, oversized.subarray(0, 48), 100n), 'LENGTH_MISMATCH');
  assertReplayError(() => flashLoansAllowed(50, oversized.subarray(0, 50), 100n), 'MALFORMED');
  assertReplayError(() => decodeReplay(-1, new Uint8Array(0)), 'MALFORMED');
  assertReplayError(() => decodeReplay(1.5, new Uint8Array(0)), 'MALFORMED');

  const tooManySamples: ReplaySample[] = Array.from({ length: MAX_REPLAY_SAMPLES + 1 }, (_, i) => ({
    timestamp: BigInt(i + 1),
    price: 100n,
  }));
  assertReplayError(() => encodeReplay(tooManySamples), 'CONTENT_TOO_LARGE');
  assertReplayError(() => replayVolatility(tooManySamples), 'CONTENT_TOO_LARGE');
});

test('refuses crafted windows, empty payloads, and overflow', () => {
  assertReplayError(() => flashLoansAllowed(0, new Uint8Array(0), 100n), 'TOO_FEW_SAMPLES');
  const single = encodeReplay([{ timestamp: 1n, price: 10_000n }]);
  assertReplayError(() => flashLoansAllowed(single.byteLength, single, 100n), 'TOO_FEW_SAMPLES');

  assertReplayError(
    () =>
      replayVolatility([
        { timestamp: 1n, price: 100n },
        { timestamp: 1n, price: 200n },
      ]),
    'NON_MONOTONIC_TIMESTAMP',
    1,
  );
  assertReplayError(
    () =>
      replayVolatility([
        { timestamp: 2n, price: 100n },
        { timestamp: 1n, price: 200n },
      ]),
    'NON_MONOTONIC_TIMESTAMP',
    1,
  );
  assertReplayError(
    () =>
      replayVolatility([
        { timestamp: 1n, price: 100n },
        { timestamp: 2n, price: 0n },
      ]),
    'INVALID_PRICE',
    1,
  );
  assertReplayError(
    () =>
      replayVolatility([
        { timestamp: 1n, price: -5n },
        { timestamp: 2n, price: 10n },
      ]),
    'INVALID_PRICE',
    0,
  );

  const i128Max = (1n << 127n) - 1n;
  assertReplayError(
    () =>
      replayVolatility([
        { timestamp: 1n, price: 1n },
        { timestamp: 2n, price: i128Max },
      ]),
    'OVERFLOW',
    1,
  );
  assertReplayError(() => encodeReplay([{ timestamp: -1n, price: 1n }]), 'OVERFLOW', 0);
  assertReplayError(() => encodeReplay([{ timestamp: 1n, price: i128Max + 1n }]), 'OVERFLOW', 0);
});

test('emits observability hooks and fails closed on negative maxReturnBps', () => {
  const payload = encodeReplay([
    { timestamp: 10n, price: 10_000n },
    { timestamp: 20n, price: 10_050n },
  ]);

  const evaluated: Array<{ samples: number; maxAbsReturnBps: bigint; durationMs: number }> = [];
  const decisions: Array<{ allowed: boolean; maxReturnBps: bigint; maxAbsReturnBps: bigint }> = [];
  const rejected: Array<{ code: string }> = [];

  const hooks = {
    onReplayEvaluated: (e: { samples: number; maxAbsReturnBps: bigint; durationMs: number }) =>
      evaluated.push(e),
    onFlashLoanGateDecision: (e: {
      allowed: boolean;
      maxReturnBps: bigint;
      maxAbsReturnBps: bigint;
    }) => decisions.push(e),
    onReplayRejected: (e: { code: string }) => rejected.push(e),
  };

  const decision = evaluateFlashLoanGate(payload.byteLength, payload, 50n, hooks);
  assert.equal(decision.allowed, true);
  assert.equal(decision.stats.maxAbsReturnBps, 50n);
  assert.equal(evaluated.length, 1);
  assert.ok(evaluated[0]!.durationMs >= 0);
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0]!.allowed, true);

  const closed = evaluateFlashLoanGate(payload.byteLength, payload, -1n, hooks);
  assert.equal(closed.allowed, false);

  assertReplayError(() => decodeReplay(5, payload, hooks), 'LENGTH_MISMATCH');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0]!.code, 'LENGTH_MISMATCH');
});
