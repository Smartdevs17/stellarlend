/**
 * Pure BigInt mirror of `contracts/flashloan/volatility_replay` (issue #1989).
 *
 * Enforces the exact same payload ceilings, big-endian binary layout
 * (`u64 timestamp || i128 price`), strict timestamp monotonicity, positive
 * price invariants, and checked `i128` arithmetic as the `no_std` Rust crate.
 */

export const BPS_DENOMINATOR = 10_000n;
/** Encoded size of one sample: u64 timestamp (8 B) + i128 price (16 B). */
export const SAMPLE_BYTES = 24;
export const MAX_REPLAY_SAMPLES = 256;
export const MAX_REPLAY_BYTES = MAX_REPLAY_SAMPLES * SAMPLE_BYTES;

const U64_MAX = (1n << 64n) - 1n;
const I128_MIN = -(1n << 127n);
const I128_MAX = (1n << 127n) - 1n;
const U128_MOD = 1n << 128n;
const I128_SIGN_BIT = 1n << 127n;

export type VolatilityReplayErrorCode =
  | 'CONTENT_TOO_LARGE'
  | 'LENGTH_MISMATCH'
  | 'MALFORMED'
  | 'TOO_FEW_SAMPLES'
  | 'NON_MONOTONIC_TIMESTAMP'
  | 'INVALID_PRICE'
  | 'OVERFLOW';

export class VolatilityReplayError extends Error {
  readonly code: VolatilityReplayErrorCode;
  readonly details?: Readonly<Record<string, number | bigint | string>>;

  constructor(
    code: VolatilityReplayErrorCode,
    message: string,
    details?: Readonly<Record<string, number | bigint | string>>,
  ) {
    super(message);
    this.name = 'VolatilityReplayError';
    this.code = code;
    this.details = details;
  }
}

export interface ReplaySample {
  timestamp: bigint;
  price: bigint;
}

export interface VolatilityStats {
  samples: number;
  /** Largest absolute step-to-step return, in basis points. */
  maxAbsReturnBps: bigint;
  /** Mean absolute step-to-step return, in basis points (floored). */
  meanAbsReturnBps: bigint;
}

export interface ReplayGateDecision {
  allowed: boolean;
  maxReturnBps: bigint;
  stats: VolatilityStats;
}

export interface VolatilityReplayHooks {
  onReplayEvaluated?: (event: {
    samples: number;
    maxAbsReturnBps: bigint;
    meanAbsReturnBps: bigint;
    durationMs: number;
  }) => void;
  onReplayRejected?: (event: {
    code: VolatilityReplayErrorCode;
    message: string;
    details?: Readonly<Record<string, number | bigint | string>>;
  }) => void;
  onFlashLoanGateDecision?: (event: {
    allowed: boolean;
    maxReturnBps: bigint;
    maxAbsReturnBps: bigint;
    samples: number;
    durationMs: number;
  }) => void;
}

function reject(
  code: VolatilityReplayErrorCode,
  message: string,
  hooks?: VolatilityReplayHooks,
  details?: Readonly<Record<string, number | bigint | string>>,
): never {
  hooks?.onReplayRejected?.({ code, message, details });
  throw new VolatilityReplayError(code, message, details);
}

/**
 * Encode samples into the big-endian `u64 timestamp || i128 price` wire format
 * expected by `contracts/flashloan/volatility_replay`.
 */
export function encodeReplay(samples: readonly ReplaySample[]): Uint8Array {
  if (samples.length > MAX_REPLAY_SAMPLES) {
    throw new VolatilityReplayError(
      'CONTENT_TOO_LARGE',
      `Sample count ${samples.length} exceeds MAX_REPLAY_SAMPLES (${MAX_REPLAY_SAMPLES})`,
      { declared: samples.length * SAMPLE_BYTES, max: MAX_REPLAY_BYTES },
    );
  }

  const out = new Uint8Array(samples.length * SAMPLE_BYTES);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i]!;
    if (sample.timestamp < 0n || sample.timestamp > U64_MAX) {
      throw new VolatilityReplayError(
        'OVERFLOW',
        `Sample ${i} timestamp ${sample.timestamp} is outside u64 range`,
        { index: i },
      );
    }
    if (sample.price < I128_MIN || sample.price > I128_MAX) {
      throw new VolatilityReplayError(
        'OVERFLOW',
        `Sample ${i} price ${sample.price} is outside i128 range`,
        { index: i },
      );
    }

    const base = i * SAMPLE_BYTES;
    view.setBigUint64(base, sample.timestamp, false);

    const unsignedPrice = sample.price < 0n ? sample.price + U128_MOD : sample.price;
    view.setBigUint64(base + 8, unsignedPrice >> 64n, false);
    view.setBigUint64(base + 16, unsignedPrice & U64_MAX, false);
  }

  return out;
}

/**
 * Decode a big-endian `u64 timestamp || i128 price` payload after checking
 * declared content length and byte-size ceilings.
 */
export function decodeReplay(
  declaredLen: number,
  payload: Uint8Array,
  hooks?: VolatilityReplayHooks,
): ReplaySample[] {
  if (!Number.isInteger(declaredLen) || declaredLen < 0) {
    reject('MALFORMED', `Declared length ${declaredLen} must be a non-negative integer`, hooks);
  }
  if (declaredLen > MAX_REPLAY_BYTES) {
    reject(
      'CONTENT_TOO_LARGE',
      `Declared length ${declaredLen} exceeds MAX_REPLAY_BYTES (${MAX_REPLAY_BYTES})`,
      hooks,
      { declared: declaredLen, max: MAX_REPLAY_BYTES },
    );
  }
  if (payload.byteLength !== declaredLen) {
    reject(
      'LENGTH_MISMATCH',
      `Payload length ${payload.byteLength} does not match declared length ${declaredLen}`,
      hooks,
      { declared: declaredLen, actual: payload.byteLength },
    );
  }
  if (payload.byteLength % SAMPLE_BYTES !== 0) {
    reject(
      'MALFORMED',
      `Payload length ${payload.byteLength} is not a multiple of ${SAMPLE_BYTES} bytes`,
      hooks,
    );
  }

  const count = payload.byteLength / SAMPLE_BYTES;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const samples: ReplaySample[] = new Array(count);

  for (let i = 0; i < count; i++) {
    const base = i * SAMPLE_BYTES;
    const timestamp = view.getBigUint64(base, false);
    const hi = view.getBigUint64(base + 8, false);
    const lo = view.getBigUint64(base + 16, false);
    const unsignedPrice = (hi << 64n) | lo;
    const price = unsignedPrice >= I128_SIGN_BIT ? unsignedPrice - U128_MOD : unsignedPrice;
    samples[i] = { timestamp, price };
  }

  return samples;
}

/**
 * Replay samples and compute volatility statistics.
 * Enforces strictly increasing timestamps, positive prices, and `i128` arithmetic bounds.
 */
export function replayVolatility(
  samples: readonly ReplaySample[],
  hooks?: VolatilityReplayHooks,
): VolatilityStats {
  const startedAt = performance.now();

  if (samples.length > MAX_REPLAY_SAMPLES) {
    reject(
      'CONTENT_TOO_LARGE',
      `Sample count ${samples.length} exceeds MAX_REPLAY_SAMPLES (${MAX_REPLAY_SAMPLES})`,
      hooks,
      { declared: samples.length * SAMPLE_BYTES, max: MAX_REPLAY_BYTES },
    );
  }
  if (samples.length < 2) {
    reject('TOO_FEW_SAMPLES', 'At least 2 samples are required for volatility replay', hooks);
  }

  let maxAbs = 0n;
  let sumAbs = 0n;

  for (let i = 0; i < samples.length; i++) {
    const current = samples[i]!;
    if (current.price <= 0n) {
      reject('INVALID_PRICE', `Sample ${i} has non-positive price ${current.price}`, hooks, {
        index: i,
      });
    }
    if (i === 0) {
      continue;
    }

    const prev = samples[i - 1]!;
    if (current.timestamp <= prev.timestamp) {
      reject(
        'NON_MONOTONIC_TIMESTAMP',
        `Sample ${i} timestamp ${current.timestamp} is not strictly greater than ${prev.timestamp}`,
        hooks,
        { index: i },
      );
    }

    const rawDiff = current.price - prev.price;
    if (rawDiff < I128_MIN || rawDiff > I128_MAX) {
      reject('OVERFLOW', `Price delta at sample ${i} overflows i128`, hooks, { index: i });
    }
    const diff = rawDiff < 0n ? -rawDiff : rawDiff;
    if (diff > I128_MAX) {
      reject('OVERFLOW', `Absolute price delta at sample ${i} overflows i128`, hooks, { index: i });
    }

    const scaled = diff * BPS_DENOMINATOR;
    if (scaled > I128_MAX) {
      reject('OVERFLOW', `Scaled return at sample ${i} overflows i128`, hooks, { index: i });
    }

    const ret = scaled / prev.price;
    if (ret > maxAbs) {
      maxAbs = ret;
    }

    const nextSum = sumAbs + ret;
    if (nextSum > I128_MAX) {
      reject('OVERFLOW', `Cumulative return at sample ${i} overflows i128`, hooks, { index: i });
    }
    sumAbs = nextSum;
  }

  const steps = BigInt(samples.length - 1);
  const stats: VolatilityStats = {
    samples: samples.length,
    maxAbsReturnBps: maxAbs,
    meanAbsReturnBps: sumAbs / steps,
  };

  hooks?.onReplayEvaluated?.({
    samples: stats.samples,
    maxAbsReturnBps: stats.maxAbsReturnBps,
    meanAbsReturnBps: stats.meanAbsReturnBps,
    durationMs: performance.now() - startedAt,
  });

  return stats;
}

/**
 * Evaluate the flash-loan volatility gate and return both the decision and
 * computed volatility statistics. Any replay error throws (fail closed).
 */
export function evaluateFlashLoanGate(
  declaredLen: number,
  payload: Uint8Array,
  maxReturnBps: bigint,
  hooks?: VolatilityReplayHooks,
): ReplayGateDecision {
  const startedAt = performance.now();
  const samples = decodeReplay(declaredLen, payload, hooks);
  const stats = replayVolatility(samples, hooks);
  const allowed = stats.maxAbsReturnBps <= maxReturnBps;

  hooks?.onFlashLoanGateDecision?.({
    allowed,
    maxReturnBps,
    maxAbsReturnBps: stats.maxAbsReturnBps,
    samples: stats.samples,
    durationMs: performance.now() - startedAt,
  });

  return {
    allowed,
    maxReturnBps,
    stats,
  };
}

/**
 * Flash loans stay open only while the worst step return is within `maxReturnBps`.
 * Any replay error throws (fail closed).
 */
export function flashLoansAllowed(
  declaredLen: number,
  payload: Uint8Array,
  maxReturnBps: bigint,
  hooks?: VolatilityReplayHooks,
): boolean {
  return evaluateFlashLoanGate(declaredLen, payload, maxReturnBps, hooks).allowed;
}
