import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { encodeRateShockBatch, MAX_SHOCK_BYTES, RateShockScenarioVerifier, ShockScenarioError, type VerifiedShockBatch } from './rate_shock_scenario';

const keys = generateKeyPairSync('ed25519');
const valid: VerifiedShockBatch = {
  nonce: 7n,
  issuedAt: 100,
  expiresAt: 200,
  scenarios: [{ assetId: 1, shockBps: -500, oraclePrice: 1_000n, collateral: 30n, debt: 20n }],
};
const bytes = (batch: VerifiedShockBatch) => encodeRateShockBatch(batch);
const signature = (payload: Uint8Array) => sign(null, Buffer.from(payload), keys.privateKey);
function setup() {
  const onDecision = vi.fn();
  return { onDecision, verifier: new RateShockScenarioVerifier(keys.publicKey, { onDecision }) };
}

describe('signed rate shock scenarios (#1980)', () => {
  it('verifies a signed batch and audits acceptance', () => {
    const { verifier, onDecision } = setup();
    const payload = bytes(valid);
    expect(verifier.verify(payload.length, payload, signature(payload), 150)).toMatchObject({ nonce: 7n, scenarios: valid.scenarios });
    expect(onDecision).toHaveBeenCalledWith('accepted');
  });

  it('checks content length before parsing or signature verification', () => {
    const { verifier } = setup();
    const payload = bytes(valid);
    expect(() => verifier.verify(MAX_SHOCK_BYTES + 1, payload, signature(payload), 150)).toThrowError(ShockScenarioError);
    expect(() => verifier.verify(payload.length + 1, payload, signature(payload), 150)).toThrowError(/differs/);
  });

  it('rejects tampering and signed but invalid shock, asset and price fields', () => {
    const { verifier } = setup();
    const validPayload = bytes(valid);
    const tampered = validPayload.slice();
    tampered[40] ^= 1;
    expect(() => verifier.verify(tampered.length, tampered, signature(validPayload), 150)).toThrowError(/signature/);

    const invalidShock = validPayload.slice();
    new DataView(invalidShock.buffer).setInt32(32, 10_001, false);
    const invalidAsset = validPayload.slice();
    new DataView(invalidAsset.buffer).setUint32(28, 0, false);
    const invalidPrice = validPayload.slice();
    invalidPrice.fill(0, 36, 52);
    const invalidPayloads = [invalidShock, invalidAsset, invalidPrice];
    for (const invalid of invalidPayloads) {
      const sig = signature(invalid);
      expect(() => verifier.verify(invalid.length, invalid, sig, 150)).toThrow(ShockScenarioError);
    }
  });

  it('enforces issue time, expiry and short lifetime', () => {
    const invalidBatches: VerifiedShockBatch[] = [
      { ...valid, nonce: 11n, issuedAt: 151 },
      { ...valid, nonce: 12n, expiresAt: 150 },
      { ...valid, nonce: 13n, expiresAt: 500 },
    ];
    for (const batch of invalidBatches) {
      const encoded = bytes(batch);
      const { verifier } = setup();
      expect(() => verifier.verify(encoded.length, encoded, signature(encoded), 150)).toThrow(ShockScenarioError);
    }
  });

  it('consumes each nonce once and reclaims expired entries', () => {
    const { verifier } = setup();
    const payload = bytes(valid);
    verifier.verify(payload.length, payload, signature(payload), 150);
    expect(() => verifier.verify(payload.length, payload, signature(payload), 151)).toThrowError(/already consumed/);
    const later = { ...valid, nonce: 8n, issuedAt: 201, expiresAt: 250 };
    const encoded = bytes(later);
    expect(verifier.verify(encoded.length, encoded, signature(encoded), 202).nonce).toBe(8n);
  });

  it('rejects malformed batches and non-safe clocks', () => {
    const { verifier } = setup();
    const payload = bytes(valid).slice(0, -1);
    expect(() => verifier.verify(payload.length, payload, signature(payload), 150)).toThrowError(/count or payload/);
    const correct = bytes(valid);
    expect(() => verifier.verify(correct.length, correct, signature(correct), Number.NaN)).toThrowError(/safe integer/);
  });
});