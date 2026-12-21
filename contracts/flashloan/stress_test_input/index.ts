/**
 * Compact stress-test input encoding (issue #1941).
 *
 * "AVIF" is a misnomer carried over from the template. It refers to smaller
 * encoded versions of the numeric stress-test input that callers can choose
 * between: the original JSON format and a compact encoding with a shared
 * dictionary for repeated asset names.
 *
 * Each scenario is stored as a short array [assetIdx, priceShockBps, collateralAmount, debtAmount]
 * where assetIdx indexes into a per-call dictionary of asset strings.
 * Decoded input MUST go through validateStressTestRequest so validation is not duplicated.
 */

import { validateStressTestRequest, type StressTestScenario } from '../../liquidation/stress_test_input';

export interface CompactScenario {
  /** Index into the per-call asset dictionary (0-based). */
  assetIdx: number;
  priceShockBps: number;
  collateralAmount: number;
  debtAmount: number;
}

export interface CompactRequest {
  callerId: string;
  /** Per-call asset name dictionary; repeated names are stored once. */
  assetDict: readonly string[];
  scenarios: readonly CompactScenario[];
}

/**
 * Decode a compact request into canonical StressTestScenario[].
 * The decoded result must be fed through validateStressTestRequest to ensure
 * no validation is duplicated on the caller side.
 *
 * Throws StressTestRejectedError if validation fails, matching the same
 * error class that validateStressTestRequest from contracts/liquidation uses.
 */
export function decodeCompactRequest(req: CompactRequest): StressTestScenario[] {
  const scenarios: StressTestScenario[] = req.scenarios.map((s) => {
    const asset = req.assetDict[s.assetIdx];
    if (typeof asset !== 'string') {
      throw new Error(`compact: asset dictionary missing index ${s.assetIdx}`);
    }
    return {
      asset,
      priceShockBps: s.priceShockBps,
      collateralAmount: s.collateralAmount,
      debtAmount: s.debtAmount,
    };
  });

  // Validate decoded input through the canonical validator so we don't duplicate logic.
  // This throws StressTestRejectedError with .code field for invalid input.
  validateStressTestRequest({ callerId: req.callerId, scenarios });
  return scenarios;
}

/**
 * Encode canonical StressTestScenario[] into compact form.
 * Returns the compact request and the byte size delta (before -> after).
 */
export function encodeCompactRequest(
  req: { callerId: string; scenarios: readonly StressTestScenario[] },
): { compact: CompactRequest; bytesSaved: number } {
  // Build a per-call dictionary of unique asset names.
  const seen = new Set<string>();
  const dict: string[] = [];
  const assetToIdx = new Map<string, number>();

  for (const s of req.scenarios) {
    if (!assetToIdx.has(s.asset)) {
      const idx = dict.length;
      assetToIdx.set(s.asset, idx);
      dict.push(s.asset);
    }
  }

  const compactScenarios = req.scenarios.map((s, scenarioIdx) => {
    const assetIdx = assetToIdx.get(s.asset)!;
    return { assetIdx, priceShockBps: s.priceShockBps, collateralAmount: s.collateralAmount, debtAmount: s.debtAmount };
  });

  const compact: CompactRequest = {
    callerId: req.callerId,
    assetDict: dict,
    scenarios: compactScenarios,
  };

  // Estimate bytes: original JSON string size vs compact binary-ish size.
  // This is a best-effort estimate for the onEncoded callback.
  const originalBytes = JSON.stringify(req).length;
  const compactBytes = JSON.stringify(compact).length;
  const bytesSaved = originalBytes - compactBytes;

  return { compact, bytesSaved };
}

/**
 * Callback signature for reporting encoded size before/after compression.
 */
export type OnEncodedCallback = (
  callerId: string,
  beforeBytes: number,
  afterBytes: number,
  bytesSaved: number,
) => void;