/**
 * Wage attestation signing and verification with secret rotation (issue #1974).
 *
 * The attester signs `{ borrower, keyId, monthlyWage, issuedAt, expiresAt, nonce }`
 * with HMAC-SHA256 under the secret for `keyId`. Verification enforces the same
 * key lifecycle as `contracts/oracle/wage_attested_limit`:
 *   active key → accepted; previous key → accepted until its grace window ends;
 *   revoked key → refused at once; unknown or retired key → refused.
 * Secrets are compared in constant time and never logged; only key ids are.
 * The rotation procedure is in contracts/oracle/wage_attested_limit/README.md.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export const MAX_ROTATION_GRACE_SECS = 7 * 24 * 3_600;
export const MIN_SECRET_BYTES = 32;

export type WageAttestationRejection =
  | 'unknown_key'
  | 'key_revoked'
  | 'key_retired'
  | 'key_id_reused'
  | 'grace_too_long'
  | 'weak_secret'
  | 'bad_signature'
  | 'expired'
  | 'from_future'
  | 'replayed_nonce'
  | 'invalid_payload';

export class WageAttestationError extends Error {
  constructor(
    readonly code: WageAttestationRejection,
    message: string,
  ) {
    super(message);
    this.name = 'WageAttestationError';
  }
}

export interface WageAttestationPayload {
  borrower: string;
  keyId: number;
  /** Monthly wage in the asset's smallest unit, as a decimal string. */
  monthlyWage: string;
  issuedAt: number;
  expiresAt: number;
  nonce: number;
}

export interface SignedWageAttestation extends WageAttestationPayload {
  /** Hex HMAC-SHA256 of the canonical payload. */
  signature: string;
}

export interface WageAttestationObserver {
  onAccepted?(keyId: number, viaGraceKey: boolean): void;
  onRejected?(code: WageAttestationRejection, keyId: number | undefined): void;
  onRotated?(newKeyId: number, previousKeyId: number, previousValidUntil: number): void;
  onRevoked?(keyId: number): void;
}

/** Fixed field order, so signer and verifier hash identical bytes. */
export function canonicalPayload(p: WageAttestationPayload): string {
  return JSON.stringify([p.borrower, p.keyId, p.monthlyWage, p.issuedAt, p.expiresAt, p.nonce]);
}

export class AttestationKeyring {
  private readonly secrets = new Map<number, Buffer>();
  private readonly revoked = new Set<number>();
  private activeKeyId: number;
  private previousKeyId: number | undefined;
  private previousValidUntil = 0;
  private highestKeyId: number;

  constructor(
    activeKeyId: number,
    activeSecret: Buffer,
    private readonly observer: WageAttestationObserver = {},
  ) {
    assertSecret(activeSecret);
    this.secrets.set(activeKeyId, Buffer.from(activeSecret));
    this.activeKeyId = activeKeyId;
    this.highestKeyId = activeKeyId;
  }

  get active(): number {
    return this.activeKeyId;
  }

  sign(payload: Omit<WageAttestationPayload, 'keyId'>): SignedWageAttestation {
    const full = { ...payload, keyId: this.activeKeyId };
    return { ...full, signature: hmac(this.secrets.get(this.activeKeyId)!, full) };
  }

  /** Step 2 of the runbook. Key ids only increase; the old key gets `graceSecs`. */
  rotate(newKeyId: number, newSecret: Buffer, graceSecs: number, nowSecs: number): void {
    if (!Number.isInteger(newKeyId) || newKeyId <= this.highestKeyId) {
      throw new WageAttestationError('key_id_reused', `key id must be greater than ${this.highestKeyId}`);
    }
    if (graceSecs < 0 || graceSecs > MAX_ROTATION_GRACE_SECS) {
      throw new WageAttestationError('grace_too_long', `grace must be 0..=${MAX_ROTATION_GRACE_SECS}s`);
    }
    assertSecret(newSecret);
    const previous = this.activeKeyId;
    // Drop secrets that can no longer verify anything.
    if (this.previousKeyId !== undefined) this.secrets.delete(this.previousKeyId);
    this.previousKeyId = this.revoked.has(previous) ? undefined : previous;
    if (this.previousKeyId === undefined) this.secrets.delete(previous);
    this.previousValidUntil = nowSecs + graceSecs;
    this.secrets.set(newKeyId, Buffer.from(newSecret));
    this.activeKeyId = newKeyId;
    this.highestKeyId = newKeyId;
    this.observer.onRotated?.(newKeyId, previous, this.previousValidUntil);
  }

  /** Emergency path: the key stops verifying immediately, with no grace. */
  revoke(keyId: number): void {
    if (keyId !== this.activeKeyId && keyId !== this.previousKeyId) {
      throw new WageAttestationError('unknown_key', `key ${keyId} is not in the keyring`);
    }
    this.revoked.add(keyId);
    this.secrets.delete(keyId);
    if (this.previousKeyId === keyId) this.previousKeyId = undefined;
    this.observer.onRevoked?.(keyId);
  }

  /** Returns whether the grace key was used; throws on any rejection. */
  verify(att: SignedWageAttestation, lastNonce: number | undefined, nowSecs: number, maxAgeSecs: number): boolean {
    const reject = (code: WageAttestationRejection, message: string): never => {
      this.observer.onRejected?.(code, Number.isInteger(att?.keyId) ? att.keyId : undefined);
      throw new WageAttestationError(code, message);
    };
    if (
      !att ||
      typeof att.borrower !== 'string' ||
      !/^\d{1,30}$/.test(att.monthlyWage) ||
      ![att.keyId, att.issuedAt, att.expiresAt, att.nonce].every(Number.isSafeInteger) ||
      typeof att.signature !== 'string' ||
      !/^[0-9a-f]{64}$/.test(att.signature)
    ) {
      return reject('invalid_payload', 'malformed attestation');
    }
    if (this.revoked.has(att.keyId)) reject('key_revoked', `key ${att.keyId} was revoked`);
    let viaGrace = false;
    if (att.keyId === this.previousKeyId) {
      if (nowSecs >= this.previousValidUntil) reject('key_retired', `key ${att.keyId} grace window ended`);
      viaGrace = true;
    } else if (att.keyId !== this.activeKeyId) {
      reject(att.keyId < this.highestKeyId ? 'key_retired' : 'unknown_key', `key ${att.keyId} is not accepted`);
    }
    const secret = this.secrets.get(att.keyId);
    if (!secret) return reject('unknown_key', `key ${att.keyId} has no secret`);
    const expected = Buffer.from(hmac(secret, att), 'hex');
    if (!timingSafeEqual(expected, Buffer.from(att.signature, 'hex'))) reject('bad_signature', 'signature mismatch');
    if (att.issuedAt > nowSecs) reject('from_future', 'attestation issued in the future');
    if (nowSecs >= att.expiresAt || nowSecs - att.issuedAt > maxAgeSecs) reject('expired', 'attestation expired');
    if (lastNonce !== undefined && att.nonce <= lastNonce) reject('replayed_nonce', 'nonce already used');
    this.observer.onAccepted?.(att.keyId, viaGrace);
    return viaGrace;
  }
}

/** `min(wage * multiplierBps / 10_000, cap)` with integer math, as on-chain. */
export function wageAttestedLimit(monthlyWage: bigint, multiplierBps: number, cap: bigint): bigint {
  if (monthlyWage < 0n || cap < 0n) throw new RangeError('amounts must be non-negative');
  const raw = (monthlyWage * BigInt(multiplierBps)) / 10_000n;
  return raw < cap ? raw : cap;
}

function hmac(secret: Buffer, p: WageAttestationPayload): string {
  return createHmac('sha256', secret).update(canonicalPayload(p)).digest('hex');
}

function assertSecret(secret: Buffer): void {
  if (!Buffer.isBuffer(secret) || secret.length < MIN_SECRET_BYTES) {
    throw new WageAttestationError('weak_secret', `secret must be at least ${MIN_SECRET_BYTES} bytes`);
  }
}
