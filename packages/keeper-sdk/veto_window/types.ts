export const VETO_AUDIT_DOMAIN = 'stellarlend:veto-window:v1';
export const GENESIS_AUDIT_HASH = '0'.repeat(64);

export type VetoWindowStatus = 'active' | 'vetoed' | 'cleared' | 'cancelled';

export type VetoAuditEventType =
  | 'window_opened'
  | 'veto_cast'
  | 'veto_threshold_reached'
  | 'window_cleared'
  | 'window_cancelled'
  | 'veto_rejected';

export type VetoErrorCode =
  | 'INVALID_INPUT'
  | 'UNAUTHORIZED_ACTOR'
  | 'INVALID_SIGNATURE'
  | 'WINDOW_NOT_FOUND'
  | 'WINDOW_ALREADY_EXISTS'
  | 'WINDOW_INACTIVE'
  | 'WINDOW_EXPIRED'
  | 'WINDOW_STILL_ACTIVE'
  | 'DUPLICATE_VETO'
  | 'PAYLOAD_MISMATCH'
  | 'NONCE_REPLAY';

export interface GuardianDescriptor {
  guardianId: string;
  publicKeyPem: string;
  weight: number;
}

export interface AuditorSignerConfig {
  actorId: string;
  publicKeyPem: string;
  privateKeyPem: string;
}

export interface OpenVetoWindowInput {
  windowId: string;
  proposalId: string;
  targetModule: string;
  payloadDigest: string;
  proposerId: string;
  proposerPublicKeyPem: string;
  openedAtSecs: number;
  durationSecs: number;
  vetoThresholdWeight: number;
  guardians: readonly GuardianDescriptor[];
  nonce: number;
  signatureHex: string;
}

export interface CastVetoInput {
  windowId: string;
  guardianId: string;
  payloadDigest: string;
  reason: string;
  castAtSecs: number;
  nonce: number;
  signatureHex: string;
}

export interface FinalizeWindowInput {
  windowId: string;
  actorId: string;
  actorPublicKeyPem: string;
  finalizedAtSecs: number;
  nonce: number;
  signatureHex: string;
}

export interface CancelWindowInput {
  windowId: string;
  actorId: string;
  reason: string;
  cancelledAtSecs: number;
  nonce: number;
  signatureHex: string;
}

export interface VetoVoteRecord {
  guardianId: string;
  weight: number;
  reason: string;
  castAtSecs: number;
  nonce: number;
  signatureHex: string;
}

export interface SignedAuditRecord {
  sequence: number;
  windowId: string;
  eventType: VetoAuditEventType;
  actorId: string;
  publicKeyPem: string;
  payloadDigest: string;
  details: string;
  timestampSecs: number;
  nonce: number;
  signatureHex: string;
  prevHash: string;
  recordHash: string;
}

export interface VetoWindowSnapshot {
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
  votes: readonly VetoVoteRecord[];
  resolvedAtSecs?: number;
}

export interface AuditVerificationResult {
  valid: boolean;
  checkedRecords: number;
  headHash: string;
  failedSequence?: number;
  failureReason?: string;
}

export interface VetoObservability {
  logger?: {
    info?: (event: string, fields: Record<string, unknown>) => void;
    warn?: (event: string, fields: Record<string, unknown>) => void;
  };
  metrics?: {
    increment?: (name: string, labels?: Record<string, string>) => void;
    observe?: (name: string, value: number, labels?: Record<string, string>) => void;
  };
  tracer?: {
    startSpan?: (
      name: string,
      attrs?: Record<string, string | number | boolean>,
    ) => { setAttribute?: (k: string, v: string | number | boolean) => void; end: () => void };
  };
}
