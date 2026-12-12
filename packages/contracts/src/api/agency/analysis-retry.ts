/**
 * Retrying a call's AI analysis (its summary and custom dimensions), served under
 * `/proxy/agency/calls` (docs/call-log.md §11). Every route is `agency.supervise`: a supervisor
 * or above, the floor that reads a call's recording, transcript and summary.
 *
 *  - `POST /calls/:id/retry-analysis` → `202` {@link AgencyAnalysisRetryResponse}: one call (a
 *    dialled, inbound or soft-phone call's media leg, by its id), from the call's page. Allowed
 *    when its analysis `failed`, or `expired` on a call that has a recording.
 *  - `GET /calls/analysis-failures?campaign_id=` → {@link AgencyAnalysisFailuresResponse}: how
 *    many of the account's analyses (or one campaign's) a bulk retry would requeue.
 *  - `POST /calls/analysis-failures/retry` {@link AgencyAnalysisBulkRetryRequest} → `202`
 *    {@link AgencyAnalysisBulkRetryResponse}: requeue them, at most
 *    {@link AGENCY_ANALYSIS_RETRY_BULK_MAX} at a time (which first: docs/call-log.md §11).
 *
 * Each also needs the account's `agency_call_analysis` flag and its "Analyse calls" setting
 * (`analyze_calls`), and the server's analysis worker. A retry gives the job a fresh set of
 * attempts but never resets its lifetime count: at the ceiling it is refused (or, in bulk,
 * left out). A retry of a call whose transcript was kept repeats only the summary.
 */

/** How far back the bulk retry reaches: analyses that ended in the last this many days. */
export const AGENCY_ANALYSIS_RETRY_DAYS = 30;

/** The most calls one bulk retry requeues; press it again for the rest. */
export const AGENCY_ANALYSIS_RETRY_BULK_MAX = 2000;

/**
 * Why a retry was refused (the body's `code`):
 *
 *  - `call_not_found` (404): no such call in the caller's account.
 *  - `analysis_not_enabled` (403): the account's `agency_call_analysis` flag is off.
 *  - `capability_disabled` (403, with `capability: 'agency.analytics'`): the account's
 *    "Analyse calls" setting is off, so its calls' analysis is not shown either.
 *  - `analysis_unavailable` (503): this server does not run call analysis (not configured).
 *  - `analysis_not_retryable` (409): the call's analysis did not fail (`analysis_status` says
 *    what it is), or the call was never sent for analysis.
 *  - `analysis_no_recording` (409): it expired and the call has no recording to analyse.
 *  - `analysis_retry_limit_reached` (409): the call's analysis was tried the most times it may be.
 */
export const AGENCY_ANALYSIS_RETRY_ERROR_CODES = [
  'call_not_found',
  'analysis_not_enabled',
  'capability_disabled',
  'analysis_unavailable',
  'analysis_not_retryable',
  'analysis_no_recording',
  'analysis_retry_limit_reached',
] as const;
export type AgencyAnalysisRetryErrorCode = (typeof AGENCY_ANALYSIS_RETRY_ERROR_CODES)[number];

/** `POST /calls/:id/retry-analysis` → 202. The worker picks it up within moments. */
export interface AgencyAnalysisRetryResponse {
  call_id: string;
  /** Always `pending`: the call's page shows "being written" until the worker finishes. */
  analysis_status: 'pending';
}

/** `GET /calls/analysis-failures`. */
export interface AgencyAnalysisFailuresResponse {
  /** The campaign asked about; NULL: the whole account. */
  campaign_id: string | null;
  /**
   * Analyses a bulk retry would requeue now: failed, or expired on a call that has its recording,
   * last changed within {@link days}, not erased, under the lifetime ceiling.
   */
  retryable: number;
  /** {@link AGENCY_ANALYSIS_RETRY_DAYS}. */
  days: number;
}

/** `POST /calls/analysis-failures/retry`. */
export interface AgencyAnalysisBulkRetryRequest {
  /** One campaign's calls; absent or NULL: every call of the account. */
  campaign_id?: string | null;
}

/** `POST /calls/analysis-failures/retry` → 202. */
export interface AgencyAnalysisBulkRetryResponse {
  campaign_id: string | null;
  /** Calls requeued by this request. */
  requeued: number;
  /** Retryable analyses left after it (more than {@link AGENCY_ANALYSIS_RETRY_BULK_MAX}, or new failures). */
  remaining: number;
}
