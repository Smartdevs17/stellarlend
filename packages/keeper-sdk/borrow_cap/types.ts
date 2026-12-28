/**
 * Per-tenant borrow cap policy types for StellarLend keepers (#1871).
 */

export const BPS_SCALE = 10_000n;

export type TenantRiskTier = 'standard' | 'institutional' | 'isolated';

export type BorrowCapRejectionCode =
  | 'INVALID_INPUT'
  | 'POOL_EMERGENCY_FROZEN'
  | 'TENANT_SUSPENDED'
  | 'POLICY_EXPIRED'
  | 'COOLDOWN_ACTIVE'
  | 'SINGLE_DRAW_LIMIT_EXCEEDED'
  | 'TENANT_CAP_EXCEEDED'
  | 'GLOBAL_POOL_CAP_EXCEEDED';

export interface PoolBorrowCapConfig {
  poolId: string;
  assetCode: string;
  globalMaxBorrowed: bigint;
  defaultTenantShareBps: number;
  softWarningBps: number;
  emergencyFrozen?: boolean;
}

export interface TenantBorrowCapPolicy {
  tenantId: string;
  poolId: string;
  tier: TenantRiskTier;
  hardCapStroops?: bigint;
  shareBps?: number;
  maxSingleDrawStroops?: bigint;
  cooldownSecs?: number;
  suspended?: boolean;
  expiresAtSecs?: number;
}

export interface BorrowEvaluationRequest {
  tenantId: string;
  poolId: string;
  requestedStroops: bigint;
  currentTenantBorrowed: bigint;
  currentPoolBorrowed: bigint;
  lastTenantBorrowAtSecs?: number;
  nowSecs: number;
}

export interface BorrowCapDecision {
  allowed: boolean;
  tenantId: string;
  poolId: string;
  tier: TenantRiskTier;
  rejectionCode?: BorrowCapRejectionCode;
  reason?: string;
  effectiveTenantCap: bigint;
  remainingTenantHeadroom: bigint;
  remainingPoolHeadroom: bigint;
  projectedTenantUtilizationBps: number;
  projectedPoolUtilizationBps: number;
  softWarningTriggered: boolean;
}

export interface BorrowCapObservability {
  logger?: {
    info?: (event: string, fields: Record<string, unknown>) => void;
    warn?: (event: string, fields: Record<string, unknown>) => void;
  };
  metrics?: {
    increment?: (name: string, labels?: Record<string, string>) => void;
    gauge?: (name: string, value: number, labels?: Record<string, string>) => void;
  };
  tracer?: {
    startSpan?: (
      name: string,
      attrs?: Record<string, string | number | boolean>,
    ) => { setAttribute?: (k: string, v: string | number | boolean) => void; end?: () => void };
  };
}
