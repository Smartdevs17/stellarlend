import {
  MAX_PAGE_SIZE,
  scanLiquidations,
  type CursorPositionSource,
  type PositionPage,
} from '../../../../backend/src/services/liquidationScan';
import type { PositionSnapshot } from '../../../../backend/src/services/gracePeriodAlerts';
import { createLiquidationSweep, startLiquidationSweep } from '../liquidationSweep';

function position(i: number, healthFactor: number): PositionSnapshot {
  return {
    address: `G${String(i).padStart(4, '0')}`,
    asset: 'XLM',
    healthFactor,
    collateralValue: 10_000,
    debtValue: 9_000,
  };
}

/**
 * Keyset-paginated source over `positions`: the cursor is the index of the next
 * row. Records every request so tests can check page sizes and cursors.
 */
function pagedSource(positions: PositionSnapshot[]) {
  const requests: Array<{ cursor: string | null; limit: number }> = [];
  const source: CursorPositionSource = {
    async listPositions(request) {
      requests.push(request);
      const start = request.cursor === null ? 0 : Number(request.cursor);
      const end = Math.min(positions.length, start + request.limit);
      const page: PositionPage = {
        positions: positions.slice(start, end),
        nextCursor: end < positions.length ? String(end) : null,
      };
      return page;
    },
  };
  return { source, requests };
}

// Every 10th position is liquidatable.
const book = (count: number) => Array.from({ length: count }, (_, i) => position(i, i % 10 === 0 ? 0.9 : 1.4));

const metricsSpy = () => {
  const increments: Array<[string, Record<string, string> | undefined]> = [];
  const observations: Array<[string, number]> = [];
  return {
    increments,
    observations,
    increment: (name: string, labels?: Readonly<Record<string, string>>) => increments.push([name, labels as Record<string, string>]),
    observe: (name: string, value: number) => observations.push([name, value]),
  };
};

describe('scanLiquidations (cursor pagination)', () => {
  it('walks every page with the cursor and finds all liquidatable positions', async () => {
    const { source, requests } = pagedSource(book(1_050));
    const report = await scanLiquidations(source, { pageSize: 200 });

    expect(report.complete).toBe(true);
    expect(report.stopReason).toBe('exhausted');
    expect(report.pages).toBe(6);
    expect(report.scanned).toBe(1_050);
    expect(report.candidateCount).toBe(105);
    expect(report.candidates).toHaveLength(105);
    expect(report.nextCursor).toBeNull();
    expect(requests.map((r) => r.cursor)).toEqual([null, '200', '400', '600', '800', '1000']);
    expect(requests.every((r) => r.limit === 200)).toBe(true);
  });

  it('never requests more than one page of rows at a time', async () => {
    const { source, requests } = pagedSource(book(10));
    await scanLiquidations(source, { pageSize: 50_000 });
    expect(requests[0].limit).toBe(MAX_PAGE_SIZE);

    const small = pagedSource(book(3));
    await scanLiquidations(small.source, { pageSize: 0 });
    expect(small.requests[0].limit).toBe(1);
  });

  it('stops at the page budget and reports where to resume', async () => {
    const { source } = pagedSource(book(1_000));
    const report = await scanLiquidations(source, { pageSize: 100, maxPages: 3 });

    expect(report.complete).toBe(false);
    expect(report.stopReason).toBe('max_pages');
    expect(report.pages).toBe(3);
    expect(report.scanned).toBe(300);
    expect(report.nextCursor).toBe('300');
  });

  it('resumes from a start cursor', async () => {
    const { source, requests } = pagedSource(book(500));
    const report = await scanLiquidations(source, { pageSize: 100, startCursor: '300' });

    expect(requests[0].cursor).toBe('300');
    expect(report.scanned).toBe(200);
    expect(report.complete).toBe(true);
  });

  it('retries a failed page, then stops with a resumable cursor', async () => {
    const { source } = pagedSource(book(300));
    let failures = 0;
    const flaky: CursorPositionSource = {
      async listPositions(request) {
        if (request.cursor === '100' && failures < 1) {
          failures += 1;
          throw new Error('rpc timeout');
        }
        return source.listPositions(request);
      },
    };
    const recovered = await scanLiquidations(flaky, { pageSize: 100, maxRetries: 2 });
    expect(recovered.complete).toBe(true);
    expect(recovered.scanned).toBe(300);

    const broken: CursorPositionSource = {
      async listPositions(request) {
        if (request.cursor === '200') throw new Error('rpc down');
        return source.listPositions(request);
      },
    };
    const metrics = metricsSpy();
    const stopped = await scanLiquidations(broken, { pageSize: 100, maxRetries: 1, metrics });
    expect(stopped.stopReason).toBe('source_error');
    expect(stopped.nextCursor).toBe('200');
    expect(stopped.scanned).toBe(200);
    expect(stopped.error).toBe('rpc down');
    expect(metrics.increments.filter(([name]) => name === 'liquidation.scan.page_error')).toHaveLength(2);
  });

  it('stops instead of looping when the cursor does not advance', async () => {
    const stuck: CursorPositionSource = {
      async listPositions() {
        return { positions: [position(1, 0.5)], nextCursor: 'same' };
      },
    };
    const report = await scanLiquidations(stuck, { startCursor: 'same' });
    expect(report.stopReason).toBe('cursor_stalled');
    expect(report.pages).toBe(1);
    expect(report.nextCursor).toBe('same');
  });

  it('skips malformed and debt-free positions and honours the threshold', async () => {
    const rows = [
      position(1, 0.99),
      position(2, 1),
      { ...position(3, 0.5), debtValue: 0 },
      { ...position(4, Number.NaN) },
      { ...position(5, 0.4), address: '' },
    ];
    const { source } = pagedSource(rows);
    const report = await scanLiquidations(source, { threshold: 1 });

    expect(report.scanned).toBe(5);
    expect(report.skipped).toBe(3);
    expect(report.candidates.map((c) => c.address)).toEqual(['G0001']);
  });

  it('streams candidates without retaining them when onCandidate is set', async () => {
    const { source } = pagedSource(book(100));
    const seen: string[] = [];
    const report = await scanLiquidations(source, {
      pageSize: 30,
      onCandidate: (candidate) => {
        seen.push(candidate.address);
      },
    });
    expect(seen).toHaveLength(10);
    expect(report.candidateCount).toBe(10);
    expect(report.candidates).toEqual([]);
  });

  it('emits page, duration and completion metrics', async () => {
    const { source } = pagedSource(book(250));
    const metrics = metricsSpy();
    let clock = 0;
    await scanLiquidations(source, { pageSize: 100, metrics, now: () => (clock += 5) });

    expect(metrics.observations.filter(([name]) => name === 'liquidation.scan.page_ms')).toHaveLength(3);
    expect(metrics.observations).toContainEqual(['liquidation.scan.pages', 3]);
    expect(metrics.increments).toContainEqual(['liquidation.scan.completed', { stop_reason: 'exhausted' }]);
  });
});

describe('liquidation sweep', () => {
  it('hands every candidate to the handler and finishes a large book over several runs', async () => {
    const { source, requests } = pagedSource(book(1_000));
    const handled: string[] = [];
    const sweep = createLiquidationSweep(
      source,
      { handle: async (candidate) => void handled.push(candidate.address) },
      { pageSize: 100, maxPagesPerRun: 4 },
    );

    const first = await sweep.run();
    expect(first.resumedFrom).toBeNull();
    expect(first.complete).toBe(false);
    expect(sweep.resumeCursor()).toBe('400');

    const second = await sweep.run();
    expect(second.resumedFrom).toBe('400');
    const third = await sweep.run();
    expect(third.complete).toBe(true);
    expect(sweep.resumeCursor()).toBeNull();

    // Each page was read exactly once across the three runs.
    expect(requests.map((r) => r.cursor)).toEqual([null, '100', '200', '300', '400', '500', '600', '700', '800', '900']);
    expect(handled).toHaveLength(100);
    expect(new Set(handled).size).toBe(100);

    // The next pass starts from the beginning again.
    const fourth = await sweep.run();
    expect(fourth.resumedFrom).toBeNull();
  });

  it('counts handler failures without stopping the sweep', async () => {
    const { source } = pagedSource(book(50));
    let calls = 0;
    const sweep = createLiquidationSweep(source, {
      handle: async () => {
        calls += 1;
        if (calls === 2) throw new Error('queue full');
      },
    });
    const report = await sweep.run();
    expect(report.candidateCount).toBe(5);
    expect(report.handled).toBe(4);
    expect(report.handlerErrors).toBe(1);
    expect(report.complete).toBe(true);
  });

  it('scheduler shares one run between overlapping ticks and rejects tiny intervals', async () => {
    jest.useFakeTimers();
    try {
      const { source } = pagedSource(book(20));
      const reports: number[] = [];
      const scheduler = startLiquidationSweep(source, { handle: async () => undefined }, {
        intervalMs: 1_000,
        onReport: (report) => reports.push(report.scanned),
      });
      const a = scheduler.runOnce();
      const b = scheduler.runOnce();
      expect(a).toBe(b);
      await a;
      scheduler.stop();
      expect(reports[0]).toBe(20);

      expect(() => startLiquidationSweep(source, { handle: async () => undefined }, { intervalMs: 10 })).toThrow(RangeError);
    } finally {
      jest.useRealTimers();
    }
  });
});
