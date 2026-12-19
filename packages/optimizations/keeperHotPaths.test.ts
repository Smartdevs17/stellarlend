import { describe, expect, it } from 'vitest';
import {
  accrualCheckpointKey,
  creditLineKey,
  encodeWithdrawCap,
  slashPage,
} from './keeperHotPaths';

describe('keeper hot paths', () => {
  it('bounds slashing SQL pages per tenant (#1951)', () => {
    expect(slashPage('t1', 2, 10_000)).toEqual({
      key: 'slash:t1',
      offset: 20,
      limit: 500,
    });
  });

  it('names accrual checkpoints by asset and ledger (#1952)', () => {
    expect(accrualCheckpointKey('XLM', 42)).toBe('accrual:XLM:42');
  });

  it('builds covering-index credit-line keys (#1953)', () => {
    expect(creditLineKey('t1', 'G1')).toBe('cl:t1:G1');
  });

  it('encodes withdraw caps without precision loss (#1956)', () => {
    expect(encodeWithdrawCap(9007199254740993n)).toBe('9007199254740993');
    expect(encodeWithdrawCap(null)).toBeNull();
  });
});
