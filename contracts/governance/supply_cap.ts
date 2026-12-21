import { createPublicKey, verify, type KeyObject } from 'node:crypto';

/**
 * Supply cap updates gated on signed governance intents (issue #1971).
 *
 * A cap change is applied only from an Ed25519-signed intent by a registered
 * governance signer. The intent names the asset, the cap it replaces and the
 * new cap, so a signed change cannot be replayed against a different starting
 * point, and its nonce can be used once. Increases are limited per step, and
 * a cap below what is already supplied needs an explicit flag.
 */

export type SupplyCapErrorCode =
  | 'MALFORMED_INTENT'
  | 'UNKNOWN_SIGNER'
  | 'BAD_SIGNATURE'
  | 'EXPIRED'
  | 'NONCE_REPLAYED'
  | 'STALE_CURRENT_CAP'
  | 'STEP_TOO_LARGE'
  | 'BELOW_SUPPLIED';

export class SupplyCapError extends Error {
  constructor(
    public readonly code: SupplyCapErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'SupplyCapError';
  }
}

export interface SupplyCapIntent {
  asset: string;
  /** Integer strings, so i128-sized caps survive JSON. */
  currentCap: string;
  newCap: string;
  nonce: string;
  expiresAt: number;
  signer: string;
  allowBelowSupplied?: boolean;
}

export interface SignedSupplyCapIntent {
  intent: SupplyCapIntent;
  /** Base64 Ed25519 signature over {@link supplyCapMessage}. */
  signature: string;
}

export interface AssetCapState {
  cap: bigint;
  totalSupplied: bigint;
}

export interface SupplyCapPolicy {
  /** signer id -> SPKI PEM Ed25519 public key */
  signers: Record<string, string>;
  /** Largest increase per change, in basis points of the current cap. */
  maxIncreaseBps: number;
}

export interface SupplyCapAuditEvent {
  asset: string;
  signer: string;
  nonce: string;
  outcome: 'applied' | SupplyCapErrorCode;
  previousCap?: string;
  newCap?: string;
}

const INTEGER = /^(0|[1-9]\d{0,38})$/;

/** Canonical message: fixed field order so signer and verifier agree byte for byte. */
export function supplyCapMessage(intent: SupplyCapIntent): Buffer {
  return Buffer.from(
    JSON.stringify([
      'stellarlend:supply-cap:v1',
      intent.asset,
      intent.currentCap,
      intent.newCap,
      intent.nonce,
      intent.expiresAt,
      intent.signer,
      intent.allowBelowSupplied === true,
    ]),
  );
}

export class SupplyCapGovernor {
  private readonly keys = new Map<string, KeyObject>();
  private readonly usedNonces = new Set<string>();

  constructor(
    private readonly policy: SupplyCapPolicy,
    private readonly audit: (event: SupplyCapAuditEvent) => void = () => undefined,
  ) {
    for (const [id, pem] of Object.entries(policy.signers)) this.keys.set(id, createPublicKey(pem));
  }

  /** Verifies and applies the intent, returning the asset's new state. */
  apply(state: AssetCapState, signed: SignedSupplyCapIntent, nowSecs: number): AssetCapState {
    const intent = signed?.intent;
    try {
      const next = this.check(state, signed, nowSecs);
      this.usedNonces.add(intent.nonce);
      this.audit({ asset: intent.asset, signer: intent.signer, nonce: intent.nonce, outcome: 'applied', previousCap: state.cap.toString(), newCap: next.cap.toString() });
      return next;
    } catch (error) {
      if (error instanceof SupplyCapError) {
        this.audit({ asset: String(intent?.asset), signer: String(intent?.signer), nonce: String(intent?.nonce), outcome: error.code });
      }
      throw error;
    }
  }

  private check(state: AssetCapState, signed: SignedSupplyCapIntent, now: number): AssetCapState {
    const intent = signed?.intent;
    if (
      !intent ||
      typeof intent.asset !== 'string' ||
      typeof intent.nonce !== 'string' ||
      !intent.nonce ||
      typeof intent.signer !== 'string' ||
      !Number.isInteger(intent.expiresAt) ||
      !INTEGER.test(String(intent.currentCap)) ||
      !INTEGER.test(String(intent.newCap)) ||
      typeof signed.signature !== 'string'
    ) {
      throw new SupplyCapError('MALFORMED_INTENT', 'Intent is missing fields or has non-integer caps');
    }
    const key = this.keys.get(intent.signer);
    if (!key) throw new SupplyCapError('UNKNOWN_SIGNER', `${intent.signer} is not a governance signer`);
    if (!verify(null, supplyCapMessage(intent), key, Buffer.from(signed.signature, 'base64'))) {
      throw new SupplyCapError('BAD_SIGNATURE', 'Signature does not verify');
    }
    if (now >= intent.expiresAt) throw new SupplyCapError('EXPIRED', 'Intent has expired');
    if (this.usedNonces.has(intent.nonce)) throw new SupplyCapError('NONCE_REPLAYED', 'Nonce already used');

    const currentCap = BigInt(intent.currentCap);
    const newCap = BigInt(intent.newCap);
    if (currentCap !== state.cap) {
      throw new SupplyCapError('STALE_CURRENT_CAP', `Intent replaces ${currentCap}, live cap is ${state.cap}`);
    }
    const maxIncrease = (state.cap * BigInt(this.policy.maxIncreaseBps)) / 10_000n;
    if (newCap > state.cap && newCap - state.cap > maxIncrease) {
      throw new SupplyCapError('STEP_TOO_LARGE', `Increase exceeds ${this.policy.maxIncreaseBps} bps`);
    }
    if (newCap < state.totalSupplied && intent.allowBelowSupplied !== true) {
      throw new SupplyCapError('BELOW_SUPPLIED', 'New cap is below the amount already supplied');
    }
    return { ...state, cap: newCap };
  }
}
