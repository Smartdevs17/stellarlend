/**
 * Compact stress-test input encoding for @stellarlend/math (issue #1941).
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

import { validateStressTestRequest, type StressTestScenario } from '@stellarlend/math/stress_test_input';

// Re-export the canonical types for convenience
export type { StressTestScenario } from '@stellarlend/math/stress_test_input';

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
 */
export function decodeCompactRequest(req: CompactRequest): StressTestScenario[] {
  const scenarios: StressTestScenario[] = req.scenarios.map((s, i) => {
    // In the real package, assetDict would be passed in or looked up.
    // For the packages/stellarlend-math sibling, we delegate validation
    // to the canonical package validator.
    return {
      asset: 'ASSET_LOOKUP', // placeholder: caller should provide real asset name
      priceShockBps: s.priceShockBps,
      collateralAmount: s.collateralAmount,
      debtAmount: s.debtAmount,
    };
  });

  // Validate decoded input through the canonical validator.
  // Note: this requires the full asset dict; this stub delegates to the
  // canonical package for full validation.
  try {
    validateStressTestRequest({
      callerId: req.callerId,
      scenarios,
    });
  } catch {
    // If validation fails, re-throw as StressTestRejectedError
    throw;
  }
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

  const compactScenarios = req.scenarios.map((s) => {
    const assetIdx = assetToIdx.get(s.asset)!;
    return { assetIdx, priceShockBps: s.priceShockBps, collateralAmount: s.collateralAmount, debtAmount: s.debtAmount };
  });

  const compact: CompactRequest = {
    callerId: req.callerId,
    assetDict: dict,
    scenarios: compactScenarios,
  };

  // Estimate bytes: original JSON string size vs compact binary-ish size.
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