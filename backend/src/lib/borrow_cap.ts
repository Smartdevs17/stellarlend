/**
 * Backend per-tenant borrow cap policy manager and reservation ledger (#1871).
 *
 * Coordinates administrative per-tenant borrow cap policies, in-flight draw
 * reservations (preventing concurrent double-draw races across API workers),
 * settlement commits, repayment headroom releases, and structured telemetry.
 */

export const BPS_DENOMINATOR = 10_000n;
export const DEFAULT_RESERVATION_TTL_SECS = 120;

export type TenantTier = 'standard' | 'institutional' | 'isolated';

export type BorrowCapErrorCode =
  | 'UNAUTHORIZED_ADMIN'
  | 'INVALID_PARAMETER'
  | 'UNKNOWN_POOL'
  | 'UNKNOWN_RESERVATION'
  | 'POOL_FROZEN'
  | 'TENANT_SUSPENDED'
  | 'POLICY_EXPIRED'
  | 'COOLDOWN_ACTIVE'
  | 'SINGLE_DRAW_EXCEEDED'
  | 'TENANT_CAP_EXCEEDED'
  | 'POOL_CAP_EXCEEDED';

export class BorrowCapError extends Error {
  constructor(
    readonly code: BorrowCapErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'BorrowCapError';
  }
}

export interface BorrowCapLogger {
  info(event: string, fields: Record<string, unknown>): void;
  warn(event: string, fields: Record<string, unknown>): void;
}

export interface BorrowCapMetrics {
  increment(name: string, labels?: Record<string, string>): void;
  gauge(name: string, value: number, labels?: Record<string, string>): void;
}

export interface BorrowCapTracer {
  startSpan(
    name: string,
    attrs?: Record<string, string | number | boolean>,
  ): { setAttribute?: (k: string, v: string | number | boolean) => void; end: () => void };
}

export interface PoolCapDefinition {
  poolId: string;
  assetCode: string;
  globalCapStroops: bigint;
  defaultTenantShareBps: number;
  softWarningBps: number;
  frozen?: boolean;
}

export interface TenantCapOverride {
  tenantId: string;
  poolId: string;
  tier: TenantTier;
  hardCapStroops?: bigint;
  shareBps?: number;
  maxSingleDrawStroops?: bigint;
  cooldownSecs?: number;
  suspended?: boolean;
  expiresAtSecs?: number;
}

export interface BorrowReservation {
  reservationId: string;
  tenantId: string;
  poolId: string;
  amountStroops: bigint;
  createdAtSecs: number;
  expiresAtSecs: number;
  softWarning: boolean;
}

export interface TenantUtilizationSnapshot {
  tenantId: string;
  poolId: string;
  tier: TenantTier;
  settledBorrowed: bigint;
  reservedInFlight: bigint;
  effectiveCap: bigint;
  availableHeadroom: bigint;
  utilizationBps: number;
  softWarning: boolean;
}

const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

const noopLogger: BorrowCapLogger = { info: () => {}, warn: () => {} };
const noopMetrics: BorrowCapMetrics = { increment: () => {}, gauge: () => {} };
const noopTracer: BorrowCapTracer = { startSpan: () => ({ end: () => {} }) };

function assertValidId(value: string, label: string): void {
  if (typeof value !== 'string' || !SAFE_ID.test(value)) {
    throw new BorrowCapError('INVALID_PARAMETER', `${label} must be a 1..128 safe identifier`);
  }
}

export class BorrowCapPolicyManager {
  private readonly pools = new Map<string, PoolCapDefinition>();
  private readonly policies = new Map<string, TenantCapOverride>();
  private readonly settledTenantDebt = new Map<string, bigint>();
  private readonly settledPoolDebt = new Map<string, bigint>();
  private readonly lastDrawSecs = new Map<string, number>();
  private readonly reservations = new Map<string, BorrowReservation>();
  private nextReservationSeq = 1;

  constructor(
    private readonly logger: BorrowCapLogger = noopLogger,
    private readonly metrics: BorrowCapMetrics = noopMetrics,
    private readonly tracer: BorrowCapTracer = noopTracer,
    private readonly reservationTtlSecs = DEFAULT_RESERVATION_TTL_SECS,
  ) {}

  upsertPoolCap(isAdmin: boolean, def: PoolCapDefinition): void {
    if (!isAdmin) throw new BorrowCapError('UNAUTHORIZED_ADMIN', 'Admin privilege required');
    assertValidId(def.poolId, 'poolId');
    assertValidId(def.assetCode, 'assetCode');
    if (typeof def.globalCapStroops !== 'bigint' || def.globalCapStroops <= 0n) {
      throw new BorrowCapError('INVALID_PARAMETER', 'globalCapStroops must be positive');
    }
    if (
      !Number.isInteger(def.defaultTenantShareBps) ||
      def.defaultTenantShareBps <= 0 ||
      def.defaultTenantShareBps > 10_000 ||
      !Number.isInteger(def.softWarningBps) ||
      def.softWarningBps <= 0 ||
      def.softWarningBps > 10_000
    ) {
      throw new BorrowCapError('INVALID_PARAMETER', 'BPS parameters must be integers in 1..10000');
    }
    this.pools.set(def.poolId, { ...def });
    this.logger.info('borrow_cap.pool_upserted', { poolId: def.poolId, assetCode: def.assetCode });
    this.metrics.increment('borrow_cap_pool_upserts_total', { poolId: def.poolId });
  }

  upsertTenantPolicy(isAdmin: boolean, policy: TenantCapOverride): void {
    if (!isAdmin) throw new BorrowCapError('UNAUTHORIZED_ADMIN', 'Admin privilege required');
    assertValidId(policy.tenantId, 'tenantId');
    assertValidId(policy.poolId, 'poolId');
    if (!this.pools.has(policy.poolId)) {
      throw new BorrowCapError('UNKNOWN_POOL', `Unknown pool ${policy.poolId}`);
    }
    if (!['standard', 'institutional', 'isolated'].includes(policy.tier)) {
      throw new BorrowCapError('INVALID_PARAMETER', 'Invalid tenant tier');
    }
    if (policy.hardCapStroops !== undefined && policy.hardCapStroops < 0n) {
      throw new BorrowCapError('INVALID_PARAMETER', 'hardCapStroops cannot be negative');
    }
    if (policy.shareBps !== undefined && (!Number.isInteger(policy.shareBps) || policy.shareBps < 0 || policy.shareBps > 10_000)) {
      throw new BorrowCapError('INVALID_PARAMETER', 'shareBps must be in 0..10000');
    }
    if (policy.maxSingleDrawStroops !== undefined && policy.maxSingleDrawStroops <= 0n) {
      throw new BorrowCapError('INVALID_PARAMETER', 'maxSingleDrawStroops must be positive');
    }
    if (policy.cooldownSecs !== undefined && (!Number.isInteger(policy.cooldownSecs) || policy.cooldownSecs < 0)) {
      throw new BorrowCapError('INVALID_PARAMETER', 'cooldownSecs must be non-negative');
    }
    this.policies.set(this.key(policy.poolId, policy.tenantId), { ...policy });
    this.logger.info('borrow_cap.tenant_policy_upserted', {
      poolId: policy.poolId,
      tenantId: policy.tenantId,
      tier: policy.tier,
    });
    this.metrics.increment('borrow_cap_policy_upserts_total', { poolId: policy.poolId, tier: policy.tier });
  }

  setTenantSuspended(isAdmin: boolean, poolId: string, tenantId: string, suspended: boolean): void {
    if (!isAdmin) throw new BorrowCapError('UNAUTHORIZED_ADMIN', 'Admin privilege required');
    const pool = this.mustPool(poolId);
    assertValidId(tenantId, 'tenantId');
    const existing = this.policies.get(this.key(pool.poolId, tenantId)) ?? {
      tenantId,
      poolId: pool.poolId,
      tier: 'standard' as TenantTier,
    };
    this.policies.set(this.key(pool.poolId, tenantId), { ...existing, suspended });
    this.logger.warn('borrow_cap.tenant_suspension_changed', { poolId, tenantId, suspended });
    this.metrics.increment('borrow_cap_suspension_changes_total', { poolId, suspended: String(suspended) });
  }

  reserveBorrow(poolId: string, tenantId: string, amountStroops: bigint, nowSecs: number): BorrowReservation {
    const span = this.tracer.startSpan('backend.borrow_cap.reserve', { poolId, tenantId });
    try {
      const pool = this.mustPool(poolId);
      assertValidId(tenantId, 'tenantId');
      if (typeof amountStroops !== 'bigint' || amountStroops <= 0n || !Number.isSafeInteger(nowSecs)) {
        throw new BorrowCapError('INVALID_PARAMETER', 'amountStroops must be positive bigint and nowSecs safe integer');
      }
      this.purgeExpiredReservations(nowSecs);

      if (pool.frozen) return this.reject(poolId, tenantId, 'POOL_FROZEN', 'Pool borrow cap is frozen');
      const policy = this.policies.get(this.key(poolId, tenantId));
      if (policy?.suspended) return this.reject(poolId, tenantId, 'TENANT_SUSPENDED', 'Tenant is suspended');
      if (policy?.expiresAtSecs !== undefined && nowSecs >= policy.expiresAtSecs) {
        return this.reject(poolId, tenantId, 'POLICY_EXPIRED', 'Tenant borrow policy expired');
      }
      const lastAt = this.lastDrawSecs.get(this.key(poolId, tenantId));
      if (policy?.cooldownSecs && lastAt !== undefined && nowSecs - lastAt < policy.cooldownSecs) {
        return this.reject(poolId, tenantId, 'COOLDOWN_ACTIVE', 'Tenant draw cooldown active');
      }
      if (policy?.maxSingleDrawStroops !== undefined && amountStroops > policy.maxSingleDrawStroops) {
        return this.reject(poolId, tenantId, 'SINGLE_DRAW_EXCEEDED', 'Exceeds maxSingleDrawStroops');
      }

      const effectiveCap = this.computeCap(pool, policy);
      const currentTenant = this.tenantCommittedPlusReserved(poolId, tenantId);
      const currentPool = this.poolCommittedPlusReserved(poolId);

      if (currentTenant + amountStroops > effectiveCap) {
        return this.reject(poolId, tenantId, 'TENANT_CAP_EXCEEDED', 'Exceeds per-tenant borrow cap');
      }
      if (currentPool + amountStroops > pool.globalCapStroops) {
        return this.reject(poolId, tenantId, 'POOL_CAP_EXCEEDED', 'Exceeds global pool borrow cap');
      }

      const projectedTenantBps = effectiveCap > 0n ? Number(((currentTenant + amountStroops) * BPS_DENOMINATOR) / effectiveCap) : 0;
      const projectedPoolBps = Number(((currentPool + amountStroops) * BPS_DENOMINATOR) / pool.globalCapStroops);
      const softWarning = projectedTenantBps >= pool.softWarningBps || projectedPoolBps >= pool.softWarningBps;

      const reservation: BorrowReservation = {
        reservationId: `res_${this.nextReservationSeq++}`,
        tenantId,
        poolId,
        amountStroops,
        createdAtSecs: nowSecs,
        expiresAtSecs: nowSecs + this.reservationTtlSecs,
        softWarning,
      };
      this.reservations.set(reservation.reservationId, reservation);
      this.lastDrawSecs.set(this.key(poolId, tenantId), nowSecs);

      this.metrics.increment('borrow_cap_reservations_total', { poolId });
      this.metrics.gauge('borrow_cap_tenant_utilization_bps', projectedTenantBps, { poolId, tenantId });
      if (softWarning) {
        this.logger.warn('borrow_cap.soft_warning', { poolId, tenantId, projectedTenantBps, projectedPoolBps });
      } else {
        this.logger.info('borrow_cap.reserved', { poolId, tenantId, reservationId: reservation.reservationId });
      }
      span.setAttribute?.('borrow_cap.reserved', true);
      return reservation;
    } finally {
      span.end();
    }
  }

  commitReservation(reservationId: string, nowSecs: number): void {
    this.purgeExpiredReservations(nowSecs);
    const res = this.reservations.get(reservationId);
    if (!res) throw new BorrowCapError('UNKNOWN_RESERVATION', `Unknown or expired reservation ${reservationId}`);
    this.reservations.delete(reservationId);
    const k = this.key(res.poolId, res.tenantId);
    this.settledTenantDebt.set(k, (this.settledTenantDebt.get(k) ?? 0n) + res.amountStroops);
    this.settledPoolDebt.set(res.poolId, (this.settledPoolDebt.get(res.poolId) ?? 0n) + res.amountStroops);
    this.logger.info('borrow_cap.committed', { poolId: res.poolId, tenantId: res.tenantId, reservationId });
    this.metrics.increment('borrow_cap_commits_total', { poolId: res.poolId });
  }

  releaseRepayment(poolId: string, tenantId: string, repaidStroops: bigint): void {
    this.mustPool(poolId);
    assertValidId(tenantId, 'tenantId');
    if (typeof repaidStroops !== 'bigint' || repaidStroops <= 0n) {
      throw new BorrowCapError('INVALID_PARAMETER', 'repaidStroops must be positive');
    }
    const k = this.key(poolId, tenantId);
    const prevTenant = this.settledTenantDebt.get(k) ?? 0n;
    const prevPool = this.settledPoolDebt.get(poolId) ?? 0n;
    this.settledTenantDebt.set(k, prevTenant > repaidStroops ? prevTenant - repaidStroops : 0n);
    this.settledPoolDebt.set(poolId, prevPool > repaidStroops ? prevPool - repaidStroops : 0n);
    this.logger.info('borrow_cap.repayment_released', { poolId, tenantId });
    this.metrics.increment('borrow_cap_repayments_total', { poolId });
  }

  getTenantSnapshot(poolId: string, tenantId: string, nowSecs: number): TenantUtilizationSnapshot {
    const pool = this.mustPool(poolId);
    assertValidId(tenantId, 'tenantId');
    this.purgeExpiredReservations(nowSecs);
    const policy = this.policies.get(this.key(poolId, tenantId));
    const effectiveCap = this.computeCap(pool, policy);
    const settled = this.settledTenantDebt.get(this.key(poolId, tenantId)) ?? 0n;
    const reserved = this.tenantReservedOnly(poolId, tenantId);
    const used = settled + reserved;
    const headroom = effectiveCap > used ? effectiveCap - used : 0n;
    const utilBps = effectiveCap > 0n ? Number((used * BPS_DENOMINATOR) / effectiveCap) : 0;
    return {
      tenantId,
      poolId,
      tier: policy?.tier ?? 'standard',
      settledBorrowed: settled,
      reservedInFlight: reserved,
      effectiveCap,
      availableHeadroom: headroom,
      utilizationBps: utilBps,
      softWarning: utilBps >= pool.softWarningBps,
    };
  }

  private computeCap(pool: PoolCapDefinition, policy?: TenantCapOverride): bigint {
    const shareBps = BigInt(policy?.shareBps ?? pool.defaultTenantShareBps);
    const shareCap = (pool.globalCapStroops * shareBps) / BPS_DENOMINATOR;
    if (policy?.hardCapStroops !== undefined) {
      if (policy.shareBps !== undefined && shareCap < policy.hardCapStroops) return shareCap;
      return policy.hardCapStroops < pool.globalCapStroops ? policy.hardCapStroops : pool.globalCapStroops;
    }
    return shareCap < pool.globalCapStroops ? shareCap : pool.globalCapStroops;
  }

  private tenantReservedOnly(poolId: string, tenantId: string): bigint {
    let sum = 0n;
    for (const r of this.reservations.values()) {
      if (r.poolId === poolId && r.tenantId === tenantId) sum += r.amountStroops;
    }
    return sum;
  }

  private tenantCommittedPlusReserved(poolId: string, tenantId: string): bigint {
    return (this.settledTenantDebt.get(this.key(poolId, tenantId)) ?? 0n) + this.tenantReservedOnly(poolId, tenantId);
  }

  private poolCommittedPlusReserved(poolId: string): bigint {
    let reserved = 0n;
    for (const r of this.reservations.values()) {
      if (r.poolId === poolId) reserved += r.amountStroops;
    }
    return (this.settledPoolDebt.get(poolId) ?? 0n) + reserved;
  }

  private purgeExpiredReservations(nowSecs: number): void {
    for (const [id, r] of this.reservations.entries()) {
      if (nowSecs >= r.expiresAtSecs) this.reservations.delete(id);
    }
  }

  private mustPool(poolId: string): PoolCapDefinition {
    assertValidId(poolId, 'poolId');
    const pool = this.pools.get(poolId);
    if (!pool) throw new BorrowCapError('UNKNOWN_POOL', `Pool ${poolId} has no borrow cap definition`);
    return pool;
  }

  private reject(poolId: string, tenantId: string, code: BorrowCapErrorCode, msg: string): never {
    this.logger.warn('borrow_cap.rejected', { poolId, tenantId, code });
    this.metrics.increment('borrow_cap_rejections_total', { poolId, code });
    throw new BorrowCapError(code, msg);
  }

  private key(poolId: string, tenantId: string): string {
    return `${poolId}::${tenantId}`;
  }
}
