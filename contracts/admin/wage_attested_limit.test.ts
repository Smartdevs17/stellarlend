import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  AttestationKeyring,
  MAX_ROTATION_GRACE_SECS,
  WageAttestationError,
  wageAttestedLimit,
  type WageAttestationRejection,
} from './wage_attested_limit';

const BORROWER = 'GBORROWER' + 'A'.repeat(47);
const payload = (nonce: number) => ({ borrower: BORROWER, monthlyWage: '10000', issuedAt: 1_000, expiresAt: 50_000, nonce });

function setup() {
  const events: string[] = [];
  const ring = new AttestationKeyring(1, randomBytes(32), {
    onAccepted: (id, grace) => events.push(`accepted:${id}:${grace}`),
    onRejected: (code, id) => events.push(`rejected:${code}:${id}`),
    onRotated: (n, p, until) => events.push(`rotated:${p}->${n}:${until}`),
    onRevoked: (id) => events.push(`revoked:${id}`),
  });
  return { ring, events };
}

const codeOf = (fn: () => unknown): WageAttestationRejection | undefined => {
  try {
    fn();
  } catch (error) {
    if (error instanceof WageAttestationError) return error.code;
    throw error;
  }
  return undefined;
};

describe('wage attestation keyring (#1974)', () => {
  it('accepts an attestation signed by the active key', () => {
    const { ring, events } = setup();
    expect(ring.verify(ring.sign(payload(1)), undefined, 2_000, 86_400)).toBe(false);
    expect(events).toEqual(['accepted:1:false']);
  });

  it('keeps the previous key valid for the grace window after rotation, then retires it', () => {
    const { ring, events } = setup();
    const old = ring.sign(payload(1));
    ring.rotate(2, randomBytes(32), 3_600, 2_000);
    expect(events).toContain('rotated:1->2:5600');
    expect(ring.verify(old, undefined, 5_599, 86_400)).toBe(true);
    expect(codeOf(() => ring.verify(old, undefined, 5_600, 86_400))).toBe('key_retired');
    expect(ring.verify(ring.sign(payload(2)), 1, 5_600, 86_400)).toBe(false);
    ring.rotate(3, randomBytes(32), 0, 6_000);
    expect(codeOf(() => ring.verify(old, undefined, 6_000, 86_400))).toBe('key_retired');
  });

  it('revocation takes effect immediately and grants no grace', () => {
    const { ring, events } = setup();
    const old = ring.sign(payload(1));
    ring.rotate(2, randomBytes(32), 3_600, 2_000);
    ring.revoke(1);
    expect(events).toContain('revoked:1');
    expect(codeOf(() => ring.verify(old, undefined, 2_100, 86_400))).toBe('key_revoked');
    expect(codeOf(() => ring.revoke(1))).toBe('unknown_key');
  });

  it('refuses reused key ids, long grace windows and weak secrets', () => {
    const { ring } = setup();
    expect(codeOf(() => ring.rotate(1, randomBytes(32), 0, 0))).toBe('key_id_reused');
    expect(codeOf(() => ring.rotate(2, randomBytes(32), MAX_ROTATION_GRACE_SECS + 1, 0))).toBe('grace_too_long');
    expect(codeOf(() => ring.rotate(2, randomBytes(16), 0, 0))).toBe('weak_secret');
    expect(codeOf(() => new AttestationKeyring(1, Buffer.from('short')))).toBe('weak_secret');
  });

  it('refuses tampered, forged, replayed, expired and malformed attestations', () => {
    const { ring, events } = setup();
    const good = ring.sign(payload(5));
    expect(codeOf(() => ring.verify({ ...good, monthlyWage: '999999' }, undefined, 2_000, 86_400))).toBe('bad_signature');
    const forger = new AttestationKeyring(1, randomBytes(32));
    expect(codeOf(() => ring.verify(forger.sign(payload(5)), undefined, 2_000, 86_400))).toBe('bad_signature');
    expect(codeOf(() => ring.verify(good, 5, 2_000, 86_400))).toBe('replayed_nonce');
    expect(codeOf(() => ring.verify(good, undefined, 999, 86_400))).toBe('from_future');
    expect(codeOf(() => ring.verify(good, undefined, 50_000, 86_400))).toBe('expired');
    expect(codeOf(() => ring.verify(good, undefined, 1_000 + 86_401, 86_400))).toBe('expired');
    expect(codeOf(() => ring.verify({ ...good, monthlyWage: '-1' }, undefined, 2_000, 86_400))).toBe('invalid_payload');
    expect(codeOf(() => ring.verify({ ...good, signature: 'zz' }, undefined, 2_000, 86_400))).toBe('invalid_payload');
    expect(codeOf(() => ring.verify({ ...good, keyId: 7 }, undefined, 2_000, 86_400))).toBe('unknown_key');
    expect(events).toContain('rejected:bad_signature:1');
  });

  it('computes the capped limit with integer math', () => {
    expect(wageAttestedLimit(10_000n, 30_000, 50_000n)).toBe(30_000n);
    expect(wageAttestedLimit(1_000_000n, 30_000, 50_000n)).toBe(50_000n);
    expect(() => wageAttestedLimit(-1n, 30_000, 50_000n)).toThrow(RangeError);
  });
});
