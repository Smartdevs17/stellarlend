import {
  computeAuditRecordHash,
  signVetoAction,
  verifySignedAuditTrail,
  verifyVetoSignature,
  type CanonicalActionFields,
} from './crypto';
import {
  GENESIS_AUDIT_HASH,
  type AuditVerificationResult,
  type AuditorSignerConfig,
  type CancelWindowInput,
  type CastVetoInput,
  type FinalizeWindowInput,
  type GuardianDescriptor,
  type OpenVetoWindowInput,
  type SignedAuditRecord,
  type VetoErrorCode,
  type VetoObservability,
  type VetoVoteRecord,
  type VetoWindowSnapshot,
  type VetoWindowStatus,
} from './types';

export class VetoWindowError extends Error {
  constructor(
    readonly code: VetoErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'VetoWindowError';
  }
}

interface InternalWindowState {
  windowId: string;
  proposalId: string;
  targetModule: string;
  payloadDigest: string;
  proposerId: string;
  proposerPublicKeyPem: string;
  status: VetoWindowStatus;
  openedAtSecs: number;
  expiresAtSecs: number;
  vetoThresholdWeight: number;
  accumulatedVetoWeight: number;
  guardians: Map<string, GuardianDescriptor>;
  votes: Map<string, VetoVoteRecord>;
  resolvedAtSecs?: number;
}

const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const DIGEST_PATTERN = /^[0-9a-fA-F]{64}$/;

function assertId(value: string, label: string): void {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    throw new VetoWindowError('INVALID_INPUT', `${label} must be a non-empty valid identifier`);
  }
}

function assertPositiveInt(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new VetoWindowError('INVALID_INPUT', `${label} must be a positive safe integer`);
  }
}

export class VetoWindowManager {
  private readonly windows = new Map<string, InternalWindowState>();
  private readonly auditTrail: SignedAuditRecord[] = [];
  private readonly lastNonceByActor = new Map<string, number>();
  private auditorNonce = 0;

  constructor(
    private readonly obs: VetoObservability = {},
    private readonly auditorSigner?: AuditorSignerConfig,
  ) {}

  openWindow(input: OpenVetoWindowInput): VetoWindowSnapshot {
    return this.withSpan('keeper.veto_window.open', { windowId: input?.windowId ?? '' }, () => {
      assertId(input.windowId, 'windowId');
      assertId(input.proposalId, 'proposalId');
      assertId(input.targetModule, 'targetModule');
      assertId(input.proposerId, 'proposerId');
      if (!DIGEST_PATTERN.test(input.payloadDigest)) {
        throw new VetoWindowError('INVALID_INPUT', 'payloadDigest must be a 64-char hex SHA-256 digest');
      }
      assertPositiveInt(input.openedAtSecs, 'openedAtSecs');
      assertPositiveInt(input.durationSecs, 'durationSecs');
      assertPositiveInt(input.vetoThresholdWeight, 'vetoThresholdWeight');
      assertPositiveInt(input.nonce, 'nonce');
      if (this.windows.has(input.windowId)) {
        throw new VetoWindowError('WINDOW_ALREADY_EXISTS', `window '${input.windowId}' already exists`);
      }

      const guardianMap = new Map<string, GuardianDescriptor>();
      let totalWeight = 0;
      for (const g of input.guardians) {
        assertId(g.guardianId, 'guardianId');
        assertPositiveInt(g.weight, 'guardian.weight');
        if (!g.publicKeyPem.includes('BEGIN PUBLIC KEY')) {
          throw new VetoWindowError('INVALID_INPUT', `guardian '${g.guardianId}' missing PEM public key`);
        }
        if (guardianMap.has(g.guardianId)) {
          throw new VetoWindowError('INVALID_INPUT', `duplicate guardian '${g.guardianId}'`);
        }
        guardianMap.set(g.guardianId, { ...g });
        totalWeight += g.weight;
      }
      if (totalWeight < input.vetoThresholdWeight) {
        throw new VetoWindowError(
          'INVALID_INPUT',
          `guardian quorum unreachable: totalWeight ${totalWeight} < threshold ${input.vetoThresholdWeight}`,
        );
      }

      const digest = input.payloadDigest.toLowerCase();
      const details = `${input.proposalId}:${input.targetModule}:duration=${input.durationSecs}:threshold=${input.vetoThresholdWeight}`;
      this.verifyAndConsumeNonce(
        {
          eventType: 'window_opened',
          windowId: input.windowId,
          actorId: input.proposerId,
          payloadDigest: digest,
          details,
          timestampSecs: input.openedAtSecs,
          nonce: input.nonce,
        },
        input.signatureHex,
        input.proposerPublicKeyPem,
      );

      const state: InternalWindowState = {
        windowId: input.windowId,
        proposalId: input.proposalId,
        targetModule: input.targetModule,
        payloadDigest: digest,
        proposerId: input.proposerId,
        proposerPublicKeyPem: input.proposerPublicKeyPem,
        status: 'active',
        openedAtSecs: input.openedAtSecs,
        expiresAtSecs: input.openedAtSecs + input.durationSecs,
        vetoThresholdWeight: input.vetoThresholdWeight,
        accumulatedVetoWeight: 0,
        guardians: guardianMap,
        votes: new Map(),
      };
      this.windows.set(state.windowId, state);
      this.appendSignedRecord({
        windowId: state.windowId,
        eventType: 'window_opened',
        actorId: input.proposerId,
        publicKeyPem: input.proposerPublicKeyPem,
        payloadDigest: digest,
        details,
        timestampSecs: input.openedAtSecs,
        nonce: input.nonce,
        signatureHex: input.signatureHex,
      });
      this.emitInfo('veto_window.opened', { windowId: state.windowId, proposalId: state.proposalId });
      this.incMetric('veto_window_opened_total', { targetModule: state.targetModule });
      return this.toSnapshot(state);
    });
  }

  castSignedVeto(input: CastVetoInput): VetoWindowSnapshot {
    return this.withSpan('keeper.veto_window.cast_veto', { windowId: input?.windowId ?? '' }, () => {
      assertId(input.windowId, 'windowId');
      assertId(input.guardianId, 'guardianId');
      assertPositiveInt(input.castAtSecs, 'castAtSecs');
      assertPositiveInt(input.nonce, 'nonce');
      if (typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 512) {
        throw new VetoWindowError('INVALID_INPUT', 'reason must be a non-empty string <= 512 chars');
      }

      const state = this.requireWindow(input.windowId);
      const reject: (code: VetoErrorCode, msg: string) => never = (code, msg) => {
        this.recordRejection(state.windowId, input.guardianId, state.payloadDigest, `${code}:${msg}`, input.castAtSecs);
        throw new VetoWindowError(code, msg);
      };

      if (state.status !== 'active') {
        reject('WINDOW_INACTIVE', `window '${state.windowId}' is ${state.status}`);
      }
      if (input.castAtSecs < state.openedAtSecs || input.castAtSecs >= state.expiresAtSecs) {
        reject('WINDOW_EXPIRED', `veto outside active window [${state.openedAtSecs}, ${state.expiresAtSecs})`);
      }
      const guardian = state.guardians.get(input.guardianId);
      if (!guardian) {
        reject('UNAUTHORIZED_ACTOR', `guardian '${input.guardianId}' is not authorized on '${state.windowId}'`);
      }
      if (state.votes.has(input.guardianId)) {
        reject('DUPLICATE_VETO', `guardian '${input.guardianId}' already vetoed '${state.windowId}'`);
      }
      if (!DIGEST_PATTERN.test(input.payloadDigest) || input.payloadDigest.toLowerCase() !== state.payloadDigest) {
        reject('PAYLOAD_MISMATCH', 'veto payloadDigest does not match active window digest');
      }

      const reason = input.reason.trim();
      try {
        this.verifyAndConsumeNonce(
          {
            eventType: 'veto_cast',
            windowId: state.windowId,
            actorId: guardian.guardianId,
            payloadDigest: state.payloadDigest,
            details: reason,
            timestampSecs: input.castAtSecs,
            nonce: input.nonce,
          },
          input.signatureHex,
          guardian.publicKeyPem,
        );
      } catch (err) {
        if (err instanceof VetoWindowError) {
          reject(err.code, err.message);
        }
        throw err;
      }

      state.votes.set(guardian.guardianId, {
        guardianId: guardian.guardianId,
        weight: guardian.weight,
        reason,
        castAtSecs: input.castAtSecs,
        nonce: input.nonce,
        signatureHex: input.signatureHex,
      });
      state.accumulatedVetoWeight += guardian.weight;
      this.appendSignedRecord({
        windowId: state.windowId,
        eventType: 'veto_cast',
        actorId: guardian.guardianId,
        publicKeyPem: guardian.publicKeyPem,
        payloadDigest: state.payloadDigest,
        details: reason,
        timestampSecs: input.castAtSecs,
        nonce: input.nonce,
        signatureHex: input.signatureHex,
      });
      this.emitInfo('veto_window.veto_cast', {
        windowId: state.windowId,
        guardianId: guardian.guardianId,
        accumulatedVetoWeight: state.accumulatedVetoWeight,
      });
      this.incMetric('veto_window_votes_total', { targetModule: state.targetModule });

      if (state.accumulatedVetoWeight >= state.vetoThresholdWeight) {
        state.status = 'vetoed';
        state.resolvedAtSecs = input.castAtSecs;
        this.appendAuditorEvent(
          state.windowId,
          'veto_threshold_reached',
          state.payloadDigest,
          `weight=${state.accumulatedVetoWeight}/${state.vetoThresholdWeight}`,
          input.castAtSecs,
        );
        this.emitWarn('veto_window.vetoed', {
          windowId: state.windowId,
          accumulatedVetoWeight: state.accumulatedVetoWeight,
        });
        this.incMetric('veto_window_vetoed_total', { targetModule: state.targetModule });
      }
      return this.toSnapshot(state);
    });
  }

  finalizeWindow(input: FinalizeWindowInput): VetoWindowSnapshot {
    return this.withSpan('keeper.veto_window.finalize', { windowId: input?.windowId ?? '' }, () => {
      assertId(input.windowId, 'windowId');
      assertId(input.actorId, 'actorId');
      assertPositiveInt(input.finalizedAtSecs, 'finalizedAtSecs');
      assertPositiveInt(input.nonce, 'nonce');

      const state = this.requireWindow(input.windowId);
      if (state.status !== 'active') {
        throw new VetoWindowError('WINDOW_INACTIVE', `window '${state.windowId}' is already ${state.status}`);
      }
      if (input.finalizedAtSecs < state.expiresAtSecs) {
        throw new VetoWindowError(
          'WINDOW_STILL_ACTIVE',
          `veto window active until ${state.expiresAtSecs}; got ${input.finalizedAtSecs}`,
        );
      }
      const isProposer = input.actorId === state.proposerId;
      const guardian = state.guardians.get(input.actorId);
      const expectedKey = isProposer ? state.proposerPublicKeyPem : guardian?.publicKeyPem;
      if (!expectedKey || expectedKey !== input.actorPublicKeyPem) {
        throw new VetoWindowError('UNAUTHORIZED_ACTOR', `actor '${input.actorId}' cannot finalize '${state.windowId}'`);
      }

      const details = `cleared_after=${state.expiresAtSecs}:veto_weight=${state.accumulatedVetoWeight}`;
      this.verifyAndConsumeNonce(
        {
          eventType: 'window_cleared',
          windowId: state.windowId,
          actorId: input.actorId,
          payloadDigest: state.payloadDigest,
          details,
          timestampSecs: input.finalizedAtSecs,
          nonce: input.nonce,
        },
        input.signatureHex,
        expectedKey,
      );

      state.status = 'cleared';
      state.resolvedAtSecs = input.finalizedAtSecs;
      this.appendSignedRecord({
        windowId: state.windowId,
        eventType: 'window_cleared',
        actorId: input.actorId,
        publicKeyPem: expectedKey,
        payloadDigest: state.payloadDigest,
        details,
        timestampSecs: input.finalizedAtSecs,
        nonce: input.nonce,
        signatureHex: input.signatureHex,
      });
      this.emitInfo('veto_window.cleared', { windowId: state.windowId, actorId: input.actorId });
      this.incMetric('veto_window_cleared_total', { targetModule: state.targetModule });
      this.obsMetric('veto_window_resolution_seconds', input.finalizedAtSecs - state.openedAtSecs, {
        status: 'cleared',
      });
      return this.toSnapshot(state);
    });
  }

  cancelWindow(input: CancelWindowInput): VetoWindowSnapshot {
    return this.withSpan('keeper.veto_window.cancel', { windowId: input?.windowId ?? '' }, () => {
      assertId(input.windowId, 'windowId');
      assertId(input.actorId, 'actorId');
      assertPositiveInt(input.cancelledAtSecs, 'cancelledAtSecs');
      assertPositiveInt(input.nonce, 'nonce');
      if (typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 512) {
        throw new VetoWindowError('INVALID_INPUT', 'reason must be a non-empty string <= 512 chars');
      }
      const state = this.requireWindow(input.windowId);
      if (state.status !== 'active') {
        throw new VetoWindowError('WINDOW_INACTIVE', `window '${state.windowId}' is already ${state.status}`);
      }
      if (input.actorId !== state.proposerId) {
        throw new VetoWindowError('UNAUTHORIZED_ACTOR', 'only the original proposer can cancel an active window');
      }
      if (input.cancelledAtSecs < state.openedAtSecs) {
        throw new VetoWindowError('INVALID_INPUT', 'cancelledAtSecs cannot precede openedAtSecs');
      }
      const reason = input.reason.trim();
      this.verifyAndConsumeNonce(
        {
          eventType: 'window_cancelled',
          windowId: state.windowId,
          actorId: input.actorId,
          payloadDigest: state.payloadDigest,
          details: reason,
          timestampSecs: input.cancelledAtSecs,
          nonce: input.nonce,
        },
        input.signatureHex,
        state.proposerPublicKeyPem,
      );

      state.status = 'cancelled';
      state.resolvedAtSecs = input.cancelledAtSecs;
      this.appendSignedRecord({
        windowId: state.windowId,
        eventType: 'window_cancelled',
        actorId: input.actorId,
        publicKeyPem: state.proposerPublicKeyPem,
        payloadDigest: state.payloadDigest,
        details: reason,
        timestampSecs: input.cancelledAtSecs,
        nonce: input.nonce,
        signatureHex: input.signatureHex,
      });
      this.emitInfo('veto_window.cancelled', { windowId: state.windowId, actorId: input.actorId });
      this.incMetric('veto_window_cancelled_total', { targetModule: state.targetModule });
      return this.toSnapshot(state);
    });
  }

  getWindow(windowId: string): VetoWindowSnapshot | undefined {
    const state = this.windows.get(windowId);
    return state ? this.toSnapshot(state) : undefined;
  }

  getAuditTrail(windowId?: string): readonly SignedAuditRecord[] {
    const filtered = windowId ? this.auditTrail.filter((r) => r.windowId === windowId) : this.auditTrail;
    return filtered.map((r) => ({ ...r }));
  }

  verifyAuditTrail(): AuditVerificationResult {
    return verifySignedAuditTrail(this.auditTrail);
  }

  private requireWindow(windowId: string): InternalWindowState {
    const state = this.windows.get(windowId);
    if (!state) {
      throw new VetoWindowError('WINDOW_NOT_FOUND', `window '${windowId}' does not exist`);
    }
    return state;
  }

  private verifyAndConsumeNonce(
    fields: CanonicalActionFields,
    signatureHex: string,
    publicKeyPem: string,
  ): void {
    const prevNonce = this.lastNonceByActor.get(fields.actorId) ?? 0;
    if (fields.nonce <= prevNonce) {
      throw new VetoWindowError(
        'NONCE_REPLAY',
        `nonce ${fields.nonce} <= last consumed nonce ${prevNonce} for actor '${fields.actorId}'`,
      );
    }
    if (!verifyVetoSignature(fields, signatureHex, publicKeyPem)) {
      throw new VetoWindowError('INVALID_SIGNATURE', `signature verification failed for '${fields.actorId}'`);
    }
    this.lastNonceByActor.set(fields.actorId, fields.nonce);
  }

  private appendSignedRecord(
    entry: Omit<SignedAuditRecord, 'sequence' | 'prevHash' | 'recordHash'>,
  ): SignedAuditRecord {
    const prevHash = this.auditTrail[this.auditTrail.length - 1]?.recordHash ?? GENESIS_AUDIT_HASH;
    const sequence = this.auditTrail.length + 1;
    const partial = { ...entry, sequence, prevHash, signatureHex: entry.signatureHex.toLowerCase() };
    const record: SignedAuditRecord = Object.freeze({
      ...partial,
      recordHash: computeAuditRecordHash(partial),
    });
    this.auditTrail.push(record);
    return record;
  }

  private appendAuditorEvent(
    windowId: string,
    eventType: 'veto_threshold_reached' | 'veto_rejected',
    payloadDigest: string,
    details: string,
    timestampSecs: number,
  ): void {
    if (!this.auditorSigner) return;
    const nonce = ++this.auditorNonce;
    const signatureHex = signVetoAction(
      {
        eventType,
        windowId,
        actorId: this.auditorSigner.actorId,
        payloadDigest,
        details,
        timestampSecs,
        nonce,
      },
      this.auditorSigner.privateKeyPem,
    );
    this.appendSignedRecord({
      windowId,
      eventType,
      actorId: this.auditorSigner.actorId,
      publicKeyPem: this.auditorSigner.publicKeyPem,
      payloadDigest,
      details,
      timestampSecs,
      nonce,
      signatureHex,
    });
  }

  private recordRejection(
    windowId: string,
    actorId: string,
    payloadDigest: string,
    details: string,
    timestampSecs: number,
  ): void {
    this.appendAuditorEvent(windowId, 'veto_rejected', payloadDigest, `${actorId}:${details}`, timestampSecs);
    this.emitWarn('veto_window.rejected', { windowId, actorId, details });
    this.incMetric('veto_window_rejections_total', { windowId });
  }

  private toSnapshot(state: InternalWindowState): VetoWindowSnapshot {
    return {
      windowId: state.windowId,
      proposalId: state.proposalId,
      targetModule: state.targetModule,
      payloadDigest: state.payloadDigest,
      proposerId: state.proposerId,
      proposerPublicKeyPem: state.proposerPublicKeyPem,
      status: state.status,
      openedAtSecs: state.openedAtSecs,
      expiresAtSecs: state.expiresAtSecs,
      vetoThresholdWeight: state.vetoThresholdWeight,
      accumulatedVetoWeight: state.accumulatedVetoWeight,
      votes: Array.from(state.votes.values()).map((v) => ({ ...v })),
      resolvedAtSecs: state.resolvedAtSecs,
    };
  }

  private emitInfo(event: string, fields: Record<string, unknown>): void {
    try {
      this.obs.logger?.info?.(event, fields);
    } catch { /* isolate sink errors */ }
  }

  private emitWarn(event: string, fields: Record<string, unknown>): void {
    try {
      this.obs.logger?.warn?.(event, fields);
    } catch { /* isolate sink errors */ }
  }

  private incMetric(name: string, labels?: Record<string, string>): void {
    try {
      this.obs.metrics?.increment?.(name, labels);
    } catch { /* isolate sink errors */ }
  }

  private obsMetric(name: string, value: number, labels?: Record<string, string>): void {
    try {
      this.obs.metrics?.observe?.(name, value, labels);
    } catch { /* isolate sink errors */ }
  }

  private withSpan<T>(
    name: string,
    attrs: Record<string, string | number | boolean>,
    fn: () => T,
  ): T {
    let span: { setAttribute?: (k: string, v: string | number | boolean) => void; end: () => void } | undefined;
    try {
      span = this.obs.tracer?.startSpan?.(name, attrs);
    } catch { /* isolate tracer errors */ }
    try {
      return fn();
    } finally {
      try {
        span?.end();
      } catch { /* isolate tracer errors */ }
    }
  }
}
