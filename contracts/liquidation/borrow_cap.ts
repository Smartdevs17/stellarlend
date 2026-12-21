import { validateBorrowCap, type BorrowCapState } from '../positions/borrow_cap/index';

/** Liquidation callers use exactly the position path's cap semantics. */
export function checkLiquidationBorrowCap(state: BorrowCapState, requested: bigint,
  audit: (outcome: string) => void): bigint {
  let outcome = 'accepted';
  try { return validateBorrowCap(state, requested); }
  catch (error) { outcome = error instanceof Error ? error.message : 'REJECTED'; throw error; }
  finally { try { audit(outcome); } catch { /* sink isolation */ } }
}
