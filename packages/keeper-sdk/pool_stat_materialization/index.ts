export interface PoolStats {
  pool: string;
  ledger: number;
  supplied: bigint;
  borrowed: bigint;
}
export interface AbuseReport { id: string; pool: string; ledger: number; reason: string }
export interface MaterializationStore {
  /** Finalized authoritative values, never values supplied by the reporter. */
  loadFinalized(pool: string, ledger: number): Promise<PoolStats>;
  /** Atomic compare-and-set: reject equal/older ledgers and persist report in the same transaction. */
  commitIfNewer(stats: Readonly<PoolStats>, report: Readonly<AbuseReport>): Promise<boolean>;
}

/** Report intake triggers an authoritative rebuild; report content cannot set stats. */
export async function materializePoolStats(report: AbuseReport, store: MaterializationStore,
  audit: (outcome: string) => void): Promise<Readonly<PoolStats>> {
  let outcome = 'accepted';
  try {
    if (!report || ![report.id, report.pool, report.reason].every(v => typeof v === 'string' && v.trim().length > 0 && v.length <= 512)
      || !Number.isSafeInteger(report.ledger) || report.ledger < 0) throw new Error('INVALID_REPORT');
    const intake = Object.freeze({ ...report });
    const s = Object.freeze({ ...await store.loadFinalized(intake.pool, intake.ledger) });
    if (s.pool !== intake.pool || s.ledger !== intake.ledger || typeof s.supplied !== 'bigint'
      || typeof s.borrowed !== 'bigint' || s.supplied < 0n || s.borrowed < 0n) throw new Error('INVALID_STATS');
    if (!await store.commitIfNewer(s, intake)) throw new Error('STALE_OR_DUPLICATE');
    return s;
  } catch (error) { outcome = error instanceof Error ? error.message : 'REJECTED'; throw error; }
  finally { try { audit(outcome); } catch { /* sink isolation */ } }
}
