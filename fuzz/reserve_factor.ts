export const BPS_DENOMINATOR = 10_000n;
export const DEFAULT_MAX_RESERVE_FACTOR_BPS = 5_000;
export const DEFAULT_MAX_STEP_BPS = 1_000;

export type ReserveFactorErrorCode =
  | 'UNAUTHORIZED_ADMIN'
  | 'INVALID_BOUNDS'
  | 'EXCEEDS_CAP'
  | 'STEP_TOO_LARGE'
  | 'COOLDOWN_NOT_ELAPSED'
  | 'NEGATIVE_INTEREST';

export class ReserveFactorError extends Error {
  public readonly code: ReserveFactorErrorCode;

  constructor(code: ReserveFactorErrorCode, message: string) {
    super(message);
    this.name = 'ReserveFactorError';
    this.code = code;
  }
}

export interface ReserveFactorConfig {
  factorBps: number;
  maxFactorBps: number;
  maxStepBps: number;
  minUpdateIntervalSecs: number;
  lastUpdatedSecs: number;
}

export interface InterestSplit {
  protocolReserve: bigint;
  supplierYield: bigint;
}

/** Validates reserve factor configuration bounds for CI gates. */
export function validateReserveFactorConfig(config: ReserveFactorConfig): void {
  if (
    !Number.isInteger(config.factorBps) ||
    !Number.isInteger(config.maxFactorBps) ||
    !Number.isInteger(config.maxStepBps) ||
    config.factorBps < 0 ||
    config.maxFactorBps < 0 ||
    config.maxStepBps < 0 ||
    config.maxFactorBps > Number(BPS_DENOMINATOR) ||
    config.factorBps > config.maxFactorBps ||
    (config.maxFactorBps > 0 && config.maxStepBps > config.maxFactorBps)
  ) {
    throw new ReserveFactorError('INVALID_BOUNDS', 'Reserve factor configuration bounds are invalid');
  }
}

/** Mirrors `contracts/admin/reserve_factor` interest split with exact integer conservation. */
export function splitInterest(accruedInterest: bigint, factorBps: number): InterestSplit {
  if (accruedInterest < 0n) {
    throw new ReserveFactorError('NEGATIVE_INTEREST', 'Accrued interest cannot be negative');
  }
  if (!Number.isInteger(factorBps) || factorBps < 0 || factorBps > Number(BPS_DENOMINATOR)) {
    throw new ReserveFactorError('INVALID_BOUNDS', 'factorBps must be an integer in 0..=10000');
  }
  if (accruedInterest === 0n || factorBps === 0) {
    return { protocolReserve: 0n, supplierYield: accruedInterest };
  }
  const protocolReserve = (accruedInterest * BigInt(factorBps)) / BPS_DENOMINATOR;
  const supplierYield = accruedInterest - protocolReserve;
  return { protocolReserve, supplierYield };
}

/** Applies an admin reserve factor update enforcing cap, step, and cooldown guardrails. */
export function applyReserveFactorUpdate(
  config: ReserveFactorConfig,
  isAdmin: boolean,
  newFactorBps: number,
  nowSecs: number,
): ReserveFactorConfig {
  if (!isAdmin) {
    throw new ReserveFactorError('UNAUTHORIZED_ADMIN', 'Admin authorization required');
  }
  if (!Number.isInteger(newFactorBps) || newFactorBps < 0 || newFactorBps > config.maxFactorBps) {
    throw new ReserveFactorError(
      'EXCEEDS_CAP',
      `Requested reserve factor ${newFactorBps} exceeds cap ${config.maxFactorBps}`,
    );
  }
  const delta = Math.abs(config.factorBps - newFactorBps);
  if (config.maxStepBps > 0 && delta > config.maxStepBps) {
    throw new ReserveFactorError(
      'STEP_TOO_LARGE',
      `Delta ${delta} exceeds max step ${config.maxStepBps}`,
    );
  }
  const elapsed = Math.max(0, nowSecs - config.lastUpdatedSecs);
  if (elapsed < config.minUpdateIntervalSecs) {
    throw new ReserveFactorError(
      'COOLDOWN_NOT_ELAPSED',
      `Cooldown active (${config.minUpdateIntervalSecs - elapsed}s remaining)`,
    );
  }
  return {
    ...config,
    factorBps: newFactorBps,
    lastUpdatedSecs: nowSecs,
  };
}

/** Deterministic PRNG (Mulberry32) for reproducible CI fuzzing. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 0x1_0000_0000;
  };
}

export interface FuzzOptions {
  seed?: number;
  iterations?: number;
  maxFactorBps?: number;
}

export interface FuzzReport {
  passed: boolean;
  seed: number;
  iterations: number;
  failures: string[];
}

/**
 * Deterministic property/fuzz harness for CI validation of reserve factor invariants (issue #1988).
 */
export function runReserveFactorFuzz(options: FuzzOptions = {}): FuzzReport {
  const seed = options.seed ?? 0x5354_4c44;
  const iterations = options.iterations ?? 1_000;
  const maxFactorBps = options.maxFactorBps ?? DEFAULT_MAX_RESERVE_FACTOR_BPS;
  const rand = mulberry32(seed);
  const failures: string[] = [];

  for (let i = 0; i < iterations; i += 1) {
    const factorA = Math.floor(rand() * (maxFactorBps + 1));
    const factorB = Math.min(maxFactorBps, factorA + Math.floor(rand() * 500));
    const interest = BigInt(Math.floor(rand() * 1_000_000_000)) * BigInt(Math.floor(rand() * 1_000) + 1);

    const splitA = splitInterest(interest, factorA);
    const splitB = splitInterest(interest, factorB);

    if (splitA.protocolReserve + splitA.supplierYield !== interest) {
      failures.push(`iter ${i}: conservation failed for interest=${interest} factor=${factorA}`);
    }
    if (splitA.protocolReserve < 0n || splitA.supplierYield < 0n) {
      failures.push(`iter ${i}: negative split component`);
    }
    if (splitB.protocolReserve < splitA.protocolReserve) {
      failures.push(`iter ${i}: monotonicity violated (${factorA} -> ${factorB})`);
    }
    if (splitA.protocolReserve * BPS_DENOMINATOR > interest * BigInt(factorA)) {
      failures.push(`iter ${i}: protocolReserve rounded up instead of floor`);
    }
  }

  return {
    passed: failures.length === 0,
    seed,
    iterations,
    failures,
  };
}
