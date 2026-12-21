import { createPublicKey, verify } from 'node:crypto';

/**
 * Developer portal supply cap headroom check (issue #1971).
 *
 * The portal shows how much more can be supplied to an asset before its cap.
 * It trusts only a cap attestation signed by the governance key, so a cap or
 * supplied total injected into the page cannot make the portal promise
 * headroom that does not exist. Stale attestations are refused.
 */

export interface CapAttestation {
  asset: string;
  cap: string;
  totalSupplied: string;
  issuedAt: number;
}

export type HeadroomResult =
  | { ok: true; headroom: bigint; fits: boolean }
  | { ok: false; reason: 'MALFORMED' | 'BAD_SIGNATURE' | 'STALE' | 'WRONG_ASSET' };

export const DEFAULT_MAX_ATTESTATION_AGE_SECS = 60;

const INTEGER = /^(0|[1-9]\d{0,38})$/;

export function capAttestationMessage(a: CapAttestation): Buffer {
  return Buffer.from(JSON.stringify(['stellarlend:cap-attestation:v1', a.asset, a.cap, a.totalSupplied, a.issuedAt]));
}

export interface HeadroomOptions {
  governancePublicKeyPem: string;
  nowSecs: number;
  maxAgeSecs?: number;
  onResult?: (asset: string, outcome: string) => void;
}

/** Verifies the attestation, then reports headroom and whether `deposit` fits. */
export function checkDepositHeadroom(
  attestation: CapAttestation,
  signature: string,
  asset: string,
  deposit: bigint,
  options: HeadroomOptions,
): HeadroomResult {
  const result = evaluate(attestation, signature, asset, deposit, options);
  options.onResult?.(asset, result.ok ? (result.fits ? 'fits' : 'exceeds_cap') : result.reason);
  return result;
}

function evaluate(a: CapAttestation, signature: string, asset: string, deposit: bigint, o: HeadroomOptions): HeadroomResult {
  if (
    !a ||
    typeof a.asset !== 'string' ||
    !INTEGER.test(String(a.cap)) ||
    !INTEGER.test(String(a.totalSupplied)) ||
    !Number.isInteger(a.issuedAt) ||
    typeof signature !== 'string' ||
    deposit < 0n
  ) {
    return { ok: false, reason: 'MALFORMED' };
  }
  if (!verify(null, capAttestationMessage(a), createPublicKey(o.governancePublicKeyPem), Buffer.from(signature, 'base64'))) {
    return { ok: false, reason: 'BAD_SIGNATURE' };
  }
  if (a.asset !== asset) return { ok: false, reason: 'WRONG_ASSET' };
  if (o.nowSecs - a.issuedAt > (o.maxAgeSecs ?? DEFAULT_MAX_ATTESTATION_AGE_SECS) || a.issuedAt > o.nowSecs + 5) {
    return { ok: false, reason: 'STALE' };
  }
  const cap = BigInt(a.cap);
  const supplied = BigInt(a.totalSupplied);
  const headroom = cap > supplied ? cap - supplied : 0n;
  return { ok: true, headroom, fits: deposit <= headroom };
}
