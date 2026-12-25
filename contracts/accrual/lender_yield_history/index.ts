/**
 * contracts/accrual/lender_yield_history/index.ts
 *
 * Canonical lender yield history module (issue #1911).
 *
 * History is encoded as fixed 16-byte big-endian records:
 *   bytes 0–7:  timestamp_secs (u64, big-endian)
 *   bytes 8–15: yield_bps      (u64, big-endian, max 100 000)
 *
 * The validation pipeline enforces, in this order:
 *   1. Byte ceiling before reading a single record.
 *   2. Content-Length match before accumulating a streamed body.
 *   3. Record count (2–128).
 *   4. Signature over the exact encoded bytes (Ed25519 via injectable verifier).
 *   5. Monotonic timestamps, no future records, freshness window.
 *   6. Per-record yield ceiling.
 *
 * Observability is wired through an injectable `onDecision` sink that records
 * only the outcome code, never payload data.
 */
import { verify, type KeyObject } from 'node:crypto';

// ── constants ────────────────────────────────────────────────────────────────

export const YIELD_RECORD_BYTES = 16;
export const MAX_YIELD_RECORDS = 128;
export const MIN_YIELD_RECORDS = 2;
export const MAX_YIELD_HISTORY_BYTES = YIELD_RECORD_BYTES * MAX_YIELD_RECORDS;
/** Hard ceiling on the yield rate. 100 000 bps = 1 000 %. */
export const MAX_YIELD_BPS = 100_000;

// ── error types ──────────────────────────────────────────────────────────────

export type YieldHistoryErrorCode =
  | 'too_large'
  | 'length_mismatch'
  | 'malformed'
  | 'too_few_records'
  | 'bad_signature'
  | 'non_monotonic_time'
  | 'future_record'
  | 'stale_history'
  | 'yield_out_of_bounds';

export class YieldHistoryError extends Error {
  readonly code: YieldHistoryErrorCode;
  constructor(code: YieldHistoryErrorCode, message: string) {
    super(message);
    this.name = 'YieldHistoryError';
    this.code = code;
  }
}

// ── value types ──────────────────────────────────────────────────────────────

export interface YieldPoint {
  /** Unix timestamp in seconds, strictly increasing across the history. */
  readonly timestampSecs: number;
  /** Annualised yield rate in basis points (0–100 000). */
  readonly yieldBps: number;
}

export interface YieldHistoryResponse {
  headers: { get(name: string): string | null };
  body: AsyncIterable<Uint8Array> | null;
  /** Called to abort the transfer when a ceiling is hit. */
  cancel?: () => void;
}

// ── streamed body reader ──────────────────────────────────────────────────────

/**
 * Read the HTTP body within hard byte ceilings.
 *
 * Checks `Content-Length` before accumulating any bytes; cancels the stream
 * the moment it would exceed the declared length or the ceiling.
 */
export async function readYieldHistoryBody(
  response: YieldHistoryResponse,
  maxBytes = MAX_YIELD_HISTORY_BYTES,
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new YieldHistoryError('too_large', 'invalid byte ceiling');
  }
  const ceiling = Math.min(maxBytes, MAX_YIELD_HISTORY_BYTES);

  const rawLength = response.headers.get('content-length');
  if (rawLength === null) {
    throw new YieldHistoryError('length_mismatch', 'Content-Length is required');
  }
  if (!/^\d{1,10}$/.test(rawLength.trim())) {
    throw new YieldHistoryError('malformed', 'Content-Length must be a plain integer');
  }
  const declared = Number(rawLength.trim());
  if (!Number.isSafeInteger(declared) || declared > ceiling) {
    throw new YieldHistoryError('too_large', 'history exceeds byte ceiling');
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      total += chunk.byteLength;
      if (total > declared || total > ceiling) {
        response.cancel?.();
        throw new YieldHistoryError(
          total > ceiling ? 'too_large' : 'length_mismatch',
          'stream exceeds declared history length',
        );
      }
      chunks.push(chunk);
    }
  }
  if (total !== declared) {
    throw new YieldHistoryError('length_mismatch', 'body length does not match Content-Length');
  }

  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

// ── payload validator ─────────────────────────────────────────────────────────

/**
 * Decode and validate a raw yield-history payload without signature checks.
 *
 * Use `verifySignedYieldHistory` in production; this function is exposed for
 * unit tests and to allow callers that handle signature verification separately.
 */
export function validateYieldHistory(
  payload: Uint8Array,
  nowSecs: number,
  maxAgeSecs: number,
): YieldPoint[] {
  if (payload.byteLength > MAX_YIELD_HISTORY_BYTES) {
    throw new YieldHistoryError('too_large', 'history exceeds byte ceiling');
  }
  if (!Number.isSafeInteger(nowSecs) || nowSecs < 0 || !Number.isSafeInteger(maxAgeSecs) || maxAgeSecs < 1) {
    throw new YieldHistoryError('malformed', 'clock and age must be non-negative safe integers');
  }
  if (payload.byteLength % YIELD_RECORD_BYTES !== 0) {
    throw new YieldHistoryError('malformed', 'payload is not a whole number of records');
  }
  const count = payload.byteLength / YIELD_RECORD_BYTES;
  if (count < MIN_YIELD_RECORDS) {
    throw new YieldHistoryError('too_few_records', 'history needs at least two records');
  }
  if (count > MAX_YIELD_RECORDS) {
    throw new YieldHistoryError('too_large', 'history has too many records');
  }

  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const points: YieldPoint[] = [];
  let previous = 0;

  for (let i = 0; i < count; i++) {
    const timestamp = view.getBigUint64(i * YIELD_RECORD_BYTES, false);
    const rate = view.getBigUint64(i * YIELD_RECORD_BYTES + 8, false);

    if (timestamp > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new YieldHistoryError('malformed', 'timestamp exceeds safe integer range');
    }
    const timestampSecs = Number(timestamp);

    if (i > 0 && timestampSecs <= previous) {
      throw new YieldHistoryError('non_monotonic_time', 'timestamps must strictly increase');
    }
    if (timestampSecs > nowSecs) {
      throw new YieldHistoryError('future_record', 'history contains a future record');
    }
    if (rate > BigInt(MAX_YIELD_BPS)) {
      throw new YieldHistoryError('yield_out_of_bounds', 'yield rate exceeds the hard ceiling');
    }

    points.push({ timestampSecs, yieldBps: Number(rate) });
    previous = timestampSecs;
  }

  if (nowSecs - previous > maxAgeSecs) {
    throw new YieldHistoryError('stale_history', 'latest history record is stale');
  }
  return points;
}

// ── signed entry-point ────────────────────────────────────────────────────────

/**
 * Verify the Ed25519 signature over the exact encoded bytes, then decode and
 * validate the history.
 *
 * The `onDecision` sink receives only the outcome code—never the payload or
 * signature—so it is safe to route to logs or metrics.
 */
export function verifySignedYieldHistory(
  declaredLength: number,
  payload: Uint8Array,
  signature: Uint8Array,
  publicKey: KeyObject | string | Buffer,
  nowSecs: number,
  maxAgeSecs: number,
  onDecision?: (code: string) => void,
): YieldPoint[] {
  try {
    if (
      !Number.isSafeInteger(declaredLength) ||
      declaredLength < 0 ||
      declaredLength > MAX_YIELD_HISTORY_BYTES
    ) {
      throw new YieldHistoryError('too_large', 'declared history length exceeds byte ceiling');
    }
    if (declaredLength !== payload.byteLength) {
      throw new YieldHistoryError('length_mismatch', 'declared history length differs from payload');
    }
    if (payload.byteLength % YIELD_RECORD_BYTES !== 0) {
      throw new YieldHistoryError('malformed', 'payload is not a whole number of records');
    }
    if (
      signature.byteLength !== 64 ||
      !verify(null, Buffer.from(payload), publicKey, Buffer.from(signature))
    ) {
      throw new YieldHistoryError('bad_signature', 'history signature is invalid');
    }

    const points = validateYieldHistory(payload, nowSecs, maxAgeSecs);
    onDecision?.('accepted');
    return points;
  } catch (error) {
    const rejection =
      error instanceof YieldHistoryError
        ? error
        : new YieldHistoryError('bad_signature', 'history verification failed');
    onDecision?.(rejection.code);
    throw rejection;
  }
}

// ── deterministic fuzz helper ────────────────────────────────────────────────

export interface YieldFuzzReport {
  iterations: number;
  passed: boolean;
  failures: string[];
}

/**
 * Generate reproducible valid and malformed history payloads for invariant checks.
 * Uses a simple xorshift32 PRNG seeded with `seed`.
 */
export function runYieldHistoryFuzz(seed: number, iterations: number): YieldFuzzReport {
  let state = (seed >>> 0) || 1;
  const next = (): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };

  const failures: string[] = [];

  for (let n = 0; n < iterations; n++) {
    const count = 2 + Math.floor(next() * 16);
    const bytes = new Uint8Array(count * YIELD_RECORD_BYTES);
    const view = new DataView(bytes.buffer);
    let timestamp = 1 + Math.floor(next() * 10);

    for (let i = 0; i < count; i++) {
      timestamp += 1 + Math.floor(next() * 100);
      view.setBigUint64(i * YIELD_RECORD_BYTES, BigInt(timestamp), false);
      view.setBigUint64(
        i * YIELD_RECORD_BYTES + 8,
        BigInt(Math.floor(next() * (MAX_YIELD_BPS + 1))),
        false,
      );
    }

    try {
      if (validateYieldHistory(bytes, timestamp + 10, 2_000).length !== count) {
        failures.push(`count mismatch at ${n}`);
      }
    } catch (error) {
      failures.push(`valid sample rejected at ${n}: ${String(error)}`);
    }

    // Every fifth iteration exercises malformed-payload rejection.
    if (n % 5 === 0) {
      try {
        validateYieldHistory(bytes.slice(0, -1), timestamp + 10, 2_000);
        failures.push(`malformed payload accepted at ${n}`);
      } catch {
        // Expected — malformed input must be rejected.
      }
    }
  }

  return { iterations, passed: failures.length === 0, failures };
}
