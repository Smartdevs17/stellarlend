import {
  BPS_SCALE,
  type BorrowCapDecision,
  type BorrowCapObservability,
  type BorrowCapRejectionCode,
  type BorrowEvaluationRequest,
  type PoolBorrowCapConfig,
  type TenantBorrowCapPolicy,
} from './types';

export class BorrowCapPolicyError extends Error {
  constructor(
    readonly code: BorrowCapRejectionCode,
    message: string,
  ) {
    super(message);
    this.name = 'BorrowCapPolicyError';
  }
}

const IDENTIFIER_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export function validatePoolCapConfig(config: PoolBorrowCapConfig): void {
  if (!config || !IDENTIFIER_PATTERN.test(config.poolId) || !IDENTIFIER_PATTERN.test(config.assetCode)) {
    throw new BorrowCapPolicyError('INVALID_INPUT', 'poolId and assetCode must be non-empty valid identifiers');
  }
  if (typeof config.globalMaxBorrowed !== 'bigint' || config.globalMaxBorrowed <= 0n) {
    throw new BorrowCapPolicyError('INVALID_INPUT', 'globalMaxBorrowed must be a positive bigint');
  }
  if (
    !Number.isInteger(config.defaultTenantShareBps) ||
    config.defaultTenantShareBps <= 0 ||
    config.defaultTenantShareBps > 10_000
  ) {
    throw new BorrowCapPolicyError('INVALID_INPUT', 'defaultTenantShareBps must be in 1..10000');
  }
  if (
    !Number.isInteger(config.softWarningBps) ||
    config.softWarningBps <= 0 ||
    config.softWarningBps > 10_000
  ) {
    throw new BorrowCapPolicyError('INVALID_INPUT', 'softWarningBps must be in 1..10000');
  }
}

export function validateTenantPolicy(policy: TenantBorrowCapPolicy): void {
  if (!policy || !IDENTIFIER_PATTERN.test(policy.tenantId) || !IDENTIFIER_PATTERN.test(policy.poolId)) {
    throw new BorrowCapPolicyError('INVALID_INPUT', 'tenantId and poolId must be non-empty valid identifiers');
  }
  if (!['standard', 'institutional', 'isolated'].includes(policy.tier)) {
    throw new BorrowCapPolicyError('INVALID_INPUT', 'tier must be standard, institutional, or isolated');
  }
  if (policy.hardCapStroops !== undefined && (typeof policy.hardCapStroops !== 'bigint' || policy.hardCapStroops < 0n)) {
    throw new BorrowCapPolicyError('INVALID_INPUT', 'hardCapStroops must be a non-negative bigint');
  }
  if (policy.shareBps !== undefined && (!Number.isInteger(policy.shareBps) || policy.shareBps < 0 || policy.shareBps > 10_000)) {
    throw new BorrowCapPolicyError('INVALID_INPUT', 'shareBps must be an integer in 0..10000');
  }
  if (
    policy.maxSingleDrawStroops !== undefined &&
    (typeof policy.maxSingleDrawStroops !== 'bigint' || policy.maxSingleDrawStroops <= 0n)
  ) {
    throw new BorrowCapPolicyError('INVALID_INPUT', 'maxSingleDrawStroops must be a positive bigint');
  }
  if (policy.cooldownSecs !== undefined && (!Number.isInteger(policy.cooldownSecs) || policy.cooldownSecs < 0)) {
    throw new BorrowCapPolicyError('INVALID_INPUT', 'cooldownSecs must be a non-negative integer');
  }
}

export function computeEffectiveTenantCap(
  pool: PoolBorrowCapConfig,
  policy?: TenantBorrowCapPolicy,
): bigint {
  const shareBps = BigInt(policy?.shareBps ?? pool.defaultTenantShareBps);
  const shareCap = (pool.globalMaxBorrowed * shareBps) / BPS_SCALE;
  if (policy?.hardCapStroops !== undefined) {
    const bounded = policy.hardCapStroops < shareCap && policy.shareBps !== undefined
      ? policy.hardCapStroops
      : policy.hardCapStroops < pool.globalMaxBorrowed
        ? policy.hardCapStroops
        : pool.globalMaxBorrowed;
    return bounded;
  }
  return shareCap < pool.globalMaxBorrowed ? shareCap : pool.globalMaxBorrowed;
}

function toBps(numerator: bigint, denominator: bigint): number {
  if (denominator <= 0n || numerator <= 0n) return 0;
  const raw = (numerator * BPS_SCALE) / denominator;
  return raw > 100_000n ? 100_000 : Number(raw);
}

export function evaluateTenantBorrowCap(
  pool: PoolBorrowCapConfig,
  request: BorrowEvaluationRequest,
  policy?: TenantBorrowCapPolicy,
  obs: BorrowCapObservability = {},
): BorrowCapDecision {
  validatePoolCapConfig(pool);
  if (policy) {
    validateTenantPolicy(policy);
    if (policy.poolId !== pool.poolId || policy.tenantId !== request.tenantId) {
      throw new BorrowCapPolicyError('INVALID_INPUT', 'Tenant policy must match request tenantId and poolId');
    }
  }
  if (
    !IDENTIFIER_PATTERN.test(request.tenantId) ||
    request.poolId !== pool.poolId ||
    typeof request.requestedStroops !== 'bigint' ||
    request.requestedStroops <= 0n ||
    typeof request.currentTenantBorrowed !== 'bigint' ||
    request.currentTenantBorrowed < 0n ||
    typeof request.currentPoolBorrowed !== 'bigint' ||
    request.currentPoolBorrowed < 0n ||
    !Number.isSafeInteger(request.nowSecs)
  ) {
    throw new BorrowCapPolicyError('INVALID_INPUT', 'Malformed borrow evaluation request');
  }

  const tier = policy?.tier ?? 'standard';
  const effectiveCap = computeEffectiveTenantCap(pool, policy);
  const projectedTenant = request.currentTenantBorrowed + request.requestedStroops;
  const projectedPool = request.currentPoolBorrowed + request.requestedStroops;
  const projectedTenantBps = toBps(projectedTenant, effectiveCap > 0n ? effectiveCap : 1n);
  const projectedPoolBps = toBps(projectedPool, pool.globalMaxBorrowed);
  const span = obs.tracer?.startSpan?.('keeper.borrow_cap.evaluate', {
    poolId: pool.poolId,
    tenantId: request.tenantId,
    tier,
  });

  const finalize = (
    allowed: boolean,
    rejectionCode?: BorrowCapRejectionCode,
    reason?: string,
  ): BorrowCapDecision => {
    const tenantBase = allowed ? projectedTenant : request.currentTenantBorrowed;
    const poolBase = allowed ? projectedPool : request.currentPoolBorrowed;
    const remTenant = effectiveCap > tenantBase ? effectiveCap - tenantBase : 0n;
    const remPool = pool.globalMaxBorrowed > poolBase ? pool.globalMaxBorrowed - poolBase : 0n;
    const softWarn =
      allowed &&
      (projectedTenantBps >= pool.softWarningBps || projectedPoolBps >= pool.softWarningBps);

    span?.setAttribute?.('borrow_cap.allowed', allowed);
    if (rejectionCode) span?.setAttribute?.('borrow_cap.rejection_code', rejectionCode);
    span?.end?.();

    if (allowed) {
      obs.metrics?.increment?.('borrow_cap_allowed_total', { poolId: pool.poolId, tier });
      obs.metrics?.gauge?.('borrow_cap_tenant_utilization_bps', projectedTenantBps, {
        poolId: pool.poolId,
        tenantId: request.tenantId,
      });
      if (softWarn) {
        obs.metrics?.increment?.('borrow_cap_soft_warning_total', { poolId: pool.poolId, tier });
        obs.logger?.warn?.('borrow_cap.soft_warning', {
          poolId: pool.poolId,
          tenantId: request.tenantId,
          projectedTenantBps,
          projectedPoolBps,
        });
      } else {
        obs.logger?.info?.('borrow_cap.allowed', {
          poolId: pool.poolId,
          tenantId: request.tenantId,
          projectedTenantBps,
        });
      }
    } else {
      obs.metrics?.increment?.('borrow_cap_rejected_total', {
        poolId: pool.poolId,
        code: rejectionCode ?? 'UNKNOWN',
      });
      obs.logger?.warn?.('borrow_cap.rejected', {
        poolId: pool.poolId,
        tenantId: request.tenantId,
        code: rejectionCode,
      });
    }

    return {
      allowed,
      tenantId: request.tenantId,
      poolId: pool.poolId,
      tier,
      ...(rejectionCode ? { rejectionCode } : {}),
      ...(reason ? { reason } : {}),
      effectiveTenantCap: effectiveCap,
      remainingTenantHeadroom: remTenant,
      remainingPoolHeadroom: remPool,
      projectedTenantUtilizationBps: projectedTenantBps,
      projectedPoolUtilizationBps: projectedPoolBps,
      softWarningTriggered: softWarn,
    };
  };

  if (pool.emergencyFrozen) {
    return finalize(false, 'POOL_EMERGENCY_FROZEN', `Pool ${pool.poolId} borrow operations are frozen`);
  }
  if (policy?.suspended) {
    return finalize(false, 'TENANT_SUSPENDED', `Tenant ${request.tenantId} borrow access is suspended`);
  }
  if (policy?.expiresAtSecs !== undefined && request.nowSecs >= policy.expiresAtSecs) {
    return finalize(false, 'POLICY_EXPIRED', `Tenant policy expired at ${policy.expiresAtSecs}`);
  }
  if (
    policy?.cooldownSecs &&
    policy.cooldownSecs > 0 &&
    request.lastTenantBorrowAtSecs !== undefined &&
    request.nowSecs - request.lastTenantBorrowAtSecs < policy.cooldownSecs
  ) {
    return finalize(false, 'COOLDOWN_ACTIVE', 'Borrow draw cooldown interval has not elapsed');
  }
  if (
    policy?.maxSingleDrawStroops !== undefined &&
    request.requestedStroops > policy.maxSingleDrawStroops
  ) {
    return finalize(false, 'SINGLE_DRAW_LIMIT_EXCEEDED', 'Requested amount exceeds single-draw limit');
  }
  if (projectedTenant > effectiveCap) {
    return finalize(false, 'TENANT_CAP_EXCEEDED', 'Requested amount exceeds per-tenant borrow cap');
  }
  if (projectedPool > pool.globalMaxBorrowed) {
    return finalize(false, 'GLOBAL_POOL_CAP_EXCEEDED', 'Requested amount exceeds global pool borrow cap');
  }

  return finalize(true);
}

export interface TenantHeadroomReport {
  tenantId: string;
  poolId: string;
  tier: TenantBorrowCapPolicy['tier'];
  borrowedStroops: bigint;
  effectiveCapStroops: bigint;
  headroomStroops: bigint;
  utilizationBps: number;
  atOrAboveSoftWarning: boolean;
  exhausted: boolean;
}

export function scanPoolTenantHeadroom(
  pool: PoolBorrowCapConfig,
  snapshots: ReadonlyArray<{ tenantId: string; borrowedStroops: bigint; policy?: TenantBorrowCapPolicy }>,
): TenantHeadroomReport[] {
  validatePoolCapConfig(pool);
  return snapshots.map((item) => {
    if (item.policy) validateTenantPolicy(item.policy);
    const cap = computeEffectiveTenantCap(pool, item.policy);
    const headroom = cap > item.borrowedStroops ? cap - item.borrowedStroops : 0n;
    const utilBps = toBps(item.borrowedStroops, cap > 0n ? cap : 1n);
    return {
      tenantId: item.tenantId,
      poolId: pool.poolId,
      tier: item.policy?.tier ?? 'standard',
      borrowedStroops: item.borrowedStroops,
      effectiveCapStroops: cap,
      headroomStroops: headroom,
      utilizationBps: utilBps,
      atOrAboveSoftWarning: utilBps >= pool.softWarningBps,
      exhausted: headroom === 0n,
    };
  });
}
