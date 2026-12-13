import {
  TamperEvidentChain,
  type TamperChainOptions,
  type TamperChainSnapshot,
  type TamperChainVerification,
} from '../lib/tamperChain';

export type AuditStatus = 'success' | 'failure';

export interface PoolAdminAction {
  /** Stable action name, e.g. POOL_PAUSED or ADMIN_ROLE_GRANTED. */
  action: string;
  /** Authenticated admin identity; never derive this from request body input. */
  actor: string;
  status: AuditStatus;
  /** Pool or protocol resource affected by the action. */
  resource?: string;
  /** Transaction hash or request correlation identifier. */
  transactionHash?: string;
  requestId?: string;
  /** JSON-safe before/after state and action metadata. Do not include secrets. */
  details?: Record<string, unknown>;
}

export interface PoolAdminAuditEntry extends PoolAdminAction {
  recordedAt: string;
}

export interface AuditLogger {
  info(message: string, context?: Readonly<Record<string, unknown>>): void;
  error(message: string, context?: Readonly<Record<string, unknown>>): void;
}

export interface AuditMetrics {
  increment(name: string, labels?: Readonly<Record<string, string>>): void;
}

export interface PoolAdminAuditOptions extends TamperChainOptions {
  logger?: AuditLogger;
  metrics?: AuditMetrics;
}

const noOpLogger: AuditLogger = {
  info: () => undefined,
  error: () => undefined,
};
const noOpMetrics: AuditMetrics = { increment: () => undefined };

function required(value: string, field: string): string {
  const normalized = value.trim();
  if (!normalized) throw new TypeError(`${field} must not be empty`);
  return normalized;
}

/**
 * Process-local, append-only audit trail for privileged pool administration.
 * The chain is tamper-evident while its checkpoint is trusted; production
 * deployments should persist snapshots/checkpoints to access-controlled,
 * append-only storage and export checkpoints to an independent trust domain.
 */
export class PoolAdminAuditService {
  private readonly chain: TamperEvidentChain<PoolAdminAuditEntry>;
  private readonly logger: AuditLogger;
  private readonly metrics: AuditMetrics;

  constructor(options: PoolAdminAuditOptions = {}) {
    this.chain = new TamperEvidentChain<PoolAdminAuditEntry>(options);
    this.logger = options.logger ?? noOpLogger;
    this.metrics = options.metrics ?? noOpMetrics;
  }

  recordAction(action: PoolAdminAction) {
    const normalized: PoolAdminAuditEntry = {
      action: required(action.action, 'action'),
      actor: required(action.actor, 'actor'),
      status: action.status,
      ...(action.resource !== undefined ? { resource: required(action.resource, 'resource') } : {}),
      ...(action.transactionHash !== undefined ? { transactionHash: action.transactionHash } : {}),
      ...(action.requestId !== undefined ? { requestId: action.requestId } : {}),
      ...(action.details !== undefined ? { details: action.details } : {}),
      recordedAt: new Date().toISOString(),
    };
    if (normalized.status !== 'success' && normalized.status !== 'failure') {
      throw new TypeError('status must be success or failure');
    }

    try {
      const entry = this.chain.append(normalized);
      this.metrics.increment('pool_admin_audit_recorded_total', {
        action: normalized.action,
        status: normalized.status,
      });
      this.logger.info('pool.admin.audit_recorded', {
        sequence: entry.sequence,
        action: normalized.action,
        actor: normalized.actor,
        status: normalized.status,
        hash: entry.hash,
      });
      return entry;
    } catch (error) {
      this.metrics.increment('pool_admin_audit_record_failed_total', { action: normalized.action });
      this.logger.error('pool.admin.audit_record_failed', {
        action: normalized.action,
        actor: normalized.actor,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  snapshot(): TamperChainSnapshot<PoolAdminAuditEntry> {
    return this.chain.snapshot();
  }

  verify(snapshot?: TamperChainSnapshot<PoolAdminAuditEntry>): TamperChainVerification {
    const result = this.chain.verify(snapshot);
    this.metrics.increment('pool_admin_audit_verification_total', {
      result: result.valid ? 'valid' : 'invalid',
      ...(result.reason ? { reason: result.reason } : {}),
    });
    if (!result.valid) {
      this.logger.error('pool.admin.audit_integrity_failure', {
        firstInvalidSequence: result.firstInvalidSequence,
        reason: result.reason,
      });
    }
    return result;
  }

  count(): number {
    return this.chain.count();
  }

  getCheckpoint(): Readonly<{ sequence: number; hash: string }> {
    return this.chain.getCheckpoint();
  }
}

/** Factory keeps service instances isolated across API/worker processes and tests. */
export function createPoolAdminAuditService(options: PoolAdminAuditOptions = {}): PoolAdminAuditService {
  return new PoolAdminAuditService(options);
}
