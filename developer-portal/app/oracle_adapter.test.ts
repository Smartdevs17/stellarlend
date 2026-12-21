import { describe, expect, it, vi } from 'vitest';
import {
  latestOracleQuote,
  OracleAdapterError,
  type OracleAdapterTelemetry,
  type OracleQuote,
  type OracleSource,
} from './oracle_adapter';

const quote = (overrides: Partial<OracleQuote> = {}): OracleQuote => ({
  asset: 'XLM',
  price: 123n,
  decimals: 7,
  timestamp: 990,
  confidence: 100,
  ...overrides,
});
const source = (value: OracleQuote | (() => never)): OracleSource => ({
  fetch: () => typeof value === 'function' ? value() : value,
});
const telemetry = (): OracleAdapterTelemetry => ({
  success: vi.fn(),
  fallback: vi.fn(),
  failure: vi.fn(),
});

describe('portal oracle adapter (#1915)', () => {
  it('returns a validated primary quote and records success', () => {
    const events = telemetry();
    expect(latestOracleQuote('XLM', source(quote()), undefined, { nowSecs: 1_000, maxStalenessSecs: 10, telemetry: events })).toEqual(quote());
    expect(events.success).toHaveBeenCalledWith('XLM', quote(), 'primary');
  });

  it('uses fallback when the primary source throws', () => {
    const events = telemetry();
    expect(latestOracleQuote('XLM', source(() => { throw new Error('offline'); }), source(quote({ price: 456n })), { nowSecs: 1_000, telemetry: events })).toEqual(quote({ price: 456n }));
    expect(events.fallback).toHaveBeenCalledWith('XLM', 'SOURCE_UNAVAILABLE');
    expect(events.success).toHaveBeenCalledWith('XLM', quote({ price: 456n }), 'fallback');
  });

  it('uses fallback when primary validation fails and reports fallback failure', () => {
    const events = telemetry();
    expect(() => latestOracleQuote('XLM', source(quote({ price: 0n })), source(quote({ timestamp: 1_001 })), { nowSecs: 1_000, telemetry: events })).toThrow(OracleAdapterError);
    expect(events.fallback).toHaveBeenCalledWith('XLM', 'INVALID_QUOTE');
    expect(events.failure).toHaveBeenCalledWith('XLM', 'INVALID_QUOTE');
    expect(events.success).not.toHaveBeenCalled();
  });

  it('rejects stale quotes and accepts the exact age boundary', () => {
    expect(latestOracleQuote('XLM', source(quote({ timestamp: 900 })), undefined, { nowSecs: 1_000, maxStalenessSecs: 100 })).toEqual(quote({ timestamp: 900 }));
    expect(() => latestOracleQuote('XLM', source(quote({ timestamp: 899 })), undefined, { nowSecs: 1_000, maxStalenessSecs: 100 })).toThrow(expect.objectContaining({ code: 'STALE_QUOTE' }));
  });

  it('rejects wrong assets, precision and confidence bounds', () => {
    for (const invalid of [quote({ asset: 'USDC' }), quote({ decimals: 19 }), quote({ confidence: 10_001 })]) {
      expect(() => latestOracleQuote('XLM', source(invalid), undefined, { nowSecs: 1_000 })).toThrow(expect.objectContaining({ code: 'INVALID_QUOTE' }));
    }
  });

  it('reports a failed primary when no fallback is configured', () => {
    const events = telemetry();
    expect(() => latestOracleQuote('XLM', source(() => { throw new Error('offline'); }), undefined, { nowSecs: 1_000, telemetry: events })).toThrow(expect.objectContaining({ code: 'SOURCE_UNAVAILABLE' }));
    expect(events.failure).toHaveBeenCalledWith('XLM', 'SOURCE_UNAVAILABLE');
    expect(events.fallback).not.toHaveBeenCalled();
  });
});
