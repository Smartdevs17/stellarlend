/**
 * Protocol share of borrow interest across several recipients (issue #1972).
 *
 * Interest accrued in a period is split between protocol recipients (treasury,
 * insurance fund, ...) by basis points, and suppliers receive the rest. Every
 * recipient share is floored, so rounding dust goes to suppliers and the split
 * always adds back to the input exactly. Inputs may come from config files or
 * API bodies, so they are parsed strictly: no floats, exponents, signs,
 * whitespace or out-of-range values.
 */

export const BPS = 10_000n;
export const MAX_RECIPIENTS = 8;
/** i128::MAX, the largest amount the on-chain side can hold. */
export const MAX_AMOUNT = (1n << 127n) - 1n;

export type ProtocolShareErrorCode = 'INVALID_AMOUNT' | 'INVALID_BPS' | 'DUPLICATE_RECIPIENT' | 'TOO_MANY_RECIPIENTS' | 'SHARE_OVER_100';

export class ProtocolShareError extends Error {
  constructor(
    public readonly code: ProtocolShareErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ProtocolShareError';
  }
}

export interface ShareRecipient {
  id: string;
  bps: number;
}

export interface ProtocolShareSplit {
  recipients: Record<string, bigint>;
  suppliers: bigint;
}

/** Parses an untrusted amount: a bigint, a safe non-negative integer, or a plain decimal integer string. */
export function parseAmount(value: unknown): bigint {
  let parsed: bigint | undefined;
  if (typeof value === 'bigint') parsed = value;
  else if (typeof value === 'number' && Number.isSafeInteger(value)) parsed = BigInt(value);
  else if (typeof value === 'string' && /^(0|[1-9]\d{0,38})$/.test(value)) parsed = BigInt(value);
  if (parsed === undefined || parsed < 0n || parsed > MAX_AMOUNT) {
    throw new ProtocolShareError('INVALID_AMOUNT', 'Amount must be an integer in 0..=i128::MAX');
  }
  return parsed;
}

export function validateRecipients(recipients: unknown): ShareRecipient[] {
  if (!Array.isArray(recipients)) throw new ProtocolShareError('INVALID_BPS', 'Recipients must be an array');
  if (recipients.length > MAX_RECIPIENTS) {
    throw new ProtocolShareError('TOO_MANY_RECIPIENTS', `At most ${MAX_RECIPIENTS} recipients`);
  }
  const seen = new Set<string>();
  let total = 0;
  for (const r of recipients as ShareRecipient[]) {
    if (!r || typeof r.id !== 'string' || !r.id || !Number.isInteger(r.bps) || r.bps < 0 || r.bps > Number(BPS)) {
      throw new ProtocolShareError('INVALID_BPS', 'Each recipient needs an id and integer bps in 0..=10000');
    }
    if (seen.has(r.id)) throw new ProtocolShareError('DUPLICATE_RECIPIENT', `Recipient ${r.id} is listed twice`);
    seen.add(r.id);
    total += r.bps;
  }
  if (total > Number(BPS)) throw new ProtocolShareError('SHARE_OVER_100', 'Recipient shares add up to more than 100%');
  return recipients as ShareRecipient[];
}

export function splitProtocolShare(interest: unknown, recipients: unknown): ProtocolShareSplit {
  const amount = parseAmount(interest);
  const valid = validateRecipients(recipients);
  const out: Record<string, bigint> = {};
  let taken = 0n;
  for (const r of valid) {
    const share = (amount * BigInt(r.bps)) / BPS;
    out[r.id] = share;
    taken += share;
  }
  return { recipients: out, suppliers: amount - taken };
}
