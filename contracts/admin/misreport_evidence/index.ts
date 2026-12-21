/**
 * Misreport evidence intake and adjudication (issue #1936).
 *
 * Keepers and users file evidence that an oracle reported a price that does
 * not match the observed market price. Every submission is validated locally:
 * identifiers and reason are checked, prices are unsigned integer strings,
 * the observation is fresh, and the deviation from the reported price meets
 * the policy floor. Signature and admin checks go through the injected
 * `MisreportEvidenceBindings`, so the same module runs against real services
 * in production and simple stubs in tests.
 */
import { createHash } from 'node:crypto';

export type MisreportReason =
  | 'price_deviation'
  | 'stale_price'
  | 'wrong_feed'
  | 'out_of_bounds'
  | 'other';

export type MisreportEvidenceStatus = 'open' | 'upheld' | 'dismissed';

export type MisreportEvidenceErrorCode =
  | 'INVALID_EVIDENCE'
  | 'UNSUPPORTED_REASON'
  | 'PRICE_INVALID'
  | 'STALE_EVIDENCE'
  | 'DUPLICATE_EVIDENCE'
  | 'UNVERIFIED_SIGNATURE'
  | 'NOT_FOUND'
  | 'ALREADY_RESOLVED'
  | 'DEVIATION_BELOW_THRESHOLD'
  | 'UNAUTHORIZED_REVIEWER'
  | 'MAX_OPEN_EVIDENCE';

export class MisreportEvidenceError extends Error {
  constructor(
    public readonly code: MisreportEvidenceErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'MisreportEvidenceError';
  }
}

export interface MisreportEvidence {
  /** Stable evidence id, unique per reporter and observation. */
  id: string;
  reporter: string;
  oracle: string;
  feed: string;
  reason: MisreportReason;
  /** Oracle-reported price in the feed's smallest unit, as an integer string. */
  reportedPrice: string;
  /** Observed reference price in the same unit, as an integer string. */
  observedPrice: string;
  ledger: number;
  observedAt: number;
  details?: string;
  /** Optional signature over {@link misreportEvidenceMessage}. */
  signature?: string;
}

export interface StoredMisreportEvidence extends MisreportEvidence {
  readonly status: MisreportEvidenceStatus;
  readonly deviationBps: number;
  readonly recordedAt: number;
  readonly reviewer?: string;
  readonly reviewedAt?: number;
  readonly reviewNote?: string;
}

export interface MisreportEvidencePolicy {
  /** Minimum deviation from the reported price, in basis points. */
  minDeviationBps: number;
  /** Maximum age of an observation relative to the service clock. */
  maxEvidenceAgeSeconds: number;
  /** Maximum number of unresolved evidence records for one oracle. */
  maxOpenPerOracle: number;
  /** Reject unsigned evidence when true. */
  requireSignature: boolean;
}

export const DEFAULT_MISREPORT_POLICY: MisreportEvidencePolicy = {
  minDeviationBps: 50,
  maxEvidenceAgeSeconds: 3_600,
  maxOpenPerOracle: 64,
  requireSignature: true,
};

export interface MisreportEvidenceEvent {
  type: 'submitted' | 'rejected' | 'upheld' | 'dismissed';
  evidenceId?: string;
  reporter?: string;
  oracle?: string;
  at: number;
  code?: MisreportEvidenceErrorCode;
}

/**
 * Mock-friendly dependency boundary. Tests supply small stubs; production
 * wires the real clock, signature verifier and admin policy.
 */
export interface MisreportEvidenceBindings {
  nowSeconds?: () => number;
  verifySignature?: (evidence: MisreportEvidence, message: string) => boolean;
  isAdmin?: (account: string) => boolean;
  onEvent?: (event: MisreportEvidenceEvent) => void;
}

const REASONS: readonly MisreportReason[] = [
  'price_deviation',
  'stale_price',
  'wrong_feed',
  'out_of_bounds',
  'other',
];
const IDENTIFIER = /^[A-Za-z0-9:_.-]{1,128}$/;
const INTEGER = /^(0|[1-9]\d{0,38})$/;
const SIGNATURE = /^[0-9a-f]{64}$/;

/** Canonical message signed for an evidence record: fixed field order. */
export function misreportEvidenceMessage(evidence: MisreportEvidence): string {
  return JSON.stringify([
    'stellarlend:misreport-evidence:v1',
    evidence.id,
    evidence.reporter,
    evidence.oracle,
    evidence.feed,
    evidence.reason,
    evidence.reportedPrice,
    evidence.observedPrice,
    evidence.ledger,
    evidence.observedAt,
    evidence.details ?? null,
  ]);
}

/** Deterministic digest of the canonical evidence payload. */
export function misreportEvidenceDigest(evidence: MisreportEvidence): string {
  return createHash('sha256').update(misreportEvidenceMessage(evidence)).digest('hex');
}

/** Absolute price deviation in basis points, floored, relative to reported price. */
export function misreportDeviationBps(reportedPrice: bigint, observedPrice: bigint): number {
  if (reportedPrice <= 0n || observedPrice <= 0n) {
    throw new MisreportEvidenceError('PRICE_INVALID', 'prices must be positive');
  }
  const diff = reportedPrice > observedPrice
    ? reportedPrice - observedPrice
    : observedPrice - reportedPrice;
  return Number((diff * 10_000n) / reportedPrice);
}

/** Validates evidence fields and returns the parsed prices and deviation. */
export function validateMisreportEvidence(
  evidence: MisreportEvidence,
  policy: MisreportEvidencePolicy = DEFAULT_MISREPORT_POLICY,
): { reportedPrice: bigint; observedPrice: bigint; deviationBps: number } {
  if (
    !evidence ||
    typeof evidence !== 'object' ||
    !IDENTIFIER.test(String(evidence.id ?? '')) ||
    !IDENTIFIER.test(String(evidence.reporter ?? '')) ||
    !IDENTIFIER.test(String(evidence.oracle ?? '')) ||
    !IDENTIFIER.test(String(evidence.feed ?? ''))
  ) {
    throw new MisreportEvidenceError(
      'INVALID_EVIDENCE',
      'id, reporter, oracle and feed must be valid identifiers',
    );
  }
  if (evidence.reporter === evidence.oracle) {
    throw new MisreportEvidenceError(
      'INVALID_EVIDENCE',
      'an oracle cannot report evidence against itself',
    );
  }
  if (!REASONS.includes(evidence.reason)) {
    throw new MisreportEvidenceError('UNSUPPORTED_REASON', 'unknown misreport reason');
  }
  if (
    typeof evidence.reportedPrice !== 'string' ||
    typeof evidence.observedPrice !== 'string' ||
    !INTEGER.test(evidence.reportedPrice) ||
    !INTEGER.test(evidence.observedPrice)
  ) {
    throw new MisreportEvidenceError(
      'PRICE_INVALID',
      'reportedPrice and observedPrice must be unsigned integer strings',
    );
  }
  const reportedPrice = BigInt(evidence.reportedPrice);
  const observedPrice = BigInt(evidence.observedPrice);
  if (reportedPrice <= 0n || observedPrice <= 0n) {
    throw new MisreportEvidenceError('PRICE_INVALID', 'prices must be positive');
  }
  if (
    !Number.isSafeInteger(evidence.ledger) ||
    evidence.ledger < 0 ||
    !Number.isSafeInteger(evidence.observedAt) ||
    evidence.observedAt < 0
  ) {
    throw new MisreportEvidenceError('INVALID_EVIDENCE', 'ledger and observedAt must be non-negative integers');
  }
  if (evidence.details !== undefined && (typeof evidence.details !== 'string' || evidence.details.length > 1_024)) {
    throw new MisreportEvidenceError('INVALID_EVIDENCE', 'details must be at most 1024 characters');
  }
  if (
    policy.requireSignature &&
    (typeof evidence.signature !== 'string' || !SIGNATURE.test(evidence.signature))
  ) {
    throw new MisreportEvidenceError('UNVERIFIED_SIGNATURE', 'a valid hex signature is required');
  }
  const deviationBps = misreportDeviationBps(reportedPrice, observedPrice);
  if (deviationBps < policy.minDeviationBps) {
    throw new MisreportEvidenceError(
      'DEVIATION_BELOW_THRESHOLD',
      `deviation ${deviationBps}bps is below the ${policy.minDeviationBps}bps threshold`,
    );
  }
  return { reportedPrice, observedPrice, deviationBps };
}

/**
 * Evidence registry with mock-friendly bindings and admin adjudication.
 *
 * An upheld record is final; a dismissed record is also final. Both outcomes
 * emit an event so logs, metrics or traces can hook on without coupling the
 * module to a logger.
 */
export class MisreportEvidenceRegistry {
  private readonly records = new Map<string, StoredMisreportEvidence>();
  private readonly policy: MisreportEvidencePolicy;
  private readonly bindings: Required<Pick<MisreportEvidenceBindings, 'nowSeconds'>> &
    MisreportEvidenceBindings;

  constructor(
    policy: Partial<MisreportEvidencePolicy> = {},
    bindings: MisreportEvidenceBindings = {},
  ) {
    this.policy = { ...DEFAULT_MISREPORT_POLICY, ...policy };
    if (
      !Number.isSafeInteger(this.policy.minDeviationBps) ||
      this.policy.minDeviationBps < 0 ||
      this.policy.minDeviationBps > 10_000 ||
      !Number.isSafeInteger(this.policy.maxEvidenceAgeSeconds) ||
      this.policy.maxEvidenceAgeSeconds <= 0 ||
      !Number.isSafeInteger(this.policy.maxOpenPerOracle) ||
      this.policy.maxOpenPerOracle <= 0
    ) {
      throw new MisreportEvidenceError('INVALID_EVIDENCE', 'invalid misreport evidence policy');
    }
    this.bindings = {
      ...bindings,
      nowSeconds: bindings.nowSeconds ?? (() => Math.floor(Date.now() / 1_000)),
    };
  }

  submit(evidence: MisreportEvidence, nowSeconds = this.bindings.nowSeconds()): StoredMisreportEvidence {
    try {
      const { deviationBps } = validateMisreportEvidence(evidence, this.policy);
      if (this.records.has(evidence.id)) {
        throw new MisreportEvidenceError('DUPLICATE_EVIDENCE', `evidence ${evidence.id} already exists`);
      }
      if (!Number.isSafeInteger(nowSeconds) || nowSeconds < evidence.observedAt) {
        throw new MisreportEvidenceError('STALE_EVIDENCE', 'observation is newer than the intake clock');
      }
      if (nowSeconds - evidence.observedAt > this.policy.maxEvidenceAgeSeconds) {
        throw new MisreportEvidenceError('STALE_EVIDENCE', 'observation is older than the policy window');
      }
      if (this.policy.requireSignature || evidence.signature !== undefined) {
        const verify = this.bindings.verifySignature;
        if (!verify || !verify(evidence, misreportEvidenceMessage(evidence))) {
          throw new MisreportEvidenceError('UNVERIFIED_SIGNATURE', 'evidence signature did not verify');
        }
      }
      const openForOracle = [...this.records.values()].filter(
        (record) => record.oracle === evidence.oracle && record.status === 'open',
      ).length;
      if (openForOracle >= this.policy.maxOpenPerOracle) {
        throw new MisreportEvidenceError(
          'MAX_OPEN_EVIDENCE',
          `oracle ${evidence.oracle} already has ${this.policy.maxOpenPerOracle} open records`,
        );
      }
      const stored: StoredMisreportEvidence = Object.freeze({
        ...evidence,
        status: 'open',
        deviationBps,
        recordedAt: nowSeconds,
      });
      this.records.set(evidence.id, stored);
      this.emit({
        type: 'submitted',
        evidenceId: evidence.id,
        reporter: evidence.reporter,
        oracle: evidence.oracle,
        at: nowSeconds,
      });
      return stored;
    } catch (error) {
      const code = error instanceof MisreportEvidenceError ? error.code : 'INVALID_EVIDENCE';
      this.emit({
        type: 'rejected',
        evidenceId: evidence?.id,
        reporter: evidence?.reporter,
        oracle: evidence?.oracle,
        at: nowSeconds,
        code,
      });
      throw error;
    }
  }

  get(id: string): StoredMisreportEvidence | undefined {
    return this.records.get(id);
  }

  listOpen(oracle?: string): readonly StoredMisreportEvidence[] {
    return [...this.records.values()].filter(
      (record) => record.status === 'open' && (oracle === undefined || record.oracle === oracle),
    );
  }

  adjudicate(
    id: string,
    reviewer: string,
    outcome: 'upheld' | 'dismissed',
    nowSeconds = this.bindings.nowSeconds(),
    note?: string,
  ): StoredMisreportEvidence {
    try {
      const current = this.records.get(id);
      if (!current) throw new MisreportEvidenceError('NOT_FOUND', `no evidence ${id}`);
      if (current.status !== 'open') {
        throw new MisreportEvidenceError('ALREADY_RESOLVED', `evidence ${id} is already ${current.status}`);
      }
      if (!reviewer || !this.bindings.isAdmin?.(reviewer)) {
        throw new MisreportEvidenceError('UNAUTHORIZED_REVIEWER', 'only an admin may adjudicate evidence');
      }
      if (!Number.isSafeInteger(nowSeconds) || nowSeconds < current.recordedAt) {
        throw new MisreportEvidenceError('INVALID_EVIDENCE', 'review time must not move backwards');
      }
      if (note !== undefined && (typeof note !== 'string' || note.length > 512)) {
        throw new MisreportEvidenceError('INVALID_EVIDENCE', 'note must be at most 512 characters');
      }
      const resolved: StoredMisreportEvidence = Object.freeze({
        ...current,
        status: outcome,
        reviewer,
        reviewedAt: nowSeconds,
        ...(note !== undefined ? { reviewNote: note } : {}),
      });
      this.records.set(id, resolved);
      this.emit({
        type: outcome,
        evidenceId: id,
        reporter: current.reporter,
        oracle: current.oracle,
        at: nowSeconds,
      });
      return resolved;
    } catch (error) {
      const code = error instanceof MisreportEvidenceError ? error.code : 'INVALID_EVIDENCE';
      this.emit({
        type: 'rejected',
        evidenceId: id,
        at: nowSeconds,
        code,
      });
      throw error;
    }
  }

  private emit(event: MisreportEvidenceEvent): void {
    try {
      this.bindings.onEvent?.(event);
    } catch {
      // Observability sinks must never change the outcome of a state change.
    }
  }
}
