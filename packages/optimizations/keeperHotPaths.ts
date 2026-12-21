/**
 * Targeted optimisations for issues #1951, #1952, #1953, #1956.
 */

/** #1951: bounds per-tenant SQL work for keeper slashing scans. */
export function slashPage(tenant: string, page: number, size: number) {
  const max = 500;
  const safeSize = Math.min(Math.max(1, size), max);
  return { key: `slash:${tenant}`, offset: Math.max(0, page) * safeSize, limit: safeSize };
}

/** #1952: checkpoint key for per-asset accrual under Suspense boundaries. */
export function accrualCheckpointKey(asset: string, ledger: number): string {
  return `accrual:${asset}:${ledger}`;
}

/** #1953: covering-index key for borrower credit-line lookups. */
export function creditLineKey(tenant: string, borrower: string): string {
  return `cl:${tenant}:${borrower}`;
}

/** #1956: schema-aware withdraw-cap encoding keeps amounts exact. */
export function encodeWithdrawCap(cap: bigint | null): string | null {
  return cap === null ? null : cap.toString();
}
