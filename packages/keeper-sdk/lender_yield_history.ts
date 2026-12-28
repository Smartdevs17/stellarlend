/**
 * packages/keeper-sdk/lender_yield_history.ts
 *
 * Keeper-SDK job manifest for lender yield history (issue #1911).
 *
 * This module exposes the single entry-point a keeper needs to fetch, verify,
 * and persist a lender yield history snapshot. It wraps the canonical contract
 * at `contracts/accrual/lender_yield_history` with:
 *
 *   - An injectable `YieldHistoryBinding` (HTTP client, Ed25519 key, store,
 *     clock) so production and test use the same code path.
 *   - A `createMockYieldHistoryBinding` factory for unit tests and dry runs.
 *   - Observability hooks (log, metric, trace) wired at every decision point.
 *   - A single exported `runLenderYieldHistoryJob` function that is the whole
 *     job manifest; workers import and schedule it, nothing else.
 *
 * No business logic lives here. All validation rules are in the contract module.
 */
import {
  readYieldHistoryBody,
  validateYieldHistory,
  verifySignedYieldHistory,
  YieldHistoryError,
  type YieldHistoryResponse,
  type YieldPoint,
  MAX_YIELD_HISTORY_BYTES,
} from '../../contracts/accrual/lender_yield_history/index';

export type { YieldHistoryErrorCode } from '../../contracts/accrual/lender_yield_history/index';
export { YieldHistoryError } from '../../contracts/accrual/lender_yield_history/index';

// ── store interface ───────────────────────────────────────────────────────────

export interface YieldHistoryRecord {
  readonly pool: string;
  readonly ledger: number;
  readonly points: readonly YieldPoint[];
  readonly fetchedAt: number;
}

export interface YieldHistoryStore {
  /**
   * Atomically persist the snapshot only when `ledger` is strictly newer than
   * the current head. Returns `true` on commit, `false` on a stale or duplicate.
   */
  commitIfNewer(record: Readonly<YieldHistoryRecord>): Promise<boolean>;
}

// ── binding interface ─────────────────────────────────────────────────────────

export interface YieldHistoryBinding {
  /**
   * Fetch the raw yield-history response for a pool.
   * The binding owns HTTP auth, retries, and TLS; this module owns ceilings.
   */
  fetch(pool: string): Promise<YieldHistoryResponse>;

  /**
   * Ed25519 public key (KeyObject, PEM string, or DER Buffer) used to verify
   * the signature over the encoded history bytes.
   */
  publicKey: import('node:crypto').KeyObject | string | Buffer;

  /** Current ledger sequence for monotonic freshness checks. */
  currentLedger(): number;

  /** Wall-clock seconds. Defaults to `Math.floor(Date.now() / 1_000)`. */
  nowSeconds?(): number;

  /** Maximum age (in seconds) of the newest history point. */
  maxAgeSecs: number;

  store: YieldHistoryStore;

  // ── observability ─────────────────────────────────────────────────────────

  /** Structured log sink. Receives only outcome codes, never payload data. */
  log?(entry: { level: 'info' | 'warn' | 'error'; pool: string; code: string; ledger?: number }): void;

  /** Metric counter/histogram sink. */
  metric?(name: string, value: number, tags?: Record<string, string>): void;

  /** Distributed trace span sink. */
  trace?(spanName: string, attributes: Record<string, string | number>): void;
}

// ── job result ────────────────────────────────────────────────────────────────

export interface YieldHistoryJobResult {
  readonly pool: string;
  readonly ledger: number;
  readonly pointCount: number;
  readonly committed: boolean;
  readonly fetchedAt: number;
}

// ── job manifest ──────────────────────────────────────────────────────────────

/**
 * Full job manifest: fetch → verify → store for one pool's yield history.
 *
 * Throws a `YieldHistoryError` on any validation failure. The caller is
 * responsible for scheduling, retry policy, and dead-letter handling.
 */
export async function runLenderYieldHistoryJob(
  pool: string,
  binding: YieldHistoryBinding,
): Promise<YieldHistoryJobResult> {
  const nowSeconds = binding.nowSeconds?.() ?? Math.floor(Date.now() / 1_000);
  const ledger = binding.currentLedger();

  const emit = (code: string, level: 'info' | 'warn' | 'error' = 'info'): void => {
    try {
      binding.log?.({ level, pool, code, ledger });
      binding.metric?.('yield_history_job', 1, { pool, code });
      binding.trace?.('lender_yield_history.run', { pool, code, ledger, nowSeconds });
    } catch {
      // Observability failures are isolated from job execution.
    }
  };

  let response: YieldHistoryResponse;
  try {
    response = await binding.fetch(pool);
  } catch (error) {
    emit('fetch_failed', 'error');
    throw error;
  }

  let bodyBytes: Uint8Array;
  try {
    bodyBytes = await readYieldHistoryBody(response);
  } catch (error) {
    const code = error instanceof YieldHistoryError ? error.code : 'read_failed';
    emit(code, 'error');
    throw error;
  }

  // Retrieve the declared length from the response headers for signature binding.
  const rawLength = response.headers.get('content-length');
  const declaredLength = rawLength !== null ? Number(rawLength.trim()) : bodyBytes.byteLength;

  // Retrieve the Ed25519 signature from the `X-Yield-Signature` header (hex or base64).
  const rawSignature = response.headers.get('x-yield-signature');
  if (!rawSignature) {
    emit('missing_signature', 'error');
    throw new YieldHistoryError('bad_signature', 'X-Yield-Signature header is absent');
  }

  let signatureBytes: Uint8Array;
  try {
    // Accept both base64url and hex encodings.
    const buf = /^[0-9a-fA-F]+$/.test(rawSignature)
      ? Buffer.from(rawSignature, 'hex')
      : Buffer.from(rawSignature, 'base64url');
    signatureBytes = new Uint8Array(buf);
  } catch {
    emit('malformed_signature', 'error');
    throw new YieldHistoryError('bad_signature', 'X-Yield-Signature header could not be decoded');
  }

  let points: YieldPoint[];
  try {
    points = verifySignedYieldHistory(
      declaredLength,
      bodyBytes,
      signatureBytes,
      binding.publicKey,
      nowSeconds,
      binding.maxAgeSecs,
      code => emit(code, code === 'accepted' ? 'info' : 'warn'),
    );
  } catch (error) {
    // onDecision already emitted via the callback above.
    throw error;
  }

  const record: YieldHistoryRecord = {
    pool,
    ledger,
    points,
    fetchedAt: nowSeconds,
  };

  let committed: boolean;
  try {
    committed = await binding.store.commitIfNewer(record);
    emit(committed ? 'committed' : 'stale');
  } catch (error) {
    emit('store_failed', 'error');
    throw error;
  }

  return { pool, ledger, pointCount: points.length, committed, fetchedAt: nowSeconds };
}

// ── mock binding ──────────────────────────────────────────────────────────────

export interface MockYieldHistoryBinding extends YieldHistoryBinding {
  readonly committed: YieldHistoryRecord[];
  setNow(seconds: number): void;
  setLedger(seq: number): void;
  failNextFetch(error: Error): void;
  failNextCommit(error: Error): void;
}

/**
 * In-memory binding for unit tests and keeper dry runs.
 *
 * The mock performs real signature verification using the supplied key pair so
 * that test coverage reflects production behaviour, not stub behaviour.
 */
export function createMockYieldHistoryBinding(
  publicKey: import('node:crypto').KeyObject,
  options: {
    initialNowSeconds?: number;
    initialLedger?: number;
    maxAgeSecs?: number;
  } = {},
): MockYieldHistoryBinding {
  let now = options.initialNowSeconds ?? 1_000;
  let ledger = options.initialLedger ?? 1;
  let pendingFetchError: Error | undefined;
  let pendingCommitError: Error | undefined;
  const committed: YieldHistoryRecord[] = [];
  let latestLedger = -1;

  // A minimal stub response; callers override via `fetch` to supply real bytes.
  const stubResponse: YieldHistoryResponse = {
    headers: { get: () => null },
    body: null,
  };

  const binding: MockYieldHistoryBinding = {
    publicKey,
    maxAgeSecs: options.maxAgeSecs ?? 3_600,
    committed,

    setNow(seconds: number): void {
      now = seconds;
    },
    setLedger(seq: number): void {
      ledger = seq;
    },
    failNextFetch(error: Error): void {
      pendingFetchError = error;
    },
    failNextCommit(error: Error): void {
      pendingCommitError = error;
    },

    nowSeconds: () => now,
    currentLedger: () => ledger,

    async fetch(_pool: string): Promise<YieldHistoryResponse> {
      if (pendingFetchError) {
        const err = pendingFetchError;
        pendingFetchError = undefined;
        throw err;
      }
      return stubResponse;
    },

    store: {
      async commitIfNewer(record: Readonly<YieldHistoryRecord>): Promise<boolean> {
        if (pendingCommitError) {
          const err = pendingCommitError;
          pendingCommitError = undefined;
          throw err;
        }
        if (record.ledger <= latestLedger) return false;
        latestLedger = record.ledger;
        committed.push(record);
        return true;
      },
    },
  };

  return binding;
}

// ── re-export core helpers for callers that want them without the full contract path ──

export {
  readYieldHistoryBody,
  validateYieldHistory,
  verifySignedYieldHistory,
  MAX_YIELD_HISTORY_BYTES,
  type YieldPoint,
  type YieldHistoryResponse,
};
