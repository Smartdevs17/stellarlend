/**
 * Automated flashloan-backed cross-pool collateral migration orchestrator (issue #1991).
 *
 * Mirrors `contracts/flashloan/cross_pool_migration` in pure `bigint` arithmetic,
 * enforces cooldown, bounds, and post-migration health factor invariants, and
 * emits structured observability hooks for logs, metrics, and traces.
 */

export const BPS_DENOMINATOR = 10_000n;
export const MIN_HEALTH_FACTOR_BPS = 10_000n;
export const MAX_FEE_BPS = 1_000n;
export const MAX_FLASHLOAN_PREMIUM_BPS = 500n;
export const NO_DEBT_HEALTH_FACTOR = (1n << 127n) - 1n; // i128::MAX

export type CrossPoolMigrationErrorCode =
  | 'PAUSED'
  | 'INVALID_CONFIG'
  | 'INVALID_AMOUNT'
  | 'SAME_POOL'
  | 'BELOW_MINIMUM'
  | 'ABOVE_MAXIMUM'
  | 'COOLDOWN_NOT_ELAPSED'
  | 'UNHEALTHY_SOURCE_POSITION'
  | 'OVERFLOW'
  | 'EXECUTION_FAILED';

export class CrossPoolMigrationError extends Error {
  readonly code: CrossPoolMigrationErrorCode;
  readonly details?: Readonly<Record<string, number | bigint | string>>;

  constructor(
    code: CrossPoolMigrationErrorCode,
    message: string,
    details?: Readonly<Record<string, number | bigint | string>>,
  ) {
    super(message);
    this.name = 'CrossPoolMigrationError';
    this.code = code;
    this.details = details;
  }
}

export interface CrossPoolMigrationConfig {
  minAmount: bigint;
  maxAmount: bigint;
  feeBps: bigint;
  flashloanPremiumBps: bigint;
  cooldownSecs: number;
  paused: boolean;
}

export interface CrossPoolMigrationRequest {
  borrowerAddress: string;
  sourcePool: number;
  destinationPool: number;
  amount: bigint;
  sourceCollateralAfter: bigint;
  sourceDebt: bigint;
  liquidationThresholdBps: bigint;
  lastMigrationSecs?: number;
  nowSecs: number;
}

export interface CrossPoolMigrationQuote {
  grossAmount: bigint;
  protocolFee: bigint;
  flashloanPremium: bigint;
  netCollateralCredited: bigint;
  sourceHealthFactorBps: bigint;
}

export interface CrossPoolMigrationReceipt {
  migrationId: string;
  txHash: string;
  quote: CrossPoolMigrationQuote;
  executedAtSecs: number;
}

export interface CrossPoolMigrationHooks {
  onMigrationPreviewed?: (event: {
    borrowerAddress: string;
    sourcePool: number;
    destinationPool: number;
    quote: CrossPoolMigrationQuote;
    durationMs: number;
  }) => void;
  onMigrationRejected?: (event: {
    borrowerAddress: string;
    sourcePool: number;
    destinationPool: number;
    code: CrossPoolMigrationErrorCode;
    message: string;
    details?: Readonly<Record<string, number | bigint | string>>;
  }) => void;
  onMigrationExecuted?: (event: {
    migrationId: string;
    txHash: string;
    borrowerAddress: string;
    sourcePool: number;
    destinationPool: number;
    quote: CrossPoolMigrationQuote;
    durationMs: number;
  }) => void;
  onMigrationFailed?: (event: {
    borrowerAddress: string;
    sourcePool: number;
    destinationPool: number;
    error: string;
    durationMs: number;
  }) => void;
}

export type MigrationExecutor = (
  req: CrossPoolMigrationRequest,
  quote: CrossPoolMigrationQuote,
) => Promise<{ migrationId: string; txHash: string }>;

const I128_MAX = (1n << 127n) - 1n;

export function validateMigrationConfig(config: CrossPoolMigrationConfig): void {
  if (config.minAmount <= 0n || config.maxAmount < config.minAmount) {
    throw new CrossPoolMigrationError('INVALID_CONFIG', 'minAmount must be > 0 and <= maxAmount');
  }
  if (config.feeBps < 0n || config.feeBps > MAX_FEE_BPS) {
    throw new CrossPoolMigrationError('INVALID_CONFIG', `feeBps must be 0..=${MAX_FEE_BPS}`);
  }
  if (config.flashloanPremiumBps < 0n || config.flashloanPremiumBps > MAX_FLASHLOAN_PREMIUM_BPS) {
    throw new CrossPoolMigrationError(
      'INVALID_CONFIG',
      `flashloanPremiumBps must be 0..=${MAX_FLASHLOAN_PREMIUM_BPS}`,
    );
  }
  if (!Number.isInteger(config.cooldownSecs) || config.cooldownSecs < 0) {
    throw new CrossPoolMigrationError('INVALID_CONFIG', 'cooldownSecs must be a non-negative integer');
  }
}

export class CrossPoolMigrationOrchestrator {
  private readonly config: CrossPoolMigrationConfig;
  private readonly hooks?: CrossPoolMigrationHooks;

  constructor(config: CrossPoolMigrationConfig, hooks?: CrossPoolMigrationHooks) {
    validateMigrationConfig(config);
    this.config = config;
    this.hooks = hooks;
  }

  private reject(
    req: CrossPoolMigrationRequest,
    code: CrossPoolMigrationErrorCode,
    message: string,
    details?: Readonly<Record<string, number | bigint | string>>,
  ): never {
    this.hooks?.onMigrationRejected?.({
      borrowerAddress: req.borrowerAddress,
      sourcePool: req.sourcePool,
      destinationPool: req.destinationPool,
      code,
      message,
      details,
    });
    throw new CrossPoolMigrationError(code, message, details);
  }

  /** Preview a flashloan-backed cross-pool migration and validate all invariants. */
  preview(req: CrossPoolMigrationRequest): CrossPoolMigrationQuote {
    const startedAt = performance.now();

    if (this.config.paused) {
      this.reject(req, 'PAUSED', 'Cross-pool migration is currently paused');
    }
    if (req.sourcePool === req.destinationPool) {
      this.reject(req, 'SAME_POOL', 'Source and destination pools must be distinct');
    }
    if (req.amount <= 0n || req.sourceCollateralAfter < 0n || req.sourceDebt < 0n) {
      this.reject(req, 'INVALID_AMOUNT', 'Amounts must be valid and positive');
    }
    if (req.liquidationThresholdBps <= 0n || req.liquidationThresholdBps > BPS_DENOMINATOR) {
      this.reject(req, 'INVALID_CONFIG', 'liquidationThresholdBps must be in 1..=10000');
    }
    if (req.amount < this.config.minAmount) {
      this.reject(
        req,
        'BELOW_MINIMUM',
        `Amount ${req.amount} is below minimum ${this.config.minAmount}`,
        { amount: req.amount, minAmount: this.config.minAmount },
      );
    }
    if (req.amount > this.config.maxAmount) {
      this.reject(
        req,
        'ABOVE_MAXIMUM',
        `Amount ${req.amount} exceeds maximum ${this.config.maxAmount}`,
        { amount: req.amount, maxAmount: this.config.maxAmount },
      );
    }
    if (req.lastMigrationSecs !== undefined) {
      const elapsed = Math.max(0, req.nowSecs - req.lastMigrationSecs);
      if (elapsed < this.config.cooldownSecs) {
        const remainingSecs = this.config.cooldownSecs - elapsed;
        this.reject(
          req,
          'COOLDOWN_NOT_ELAPSED',
          `Migration cooldown has ${remainingSecs}s remaining`,
          { remainingSecs },
        );
      }
    }

    let sourceHealthFactorBps = NO_DEBT_HEALTH_FACTOR;
    if (req.sourceDebt > 0n) {
      const weighted = req.sourceCollateralAfter * req.liquidationThresholdBps;
      if (weighted > I128_MAX) {
        this.reject(req, 'OVERFLOW', 'Weighted collateral overflows i128');
      }
      sourceHealthFactorBps = weighted / req.sourceDebt;
      if (sourceHealthFactorBps < MIN_HEALTH_FACTOR_BPS) {
        this.reject(
          req,
          'UNHEALTHY_SOURCE_POSITION',
          `Post-migration health factor ${sourceHealthFactorBps} bps is below ${MIN_HEALTH_FACTOR_BPS} bps`,
          { healthFactorBps: sourceHealthFactorBps, minRequiredBps: MIN_HEALTH_FACTOR_BPS },
        );
      }
    }

    const feeScaled = req.amount * this.config.feeBps;
    const premScaled = req.amount * this.config.flashloanPremiumBps;
    if (feeScaled > I128_MAX || premScaled > I128_MAX) {
      this.reject(req, 'OVERFLOW', 'Fee calculation overflows i128');
    }
    const protocolFee = feeScaled / BPS_DENOMINATOR;
    const flashloanPremium = premScaled / BPS_DENOMINATOR;
    const netCollateralCredited = req.amount - protocolFee - flashloanPremium;
    if (netCollateralCredited <= 0n) {
      this.reject(req, 'INVALID_AMOUNT', 'Net collateral credited must remain positive');
    }

    const quote: CrossPoolMigrationQuote = {
      grossAmount: req.amount,
      protocolFee,
      flashloanPremium,
      netCollateralCredited,
      sourceHealthFactorBps,
    };

    this.hooks?.onMigrationPreviewed?.({
      borrowerAddress: req.borrowerAddress,
      sourcePool: req.sourcePool,
      destinationPool: req.destinationPool,
      quote,
      durationMs: performance.now() - startedAt,
    });

    return quote;
  }

  /** Validate and execute a cross-pool migration via the injected executor. */
  async execute(
    req: CrossPoolMigrationRequest,
    executor: MigrationExecutor,
  ): Promise<CrossPoolMigrationReceipt> {
    const startedAt = performance.now();
    const quote = this.preview(req);

    try {
      const result = await executor(req, quote);
      this.hooks?.onMigrationExecuted?.({
        migrationId: result.migrationId,
        txHash: result.txHash,
        borrowerAddress: req.borrowerAddress,
        sourcePool: req.sourcePool,
        destinationPool: req.destinationPool,
        quote,
        durationMs: performance.now() - startedAt,
      });
      return {
        migrationId: result.migrationId,
        txHash: result.txHash,
        quote,
        executedAtSecs: req.nowSecs,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.hooks?.onMigrationFailed?.({
        borrowerAddress: req.borrowerAddress,
        sourcePool: req.sourcePool,
        destinationPool: req.destinationPool,
        error: message,
        durationMs: performance.now() - startedAt,
      });
      throw new CrossPoolMigrationError('EXECUTION_FAILED', `Migration execution failed: ${message}`);
    }
  }
}
