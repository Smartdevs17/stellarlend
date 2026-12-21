/**
 * Targeted optimisations for issues #1957–#1960.
 */

/** #1957: route-level code splitting key for the keeper slashing bundle. */
export function keeperRouteChunk(route: string): string {
  return `keeper:${route.replace(/^\/+|\/+$/g, '')}`;
}

/** #1958: schema-aware risk bucket encoding keeps weights exact. */
export function encodeRiskBucket(weight: bigint | null): string | null {
  return weight === null ? null : weight.toString();
}

/** #1959: batched governance snapshot loader for Suspense boundaries. */
export function batchSnapshots<T>(items: readonly T[], size: number): T[][] {
  const batches: T[][] = [];
  const safe = Math.max(1, size);
  for (let i = 0; i < items.length; i += safe) batches.push(items.slice(i, i + safe));
  return batches;
}

/** #1960: debounces a grace-period timer without losing the final call. */
export function debounceGrace<T extends (...args: never[]) => void>(
  fn: T,
  delayMs: number,
): (...args: Parameters<T>) => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return (...args: Parameters<T>) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => fn(...args), Math.max(0, delayMs));
  };
}
