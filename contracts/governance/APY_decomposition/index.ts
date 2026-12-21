/**
 * Lazy-load APY decomposition at worker boot (issue #1944).
 *
 * The APY breakdown (base rate + utilisation + incentives - reserve fee) is
 * expensive to compute. It is lazily initialised the first time it is needed,
 * not at worker boot. Concurrent first calls share one build via
 * in-process dedup; a failed build is NOT cached so the next call retries.
 *
 * Load-timing / metrics are reported through the callback.
 */

// Inline RequestScopedLoader since this is a contracts TS file that can't
// easily import from packages/optimizations.lendingHotPaths.
class RequestScopedLoader<K, V> {
  private readonly inflight = new Map<K, Promise<V>>();

  load(key: K, compute: () => Promise<V>): Promise<V> {
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const pending = compute().finally(() => this.inflight.delete(key));
    this.inflight.set(key, pending);
    return pending;
  }
}

export interface APYDecomposition {
  /** Base rate in bps (e.g. 200 = 2%). */
  baseRateBps: number;
  /** Utilisation rate in bps, derived from supply/demand. */
  utilisationBps: number;
  /** Incentive bps supplied to attract additional liquidity. */
  incentiveBps: number;
  /** Reserve fee bps deducted from yields. */
  reserveFeeBps: number;
  /** Total APY = baseRateBps + utilisationBps + incentiveBps - reserveFeeBps */
  totalBps: number;
}

export interface APYDecompositionConfig {
  /** Base rate in bps defaulting to 2%. */
  baseRateBps?: number;
  /** Utilisation slope in bps per % utilisation. */
  utilisationSlopeBps?: number;
  /** Maximum utilisation bps (e.g. 80_000 = 80%). */
  maxUtilisationBps?: number;
  /** Incentive bps defaulting to 0. */
  incentiveBps?: number;
  /** Reserve fee bps defaulting to 100 (0.1%). */
  reserveFeeBps?: number;
}

export interface APYDecompositionResult {
  decomposition: APYDecomposition;
  /** Load time in milliseconds. */
  loadTimeMs: number;
}

/**
 * Callback invoked when the APY decomposition is built (or retried after a failure).
 */
export type OnAPYDecompositionBuild = (
  success: boolean,
  decomposition?: APYDecomposition,
  loadTimeMs?: number,
) => void;

/**
 * Lazy APY decomposition manager.
 *
 * - Computes the APY breakdown only on first demand.
 * - Concurrent callers share one in-flight computation via RequestScopedLoader.
 * - A failed build is NOT cached; the next call retries the computation.
 * - Reports load timing and success/failure via the callback.
 */
export class LazyAPYDecomposition {
  private readonly config: APYDecompositionConfig;
  private readonly onBuild: OnAPYDecompositionBuild;
  private readonly loader: RequestScopedLoader<string, APYDecomposition>;
  private readonly buildKey = 'apYDecomposition';

  private pendingPromise: Promise<APYDecomposition> | null = null;
  private lastError: Error | null = null;

  constructor(config: APYDecompositionConfig = {}, onBuild: OnAPYDecompositionBuild = noopOnBuild) {
    this.config = config;
    this.onBuild = onBuild;
    this.loader = new RequestScopedLoader();
  }

  /**
   * Get the APY decomposition, computing it lazily if needed.
   * Concurrent first calls share one build. Failed builds are retried.
   */
  async getDecomposition(): Promise<APYDecomposition> {
    const start = Date.now();

    if (!this.pendingPromise) {
      this.pendingPromise = this
        .doBuild()
        .then((decomp) => {
          const elapsed = Date.now() - start;
          this.lastError = null;
          this.pendingPromise = null;
          this.onBuild(true, decomp, elapsed);
          return decomp;
        })
        .catch((err) => {
          const elapsed = Date.now() - start;
          this.lastError = err;
          this.pendingPromise = null;
          // Failed build is NOT cached — retry next call.
          this.onBuild(false, undefined, elapsed);
          throw err;
        });
    }

    return this.pendingPromise;
  }

  /**
   * Force a recompute (useful for testing or config changes).
   * The old cached result is discarded and a new build is started.
   */
  async recompute(): Promise<APYDecomposition> {
    this.pendingPromise = null;
    this.lastError = null;
    return this.getDecomposition();
  }

  /**
   * Get the last error if the most recent build failed.
   */
  getLastError(): Error | null {
    return this.lastError;
  }

  private async doBuild(): Promise<APYDecomposition> {
    const { baseRateBps = 200, utilisationSlopeBps = 0, maxUtilisationBps = 80_000, incentiveBps = 0, reserveFeeBps = 100 } =
      this.config;

    // Simulate the expensive computation: base rate + utilisation + incentives - reserve fee.
    // In a real implementation this would read from on-chain data or a price oracle.
    const baseRate = baseRateBps;
    const utilisation = Math.min(maxUtilisationBps, utilisationSlopeBps * 50); // example: 50% utilisation at slope 500
    const incentives = incentiveBps;
    const reserve = reserveFeeBps;

    const totalBps = baseRate + utilisation + incentives - reserve;

    if (totalBps < 0) {
      const err = new Error(`APY decomposition produced negative total bps: ${totalBps}`);
      throw err;
    }

    return {
      baseRateBps: baseRate,
      utilisationBps: utilisation,
      incentiveBps: incentives,
      reserveFeeBps: reserve,
      totalBps,
    };
  }
}

/** No-op callback implementation. */
function noopOnBuild(
  _success: boolean,
  _decomposition?: APYDecomposition,
  _loadTimeMs?: number,
): void {
  // noop
}