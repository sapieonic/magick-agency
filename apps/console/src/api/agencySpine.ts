import type { AgencyAttemptCallDetail as WireAttemptCallDetail } from '@magick-agency/contracts/api/agency/attempt-call';
import type { AgencyCallExportFieldsResponse } from '@magick-agency/contracts/api/agency/call-export-fields';
import { API_BASE } from '../config';
import { apiFetch, ApiError } from './client';
import { buildAuthHeaders } from './authHeaders';
import { captureApiError } from './error-analytics';
import { fetchCsvExport, type CsvExport } from './csvExport';
import { trackAgencyRecordingOutcome } from '../analytics/events';
import type { RecordingOutcome, RecordingRedirectBody, WebRtcCallRecord } from '../types/webrtc-call';
import type {
  AgencyAttempt,
  AgencyAttemptFilters,
  AgencyAttemptsListPage,
  AgencyContactDetail,
  AgencyContactFilters,
  AgencyRosterContactsPage,
} from '../types/agency-spine';
import type { AgencyAccountCallsPage, AgencyCallLogPage, AgencyCallLogStatus, AgencyCallLogTypeFilter, AgencyInboundCallLogDetail } from '../types/agency-call-log';

/**
 * The attempt spine, through the server's `/proxy/agency`.
 *
 * The console never reaches the server: every route below is served by
 * the server's `/proxy/agency` routes, behind `agency.supervise`.
 *
 * Every function takes `accountId` and must be given it — see the note in
 * `agencyCampaigns.ts` for what an omitted one produces (a 400 from the server about
 * a header the console never sent, with nothing pointing back here).
 */

const AGENCY_BASE = `${API_BASE}/proxy/agency`;

/**
 * Filters → query string.
 *
 * Multi-value filters are sent as REPEATED params rather than a comma-joined
 * string, because that is the form the server accepts and the one
 * `agencyStats.ts` also sends — one convention across the two spines.
 *
 * **It does not make a comma inside a value survive**, which an earlier version
 * of this comment claimed. The server's `forwardAllowedQuery` joins a repeated
 * param's values with a comma and the server's `multiParam` splits on one, so a
 * disposition code containing a comma reaches the server as two codes, matches no row,
 * and returns an empty list. That is a platform limitation of the filter
 * encoding; changing it is a dialer-runtime-then-server change, not a change here.
 *
 * A blank value is dropped: `?phone=` is what a cleared search box posts, and
 * sending it would make an empty box look like a filter matching nothing.
 *
 * Exported for the other `/proxy/agency` list reads that share the convention
 * (`agencyAssignment.ts`'s agent contact list), so there is one encoder.
 */
export function toQuery(
  filters: Record<string, string | string[] | undefined>,
  extra: Record<string, string> = {},
): string {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) if (item !== '') qs.append(key, item);
    } else if (value !== '') {
      qs.set(key, value);
    }
  }
  for (const [key, value] of Object.entries(extra)) qs.set(key, value);
  const query = qs.toString();
  return query ? `?${query}` : '';
}

/**
 * Paging and the opt-in total. `includeTotal` asks the server to count every row the filters
 * match (`?include_total=1` → `total` on the page): the list's own predicate, so the number
 * shown is the number listed. Asked on the first page only; later pages keep it.
 */
export interface SpineListOptions {
  cursor?: string;
  limit?: number;
  includeTotal?: boolean;
}

function listExtra(options: SpineListOptions): Record<string, string> {
  const extra: Record<string, string> = {};
  if (options.cursor) extra['cursor'] = options.cursor;
  if (options.limit !== undefined) extra['limit'] = String(options.limit);
  if (options.includeTotal) extra['include_total'] = '1';
  return extra;
}

export async function getCampaignAttempts(
  campaignId: string,
  filters: AgencyAttemptFilters,
  options: SpineListOptions = {},
  tenantId?: string,
  accountId?: string,
): Promise<AgencyAttemptsListPage> {
  return apiFetch<AgencyAttemptsListPage>(
    `${AGENCY_BASE}/campaigns/${campaignId}/attempts${toQuery({ ...filters }, listExtra(options))}`,
    {},
    tenantId,
    accountId,
  );
}

/** The Call log's paging: the chip that is on, and the opt-in chip counts. */
export interface CallLogListOptions {
  cursor?: string;
  limit?: number;
  /** The chip: one type, or `all` (sent as no `type` at all). */
  type?: AgencyCallLogTypeFilter;
  /** The soft-phone status filter: soft-phone calls in that status, and no dialler call. */
  status?: AgencyCallLogStatus | null;
  /**
   * Ask for `counts`: how many calls of each type the filters match, across every page and
   * whatever chip is on (`?include_counts=1`). Asked on the first page only; later pages keep it.
   */
  includeCounts?: boolean;
}

/** The Call log's paging options as query params. */
function callLogExtra(options: CallLogListOptions): Record<string, string> {
  const extra: Record<string, string> = {};
  if (options.cursor) extra['cursor'] = options.cursor;
  if (options.limit !== undefined) extra['limit'] = String(options.limit);
  if (options.type && options.type !== 'all') extra['type'] = options.type;
  if (options.status) extra['status'] = options.status;
  if (options.includeCounts) extra['include_counts'] = '1';
  return extra;
}

/**
 * The account's All calls (`docs/call-log.md` §7): every call of the account, of the three
 * types, newest first; the Call log's filters and chips, plus `campaign` (a campaign's id, or
 * `none` for the calls filed under no campaign).
 */
export async function getAccountCalls(
  filters: AgencyAttemptFilters,
  options: CallLogListOptions & { campaign?: string | null } = {},
  tenantId?: string,
  accountId?: string,
): Promise<AgencyAccountCallsPage> {
  const extra = callLogExtra(options);
  if (options.campaign) extra['campaign_id'] = options.campaign;
  return apiFetch<AgencyAccountCallsPage>(`${AGENCY_BASE}/calls${toQuery({ ...filters }, extra)}`, {}, tenantId, accountId);
}

/**
 * The campaign's Call log (CL11, `docs/call-log.md`): every call on the campaign, whatever
 * placed it, newest first on one keyset; each row says its `type`. The attempt list's filters.
 */
export async function getCampaignCallLog(
  campaignId: string,
  filters: AgencyAttemptFilters,
  options: CallLogListOptions = {},
  tenantId?: string,
  accountId?: string,
): Promise<AgencyCallLogPage> {
  return apiFetch<AgencyCallLogPage>(
    `${AGENCY_BASE}/campaigns/${campaignId}/call-log${toQuery({ ...filters }, callLogExtra(options))}`,
    {},
    tenantId,
    accountId,
  );
}

export async function getCampaignContacts(
  campaignId: string,
  filters: AgencyContactFilters,
  options: SpineListOptions = {},
  tenantId?: string,
  accountId?: string,
): Promise<AgencyRosterContactsPage> {
  return apiFetch<AgencyRosterContactsPage>(
    `${AGENCY_BASE}/campaigns/${campaignId}/contacts${toQuery({ ...filters }, listExtra(options))}`,
    {},
    tenantId,
    accountId,
  );
}

/** One contact, with its uploaded CSV columns. The only call that returns `context`. */
export async function getCampaignContact(
  campaignId: string,
  contactId: string,
  tenantId?: string,
  accountId?: string,
): Promise<AgencyContactDetail> {
  return apiFetch<AgencyContactDetail>(
    `${AGENCY_BASE}/campaigns/${campaignId}/contacts/${contactId}`,
    {},
    tenantId,
    accountId,
  );
}

/**
 * Why the call is or is not here. The server's own vocabulary, forwarded through
 * the server untouched.
 *
 * The distinction between the last two is not cosmetic. The attempt→call link is
 * deliberately un-FK'd and both sides purge on independent retention windows, so
 * an attempt routinely outlives its call — and "we never dialled this number" is a
 * different answer to a compliance question than "we dialled it and the recording
 * has aged out". Collapsing them into one empty state would make the spine unable
 * to give either.
 */
export type AgencyCallAvailability = 'available' | 'purged' | 'never_placed';

/** One attempt, plus its call when the call still exists. */
export interface AgencyAttemptCallDetail {
  attempt: AgencyAttempt;
  /** Null whenever `call_availability` is not `available`. */
  call: WebRtcCallRecord | null;
  call_availability: AgencyCallAvailability;
  /**
   * Who listened to the call live (`docs/listening.md` LS13), earliest first. Optional: a server
   * without listening answers the detail alone, and the page then shows no "Listened to by".
   */
  listen_sessions?: WireAttemptCallDetail['listen_sessions'];
  /**
   * The call's talking style reading (`docs/talking-style.md` §8.6): absent with the flag off or for
   * a reader who cannot supervise (no panel), null for a call with no reading.
   */
  style?: WireAttemptCallDetail['style'];
}

/**
 * One attempt and its call — the agency's own call detail.
 *
 * **This is the endpoint that did not exist**, and whose absence is why the
 * agency workspace linked attempt rows out of it into the old `/app` zone. It
 * is keyed on campaign + attempt rather than on a call id because the attempt is
 * what the reader clicked, it is campaign-scoped so the server can prove ownership from
 * the path, and it outlives the call.
 *
 * A purged call is a **200 with a marker, never a 404** — the server forwards the dialer runtime's
 * `call_availability` unchanged. Callers must render the shell, not an error.
 */
export async function getAgencyAttemptCall(
  campaignId: string,
  attemptId: string,
  tenantId?: string,
  accountId?: string,
): Promise<AgencyAttemptCallDetail> {
  return apiFetch<AgencyAttemptCallDetail>(
    `${AGENCY_BASE}/campaigns/${campaignId}/attempts/${attemptId}`,
    {},
    tenantId,
    accountId,
  );
}

/**
 * Why a recording is not playable, from the refusal the platform actually sent.
 *
 * This function used to be `if (!res.ok) return null`, and that single `null` was
 * the consumer of a lot of deliberate work on the tiers below it. The server emits
 * `call_purged`, `call_never_placed` and `no_recording` as distinct codes; the server
 * carries four allow-list entries in `error-mask.middleware.ts` to stop its error
 * mask rewriting them into "contact support and quote this request id", and the
 * comment on those entries says why in as many words: *"A supervisor asking why
 * they cannot hear a call from eight months ago would be told the platform is
 * broken."* Collapsing all of it into "Recording not available." threw that away.
 *
 * The mapping, by status:
 *  - **403** — the tenant does not hold `agency.recording`. The server refuses the
 *    route before it calls the server, so there is no code to read.
 *  - **404 `call_purged` / `call_never_placed`** — the call row aged out of
 *    retention (the attempt is un-FK'd on purpose and outlives it), or there was never a call to record.
 *  - **404, anything else** — the call is there and carries no recording. The server's
 *    `no_recording` code comes from its recording-URL route, which the server does
 *    not proxy; the streaming route answers a bare `{ error, message }` with no
 *    code, so the mask rewrites the message and the STATUS is all that survives.
 *    Both mean the same thing to a reader, so both land here.
 *  - **anything else (5xx, 502)** — we could not reach the carrier that stores
 *    it. The server answers 502 for an unresolvable credential or a provider fetch
 *    failure; that is not "the recording is gone" and must not read as it.
 */
export async function recordingRefusal(res: Response): Promise<RecordingOutcome> {
  if (res.status === 403) return { status: 'forbidden' };
  if (res.status === 404) {
    let code: unknown;
    try {
      code = ((await res.json()) as { code?: unknown } | null)?.code;
    } catch {
      // A masked or empty body — the status is still the answer below.
    }
    return code === 'call_purged' || code === 'call_never_placed'
      ? { status: 'purged' }
      : { status: 'not_recorded' };
  }
  return { status: 'unreachable' };
}

/**
 * The `Accept` every recording fetch sends. Naming JSON first asks the server, for a call on a
 * tenant's own account on a carrier whose recordings are public (docs/carriers.md CR12), for the
 * carrier's URL as `{ redirect_url }` rather than a redirect this `fetch` could not follow (the
 * carrier sends no CORS headers). Any other recording answers with its audio, as before.
 */
export const RECORDING_FETCH_ACCEPT = 'application/json, audio/*;q=0.9, */*;q=0.1';

/**
 * A recording route's 2xx, as something to play: the carrier's own URL when the server pointed
 * at it (`RecordingRedirectBody`; played by the `<audio>` directly, no blob made, so revoking it
 * as an object URL does nothing), else a blob URL of the bytes. Tracks the outcome as the
 * fetchers always have. A JSON answer with no https `redirect_url` is one we cannot play:
 * `unreachable`, never a blob of the JSON.
 */
export async function readyRecording(res: Response): Promise<RecordingOutcome> {
  if (res.headers.get('content-type')?.includes('application/json')) {
    let redirectUrl: unknown;
    try {
      redirectUrl = ((await res.json()) as Partial<RecordingRedirectBody> | null)?.redirect_url;
    } catch {
      // Not the body we know: nothing to play.
    }
    if (typeof redirectUrl === 'string' && /^https:\/\//i.test(redirectUrl)) {
      trackAgencyRecordingOutcome({ status: 'ok' });
      return { status: 'ready', url: redirectUrl, mimeType: null };
    }
    trackAgencyRecordingOutcome({ status: 'unreachable' });
    return { status: 'unreachable' };
  }
  const blob = await res.blob();
  const mimeType = res.headers.get('content-type') ?? blob.type ?? null;
  trackAgencyRecordingOutcome({ status: 'ok' });
  return { status: 'ready', url: URL.createObjectURL(blob), mimeType };
}

/**
 * The attempt's recording as a blob URL, for playback in an `<audio>`.
 *
 * Keyed on the attempt, not the call: the recording is served by the attempt's own
 * route.
 *
 * NOTE: the CALLER owns the object URL on a `ready` outcome and must revoke it. A call on a
 * tenant's own account on a carrier whose recordings are public comes back as the carrier's URL
 * instead ({@link readyRecording}); revoking that is harmless.
 */
export async function fetchAgencyAttemptRecordingBlobUrl(
  campaignId: string,
  attemptId: string,
  tenantId: string,
  accountId?: string,
): Promise<RecordingOutcome> {
  const url = `${AGENCY_BASE}/campaigns/${campaignId}/attempts/${attemptId}/recording`;
  const headers = await buildAuthHeaders(tenantId, accountId);

  const res = await fetch(url, { headers: { ...headers, Accept: RECORDING_FETCH_ACCEPT } });
  if (!res.ok) {
    captureApiError(url, res);
    const outcome = await recordingRefusal(res);
    // `recordingRefusal` never actually returns `ready` (that only happens on
    // the `res.ok` branch below), but its declared type is the full
    // `RecordingOutcome` union — narrow at runtime so this satisfies
    // `trackAgencyRecordingOutcome`'s failure-only status union.
    if (outcome.status !== 'ready') {
      trackAgencyRecordingOutcome({ status: outcome.status });
    }
    return outcome;
  }
  return readyRecording(res);
}

/**
 * One inbound call of a campaign, for its Call page (`docs/call-log.md`): the Call log's row, the
 * caller's path, and the media leg in the attempt detail's envelope. `agency.supervise`.
 */
export async function getInboundCallLogDetail(
  campaignId: string,
  callId: string,
  tenantId?: string,
  accountId?: string,
): Promise<AgencyInboundCallLogDetail> {
  return apiFetch<AgencyInboundCallLogDetail>(
    `${AGENCY_BASE}/campaigns/${campaignId}/call-log/inbound/${callId}`,
    {},
    tenantId,
    accountId,
  );
}

/** An inbound call's recording, fetched with the caller's token and played as a blob URL, as an attempt's is. */
export async function fetchInboundCallRecordingBlobUrl(
  campaignId: string,
  callId: string,
  tenantId: string,
  accountId?: string,
): Promise<RecordingOutcome> {
  const url = `${AGENCY_BASE}/campaigns/${campaignId}/call-log/inbound/${callId}/recording`;
  const headers = await buildAuthHeaders(tenantId, accountId);
  const res = await fetch(url, { headers: { ...headers, Accept: RECORDING_FETCH_ACCEPT } });
  if (!res.ok) {
    captureApiError(url, res);
    const outcome = await recordingRefusal(res);
    if (outcome.status !== 'ready') trackAgencyRecordingOutcome({ status: outcome.status });
    return outcome;
  }
  return readyRecording(res);
}

export type SpineCsvDownload = CsvExport;

/**
 * Download the filtered set as CSV.
 *
 * Fetched as a blob rather than linked, because the endpoint needs the auth and
 * tenant headers an `<a href>` cannot carry.
 *
 * **The truncation is the normal case, not an edge case.** A campaign can hold a
 * million contacts and the export ceiling is 50,000, so an unfiltered export of
 * a large campaign stops early by design — the caller must surface that rather
 * than hand over a file the operator will read as complete.
 */
export async function downloadSpineCsv(
  campaignId: string,
  kind: 'attempts' | 'contacts',
  filters: Record<string, string | string[] | undefined>,
  tenantId?: string,
  accountId?: string,
): Promise<SpineCsvDownload> {
  return fetchCsvExport(`${AGENCY_BASE}/campaigns/${campaignId}/${kind}.csv${toQuery(filters)}`, tenantId, accountId);
}

/**
 * Export with fields (`docs/call-log.md` §10): what can be added to the campaign call export of
 * the calls `query` matches. `query` is the export's own (`callLogExportQuery`), so the list is
 * of exactly the calls the file holds. `agency.supervise`.
 */
export async function getCallExportFields(
  campaignId: string,
  query: Record<string, string | string[] | undefined>,
  tenantId?: string,
  accountId?: string,
): Promise<AgencyCallExportFieldsResponse> {
  return apiFetch<AgencyCallExportFieldsResponse>(
    `${AGENCY_BASE}/campaigns/${campaignId}/call-log/export-fields${toQuery(query)}`,
    {},
    tenantId,
    accountId,
  );
}
