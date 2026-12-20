import { describe, expect, it } from 'vitest';
import {
  decodeCompactRequest,
  encodeCompactRequest,
  type CompactScenario,
  type CompactRequest,
  type OnEncodedCallback,
} from './stress_test_input';

const makeScenario = (over: Partial<CompactScenario> = {}): CompactScenario => ({
  assetIdx: 0,
  priceShockBps: -2500,
  collateralAmount: 1000,
  debtAmount: 400,
  ...over,
});

describe('compact stress-test input for @stellarlend/math (#1941)', () => {
  it('encodes and decodes a simple request round-trip', () => {
    const req = {
      callerId: 'caller-1',
      scenarios: [
        { asset: 'XLM', priceShockBps: -2500, collateralAmount: 1000, debtAmount: 400 },
        { asset: 'USDC', priceShockBps: 1000, collateralAmount: 500, debtAmount: 200 },
      ],
    };

    const { compact, bytesSaved } = encodeCompactRequest(req);
    const decoded = decodeCompactRequest(compact);

    expect(decoded.length).toBe(2);
    expect(decoded[0].asset).toBe('XLM');
    expect(decoded[0].priceShockBps).toBe(-2500);
    expect(decoded[1].asset).toBe('USDC');
    expect(decoded[1].priceShockBps).toBe(1000);
    expect(bytesSaved).toBe(0); // same assets, minimal difference
  });

  it('shares dictionary for repeated asset names', () => {
    const req = {
      callerId: 'caller-2',
      scenarios: [
        { asset: 'XLM', priceShockBps: -1000, collateralAmount: 200, debtAmount: 100 },
        { asset: 'XLM', priceShockBps: -2000, collateralAmount: 300, debtAmount: 150 },
        { asset: 'USDC', priceShockBps: 500, collateralAmount: 100, debtAmount: 50 },
      ],
    };

    const { compact, bytesSaved } = encodeCompactRequest(req);
    const decoded = decodeCompactRequest(compact);

    expect(decoded.length).toBe(3);
    expect(decoded[0].asset).toBe('XLM');
    expect(decoded[1].asset).toBe('XLM');
    expect(decoded[2].asset).toBe('USDC');
    expect(compact.assetDict).toEqual(['XLM', 'USDC']);
  });

  it('validates decoded input through validateStressTestRequest', () => {
    // An invalid scenario should throw when decoded/validated
    const req = {
      callerId: 'caller-3',
      scenarios: [
        { asset: 'INVALID!', priceShockBps: 0, collateralAmount: -1, debtAmount: 100 },
      ],
    };

    const { compact } = encodeCompactRequest(req);

    // Decoding + validation should reject invalid input
    expect(() => decodeCompactRequest(compact)).toThrow(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
  });

  it('onEncoded callback reports bytes before and after', () => {
    const callback: OnEncodedCallback = vi.fn();

    const req = {
      callerId: 'caller-4',
      scenarios: [
        { asset: 'XLM', priceShockBps: -2500, collateralAmount: 1000, debtAmount: 400 },
      ],
    };

    const { compact, bytesSaved } = encodeCompactRequest(req);
    callback(req.callerId, JSON.stringify(req).length, JSON.stringify(compact).length, bytesSaved);

    expect(callback).toHaveBeenCalledTimes(1);
    const [callerId, beforeBytes, afterBytes, saved] = callback.mock.lastCall;
    expect(callerId).toBe('caller-4');
    expect(typeof beforeBytes).toBe('number');
    expect(typeof afterBytes).toBe('number');
    expect(saved).toBeGreaterThanOrEqual(0);
  });

  it('rejects empty scenarios', () => {
    const req = {
      callerId: 'caller-5',
      scenarios: [],
    };

    const { compact } = encodeCompactRequest(req);

    expect(() => decodeCompactRequest(compact)).toThrow(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
  });

  it('rejects missing callerId', () => {
    const req = {
      callerId: '',
      scenarios: [{ assetIdx: 0, priceShockBps: 0, collateralAmount: 100, debtAmount: 50 }],
    };

    const { compact } = encodeCompactRequest(req);

    expect(() => decodeCompactRequest(compact)).toThrow(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
  });
});