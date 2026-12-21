import { verify, type KeyObject } from 'node:crypto';

export const SHOCK_HEADER_BYTES = 28;
export const SHOCK_RECORD_BYTES = 56;
export const MAX_SHOCK_SCENARIOS = 64;
export const MAX_SHOCK_BYTES = 4 * 1024;
export const MAX_SHOCK_TTL_SECS = 300;
export const MAX_NONCE_ENTRIES = 256;

export type ShockErrorCode = 'too_large' | 'length_mismatch' | 'malformed' | 'bad_signature' | 'not_yet_valid' | 'expired' | 'ttl_too_long' | 'invalid_asset' | 'invalid_shock' | 'invalid_price' | 'nonce_replayed' | 'replay_cache_full';

export class ShockScenarioError extends Error {
  readonly code: ShockErrorCode;
  constructor(code: ShockErrorCode, message: string) {
    super(message);
    this.name = 'ShockScenarioError';
    this.code = code;
  }
}

export interface ShockScenario { assetId: number; shockBps: number; oraclePrice: bigint; collateral: bigint; debt: bigint }
export interface VerifiedShockBatch { nonce: bigint; issuedAt: number; expiresAt: number; scenarios: ShockScenario[] }
export interface ShockAudit { onDecision?: (code: string) => void }

function readU32(view: DataView, offset: number): number { return view.getUint32(offset, false); }
function readI32(view: DataView, offset: number): number { return view.getInt32(offset, false); }
function readU64(view: DataView, offset: number): bigint { return view.getBigUint64(offset, false); }
function readU128(view: DataView, offset: number): bigint {
  let value = 0n;
  for (let i = 0; i < 16; i++) value = (value << 8n) | BigInt(view.getUint8(offset + i));
  return value;
}
function writeU128(bytes: Uint8Array, offset: number, value: bigint): void {
  let remaining = value;
  for (let i = 15; i >= 0; i--) { bytes[offset + i] = Number(remaining & 255n); remaining >>= 8n; }
}

/** Encode canonical big-endian bytes; the signature must cover these exact bytes. */
export function encodeRateShockBatch(batch: VerifiedShockBatch): Uint8Array {
  if (batch.nonce < 0n || batch.nonce > 0xffff_ffff_ffff_ffffn || !Number.isSafeInteger(batch.issuedAt) || batch.issuedAt < 0 || !Number.isSafeInteger(batch.expiresAt) || batch.expiresAt < 0) {
    throw new RangeError('invalid scenario header');
  }
  if (batch.scenarios.length < 1 || batch.scenarios.length > MAX_SHOCK_SCENARIOS) throw new RangeError('invalid scenario count');
  for (const scenario of batch.scenarios) {
    if (!Number.isInteger(scenario.assetId) || scenario.assetId < 1 || scenario.assetId > 0xffff_ffff) throw new RangeError('invalid asset id');
    if (!Number.isInteger(scenario.shockBps) || scenario.shockBps < -9_900 || scenario.shockBps > 10_000) throw new RangeError('invalid shock');
    const max = 1n << 128n;
    if (scenario.oraclePrice <= 0n || scenario.oraclePrice >= max || scenario.collateral < 0n || scenario.collateral >= max || scenario.debt < 0n || scenario.debt >= max) {
      throw new RangeError('invalid unsigned scenario amount');
    }
  }

  const bytes = new Uint8Array(SHOCK_HEADER_BYTES + batch.scenarios.length * SHOCK_RECORD_BYTES);
  const view = new DataView(bytes.buffer);
  view.setBigUint64(0, batch.nonce, false);
  view.setBigUint64(8, BigInt(batch.issuedAt), false);
  view.setBigUint64(16, BigInt(batch.expiresAt), false);
  view.setUint32(24, batch.scenarios.length, false);
  batch.scenarios.forEach((scenario, index) => {
    const offset = SHOCK_HEADER_BYTES + index * SHOCK_RECORD_BYTES;
    view.setUint32(offset, scenario.assetId, false);
    view.setInt32(offset + 4, scenario.shockBps, false);
    writeU128(bytes, offset + 8, scenario.oraclePrice);
    writeU128(bytes, offset + 24, scenario.collateral);
    writeU128(bytes, offset + 40, scenario.debt);
  });
  return bytes;
}

/** Verify signed data, validate the batch, and consume each nonce only once. */
export class RateShockScenarioVerifier {
  private readonly consumed = new Map<bigint, number>();
  private readonly publicKey: KeyObject | string | Buffer;
  private readonly audit: ShockAudit;

  constructor(publicKey: KeyObject | string | Buffer, audit: ShockAudit = {}) {
    this.publicKey = publicKey;
    this.audit = audit;
  }

  verify(declaredLength: number, payload: Uint8Array, signature: Uint8Array, nowSecs: number): VerifiedShockBatch {
    try {
      if (!Number.isSafeInteger(nowSecs) || nowSecs < 0) throw new ShockScenarioError('malformed', 'time must be a non-negative safe integer');
      if (!Number.isSafeInteger(declaredLength) || declaredLength < 0 || declaredLength > MAX_SHOCK_BYTES) {
        throw new ShockScenarioError('too_large', 'declared scenario exceeds 4 KiB');
      }
      if (declaredLength !== payload.byteLength) throw new ShockScenarioError('length_mismatch', 'declared length differs from payload');
      if (payload.byteLength < SHOCK_HEADER_BYTES) throw new ShockScenarioError('malformed', 'scenario header is truncated');
      if (signature.byteLength !== 64 || !verify(null, Buffer.from(payload), this.publicKey, Buffer.from(signature))) throw new ShockScenarioError('bad_signature', 'scenario signature is invalid');

      const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
      const nonce = readU64(view, 0);
      const issuedBig = readU64(view, 8);
      const expiresBig = readU64(view, 16);
      const count = readU32(view, 24);
      if (issuedBig > BigInt(Number.MAX_SAFE_INTEGER) || expiresBig > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new ShockScenarioError('malformed', 'scenario time is out of range');
      }
      const issuedAt = Number(issuedBig);
      const expiresAt = Number(expiresBig);
      if (expiresAt <= issuedAt || nowSecs >= expiresAt) throw new ShockScenarioError('expired', 'scenario has expired or has invalid expiry');
      if (expiresAt - issuedAt > MAX_SHOCK_TTL_SECS) throw new ShockScenarioError('ttl_too_long', 'scenario lifetime exceeds five minutes');
      if (nowSecs < issuedAt) throw new ShockScenarioError('not_yet_valid', 'scenario is not yet valid');
      if (count < 1 || count > MAX_SHOCK_SCENARIOS || payload.byteLength !== SHOCK_HEADER_BYTES + count * SHOCK_RECORD_BYTES) {
        throw new ShockScenarioError('malformed', 'scenario count or payload length is invalid');
      }

      for (const [seenNonce, expiry] of this.consumed) if (expiry <= nowSecs) this.consumed.delete(seenNonce);
      if (this.consumed.has(nonce)) throw new ShockScenarioError('nonce_replayed', 'scenario nonce was already consumed');
      if (this.consumed.size >= MAX_NONCE_ENTRIES) throw new ShockScenarioError('replay_cache_full', 'replay cache is full');

      const scenarios: ShockScenario[] = [];
      for (let i = 0; i < count; i++) {
        const offset = SHOCK_HEADER_BYTES + i * SHOCK_RECORD_BYTES;
        const assetId = readU32(view, offset);
        const shockBps = readI32(view, offset + 4);
        const oraclePrice = readU128(view, offset + 8);
        if (assetId === 0) throw new ShockScenarioError('invalid_asset', 'asset id must be nonzero');
        if (shockBps < -9_900 || shockBps > 10_000) throw new ShockScenarioError('invalid_shock', 'shock must be in -9900..=10000 bps');
        if (oraclePrice === 0n) throw new ShockScenarioError('invalid_price', 'oracle price must be positive');
        scenarios.push({ assetId, shockBps, oraclePrice, collateral: readU128(view, offset + 24), debt: readU128(view, offset + 40) });
      }
      this.consumed.set(nonce, expiresAt);
      this.audit.onDecision?.('accepted');
      return { nonce, issuedAt, expiresAt, scenarios };
    } catch (error) {
      const rejection = error instanceof ShockScenarioError ? error : new ShockScenarioError('malformed', 'scenario verification failed');
      this.audit.onDecision?.(rejection.code);
      throw rejection;
    }
  }
}