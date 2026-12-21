// SPDX-License-Identifier: MIT
/**
 * Misreport evidence TypeScript client (Issue #1876).
 *
 * Off-chain helper for constructing, verifying, and reconciling misreport
 * evidence submissions against the `misreport-evidence` Soroban contract.
 * Degrades gracefully: unknown evidence IDs return `null` rather than
 * throwing.
 */

import { Address, BytesN, scValToNative } from "@stellar/stellar-sdk";

export type MisreportType = 'PriceManipulation' | 'TimestampTampering' | 'VolumeInflation';

export interface MisreportEvidence {
  reporter: string;
  reportedContract: string;
  misreportType: MisreportType;
  evidenceHash: BytesN;
  reportedAt: bigint;
  resolved: boolean;
}

export class MisreportEvidenceError extends Error {
  readonly code: 'InvalidReport' | 'AlreadyReported' | 'EvidenceNotFound' | 'InsufficientReward';
  constructor(code: MisreportEvidenceError['code'], message: string) {
    super(message);
    this.name = 'MisreportEvidenceError';
    this.code = code;
  }
}

/**
 * Serialize a MisreportType to its contract discriminant.
 */
export function serializeMisreportType(t: MisreportType): number {
  switch (t) {
    case 'PriceManipulation': return 0;
    case 'TimestampTampering': return 1;
    case 'VolumeInflation': return 2;
  }
}

/**
 * Deserialize a contract discriminant to MisreportType.
 */
export function deserializeMisreportType(d: number): MisreportType | null {
  switch (d) {
    case 0: return 'PriceManipulation';
    case 1: return 'TimestampTampering';
    case 2: return 'VolumeInflation';
    default: return null;
  }
}

/**
 * Parse a Stellar Address from string.
 */
export function parseAddress(value: string): Address {
  return Address.fromString(value);
}

/**
 * Verify that an evidence hash matches off-chain evidence content.
 */
export function verifyEvidenceHash(
  evidenceHash: BytesN,
  evidenceContent: string,
): boolean {
  // Off-chain: hash the evidence content and compare with on-chain hash
  const encoder = new TextEncoder();
  const data = encoder.encode(evidenceContent);
  return crypto.subtle
    .digest('SHA-256', data)
    .then((hash) => {
      const hashBytes = new Uint8Array(hash);
      return evidenceHash.equals(BytesN.fromUint8Array(hashBytes));
    })
    .catch(() => false);
}

/**
 * Gracefully look up evidence by ID. Returns null if not found (no throw).
 */
export function lookupEvidence(
  evidenceId: bigint,
  storage: Map<bigint, MisreportEvidence>,
): MisreportEvidence | null {
  return storage.get(evidenceId) ?? null;
}
