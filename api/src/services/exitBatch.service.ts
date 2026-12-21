import { Logger } from '../utils/logger';

export interface TenantPolicy {
  tenantId: string;
  maxBatchSize: number;
  cooldownMs: number;
  priorityLevel: number;
  enabled: boolean;
}

export interface ExitRequest {
  userId: string;
  tenantId: string;
  positionId: string;
  amount: string;
  timestamp: number;
}

export interface BatchExitResult {
  batchId: string;
  tenantId: string;
  processedCount: number;
  failedCount: number;
  exitRequests: ExitRequest[];
  executedAt: number;
}

export class ExitBatchService {
  private tenantPolicies: Map<string, TenantPolicy> = new Map();
  private pendingExits: Map<string, ExitRequest[]> = new Map();
  private lastBatchExecution: Map<string, number> = new Map();

  constructor(private readonly logger: Logger) {}

  public setTenantPolicy(policy: TenantPolicy): void {
    this.tenantPolicies.set(policy.tenantId, policy);
    this.logger.info('Tenant policy configured', {
      tenantId: policy.tenantId,
      maxBatchSize: policy.maxBatchSize,
      priorityLevel: policy.priorityLevel,
    });
  }

  public getTenantPolicy(tenantId: string): TenantPolicy | undefined {
    return this.tenantPolicies.get(tenantId);
  }

  public removeTenantPolicy(tenantId: string): boolean {
    const removed = this.tenantPolicies.delete(tenantId);
    if (removed) {
      this.logger.info('Tenant policy removed', { tenantId });
    }
    return removed;
  }

  public queueExit(exitRequest: ExitRequest): void {
    const policy = this.tenantPolicies.get(exitRequest.tenantId);
    if (!policy?.enabled) {
      this.logger.warn('Exit queued for tenant without policy or disabled', {
        tenantId: exitRequest.tenantId,
      });
      return;
    }

    const queue = this.pendingExits.get(exitRequest.tenantId) ?? [];
    queue.push(exitRequest);
    this.pendingExits.set(exitRequest.tenantId, queue);

    this.logger.info('Exit request queued', {
      tenantId: exitRequest.tenantId,
      positionId: exitRequest.positionId,
      queueSize: queue.length,
    });
  }

  public async processBatch(tenantId: string): Promise<BatchExitResult | null> {
    const policy = this.tenantPolicies.get(tenantId);
    if (!policy?.enabled) {
      this.logger.warn('Cannot process batch for tenant without policy', { tenantId });
      return null;
    }

    const lastExecution = this.lastBatchExecution.get(tenantId) ?? 0;
    const timeSinceLastBatch = Date.now() - lastExecution;

    if (timeSinceLastBatch < policy.cooldownMs) {
      this.logger.info('Cooldown period active for tenant', {
        tenantId,
        remainingMs: policy.cooldownMs - timeSinceLastBatch,
      });
      return null;
    }

    const queue = this.pendingExits.get(tenantId) ?? [];
    if (queue.length === 0) {
      this.logger.debug('No pending exits for tenant', { tenantId });
      return null;
    }

    const batchSize = Math.min(queue.length, policy.maxBatchSize);
    const batch = queue.splice(0, batchSize);
    this.pendingExits.set(tenantId, queue);

    const batchId = `batch_${tenantId}_${Date.now()}`;
    this.logger.info('Processing exit batch', {
      batchId,
      tenantId,
      batchSize,
      remainingInQueue: queue.length,
    });

    let processedCount = 0;
    let failedCount = 0;

    for (const exitRequest of batch) {
      try {
        await this.executeExit(exitRequest);
        processedCount += 1;
      } catch (error) {
        failedCount += 1;
        this.logger.error('Exit execution failed', {
          batchId,
          positionId: exitRequest.positionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    this.lastBatchExecution.set(tenantId, Date.now());

    const result: BatchExitResult = {
      batchId,
      tenantId,
      processedCount,
      failedCount,
      exitRequests: batch,
      executedAt: Date.now(),
    };

    this.logger.info('Exit batch completed', {
      batchId,
      tenantId,
      processedCount,
      failedCount,
      totalProcessed: batch.length,
    });

    return result;
  }

  private async executeExit(exitRequest: ExitRequest): Promise<void> {
    this.logger.debug('Executing exit', {
      positionId: exitRequest.positionId,
      userId: exitRequest.userId,
      amount: exitRequest.amount,
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  public async processAllBatches(): Promise<BatchExitResult[]> {
    const sortedTenants = Array.from(this.tenantPolicies.entries())
      .filter(([, policy]) => policy.enabled)
      .sort(([, a], [, b]) => b.priorityLevel - a.priorityLevel)
      .map(([tenantId]) => tenantId);

    const results: BatchExitResult[] = [];

    for (const tenantId of sortedTenants) {
      const result = await this.processBatch(tenantId);
      if (result) {
        results.push(result);
      }
    }

    return results;
  }

  public getStats() {
    const stats: Record<string, { queueSize: number; policy: TenantPolicy }> = {};

    for (const [tenantId, policy] of this.tenantPolicies.entries()) {
      const queue = this.pendingExits.get(tenantId) ?? [];
      stats[tenantId] = {
        queueSize: queue.length,
        policy,
      };
    }

    return stats;
  }
}
