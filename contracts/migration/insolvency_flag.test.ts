import { describe, expect, it } from 'vitest';
import { InsolvencyFlagRegistry, type InsolvencyEvent } from '../pool/insolvency_flag';
import { backfillInsolvencyFlags } from './insolvency_flag';

const snapshot = [
  { account: 'A', collateralValue: 100n, debtValue: 150n },
  { account: 'B', collateralValue: 100n, debtValue: 50n },
  { account: 'C', collateralValue: -1n, debtValue: 1n },
  { account: 'A', collateralValue: 100n, debtValue: 150n },
  null,
];

describe('insolvency flag backfill (#1885)', () => {
  it('flags insolvent positions silently and reports bad rows', () => {
    const events: InsolvencyEvent[] = [];
    const registry = new InsolvencyFlagRegistry({ onEvent: (e) => void events.push(e) });
    const report = backfillInsolvencyFlags(snapshot as never, registry, { now: 10 });
    expect(report).toMatchObject({ scanned: 5, flagged: 1, alreadyFlagged: 0, solvent: 1, events: [] });
    expect(report.invalid.map((i) => [i.index, i.account])).toEqual([
      [2, 'C'],
      [3, 'A'],
      [4, undefined],
    ]);
    expect(registry.get('A')).toEqual({ account: 'A', flaggedAt: 10, shortfall: 50n });
    expect(events).toEqual([]);
  });

  it('is idempotent and does not reset an existing flag', () => {
    const registry = new InsolvencyFlagRegistry();
    backfillInsolvencyFlags(snapshot.slice(0, 2), registry, { now: 10 });
    const again = backfillInsolvencyFlags(snapshot.slice(0, 2), registry, { now: 99 });
    expect(again).toMatchObject({ flagged: 0, alreadyFlagged: 1 });
    expect(registry.get('A')!.flaggedAt).toBe(10);
  });

  it('emits flagged events when asked to notify', () => {
    const registry = new InsolvencyFlagRegistry();
    const report = backfillInsolvencyFlags(snapshot.slice(0, 2), registry, { now: 10, notify: true });
    expect(report.events.map((e) => e.id)).toEqual(['A:insolvency.flagged:10']);
  });

  it('rejects an invalid timestamp', () => {
    expect(() => backfillInsolvencyFlags([], new InsolvencyFlagRegistry(), { now: 1.5 })).toThrow(RangeError);
  });
});
