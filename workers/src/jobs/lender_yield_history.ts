/**
 * workers/src/jobs/lender_yield_history.ts
 *
 * Scheduled keeper job: fetch, verify, and persist lender yield history (issue #1911).
 *
 * This file is the job entry-point. All logic lives in the SDK binding and the
 * contract module. The worker imports the manifest, supplies a binding assembled
 * from environment configuration, and delegates entirely to `runLenderYieldHistoryJob`.
 */
import {
  runLenderYieldHistoryJob,
  type YieldHistoryBinding,
  type YieldHistoryJobResult,
} from '../../../packages/keeper-sdk/lender_yield_history';

export { runLenderYieldHistoryJob, type YieldHistoryBinding, type YieldHistoryJobResult };
