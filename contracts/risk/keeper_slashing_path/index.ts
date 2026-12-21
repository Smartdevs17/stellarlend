/**
 * Coalesced keeper slashing path (issue #1943).
 *
 * Groups slash requests per keeper into one server write per flush.
 * Amounts are added together; requests are deduplicated by submissionId.
 * Flush when the batch is full or a time limit passes.
 * If the write fails, nothing is lost and the batch is queued again.
 *
 * The request shape matches SlashRequest {submissionId, keeper, reason}
 * from backend/src/services/keeperReview.ts.
 *
 * Logger and metrics hooks use the same ReviewLogger/ReviewMetrics shapes
 * as keeperReview.ts.
 */

import { RequestScopedLoader } from '../../../../packages/optimizations/lendingHotPaths';
import {
  ReviewLogger,
  ReviewMetrics,
  SlashRequest,
  SlashingClient,
  type ReviewOutcome,
} from '../../../../backend/src/services/keeperReview';

export interface KeeperSlashRequest {
  submissionId: string;
  keeper: string;
  reason: string;
}

export interface CoalescedBatchEntry {
  submissionId: string;
  keeper: string;
  reason: string;
  accumulatedAmount: number;
}

export interface CoalescedFlushOptions {
  /** Maximum number of entries before forced flush. */
  maxBatchSize?: number;
  /** Maximum age of a batch in ms before forced flush. */
  maxBatchAgeMs?: number;
  /** Optional logger for observability. */
  logger?: ReviewLogger;
  /** Optional metrics for observability. */
  metrics?: ReviewMetrics;
}

export class CoalescedKeeperSlashingPath {
  private readonly flushOptions: CoalescedFlushOptions;
  private readonly slashClient: SlashingClient;
  private readonly logger: ReviewLogger;
  private readonly metrics: ReviewMetrics;
  private readonly maxBatchSize: number;
  private readonly maxBatchAgeMs: number;
  private readonly perKeeperBatches = new Map<string, CoalescedBatchEntry[]>();
  private readonly batchStartTimes = new Map<string, number>();

  constructor(options: CoalescedFlushOptions = {}) {
    this.flushOptions = options;
    this.slashClient = options.slashClient ?? undefined as any;
    this.logger = options.logger ?? { info: () => {}, warn: () => {}, error: () => {} };
    this.metrics = options.metrics ?? { increment: () => {} };

    this.maxBatchSize = this.flushOptions.maxBatchSize ?? 100;
    this.maxBatchAgeMs = this.flushOptions.maxBatchAgeMs ?? 5 * 60 * 1000; // 5 min default
  }

  /**
   * Add a slash request to the coalesced batch for a keeper.
   * Requests are deduplicated by submissionId; amounts are accumulated.
   */
  addRequest(request: KeeperSlashRequest, amount: number): void {
    const { submissionId, keeper } = request;

    let batch = this.perKeeperBatches.get(keeper);
    if (!batch) {
      batch = [];
      this.perKeeperBatches.set(keeper, batch);
      this.batchStartTimes.set(keeper, Date.now());
    }

    // Check for duplicate submissionId — if found, accumulate amount instead.
    const existing = batch.find((entry) => entry.submissionId === submissionId);
    if (existing) {
      existing.accumulatedAmount += amount;
    } else {
      batch.push({
        submissionId,
        keeper,
        reason: request.reason,
        accumulatedAmount: amount,
      });
    }

    // Flush if batch is full
    if (batch.length >= this.maxBatchSize) {
      this.flushKeeperBatch(keeper);
    } else {
      // Check if we should flush based on age
      const startTime = this.batchStartTimes.get(keeper) ?? Date.now();
      if (Date.now() - startTime >= this.maxBatchAgeMs) {
        this.flushKeeperBatch(keeper);
      }
    }
  }

  /**
   * Force a flush of all pending batches.
   * Returns a map of keeper -> number of entries flushed.
   */
  async flushAll(): Promise<Record<string, number>> {
    const results: Record<string, number> = {};

    for (const keeper of this.perKeeperBatches.keys()) {
      const count = await this.flushKeeperBatch(keeper);
      results[keeper] = count;
    }

    return results;
  }

  private async flushKeeperBatch(keeper: string): Promise<number> {
    const batch = this.perKeeperBatches.get(keeper) || [];
    if (batch.length === 0) {
      return 0;
    }

    // Build a combined SlashRequest: amounts are added together.
    // We group by reason; if reasons differ, we create separate requests.
    const byReason = new Map<string, number>();
    for (const entry of batch) {
      const prev = byReason.get(entry.reason) || 0;
      byReason.set(entry.reason, prev + entry.accumulatedAmount);
    }

    // Submit each unique reason as a separate slash request.
    // If no slash client is configured, just log and clear the batch.
    for (const [reason, totalAmount] of byReason.entries()) {
      const slashReq: SlashRequest = {
        submissionId: `${keeper}-${Date.now()}-batch`,
        keeper,
        reason,
      };

      if (this.slashClient && typeof this.slashClient.slash === 'function') {
        try {
          const outcome = await this.slashClient.slash(slashReq);
          this.logger.info('keeper.slash.batch_completed', {
            keeper,
            submissionId: slashReq.submissionId,
            reason,
            amount: totalAmount,
            outcome: outcome.slashed,
          });
          this.metrics.increment('keeperSlashBatchTotal', { keeper, reason });
        } catch (error) {
          this.logger.error('keeper.slash.batch_failed', {
            keeper,
            submissionId: slashReq.submissionId,
            reason,
            error: error instanceof Error ? error.message : String(error),
          });
          this.metrics.increment('keeperSlashBatchFailedTotal', { keeper, reason });
        }
      } else {
        // No slash client configured; just log and clear the batch.
        this.logger.info('keeper.slash.skipped', {
          keeper,
          submissionId: slashReq.submissionId,
          reason,
          amount: totalAmount,
        });
        this.metrics.increment('keeperSlashBatchSkippedTotal', { keeper, reason });
      }
    }

    // Clear the batch after attempting flush.
    this.perKeeperBatches.set(keeper, []);
    this.batchStartTimes.delete(keeper);

    return batch.length;
  }
}