import { createHash, randomBytes } from 'node:crypto';

export const BPS_DENOMINATOR = 10_000n;

export type PoolInvariantErrorCode =
  | 'INVALID_CONFIG'
  | 'CHALLENGE_NOT_FOUND'
  | 'CHALLENGE_EXPIRED'
  | 'CHALLENGE_MISMATCH'
  | 'ORIGIN_MISMATCH'
  | 'INVALID_TYPE'
  | 'USER_NOT_PRESENT'
  | 'USER_NOT_VERIFIED'
  | 'SIGN_COUNT_REGRESSION'
  | 'COOLDOWN_ACTIVE'
  | 'RATE_LIMITED'
  | 'INVALID_POOL_STATE'
  | 'SOLVENCY_VIOLATION'
  | 'UNDERCOLLATERALIZED';

export class PoolInvariantError extends Error {
  public readonly code: PoolInvariantErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: PoolInvariantErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'PoolInvariantError';
    this.code = code;
    this.details = details;
  }
}

export interface InvariantLogger {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

export interface InvariantMetrics {
  increment(name: string, labels?: Record<string, string | number>, value?: number): void;
}

export interface WebAuthnStepUpAssertion {
  credentialId: string;
  /** UTF-8 JSON string of WebAuthn clientDataJSON. */
  clientDataJSON: string;
  /** Bitfield from WebAuthn authenticatorData (UP = 0x01, UV = 0x04). */
  authenticatorFlags: number;
  /** Monotonic authenticator signature counter. */
  signCount: number;
}

export interface PoolAccountingSnapshot {
  totalDeposits: bigint;
  totalBorrows: bigint;
  totalReserves: bigint;
  totalCollateralValue: bigint;
  minCollateralRatioBps: number;
}

export interface PoolInvariantCheckOutcome {
  utilizationBps: number;
  collateralRatioBps: number;
  surplus: bigint;
  checkedAtMs: number;
  credentialHash: string;
}

export interface PoolInvariantServiceOptions {
  expectedOrigin: string;
  windowMs?: number;
  maxChecksPerWindow?: number;
  cooldownMs?: number;
  challengeTtlMs?: number;
  nowMs?: () => number;
  logger?: InvariantLogger;
  metrics?: InvariantMetrics;
}

interface PendingChallenge {
  principalId: string;
  challenge: string;
  expiresAtMs: number;
}

interface PrincipalState {
  timestampsMs: number[];
  lastCheckMs: number | null;
  signCounts: Map<string, number>;
}

const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;

/**
 * Governance-level pool invariant verification service gated behind
 * step-up WebAuthn assertions and per-principal sliding-window rate limits (issue #1986).
 */
export class PoolInvariantCheckService {
  private readonly expectedOrigin: string;
  private readonly windowMs: number;
  private readonly maxChecksPerWindow: number;
  private readonly cooldownMs: number;
  private readonly challengeTtlMs: number;
  private readonly nowMs: () => number;
  private readonly logger?: InvariantLogger;
  private readonly metrics?: InvariantMetrics;

  private readonly pendingChallenges = new Map<string, PendingChallenge>();
  private readonly principals = new Map<string, PrincipalState>();

  constructor(options: PoolInvariantServiceOptions) {
    if (!options.expectedOrigin) {
      throw new PoolInvariantError('INVALID_CONFIG', 'expectedOrigin is required');
    }
    this.expectedOrigin = options.expectedOrigin;
    this.windowMs = options.windowMs ?? 60_000;
    this.maxChecksPerWindow = options.maxChecksPerWindow ?? 5;
    this.cooldownMs = options.cooldownMs ?? 5_000;
    this.challengeTtlMs = options.challengeTtlMs ?? 30_000;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.logger = options.logger;
    this.metrics = options.metrics;

    if (
      this.windowMs <= 0 ||
      this.maxChecksPerWindow <= 0 ||
      this.cooldownMs < 0 ||
      this.challengeTtlMs <= 0
    ) {
      throw new PoolInvariantError('INVALID_CONFIG', 'Rate-limit and TTL values must be positive');
    }
  }

  /** Issues a single-use step-up WebAuthn challenge bound to `principalId`. */
  public issueStepUpChallenge(principalId: string): { challenge: string; expiresAtMs: number } {
    const challenge = randomBytes(32).toString('base64url');
    const expiresAtMs = this.nowMs() + this.challengeTtlMs;
    this.pendingChallenges.set(challenge, { principalId, challenge, expiresAtMs });
    return { challenge, expiresAtMs };
  }

  /** Verifies WebAuthn step-up assertion, enforces rate limit, and checks pool invariants. */
  public runInvariantCheck(
    principalId: string,
    assertion: WebAuthnStepUpAssertion,
    snapshot: PoolAccountingSnapshot,
  ): PoolInvariantCheckOutcome {
    const now = this.nowMs();

    // 1. Parse and validate clientDataJSON
    let clientData: { type?: unknown; challenge?: unknown; origin?: unknown };
    try {
      clientData = JSON.parse(assertion.clientDataJSON) as {
        type?: unknown;
        challenge?: unknown;
        origin?: unknown;
      };
    } catch {
      return this.fail('CHALLENGE_MISMATCH', 'Malformed WebAuthn clientDataJSON', principalId);
    }

    if (clientData.type !== 'webauthn.get') {
      return this.fail('INVALID_TYPE', 'WebAuthn clientData.type must be webauthn.get', principalId);
    }
    if (clientData.origin !== this.expectedOrigin) {
      return this.fail('ORIGIN_MISMATCH', 'WebAuthn origin mismatch', principalId, {
        expectedOrigin: this.expectedOrigin,
        actualOrigin: clientData.origin,
      });
    }
    if (typeof clientData.challenge !== 'string') {
      return this.fail('CHALLENGE_MISMATCH', 'Missing challenge in clientDataJSON', principalId);
    }

    const pending = this.pendingChallenges.get(clientData.challenge);
    if (!pending || pending.principalId !== principalId) {
      return this.fail('CHALLENGE_NOT_FOUND', 'Unknown or mismatched step-up challenge', principalId);
    }
    // Single-use: consume challenge immediately
    this.pendingChallenges.delete(clientData.challenge);
    if (now > pending.expiresAtMs) {
      return this.fail('CHALLENGE_EXPIRED', 'WebAuthn step-up challenge expired', principalId);
    }

    // 2. Enforce UP and UV authenticator flags
    if ((assertion.authenticatorFlags & FLAG_USER_PRESENT) === 0) {
      return this.fail('USER_NOT_PRESENT', 'WebAuthn UP flag not set', principalId);
    }
    if ((assertion.authenticatorFlags & FLAG_USER_VERIFIED) === 0) {
      return this.fail('USER_NOT_VERIFIED', 'Step-up WebAuthn UV flag required', principalId);
    }

    // 3. Enforce monotonic signCount per credential
    const principal = this.getOrCreatePrincipal(principalId);
    const prevSignCount = principal.signCounts.get(assertion.credentialId);
    if (prevSignCount !== undefined && assertion.signCount <= prevSignCount) {
      return this.fail('SIGN_COUNT_REGRESSION', 'Authenticator signCount did not advance', principalId, {
        previous: prevSignCount,
        actual: assertion.signCount,
      });
    }

    // 4. Enforce cooldown and sliding-window rate limit
    if (principal.lastCheckMs !== null && this.cooldownMs > 0) {
      const elapsed = now - principal.lastCheckMs;
      if (elapsed < this.cooldownMs) {
        return this.fail('COOLDOWN_ACTIVE', 'Pool invariant check cooldown active', principalId, {
          retryAfterMs: this.cooldownMs - elapsed,
        });
      }
    }

    const windowCutoff = now - this.windowMs;
    principal.timestampsMs = principal.timestampsMs.filter((ts) => ts > windowCutoff);
    if (principal.timestampsMs.length >= this.maxChecksPerWindow) {
      const oldest = principal.timestampsMs[0] ?? now;
      return this.fail('RATE_LIMITED', 'Pool invariant check rate limit exceeded', principalId, {
        retryAfterMs: Math.max(0, oldest + this.windowMs - now),
      });
    }

    // Record accepted step-up & rate-limit consumption
    principal.signCounts.set(assertion.credentialId, assertion.signCount);
    principal.lastCheckMs = now;
    principal.timestampsMs.push(now);

    // 5. Evaluate pool accounting invariants
    const outcome = evaluatePoolInvariants(snapshot);
    const credentialHash = createHash('sha256')
      .update(assertion.credentialId)
      .digest('hex')
      .slice(0, 16);

    this.metrics?.increment('governance_pool_invariant_check_total', { outcome: 'passed' });
    this.logger?.info('governance.pool_invariant_check.passed', {
      principalId,
      credentialHash,
      utilizationBps: outcome.utilizationBps,
      collateralRatioBps: outcome.collateralRatioBps,
    });

    return {
      ...outcome,
      checkedAtMs: now,
      credentialHash,
    };
  }

  private getOrCreatePrincipal(principalId: string): PrincipalState {
    let state = this.principals.get(principalId);
    if (!state) {
      state = { timestampsMs: [], lastCheckMs: null, signCounts: new Map() };
      this.principals.set(principalId, state);
    }
    return state;
  }

  private fail(
    code: PoolInvariantErrorCode,
    message: string,
    principalId: string,
    details?: Record<string, unknown>,
  ): never {
    this.metrics?.increment('governance_pool_invariant_check_total', {
      outcome: 'rejected',
      reason: code,
    });
    this.logger?.warn('governance.pool_invariant_check.rejected', {
      principalId,
      code,
      ...details,
    });
    throw new PoolInvariantError(code, message, details);
  }
}

/**
 * Pure pool accounting invariant check matching `contracts/positions/pool_invariant_check`.
 */
export function evaluatePoolInvariants(snapshot: PoolAccountingSnapshot): {
  utilizationBps: number;
  collateralRatioBps: number;
  surplus: bigint;
} {
  if (
    snapshot.totalDeposits < 0n ||
    snapshot.totalBorrows < 0n ||
    snapshot.totalReserves < 0n ||
    snapshot.totalCollateralValue < 0n
  ) {
    throw new PoolInvariantError('INVALID_POOL_STATE', 'Pool balances cannot be negative');
  }

  const liabilities = snapshot.totalBorrows + snapshot.totalReserves;
  if (liabilities > snapshot.totalDeposits) {
    throw new PoolInvariantError('SOLVENCY_VIOLATION', 'Pool liabilities exceed deposits', {
      totalDeposits: snapshot.totalDeposits.toString(),
      liabilities: liabilities.toString(),
    });
  }

  const surplus = snapshot.totalDeposits - liabilities;
  const utilizationBps =
    snapshot.totalDeposits === 0n
      ? 0
      : Number((snapshot.totalBorrows * BPS_DENOMINATOR) / snapshot.totalDeposits);

  const collateralRatioBps =
    snapshot.totalBorrows === 0n
      ? Number.MAX_SAFE_INTEGER
      : Number((snapshot.totalCollateralValue * BPS_DENOMINATOR) / snapshot.totalBorrows);

  if (snapshot.totalBorrows > 0n && collateralRatioBps < snapshot.minCollateralRatioBps) {
    throw new PoolInvariantError('UNDERCOLLATERALIZED', 'Pool collateral ratio below minimum', {
      collateralRatioBps,
      minCollateralRatioBps: snapshot.minCollateralRatioBps,
    });
  }

  return { utilizationBps, collateralRatioBps, surplus };
}
