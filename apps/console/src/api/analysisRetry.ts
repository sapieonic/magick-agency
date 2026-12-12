import { API_BASE } from '../config';
import { apiFetch } from './client';
import { errorCode, errorStatus } from '../utils/agencyErrors';
import type {
  AgencyAnalysisBulkRetryRequest,
  AgencyAnalysisBulkRetryResponse,
  AgencyAnalysisFailuresResponse,
  AgencyAnalysisRetryErrorCode,
  AgencyAnalysisRetryResponse,
} from '../types/analysis-retry';

/**
 * Retrying a call's AI analysis (`docs/call-log.md` §11). Supervisors and above
 * (`agency.supervise`); the server refuses everyone else.
 *
 *   POST /proxy/agency/calls/:id/retry-analysis      → 202 AgencyAnalysisRetryResponse
 *   GET  /proxy/agency/calls/analysis-failures       → AgencyAnalysisFailuresResponse
 *   POST /proxy/agency/calls/analysis-failures/retry → 202 AgencyAnalysisBulkRetryResponse
 *
 * Each throws on a refusal. {@link analysisRetryErrorMessage} turns one into the sentence the
 * page shows: the call card shows the thrown error's message as it is, so
 * {@link retryCallAnalysis} throws that sentence.
 */

const CALLS = `${API_BASE}/proxy/agency/calls`;

/** What each refusal says on the page, by its `code`. */
const REFUSAL_COPY: Record<AgencyAnalysisRetryErrorCode, string> = {
  call_not_found: 'This call could not be found.',
  analysis_not_enabled: 'Call summaries are not switched on for this account.',
  capability_disabled: 'Call summaries are switched off in this account’s settings.',
  analysis_unavailable: 'Call summaries are not running right now. Try again later.',
  analysis_not_retryable: 'This call has no failed summary to retry. Reload the page to see where it stands.',
  analysis_no_recording: 'This call has no recording, so it cannot be summarised.',
  analysis_retry_limit_reached: 'This summary has been tried as many times as it can be.',
};

/** The dialler flag's refusal (`feature_disabled`), the routes' first gate after the account. */
const DIALER_OFF_COPY = 'The dialler is switched off for this account.';

/** The sentence for a failed retry: the refusal's own, a permission refusal's, or a general one. */
export function analysisRetryErrorMessage(err: unknown): string {
  const code = errorCode(err);
  if (code && code in REFUSAL_COPY) return REFUSAL_COPY[code as AgencyAnalysisRetryErrorCode];
  if (code === 'feature_disabled') return DIALER_OFF_COPY;
  if (errorStatus(err) === 403) return 'Only a supervisor can retry a summary.';
  return 'The summary could not be retried. Try again in a moment.';
}

/** The sentence for a failed "Try them again" (the bulk retry). */
export function bulkRetryErrorMessage(err: unknown): string {
  const code = errorCode(err);
  if (code === 'campaign_not_found') return 'This campaign could not be found.';
  if (code === 'feature_disabled') return DIALER_OFF_COPY;
  if (code === 'analysis_not_enabled' || code === 'capability_disabled' || code === 'analysis_unavailable') {
    return REFUSAL_COPY[code];
  }
  if (errorStatus(err) === 403) return 'Only a supervisor can retry summaries.';
  return 'The summaries could not be retried. Try again in a moment.';
}

/** One call's "Try again". Throws an `Error` whose message is the page's sentence. */
export async function retryCallAnalysis(
  callId: string,
  tenantId?: string,
  accountId?: string,
): Promise<AgencyAnalysisRetryResponse> {
  try {
    return await apiFetch<AgencyAnalysisRetryResponse>(
      `${CALLS}/${encodeURIComponent(callId)}/retry-analysis`,
      { method: 'POST' },
      tenantId,
      accountId,
    );
  } catch (err) {
    throw new Error(analysisRetryErrorMessage(err));
  }
}

/** How many of the account's (or one campaign's) failed summaries a retry would requeue. */
export function getAnalysisFailures(
  campaignId: string | null,
  tenantId?: string,
  accountId?: string,
): Promise<AgencyAnalysisFailuresResponse> {
  const query = campaignId ? `?campaign_id=${encodeURIComponent(campaignId)}` : '';
  return apiFetch<AgencyAnalysisFailuresResponse>(`${CALLS}/analysis-failures${query}`, {}, tenantId, accountId);
}

/** Requeue them. Throws on a refusal: read it with {@link bulkRetryErrorMessage}. */
export function retryFailedAnalyses(
  campaignId: string | null,
  tenantId?: string,
  accountId?: string,
): Promise<AgencyAnalysisBulkRetryResponse> {
  const body: AgencyAnalysisBulkRetryRequest = campaignId ? { campaign_id: campaignId } : {};
  return apiFetch<AgencyAnalysisBulkRetryResponse>(
    `${CALLS}/analysis-failures/retry`,
    { method: 'POST', body: JSON.stringify(body) },
    tenantId,
    accountId,
  );
}
