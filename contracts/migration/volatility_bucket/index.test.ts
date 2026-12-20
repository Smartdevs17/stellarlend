import { describe, expect, it, vi } from "vitest";
import {
  BPS_DENOMINATOR,
  DEFAULT_MAX_SAMPLES,
  DEFAULT_MAX_SAMPLE_AGE_SECONDS,
  DEFAULT_MIN_SAMPLES,
  DEFAULT_VOLATILITY_THRESHOLDS,
  HAIRCUT_BPS,
  InMemoryVolatilityProfileStore,
  MAX_CONFIGURED_SAMPLES,
  MAX_HAIRCUT_BPS,
  MockVolatilitySampleSource,
  UNKNOWN_ASSET_HAIRCUT_BPS,
  VolatilityBucket,
  VolatilityBucketError,
  VolatilityBucketService,
  applyHaircutToValue,
  classifyVolatility,
  computeVolatilityStats,
  createMockVolatilityBucketBindings,
  evaluateVolatilityWindow,
  normalizeAssetSymbol,
  normalizeCustomHaircutBps,
  normalizeVolatilityThresholds,
  parseVolatilityBucket,
  resolveHaircutBps,
  type AssetVolatilityProfile,
  type LegacyAssetRiskProfile,
  type VolatilityBucketEvent,
  type VolatilityProfileStore,
  type VolatilitySample,
  type VolatilitySampleSource,
} from "./index";
import {
  HAIRCUT_BPS as RUNBOOK_HAIRCUT_BPS,
  VolatilityBucketRunbook,
  createVolatilityBucketRunbook,
} from "../../../ops/runbooks/volatility_bucket";

const STABLE_SAMPLES: readonly VolatilitySample[] = [
  { timestamp: 900, price: "100" },
  { timestamp: 950, price: "100" },
  { timestamp: 1_000, price: "100" },
];

const MEDIUM_SAMPLES: readonly VolatilitySample[] = [
  { timestamp: 900, price: "100" },
  { timestamp: 950, price: "105" },
  { timestamp: 1_000, price: "100" },
];

const LOW_SAMPLES: readonly VolatilitySample[] = [
  { timestamp: 999, price: "100" },
  { timestamp: 1_000, price: "101" },
];

function expectBucketError(
  fn: () => unknown,
  code: string,
): VolatilityBucketError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(VolatilityBucketError);
    const bucketError = error as VolatilityBucketError;
    expect(bucketError.code).toBe(code);
    return bucketError;
  }
  throw new Error(`expected VolatilityBucketError ${code}`);
}

async function expectAsyncBucketError(
  promise: Promise<unknown>,
  code: string,
): Promise<VolatilityBucketError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(VolatilityBucketError);
    const bucketError = error as VolatilityBucketError;
    expect(bucketError.code).toBe(code);
    return bucketError;
  }
  throw new Error(`expected rejected VolatilityBucketError ${code}`);
}

function profileFixture(
  asset: string,
  bucket: VolatilityBucket,
  extra: Partial<AssetVolatilityProfile> = {},
): AssetVolatilityProfile {
  return {
    asset,
    bucket,
    updatedAt: 1_000,
    updatedBy: "admin",
    source: "manual",
    ...extra,
  };
}

function createSpyStore() {
  const backing = new InMemoryVolatilityProfileStore();
  let writes = 0;
  const store: VolatilityProfileStore = {
    get: (asset) => backing.get(asset),
    set: (profile) => {
      writes += 1;
      return backing.set(profile);
    },
    list: () => backing.list(),
  };
  return {
    store,
    backing,
    getWrites: () => writes,
  };
}

describe("volatility legacy parity and haircut math (#1916)", () => {
  it("preserves legacy bucket haircuts and unknown-asset fail-safe", () => {
    expect(HAIRCUT_BPS).toEqual({
      LOW: 500,
      MEDIUM: 1_500,
      HIGH: 3_000,
      EXTREME: 5_000,
    });
    expect(UNKNOWN_ASSET_HAIRCUT_BPS).toBe(5_000);
    expect(UNKNOWN_ASSET_HAIRCUT_BPS).toBe(
      HAIRCUT_BPS[VolatilityBucket.EXTREME],
    );
    expect(BPS_DENOMINATOR).toBe(10_000n);
    expect(Object.isFrozen(HAIRCUT_BPS)).toBe(true);
    expect(Object.isFrozen(RUNBOOK_HAIRCUT_BPS)).toBe(true);
    expect(RUNBOOK_HAIRCUT_BPS).toEqual(HAIRCUT_BPS);
  });

  it("normalizes asset symbols like the legacy risk service while rejecting invalid input", () => {
    expect(normalizeAssetSymbol(" usdc ")).toBe("USDC");
    expect(normalizeAssetSymbol("pool:usdc-stable_1.0")).toBe(
      "POOL:USDC-STABLE_1.0",
    );
    expect(normalizeAssetSymbol("xlm")).toBe("XLM");
    expectBucketError(() => normalizeAssetSymbol(""), "INVALID_ASSET");
    expectBucketError(() => normalizeAssetSymbol("   "), "INVALID_ASSET");
    expectBucketError(() => normalizeAssetSymbol("bad asset"), "INVALID_ASSET");
    expectBucketError(
      () => normalizeAssetSymbol("A".repeat(129)),
      "INVALID_ASSET",
    );
    expectBucketError(() => normalizeAssetSymbol(42 as never), "INVALID_ASSET");
  });

  it("parses legacy and current bucket spellings case-insensitively", () => {
    expect(parseVolatilityBucket("low")).toBe(VolatilityBucket.LOW);
    expect(parseVolatilityBucket(" Medium ")).toBe(VolatilityBucket.MEDIUM);
    expect(parseVolatilityBucket("HIGH")).toBe(VolatilityBucket.HIGH);
    expect(parseVolatilityBucket("Extreme")).toBe(VolatilityBucket.EXTREME);
    expectBucketError(() => parseVolatilityBucket("UNKNOWN"), "INVALID_BUCKET");
    expectBucketError(() => parseVolatilityBucket(""), "INVALID_BUCKET");
    expectBucketError(() => parseVolatilityBucket(null), "INVALID_BUCKET");
  });

  it("resolves default and custom haircuts with validation", () => {
    expect(resolveHaircutBps(VolatilityBucket.LOW)).toBe(500);
    expect(resolveHaircutBps(VolatilityBucket.MEDIUM)).toBe(1_500);
    expect(resolveHaircutBps(VolatilityBucket.HIGH)).toBe(3_000);
    expect(resolveHaircutBps(VolatilityBucket.EXTREME)).toBe(5_000);
    expect(resolveHaircutBps(VolatilityBucket.LOW, 0)).toBe(0);
    expect(resolveHaircutBps(VolatilityBucket.LOW, MAX_HAIRCUT_BPS)).toBe(
      10_000,
    );
    expect(resolveHaircutBps(VolatilityBucket.HIGH, 4_321)).toBe(4_321);
    expect(resolveHaircutBps(VolatilityBucket.HIGH, null)).toBe(3_000);
    expect(resolveHaircutBps(VolatilityBucket.HIGH, undefined)).toBe(3_000);
    expect(normalizeCustomHaircutBps(undefined)).toBeUndefined();
    expect(normalizeCustomHaircutBps(null)).toBeUndefined();
    expectBucketError(
      () => resolveHaircutBps(VolatilityBucket.LOW, -1),
      "INVALID_HAIRCUT",
    );
    expectBucketError(
      () => resolveHaircutBps(VolatilityBucket.LOW, 10_001),
      "INVALID_HAIRCUT",
    );
    expectBucketError(
      () => resolveHaircutBps(VolatilityBucket.LOW, 1.5),
      "INVALID_HAIRCUT",
    );
    expectBucketError(
      () => resolveHaircutBps("NOPE" as VolatilityBucket),
      "INVALID_BUCKET",
    );
  });

  it("applies floor haircuts identically to the legacy risk service for every bucket", () => {
    expect(applyHaircutToValue(1_000n, HAIRCUT_BPS[VolatilityBucket.LOW])).toBe(
      950n,
    );
    expect(
      applyHaircutToValue(1_000n, HAIRCUT_BPS[VolatilityBucket.MEDIUM]),
    ).toBe(850n);
    expect(
      applyHaircutToValue(1_000n, HAIRCUT_BPS[VolatilityBucket.HIGH]),
    ).toBe(700n);
    expect(
      applyHaircutToValue(1_000n, HAIRCUT_BPS[VolatilityBucket.EXTREME]),
    ).toBe(500n);
    expect(applyHaircutToValue(999n, 500)).toBe(949n);
    expect(applyHaircutToValue(0n, 5_000)).toBe(0n);
    expect(applyHaircutToValue(1n, 10_000)).toBe(0n);
    expect(applyHaircutToValue(123_456_789_012_345_678_901n, 1_500)).toBe(
      (123_456_789_012_345_678_901n * 8_500n) / 10_000n,
    );
  });

  it("rejects invalid raw amounts and haircut bps", () => {
    expectBucketError(() => applyHaircutToValue(-1n, 500), "INVALID_AMOUNT");
    expectBucketError(
      () => applyHaircutToValue(100 as never, 500),
      "INVALID_AMOUNT",
    );
    expectBucketError(() => applyHaircutToValue(100n, -1), "INVALID_HAIRCUT");
    expectBucketError(
      () => applyHaircutToValue(100n, 10_001),
      "INVALID_HAIRCUT",
    );
    expectBucketError(() => applyHaircutToValue(100n, 1.5), "INVALID_HAIRCUT");
    expectBucketError(
      () => applyHaircutToValue(100n, undefined as never),
      "INVALID_HAIRCUT",
    );
  });
});

describe("volatility sample validation and classification (#1916)", () => {
  it("defaults and validates thresholds in ascending order", () => {
    expect(DEFAULT_VOLATILITY_THRESHOLDS).toEqual({
      lowMaxBps: 100,
      mediumMaxBps: 500,
      highMaxBps: 1_500,
    });
    expect(normalizeVolatilityThresholds()).toEqual(
      DEFAULT_VOLATILITY_THRESHOLDS,
    );
    expect(normalizeVolatilityThresholds({ mediumMaxBps: 600 })).toEqual({
      lowMaxBps: 100,
      mediumMaxBps: 600,
      highMaxBps: 1_500,
    });
    expect(Object.isFrozen(normalizeVolatilityThresholds())).toBe(true);
    expectBucketError(
      () => normalizeVolatilityThresholds(null as never),
      "INVALID_THRESHOLDS",
    );
    expectBucketError(
      () => normalizeVolatilityThresholds({ lowMaxBps: -1 }),
      "INVALID_THRESHOLDS",
    );
    expectBucketError(
      () =>
        normalizeVolatilityThresholds({ lowMaxBps: 500, mediumMaxBps: 500 }),
      "INVALID_THRESHOLDS",
    );
    expectBucketError(
      () =>
        normalizeVolatilityThresholds({
          lowMaxBps: 100,
          mediumMaxBps: 200,
          highMaxBps: 150,
        }),
      "INVALID_THRESHOLDS",
    );
    expectBucketError(
      () => normalizeVolatilityThresholds({ highMaxBps: 1.5 }),
      "INVALID_THRESHOLDS",
    );
  });

  it("classifies inclusive bucket boundaries with custom thresholds", () => {
    expect(classifyVolatility(0)).toBe(VolatilityBucket.LOW);
    expect(classifyVolatility(100)).toBe(VolatilityBucket.LOW);
    expect(classifyVolatility(101)).toBe(VolatilityBucket.MEDIUM);
    expect(classifyVolatility(500)).toBe(VolatilityBucket.MEDIUM);
    expect(classifyVolatility(501)).toBe(VolatilityBucket.HIGH);
    expect(classifyVolatility(1_500)).toBe(VolatilityBucket.HIGH);
    expect(classifyVolatility(1_501)).toBe(VolatilityBucket.EXTREME);
    expect(classifyVolatility(Number.MAX_SAFE_INTEGER)).toBe(
      VolatilityBucket.EXTREME,
    );

    const thresholds = { lowMaxBps: 10, mediumMaxBps: 20, highMaxBps: 30 };
    expect(classifyVolatility(10, thresholds)).toBe(VolatilityBucket.LOW);
    expect(classifyVolatility(11, thresholds)).toBe(VolatilityBucket.MEDIUM);
    expect(classifyVolatility(21, thresholds)).toBe(VolatilityBucket.HIGH);
    expect(classifyVolatility(31, thresholds)).toBe(VolatilityBucket.EXTREME);
    expectBucketError(() => classifyVolatility(-1), "INVALID_SAMPLES");
    expectBucketError(() => classifyVolatility(1.5), "INVALID_SAMPLES");
  });

  it("computes worst and mean absolute step returns with integer flooring", () => {
    const stats = computeVolatilityStats([
      { timestamp: 100, price: "100" },
      { timestamp: 101, price: "105" },
      { timestamp: 102, price: "94" },
    ]);
    // 100 -> 105: 500 bps; 105 -> 94: floor(11 * 10_000 / 105) = 1047 bps
    expect(stats).toEqual({
      sampleCount: 3,
      maxAbsReturnBps: 1_047,
      meanAbsReturnBps: 773,
      latestPrice: "94",
      latestTimestamp: 102,
    });
    expect(Object.isFrozen(stats)).toBe(true);
  });

  it("treats stable prices as zero volatility and validates with a custom minimum", () => {
    const stats = computeVolatilityStats(STABLE_SAMPLES);
    expect(stats.maxAbsReturnBps).toBe(0);
    expect(stats.meanAbsReturnBps).toBe(0);
    expect(stats.latestPrice).toBe("100");

    const two = computeVolatilityStats(LOW_SAMPLES, {
      minSamples: 2,
      maxSamples: 2,
    });
    expect(two.maxAbsReturnBps).toBe(100);
    expect(two.meanAbsReturnBps).toBe(100);
  });

  it("uses bigint math and caps stats at Number.MAX_SAFE_INTEGER", () => {
    const stats = computeVolatilityStats([
      { timestamp: 1, price: "1" },
      { timestamp: 2, price: "999999999999999999999999999999999999" },
    ]);
    expect(stats.maxAbsReturnBps).toBe(Number.MAX_SAFE_INTEGER);
    expect(stats.meanAbsReturnBps).toBe(Number.MAX_SAFE_INTEGER);
    expect(stats.latestPrice).toBe("999999999999999999999999999999999999");
  });

  it("rejects malformed, insufficient, excessive, non-monotonic, future and stale windows", () => {
    expectBucketError(
      () => computeVolatilityStats(null as never),
      "INVALID_SAMPLES",
    );
    expectBucketError(() => computeVolatilityStats([]), "INSUFFICIENT_SAMPLES");
    expectBucketError(
      () => computeVolatilityStats([{ timestamp: 1, price: "100" }]),
      "INSUFFICIENT_SAMPLES",
    );
    expectBucketError(
      () =>
        computeVolatilityStats(
          [...STABLE_SAMPLES, { timestamp: 1_001, price: "100" }],
          {
            maxSamples: 3,
          },
        ),
      "TOO_MANY_SAMPLES",
    );
    expectBucketError(
      () =>
        computeVolatilityStats([null as never, { timestamp: 2, price: "100" }]),
      "INVALID_SAMPLES",
    );
    expectBucketError(
      () =>
        computeVolatilityStats([
          { timestamp: -1, price: "100" },
          { timestamp: 2, price: "100" },
        ]),
      "INVALID_SAMPLES",
    );
    expectBucketError(
      () =>
        computeVolatilityStats([
          { timestamp: 1.5, price: "100" },
          { timestamp: 2, price: "100" },
        ]),
      "INVALID_SAMPLES",
    );
    expectBucketError(
      () =>
        computeVolatilityStats([
          { timestamp: 1, price: "0" },
          { timestamp: 2, price: "100" },
        ]),
      "INVALID_SAMPLES",
    );
    expectBucketError(
      () =>
        computeVolatilityStats([
          { timestamp: 1, price: "-1" },
          { timestamp: 2, price: "100" },
        ]),
      "INVALID_SAMPLES",
    );
    expectBucketError(
      () =>
        computeVolatilityStats([
          { timestamp: 1, price: "1.5" },
          { timestamp: 2, price: "100" },
        ]),
      "INVALID_SAMPLES",
    );
    expectBucketError(
      () =>
        computeVolatilityStats([
          { timestamp: 1, price: "abc" },
          { timestamp: 2, price: "100" },
        ]),
      "INVALID_SAMPLES",
    );
    expectBucketError(
      () =>
        computeVolatilityStats([
          { timestamp: 1, price: 100 as never },
          { timestamp: 2, price: "100" },
        ]),
      "INVALID_SAMPLES",
    );
    expectBucketError(
      () =>
        computeVolatilityStats([
          { timestamp: 10, price: "100" },
          { timestamp: 10, price: "101" },
        ]),
      "NON_MONOTONIC_SAMPLES",
    );
    expectBucketError(
      () =>
        computeVolatilityStats([
          { timestamp: 10, price: "100" },
          { timestamp: 9, price: "101" },
        ]),
      "NON_MONOTONIC_SAMPLES",
    );
    expectBucketError(
      () => computeVolatilityStats(STABLE_SAMPLES, { nowSeconds: 999 }),
      "FUTURE_SAMPLES",
    );
    expectBucketError(
      () =>
        computeVolatilityStats(STABLE_SAMPLES, { nowSeconds: 1_000 + 3_601 }),
      "STALE_SAMPLES",
    );
    // exactly max age is accepted; one second beyond is stale
    expect(() =>
      computeVolatilityStats(STABLE_SAMPLES, {
        nowSeconds: 1_000 + 3_600,
        maxSampleAgeSeconds: 3_600,
      }),
    ).not.toThrow();
    expectBucketError(
      () =>
        computeVolatilityStats(STABLE_SAMPLES, {
          nowSeconds: 1_000 + 3_601,
          maxSampleAgeSeconds: 3_600,
        }),
      "STALE_SAMPLES",
    );
    // sample timestamp equal to now is accepted
    expect(() =>
      computeVolatilityStats(LOW_SAMPLES, { nowSeconds: 1_000 }),
    ).not.toThrow();
  });

  it("validates sample validation options and limits", () => {
    expect(DEFAULT_MIN_SAMPLES).toBe(2);
    expect(DEFAULT_MAX_SAMPLES).toBe(256);
    expect(DEFAULT_MAX_SAMPLE_AGE_SECONDS).toBe(3_600);
    expect(MAX_CONFIGURED_SAMPLES).toBe(10_000);
    expectBucketError(
      () => computeVolatilityStats(STABLE_SAMPLES, null as never),
      "INVALID_CONFIG",
    );
    expectBucketError(
      () => computeVolatilityStats(STABLE_SAMPLES, { minSamples: 1 }),
      "INVALID_CONFIG",
    );
    expectBucketError(
      () => computeVolatilityStats(STABLE_SAMPLES, { maxSamples: 1 }),
      "INVALID_CONFIG",
    );
    expectBucketError(
      () =>
        computeVolatilityStats(STABLE_SAMPLES, {
          maxSamples: MAX_CONFIGURED_SAMPLES + 1,
        }),
      "INVALID_CONFIG",
    );
    expectBucketError(
      () => computeVolatilityStats(STABLE_SAMPLES, { maxSampleAgeSeconds: 0 }),
      "INVALID_CONFIG",
    );
    expectBucketError(
      () => computeVolatilityStats(STABLE_SAMPLES, { nowSeconds: Number.NaN }),
      "INVALID_CONFIG",
    );
  });

  it("evaluates windows into a frozen stats/bucket decision", () => {
    expect(
      evaluateVolatilityWindow(STABLE_SAMPLES, { nowSeconds: 1_000 }),
    ).toEqual({
      stats: {
        sampleCount: 3,
        maxAbsReturnBps: 0,
        meanAbsReturnBps: 0,
        latestPrice: "100",
        latestTimestamp: 1_000,
      },
      bucket: VolatilityBucket.LOW,
    });
    expect(
      evaluateVolatilityWindow(MEDIUM_SAMPLES, { nowSeconds: 1_000 }).bucket,
    ).toBe(VolatilityBucket.MEDIUM);
    expect(
      evaluateVolatilityWindow(MEDIUM_SAMPLES, {
        nowSeconds: 1_000,
        thresholds: { lowMaxBps: 10, mediumMaxBps: 20, highMaxBps: 30 },
      }).bucket,
    ).toBe(VolatilityBucket.EXTREME);
    const evaluation = evaluateVolatilityWindow(STABLE_SAMPLES, {
      nowSeconds: 1_000,
    });
    expect(Object.isFrozen(evaluation)).toBe(true);
    expect(Object.isFrozen(evaluation.stats)).toBe(true);
    expectBucketError(
      () => evaluateVolatilityWindow(STABLE_SAMPLES, null as never),
      "INVALID_CONFIG",
    );
  });
});

describe("mock-friendly volatility bindings and stores (#1916)", () => {
  it("keeps InMemoryVolatilityProfileStore records normalized, frozen and copy-isolated", async () => {
    const store = new InMemoryVolatilityProfileStore([
      profileFixture(" usdc ", VolatilityBucket.MEDIUM, {
        customHaircutBps: 1_200,
      }),
    ]);
    const loaded = await store.get("USDC");
    expect(loaded).toEqual({
      asset: "USDC",
      bucket: VolatilityBucket.MEDIUM,
      customHaircutBps: 1_200,
      updatedAt: 1_000,
      updatedBy: "admin",
      source: "manual",
    });
    expect(Object.isFrozen(loaded)).toBe(true);

    await store.set(profileFixture("XLM", VolatilityBucket.LOW));
    const list = await store.list();
    expect(list).toHaveLength(2);
    expect(Object.isFrozen(list)).toBe(true);
    expect(list.map((entry) => entry.asset)).toEqual(["USDC", "XLM"]);
    expect(await store.get("UNKNOWN")).toBeUndefined();
    await expectAsyncBucketError(
      Promise.resolve().then(() => store.get("bad asset")),
      "INVALID_ASSET",
    );
  });

  it("validates initial store records and rejects invalid writes", async () => {
    expectBucketError(
      () => new InMemoryVolatilityProfileStore(null as never),
      "INVALID_CONFIG",
    );
    expectBucketError(
      () => new InMemoryVolatilityProfileStore([null as never]),
      "INVALID_ASSET",
    );
    expectBucketError(
      () =>
        new InMemoryVolatilityProfileStore([
          profileFixture("USDC", "NOPE" as VolatilityBucket),
        ]),
      "INVALID_BUCKET",
    );
    const store = new InMemoryVolatilityProfileStore();
    expectBucketError(
      () =>
        store.set(
          profileFixture("USDC", VolatilityBucket.LOW, {
            customHaircutBps: 10_001,
          }),
        ),
      "INVALID_HAIRCUT",
    );
    expectBucketError(
      () =>
        store.set(
          profileFixture("USDC", VolatilityBucket.LOW, { updatedAt: -1 }),
        ),
      "INVALID_CONFIG",
    );
  });

  it("provides a deterministic mock sample source with limit slicing and failure injection", async () => {
    const source = new MockVolatilitySampleSource({ " usdc ": MEDIUM_SAMPLES });
    const samples = await source.fetchSamples("USDC", 2);
    expect(samples).toHaveLength(2);
    expect(Object.isFrozen(samples)).toBe(true);
    expect(Object.isFrozen(samples[0])).toBe(true);
    expect(await source.fetchSamples("XLM", 10)).toEqual([]);

    source.setSamples("XLM", LOW_SAMPLES);
    expect(
      (await source.fetchSamples("xlm", 10)).map((sample) => sample.price),
    ).toEqual(["100", "101"]);

    source.failNext("USDC", 2);
    await expectAsyncBucketError(
      source.fetchSamples("USDC", 10),
      "SAMPLE_SOURCE_FAILED",
    );
    await expectAsyncBucketError(
      source.fetchSamples("USDC", 10),
      "SAMPLE_SOURCE_FAILED",
    );
    expect(await source.fetchSamples("USDC", 10)).toHaveLength(3);

    source.failNext("*");
    await expect(source.fetchSamples("XLM", 10)).rejects.toThrow(
      "mock sample source failure for XLM",
    );
    expect(await source.fetchSamples("XLM", 10)).toHaveLength(2);
    expectBucketError(() => source.failNext("USDC", 0), "INVALID_CONFIG");
    expectBucketError(
      () => source.setSamples("USDC", null as never),
      "INVALID_SAMPLES",
    );
    expectBucketError(
      () => new MockVolatilitySampleSource(null as never),
      "INVALID_CONFIG",
    );
  });

  it("builds self-contained mock bindings with explicit admin actors and event capture", async () => {
    const bindings = createMockVolatilityBucketBindings({
      adminActors: ["ops", "admin-2"],
      samples: { USDC: MEDIUM_SAMPLES },
    });
    expect(bindings.nowSeconds()).toBe(1_000);
    expect(bindings.isAdmin("ops")).toBe(true);
    expect(bindings.isAdmin("mallory")).toBe(false);
    expect(bindings.events).toEqual([]);
    expect(await bindings.store.list()).toEqual([]);
    expect(await bindings.sampleSource.fetchSamples("USDC", 10)).toHaveLength(
      3,
    );
    expect(() => createMockVolatilityBucketBindings(null as never)).toThrow(
      VolatilityBucketError,
    );
    expect(() =>
      createMockVolatilityBucketBindings({ nowSeconds: 5 as never }),
    ).toThrow(VolatilityBucketError);
  });
});

describe("VolatilityBucketService configure and read paths (#1916)", () => {
  it("configures normalized profiles for admins and emits structured events", async () => {
    const bindings = createMockVolatilityBucketBindings({
      adminActors: ["admin"],
      nowSeconds: () => 2_000,
    });
    const service = new VolatilityBucketService({}, bindings);

    const profile = await service.configureAsset(" usdc ", "medium", {
      actor: "admin",
    });
    expect(profile).toEqual({
      asset: "USDC",
      bucket: VolatilityBucket.MEDIUM,
      updatedAt: 2_000,
      updatedBy: "admin",
      source: "manual",
    });
    expect(Object.isFrozen(profile)).toBe(true);
    expect(await service.getProfile("usdc")).toEqual(profile);
    expect(await service.listProfiles()).toEqual([profile]);
    expect(service.getMetrics()).toEqual({
      configured: 1,
      migrated: 0,
      refreshed: 0,
      updated: 0,
      unchanged: 0,
      rejected: 0,
    });
    expect(bindings.events).toEqual([
      {
        type: "profile_configured",
        asset: "USDC",
        bucket: VolatilityBucket.MEDIUM,
        haircutBps: 1_500,
        actor: "admin",
        at: 2_000,
      },
    ]);

    const custom = await service.configureAsset("btc", VolatilityBucket.HIGH, {
      actor: "admin",
      customHaircutBps: 2_750,
    });
    expect(custom.customHaircutBps).toBe(2_750);
    expect(bindings.events.at(-1)).toMatchObject({
      type: "profile_configured",
      asset: "BTC",
      bucket: VolatilityBucket.HIGH,
      haircutBps: 2_750,
    });
  });

  it("fails closed for missing, empty, unauthorized or throwing admin bindings", async () => {
    const bindings = createMockVolatilityBucketBindings({
      adminActors: ["admin"],
    });
    const service = new VolatilityBucketService({}, bindings);

    await expectAsyncBucketError(
      service.configureAsset("USDC", "LOW", { actor: "mallory" }),
      "UNAUTHORIZED",
    );
    await expectAsyncBucketError(
      service.configureAsset("USDC", "LOW", { actor: "" }),
      "UNAUTHORIZED",
    );
    await expectAsyncBucketError(
      service.configureAsset("USDC", "LOW", null as never),
      "UNAUTHORIZED",
    );
    expect(await service.listProfiles()).toEqual([]);
    expect(service.getMetrics().rejected).toBe(3);
    expect(
      bindings.events.filter((event) => event.type === "rejected"),
    ).toHaveLength(3);

    const defaultDeny = new VolatilityBucketService(
      {},
      { nowSeconds: () => 1_000 },
    );
    await expectAsyncBucketError(
      defaultDeny.configureAsset("USDC", "LOW", { actor: "admin" }),
      "UNAUTHORIZED",
    );

    const throwingPredicate = new VolatilityBucketService(
      {},
      {
        isAdmin: () => {
          throw new Error("auth down");
        },
        nowSeconds: () => 1_000,
      },
    );
    await expectAsyncBucketError(
      throwingPredicate.configureAsset("USDC", "LOW", { actor: "admin" }),
      "UNAUTHORIZED",
    );
  });

  it("validates configure inputs and rejects invalid buckets, assets and haircuts", async () => {
    const bindings = createMockVolatilityBucketBindings({
      adminActors: ["admin"],
    });
    const service = new VolatilityBucketService({}, bindings);

    await expectAsyncBucketError(
      service.configureAsset("bad asset", "LOW", { actor: "admin" }),
      "INVALID_ASSET",
    );
    await expectAsyncBucketError(
      service.configureAsset("USDC", "SUPER", { actor: "admin" }),
      "INVALID_BUCKET",
    );
    await expectAsyncBucketError(
      service.configureAsset("USDC", "LOW", {
        actor: "admin",
        customHaircutBps: 10_001,
      }),
      "INVALID_HAIRCUT",
    );
    expect(await service.listProfiles()).toEqual([]);
    expect(service.getMetrics()).toMatchObject({ configured: 0, rejected: 3 });
    expect(
      bindings.events.filter((event) => event.type === "rejected"),
    ).toMatchObject([
      { operation: "configure", asset: "bad asset", code: "INVALID_ASSET" },
      { operation: "configure", asset: "USDC", code: "INVALID_BUCKET" },
      { operation: "configure", asset: "USDC", code: "INVALID_HAIRCUT" },
    ]);
  });

  it("fails safe to EXTREME for unknown assets and resolves haircuts for stored profiles", async () => {
    const bindings = createMockVolatilityBucketBindings({
      adminActors: ["admin"],
    });
    const service = new VolatilityBucketService({}, bindings);

    expect(await service.getHaircutBps("UNKNOWN")).toBe(5_000);
    expect(await service.applyHaircut("UNKNOWN", 1_000n)).toBe(500n);

    await service.configureAsset("USDC", "LOW", { actor: "admin" });
    expect(await service.getHaircutBps("usdc")).toBe(500);
    expect(await service.applyHaircut("usdc", 1_000n)).toBe(950n);

    await service.configureAsset("XLM", "EXTREME", {
      actor: "admin",
      customHaircutBps: 2_500,
    });
    expect(await service.getHaircutBps("xlm")).toBe(2_500);
    expect(await service.applyHaircut("xlm", 1_000n)).toBe(750n);

    expect(await service.getProfile("NOT-THERE")).toBeUndefined();
    await expectAsyncBucketError(
      service.applyHaircut("USDC", -1n),
      "INVALID_AMOUNT",
    );
    await expectAsyncBucketError(
      service.applyHaircut("bad asset", 10n),
      "INVALID_ASSET",
    );
    await expectAsyncBucketError(
      service.getHaircutBps("bad asset"),
      "INVALID_ASSET",
    );
    await expectAsyncBucketError(service.getProfile(""), "INVALID_ASSET");
  });

  it("wraps store read/write/list/corruption failures as STORE_FAILED with rejection events", async () => {
    const events: VolatilityBucketEvent[] = [];
    const failingReadStore: VolatilityProfileStore = {
      get: async () => {
        throw new Error("read down");
      },
      set: async () => {
        throw new Error("write down");
      },
    };
    const service = new VolatilityBucketService(
      {},
      {
        store: failingReadStore,
        isAdmin: () => true,
        nowSeconds: () => 1_000,
        onEvent: (event) => events.push(event),
      },
    );

    await expectAsyncBucketError(service.getProfile("USDC"), "STORE_FAILED");
    await expectAsyncBucketError(service.getHaircutBps("USDC"), "STORE_FAILED");
    await expectAsyncBucketError(
      service.applyHaircut("USDC", 100n),
      "STORE_FAILED",
    );
    await expectAsyncBucketError(
      service.configureAsset("USDC", "LOW", { actor: "admin" }),
      "STORE_FAILED",
    );
    await expectAsyncBucketError(service.listProfiles(), "STORE_FAILED");
    expect(service.getMetrics()).toMatchObject({ configured: 0, rejected: 5 });
    expect(events.filter((event) => event.type === "rejected")).toMatchObject([
      { operation: "get_profile", code: "STORE_FAILED" },
      { operation: "get_haircut", code: "STORE_FAILED" },
      { operation: "apply_haircut", code: "STORE_FAILED" },
      { operation: "configure", code: "STORE_FAILED" },
      { operation: "list", code: "STORE_FAILED" },
    ]);

    const corruptStore: VolatilityProfileStore = {
      get: async () => ({
        asset: "USDC",
        bucket: VolatilityBucket.LOW,
        customHaircutBps: 10_001,
        updatedAt: 1_000,
        updatedBy: "admin",
        source: "manual",
      }),
      set: () => {},
    };
    const corruptService = new VolatilityBucketService(
      {},
      { store: corruptStore },
    );
    await expectAsyncBucketError(
      corruptService.getProfile("USDC"),
      "STORE_FAILED",
    );

    const badListStore: VolatilityProfileStore = {
      get: () => undefined,
      set: () => {},
      list: async () => "nope" as never,
    };
    const badListService = new VolatilityBucketService(
      {},
      { store: badListStore },
    );
    await expectAsyncBucketError(badListService.listProfiles(), "STORE_FAILED");

    const invalidListRecordStore: VolatilityProfileStore = {
      get: () => undefined,
      set: () => {},
      list: async () => [
        { ...profileFixture("bad asset", VolatilityBucket.LOW) },
      ],
    };
    const invalidListService = new VolatilityBucketService(
      {},
      { store: invalidListRecordStore },
    );
    await expectAsyncBucketError(
      invalidListService.listProfiles(),
      "STORE_FAILED",
    );

    const rejectingListStore: VolatilityProfileStore = {
      get: () => undefined,
      set: () => {},
      list: async () => {
        throw new Error("list down");
      },
    };
    await expectAsyncBucketError(
      new VolatilityBucketService(
        {},
        { store: rejectingListStore },
      ).listProfiles(),
      "STORE_FAILED",
    );
  });

  it("supports synchronous custom stores and validates binding configuration", async () => {
    const syncStore: VolatilityProfileStore = {
      get: (asset) =>
        asset === "USDC"
          ? profileFixture("USDC", VolatilityBucket.HIGH)
          : undefined,
      set: () => {},
      list: () => [profileFixture("USDC", VolatilityBucket.HIGH)],
    };
    const service = new VolatilityBucketService({}, { store: syncStore });
    expect(await service.getHaircutBps("USDC")).toBe(3_000);
    expect(await service.listProfiles()).toHaveLength(1);

    expectBucketError(
      () => new VolatilityBucketService(null as never),
      "INVALID_CONFIG",
    );
    expectBucketError(
      () => new VolatilityBucketService({}, null as never),
      "INVALID_CONFIG",
    );
    expectBucketError(
      () => new VolatilityBucketService({ minSamples: 1 }),
      "INVALID_CONFIG",
    );
    expectBucketError(
      () => new VolatilityBucketService({ maxSamples: 1 }),
      "INVALID_CONFIG",
    );
    expectBucketError(
      () =>
        new VolatilityBucketService({ maxSamples: MAX_CONFIGURED_SAMPLES + 1 }),
      "INVALID_CONFIG",
    );
    expectBucketError(
      () => new VolatilityBucketService({ maxSampleAgeSeconds: 0 }),
      "INVALID_CONFIG",
    );
    expectBucketError(
      () =>
        new VolatilityBucketService({
          thresholds: { lowMaxBps: 500, mediumMaxBps: 100 },
        }),
      "INVALID_THRESHOLDS",
    );
    expectBucketError(
      () => new VolatilityBucketService({}, { store: {} as never }),
      "INVALID_CONFIG",
    );
    expectBucketError(
      () => new VolatilityBucketService({}, { sampleSource: {} as never }),
      "INVALID_CONFIG",
    );
    expectBucketError(
      () => new VolatilityBucketService({}, { nowSeconds: 1 as never }),
      "INVALID_CONFIG",
    );
    expectBucketError(
      () => new VolatilityBucketService({}, { isAdmin: true as never }),
      "INVALID_CONFIG",
    );
    expectBucketError(
      () => new VolatilityBucketService({}, { onEvent: 1 as never }),
      "INVALID_CONFIG",
    );

    const config = new VolatilityBucketService({
      thresholds: { lowMaxBps: 10, mediumMaxBps: 20, highMaxBps: 30 },
      minSamples: 3,
      maxSamples: 32,
      maxSampleAgeSeconds: 60,
    }).getConfig();
    expect(config).toEqual({
      thresholds: { lowMaxBps: 10, mediumMaxBps: 20, highMaxBps: 30 },
      minSamples: 3,
      maxSamples: 32,
      maxSampleAgeSeconds: 60,
    });
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.thresholds)).toBe(true);
  });

  it("reports invalid clocks as INVALID_CONFIG and isolates event hooks", async () => {
    const events: VolatilityBucketEvent[] = [];
    const clockService = new VolatilityBucketService(
      {},
      {
        isAdmin: () => true,
        nowSeconds: () => {
          throw new Error("clock down");
        },
        onEvent: (event) => events.push(event),
      },
    );
    await expectAsyncBucketError(
      clockService.configureAsset("USDC", "LOW", { actor: "admin" }),
      "INVALID_CONFIG",
    );
    const badClock = new VolatilityBucketService(
      {},
      { isAdmin: () => true, nowSeconds: () => Number.NaN },
    );
    await expectAsyncBucketError(
      badClock.configureAsset("USDC", "LOW", { actor: "admin" }),
      "INVALID_CONFIG",
    );
    expect(() => badClock.evaluateSamples(STABLE_SAMPLES)).toThrow(
      VolatilityBucketError,
    );

    const hooks = createMockVolatilityBucketBindings({
      adminActors: ["admin"],
    });
    const throwingHookService = new VolatilityBucketService(
      {},
      {
        store: hooks.store,
        nowSeconds: () => 1_000,
        isAdmin: () => true,
        onEvent: () => {
          throw new Error("sink down");
        },
      },
    );
    await expect(
      throwingHookService.configureAsset("USDC", "MEDIUM", { actor: "admin" }),
    ).resolves.toMatchObject({
      asset: "USDC",
      bucket: VolatilityBucket.MEDIUM,
    });
    expect(await throwingHookService.getHaircutBps("USDC")).toBe(1_500);
  });
});

describe("volatility legacy migration (#1916)", () => {
  it("migrates mixed-case legacy profiles with normalized assets and preserved custom haircuts", async () => {
    const spy = createSpyStore();
    const events: VolatilityBucketEvent[] = [];
    const service = new VolatilityBucketService(
      {},
      {
        store: spy.store,
        nowSeconds: () => 5_000,
        isAdmin: (actor) => actor === "admin",
        onEvent: (event) => events.push(event),
      },
    );

    const migrated = await service.migrateLegacyProfiles(
      [
        { assetSymbol: " usdc ", bucket: "medium" },
        { assetSymbol: "xlm", bucket: "LOW", customHaircutBps: null },
        { assetSymbol: "btc", bucket: "Extreme", customHaircutBps: 4_200 },
      ],
      "admin",
    );

    expect(migrated).toEqual([
      {
        asset: "USDC",
        bucket: VolatilityBucket.MEDIUM,
        updatedAt: 5_000,
        updatedBy: "admin",
        source: "migrated",
      },
      {
        asset: "XLM",
        bucket: VolatilityBucket.LOW,
        updatedAt: 5_000,
        updatedBy: "admin",
        source: "migrated",
      },
      {
        asset: "BTC",
        bucket: VolatilityBucket.EXTREME,
        customHaircutBps: 4_200,
        updatedAt: 5_000,
        updatedBy: "admin",
        source: "migrated",
      },
    ]);
    expect(Object.isFrozen(migrated)).toBe(true);
    expect(spy.getWrites()).toBe(3);
    expect(await service.listProfiles()).toEqual(migrated);
    expect(await service.getHaircutBps("BTC")).toBe(4_200);
    expect(await service.getHaircutBps("USDC")).toBe(1_500);
    expect(service.getMetrics()).toMatchObject({ migrated: 3, rejected: 0 });
    expect(events).toMatchObject([
      {
        type: "profiles_migrated",
        asset: "USDC",
        bucket: VolatilityBucket.MEDIUM,
        haircutBps: 1_500,
      },
      {
        type: "profiles_migrated",
        asset: "XLM",
        bucket: VolatilityBucket.LOW,
        haircutBps: 500,
      },
      {
        type: "profiles_migrated",
        asset: "BTC",
        bucket: VolatilityBucket.EXTREME,
        haircutBps: 4_200,
      },
    ]);
  });

  it("validates every legacy record before writing anything", async () => {
    const spy = createSpyStore();
    const events: VolatilityBucketEvent[] = [];
    const service = new VolatilityBucketService(
      {},
      {
        store: spy.store,
        nowSeconds: () => 5_000,
        isAdmin: (actor) => actor === "admin",
        onEvent: (event) => events.push(event),
      },
    );

    const invalids: Array<[LegacyAssetRiskProfile[], string]> = [
      [
        [
          { assetSymbol: "USDC", bucket: "LOW" },
          { assetSymbol: "usdc", bucket: "HIGH" },
        ],
        "duplicate",
      ],
      [
        [
          { assetSymbol: "USDC", bucket: "LOW" },
          { assetSymbol: "XLM", bucket: "NOPE" },
        ],
        "invalid bucket",
      ],
      [
        [
          { assetSymbol: "USDC", bucket: "LOW" },
          { assetSymbol: "XLM", bucket: "LOW", customHaircutBps: -1 },
        ],
        "invalid customHaircutBps",
      ],
      [
        [
          { assetSymbol: "USDC", bucket: "LOW" },
          { assetSymbol: "bad asset", bucket: "LOW" },
        ],
        "invalid assetSymbol",
      ],
      [
        [{ assetSymbol: "USDC", bucket: "LOW" }, null as never],
        "legacy profile 1",
      ],
    ];

    for (const [profiles, expectedMessage] of invalids) {
      const error = await expectAsyncBucketError(
        service.migrateLegacyProfiles(profiles, "admin"),
        "INVALID_LEGACY_PROFILE",
      );
      expect(error.message).toContain(expectedMessage);
    }
    expect(spy.getWrites()).toBe(0);
    expect(await service.listProfiles()).toEqual([]);
    expect(service.getMetrics()).toMatchObject({
      migrated: 0,
      rejected: invalids.length,
    });
    expect(events.every((event) => event.type === "rejected")).toBe(true);
  });

  it("rejects unauthorized or non-array migrations and returns an empty result for an empty batch", async () => {
    const spy = createSpyStore();
    const service = new VolatilityBucketService(
      {},
      {
        store: spy.store,
        nowSeconds: () => 5_000,
        isAdmin: (actor) => actor === "admin",
      },
    );

    await expectAsyncBucketError(
      service.migrateLegacyProfiles(
        [{ assetSymbol: "USDC", bucket: "LOW" }],
        "mallory",
      ),
      "UNAUTHORIZED",
    );
    expect(spy.getWrites()).toBe(0);
    await expectAsyncBucketError(
      service.migrateLegacyProfiles(null as never, "admin"),
      "INVALID_LEGACY_PROFILE",
    );
    const empty = await service.migrateLegacyProfiles([], "admin");
    expect(empty).toEqual([]);
    expect(Object.isFrozen(empty)).toBe(true);
    expect(service.getMetrics()).toMatchObject({ migrated: 0, rejected: 2 });
  });

  it("surfaces store write failures during migration as STORE_FAILED", async () => {
    const failingStore: VolatilityProfileStore = {
      get: () => undefined,
      set: async () => {
        throw new Error("write down");
      },
    };
    const service = new VolatilityBucketService(
      {},
      {
        store: failingStore,
        nowSeconds: () => 5_000,
        isAdmin: () => true,
      },
    );
    await expectAsyncBucketError(
      service.migrateLegacyProfiles(
        [{ assetSymbol: "USDC", bucket: "LOW" }],
        "admin",
      ),
      "STORE_FAILED",
    );
    expect(service.getMetrics()).toMatchObject({ migrated: 0, rejected: 1 });
  });
});

describe("volatility refresh and classification from samples (#1916)", () => {
  it("refreshes from samples, persists the classified bucket, and preserves unchanged profiles", async () => {
    let clock = 1_000;
    const bindings = createMockVolatilityBucketBindings({
      adminActors: ["admin"],
      nowSeconds: () => clock,
      samples: { USDC: MEDIUM_SAMPLES },
    });
    const service = new VolatilityBucketService({}, bindings);

    const first = await service.refreshAsset(" usdc ", "admin");
    expect(first).toEqual({
      asset: "USDC",
      changed: true,
      previousBucket: null,
      bucket: VolatilityBucket.MEDIUM,
      stats: {
        sampleCount: 3,
        maxAbsReturnBps: 500,
        meanAbsReturnBps: 488,
        latestPrice: "100",
        latestTimestamp: 1_000,
      },
      profile: {
        asset: "USDC",
        bucket: VolatilityBucket.MEDIUM,
        updatedAt: 1_000,
        updatedBy: "admin",
        source: "samples",
      },
    });
    expect(Object.isFrozen(first)).toBe(true);
    expect(await service.getHaircutBps("USDC")).toBe(1_500);
    expect(bindings.events).toMatchObject([
      {
        type: "bucket_updated",
        asset: "USDC",
        previousBucket: null,
        bucket: VolatilityBucket.MEDIUM,
        actor: "admin",
        at: 1_000,
      },
    ]);

    clock = 1_001;
    const second = await service.refreshAsset("USDC", "admin");
    expect(second.changed).toBe(false);
    expect(second.previousBucket).toBe(VolatilityBucket.MEDIUM);
    expect(second.profile.updatedAt).toBe(1_000);
    expect(bindings.events.at(-1)).toMatchObject({
      type: "bucket_unchanged",
      asset: "USDC",
      bucket: VolatilityBucket.MEDIUM,
      at: 1_001,
    });
    expect(service.getMetrics()).toEqual({
      configured: 0,
      migrated: 0,
      refreshed: 2,
      updated: 1,
      unchanged: 1,
      rejected: 0,
    });
  });

  it("updates changed buckets while preserving existing custom haircut overrides", async () => {
    let clock = 1_000;
    const bindings = createMockVolatilityBucketBindings({
      adminActors: ["admin"],
      nowSeconds: () => clock,
      samples: { USDC: STABLE_SAMPLES },
    });
    const service = new VolatilityBucketService({}, bindings);
    await service.configureAsset("USDC", "HIGH", {
      actor: "admin",
      customHaircutBps: 2_500,
    });

    clock = 1_001;
    const result = await service.refreshAsset("USDC", "admin");
    expect(result).toMatchObject({
      asset: "USDC",
      changed: true,
      previousBucket: VolatilityBucket.HIGH,
      bucket: VolatilityBucket.LOW,
      profile: {
        asset: "USDC",
        bucket: VolatilityBucket.LOW,
        customHaircutBps: 2_500,
        updatedAt: 1_001,
        updatedBy: "admin",
        source: "samples",
      },
    });
    expect(await service.getHaircutBps("USDC")).toBe(2_500);
    expect(bindings.events.at(-1)).toMatchObject({
      type: "bucket_updated",
      previousBucket: VolatilityBucket.HIGH,
      bucket: VolatilityBucket.LOW,
    });
  });

  it("classifies LOW, MEDIUM, HIGH and EXTREME windows with custom thresholds", async () => {
    const cases: Array<[VolatilitySample[], VolatilityBucket, number]> = [
      [LOW_SAMPLES as VolatilitySample[], VolatilityBucket.LOW, 500],
      [MEDIUM_SAMPLES as VolatilitySample[], VolatilityBucket.MEDIUM, 1_500],
      [
        [
          { timestamp: 900, price: "100" },
          { timestamp: 1_000, price: "110" },
        ],
        VolatilityBucket.HIGH,
        3_000,
      ],
      [
        [
          { timestamp: 900, price: "100" },
          { timestamp: 1_000, price: "120" },
        ],
        VolatilityBucket.EXTREME,
        5_000,
      ],
    ];
    for (const [samples, expectedBucket, expectedHaircut] of cases) {
      const bindings = createMockVolatilityBucketBindings({
        adminActors: ["admin"],
        nowSeconds: () => 1_000,
        samples: { USDC: samples },
      });
      const service = new VolatilityBucketService({}, bindings);
      const result = await service.refreshAsset("USDC", "admin");
      expect(result.bucket).toBe(expectedBucket);
      expect(await service.getHaircutBps("USDC")).toBe(expectedHaircut);
    }

    const strict = new VolatilityBucketService(
      {
        thresholds: { lowMaxBps: 10, mediumMaxBps: 20, highMaxBps: 30 },
      },
      {
        nowSeconds: () => 1_000,
        isAdmin: () => true,
        sampleSource: new MockVolatilitySampleSource({ USDC: MEDIUM_SAMPLES }),
      },
    );
    const classification = await strict.refreshAsset("USDC", "admin");
    expect(classification.bucket).toBe(VolatilityBucket.EXTREME);

    const evaluated = strict.evaluateSamples(STABLE_SAMPLES);
    expect(evaluated).toEqual({
      stats: {
        sampleCount: 3,
        maxAbsReturnBps: 0,
        meanAbsReturnBps: 0,
        latestPrice: "100",
        latestTimestamp: 1_000,
      },
      bucket: VolatilityBucket.LOW,
    });
  });

  it("fails cleanly for unauthorized refresh, missing source, source failures and invalid windows", async () => {
    const bindings = createMockVolatilityBucketBindings({
      adminActors: ["admin"],
      nowSeconds: () => 1_000,
      samples: { USDC: MEDIUM_SAMPLES },
    });
    const service = new VolatilityBucketService({}, bindings);
    const sourceSpy = vi.spyOn(bindings.sampleSource, "fetchSamples");

    await expectAsyncBucketError(
      service.refreshAsset("USDC", "mallory"),
      "UNAUTHORIZED",
    );
    expect(sourceSpy).not.toHaveBeenCalled();
    await expectAsyncBucketError(
      service.refreshAsset("bad asset", "admin"),
      "INVALID_ASSET",
    );
    expect(sourceSpy).not.toHaveBeenCalled();

    const noSource = new VolatilityBucketService(
      {},
      {
        isAdmin: () => true,
        nowSeconds: () => 1_000,
      },
    );
    await expectAsyncBucketError(
      noSource.refreshAsset("USDC", "admin"),
      "NO_SAMPLE_SOURCE",
    );

    const nonArraySource = new VolatilityBucketService(
      {},
      {
        isAdmin: () => true,
        nowSeconds: () => 1_000,
        sampleSource: {
          fetchSamples: async () => "not-an-array" as never,
        },
      },
    );
    await expectAsyncBucketError(
      nonArraySource.refreshAsset("USDC", "admin"),
      "SAMPLE_SOURCE_FAILED",
    );

    bindings.sampleSource.failNext("USDC");
    await expectAsyncBucketError(
      service.refreshAsset("USDC", "admin"),
      "SAMPLE_SOURCE_FAILED",
    );
    expect(await service.getProfile("USDC")).toBeUndefined();
    expect(bindings.events.at(-1)).toMatchObject({
      type: "rejected",
      operation: "refresh",
      asset: "USDC",
      actor: "admin",
      code: "SAMPLE_SOURCE_FAILED",
    });
    expect(service.getMetrics()).toMatchObject({ refreshed: 0, rejected: 3 });
  });

  it("rejects stale, future, excessive and non-monotonic sample windows during refresh", async () => {
    const scenarios: Array<{
      name: string;
      nowSeconds: number;
      config?: {
        minSamples?: number;
        maxSamples?: number;
        maxSampleAgeSeconds?: number;
      };
      source: VolatilitySampleSource;
      code: string;
    }> = [
      {
        name: "stale",
        nowSeconds: 10_000,
        source: new MockVolatilitySampleSource({
          USDC: [
            { timestamp: 1, price: "100" },
            { timestamp: 2, price: "101" },
          ],
        }),
        code: "STALE_SAMPLES",
      },
      {
        name: "future",
        nowSeconds: 100,
        source: new MockVolatilitySampleSource({
          USDC: [
            { timestamp: 90, price: "100" },
            { timestamp: 101, price: "101" },
          ],
        }),
        code: "FUTURE_SAMPLES",
      },
      {
        name: "non-monotonic",
        nowSeconds: 100,
        source: {
          fetchSamples: async () => [
            { timestamp: 90, price: "100" },
            { timestamp: 90, price: "101" },
          ],
        },
        code: "NON_MONOTONIC_SAMPLES",
      },
      {
        name: "excessive",
        nowSeconds: 1_000,
        config: { minSamples: 2, maxSamples: 2 },
        source: {
          // Deliberately ignores limit to prove evaluate enforces the bound.
          fetchSamples: async () => MEDIUM_SAMPLES,
        },
        code: "TOO_MANY_SAMPLES",
      },
      {
        name: "insufficient",
        nowSeconds: 1_000,
        source: {
          fetchSamples: async () => [{ timestamp: 1_000, price: "100" }],
        },
        code: "INSUFFICIENT_SAMPLES",
      },
    ];

    for (const scenario of scenarios) {
      const events: VolatilityBucketEvent[] = [];
      const service = new VolatilityBucketService(scenario.config ?? {}, {
        isAdmin: () => true,
        nowSeconds: () => scenario.nowSeconds,
        sampleSource: scenario.source,
        onEvent: (event) => events.push(event),
      });
      await expectAsyncBucketError(
        service.refreshAsset("USDC", "admin"),
        scenario.code,
      );
      expect(await service.getProfile("USDC")).toBeUndefined();
      expect(events.at(-1)).toMatchObject({
        type: "rejected",
        operation: "refresh",
        code: scenario.code,
      });
    }
  });

  it("does not emit bucket_updated when the store write fails", async () => {
    const events: VolatilityBucketEvent[] = [];
    const failingStore: VolatilityProfileStore = {
      get: () => undefined,
      set: async () => {
        throw new Error("write down");
      },
    };
    const service = new VolatilityBucketService(
      {},
      {
        store: failingStore,
        sampleSource: new MockVolatilitySampleSource({ USDC: MEDIUM_SAMPLES }),
        nowSeconds: () => 1_000,
        isAdmin: () => true,
        onEvent: (event) => events.push(event),
      },
    );
    await expectAsyncBucketError(
      service.refreshAsset("USDC", "admin"),
      "STORE_FAILED",
    );
    expect(events).toMatchObject([
      { type: "rejected", operation: "refresh", code: "STORE_FAILED" },
    ]);
    expect(service.getMetrics()).toMatchObject({
      refreshed: 0,
      updated: 0,
      rejected: 1,
    });
  });
});

describe("volatility operator runbook (#1916)", () => {
  function setup(actor = "ops") {
    let clock = 1_000;
    const bindings = createMockVolatilityBucketBindings({
      adminActors: ["ops"],
      nowSeconds: () => clock,
      samples: { USDC: MEDIUM_SAMPLES, XLM: STABLE_SAMPLES },
    });
    const runbook = createVolatilityBucketRunbook({
      actor,
      bindings,
    });
    return {
      runbook,
      bindings,
      setClock: (value: number) => {
        clock = value;
      },
    };
  }

  it("previews and reports status without mutating the store", async () => {
    const { runbook, bindings } = setup();

    expect(await runbook.status(" usdc ")).toEqual({
      asset: "USDC",
      profile: undefined,
      haircutBps: 5_000,
    });
    const preview = runbook.preview("usdc", MEDIUM_SAMPLES);
    expect(preview).toEqual({
      asset: "USDC",
      bucket: VolatilityBucket.MEDIUM,
      haircutBps: 1_500,
      stats: {
        sampleCount: 3,
        maxAbsReturnBps: 500,
        meanAbsReturnBps: 488,
        latestPrice: "100",
        latestTimestamp: 1_000,
      },
    });
    expect(Object.isFrozen(preview)).toBe(true);
    expect(await runbook.listProfiles()).toEqual([]);
    expect(bindings.events).toEqual([]);
  });

  it("sets buckets, migrates legacy profiles, refreshes assets and reports status", async () => {
    const { runbook, bindings, setClock } = setup();

    const configured = await runbook.setBucket("usdc", "HIGH", 2_200);
    expect(configured).toMatchObject({
      asset: "USDC",
      bucket: VolatilityBucket.HIGH,
      customHaircutBps: 2_200,
      updatedBy: "ops",
    });
    expect(await runbook.status("USDC")).toMatchObject({
      asset: "USDC",
      haircutBps: 2_200,
    });

    const migrated = await runbook.migrateLegacy([
      { assetSymbol: "xlm", bucket: "low" },
      { assetSymbol: "btc", bucket: "Extreme", customHaircutBps: 4_000 },
    ]);
    expect(migrated.map((profile) => profile.asset)).toEqual(["XLM", "BTC"]);
    expect(await runbook.status("XLM")).toMatchObject({
      profile: { bucket: VolatilityBucket.LOW, source: "migrated" },
      haircutBps: 500,
    });

    setClock(1_001);
    const refreshed = await runbook.refresh("usdc");
    expect(refreshed).toMatchObject({
      asset: "USDC",
      changed: true,
      previousBucket: VolatilityBucket.HIGH,
      bucket: VolatilityBucket.MEDIUM,
      profile: { customHaircutBps: 2_200, source: "samples" },
    });
    expect(await runbook.status("USDC")).toMatchObject({ haircutBps: 2_200 });

    const all = await runbook.refreshAll(["USDC", "XLM"]);
    expect(all).toHaveLength(2);
    expect(all[0]?.changed).toBe(false);
    expect(all[1]?.changed).toBe(false);

    const statuses = await runbook.statusAll(["usdc", "xlm", "unknown"]);
    expect(statuses.map((entry) => entry.asset)).toEqual([
      "USDC",
      "XLM",
      "UNKNOWN",
    ]);
    expect(statuses[2]?.haircutBps).toBe(5_000);
    expect(
      (await runbook.listProfiles()).map((profile) => profile.asset),
    ).toEqual(["USDC", "XLM", "BTC"]);
    expect(bindings.events.map((event) => event.type)).toEqual([
      "profile_configured",
      "profiles_migrated",
      "profiles_migrated",
      "bucket_updated",
      "bucket_unchanged",
      "bucket_unchanged",
    ]);
  });

  it("keeps mutations gated by the service admin predicate", async () => {
    const { runbook } = setup("intruder");

    await expectAsyncBucketError(
      runbook.setBucket("USDC", "LOW"),
      "UNAUTHORIZED",
    );
    await expectAsyncBucketError(runbook.refresh("USDC"), "UNAUTHORIZED");
    await expectAsyncBucketError(runbook.refreshAll(["USDC"]), "UNAUTHORIZED");
    await expectAsyncBucketError(
      runbook.migrateLegacy([{ assetSymbol: "USDC", bucket: "LOW" }]),
      "UNAUTHORIZED",
    );
    expect(await runbook.listProfiles()).toEqual([]);
    // Read-only status/preview stay available to operators without admin mutation rights.
    expect((await runbook.status("USDC")).haircutBps).toBe(5_000);
    expect(runbook.preview("USDC", MEDIUM_SAMPLES).bucket).toBe(
      VolatilityBucket.MEDIUM,
    );
  });

  it("validates runbook options, batch arguments, and can reuse an existing service", async () => {
    expectBucketError(
      () => createVolatilityBucketRunbook(null as never),
      "INVALID_CONFIG",
    );
    expectBucketError(
      () => createVolatilityBucketRunbook({ actor: "" }),
      "INVALID_CONFIG",
    );
    expectBucketError(
      () =>
        createVolatilityBucketRunbook({ actor: "ops", service: {} as never }),
      "INVALID_CONFIG",
    );

    const bindings = createMockVolatilityBucketBindings({
      adminActors: ["ops"],
      samples: { USDC: MEDIUM_SAMPLES },
    });
    const service = new VolatilityBucketService({}, bindings);
    const runbook = new VolatilityBucketRunbook({ actor: "ops", service });
    expect(runbook.service).toBe(service);
    expect(await runbook.refresh("USDC")).toMatchObject({
      bucket: VolatilityBucket.MEDIUM,
    });
    expect(service.getMetrics().refreshed).toBe(1);

    await expect(runbook.statusAll(null as never)).rejects.toMatchObject({
      code: "INVALID_CONFIG",
    });
    await expect(runbook.refreshAll(null as never)).rejects.toMatchObject({
      code: "INVALID_CONFIG",
    });
    await expectAsyncBucketError(
      createVolatilityBucketRunbook({
        actor: "ops",
        bindings: createMockVolatilityBucketBindings({
          adminActors: ["ops"],
          nowSeconds: () => 1_000,
        }),
      }).refresh("USDC"),
      "INSUFFICIENT_SAMPLES",
    );
  });
});
