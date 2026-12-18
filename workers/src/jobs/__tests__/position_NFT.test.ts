import {
  InMemoryPositionNftStore,
  createDevSource,
  healthFactor,
  renderMetadata,
  resolveDevConfig,
  riskTier,
  runDevLoop,
  runPositionNftJob,
  startPositionNftJob,
  tokenIdFor,
  validatePosition,
  type JobLogger,
  type JobMetrics,
  type PositionNftSource,
  type PositionRecord,
} from '../position_NFT';

function position(overrides: Partial<PositionRecord> = {}): PositionRecord {
  return {
    positionId: '7',
    owner: 'GOWNER',
    collateralAsset: 'XLM',
    debtAsset: 'USDC',
    collateralAmount: '1000000000',
    debtAmount: '500000000',
    collateralValueUsd: 2_000,
    debtValueUsd: 1_000,
    liquidationThresholdBps: 8_000,
    status: 'open',
    updatedAt: 1_700_000_000,
    ...overrides,
  };
}

function sourceOf(...batches: PositionRecord[][]): PositionNftSource {
  let call = 0;
  return {
    async listPositions() {
      const batch = batches[Math.min(call, batches.length - 1)] ?? [];
      call += 1;
      return batch;
    },
  };
}

function recorder() {
  const logs: Array<[string, string, Record<string, unknown> | undefined]> = [];
  const increments: Array<[string, Record<string, string> | undefined]> = [];
  const observations: Array<[string, number]> = [];
  const logger: JobLogger = {
    info: (m, f) => logs.push(['info', m, f]),
    warn: (m, f) => logs.push(['warn', m, f]),
    error: (m, f) => logs.push(['error', m, f]),
  };
  const metrics: JobMetrics = {
    increment: (n, l) => increments.push([n, l]),
    observe: (n, v) => observations.push([n, v]),
  };
  return { logs, increments, observations, logger, metrics };
}

describe('position NFT metadata', () => {
  it('derives a stable token id per owner and position', () => {
    expect(tokenIdFor('GOWNER', '7')).toBe(tokenIdFor('GOWNER', '7'));
    expect(tokenIdFor('GOWNER', '7')).not.toBe(tokenIdFor('GOWNER', '8'));
    expect(tokenIdFor('GOWNER', '7')).toMatch(/^[0-9a-f]{32}$/);
  });

  it('computes health factor and risk tiers at every boundary', () => {
    expect(healthFactor(position())).toBe(1.6);
    expect(healthFactor(position({ debtValueUsd: 0 }))).toBeNull();
    expect(riskTier(null)).toBe('no_debt');
    expect(riskTier(0.9999)).toBe('liquidatable');
    expect(riskTier(1)).toBe('at_risk');
    expect(riskTier(1.1)).toBe('watch');
    expect(riskTier(1.5)).toBe('healthy');
  });

  it('renders deterministic metadata whose hash tracks content', () => {
    const a = renderMetadata(position());
    expect(renderMetadata(position())).toEqual(a);
    expect(a.name).toBe('StellarLend Position #7');
    expect(a.attributes).toContainEqual({ trait_type: 'risk_tier', value: 'healthy' });
    expect(a.attributes).toContainEqual({ trait_type: 'health_factor', value: '1.6000' });
    expect(renderMetadata(position({ debtValueUsd: 0 })).attributes).toContainEqual({
      trait_type: 'health_factor',
      value: 'none',
    });
    expect(renderMetadata(position({ debtValueUsd: 1_500 })).contentHash).not.toBe(a.contentHash);
  });

  it.each([
    [{ positionId: '' }, /positionId/],
    [{ owner: '' }, /owner/],
    [{ debtAsset: '' }, /debtAsset/],
    [{ collateralAmount: '-1' }, /amounts/],
    [{ debtAmount: '01' }, /amounts/],
    [{ collateralValueUsd: Number.NaN }, /USD/],
    [{ debtValueUsd: -1 }, /USD/],
    [{ liquidationThresholdBps: 0 }, /liquidationThresholdBps/],
    [{ liquidationThresholdBps: 10_001 }, /liquidationThresholdBps/],
    [{ status: 'frozen' as never }, /status/],
    [{ updatedAt: -5 }, /updatedAt/],
  ])('rejects malformed record %p', (overrides, reason) => {
    expect(validatePosition(position(overrides))).toMatch(reason);
  });

  it('accepts a well-formed record', () => {
    expect(validatePosition(position())).toBeNull();
  });
});

describe('runPositionNftJob', () => {
  it('publishes, dedupes, updates and retires across runs', async () => {
    const store = new InMemoryPositionNftStore();
    const { metrics, increments, observations, logger, logs } = recorder();
    const options = { metrics, logger, now: () => 1_000 };

    const first = await runPositionNftJob(sourceOf([position()]), store, options);
    expect(first).toMatchObject({ scanned: 1, published: 1, updated: 0, unchanged: 0, failed: 0 });

    const second = await runPositionNftJob(sourceOf([position()]), store, options);
    expect(second).toMatchObject({ published: 0, unchanged: 1 });

    const third = await runPositionNftJob(sourceOf([position({ debtValueUsd: 1_500 })]), store, options);
    expect(third).toMatchObject({ updated: 1 });

    const fourth = await runPositionNftJob(sourceOf([position({ status: 'liquidated' })]), store, options);
    expect(fourth).toMatchObject({ retired: 1 });
    expect(store.records.get(tokenIdFor('GOWNER', '7'))?.retired).toBe(true);

    const fifth = await runPositionNftJob(sourceOf([position({ status: 'closed' })]), store, options);
    expect(fifth).toMatchObject({ retired: 0, unchanged: 1 });

    expect(increments).toContainEqual(['position_nft.published', undefined]);
    expect(increments).toContainEqual(['position_nft.updated', undefined]);
    expect(increments).toContainEqual(['position_nft.retired', { reason: 'liquidated' }]);
    expect(observations.filter(([n]) => n === 'position_nft.run.duration_ms')).toHaveLength(5);
    expect(logs.filter(([, m]) => m === 'position_nft.run')).toHaveLength(5);
  });

  it('republishes a position that reopens after retirement', async () => {
    const store = new InMemoryPositionNftStore();
    await runPositionNftJob(sourceOf([position()]), store);
    await runPositionNftJob(sourceOf([position({ status: 'closed' })]), store);
    const report = await runPositionNftJob(sourceOf([position()]), store);
    expect(report.published).toBe(1);
    expect(store.records.get(tokenIdFor('GOWNER', '7'))?.retired).toBe(false);
  });

  it('skips invalid records and isolates store failures', async () => {
    const failing = new InMemoryPositionNftStore();
    const realPut = failing.put.bind(failing);
    failing.put = async (metadata) => {
      if (metadata.positionId === 'bad') throw new Error('ipfs unavailable');
      return realPut(metadata);
    };
    const { logger, logs, increments } = recorder();
    const report = await runPositionNftJob(
      sourceOf([
        position({ positionId: 'bad' }),
        position({ positionId: '' }),
        position({ positionId: 'good' }),
      ]),
      failing,
      { logger },
    );
    expect(report).toMatchObject({ scanned: 3, published: 1, skipped: 1, failed: 1 });
    expect(report.errors).toEqual([{ positionId: 'bad', message: 'ipfs unavailable' }]);
    expect(logs.some(([level, m]) => level === 'warn' && m === 'position_nft.run')).toBe(true);
    expect(logs.some(([level, m]) => level === 'error' && m === 'position_nft.publish_failed')).toBe(true);
    expect(increments).toHaveLength(0); // no metrics injected → no-op default used
  });

  it('reports non-Error throws from the store', async () => {
    const store = new InMemoryPositionNftStore();
    store.get = async () => {
      throw 'boom';
    };
    const report = await runPositionNftJob(sourceOf([position()]), store);
    expect(report.errors).toEqual([{ positionId: '7', message: 'boom' }]);
  });

  it('survives an unavailable source', async () => {
    const { logger, logs, metrics, increments } = recorder();
    const report = await runPositionNftJob(
      { listPositions: async () => Promise.reject(new Error('rpc down')) },
      new InMemoryPositionNftStore(),
      { logger, metrics },
    );
    expect(report.sourceError).toBe('rpc down');
    expect(report.scanned).toBe(0);
    expect(increments).toContainEqual(['position_nft.source_error', undefined]);
    expect(logs.some(([level, m]) => level === 'error' && m === 'position_nft.source_error')).toBe(true);
  });
});

describe('startPositionNftJob', () => {
  afterEach(() => jest.useRealTimers());

  it('shares one in-flight run between overlapping calls and reports', async () => {
    let calls = 0;
    const source: PositionNftSource = {
      listPositions: async () => {
        calls += 1;
        return [position()];
      },
    };
    const reports: number[] = [];
    const scheduler = startPositionNftJob(source, new InMemoryPositionNftStore(), {
      onReport: (r) => reports.push(r.published),
    });
    const [a, b] = await Promise.all([scheduler.runOnce(), scheduler.runOnce()]);
    expect(a).toBe(b);
    expect(calls).toBe(1);
    expect(reports).toEqual([1]);
    scheduler.stop();
  });

  it('ticks on the interval and logs tick failures', async () => {
    jest.useFakeTimers();
    const { logger, logs } = recorder();
    const scheduler = startPositionNftJob(sourceOf([position()]), new InMemoryPositionNftStore(), {
      intervalMs: 1_000,
      logger,
      onReport: () => {
        throw new Error('report sink down');
      },
    });
    jest.advanceTimersByTime(1_000);
    await jest.runOnlyPendingTimersAsync();
    scheduler.stop();
    expect(logs.some(([, m, f]) => m === 'position_nft.tick_failed' && f?.error === 'report sink down')).toBe(true);
  });

  it('rejects intervals below the floor', () => {
    const store = new InMemoryPositionNftStore();
    expect(() => startPositionNftJob(sourceOf([]), store, { intervalMs: 10 })).toThrow(RangeError);
    expect(() => startPositionNftJob(sourceOf([]), store, { intervalMs: 1.5e3 + 0.5 })).toThrow(RangeError);
  });
});

describe('zero-config dev loop', () => {
  it('uses defaults with no environment', () => {
    expect(resolveDevConfig()).toEqual({ intervalMs: 5_000, runOnce: false });
    expect(resolveDevConfig({ POSITION_NFT_INTERVAL_MS: '' })).toEqual({ intervalMs: 5_000, runOnce: false });
  });

  it('honours overrides and rejects invalid intervals', () => {
    expect(resolveDevConfig({ POSITION_NFT_INTERVAL_MS: '2000', POSITION_NFT_RUN_ONCE: 'true' })).toEqual({
      intervalMs: 2_000,
      runOnce: true,
    });
    expect(resolveDevConfig({ POSITION_NFT_RUN_ONCE: '1' }).runOnce).toBe(true);
    expect(() => resolveDevConfig({ POSITION_NFT_INTERVAL_MS: 'fast' })).toThrow(RangeError);
    expect(() => resolveDevConfig({ POSITION_NFT_INTERVAL_MS: '10' })).toThrow(RangeError);
  });

  it('seeded source drifts into updates and a retirement', async () => {
    const source = createDevSource();
    const store = new InMemoryPositionNftStore();
    const r1 = await runPositionNftJob(source, store);
    const r2 = await runPositionNftJob(source, store);
    const r3 = await runPositionNftJob(source, store);
    expect(r1.published).toBe(2);
    expect(r2).toMatchObject({ updated: 1, unchanged: 1 });
    expect(r3).toMatchObject({ updated: 1, retired: 1 });
  });

  it('runs once and stops when asked, logging startup', async () => {
    const { logger, logs } = recorder();
    const scheduler = await runDevLoop({ POSITION_NFT_RUN_ONCE: '1' }, logger);
    expect(logs[0]).toEqual(['info', 'position_nft.dev_loop_started', { intervalMs: 5_000, runOnce: true }]);
    expect(logs.some(([, m, f]) => m === 'position_nft.run' && f?.published === 2)).toBe(true);
    scheduler.stop();
  });

  it('keeps the loop running by default until stopped', async () => {
    const scheduler = await runDevLoop({}, recorder().logger);
    scheduler.stop();
  });

  it('console logger emits structured JSON at each level', () => {
    const { consoleJsonLogger } = jest.requireActual('../position_NFT') as typeof import('../position_NFT');
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    consoleJsonLogger.info('a', { x: 1 });
    consoleJsonLogger.warn('b');
    consoleJsonLogger.error('c');
    expect(JSON.parse(log.mock.calls[0]?.[0] as string)).toEqual({ level: 'info', message: 'a', x: 1 });
    expect(JSON.parse(warn.mock.calls[0]?.[0] as string)).toEqual({ level: 'warn', message: 'b' });
    expect(JSON.parse(error.mock.calls[0]?.[0] as string)).toEqual({ level: 'error', message: 'c' });
    jest.restoreAllMocks();
  });
});
