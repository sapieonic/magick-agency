/**
 * Campaign-builder types — the wire shapes the public API layer serves under
 * `/proxy/agency/{campaigns,ingest}`.
 *
 * They are deliberately NOT re-derived from a design sketch of four counters
 * that sum to the row count: the implementation does not work that way (see
 * `utils/agencyIngestSummary.ts`). Where the two disagree the wire wins, because
 * the wire is what the operator's numbers come from.
 */

import type * as Core from '../../agency';
import type { AgencyAgentState, AgencyBreakReason, AgencyContextDisplay, AgencyDisposition } from './agency';
import type { AgencyRetrySelector } from './agency-spine';
import type { AgencyCampaignTemplateSource } from './campaign-templates';
import type {
  AgencyAgentVisibility,
  AgencyAgentScript,
  AgencyAssignmentMode,
  AgencyCallbackFallback,
  AgencyAutoDispositionOutcome,
  AgencyDiallingMode,
  AgencyNoAgentAction,
  AgencyOnUnstaff,
  AgencyOutcomeDispositions,
  AgencyPhoneDisplay,
} from '../../agency';
// Identical in the dialer contract, so re-exported rather than copied (`CONTRACT-DIFF.md` §3).
import type {
  AgencyAgentLiveState,
  AgencyAgentsByState,
  AgencyCampaignActor,
  AgencyCampaignConcurrency,
  AgencyCampaignStatus,
  AgencyPredictiveStats,
  AgencyPredictiveToday,
  AgencyRetryPreview,
  AgencyStall,
  AgencyStallCode,
} from '../../agency';

export type {
  AgencyAgentLiveState,
  AgencyAgentsByState,
  AgencyCampaignActor,
  AgencyCampaignConcurrency,
  AgencyCampaignStatus,
  AgencyPredictiveStats,
  AgencyPredictiveToday,
  AgencyRetryPreview,
  AgencyStall,
  AgencyStallCode,
};
// The campaign config defaults the server applies and the console previews, one
// declaration for both (`../../agency/campaign-defaults.ts`), and the outcomes a campaign
// may map to an automatic disposition (`../../agency/outcome-dispositions.ts`).
export type { AgencyAutoDispositionOutcome, AgencyOutcomeDispositions };
export {
  AGENCY_AUTO_DISPOSITION_OUTCOMES,
  AGENCY_COLLECTIONS_STARTER_CATALOG,
  AGENCY_DEFAULT_DISPOSITION_CATALOG,
  AGENCY_DEFAULT_DISPOSITION_RETRY,
  AGENCY_DEFAULT_OUR_FAULT_REDIAL_DELAY_MINUTES,
  AGENCY_OUR_FAULT_REDIAL_BOUND,
  AGENCY_OUR_FAULT_RETRY_DEFAULT,
} from '../../agency';

/**
 * Agent station (BE-2, AS6): the bounds of a campaign's `daily_target_calls`, a whole number of
 * connected calls (conversations) per agent per day. The write refuses anything else; the column's
 * CHECK holds the same bounds (0056).
 */
export const AGENCY_DAILY_TARGET_CALLS_MIN = 1;
export const AGENCY_DAILY_TARGET_CALLS_MAX = 2000;

/** Roster ingest lifecycle. `pending` → `running` → terminal. */
export type AgencyIngestJobStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';

/**
 * Why one row was not ingested.
 *
 * `duplicate_phone`, `duplicate_key` and `dnc_suppressed` are **breakdowns of
 * `rejected`**, not separate outcomes — see `AgencyIngestJob` below.
 * `duplicate_key` is a repeat of the operator's chosen duplicate key, one column or
 * several (`AgencyIngestRequest.dedupe_columns`); `duplicate_phone` a repeat of the number.
 */
export type AgencyIngestReasonCode =
  | 'missing_phone_value'
  | 'invalid_phone'
  | 'duplicate_phone'
  | 'duplicate_key'
  | 'ragged_row'
  | 'value_too_large'
  | 'row_too_large'
  | 'dnc_suppressed'
  /** SEC14, SEC15: a number in a country the organisation may not call, or in a blocked range. */
  | 'destination_not_allowed';

/**
 * Why a row was skipped rather than rejected (IM3): nothing is wrong with it, the
 * campaign already holds it (its duplicate key, or an exact copy). Counted in
 * `AgencyIngestJob.skipped`, never in `rejected`; nothing about the existing contact changes.
 */
export type AgencyIngestSkipCode = 'already_in_campaign';

/**
 * The widest Do Not Call entry that suppressed a rejected row (IM5): the whole
 * organisation (`tenant`), the account, or the campaign. `unknown` when the list said
 * "suppressed" but its scope could not be read back.
 */
export type AgencyIngestDncScope = 'tenant' | 'account' | 'campaign' | 'unknown';

/** One rejected row as the review screen shows it (`AgencyIngestJob.rejected_sample`). */
export interface AgencyIngestRowSample {
  /** The row number the supervisor sees: the spreadsheet row of an Excel upload, the line a spreadsheet app shows for a CSV (IM8). */
  row_number: number;
  /** The column the reason is about, or null for a whole-row problem. */
  column: string | null;
  /** The phone cell as the file has it (cut at 80 characters). */
  raw_value: string;
  reason_code: AgencyIngestReasonCode | string;
  /** Plain words, saying how to fix the row. */
  reason: string;
}

/** How long a finished check may be imported from (`POST …/ingest/jobs/:id/import`). */
export const AGENCY_INGEST_CHECK_VALID_HOURS = 24;

/** Why the whole file was unusable. Nothing is ingested. */
export type AgencyIngestFailureCode =
  | 'malformed_csv'
  | 'phone_column_missing'
  | 'timezone_column_missing'
  | 'dedupe_column_missing'
  | 'too_many_columns'
  | 'too_many_rows'
  | 'unsupported_encoding'
  | 'dnc_unavailable';

/** `GET /proxy/agency/ingest/limits` — served from public API layer's constants. */
export interface AgencyIngestLimits {
  max_rows: number;
  max_columns: number;
  max_cell_bytes: number;
  max_file_bytes: number;
}

/**
 * The sheet an Excel upload was read from (IM8). Only the first sheet is read;
 * the screen names the others so a supervisor whose customers are on another
 * sheet sees that before checking.
 */
export interface AgencyUploadSheet {
  /** The name of the sheet that was read: the workbook's first visible worksheet, in tab order. */
  name: string;
  /**
   * The workbook's other visible worksheets, in tab order (hidden and chart sheets are not
   * named). None of them was read. At most the first 255, each cut to 31 characters (Excel's
   * own limit on a sheet name).
   */
  other_sheet_names: string[];
  /** How many other visible worksheets there are: `other_sheet_names.length` unless the list was cut at 255. */
  other_sheet_count: number;
}

/**
 * The `code` of an upload refusal (`POST /proxy/agency/ingest/upload`, IM8). The body is
 * `{ error, code, message }`, `message` in plain words for the supervisor.
 * - 400 `workbook_unsupported` (an old `.xls` or a password-protected workbook),
 *   `not_a_workbook`, `workbook_unreadable`, `workbook_no_sheet` (no visible worksheet),
 *   `cell_too_long`; and for any file, `no_file` (the form carried none), `upload_malformed`
 *   (the body was cut off or is not a multipart form), `upload_stopped` (the client went
 *   away before the upload finished).
 * - 413 `file_too_large`: the file, or the CSV an Excel file becomes, is over the size limit.
 * - 422 `too_many_rows`, `too_many_columns` (the ingest's own limits, checked at upload for an
 *   Excel file), `workbook_too_slow`, `workbook_too_complex` (the reader's heap cap, or one of
 *   its caps on work: shared strings, cells, a part that expands too far).
 * - 429 `workbook_busy`, `upload_rate_limited` and `uploads_busy` (the tenant already has its
 *   uploads in flight, docs/security.md SEC88), with `retry_after_seconds` and `Retry-After`.
 * - 503 `server_restarting`, `upload_storage_slow` and `server_busy` (the server's uploads in
 *   flight, SEC88), with `retry_after_seconds` and `Retry-After`.
 */
export type AgencyUploadRefusalCode =
  | 'workbook_unsupported'
  | 'not_a_workbook'
  | 'workbook_unreadable'
  | 'workbook_no_sheet'
  | 'cell_too_long'
  | 'no_file'
  | 'upload_malformed'
  | 'upload_stopped'
  | 'file_too_large'
  | 'too_many_rows'
  | 'too_many_columns'
  | 'workbook_too_slow'
  | 'workbook_too_complex'
  | 'workbook_busy'
  | 'upload_rate_limited'
  | 'server_restarting'
  | 'upload_storage_slow'
  | 'uploads_busy'
  | 'server_busy';

/** `POST /proxy/agency/ingest/upload`. Refusals: `AgencyUploadRefusalCode`. */
export interface AgencyUploadResponse {
  s3_key: string;
  /** The name the supervisor's file had, `.xlsx` included for an Excel upload. */
  file_name: string;
  /** Size of the file as uploaded (the workbook, for an Excel upload). */
  file_size_bytes: number;
  /** What was uploaded. An Excel upload is stored as CSV, so every later step reads it the same way. */
  format: 'csv' | 'xlsx';
  /** Present for an Excel upload only. */
  sheet?: AgencyUploadSheet;
}

/** One column's profile from `POST /proxy/agency/ingest/analyze`. */
export interface AgencyColumnStat {
  /** Header text, de-duplicated exactly as the ingest will write it. */
  name: string;
  index: number;
  /** Up to three non-empty sample values, in file order. */
  samples: string[];
  non_empty: number;
  /** Proportion of NON-EMPTY sampled values that parse to E.164, 0..1. */
  phone_score: number;
  /**
   * Distinct NON-EMPTY sampled values, compared as the duplicate check compares
   * them (trimmed, case-insensitive). `distinct / non_empty` is how unique the
   * column is in the sample: the operator's evidence for which column to dedupe on.
   */
  distinct: number;
  /**
   * Distinct normalised E.164 numbers among the sampled values that parse as one
   * (the `phone_score` numerator). The phone dedupe compares numbers, not text, so
   * this is how unique the column is as a phone column.
   */
  distinct_phones: number;
}

export interface AgencyColumnAnalysis {
  headers: string[];
  columns: AgencyColumnStat[];
  rows_sampled: number;
  truncated: boolean;
  /** Withheld (null) when two columns are too close to call. Never auto-applied. */
  suggested_phone_column: string | null;
  phone_column_ambiguous: boolean;
  phone_column_candidates: string[];
}

/**
 * The most columns one duplicate key may combine (`AgencyIngestRequest.dedupe_columns`).
 * The server's request schema and the console's mapping screen both read it.
 */
export const AGENCY_MAX_DEDUPE_COLUMNS = 3;

/**
 * A duplicate key's columns as one name: `Loan No + Branch`. The one place the
 * separator is chosen: the ingest writes it into a `duplicate_key` rejection's
 * `column` (and so the rejected-rows export), Insights readiness into its detail,
 * and the console into its notes and summaries. `null` for no key (the phone
 * dedupe, or none).
 */
export function dedupeKeyName(columns: readonly string[]): string | null {
  return columns.length > 0 ? columns.join(' + ') : null;
}

/** `POST /proxy/agency/ingest/jobs` request. */
export interface AgencyIngestRequest {
  s3_key: string;
  file_name: string;
  phone_column: string;
  timezone_column?: string;
  ignore_columns?: string[];
  default_country_code?: string;
  /**
   * `false` keeps every row (no duplicate check). Ignored when `dedupe_columns` is
   * set. Omitted means `true`: dedupe on the normalised phone number.
   */
  dedupe_phones?: boolean;
  /**
   * The headers (as `AgencyColumnAnalysis.headers` names them) that together mark
   * a duplicate row: one column (a loan number) or a combination of up to
   * {@link AGENCY_MAX_DEDUPE_COLUMNS} (loan number + branch). A later row is a
   * duplicate only when EVERY key matches an earlier accepted row's, so adding a
   * column can only drop fewer rows, never more.
   *
   * Each value is compared trimmed and case-insensitive; the phone column, when
   * named, by its normalised number. A row with ANY key blank is never a
   * duplicate: it is kept, unchecked. Naming only the phone column is the phone
   * dedupe. Names must be distinct (case-insensitive), must not be ignored
   * columns, and are not combinable with `dedupe_phones: false` (400 each).
   * Omitted: `dedupe_phones` decides.
   */
  dedupe_columns?: string[];
  /**
   * The single-column form, from before `dedupe_columns`: `dedupe_column: 'X'` is
   * `dedupe_columns: ['X']`. Not combinable with `dedupe_columns` (400).
   * @deprecated Send `dedupe_columns`.
   */
  dedupe_column?: string;
  campaign_id?: string;
  dry_run?: boolean;
}

export interface AgencyIngestStartResponse {
  job_id: string;
  status: AgencyIngestJobStatus;
  /** The semantics the server applied (`append` unless a replace was asked for). */
  mode?: 'append' | 'replace';
}

/**
 * `POST /proxy/agency/ingest/jobs/:id/import` (IM2): import the file a finished check
 * validated, with the check's own column mapping. Body: `{ campaign_id? }`, required
 * only when the check named no campaign. 202 started; 200 with `already_started: true`
 * when an import holds this check (pending, running or completed: that import's id). A
 * failed or cancelled import lets its check go: importing it again starts a new import
 * while the check is valid. Refusals carry a `code`: 409 `not_a_check` /
 * `check_not_finished` / `check_failed` / `import_in_progress` /
 * `check_imported_elsewhere` (held by an import the caller cannot see) /
 * `check_import_unavailable` (the server's database lacks 0042's `check_job_id`), 410
 * `check_expired`, 404 for a job the caller cannot see.
 */
export interface AgencyIngestImportResponse extends AgencyIngestStartResponse {
  check_job_id: string;
  already_started: boolean;
}

/** The `code` of an import refusal (`POST …/ingest/jobs` and `…/ingest/jobs/:id/import`). */
export type AgencyIngestImportRefusalCode =
  | 'not_a_check'
  | 'check_not_finished'
  | 'check_failed'
  | 'check_expired'
  | 'import_in_progress'
  | 'check_imported_elsewhere'
  | 'check_import_unavailable';

/**
 * `GET /proxy/agency/ingest/jobs/:id`.
 *
 * **The counter contract, restated because it is the whole point of the summary
 * screen:** `accepted + skipped + rejected = rows_read`, exactly (IM3; `skipped` is 0
 * on a job that skipped nothing, so the older `accepted + rejected = rows_read` still
 * holds for it). `duplicates` — and the `dnc_suppressed` entry in `rejected_by_reason`
 * — are breakdowns *of* `rejected`, never a further addend.
 *
 * A check (`dry_run`) reports what its import would do against the roster as it
 * stood: `accepted` is "ready to import", `skipped` "already in this campaign".
 */
export interface AgencyIngestJob {
  job_id: string;
  campaign_id: string | null;
  status: AgencyIngestJobStatus;
  dry_run: boolean;
  file_name: string;
  /**
   * The request's duplicate key, so the summary can name it: the
   * `dedupe_columns` (or the deprecated `dedupe_column`) it was started with, in
   * the operator's order. Empty: the phone number, or no check (`dedupe_phones`).
   */
  dedupe_columns: string[];
  /** Byte-based; null when the file size is unknown. 100 only when terminal. */
  progress_pct: number | null;
  rows_read: number;
  accepted: number;
  rejected: number;
  /** Rows the campaign already held: skipped, not rejected, and not changed (IM3). */
  skipped: number;
  duplicates: number;
  rejected_by_reason: Partial<Record<AgencyIngestReasonCode, number>>;
  /** The Do Not Call rejections by the widest scope that suppressed them (IM5). */
  dnc_by_scope: Partial<Record<AgencyIngestDncScope, number>>;
  /** The first rejected rows in file order (at most 20), for the review screen (IM2). */
  rejected_sample: AgencyIngestRowSample[];
  has_skipped_export: boolean;
  skipped_row_count: number;
  skipped_truncated: boolean;
  /** On an import: the check it was started from, or null. */
  check_job_id: string | null;
  /**
   * On a check: the import that holds it (pending, running or completed), or null (a
   * second tab finds it here). Null again after that import failed or was cancelled.
   */
  import_job_id: string | null;
  /** On a finished check: until when it may be imported; null otherwise. */
  check_expires_at: string | null;
  /**
   * Rows the dialer runtime's roster **refused on arrival** because it already held them.
   *
   * **Independent of `accepted`/`rejected` above, and deliberately not an
   * addend.** Those two count what the public API layer decided to *send*; this counts what
   * the dialer runtime would not take. They cannot be reconciled against each other, and the
   * summary must not try — the whole value of the number is that it
   * exposes the disagreement.
   *
   * **A floor, not a total.** The public API layer's own report: the dialer runtime's replay path answers
   * `rejected_duplicate_rows: 0` for a chunk whose original response was lost in
   * transit and retried, so this can UNDERCOUNT. It never overcounts, so a
   * non-zero value is always real.
   */
  core_rejected_duplicate_rows: number;
  /**
   * Capped sample (20) of the colliding source row numbers.
   *
   * **Skewed to the earliest chunks, not a spread across the file** — the dialer runtime caps
   * each chunk at 20 and the public API layer stops accepting once the same cap is reached, so
   * on a heavily-colliding re-upload chunk 0 alone typically fills it. Examples,
   * never a representative sample.
   */
  core_duplicate_source_rows: number[];
  chunks_sent: number;
  headers: string[] | null;
  context_columns: string[] | null;
  has_rejected_export: boolean;
  rejected_row_count: number;
  rejected_truncated: boolean;
  error_code: AgencyIngestFailureCode | string | null;
  error_message: string | null;
  /** Who ran the import: the uploader's user id. Null on a job created without one. */
  created_by: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

// ─── Campaign config ──────────────────────────────────────────

/** One entry of the campaign's disposition catalog: the dialer's {@link AgencyDisposition}. */
export type AgencyDispositionEntry = AgencyDisposition;

/** A disposition's retry rule, as the dialer declares it inline on {@link AgencyDisposition}. */
export type AgencyRetryRule = NonNullable<AgencyDisposition['retry']>;

/**
 * Outcomes the retry policy may be keyed by.
 *
 * **Not an identical mirror of the public API layer's validator** (`RETRY_POLICY_OUTCOMES`,
 * in `agency-campaign-config.ts`) — one deliberate asymmetry:
 *
 * `invalid` is listed here and REFUSED by the public API layer
 * (`SUPPRESSED_BEFORE_POLICY_OUTCOMES`). The dialer runtime's `resolveRetryDecision`
 * suppresses that outcome before any policy is ever consulted, so a rule on it
 * can never fire — which is exactly why it stays in the union and in
 * `agencyCampaignConfigForm.FIXED_ZERO_OUTCOMES` rather than being deleted:
 * the row is rendered as a static "Fixed at 0" with a reason, because
 * hiding it invites the operator to assume it retries.
 * `agencyCampaignConfigForm`'s `NEVER_SENT_RETRY_OUTCOMES` strips the key on
 * the way out, so the fixed-zero row this union allows to exist can never
 * actually reach the public API layer.
 *
 * Everything else — including `agent_disconnected` and `orphaned` — matches
 * the public API layer's validator exactly. Both are in the public API layer's `RETRY_POLICY_OUTCOMES` and the dialer runtime's
 * `DEFAULT_RETRY_POLICY` in `retry-policy.ts`, so this union must carry them. Both are genuinely produced — an agent's dropped
 * station socket (`agent_disconnected`) and an attempt whose owning replica died
 * holding it (`orphaned`) — and both are OUR fault, not the customer's, which is
 * why the form labels them that way.
 *
 * `canceled` is the third our-fault key, added after the 2026-09-08 pilot, and
 * it arrived the same way: the dialer runtime classifying it, the dialer runtime's `DEFAULT_RETRY_POLICY`
 * carrying it, the public API layer's `RETRY_POLICY_OUTCOMES` accepting it. A dial we stopped
 * before anyone picked up is emphatically not the customer's failure to answer,
 * so the dialer runtime charges it to the same `our_fault_attempts` ledger as
 * `agent_disconnected`'s pre-bridge half — which is what makes a rule keyed here
 * read (`resolveOurFaultRedial` takes the configured cap and delay) and why the
 * form treats it as an our-fault row.
 *
 * `machine` is the customer's own row, like `no_answer`: answering-machine detection settles a
 * dial a machine answered as `machine` (docs/predictive.md stage 8), charged to `attempt_count`
 * and routed by this key or the server's default (`DEFAULT_RETRY_POLICY.machine`). On a campaign
 * with detection off nothing produces it, so its rule is read only once detection is on.
 */
export type AgencyRetryOutcome =
  | 'no_answer'
  | 'busy'
  | 'unreachable'
  | 'failed'
  | 'abandoned'
  | 'invalid'
  | 'connected'
  | 'agent_disconnected'
  | 'orphaned'
  | 'canceled'
  | 'machine';

export type AgencyRetryPolicy = Partial<Record<AgencyRetryOutcome, AgencyRetryRule>>;

/** The campaign as the dialer runtime stores it, as far as the builder is concerned. */

// ─── The health strip's diagnoses ─────────────────────────────────────
//
// The public API layer proxies the stats payload byte-for-byte, so the frozen
// contract in `../../agency` is the authority for every name and type below; a
// rename there and not here is an `undefined` this file vouches for.

/**
 * ─── THE AGENT FLOOR ─────────────────────────────────────────────────
 *
 * The per-agent roster is part of the stats payload. A console that declared only
 * `agents_live` would throw the roster away on every poll — the strip could say
 * "5 on break" and nobody could see WHO.
 */

/**
 * One agent on the supervisor's floor.
 *
 * Three fields carry meaning that is easy to get wrong, and each wrong reading
 * produces a floor that is confidently false about a person a supervisor is
 * about to act on:
 *
 * 1. **`agent_name: null` is "the public API layer could not resolve this person"** — a
 *    deleted user, or an id from outside this tenant. The public API layer deliberately sends
 *    `null` rather than a placeholder so the console can choose. The choice is
 *    a shortened `agent_user_id` (see `agentDisplayName`): never blank, and
 *    never the word "Unknown", which is indistinguishable from a real name.
 *
 * 2. **`connected: null` is "could not determine", NOT "disconnected".** The dialer runtime
 *    resolves it from Redis and degrades to `null` on a fault. Same reasoning
 *    as `concurrency_in_use`, which this page already renders as "No data": a
 *    degraded read must never manufacture "this agent has dropped" on a screen
 *    whose purpose is to decide who to chase.
 *
 * 3. **`session_id` is not `agent_user_id`.** A session is one shift on one
 *    campaign; the user id is the person. Every supervisor control is addressed
 *    to the SESSION; identity resolution uses the USER.
 */
export interface AgencySupervisorAgent extends Core.AgencySupervisorAgent {
  /**
   * The person's name, enriched by the public API layer on the proxy hop.
   *
   * **`null` means unresolvable**, not "no name". See (1) above.
   */
  agent_name: string | null;
}

/**
 * What `GET /campaigns/:id/stats` actually returns today.
 *
 * The counters stay optional. That was originally because the dialer runtime produced neither
 * `abandoned_24h`, `answered_24h` nor `abandonment_rate_24h_pct` —
 * **the dialer runtime produces all three now**, but a required field is a promise about every
 * deployed the dialer runtime AND the public API layer in the chain, and optionality here costs nothing: the
 * page reads every counter through `stats?.x` and renders an absent one as a
 * dash rather than a zero.
 *
 * The five supervisor fields below are typed as the dialer runtime declares them, because they
 * are the ones whose *shape* carries meaning — `stall: null` and
 * `concurrency_in_use: null` are load-bearing values, not absences, and widening
 * them to `| undefined` at the declaration would blur the distinction this whole
 * payload exists to preserve.
 *
 * `contacts_pending` and `retries_pending` are deliberately separate numbers.
 * `next_attempt_at` can be hours out, so "list exhausted" and "campaign
 * complete" are not the same thing and both belong on screen.
 */
export interface AgencyCampaignStats
  extends Partial<Omit<Core.AgencyCampaignStats, AgencyCampaignStatsShapedField | 'agents'>>,
    Pick<Core.AgencyCampaignStats, AgencyCampaignStatsShapedField> {
  /**
   * The floor itself, **unsorted**. Risk ordering is the console's —
   * see `utils/agencyAgentFloor.ts`.
   *
   * `[]` and `undefined` are different facts and both reach the screen
   * differently: `[]` is "nobody is on this campaign right now", `undefined` is
   * "this payload did not carry a roster".
   */
  agents?: AgencySupervisorAgent[];

  /**
   * The most agents ever at a station on this campaign at one time.
   *
   * Read once, on a terminal campaign, where it is the evidence behind "nobody
   * was ever free to take a call" — the question a stopped campaign's numbers
   * exist to answer and the one `agents_live` cannot, because a stopped
   * campaign's live floor is always empty.
   *
   * **`null` means not measured** — an older dialer runtime, or a campaign that predates
   * the agent event log — and must never be read as `0`. Same rule as
   * `abandonment_rate_24h_pct`, and with the same consequence if broken: a
   * campaign reported as having run with nobody on it, when the truth is that
   * nobody was counting.
   */
  agents_peak?: number | null;
}

/**
 * The five supervisor fields of {@link AgencyCampaignStats} that keep the dialer's
 * declaration (required, `null` meaning something) while every counter is optional.
 */
type AgencyCampaignStatsShapedField =
  | 'stall'
  | 'other_stalls'
  | 'concurrency_limit'
  | 'concurrency_in_use'
  | 'abandonment_ceiling_pct';

/**
 * Why a campaign is paused (`agency_campaigns.pause_reason`): `supervisor`, a person pressed
 * Pause; `abandonment_ceiling`, the abandonment guardrail paused it; otherwise one of
 * `CARRIER_ACCOUNT_PAUSE_REASONS`, its carrier account cannot dial; `account_on_hold`, a super-admin
 * put the tenant's account on hold (docs/tenant-access.md TA7). The column's CHECK is the
 * authority; a console reads an unknown value as "not the guardrail's".
 */
export type AgencyCampaignPauseReason =
  | 'supervisor'
  | 'abandonment_ceiling'
  | Core.CarrierAccountPauseReason
  | 'account_on_hold';

export interface AgencyCampaign {
  id: string;
  name: string;
  status: string;
  /**
   * When the campaign row was created (the row's `created_at`; `formatAgencyCampaignResponse`
   * spreads the row, so every campaign payload has always carried it). Typed for campaign
   * Settings' "Started from <template> · created <date>" (`docs/campaign-templates.md` §7).
   */
  created_at?: string;
  account_id?: string | null;
  /**
   * ⚠️ **There is no `description`, and one must not be added back here.**
   *
   * `agency_campaigns` declares no such column and
   * `agencyCampaignRepository.update`'s `allowed` set does not list it, so the public API layer
   * — a unchanged body forwarder — passed it to a write that silently dropped it.
   * The settings page then re-seeded from the response, which is what made it
   * self-erasing: the same save that reported success cleared the field. Adding
   * the field back to this interface is enough to make that whole loop compile
   * again, which is why the absence is stated rather than merely left blank.
   */
  /**
   * The numbers a campaign dials FROM, rotated round-robin at dial time.
   *
   * **Required on create** — the dialer runtime rejects an empty array, and the pacing engine
   * throws rather than dialing without a pool. Optional here only because this
   * one interface serves reads, creates and patches.
   *
   * Every entry must belong to `telephony_provider` (the `caller_ids`
   * column comment). A mixed pool dials successfully on some rotations and fails on
   * others.
   */
  caller_ids?: string[];
  /**
   * The carrier the campaign dials through: an active carrier from
   * `GET /proxy/agency/carriers` (`AgencyCarrier.telephony_provider`). Omitted on create,
   * it is `'voicelink'`, the service's own account (the column default). Named on a
   * create or PATCH, it must be an active carrier, or the write is a 400.
   */
  telephony_provider?: string;
  /**
   * The tenant's own carrier account the campaign dials on (decisions B18–B22), or
   * `null` for the service's own account, as `GET /proxy/agency/carriers` lists the pair. A
   * carrier may offer either or both (docs/carriers.md CR1, CR8): `null` needs a carrier with
   * a service account; a credential needs one that takes tenant accounts, and must be
   * `active`. Moving between the two on one carrier is a change of carrier account. With a
   * credential, every `caller_ids` entry a write ADDS must be an active number pinned to that
   * account (on the same account, numbers already stored may stay: the dial skips one no
   * longer active, PL13); with `null`, none it adds may be a number pinned to any credential
   * (CR9). Refusals: 400 (shape, pairing, caller IDs), 404 `telephony_credential_not_found`,
   * 409 `telephony_credential_not_active`;
   * start and resume answer that 409 too once the account stops being active, and 409
   * `campaign_caller_ids_unavailable` when none of the caller IDs is dialable, or
   * `carrier_capacity_unallocated` when the account's per-carrier concurrency gives the
   * carrier no lines (PL14). A PATCH that moves
   * the campaign to the service's carrier sends `telephony_credential_id: null` with it.
   */
  telephony_credential_id?: string | null;
  sip_connection_id?: string | null;
  disposition_catalog?: AgencyDispositionEntry[];
  retry_policy?: AgencyRetryPolicy;
  /**
   * The campaign's OWN break reasons as stored (`agency_campaigns.break_reasons`): `[]` when it
   * lists none, in which case its agents are offered the built-ins (`resolveBreakReasons`, LF20),
   * which a read of the campaign does not fill in. Each entry may carry `limit_minutes` (LF6). A
   * PATCH replaces the whole list; it is refused with a reserved code listed, or a limit out of
   * 1–240 whole minutes (`details.break_reasons`, naming the entry's code). To clear a limit, leave
   * the key out.
   */
  break_reasons?: AgencyBreakReason[];
  /**
   * Automatic outcomes for unanswered calls (decisions OD1–OD8): outcome → a code of
   * `disposition_catalog` the dialer stamps on an attempt that ends with that outcome
   * (`auto_disposition_code`). A label only: `retry_policy` still decides when the
   * contact is dialled again. `{}` (the column default) maps nothing. The code must name
   * an entry that neither suppresses nor is terminal; a catalog change that breaks a
   * mapping is refused.
   */
  outcome_dispositions?: AgencyOutcomeDispositions;
  calling_window_start?: string | null;
  calling_window_end?: string | null;
  /** ISO-8601: 1 = Monday … 7 = Sunday. `0` is not a valid day. */
  calling_days?: number[];
  default_timezone?: string | null;
  wrapup_seconds?: number | null;
  /**
   * Whether the wrap-up window returns the agent to the pool on its own.
   *
   * The dialer runtime defaults it to `true` (`wrapup_auto_return`) and reads it in
   * `wrapup-manager.ts`: `false` holds the agent until they click, and the
   * countdown is only started when there is BOTH a window and this flag. So it
   * decides whether an agent's shift is paced by a timer or by them.
   */
  wrapup_auto_return?: boolean | null;
  /**
   * Wrap-up redial: whether the agent may redial the same customer from the wrap-up
   * screen while the outcome is still owed (at most `AGENCY_WRAPUP_REDIAL_LIMIT` redials
   * per call). Off by default; the column is `NOT NULL DEFAULT false`.
   */
  allow_wrapup_redial?: boolean;
  /**
   * The abandonment ceiling, as a percentage: the campaign pauses itself when its
   * rolling 24-hour abandonment rate (abandoned ÷ answered) goes over it. The column is
   * `NOT NULL DEFAULT 3` with a CHECK of `> 0` and `<= 100`. Settable on create and by
   * PATCH at any status; a PATCH that changes it is recorded in the campaign's activity.
   */
  abandonment_ceiling_pct?: number;
  /**
   * The abandonment grace, in milliseconds (decisions AG1–AG5): a call whose agent's audio
   * connects more than this long after the carrier's answer counts as abandoned. Whole seconds
   * from 1000 to 5000; the column is `NOT NULL DEFAULT 3000` with a CHECK of exactly those five
   * values (0075). Settable on create and by PATCH at any status, inherited by a retry campaign,
   * and held by a template's `safety` section beside the ceiling. A change applies to calls
   * placed from then on: each attempt carries the grace it is judged by (stamped when it is
   * created), so the figures of calls already made never change. Anything else is a 400
   * (`details.abandonment_grace_ms`).
   */
  abandonment_grace_ms?: number;
  /**
   * The abandon clip: the recording played to a customer when the campaign abandons their call
   * (answered, and no agent joined within the grace), and the one the predictive `static_audio`
   * no-agent action plays (`docs/predictive.md` PD2, PR5, PR16). An id from
   * `GET /proxy/agency/abandon-clips` (`./abandon-clips`): an active audio announcement of the
   * campaign's account. null (the column default) plays nothing: the call is ended. Settable on a
   * create and by PATCH at any status; null clears it. Not an announcement of the account, or not
   * active: 404 `announcement_not_found`; not a string: 400 (`details.abandon_announcement_id`). A
   * predictive campaign with `static_audio` needs one (400 `predictive_needs_clip`, on the create,
   * a PATCH that clears it, and a PATCH that makes the campaign predictive without one).
   */
  abandon_announcement_id?: string | null;
  /**
   * Predictive dialling (`docs/predictive.md` PD1, §5; 0096). `power` (the default) or
   * `predictive`, offered only where `agency_predictive_enabled` is on. Changed only while the
   * campaign is a draft or paused (409 `dialling_mode_locked`). Making or keeping a campaign
   * predictive is refused unless the flag is on (409 `predictive_not_enabled`), the assignment mode
   * is `pool` (409 `predictive_needs_shared_list`; the other direction, a non-`pool` mode asked on a
   * predictive campaign, 409 `shared_list_needed_by_predictive`), the carrier declares
   * `cancelsRinging` (409 `predictive_carrier_not_capable`) and there is an abandon clip for the
   * `static_audio` action (400 `predictive_needs_clip`). Audited, inherited by a retry campaign
   * (PD12) and held by a template's `dialling` section.
   */
  dialling_mode?: AgencyDiallingMode;
  /** Predictive: most calls in flight per free agent, 1.0–3.0 (default 2.0). */
  predictive_ceiling?: number;
  /** Predictive: the abandoned rate the brake aims for, in percent, above 0 and below `abandonment_ceiling_pct` (default 2). */
  predictive_target_abandoned_pct?: number;
  /** Predictive: fewer agents on the campaign and not on a break than this dials 1:1 (PD9), 1–1000 (default 10). */
  predictive_min_agents?: number;
  /** Predictive: what a customer who answers with no agent free gets (PD2): `static_audio` plays the abandon clip. */
  no_agent_action?: AgencyNoAgentAction;
  /** Answering-machine detection (PD6): off by default, refused where the carrier does not declare it; a dial a machine answers is hung up before any agent is joined and settles `machine` (stage 8). */
  machine_detection?: boolean;
  /** Contact assignment (0009): how pacing reads each contact's owner. Changed only while draft or paused. */
  assignment_mode?: AgencyAssignmentMode;
  /** When an agent is unstaffed: their open contacts return to the pool (default) or stay theirs. */
  on_unstaff?: AgencyOnUnstaff;
  /** Minutes a due callback waits for its owner to be live on the campaign (0–10080, default 30). */
  callback_owner_grace_minutes?: number;
  /** After that grace: `pool` (default) hands the callback to the pool; `wait` keeps waiting. */
  callback_fallback?: AgencyCallbackFallback;
  /** Agents may retry the contacts they did not reach (default off). */
  allow_agent_retry?: boolean;
  /** How many times an agent may reopen one contact after it was not reached (1–10, default 1). */
  agent_retry_rounds?: number;
  /** Minutes since a contact's last attempt before an agent may retry it (0–10080, default 30). */
  agent_retry_cooldown_minutes?: number;
  /**
   * Inbound calls (docs/inbound.md §4.1): whether a customer of this campaign who rings in is
   * put through to their own agent first (the sticky signals read the campaign's contacts and
   * calls). On by default (`NOT NULL DEFAULT true`). Optional on a create and a PATCH, so a form
   * that does not know the field leaves it as it is; settable at any status.
   */
  inbound_sticky_enabled?: boolean;
  /**
   * Automation rules (`docs/integrations.md` §6, MV20–MV39; 0079): what MagickVoice is asked to do
   * when a call of this campaign ends a certain way, or the campaign pauses, stops or completes.
   * `[]` (the column default) asks for nothing. Settable on a create and replaced whole by a PATCH,
   * at any status; inherited by a retry campaign, and held by an account template's `automations`
   * section. Refused (`details["automation_rules[n]…"]`): a shape outside the rule model, a
   * `call.dispositioned` code not in `disposition_catalog` (`no_disposition` excepted), and a
   * catalog change that takes away a code a rule fires on, keyed on the rule.
   */
  automation_rules?: Core.AgencyAutomationRule[];
  /**
   * Agent station (BE-2, AS6): the day's target for each agent on this campaign, in connected
   * calls (conversations: the number the floor's `calls_today` counts), from
   * {@link AGENCY_DAILY_TARGET_CALLS_MIN} to {@link AGENCY_DAILY_TARGET_CALLS_MAX}. `null` (the
   * column default): no target, so My day shows no bar (null is not zero). Settable on create and
   * by PATCH at any status (`null` clears it); not on the bootstrap, because a supervisor may change
   * it mid-shift: the agent reads it through `GET /proxy/agency/my-day` (`AgencyMyDay.target`).
   */
  daily_target_calls?: number | null;
  /**
   * Agent station (BE-8): the campaign's script for its agents (`agency_campaigns.agent_script`,
   * `NOT NULL DEFAULT '{}'`). `{}` is no script. A PATCH replaces it whole; the write refuses more
   * than `AGENCY_SCRIPT_STEPS_MAX` steps, a step or opening out of bounds, and an unknown
   * placeholder (`../../agency/agent-script.ts`). Retry campaigns copy their parent's. Served to the
   * agent on the session bootstrap (`script`), so an edit reaches them on their next join.
   */
  agent_script?: AgencyAgentScript;
  /**
   * Agent station (AS9): how the station shows the customer's number (`full`, the column default,
   * or `masked`). Settable on create and by PATCH at any status. Served on the session bootstrap
   * (`phone_display`). Since AV3 the server enforces it: an agent is sent the number masked.
   */
  phone_display?: AgencyPhoneDisplay;
  /**
   * Agent station (AS24): whether the campaign's calls play their call tones for its agents
   * (`agency_campaigns.call_tones`, `NOT NULL DEFAULT true`). `false` silences them on both
   * clients whatever the agent's own setting; `true` leaves it to the agent. Settable on create and
   * by PATCH at any status. Served on the session bootstrap (`call_tones`), so an edit reaches an
   * agent on their next join.
   */
  call_tones?: boolean;
  /**
   * What agents can see (docs/decisions.md AV, `agency_campaigns.agent_visibility`, 0104,
   * `NOT NULL DEFAULT '{}'`): customer details, call history, past outcomes and notes,
   * recordings, the My customers outcome filter and "Search a number". Every key optional, a
   * missing key reads as its default (`AGENCY_AGENT_VISIBILITY_DEFAULTS`, today's behaviour).
   * Settable on create and by PATCH at any status; a PATCH replaces the object whole. Read when a
   * frame or a read is built, so an edit reaches an agent from their next call.
   */
  agent_visibility?: AgencyAgentVisibility;
  record_calls?: boolean;
  /**
   * Which of a contact's uploaded CSV columns are rendered, and in what order
   * (`context_display`).
   *
   * The supervisor attempt views are the first surface outside the agent console to
   * render `context`. It is read there for its `hidden` list: the operator
   * marked those columns not-for-screen for the agent floor, and a supervisor
   * view has a WIDER audience than the one that rule was written about — so the
   * campaign's own rules travel with the campaign rather than being re-decided
   * per screen. Optional because this interface serves reads, creates and
   * patches; absent means the campaign expressed no opinion.
   */
  context_display?: AgencyContextDisplay;
  /**
   * The call-analysis profile every connected leg of this campaign is
   * summarised against, or `null` for no summary.
   *
   * The campaign is the SECOND writer of `webrtc_calls.analysis_profile_id` —
   * `agency-dialer` stamps this onto the leg exactly as `POST /webrtc-call`
   * stamps a per-call id — which is why the dialer runtime validates ownership on the campaign
   * write and not only at dial time.
   *
   * Gated by `agency.analytics` on the way IN only: the public API layer refuses a non-null
   * value from a capability-off tenant and allows `null` through, so a tenant
   * that loses the capability can still clear it.
   */
  analysis_profile_id?: string | null;

  // ── Lifecycle timestamps ─────────────────────────────────────────
  //
  // ── Why these are on the campaign row rather than derived ────────────────
  // `GET /agency/campaigns/:id/activity` carries status transitions with an
  // actor and a timestamp, so these three look derivable from a page this
  // workspace already has. They are not, for three reasons, and each one alone
  // would be enough:
  //
  // 1. It is a SECOND request on every campaign page view, for three values in
  //    a header.
  // 2. It is gated on `audit.read`, a different permission from
  //    `agency.supervise` — so a supervisor without it would read a campaign
  //    with no start date, which looks like a campaign that never started.
  // 3. The trail has a server-side RETENTION HORIZON (the dialer runtime's retention Lambda,
  //    not even the dialer runtime's config). A campaign older than it loses its own start
  //    time, so the summary would read "Ran for —" on exactly the historical
  //    campaigns it exists to describe.
  //
  // Optional and nullable for the reason every field on the stats payload is:
  // `undefined` is "this public API layer did not carry it", `null` is "the dialer runtime carried it
  // and there is genuinely nothing" — and the two render differently.

  /**
   * ISO-8601 instant of the first transition into `running`.
   *
   * `null` is a real answer: a campaign that was created and stopped without
   * ever dialing never started. Renders as "Not started", never as a blank.
   */
  started_at?: string | null;

  /**
   * ISO-8601 instant of the entry into a terminal status (`stopped` /
   * `completed`).
   *
   * `null` means the campaign is still live — which is why the duration derived
   * from the pair is "running for" against `now` rather than "ran for", and why
   * that distinction is made in the derivation and not in a component.
   */
  ended_at?: string | null;

  /**
   * Who caused the CURRENT status.
   *
   * **`null` means the transition was automatic** — the abandonment auto-pause
   * is the case that matters, and it is the one a supervisor most needs named,
   * because "nobody did this, the dialer did" is the answer to the question they
   * opened the page with. So `null` renders as "Automatically", never as a
   * blank and never as an unattributed dash.
   */
  last_transition_by?: AgencyCampaignActor | null;

  // ── Why it is paused ───────────────────────────────────────────────────────
  //
  // Columns of the row that `formatAgencyCampaignResponse` has always spread onto the wire,
  // typed here for the console's Resume warning (decisions AW1–AW3). Every transition writes
  // all three: a pause sets them, any other move clears them (`transitionStatus`), so on a
  // campaign that is not `paused` each is null.

  /**
   * Why the campaign is paused ({@link AgencyCampaignPauseReason}), or null when it is not.
   * `abandonment_ceiling` is the guardrail's own pause, which `pause_abandonment_rate_pct` explains.
   */
  pause_reason?: AgencyCampaignPauseReason | null;
  /** ISO-8601. When the current pause began; null when not paused. */
  paused_at?: string | null;
  /**
   * The rolling 24-hour abandonment rate, as a percentage, as the guardrail measured it when it
   * paused the campaign, frozen: it does not move while the campaign stays paused. Null for any
   * other pause and when not paused.
   */
  pause_abandonment_rate_pct?: number | null;

  // ── Retry campaigns ────────────────────────────────────
  //
  // `formatAgencyCampaignResponse` spreads the row, so these appear on every
  // campaign payload the moment the dialer runtime's columns exist — a retry campaign is an
  // ORDINARY campaign in every other respect (its own roster, its own pacing
  // leader, its own settlement, its own lifecycle), and these four columns plus
  // where its contacts came from are the entire difference.
  //
  // Optional for the reason every field on this interface is: `undefined` is
  // "this public API layer did not carry it", and a build that predates the feature reads
  // every campaign as a non-retry, which is what it was.

  /** The campaign this one was seeded from, or `null` on an original. */
  parent_campaign_id?: string | null;
  /**
   * The first campaign in the chain.
   *
   * Denormalised one level up from `agency_contacts.root_contact_id` and for the
   * same reason: "show me every pass of this campaign" is one indexed read
   * rather than a recursive walk. The header strip is its consumer.
   */
  root_campaign_id?: string | null;
  /**
   * **`0` means this is not a retry**, and it is the column default — so every
   * campaign that existed before the feature is correct without being touched.
   * A retry of a retry is `2`, and the dialer runtime refuses past `RETRY_MAX_GENERATION`.
   */
  retry_generation?: number;
  /**
   * The selector that produced this campaign's roster, **as sent**.
   *
   * A RECORD, never re-executed. Re-running it later would answer
   * differently — the parent keeps moving if it is resumed — and the child's
   * roster would stop being reproducible from its own row. Typed `unknown`
   * rather than `AgencyRetrySelector` deliberately: it is whatever the operator
   * sent at the time, including keys a later build may have retired, and
   * narrowing it here would invite a consumer to trust the shape.
   */
  retry_selector?: unknown | null;

  // ── Archived campaigns (decisions AR1–AR7) ──────────────────────────────────
  //
  // Archiving is NOT a status. A draft or stopped campaign is archived to take it off the
  // Campaigns page (`GET /proxy/agency/campaigns` leaves it out unless `archived=true`), and it
  // keeps its status, so every reader of `status` is unchanged and a restore puts it back as it
  // was. Optional for the reason every field here is: `undefined` is "not carried".

  /** ISO-8601 instant it was archived, or `null` when it is not archived. */
  archived_at?: string | null;
  /**
   * Who archived it, folded like {@link last_transition_by}. `null` on a campaign that is not
   * archived, and on one archived by a caller with no user id.
   */
  archived_by?: AgencyCampaignActor | null;

  // ── Campaign templates (docs/campaign-templates.md, CT9) ────────────────────

  /**
   * The template this campaign was made from, as it was then, and where each section came from
   * (`./campaign-templates.ts`). `null` on a campaign made without the feature and on a retry
   * campaign (CT7). Written by the create path and by an apply to a draft (CT16); never sent by a
   * client, and never read at run time (CT1).
   */
  template_source?: AgencyCampaignTemplateSource | null;
}

/**
 * The statuses a campaign may be archived in (AR2): a draft nobody started, or a campaign a
 * supervisor stopped. Not `completed`, by ruling: only what was asked for. A started campaign
 * that has not finished is never archived, and an archived draft is not started until restored.
 */
export const AGENCY_CAMPAIGN_ARCHIVABLE_STATUSES = ['draft', 'stopped'] as const satisfies readonly AgencyCampaignStatus[];

/** Whether a campaign in `status` may be archived: the one spelling of AR2's rule for the server and the console. */
export function isAgencyCampaignArchivableStatus(status: string): boolean {
  return (AGENCY_CAMPAIGN_ARCHIVABLE_STATUSES as readonly string[]).includes(status);
}

/**
 * The 409 codes of `POST /proxy/agency/campaigns/:id/{archive,unarchive}`, declared with the
 * other error unions in `src/errors.ts` (union, list and guard there) and re-exported here.
 */
export { AGENCY_CAMPAIGN_ARCHIVE_ERROR_CODES, type AgencyCampaignArchiveErrorCode } from '../../errors';

// ── Carriers a campaign may dial on ───────────────────────────

/**
 * One carrier account the tenant's campaigns may dial on: the service's own account
 * on a carrier (`telephony_credential_id: null`), or one of the tenant's own carrier
 * accounts (decisions B18–B22). Only active carriers and active credentials are listed.
 * Never carries the carrier's account id or any secret.
 *
 * A campaign sends `telephony_provider` and `telephony_credential_id` as listed here.
 * The console names the carrier with its own aliases (`telephonyProviders.ts` in
 * `packages/web-ui`), never `telephony_provider` raw; `label` is the name a platform
 * administrator gave the tenant's account, null for the service's own.
 */
export interface AgencyCarrier {
  telephony_provider: string;
  telephony_credential_id: string | null;
  label: string | null;
  /** Always `active` today: an inactive carrier or credential is not listed. */
  status: 'active';
  /**
   * A campaign on this carrier may dial predictively (`docs/predictive.md` PD3, PR2): the carrier
   * declares that a hang-up stops a ringing call (`cancelsRinging`). Read from the carrier's
   * declaration, never its name. New campaign and Settings show Predictive disabled, with the
   * reason, where it is false (§3); the server refuses it (409 `predictive_carrier_not_capable`).
   */
  supports_predictive: boolean;
  /**
   * The carrier declares answering-machine detection (`machineDetection`, PD6). The console offers
   * the campaign's answering-machine option only where it is true; the server refuses it
   * elsewhere (409 `machine_detection_not_supported`).
   */
  supports_machine_detection: boolean;
  /**
   * Calls on the carrier can be recorded. Where it is false a campaign's calls are never recorded,
   * whatever `record_calls` says, so they get no summary either; New campaign and Settings say so
   * (`docs/gossip.md` GS11). Nothing is refused.
   */
  supports_recording: boolean;
}

/** `GET /proxy/agency/carriers` (`agency.campaigns.read`): the service's carriers first, then the tenant's accounts by label. */
export interface AgencyCarriersResponse {
  carriers: AgencyCarrier[];
  /**
   * The server runs media workers (`MEDIA_WORKERS > 0`), so a predictive campaign dials 1:1 on it
   * (PD5, PD10). New campaign and Settings show Predictive disabled, with this reason (§3). A
   * server-wide fact, the same for every tenant.
   */
  media_workers: boolean;
}

// ── Retry campaigns — the three routes' wire shapes ───────────

/** `POST /proxy/agency/campaigns/:id/retry`. */
export interface AgencyRetryCreateRequest {
  selector: AgencyRetrySelector;
  /** Optional; the dialer runtime defaults to `<parent name> — Retry <n>`. */
  name?: string;
  /**
   * Any create-route config key. Applied ON TOP of the parent's config, which
   * the child inherits wholesale.
   *
   * ⚠️ `agent_user_id` and `actor_name` are **not** here and must never be sent:
   * the public API layer fills the actor from the authenticated session, exactly as it does
   * everywhere else. An actor the client controls is an actor the client can
   * forge.
   */
  config_overrides?: Partial<AgencyCampaign>;
  /**
   * At-most-once, minted HERE — once per opening of the retry dialog — and
   * forwarded unchanged by the public API layer.
   *
   * The browser is the only layer that can mint it, and that is the whole point:
   * a key generated per REQUEST, anywhere downstream, is a different value on the
   * second attempt and protects nothing. This one has to be stable across "the
   * response never arrived, so I pressed the button again", because there is no
   * campaign delete route — a duplicate retry is a cohort of
   * real customers dialled twice, and nothing in the product can undo it.
   */
  idempotency_key?: string;
  /**
   * Contact assignment: each copied contact keeps its parent contact's owner (`true`, the
   * default) or lands in the pool (`false`).
   */
  keep_assignments?: boolean;
}

export interface AgencyRetryCreateResponse {
  /** The CHILD, in full. It starts `draft` — creating and starting stay separate verbs. */
  campaign: AgencyCampaign;
  /**
   * `true` when this exact `idempotency_key` had ALREADY created the campaign
   * above — the dialer runtime answers 200 rather than 201 and nothing was created now.
   *
   * A success, not an error: the campaign is the one this supervisor already
   * made, and the console's job is to take them to it.
   *
   * Optional because a dialer runtime that predates the field sends none, and its absence
   * means "this was a create" — which is what it was.
   */
  idempotent_replay?: boolean;
  /**
   * What THIS request seeded and excluded — **`null` on a replay**, because this
   * request seeded nothing. Reporting the child's roster size in a field named
   * "seeded" would be a fabricated fact about a transaction that never ran, so
   * the dialer runtime sends null and the console reads the campaign instead.
   */
  contacts_seeded: number | null;
  /**
   * How many matched rows the seed COLLAPSED rather than copied — normally 0,
   * and `null` on a replay for the same reason as `contacts_seeded`.
   *
   * The preview's `matched` is a promise about the create, and the one way the
   * create legitimately delivers fewer is a parent holding byte-identical roster
   * rows, which the child collapses to one. Reported so a supervisor shown 812
   * and handed 809 is not left to decide for themselves whether that is a
   * collapse or rows lost to a bug.
   *
   * Optional: a dialer runtime that predates the field sends none, and an absence is not a
   * zero — it is "this build cannot tell you", which is why the toast says
   * nothing rather than claiming nothing was collapsed.
   */
  duplicates_collapsed?: number | null;
  excluded: { dnc: number; invalid: number } | null;
}

/**
 * The three `409` refusals `POST .../retry` can answer with.
 *
 * They carry only a `code`, and they are campaign refusals — **not** members of
 * `AGENCY_ACTION_ERROR_CODES`, which is attempt-action codes only and is pinned
 * in several places. Widening that union is the mistake the
 * agency build made three times.
 */
export const AGENCY_RETRY_REFUSAL_CODES = [
  /** The selector matched zero seedable contacts. **Nothing was created.** */
  'retry_selection_empty',
  /** More than `RETRY_MAX_SEED_ROWS` matched. */
  'retry_selection_too_large',
  /** The parent is already at `RETRY_MAX_GENERATION`. */
  'retry_generation_exceeded',
] as const;

export type AgencyRetryRefusalCode = (typeof AGENCY_RETRY_REFUSAL_CODES)[number];

/**
 * One campaign in a retry chain — `GET /proxy/agency/campaigns/:id/lineage`.
 *
 * A deliberately thin projection. It is navigation: enough to name each pass,
 * say how it went and link to it. Anything more would make the strip a second,
 * unauthorised campaign list.
 */
export interface AgencyCampaignLineageEntry extends Omit<Core.AgencyLineageCampaign, 'status'> {
  /** Read as a string: a status this console does not know still names the pass. */
  status: string;
}

/**
 * The whole chain, root first, ordered by `retry_generation` then `created_at`.
 *
 * **A campaign in no chain answers with itself as the only entry — not a 404.**
 * So "is this campaign part of a chain?" is `campaigns.length > 1`, and the
 * strip renders nothing for the single-entry answer rather than announcing that
 * a campaign is its own ancestor.
 */
export interface AgencyCampaignLineage extends Omit<Core.AgencyCampaignLineage, 'campaigns'> {
  campaigns: AgencyCampaignLineageEntry[];
}

// ── Agent ↔ campaign assignment (the public API layer-native) ──────────────────
//
// Staffing, **not authorization**: an assignment grants nothing. Joining a station
// is gated on `agency.station.connect`; staffing only NARROWS where a caller whose
// role cannot supervise may start a session (`403 not_staffed` on any other
// campaign), so a supervisor covering a shift can still join a campaign nobody
// assigned them to. An assignment also decides where an `agent`-role user — who
// inherits no navigation at level 5 — is sent by default when they open the app.
//
// The rows live in the public API layer (`agency_campaign_agents`), never the dialer runtime: the dialer runtime has no
// identity model at all (no user table, no FK, `agent_user_id` is an opaque
// string), which is also why the public API layer is the side that can enrich a name onto one.

/**
 * `GET /proxy/agency/my-assignment`.
 *
 * **`204` — no body — is the unassigned answer**, and it is a legitimate steady
 * state rather than an error: a new agent exists before anyone staffs them. The
 * API layer turns that into `null` so callers branch on a value instead of on a
 * status code.
 */
export interface AgencyMyAssignment {
  campaign_id: string;
  /**
   * **Nullable — and this type used to deny it.**
   *
   * The public API layer resolves the name through a best-effort call to the dialer runtime and documents
   * `null` for a dialer runtime outage, a campaign deleted since the assignment was made,
   * or a changed response shape; it has a test named for exactly that case.
   * Declared non-null here, `tsc` could not flag either render site, so a
   * thirty-second dialer runtime blip showed an agent a sentence with a hole in it and a
   * link reading "Go back to ".
   *
   * The id is what the redirect needs and is never null. The name is
   * presentation, so guard it at every render site — this is the hand-mirrored
   * contract's characteristic failure and the mirror is the only thing that can
   * catch it.
   */
  campaign_name: string | null;
}

/**
 * One row of `GET /proxy/agency/my-assignments` — a campaign this agent may work.
 *
 * The plural route replaces the singular `/my-assignment` (see
 * {@link AgencyMyAssignment}), because the public API layer's staffing table now allows an
 * agent to be staffed on several campaigns. Being LIVE on one at a time is
 * unchanged and is enforced by the dialer runtime's session index, not by this list: these are
 * the campaigns an agent may CHOOSE from, not the one they are on.
 */
export interface AgencyAssignment {
  campaign_id: string;
  /**
   * **Nullable, and every render site must guard it.** The public API layer resolves this
   * through a best-effort call to the dialer runtime and documents `null` for a dialer runtime outage, a
   * campaign deleted since the assignment was made, or a changed response shape.
   * The id is what every link needs and is never null; the name is presentation.
   * See {@link AgencyMyAssignment} for the bug this nullability records.
   */
  campaign_name: string | null;
  /**
   * The campaign's lifecycle state, or `null` when the same best-effort lookup
   * could not resolve it. Typed as a plain `string` rather than
   * `AgencyCampaignStatus` on purpose: the public API layer forwards whatever the dialer runtime says
   * unchanged, so a status the dialer runtime adds arrives here before this mirror knows about
   * it. Render it through `AgencyCampaignStatusBadge`, which shows an
   * unrecognised status as itself instead of mapping it to a default.
   *
   * This is what lets the agent home say "this one isn't taking calls right now"
   * BEFORE the agent clicks into a station that would refuse them.
   */
  campaign_status: string | null;
  /** When the supervisor staffed them. Drives the list's stable order. */
  assigned_at: string;
}

/** `GET /proxy/agency/my-assignments`. Empty array ⇒ nobody has staffed them. */
export interface AgencyMyAssignments {
  assignments: AgencyAssignment[];
}

/** One row of `GET /proxy/agency/campaigns/:id/agents` — the campaign's people. */
export interface AgencyAssignedAgent {
  user_id: string;
  /**
   * Enriched by the public API layer from its own user table on the read.
   *
   * Enrichment failure must never turn a 200 into a 500 (the public API layer's
   * `agency-stats-enrichment.ts` states that rule and this route follows it), so
   * an unresolvable person still arrives — with whatever the public API layer could resolve.
   */
  name: string | null;
  email: string | null;
  role: string | null;
  /** ISO-8601. */
  assigned_at: string;
}

/** `POST /proxy/agency/campaigns/:id/agents` — 201. */
export interface AgencyAgentAssignment {
  user_id: string;
  campaign_id: string;
  assigned_at: string;
}
