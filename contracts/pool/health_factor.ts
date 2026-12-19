/**
 * Rate-limited health factor with abuse-report intake (issue #1977).
 *
 * Mirrors the rules of `contracts/auction/health_factor` so a request is
 * refused here, with a reason, before it costs a transaction:
 * - every health factor query is counted per caller in a fixed window, and the
 *   call is counted *before* its inputs are validated, so malformed requests
 *   cannot be used to dodge the limit;
 * - once `reportQuorum` distinct reporters have open abuse reports against a
 *   caller, that caller is throttled to `throttledMaxCalls` (never blocked)
 *   until an admin resolves the reports;
 * - hostile input is refused: malformed addresses, unknown reason codes,
 *   oversized or control-character descriptions, negative amounts;
 * - tracked callers, open reports and reporter cooldowns are all bounded;
 * - limits can be retuned by the admin only, and only within hard bounds.
 *
 * Every decision is logged (structured, never the report description) and counted.
 */

export const BPS_DENOMINATOR = 10_000n;
export const MAX_CALLS_CEILING = 1_000;
export const MAX_WINDOW_SECS = 86_400;
export const MAX_TRACKED_CALLERS = 64;
export const MAX_OPEN_REPORTS = 32;
export const MAX_DESCRIPTION_LENGTH = 1_000;

export const REPORT_REASONS = {
  1: 'excessive_polling',
  2: 'liquidation_sniping',
  3: 'oracle_probing',
} as const;
export type ReportReasonCode = keyof typeof REPORT_REASONS;

const STELLAR_ACCOUNT = /^G[A-Z2-7]{55}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

export type HealthFactorRejection =
  | 'rate_limited'
  | 'invalid_caller'
  | 'invalid_time'
  | 'invalid_amount'
  | 'invalid_threshold'
  | 'invalid_config'
  | 'unauthorized_admin'
  | 'invalid_reason'
  | 'invalid_reporter'
  | 'invalid_subject'
  | 'invalid_description'
  | 'self_report'
  | 'duplicate_reporter'
  | 'reporter_rate_limited'
  | 'intake_full'
  | 'unknown_report';

export class HealthFactorError extends Error {
  constructor(
    readonly code: HealthFactorRejection,
    message: string,
    /** Seconds until the caller may retry (set for `rate_limited` and `reporter_rate_limited`). */
    readonly retryAfterSecs?: number,
  ) {
    super(message);
    this.name = 'HealthFactorError';
  }
}

export interface HealthFactorLogger {
  info(event: string, fields: Record<string, unknown>): void;
  warn(event: string, fields: Record<string, unknown>): void;
}

export interface HealthFactorMetrics {
  increment(name: string, labels?: Record<string, string>): void;
  gauge(name: string, value: number): void;
}

export interface HealthFactorLimiterConfig {
  /** Calls allowed per caller per window. */
  maxCallsPerWindow: number;
  windowSecs: number;
  /** Allowance for a throttled caller; at least 1, reports slow callers down, never lock them out. */
  throttledMaxCalls: number;
  /** Distinct reporters needed to throttle a caller (0 disables throttling). */
  reportQuorum: number;
  reportCooldownSecs: number;
}

export interface AbuseReportInput {
  reporter: string;
  subject: string;
  reasonCode: number;
  description?: string;
}

export interface AbuseReport {
  id: number;
  reporter: string;
  subject: string;
  reason: (typeof REPORT_REASONS)[ReportReasonCode];
  description: string;
  filedAtSecs: number;
}

export interface HealthFactorResult {
  /** Health factor in bps, rounded down (10_000 = 1.0); `null` when the position has no debt. */
  bps: bigint | null;
  liquidatable: boolean;
  remainingCalls: number;
  throttled: boolean;
}

const noopLogger: HealthFactorLogger = { info: () => {}, warn: () => {} };
const noopMetrics: HealthFactorMetrics = { increment: () => {}, gauge: () => {} };

interface CallerWindow {
  windowStartSecs: number;
  calls: number;
}

/** `collateral * threshold / debt` in bps with integer math, as on-chain. `null` means no debt. */
export function computeHealthFactor(collateralValue: bigint, debt: bigint, thresholdBps: number): bigint | null {
  if (collateralValue < 0n || debt < 0n) throw new RangeError('amounts must be non-negative');
  assertThreshold(thresholdBps);
  if (debt === 0n) return null;
  return (collateralValue * BigInt(thresholdBps)) / debt;
}

export class HealthFactorLimiter {
  private readonly callers = new Map<string, CallerWindow>();
  private readonly reports = new Map<number, AbuseReport>();
  private readonly lastReportAt = new Map<string, number>();
  private nextId = 1;
  private config: HealthFactorLimiterConfig;

  constructor(
    config: HealthFactorLimiterConfig,
    private readonly logger: HealthFactorLogger = noopLogger,
    private readonly metrics: HealthFactorMetrics = noopMetrics,
  ) {
    assertConfig(config);
    this.config = { ...config };
  }

  get limits(): Readonly<HealthFactorLimiterConfig> {
    return { ...this.config };
  }

  get openReports(): number {
    return this.reports.size;
  }

  get trackedCallers(): number {
    return this.callers.size;
  }

  openReportsAgainst(subject: string): number {
    return [...this.reports.values()].filter((r) => r.subject === subject).length;
  }

  isThrottled(subject: string): boolean {
    return this.config.reportQuorum > 0 && this.openReportsAgainst(subject) >= this.config.reportQuorum;
  }

  /** Count one call against `caller`'s window, or refuse it. An invalid caller cannot be keyed, so it is refused without being counted. */
  checkAndRecord(caller: string, nowSecs: number): { remainingCalls: number; throttled: boolean } {
    const reject = (code: HealthFactorRejection, message: string, retryAfterSecs?: number): never =>
      this.reject('health_factor_rejected', code, message, {}, retryAfterSecs);
    if (typeof caller !== 'string' || !STELLAR_ACCOUNT.test(caller)) reject('invalid_caller', 'caller must be a Stellar account address');
    if (!Number.isSafeInteger(nowSecs) || nowSecs < 0) reject('invalid_time', 'time must be a non-negative integer');

    const throttled = this.isThrottled(caller);
    const limit = throttled ? this.config.throttledMaxCalls : this.config.maxCallsPerWindow;
    let window = this.callers.get(caller);
    if (!window) {
      if (this.callers.size >= MAX_TRACKED_CALLERS) this.evictOldestCaller();
      window = { windowStartSecs: nowSecs, calls: 0 };
      this.callers.set(caller, window);
    }
    if (nowSecs - window.windowStartSecs >= this.config.windowSecs) {
      window.windowStartSecs = nowSecs;
      window.calls = 0;
    }
    if (window.calls >= limit) {
      const retryAfterSecs = window.windowStartSecs + this.config.windowSecs - nowSecs;
      this.metrics.increment('health_factor_rate_limited_total', { throttled: String(throttled) });
      reject('rate_limited', `limit of ${limit} calls per ${this.config.windowSecs}s reached; retry in ${retryAfterSecs}s`, retryAfterSecs);
    }
    window.calls += 1;
    this.metrics.increment('health_factor_calls_total', { throttled: String(throttled) });
    return { remainingCalls: limit - window.calls, throttled };
  }

  /** Metered health factor query. The call is counted first, so invalid inputs still use up the allowance. */
  queryHealthFactor(caller: string, collateralValue: bigint, debt: bigint, thresholdBps: number, nowSecs: number): HealthFactorResult {
    const { remainingCalls, throttled } = this.checkAndRecord(caller, nowSecs);
    if (typeof collateralValue !== 'bigint' || typeof debt !== 'bigint' || collateralValue < 0n || debt < 0n) {
      this.reject('health_factor_rejected', 'invalid_amount', 'amounts must be non-negative bigints', {});
    }
    if (!Number.isInteger(thresholdBps) || thresholdBps < 1 || BigInt(thresholdBps) > BPS_DENOMINATOR) {
      this.reject('health_factor_rejected', 'invalid_threshold', 'threshold must be an integer in 1..=10_000 bps', {});
    }
    const bps = computeHealthFactor(collateralValue, debt, thresholdBps);
    return { bps, liquidatable: bps !== null && bps < BPS_DENOMINATOR, remainingCalls, throttled };
  }

  /**
   * File an abuse report. Anyone may report, but each reporter holds one open
   * report and waits `reportCooldownSecs` between reports, so a single actor
   * cannot throttle a caller alone.
   */
  fileReport(input: AbuseReportInput, nowSecs: number): AbuseReport {
    const reject = (code: HealthFactorRejection, message: string, retryAfterSecs?: number): never =>
      this.reject('abuse_report_rejected', code, message, {}, retryAfterSecs);
    const reason = REPORT_REASONS[input.reasonCode as ReportReasonCode];
    if (!Number.isInteger(input.reasonCode) || !reason) reject('invalid_reason', 'unknown reason code');
    if (typeof input.reporter !== 'string' || !STELLAR_ACCOUNT.test(input.reporter)) {
      reject('invalid_reporter', 'reporter must be a Stellar account address');
    }
    if (typeof input.subject !== 'string' || !STELLAR_ACCOUNT.test(input.subject)) {
      reject('invalid_subject', 'subject must be a Stellar account address');
    }
    if (!Number.isSafeInteger(nowSecs) || nowSecs < 0) reject('invalid_time', 'time must be a non-negative integer');
    const description = (input.description ?? '').trim();
    if (description.length > MAX_DESCRIPTION_LENGTH || CONTROL_CHARS.test(description)) {
      reject('invalid_description', `description must be at most ${MAX_DESCRIPTION_LENGTH} printable characters`);
    }
    if (input.reporter === input.subject) reject('self_report', 'a caller may not report itself');
    if ([...this.reports.values()].some((r) => r.reporter === input.reporter)) {
      reject('duplicate_reporter', 'reporter already has an open report');
    }
    const last = this.lastReportAt.get(input.reporter);
    if (last !== undefined && nowSecs - last < this.config.reportCooldownSecs) {
      const wait = this.config.reportCooldownSecs - (nowSecs - last);
      reject('reporter_rate_limited', `next report allowed in ${wait}s`, wait);
    }
    if (this.reports.size >= MAX_OPEN_REPORTS) reject('intake_full', 'too many open reports');

    const wasThrottled = this.isThrottled(input.subject);
    const report: AbuseReport = {
      id: this.nextId++,
      reporter: input.reporter,
      subject: input.subject,
      reason,
      description,
      filedAtSecs: nowSecs,
    };
    this.reports.set(report.id, report);
    this.rememberReporter(input.reporter, nowSecs);
    this.logger.info('abuse_report_filed', { id: report.id, reason, openReports: this.reports.size });
    this.metrics.increment('health_factor_abuse_reports_total', { reason });
    this.metrics.gauge('health_factor_abuse_reports_open', this.reports.size);
    if (!wasThrottled && this.isThrottled(input.subject)) {
      this.logger.warn('health_factor_caller_throttled', { subject: report.subject, openReports: this.openReportsAgainst(report.subject) });
      this.metrics.increment('health_factor_throttles_total');
    }
    return report;
  }

  /** Admin closes a report after review; the throttle lifts once open reports drop below quorum. */
  resolveReport(callerIsAdmin: boolean, id: number): void {
    const resolveEvent = 'abuse_report_resolve_rejected';
    if (!callerIsAdmin) this.reject(resolveEvent, 'unauthorized_admin', 'only the admin may resolve reports', { id });
    const report = this.reports.get(id);
    if (!report) return this.reject(resolveEvent, 'unknown_report', `no open report ${id}`, { id });
    this.reports.delete(id);
    this.logger.info('abuse_report_resolved', { id, openReports: this.reports.size, throttled: this.isThrottled(report.subject) });
    this.metrics.gauge('health_factor_abuse_reports_open', this.reports.size);
  }

  /** Admin retunes the limits, within the same hard bounds as at construction. */
  updateLimits(callerIsAdmin: boolean, limits: Pick<HealthFactorLimiterConfig, 'maxCallsPerWindow' | 'windowSecs' | 'throttledMaxCalls'>): void {
    const event = 'health_factor_limits_rejected';
    if (!callerIsAdmin) this.reject(event, 'unauthorized_admin', 'only the admin may change the limits', {});
    const next = { ...this.config, ...limits };
    try {
      assertConfig(next);
    } catch (error) {
      this.reject(event, 'invalid_config', (error as Error).message, {});
    }
    this.config = next;
    this.logger.info('health_factor_limits_updated', { ...limits });
    this.metrics.increment('health_factor_limit_updates_total');
  }

  private evictOldestCaller(): void {
    let oldest: string | undefined;
    let oldestStart = Infinity;
    for (const [caller, window] of this.callers) {
      if (window.windowStartSecs < oldestStart) {
        oldest = caller;
        oldestStart = window.windowStartSecs;
      }
    }
    if (oldest !== undefined) this.callers.delete(oldest);
  }

  private rememberReporter(reporter: string, nowSecs: number): void {
    if (!this.lastReportAt.has(reporter) && this.lastReportAt.size >= MAX_OPEN_REPORTS) {
      let oldest: string | undefined;
      let oldestAt = Infinity;
      for (const [who, at] of this.lastReportAt) {
        if (at < oldestAt) {
          oldest = who;
          oldestAt = at;
        }
      }
      if (oldest !== undefined) this.lastReportAt.delete(oldest);
    }
    this.lastReportAt.set(reporter, nowSecs);
  }

  private reject(event: string, code: HealthFactorRejection, message: string, fields: Record<string, unknown>, retryAfterSecs?: number): never {
    this.logger.warn(event, { code, ...fields });
    this.metrics.increment('health_factor_rejections_total', { code });
    throw new HealthFactorError(code, message, retryAfterSecs);
  }
}

function assertThreshold(thresholdBps: number): void {
  if (!Number.isInteger(thresholdBps) || thresholdBps < 1 || BigInt(thresholdBps) > BPS_DENOMINATOR) {
    throw new RangeError('threshold must be an integer in 1..=10_000 bps');
  }
}

function assertConfig(config: HealthFactorLimiterConfig): void {
  const ok =
    Number.isInteger(config.maxCallsPerWindow) &&
    config.maxCallsPerWindow >= 1 &&
    config.maxCallsPerWindow <= MAX_CALLS_CEILING &&
    Number.isInteger(config.throttledMaxCalls) &&
    config.throttledMaxCalls >= 1 &&
    config.throttledMaxCalls <= config.maxCallsPerWindow &&
    Number.isInteger(config.windowSecs) &&
    config.windowSecs >= 1 &&
    config.windowSecs <= MAX_WINDOW_SECS &&
    Number.isInteger(config.reportQuorum) &&
    config.reportQuorum >= 0 &&
    config.reportQuorum <= MAX_OPEN_REPORTS &&
    Number.isInteger(config.reportCooldownSecs) &&
    config.reportCooldownSecs >= 0;
  if (!ok) {
    throw new HealthFactorError(
      'invalid_config',
      `limits must satisfy 1 <= throttledMaxCalls <= maxCallsPerWindow <= ${MAX_CALLS_CEILING}, 1 <= windowSecs <= ${MAX_WINDOW_SECS}, 0 <= reportQuorum <= ${MAX_OPEN_REPORTS}`,
    );
  }
}
