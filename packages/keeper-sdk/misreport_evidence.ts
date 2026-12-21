/**
 * Keeper SDK bindings for misreport evidence (issue #1936).
 *
 * The keeper builds a canonical evidence record and submits it through a
 * `MisreportEvidenceBinding`. The binding is a small interface: production
 * injects an RPC/HTTP client, signer and clock; tests inject stubs or use
 * `createMockMisreportEvidenceBinding`, which keeps submissions in memory.
 */
import {
  DEFAULT_MISREPORT_POLICY,
  MisreportEvidenceError,
  misreportEvidenceDigest,
  misreportEvidenceMessage,
  validateMisreportEvidence,
  type MisreportEvidence,
  type MisreportEvidencePolicy,
  type MisreportEvidenceStatus,
  type MisreportReason,
} from '../../contracts/admin/misreport_evidence';

export interface MisreportEvidenceBinding {
  /** Submit a validated evidence record to the intake service. */
  submit(evidence: MisreportEvidence): Promise<{ accepted?: boolean } | void> | { accepted?: boolean } | void;
  /** Optional clock, in seconds. Defaults to wall-clock seconds. */
  nowSeconds?: () => number;
  /** Optional signer over the canonical evidence message. */
  sign?: (message: string) => Promise<string> | string;
  /** Optional local signature check; the intake service verifies for real. */
  verifySignature?: (evidence: MisreportEvidence, message: string) => boolean;
  /** Optional admin check for callers that also adjudicate. */
  isAdmin?: (account: string) => boolean;
  /** Optional observability event sink. */
  onEvent?: (event: {
    type: 'submitted' | 'rejected' | 'accepted';
    evidenceId?: string;
    at: number;
    code?: string;
  }) => void;
}

export interface MisreportEvidenceInput {
  id: string;
  reporter: string;
  oracle: string;
  feed: string;
  reason: MisreportReason;
  reportedPrice: string;
  observedPrice: string;
  ledger: number;
  /** Observation time in seconds; defaults to the binding clock. */
  observedAt?: number;
  details?: string;
}

export interface MisreportSubmissionReceipt {
  readonly id: string;
  readonly digest: string;
  readonly submittedAt: number;
  readonly status: MisreportEvidenceStatus;
  readonly evidence: MisreportEvidence;
}

/**
 * Client-side wrapper around a mock-friendly evidence binding.
 * It never trusts the caller's clock or signature format.
 */
export class MisreportEvidenceKeeperClient {
  private readonly policy: MisreportEvidencePolicy;
  private readonly nowSeconds: () => number;

  constructor(
    private readonly binding: MisreportEvidenceBinding,
    policy: Partial<MisreportEvidencePolicy> = {},
  ) {
    this.policy = {
      ...DEFAULT_MISREPORT_POLICY,
      ...policy,
      requireSignature:
        policy.requireSignature ?? (binding.sign !== undefined || binding.verifySignature !== undefined),
    };
    if (policy.requireSignature !== undefined && policy.requireSignature && !binding.sign && !binding.verifySignature) {
      throw new MisreportEvidenceError(
        'UNVERIFIED_SIGNATURE',
        'signature verification is required but no signer or verifier is bound',
      );
    }
    this.nowSeconds = binding.nowSeconds ?? (() => Math.floor(Date.now() / 1_000));
  }

  async buildEvidence(input: MisreportEvidenceInput): Promise<MisreportEvidence> {
    const observedAt = input.observedAt ?? this.nowSeconds();
    const unsigned: MisreportEvidence = {
      id: input.id,
      reporter: input.reporter,
      oracle: input.oracle,
      feed: input.feed,
      reason: input.reason,
      reportedPrice: input.reportedPrice,
      observedPrice: input.observedPrice,
      ledger: input.ledger,
      observedAt,
      ...(input.details !== undefined ? { details: input.details } : {}),
    };
    if (!this.binding.sign) {
      validateMisreportEvidence(unsigned, this.policy);
      return unsigned;
    }
    const signature = await this.binding.sign(misreportEvidenceMessage(unsigned));
    const signed: MisreportEvidence = { ...unsigned, signature };
    validateMisreportEvidence(signed, this.policy);
    if (
      this.binding.verifySignature &&
      !this.binding.verifySignature(signed, misreportEvidenceMessage(signed))
    ) {
      throw new MisreportEvidenceError('UNVERIFIED_SIGNATURE', 'local signature check failed');
    }
    return signed;
  }

  async submit(input: MisreportEvidenceInput): Promise<MisreportSubmissionReceipt> {
    return this.submitEvidence(await this.buildEvidence(input));
  }

  async submitEvidence(evidence: MisreportEvidence): Promise<MisreportSubmissionReceipt> {
    const now = this.nowSeconds();
    try {
      validateMisreportEvidence(evidence, this.policy);
      if (!Number.isSafeInteger(now) || now < evidence.observedAt) {
        throw new MisreportEvidenceError('STALE_EVIDENCE', 'observation is newer than the keeper clock');
      }
      if (now - evidence.observedAt > this.policy.maxEvidenceAgeSeconds) {
        throw new MisreportEvidenceError('STALE_EVIDENCE', 'observation is older than the policy window');
      }
      const response = await this.binding.submit(evidence);
      if (response && response.accepted === false) {
        throw new MisreportEvidenceError('INVALID_EVIDENCE', 'intake service refused the evidence');
      }
      this.emit({ type: 'accepted', evidenceId: evidence.id, at: now });
      return {
        id: evidence.id,
        digest: misreportEvidenceDigest(evidence),
        submittedAt: now,
        status: 'open',
        evidence,
      };
    } catch (error) {
      const code = error instanceof MisreportEvidenceError ? error.code : 'INVALID_EVIDENCE';
      this.emit({ type: 'rejected', evidenceId: evidence?.id, at: now, code });
      throw error;
    }
  }

  private emit(event: Parameters<NonNullable<MisreportEvidenceBinding['onEvent']>>[0]): void {
    try {
      this.binding.onEvent?.(event);
    } catch {
      // Sink failures are isolated from submission behaviour.
    }
  }
}

export interface MockMisreportEvidenceBinding extends MisreportEvidenceBinding {
  readonly submitted: MisreportEvidence[];
  readonly records: Map<string, MisreportEvidence>;
  setNow(seconds: number): void;
  failNext(error: Error): void;
}

/**
 * In-memory binding for unit tests and local keeper dry runs. It enforces
 * duplicate-id refusal and can queue one error to exercise failure paths.
 */
export function createMockMisreportEvidenceBinding(initialNowSeconds = 1_000): MockMisreportEvidenceBinding {
  let now = initialNowSeconds;
  let pendingFailure: Error | undefined;
  const submitted: MisreportEvidence[] = [];
  const records = new Map<string, MisreportEvidence>();
  const binding: MockMisreportEvidenceBinding = {
    submitted,
    records,
    setNow(seconds: number): void {
      now = seconds;
    },
    failNext(error: Error): void {
      pendingFailure = error;
    },
    nowSeconds: () => now,
    submit(evidence: MisreportEvidence): { accepted: boolean } {
      if (pendingFailure) {
        const failure = pendingFailure;
        pendingFailure = undefined;
        throw failure;
      }
      if (records.has(evidence.id)) {
        throw new MisreportEvidenceError('DUPLICATE_EVIDENCE', `evidence ${evidence.id} already exists`);
      }
      records.set(evidence.id, evidence);
      submitted.push(evidence);
      return { accepted: true };
    },
  };
  return binding;
}
