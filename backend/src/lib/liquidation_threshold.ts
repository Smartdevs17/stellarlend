/**
 * Off-chain intake for liquidation-threshold abuse reports (issue #1973).
 *
 * Mirrors the rules of `contracts/accrual/liquidation_threshold` so a report is
 * rejected here, with a reason, before it costs a transaction:
 * - hostile input: unknown reason codes, malformed reporter addresses,
 *   oversized or control-character descriptions are refused;
 * - one open report per reporter, and a cooldown between reports;
 * - a bounded number of open reports;
 * - once `freezeQuorum` reporters have open reports, lowering the threshold is
 *   refused until an admin resolves them.
 *
 * Every decision is logged (structured, no description text) and counted.
 */

export const BPS_DENOMINATOR = 10_000;
export const MAX_THRESHOLD_BPS = 9_500;
export const MIN_SAFETY_MARGIN_BPS = 200;
export const MAX_OPEN_REPORTS = 32;
export const MAX_DESCRIPTION_LENGTH = 1_000;

export const REPORT_REASONS = {
  1: 'unexpected_liquidation',
  2: 'suspicious_threshold_change',
  3: 'oracle_manipulation',
} as const;
export type ReportReasonCode = keyof typeof REPORT_REASONS;

const STELLAR_ACCOUNT = /^G[A-Z2-7]{55}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

export type ThresholdRejection =
  | 'unauthorized_admin'
  | 'out_of_bounds'
  | 'step_too_large'
  | 'cooldown'
  | 'frozen_by_reports'
  | 'invalid_reason'
  | 'invalid_reporter'
  | 'invalid_description'
  | 'duplicate_reporter'
  | 'reporter_rate_limited'
  | 'intake_full'
  | 'unknown_report';

export class LiquidationThresholdError extends Error {
  constructor(
    readonly code: ThresholdRejection,
    message: string,
  ) {
    super(message);
    this.name = 'LiquidationThresholdError';
  }
}

export interface ThresholdLogger {
  info(event: string, fields: Record<string, unknown>): void;
  warn(event: string, fields: Record<string, unknown>): void;
}

export interface ThresholdMetrics {
  increment(name: string, labels?: Record<string, string>): void;
  gauge(name: string, value: number): void;
}

export interface LiquidationThresholdConfig {
  thresholdBps: number;
  collateralFactorBps: number;
  maxStepBps: number;
  minUpdateIntervalSecs: number;
  freezeQuorum: number;
  reportCooldownSecs: number;
}

export interface AbuseReportInput {
  reporter: string;
  reasonCode: number;
  description?: string;
}

export interface AbuseReport {
  id: number;
  reporter: string;
  reason: (typeof REPORT_REASONS)[ReportReasonCode];
  description: string;
  filedAtSecs: number;
}

const noopLogger: ThresholdLogger = { info: () => {}, warn: () => {} };
const noopMetrics: ThresholdMetrics = { increment: () => {}, gauge: () => {} };

export class LiquidationThresholdGuard {
  private readonly reports = new Map<number, AbuseReport>();
  private readonly lastReportAt = new Map<string, number>();
  private nextId = 1;
  private lastUpdatedSecs: number;
  private thresholdBps: number;

  constructor(
    private readonly config: LiquidationThresholdConfig,
    nowSecs: number,
    private readonly logger: ThresholdLogger = noopLogger,
    private readonly metrics: ThresholdMetrics = noopMetrics,
  ) {
    assertBounds(config.thresholdBps, config.collateralFactorBps);
    this.thresholdBps = config.thresholdBps;
    this.lastUpdatedSecs = nowSecs;
  }

  get threshold(): number {
    return this.thresholdBps;
  }

  get openReports(): number {
    return this.reports.size;
  }

  get frozen(): boolean {
    return this.config.freezeQuorum > 0 && this.reports.size >= this.config.freezeQuorum;
  }

  /** `collateral * threshold / 10_000 < debt` means liquidatable; integer math as on-chain. */
  isLiquidatable(collateralValue: bigint, debt: bigint): boolean {
    if (collateralValue < 0n || debt < 0n) throw new RangeError('amounts must be non-negative');
    return debt > (collateralValue * BigInt(this.thresholdBps)) / BigInt(BPS_DENOMINATOR);
  }

  update(callerIsAdmin: boolean, newBps: number, nowSecs: number): void {
    const reject = (code: ThresholdRejection, message: string): never => this.reject('threshold_update_rejected', code, message, { newBps });
    if (!callerIsAdmin) reject('unauthorized_admin', 'only the admin may change the liquidation threshold');
    try {
      assertBounds(newBps, this.config.collateralFactorBps);
    } catch (error) {
      reject('out_of_bounds', (error as Error).message);
    }
    const elapsed = nowSecs - this.lastUpdatedSecs;
    if (elapsed < this.config.minUpdateIntervalSecs) {
      reject('cooldown', `next update allowed in ${this.config.minUpdateIntervalSecs - elapsed}s`);
    }
    if (this.config.maxStepBps > 0 && Math.abs(newBps - this.thresholdBps) > this.config.maxStepBps) {
      reject('step_too_large', `change exceeds ${this.config.maxStepBps} bps`);
    }
    if (newBps < this.thresholdBps && this.frozen) {
      reject('frozen_by_reports', `${this.reports.size} open abuse reports freeze lowering the threshold`);
    }
    const fromBps = this.thresholdBps;
    this.thresholdBps = newBps;
    this.lastUpdatedSecs = nowSecs;
    this.logger.info('liquidation_threshold_updated', { fromBps, toBps: newBps });
    this.metrics.increment('liquidation_threshold_updates_total');
  }

  fileReport(input: AbuseReportInput, nowSecs: number): AbuseReport {
    const reject = (code: ThresholdRejection, message: string): never => this.reject('abuse_report_rejected', code, message, {});
    const reason = REPORT_REASONS[input.reasonCode as ReportReasonCode];
    if (!Number.isInteger(input.reasonCode) || !reason) reject('invalid_reason', 'unknown reason code');
    if (typeof input.reporter !== 'string' || !STELLAR_ACCOUNT.test(input.reporter)) {
      reject('invalid_reporter', 'reporter must be a Stellar account address');
    }
    const description = (input.description ?? '').trim();
    if (description.length > MAX_DESCRIPTION_LENGTH || CONTROL_CHARS.test(description)) {
      reject('invalid_description', `description must be at most ${MAX_DESCRIPTION_LENGTH} printable characters`);
    }
    if ([...this.reports.values()].some((r) => r.reporter === input.reporter)) {
      reject('duplicate_reporter', 'reporter already has an open report');
    }
    const last = this.lastReportAt.get(input.reporter);
    if (last !== undefined && nowSecs - last < this.config.reportCooldownSecs) {
      reject('reporter_rate_limited', `next report allowed in ${this.config.reportCooldownSecs - (nowSecs - last)}s`);
    }
    if (this.reports.size >= MAX_OPEN_REPORTS) reject('intake_full', 'too many open reports');

    const wasFrozen = this.frozen;
    const report: AbuseReport = { id: this.nextId++, reporter: input.reporter, reason, description, filedAtSecs: nowSecs };
    this.reports.set(report.id, report);
    this.lastReportAt.set(input.reporter, nowSecs);
    this.logger.info('abuse_report_filed', { id: report.id, reason, openReports: this.reports.size });
    this.metrics.increment('liquidation_abuse_reports_total', { reason });
    this.metrics.gauge('liquidation_abuse_reports_open', this.reports.size);
    if (!wasFrozen && this.frozen) {
      this.logger.warn('liquidation_threshold_frozen', { openReports: this.reports.size });
      this.metrics.increment('liquidation_threshold_freezes_total');
    }
    return report;
  }

  resolveReport(callerIsAdmin: boolean, id: number): void {
    if (!callerIsAdmin) this.reject('abuse_report_resolve_rejected', 'unauthorized_admin', 'only the admin may resolve reports', { id });
    if (!this.reports.delete(id)) this.reject('abuse_report_resolve_rejected', 'unknown_report', `no open report ${id}`, { id });
    this.logger.info('abuse_report_resolved', { id, openReports: this.reports.size, frozen: this.frozen });
    this.metrics.gauge('liquidation_abuse_reports_open', this.reports.size);
  }

  private reject(event: string, code: ThresholdRejection, message: string, fields: Record<string, unknown>): never {
    this.logger.warn(event, { code, ...fields });
    this.metrics.increment('liquidation_threshold_rejections_total', { code });
    throw new LiquidationThresholdError(code, message);
  }
}

function assertBounds(thresholdBps: number, collateralFactorBps: number): void {
  const min = collateralFactorBps + MIN_SAFETY_MARGIN_BPS;
  if (!Number.isInteger(thresholdBps) || thresholdBps < min || thresholdBps > MAX_THRESHOLD_BPS) {
    throw new LiquidationThresholdError('out_of_bounds', `threshold must be an integer in ${min}..=${MAX_THRESHOLD_BPS} bps`);
  }
}
