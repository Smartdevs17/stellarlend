import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto';
import {
  GENESIS_AUDIT_HASH,
  VETO_AUDIT_DOMAIN,
  type AuditVerificationResult,
  type SignedAuditRecord,
  type VetoAuditEventType,
} from './types';

export interface ActorKeyPair {
  publicKeyPem: string;
  privateKeyPem: string;
}

export interface CanonicalActionFields {
  eventType: VetoAuditEventType;
  windowId: string;
  actorId: string;
  payloadDigest: string;
  details: string;
  timestampSecs: number;
  nonce: number;
}

export function generateActorKeyPair(): ActorKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { publicKeyPem: publicKey, privateKeyPem: privateKey };
}

export function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

export function buildCanonicalActionMessage(fields: CanonicalActionFields): string {
  const sanitizedDetails = fields.details.replace(/\|/g, '%7C').replace(/\r?\n/g, ' ');
  return [
    VETO_AUDIT_DOMAIN,
    fields.eventType,
    fields.windowId,
    fields.actorId,
    fields.payloadDigest,
    sanitizedDetails,
    String(fields.timestampSecs),
    String(fields.nonce),
  ].join('|');
}

export function signVetoAction(fields: CanonicalActionFields, privateKeyPem: string): string {
  const message = buildCanonicalActionMessage(fields);
  return sign(null, Buffer.from(message, 'utf8'), privateKeyPem).toString('hex');
}

export function verifyVetoSignature(
  fields: CanonicalActionFields,
  signatureHex: string,
  publicKeyPem: string,
): boolean {
  if (!/^[0-9a-fA-F]{128}$/.test(signatureHex) || !publicKeyPem.includes('BEGIN PUBLIC KEY')) {
    return false;
  }
  try {
    const message = buildCanonicalActionMessage(fields);
    return verify(null, Buffer.from(message, 'utf8'), publicKeyPem, Buffer.from(signatureHex, 'hex'));
  } catch {
    return false;
  }
}

export function computeAuditRecordHash(
  record: Omit<SignedAuditRecord, 'recordHash'>,
): string {
  const canonical = [
    VETO_AUDIT_DOMAIN,
    String(record.sequence),
    record.prevHash,
    record.windowId,
    record.eventType,
    record.actorId,
    record.payloadDigest,
    record.details.replace(/\|/g, '%7C').replace(/\r?\n/g, ' '),
    String(record.timestampSecs),
    String(record.nonce),
    record.signatureHex.toLowerCase(),
  ].join('|');
  return sha256Hex(canonical);
}

export function verifySignedAuditTrail(
  records: readonly SignedAuditRecord[],
): AuditVerificationResult {
  let expectedPrevHash = GENESIS_AUDIT_HASH;
  let prevTimestamp = 0;

  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (!rec) {
      return { valid: false, checkedRecords: i, headHash: expectedPrevHash, failureReason: 'missing record' };
    }
    const expectedSequence = i + 1;
    if (rec.sequence !== expectedSequence) {
      return {
        valid: false,
        checkedRecords: i,
        headHash: expectedPrevHash,
        failedSequence: rec.sequence,
        failureReason: `sequence mismatch: expected ${expectedSequence}, got ${rec.sequence}`,
      };
    }
    if (rec.prevHash !== expectedPrevHash) {
      return {
        valid: false,
        checkedRecords: i,
        headHash: expectedPrevHash,
        failedSequence: rec.sequence,
        failureReason: 'prevHash chain discontinuity detected',
      };
    }
    if (rec.timestampSecs < prevTimestamp) {
      return {
        valid: false,
        checkedRecords: i,
        headHash: expectedPrevHash,
        failedSequence: rec.sequence,
        failureReason: 'non-monotonic audit timestamp detected',
      };
    }
    const expectedHash = computeAuditRecordHash(rec);
    if (rec.recordHash !== expectedHash) {
      return {
        valid: false,
        checkedRecords: i,
        headHash: expectedPrevHash,
        failedSequence: rec.sequence,
        failureReason: 'recordHash integrity check failed',
      };
    }
    const sigOk = verifyVetoSignature(
      {
        eventType: rec.eventType,
        windowId: rec.windowId,
        actorId: rec.actorId,
        payloadDigest: rec.payloadDigest,
        details: rec.details,
        timestampSecs: rec.timestampSecs,
        nonce: rec.nonce,
      },
      rec.signatureHex,
      rec.publicKeyPem,
    );
    if (!sigOk) {
      return {
        valid: false,
        checkedRecords: i,
        headHash: expectedPrevHash,
        failedSequence: rec.sequence,
        failureReason: 'cryptographic signature verification failed',
      };
    }
    expectedPrevHash = rec.recordHash;
    prevTimestamp = rec.timestampSecs;
  }

  return { valid: true, checkedRecords: records.length, headHash: expectedPrevHash };
}
