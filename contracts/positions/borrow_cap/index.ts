export interface BorrowCapEvidence {
  id: string;
  keeper: string;
  pool: string;
  observedAt: number;
  claimedDebt: bigint;
  canonicalDebt: bigint;
}

export interface BorrowCapState { pool: string; cap: bigint; debt: bigint }

/** Debt and cap must come from the same authoritative ledger snapshot. */
export function validateBorrowCap(state: BorrowCapState, requested: bigint): bigint {
  if (!state.pool || typeof state.cap !== 'bigint' || typeof state.debt !== 'bigint'
    || typeof requested !== 'bigint' || state.cap < 0n || state.debt < 0n || requested <= 0n) throw new Error('INVALID_AMOUNT');
  if (state.debt + requested > state.cap) throw new Error('BORROW_CAP_EXCEEDED');
  return state.debt + requested;
}

export interface EvidenceStore {
  /** Resolve canonical debt from finalized history and authenticate the keeper's submission. */
  verify(evidence: Readonly<BorrowCapEvidence>): Promise<boolean>;
  /** Atomically persist evidence and queue slashing; false means already recorded. */
  recordOnce(evidence: Readonly<BorrowCapEvidence>): Promise<boolean>;
}

/** Evidence intake never raises a cap or grants permission to borrow. */
export async function submitSlashingEvidence(e: BorrowCapEvidence, pool: string, now: number, store: EvidenceStore,
  audit: (outcome: string) => void = () => {}): Promise<void> {
  let outcome = 'accepted';
  try {
  if (!e || ![e.id, e.keeper, e.pool, pool].every(v => typeof v === 'string' && v.length > 0 && v.length <= 256)
    || e.pool !== pool || !Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(e.observedAt)
    || e.observedAt < 0 || e.observedAt > now || now - e.observedAt > 3600
    || typeof e.claimedDebt !== 'bigint' || typeof e.canonicalDebt !== 'bigint'
    || e.claimedDebt < 0n || e.canonicalDebt < 0n || e.claimedDebt === e.canonicalDebt) throw new Error('INVALID_EVIDENCE');
  const evidence = Object.freeze({ ...e });
  if (!await store.verify(evidence)) throw new Error('UNVERIFIED_EVIDENCE');
  if (!await store.recordOnce(evidence)) throw new Error('EVIDENCE_REPLAYED');
  } catch (error) { outcome = error instanceof Error ? error.message : 'REJECTED'; throw error; }
  finally { try { audit(outcome); } catch { /* sink isolation */ } }
}
