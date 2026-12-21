import { describe, expect, it } from 'vitest';
import { MAX_AMOUNT, ProtocolShareError, parseAmount, splitProtocolShare } from './protocol_share';

const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return (e as ProtocolShareError).code;
  }
  return 'OK';
};

describe('protocol share (#1972)', () => {
  it('floors each recipient share and gives dust to suppliers', () => {
    const split = splitProtocolShare('1001', [{ id: 'treasury', bps: 1_000 }, { id: 'insurance', bps: 333 }]);
    expect(split).toEqual({ recipients: { treasury: 100n, insurance: 33n }, suppliers: 868n });
  });

  it('handles no recipients, zero interest and a full 100% share', () => {
    expect(splitProtocolShare(500, [])).toEqual({ recipients: {}, suppliers: 500n });
    expect(splitProtocolShare(0n, [{ id: 't', bps: 5_000 }])).toEqual({ recipients: { t: 0n }, suppliers: 0n });
    expect(splitProtocolShare(7n, [{ id: 't', bps: 10_000 }])).toEqual({ recipients: { t: 7n }, suppliers: 0n });
  });

  it('accepts i128::MAX without overflowing the conservation check', () => {
    const split = splitProtocolShare(MAX_AMOUNT, [{ id: 't', bps: 9_999 }]);
    expect(split.recipients.t! + split.suppliers).toBe(MAX_AMOUNT);
  });

  it.each([
    ['-1'], ['1.5'], ['1e6'], [' 10'], ['0x10'], ['007'], [1.5], [Number.NaN], [Infinity], [-3], [null], [{}], [MAX_AMOUNT + 1n],
  ])('rejects the amount %p', (value) => {
    expect(code(() => parseAmount(value))).toBe('INVALID_AMOUNT');
  });

  it.each([
    ['SHARE_OVER_100', [{ id: 'a', bps: 6_000 }, { id: 'b', bps: 4_001 }]],
    ['DUPLICATE_RECIPIENT', [{ id: 'a', bps: 1 }, { id: 'a', bps: 1 }]],
    ['INVALID_BPS', [{ id: 'a', bps: 1.5 }]],
    ['INVALID_BPS', [{ id: '', bps: 1 }]],
    ['INVALID_BPS', [{ id: 'a', bps: -1 }]],
    ['INVALID_BPS', 'treasury'],
    ['TOO_MANY_RECIPIENTS', Array.from({ length: 9 }, (_, i) => ({ id: `r${i}`, bps: 1 }))],
  ])('rejects recipients: %s', (expected, recipients) => {
    expect(code(() => splitProtocolShare(100, recipients))).toBe(expected);
  });
});
