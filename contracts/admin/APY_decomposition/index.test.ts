import { describe, expect, it, vi } from "vitest";
import {
  APY_DECOMPOSITION_VERSION,
  ApyDecompositionError,
  ApyDecompositionService,
  BPS_DENOMINATOR,
  DEFAULT_APY_RETRY_POLICY,
  MAX_APY_BPS,
  computeRetryDelayMs,
  decomposeApy,
  normalizeApyDecompositionInput,
  normalizeApyRetryPolicy,
  type ApyDecompositionEvent,
  type ApyDecompositionInput,
  type ApyDecompositionSnapshot,
  type ApyDecompositionTarget,
} from "./index";
import {
  GovernanceApyDecompositionController,
  createGovernanceApyDecomposition,
  type GovernanceApyDecompositionEvent,
} from "../../governance/APY_decomposition";

const SAMPLE_INPUT: ApyDecompositionInput = {
  pool: "pool-usdc",
  asset: "USDC",
  borrowApyBps: 1_200,
  utilizationBps: 7_500,
  reserveFactorBps: 1_000,
  supplyIncentiveApyBps: 200,
  borrowIncentiveApyBps: 100,
};

interface ManualTimer {
  readonly callback: () => void;
  readonly delayMs: number;
  cancelled: boolean;
}

function createManualScheduler() {
  const timers: ManualTimer[] = [];
  return {
    timers,
    schedule: (callback: () => void, delayMs: number): (() => void) => {
      const timer: ManualTimer = { callback, delayMs, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    runNext(): ManualTimer {
      const timer = timers.shift();
      if (!timer) throw new Error("expected a scheduled retry timer");
      if (!timer.cancelled) timer.callback();
      return timer;
    },
  };
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function capture<T>(promise: Promise<T>) {
  try {
    return { ok: true as const, value: await promise };
  } catch (error) {
    return { ok: false as const, error };
  }
}

function expectApyError(
  fn: () => unknown,
  code: string,
): ApyDecompositionError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ApyDecompositionError);
    const apyError = error as ApyDecompositionError;
    expect(apyError.code).toBe(code);
    return apyError;
  }
  throw new Error(`expected ApyDecompositionError ${code}`);
}

function inputFor(pool: string, asset: string): ApyDecompositionInput {
  return { ...SAMPLE_INPUT, pool, asset };
}

describe("APY decomposition math (#1905)", () => {
  it("decomposes a sample input into exact additive supply components", () => {
    const snapshot = decomposeApy(SAMPLE_INPUT, 123_456);

    expect(snapshot.version).toBe(APY_DECOMPOSITION_VERSION);
    expect(snapshot.computedAtMs).toBe(123_456);
    expect(snapshot.inputs).toEqual({
      ...SAMPLE_INPUT,
      supplyIncentiveApyBps: 200,
      borrowIncentiveApyBps: 100,
    });
    expect(snapshot.supply).toEqual({
      grossInterestBps: 900,
      reserveShareBps: 90,
      supplierInterestBps: 810,
      supplyIncentiveBps: 200,
      totalApyBps: 1_010,
    });
    expect(snapshot.borrow).toEqual({
      interestApyBps: 1_200,
      incentiveApyBps: 100,
      netCostBps: 1_100,
    });
    expect(snapshot.components).toEqual([
      { name: "borrow_interest_at_utilization", bps: 900 },
      { name: "reserve_factor_deduction", bps: -90 },
      { name: "supply_incentives", bps: 200 },
    ]);
    const componentSum = snapshot.components.reduce(
      (sum, component) => sum + component.bps,
      0,
    );
    expect(componentSum).toBe(snapshot.supply.totalApyBps);
  });

  it("floors each step once and matches the additive invariant on awkward values", () => {
    const snapshot = decomposeApy(
      {
        pool: "pool-a",
        asset: "XLM",
        borrowApyBps: 333,
        utilizationBps: 3_333,
        reserveFactorBps: 3_333,
      },
      0,
    );

    // floor(333 * 3333 / 10000) = floor(1_109_889 / 10000) = 110
    // floor(110 * 3333 / 10000) = floor(366_630 / 10000) = 36
    expect(snapshot.supply.grossInterestBps).toBe(110);
    expect(snapshot.supply.reserveShareBps).toBe(36);
    expect(snapshot.supply.supplierInterestBps).toBe(74);
    expect(snapshot.supply.supplyIncentiveBps).toBe(0);
    expect(snapshot.supply.totalApyBps).toBe(74);
    expect(snapshot.borrow.netCostBps).toBe(333);
  });

  it("defaults optional incentives to zero and supports full utilization and zero values", () => {
    const normalized = normalizeApyDecompositionInput({
      pool: "p",
      asset: "a",
      borrowApyBps: 0,
      utilizationBps: BPS_DENOMINATOR,
      reserveFactorBps: BPS_DENOMINATOR,
    });
    expect(normalized.supplyIncentiveApyBps).toBe(0);
    expect(normalized.borrowIncentiveApyBps).toBe(0);
    expect(Object.isFrozen(normalized)).toBe(true);

    const zero = decomposeApy(normalized, 10);
    expect(zero.supply.totalApyBps).toBe(0);
    expect(zero.components[1]?.bps).toBe(0);

    const allReserved = decomposeApy(
      {
        ...normalized,
        borrowApyBps: 5_000,
      },
      10,
    );
    expect(allReserved.supply).toEqual({
      grossInterestBps: 5_000,
      reserveShareBps: 5_000,
      supplierInterestBps: 0,
      supplyIncentiveBps: 0,
      totalApyBps: 0,
    });
  });

  it("freezes the snapshot, inputs, supply, borrow and component entries", () => {
    const snapshot = decomposeApy(SAMPLE_INPUT, 42);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.inputs)).toBe(true);
    expect(Object.isFrozen(snapshot.supply)).toBe(true);
    expect(Object.isFrozen(snapshot.borrow)).toBe(true);
    expect(Object.isFrozen(snapshot.components)).toBe(true);
    expect(Object.isFrozen(snapshot.components[0])).toBe(true);
  });

  it("rejects malformed inputs with sticky typed errors", () => {
    expectApyError(
      () => decomposeApy(null as unknown as ApyDecompositionInput, 0),
      "INVALID_INPUT",
    );
    expectApyError(
      () =>
        normalizeApyDecompositionInput({ ...SAMPLE_INPUT, pool: "bad pool" }),
      "INVALID_INPUT",
    );
    expectApyError(
      () => normalizeApyDecompositionInput({ ...SAMPLE_INPUT, asset: "" }),
      "INVALID_INPUT",
    );
    expectApyError(
      () =>
        normalizeApyDecompositionInput({ ...SAMPLE_INPUT, borrowApyBps: -1 }),
      "INVALID_INPUT",
    );
    expectApyError(
      () =>
        normalizeApyDecompositionInput({
          ...SAMPLE_INPUT,
          borrowApyBps: MAX_APY_BPS + 1,
        }),
      "INVALID_INPUT",
    );
    expectApyError(
      () =>
        normalizeApyDecompositionInput({ ...SAMPLE_INPUT, borrowApyBps: 1.5 }),
      "INVALID_INPUT",
    );
    expectApyError(
      () =>
        normalizeApyDecompositionInput({
          ...SAMPLE_INPUT,
          utilizationBps: 10_001,
        }),
      "INVALID_INPUT",
    );
    expectApyError(
      () =>
        normalizeApyDecompositionInput({
          ...SAMPLE_INPUT,
          reserveFactorBps: -5,
        }),
      "INVALID_INPUT",
    );
    expectApyError(
      () =>
        normalizeApyDecompositionInput({
          ...SAMPLE_INPUT,
          supplyIncentiveApyBps: Number.NaN,
        }),
      "INVALID_INPUT",
    );
    expectApyError(() => decomposeApy(SAMPLE_INPUT, -1), "INVALID_CLOCK");
    expectApyError(
      () => decomposeApy(SAMPLE_INPUT, Number.POSITIVE_INFINITY),
      "INVALID_CLOCK",
    );
  });
});

describe("retry policy and backoff (#1905)", () => {
  it("uses the documented defaults and caps exponential growth", () => {
    expect(normalizeApyRetryPolicy()).toEqual(DEFAULT_APY_RETRY_POLICY);
    expect(computeRetryDelayMs(DEFAULT_APY_RETRY_POLICY, 1)).toBe(1_000);
    expect(computeRetryDelayMs(DEFAULT_APY_RETRY_POLICY, 2)).toBe(2_000);
    expect(computeRetryDelayMs(DEFAULT_APY_RETRY_POLICY, 3)).toBe(4_000);
    expect(computeRetryDelayMs(DEFAULT_APY_RETRY_POLICY, 50)).toBe(60_000);
  });

  it("applies symmetric jitter within bounds and clamps random samples", () => {
    const policy = normalizeApyRetryPolicy({
      initialDelayMs: 1_000,
      maxDelayMs: 10_000,
      multiplier: 2,
      jitterRatio: 0.2,
    });
    expect(computeRetryDelayMs(policy, 1, () => 0)).toBe(800);
    expect(computeRetryDelayMs(policy, 1, () => 0.5)).toBe(1_000);
    expect(computeRetryDelayMs(policy, 1, () => 1)).toBe(1_200);
    expect(computeRetryDelayMs(policy, 1, () => 99)).toBe(1_200);
    expect(computeRetryDelayMs(policy, 1, () => -99)).toBe(800);
    expect(
      computeRetryDelayMs(policy, 1, () => {
        throw new Error("rng unavailable");
      }),
    ).toBe(1_000);
    expect(computeRetryDelayMs(policy, 10, () => 1)).toBeLessThanOrEqual(
      10_000,
    );
  });

  it("supports zero initial delay and non-doubling policies", () => {
    expect(
      computeRetryDelayMs(
        normalizeApyRetryPolicy({ initialDelayMs: 0, maxDelayMs: 0 }),
        3,
      ),
    ).toBe(0);
    const linear = normalizeApyRetryPolicy({
      initialDelayMs: 250,
      maxDelayMs: 1_000,
      multiplier: 1,
    });
    expect(computeRetryDelayMs(linear, 1)).toBe(250);
    expect(computeRetryDelayMs(linear, 4)).toBe(250);
  });

  it("rejects invalid policies and attempt counters", () => {
    expectApyError(
      () => normalizeApyRetryPolicy(null as never),
      "INVALID_POLICY",
    );
    expectApyError(
      () => normalizeApyRetryPolicy({ maxAttempts: 0 }),
      "INVALID_POLICY",
    );
    expectApyError(
      () => normalizeApyRetryPolicy({ maxAttempts: 1.5 }),
      "INVALID_POLICY",
    );
    expectApyError(
      () => normalizeApyRetryPolicy({ initialDelayMs: -1 }),
      "INVALID_POLICY",
    );
    expectApyError(
      () => normalizeApyRetryPolicy({ initialDelayMs: 200, maxDelayMs: 100 }),
      "INVALID_POLICY",
    );
    expectApyError(
      () => normalizeApyRetryPolicy({ multiplier: 0.5 }),
      "INVALID_POLICY",
    );
    expectApyError(
      () => normalizeApyRetryPolicy({ jitterRatio: 1.1 }),
      "INVALID_POLICY",
    );
    expectApyError(
      () => computeRetryDelayMs(DEFAULT_APY_RETRY_POLICY, 0),
      "INVALID_POLICY",
    );
    expectApyError(
      () => new ApyDecompositionService({ maxAttempts: 0 }),
      "INVALID_POLICY",
    );
  });
});

describe("ApyDecompositionService bindings and retries (#1905)", () => {
  it("publishes on the first attempt and emits structured events and metrics", async () => {
    const events: ApyDecompositionEvent[] = [];
    const loader = vi.fn(async (pool: string, asset: string) =>
      inputFor(pool, asset),
    );
    const publisher = vi.fn(async (_snapshot: ApyDecompositionSnapshot) => {});
    const service = new ApyDecompositionService(
      { maxAttempts: 3 },
      {
        loadInput: loader,
        publish: publisher,
        nowMs: () => 1_000_000,
        onEvent: (event) => events.push(event),
      },
    );

    const snapshot = await service.enqueue({
      pool: "pool-usdc",
      asset: "USDC",
    });

    expect(snapshot.supply.totalApyBps).toBe(1_010);
    expect(snapshot.computedAtMs).toBe(1_000_000);
    expect(loader).toHaveBeenCalledWith("pool-usdc", "USDC");
    expect(publisher).toHaveBeenCalledTimes(1);
    expect(events.map((event) => event.type)).toEqual([
      "attempt_started",
      "published",
    ]);
    const published = events[1];
    expect(published).toMatchObject({
      type: "published",
      key: "pool-usdc:USDC",
      attempt: 1,
      totalSupplyApyBps: 1_010,
      supplierInterestBps: 810,
      reserveShareBps: 90,
      supplyIncentiveBps: 200,
      netBorrowCostBps: 1_100,
    });
    expect(service.getMetrics()).toEqual({
      runs: 1,
      deduplicated: 0,
      attempts: 1,
      published: 1,
      failed: 0,
      exhausted: 0,
      retriesScheduled: 0,
      cancelled: 0,
      activeJobs: 0,
    });
    expect(service.getJob("pool-usdc", "USDC")).toMatchObject({
      key: "pool-usdc:USDC",
      status: "succeeded",
      attempts: 1,
      snapshot,
      createdAtMs: 1_000_000,
      updatedAtMs: 1_000_000,
    });
    expect(service.listJobs()).toHaveLength(1);
  });

  it("schedules exponential retries, reloads fresh inputs each attempt, and resolves once published", async () => {
    const events: ApyDecompositionEvent[] = [];
    const scheduler = createManualScheduler();
    let clock = 10_000;
    let publishesToFail = 2;
    let loadCount = 0;
    const loader = vi.fn(async (pool: string, asset: string) => {
      loadCount += 1;
      return { ...inputFor(pool, asset), borrowApyBps: 1_200 + loadCount };
    });
    const publisher = vi.fn(async (_snapshot: ApyDecompositionSnapshot) => {
      if (publishesToFail > 0) {
        publishesToFail -= 1;
        throw new Error("publisher offline");
      }
    });
    const service = new ApyDecompositionService(
      { maxAttempts: 4, initialDelayMs: 100, maxDelayMs: 1_000, multiplier: 2 },
      {
        loadInput: loader,
        publish: publisher,
        nowMs: () => clock,
        schedule: scheduler.schedule,
        onEvent: (event) => events.push(event),
      },
    );

    const pending = service.enqueue({ pool: "pool-usdc", asset: "USDC" });
    await flush();

    expect(loader).toHaveBeenCalledTimes(1);
    expect(publisher).toHaveBeenCalledTimes(1);
    expect(scheduler.timers.map((timer) => timer.delayMs)).toEqual([100]);
    expect(service.getJob("pool-usdc", "USDC")).toMatchObject({
      status: "scheduled",
      attempts: 1,
      nextAttemptAtMs: 10_100,
      lastErrorCode: "PUBLISH_FAILED",
    });

    clock = 10_100;
    scheduler.runNext();
    await flush();
    expect(loader).toHaveBeenCalledTimes(2);
    expect(publisher).toHaveBeenCalledTimes(2);
    expect(scheduler.timers.map((timer) => timer.delayMs)).toEqual([200]);
    expect(service.getJob("pool-usdc", "USDC")).toMatchObject({
      status: "scheduled",
      attempts: 2,
      nextAttemptAtMs: 10_300,
      lastErrorCode: "PUBLISH_FAILED",
    });

    clock = 10_300;
    scheduler.runNext();
    const snapshot = await pending;

    expect(loader).toHaveBeenCalledTimes(3);
    expect(publisher).toHaveBeenCalledTimes(3);
    // third load returns borrowApyBps 1203 -> floor(1203*7500/10000)=902,
    // reserve 90, supplier 812, plus 200 supply incentive = 1012
    expect(snapshot.supply.totalApyBps).toBe(1_012);
    expect(snapshot.computedAtMs).toBe(10_300);
    expect(scheduler.timers).toHaveLength(0);
    expect(events.map((event) => event.type)).toEqual([
      "attempt_started",
      "attempt_failed",
      "retry_scheduled",
      "attempt_started",
      "attempt_failed",
      "retry_scheduled",
      "attempt_started",
      "published",
    ]);
    expect(
      events.filter((event) => event.type === "attempt_failed"),
    ).toMatchObject([
      { attempt: 1, code: "PUBLISH_FAILED", retryable: true, willRetry: true },
      { attempt: 2, code: "PUBLISH_FAILED", retryable: true, willRetry: true },
    ]);
    expect(
      events.filter((event) => event.type === "retry_scheduled"),
    ).toMatchObject([
      {
        attempt: 1,
        delayMs: 100,
        nextAttemptAtMs: 10_100,
        code: "PUBLISH_FAILED",
      },
      {
        attempt: 2,
        delayMs: 200,
        nextAttemptAtMs: 10_300,
        code: "PUBLISH_FAILED",
      },
    ]);
    expect(service.getMetrics()).toEqual({
      runs: 1,
      deduplicated: 0,
      attempts: 3,
      published: 1,
      failed: 0,
      exhausted: 0,
      retriesScheduled: 2,
      cancelled: 0,
      activeJobs: 0,
    });
    expect(service.getJob("pool-usdc", "USDC")).toMatchObject({
      status: "succeeded",
      attempts: 3,
      snapshot,
    });
    expect(service.getJob("pool-usdc", "USDC")?.lastErrorCode).toBeUndefined();
  });

  it("retries loader failures and wraps plain errors as LOAD_FAILED", async () => {
    const scheduler = createManualScheduler();
    let loads = 0;
    const loader = vi.fn(async (pool: string, asset: string) => {
      loads += 1;
      if (loads === 1) throw new Error("oracle timeout");
      return inputFor(pool, asset);
    });
    const publisher = vi.fn(async () => {});
    const service = new ApyDecompositionService(
      { maxAttempts: 2, initialDelayMs: 25, maxDelayMs: 100 },
      {
        loadInput: loader,
        publish: publisher,
        nowMs: () => 5_000,
        schedule: scheduler.schedule,
      },
    );

    const pending = service.enqueue({ pool: "pool-usdc", asset: "USDC" });
    await flush();
    expect(publisher).not.toHaveBeenCalled();
    expect(scheduler.timers.map((timer) => timer.delayMs)).toEqual([25]);
    expect(service.getJob("pool-usdc", "USDC")?.lastErrorCode).toBe(
      "LOAD_FAILED",
    );

    scheduler.runNext();
    const snapshot = await pending;
    expect(snapshot.supply.totalApyBps).toBe(1_010);
    expect(loader).toHaveBeenCalledTimes(2);
    expect(service.getMetrics().retriesScheduled).toBe(1);
  });

  it("rejects with ATTEMPTS_EXHAUSTED after the bounded attempt count", async () => {
    const events: ApyDecompositionEvent[] = [];
    const scheduler = createManualScheduler();
    let clock = 100;
    const publisher = vi.fn(async () => {
      throw new Error("still offline");
    });
    const service = new ApyDecompositionService(
      { maxAttempts: 2, initialDelayMs: 50, maxDelayMs: 500 },
      {
        loadInput: async (pool, asset) => inputFor(pool, asset),
        publish: publisher,
        nowMs: () => clock,
        schedule: scheduler.schedule,
        onEvent: (event) => events.push(event),
      },
    );

    const settled = capture(
      service.enqueue({ pool: "pool-usdc", asset: "USDC" }),
    );
    await flush();
    expect(scheduler.timers.map((timer) => timer.delayMs)).toEqual([50]);

    clock = 150;
    scheduler.runNext();
    const outcome = await settled;

    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("expected failure");
    expect(outcome.error).toBeInstanceOf(ApyDecompositionError);
    const error = outcome.error as ApyDecompositionError;
    expect(error.code).toBe("ATTEMPTS_EXHAUSTED");
    expect(error.cause).toMatchObject({ code: "PUBLISH_FAILED" });
    expect(publisher).toHaveBeenCalledTimes(2);
    expect(scheduler.timers).toHaveLength(0);
    expect(events.map((event) => event.type)).toEqual([
      "attempt_started",
      "attempt_failed",
      "retry_scheduled",
      "attempt_started",
      "attempt_failed",
      "retry_exhausted",
    ]);
    expect(
      events.find(
        (event) => event.type === "attempt_failed" && event.attempt === 2,
      ),
    ).toMatchObject({
      willRetry: false,
      retryable: true,
    });
    expect(
      events.find((event) => event.type === "retry_exhausted"),
    ).toMatchObject({
      attempts: 2,
      code: "PUBLISH_FAILED",
    });
    expect(service.getMetrics()).toEqual({
      runs: 1,
      deduplicated: 0,
      attempts: 2,
      published: 0,
      failed: 0,
      exhausted: 1,
      retriesScheduled: 1,
      cancelled: 0,
      activeJobs: 0,
    });
    expect(service.getJob("pool-usdc", "USDC")).toMatchObject({
      status: "failed",
      attempts: 2,
      lastErrorCode: "PUBLISH_FAILED",
    });
  });

  it("fails immediately without retries for non-retryable failures", async () => {
    const scheduler = createManualScheduler();
    const events: ApyDecompositionEvent[] = [];
    const service = new ApyDecompositionService(
      { maxAttempts: 4 },
      {
        schedule: scheduler.schedule,
        nowMs: () => 1_000,
        onEvent: (event) => events.push(event),
      },
    );

    const noPublisher = await capture(
      service.enqueue({
        pool: "pool-usdc",
        asset: "USDC",
        input: SAMPLE_INPUT,
      }),
    );
    expect(noPublisher.ok).toBe(false);
    if (!noPublisher.ok) {
      expect(noPublisher.error).toMatchObject({ code: "NO_PUBLISHER" });
    }
    expect(scheduler.timers).toHaveLength(0);
    expect(service.getMetrics()).toMatchObject({
      attempts: 1,
      retriesScheduled: 0,
      failed: 1,
      exhausted: 0,
    });

    const noLoader = await capture(
      service.enqueue({ pool: "pool-x", asset: "XLM" }),
    );
    expect(noLoader.ok).toBe(false);
    if (!noLoader.ok) {
      expect(noLoader.error).toMatchObject({ code: "NO_INPUT_SOURCE" });
    }

    const badInput = await capture(
      service.enqueue({
        pool: "pool-bad",
        asset: "BAD",
        input: { ...inputFor("pool-bad", "BAD"), utilizationBps: 10_001 },
      }),
    );
    expect(badInput.ok).toBe(false);
    if (!badInput.ok) {
      expect(badInput.error).toMatchObject({ code: "INVALID_INPUT" });
    }
    expect(scheduler.timers).toHaveLength(0);
    expect(service.getMetrics()).toMatchObject({
      attempts: 3,
      retriesScheduled: 0,
      failed: 3,
      exhausted: 0,
    });
    expect(
      events.filter((event) => event.type === "attempt_failed"),
    ).toMatchObject([
      { code: "NO_PUBLISHER", retryable: false, willRetry: false },
      { code: "NO_INPUT_SOURCE", retryable: false, willRetry: false },
      { code: "INVALID_INPUT", retryable: false, willRetry: false },
    ]);
  });

  it("rejects mismatched loader results as non-retryable INVALID_INPUT and propagates typed loader errors", async () => {
    const scheduler = createManualScheduler();
    let mode: "mismatch" | "typed" = "mismatch";
    const service = new ApyDecompositionService(
      { maxAttempts: 3 },
      {
        loadInput: async () => {
          if (mode === "mismatch") return inputFor("other-pool", "USDC");
          throw new ApyDecompositionError(
            "INVALID_INPUT",
            "oracle rejected request",
          );
        },
        publish: async () => {},
        nowMs: () => 1,
        schedule: scheduler.schedule,
      },
    );

    const mismatch = await capture(
      service.enqueue({ pool: "pool-usdc", asset: "USDC" }),
    );
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok)
      expect(mismatch.error).toMatchObject({ code: "INVALID_INPUT" });
    expect(scheduler.timers).toHaveLength(0);

    mode = "typed";
    const typed = await capture(
      service.enqueue({ pool: "pool-usdc", asset: "USDC" }),
    );
    expect(typed.ok).toBe(false);
    if (!typed.ok) expect(typed.error).toMatchObject({ code: "INVALID_INPUT" });
    expect(service.getMetrics()).toMatchObject({
      attempts: 2,
      retriesScheduled: 0,
      failed: 2,
    });
  });

  it("deduplicates active jobs for the same pool/asset and shares one promise", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const loader = vi.fn(async (pool: string, asset: string) =>
      inputFor(pool, asset),
    );
    const publisher = vi.fn(async () => {
      await gate;
    });
    const service = new ApyDecompositionService(
      { maxAttempts: 2 },
      {
        loadInput: loader,
        publish: publisher,
        nowMs: () => 777,
      },
    );

    const first = service.enqueue({ pool: "pool-usdc", asset: "USDC" });
    const second = service.enqueue({ pool: "pool-usdc", asset: "USDC" });
    const otherAsset = service.enqueue({ pool: "pool-usdc", asset: "XLM" });

    expect(second).toBe(first);
    await flush();
    expect(loader).toHaveBeenCalledTimes(2);
    expect(service.getMetrics()).toMatchObject({
      runs: 2,
      deduplicated: 1,
      activeJobs: 2,
    });

    release();
    const [snapA, snapB, snapOther] = await Promise.all([
      first,
      second,
      otherAsset,
    ]);
    expect(snapA).toBe(snapB);
    expect(snapA.asset).toBe("USDC");
    expect(snapOther.asset).toBe("XLM");
    expect(service.getMetrics()).toMatchObject({
      runs: 2,
      deduplicated: 1,
      attempts: 2,
      published: 2,
      activeJobs: 0,
    });

    const third = service.enqueue({ pool: "pool-usdc", asset: "USDC" });
    expect(third).not.toBe(first);
    await third;
    expect(service.getMetrics()).toMatchObject({
      runs: 3,
      deduplicated: 1,
      published: 3,
    });
  });

  it("cancels scheduled jobs, rejects with CANCELLED, and ignores stale timers", async () => {
    const scheduler = createManualScheduler();
    const events: ApyDecompositionEvent[] = [];
    const publisher = vi.fn(async () => {
      throw new Error("offline");
    });
    const service = new ApyDecompositionService(
      { maxAttempts: 5, initialDelayMs: 10, maxDelayMs: 100 },
      {
        loadInput: async (pool, asset) => inputFor(pool, asset),
        publish: publisher,
        nowMs: () => 2_000,
        schedule: scheduler.schedule,
        onEvent: (event) => events.push(event),
      },
    );

    const settled = capture(
      service.enqueue({ pool: "pool-usdc", asset: "USDC" }),
    );
    await flush();
    const timer = scheduler.timers[0];
    expect(timer?.delayMs).toBe(10);
    expect(service.getJob("pool-usdc", "USDC")?.status).toBe("scheduled");

    expect(service.cancel("pool-usdc", "USDC")).toBe(true);
    expect(timer?.cancelled).toBe(true);
    const outcome = await settled;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toMatchObject({ code: "CANCELLED" });

    timer?.callback();
    await flush();
    expect(publisher).toHaveBeenCalledTimes(1);
    expect(service.getJob("pool-usdc", "USDC")).toMatchObject({
      status: "cancelled",
      attempts: 1,
    });
    expect(service.cancel("pool-usdc", "USDC")).toBe(false);
    expect(service.getMetrics()).toMatchObject({
      attempts: 1,
      cancelled: 1,
      retriesScheduled: 1,
      activeJobs: 0,
    });
    expect(events.map((event) => event.type)).toEqual([
      "attempt_started",
      "attempt_failed",
      "retry_scheduled",
      "cancelled",
    ]);
  });

  it("cancels a running job and skips publication after the in-flight await settles", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const publisher = vi.fn(async () => {
      await gate;
    });
    const service = new ApyDecompositionService(
      { maxAttempts: 2 },
      {
        loadInput: async (pool, asset) => inputFor(pool, asset),
        publish: publisher,
        nowMs: () => 500,
      },
    );

    const settled = capture(
      service.enqueue({ pool: "pool-usdc", asset: "USDC" }),
    );
    await flush();
    expect(service.getJob("pool-usdc", "USDC")?.status).toBe("running");
    expect(service.cancel("pool-usdc", "USDC")).toBe(true);
    release();

    const outcome = await settled;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toMatchObject({ code: "CANCELLED" });
    expect(service.getMetrics()).toMatchObject({
      published: 0,
      cancelled: 1,
      activeJobs: 0,
    });
  });

  it("shuts down active jobs and clears pending work", async () => {
    const scheduler = createManualScheduler();
    const service = new ApyDecompositionService(
      { maxAttempts: 3, initialDelayMs: 5, maxDelayMs: 20 },
      {
        loadInput: async (pool, asset) => inputFor(pool, asset),
        publish: async () => {
          throw new Error("offline");
        },
        nowMs: () => 0,
        schedule: scheduler.schedule,
      },
    );

    const a = capture(service.enqueue({ pool: "pool-a", asset: "USDC" }));
    await flush();
    expect(service.getMetrics().activeJobs).toBe(1);

    service.shutdown();
    const outcome = await a;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toMatchObject({ code: "CANCELLED" });
    expect(service.getMetrics()).toMatchObject({ cancelled: 1, activeJobs: 0 });
  });

  it("isolates throwing observability hooks and invalid clocks", async () => {
    const scheduler = createManualScheduler();
    const publish = vi.fn(async () => {});
    const service = new ApyDecompositionService(
      { maxAttempts: 1 },
      {
        loadInput: async (pool, asset) => inputFor(pool, asset),
        publish,
        nowMs: () => 123,
        schedule: scheduler.schedule,
        onEvent: () => {
          throw new Error("sink down");
        },
      },
    );

    const snapshot = await service.enqueue({
      pool: "pool-usdc",
      asset: "USDC",
    });
    expect(snapshot.supply.totalApyBps).toBe(1_010);
    expect(publish).toHaveBeenCalledTimes(1);

    const events: ApyDecompositionEvent[] = [];
    const badClock = new ApyDecompositionService(
      {},
      {
        loadInput: async (pool, asset) => inputFor(pool, asset),
        publish: async () => {},
        nowMs: () => Number.NaN,
        onEvent: (event) => events.push(event),
      },
    );
    expectApyError(
      () => badClock.enqueue({ pool: "pool-usdc", asset: "USDC" }),
      "INVALID_CLOCK",
    );
    expect(events).toMatchObject([
      { type: "rejected", operation: "enqueue", code: "INVALID_CLOCK" },
    ]);
    expect(badClock.getMetrics()).toMatchObject({ runs: 0, failed: 1 });
  });

  it("validates targets, pinned inputs and cancel input arguments", () => {
    const service = new ApyDecompositionService(
      {},
      { publish: async () => {} },
    );
    const events: ApyDecompositionEvent[] = [];
    const tracked = new ApyDecompositionService(
      {},
      {
        publish: async () => {},
        onEvent: (event) => events.push(event),
      },
    );

    expectApyError(
      () => service.enqueue(null as unknown as ApyDecompositionTarget),
      "INVALID_TARGET",
    );
    expectApyError(
      () => service.enqueue({ pool: "bad pool", asset: "USDC" }),
      "INVALID_INPUT",
    );
    expectApyError(
      () => service.enqueue({ pool: "p", asset: "A", input: null as never }),
      "INVALID_TARGET",
    );
    expectApyError(
      () =>
        service.enqueue({
          pool: "p",
          asset: "A",
          input: { ...SAMPLE_INPUT, pool: "other", asset: "A" },
        }),
      "INVALID_TARGET",
    );
    expect(() => service.cancel("bad pool", "A")).toThrow(
      ApyDecompositionError,
    );
    expect(service.cancel("p", "A")).toBe(false);
    expect(tracked.getJob("p", "A")).toBeUndefined();
    expectApyError(() => tracked.getJob("", "A"), "INVALID_INPUT");
    expect(events).toHaveLength(0);
  });

  it("rejects non-function bindings and keeps colliding display keys separate", async () => {
    expectApyError(
      () => new ApyDecompositionService({}, { publish: "nope" as never }),
      "INVALID_INPUT",
    );
    expectApyError(
      () => new ApyDecompositionService({}, null as never),
      "INVALID_INPUT",
    );

    const published: string[] = [];
    const service = new ApyDecompositionService(
      {},
      {
        publish: async (snapshot) => {
          published.push(`${snapshot.pool}|${snapshot.asset}`);
        },
        nowMs: () => 7,
      },
    );

    const [first, second] = await Promise.all([
      service.enqueue({ pool: "a", asset: "b:c", input: inputFor("a", "b:c") }),
      service.enqueue({ pool: "a:b", asset: "c", input: inputFor("a:b", "c") }),
    ]);

    expect(first).toMatchObject({ pool: "a", asset: "b:c" });
    expect(second).toMatchObject({ pool: "a:b", asset: "c" });
    expect(service.getMetrics()).toMatchObject({
      runs: 2,
      deduplicated: 0,
      published: 2,
    });
    expect(service.getJob("a", "b:c")).toMatchObject({
      key: "a:b:c",
      asset: "b:c",
    });
    expect(service.getJob("a:b", "c")).toMatchObject({
      key: "a:b:c",
      pool: "a:b",
    });
    expect(service.listJobs()).toHaveLength(2);
    expect(published.sort()).toEqual(["a:b|c", "a|b:c"]);
  });

  it("fails closed when retry scheduling itself throws", async () => {
    const events: ApyDecompositionEvent[] = [];
    const service = new ApyDecompositionService(
      { maxAttempts: 3, initialDelayMs: 10, maxDelayMs: 100 },
      {
        loadInput: async (pool, asset) => inputFor(pool, asset),
        publish: async () => {
          throw new Error("offline");
        },
        nowMs: () => 999,
        schedule: () => {
          throw new Error("timer unavailable");
        },
        onEvent: (event) => events.push(event),
      },
    );

    const outcome = await capture(
      service.enqueue({ pool: "pool-usdc", asset: "USDC" }),
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toMatchObject({ code: "RETRY_SCHEDULE_FAILED" });
    }
    expect(service.getMetrics()).toMatchObject({
      attempts: 1,
      failed: 1,
      exhausted: 0,
      activeJobs: 0,
    });
    expect(events.map((event) => event.type)).toEqual([
      "attempt_started",
      "attempt_failed",
      "retry_scheduled",
      "attempt_failed",
    ]);
    expect(events.at(-1)).toMatchObject({
      type: "attempt_failed",
      code: "RETRY_SCHEDULE_FAILED",
      willRetry: false,
    });
  });
});

describe("governance APY decomposition binding (#1905)", () => {
  function setup() {
    const events: GovernanceApyDecompositionEvent[] = [];
    const publisher = vi.fn(async (_snapshot: ApyDecompositionSnapshot) => {});
    const controller = createGovernanceApyDecomposition({
      policy: { maxAttempts: 2 },
      bindings: {
        publish: publisher,
        nowMs: () => 42,
      },
      governanceActors: ["gov-1"],
      nowMs: () => 43,
      onEvent: (event) => events.push(event),
    });
    return { controller, publisher, events };
  }

  it("authorizes requests, forwards pinned inputs and exposes job views and metrics", async () => {
    const { controller, publisher, events } = setup();

    const snapshot = await controller.requestDecomposition(
      "gov-1",
      "pool-usdc",
      "USDC",
      SAMPLE_INPUT,
    );

    expect(snapshot.pool).toBe("pool-usdc");
    expect(snapshot.asset).toBe("USDC");
    expect(snapshot.supply.totalApyBps).toBe(1_010);
    expect(publisher).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      {
        type: "requested",
        actor: "gov-1",
        pool: "pool-usdc",
        asset: "USDC",
        atMs: 43,
      },
    ]);
    expect(controller.getJob("gov-1", "pool-usdc", "USDC")).toMatchObject({
      status: "succeeded",
      attempts: 1,
    });
    expect(controller.listJobs("gov-1")).toHaveLength(1);
    expect(controller.getMetrics("gov-1")).toMatchObject({
      runs: 1,
      attempts: 1,
      published: 1,
      activeJobs: 0,
    });
    expect(controller.getService()).toBeInstanceOf(ApyDecompositionService);
  });

  it("denies unknown actors and empty allow-lists before touching the service", async () => {
    const { controller, publisher, events } = setup();

    await expect(
      controller.requestDecomposition(
        "mallory",
        "pool-usdc",
        "USDC",
        SAMPLE_INPUT,
      ),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(publisher).not.toHaveBeenCalled();
    expect(() => controller.getMetrics("mallory")).toThrow(
      ApyDecompositionError,
    );
    expect(() => controller.listJobs("")).toThrow(ApyDecompositionError);
    expect(controller.getMetrics("gov-1").runs).toBe(0);
    expect(events).toMatchObject([
      {
        type: "rejected",
        operation: "request_decomposition",
        actor: "mallory",
        code: "UNAUTHORIZED",
      },
      {
        type: "rejected",
        operation: "get_metrics",
        actor: "mallory",
        code: "UNAUTHORIZED",
      },
      {
        type: "rejected",
        operation: "list_jobs",
        actor: "",
        code: "UNAUTHORIZED",
      },
    ]);

    const closed = createGovernanceApyDecomposition({
      bindings: { publish: async () => {} },
    });
    await expect(
      closed.requestDecomposition("gov-1", "p", "A", SAMPLE_INPUT),
    ).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
  });

  it("supports predicate authorization and fails closed when the predicate throws", async () => {
    const publisher = vi.fn(async () => {});
    const controller = createGovernanceApyDecomposition({
      bindings: { publish: publisher, nowMs: () => 0 },
      isGovernanceActor: (actor) => actor === "guardian",
    });

    await expect(
      controller.requestDecomposition("guardian", "p", "A", inputFor("p", "A")),
    ).resolves.toMatchObject({
      pool: "p",
      asset: "A",
    });
    await expect(
      controller.requestDecomposition("other", "p", "A", inputFor("p", "A")),
    ).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });

    const throwing = createGovernanceApyDecomposition({
      bindings: { publish: publisher },
      isGovernanceActor: () => {
        throw new Error("auth backend down");
      },
    });
    await expect(
      throwing.requestDecomposition("anyone", "p", "A", inputFor("p", "A")),
    ).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
  });

  it("requests batches and deduplicates repeated targets in the same batch", async () => {
    const { controller, publisher, events } = setup();
    const targets: ApyDecompositionTarget[] = [
      {
        pool: "pool-usdc",
        asset: "USDC",
        input: inputFor("pool-usdc", "USDC"),
      },
      {
        pool: "pool-usdc",
        asset: "USDC",
        input: inputFor("pool-usdc", "USDC"),
      },
      { pool: "pool-xlm", asset: "XLM", input: inputFor("pool-xlm", "XLM") },
    ];

    const snapshots = await controller.requestBatch("gov-1", targets);

    expect(snapshots).toHaveLength(3);
    expect(snapshots[0]).toBe(snapshots[1]);
    expect(snapshots[2]?.asset).toBe("XLM");
    expect(publisher).toHaveBeenCalledTimes(2);
    expect(controller.getMetrics("gov-1")).toMatchObject({
      runs: 2,
      deduplicated: 1,
      attempts: 2,
      published: 2,
    });
    expect(events.filter((event) => event.type === "requested")).toHaveLength(
      3,
    );
  });

  it("validates every batch target before enqueueing any job", async () => {
    const { controller, publisher, events } = setup();
    const targets: ApyDecompositionTarget[] = [
      {
        pool: "pool-usdc",
        asset: "USDC",
        input: inputFor("pool-usdc", "USDC"),
      },
      { pool: "pool-xlm", asset: "XLM", input: inputFor("wrong-pool", "XLM") },
    ];

    await expect(
      controller.requestBatch("gov-1", targets),
    ).rejects.toMatchObject({
      code: "INVALID_TARGET",
    });

    expect(controller.getMetrics("gov-1")).toMatchObject({
      runs: 0,
      failed: 0,
    });
    expect(publisher).not.toHaveBeenCalled();
    expect(events).toEqual([
      {
        type: "rejected",
        operation: "request_batch",
        actor: "gov-1",
        atMs: 43,
        code: "INVALID_TARGET",
        message: expect.any(String),
      },
    ]);
  });

  it("cancels delegated jobs and rejects malformed batches and targets", async () => {
    const scheduler = createManualScheduler();
    const service = new ApyDecompositionService(
      { maxAttempts: 3, initialDelayMs: 10, maxDelayMs: 50 },
      {
        loadInput: async (pool, asset) => inputFor(pool, asset),
        publish: async () => {
          throw new Error("offline");
        },
        nowMs: () => 10,
        schedule: scheduler.schedule,
      },
    );
    const events: GovernanceApyDecompositionEvent[] = [];
    const controller = new GovernanceApyDecompositionController({
      service,
      governanceActors: ["gov-1"],
      nowMs: () => 11,
      onEvent: (event) => events.push(event),
    });

    const settled = capture(
      controller.requestDecomposition("gov-1", "pool-usdc", "USDC"),
    );
    await flush();
    expect(controller.cancel("gov-1", "pool-usdc", "USDC")).toBe(true);
    const outcome = await settled;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toMatchObject({ code: "CANCELLED" });
    expect(controller.cancel("gov-1", "pool-usdc", "USDC")).toBe(false);
    expect(events).toContainEqual({
      type: "cancelled",
      actor: "gov-1",
      pool: "pool-usdc",
      asset: "USDC",
      atMs: 11,
    });
    expect(events.at(-1)).toMatchObject({
      type: "rejected",
      operation: "request_decomposition",
      actor: "gov-1",
      code: "CANCELLED",
    });

    await expect(
      controller.requestBatch("gov-1", null as never),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    await expect(
      controller.requestDecomposition(
        "gov-1",
        "pool-usdc",
        "USDC",
        inputFor("wrong-pool", "USDC"),
      ),
    ).rejects.toMatchObject({ code: "INVALID_TARGET" });
    expect(controller.getMetrics("gov-1").failed).toBe(1);

    expect(() => controller.cancel("intruder", "pool-usdc", "USDC")).toThrow(
      ApyDecompositionError,
    );
  });

  it("isolates governance event hooks from authorization and request results", async () => {
    const controller = createGovernanceApyDecomposition({
      bindings: { publish: async () => {}, nowMs: () => 5 },
      governanceActors: ["gov-1"],
      onEvent: () => {
        throw new Error("sink down");
      },
    });

    await expect(
      controller.requestDecomposition(
        "gov-1",
        "pool-usdc",
        "USDC",
        SAMPLE_INPUT,
      ),
    ).resolves.toMatchObject({ pool: "pool-usdc", asset: "USDC" });
    await expect(
      controller.requestDecomposition(
        "mallory",
        "pool-usdc",
        "USDC",
        SAMPLE_INPUT,
      ),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("validates controller construction options", () => {
    expectApyError(
      () => new GovernanceApyDecompositionController(null as never),
      "INVALID_INPUT",
    );
    expectApyError(
      () => createGovernanceApyDecomposition({ service: {} as never }),
      "INVALID_INPUT",
    );
    expectApyError(
      () => createGovernanceApyDecomposition({ bindings: null as never }),
      "INVALID_INPUT",
    );
  });
});
