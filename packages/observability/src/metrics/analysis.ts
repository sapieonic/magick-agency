/**
 * Metric declarations owned by the dialer call analysis.
 *
 * `dialer_analysis_settlement_pending_age_seconds` and its setter are deliberately
 * absent — there is no settlement step.
 */
import { meter } from '../meter.js';
import { counter, gauge, histogram } from '../metric-instruments.js';

// ── Dialer call analysis metrics (transcription + analysis of dialer calls) ──
// The runner/worker import these; the gauges are fed via module-level setters so a
// periodic sweep can publish the DB-derived value. (A
// `dialer_analysis_recording_wait_seconds` histogram used to sit here too; it was
// never observed anywhere and was removed — re-add it only with an emission site.)

export const dialerAnalysisTotal = counter<'tenant_id' | 'status' | 'transcriber'>(meter, 'dialer_analysis_total', {
  description: 'Total dialer-call analyses by terminal status',
});

export const dialerAnalysisDurationSeconds = histogram<
  'transcriber' | 'stage'
>(meter, 'dialer_analysis_duration_seconds', {
  description: 'Dialer analysis stage duration in seconds (fetch|transcribe|analyze)',
  unit: 's',
  buckets: [1, 5, 10, 30, 60, 120, 300],
});

export const dialerTranscriptionAudioSeconds = histogram<'transcriber'>(meter, 'dialer_transcription_audio_seconds', {
  description: 'Length of audio transcribed per dialer analysis (cost proxy)',
  unit: 's',
  buckets: [30, 60, 120, 300, 600, 1800, 3600],
});

// Queue depth per job status — a wedged-worker signal. Fed by a periodic sweep
// via setDialerAnalysisQueueDepth.
const dialerAnalysisQueueDepth = gauge<'status'>(meter, 'dialer_analysis_queue_depth', {
  description: 'Dialer analysis jobs by status (backlog visibility)',
});

/** Publish the current queue depth for one job status. */
export function setDialerAnalysisQueueDepth(status: string, value: number): void {
  dialerAnalysisQueueDepth.set({ status }, value);
}

// ── The worker's slot pool (this process) ──
// Fed by the worker on every job start and finish, so they move between OTLP exports.

const dialerAnalysisInFlight = gauge(meter, 'dialer_analysis_in_flight', {
  description: 'Dialer analysis jobs running in this process',
});

const dialerAnalysisSlotUtilization = gauge(meter, 'dialer_analysis_slot_utilization', {
  // No `unit: '1'`: the OTLP-to-Prometheus name would grow a `_ratio` suffix.
  description: 'Share of this process\'s analysis slots (DIALER_ANALYSIS_CONCURRENCY) in use, 0-1',
});

const dialerAnalysisMemoryReservedBytes = gauge(meter, 'dialer_analysis_memory_reserved_bytes', {
  description: 'Recording bytes reserved against DIALER_ANALYSIS_MEMORY_BUDGET_BYTES',
  unit: 'By',
});

/** Times a slot (or a recording re-fetch) had to wait for the recording byte budget. */
export const dialerAnalysisBudgetWaitsTotal = counter(meter, 'dialer_analysis_budget_waits_total', {
  description: 'Times an analysis slot waited for the recording byte budget',
});

/** Times the worker paused claiming because an AI vendor rate-limited it. */
export const dialerAnalysisRateLimitPausesTotal = counter(meter, 'dialer_analysis_rate_limit_pauses_total', {
  description: 'Times the analysis worker paused claiming after a vendor rate limit',
});

/**
 * Consecutive vendor rate-limit pauses with no analysis completed between them; 0 while
 * claiming normally. A short rate limit reads 1-3 and falls back to 0; the worker escalates
 * (and the alert fires) at its PERSISTENT_RATE_LIMIT_PAUSES.
 */
const dialerAnalysisRateLimitConsecutivePauses = gauge(meter, 'dialer_analysis_rate_limit_consecutive_pauses', {
  description: 'Consecutive vendor rate-limit pauses with no completed analysis between them (0 when claiming normally)',
});

/** Publish the breaker's run of consecutive pauses (0 once a job completes). */
export function setDialerAnalysisRateLimitConsecutivePauses(value: number): void {
  dialerAnalysisRateLimitConsecutivePauses.set(value);
}

/** Publish the slot pool: jobs in flight out of `slots`. */
export function setDialerAnalysisSlots(inFlight: number, slots: number): void {
  dialerAnalysisInFlight.set(inFlight);
  dialerAnalysisSlotUtilization.set(slots > 0 ? inFlight / slots : 0);
}

/** Publish the recording bytes currently reserved. */
export function setDialerAnalysisMemoryReserved(bytes: number): void {
  dialerAnalysisMemoryReservedBytes.set(bytes);
}

// ── Talking style coaching (docs/talking-style.md §10.7) ──
// Each dialler or soft-phone call the talking style sample considers ends in one status: decided
// at enqueue (`queued`, `capped`, `not_sampled`, `too_short`, by the analysis hooks) or written with
// the reading (`scored`, `no_speakers`, `failed`, by the runner). The tokens are the whole analysis
// request's when it carried the checklist (the cost proxy, §10.4); a cited line that is not in the
// transcript is dropped and counted by reason (TS18).

/**
 * How a call ended for talking style; `gate_error` when the enqueue gate itself threw (the call was
 * analysed without the checklist, and has no style row).
 */
export type StyleCallsStatus = 'queued' | 'capped' | 'not_sampled' | 'too_short' | 'scored' | 'no_speakers' | 'failed' | 'gate_error';
/** Every {@link StyleCallsStatus}, for the dashboards' and alerts' guard. */
export const STYLE_CALLS_STATUSES = ['queued', 'capped', 'not_sampled', 'too_short', 'scored', 'no_speakers', 'failed', 'gate_error'] as const satisfies readonly StyleCallsStatus[];
/** Why a cited line was dropped (TS18). */
export type StyleMomentDropReason = 'out_of_range' | 'wrong_speaker' | 'uncited' | 'inconsistent';

export const agencyStyleCallsTotal = counter<'status'>(meter, 'agency_style_calls_total', {
  description: 'Calls considered for talking style, by status: queued, capped, not_sampled or too_short at enqueue (gate_error when the gate itself failed and the call was analysed without the checklist); scored, no_speakers or failed when the reading was written',
});

export const agencyStyleTokensTotal = counter<'kind'>(meter, 'agency_style_tokens_total', {
  description: 'Tokens of the analysis requests that carried the talking style checklist, by kind (prompt or completion)',
});

export const agencyStyleMomentsDroppedTotal = counter<'reason'>(meter, 'agency_style_moments_dropped_total', {
  description: 'Talking style items the model cited that were dropped before storing, by reason: out_of_range (no such turn), wrong_speaker (not the speaker the checklist names), uncited (a yes or no with no turn) or inconsistent (counts that cannot be right)',
});

/** Moments stored with a reading: the denominator of the dropped share. */
export const agencyStyleMomentsStoredTotal = counter(meter, 'agency_style_moments_stored_total', {
  description: 'Talking style cited lines stored with a reading (the dropped share is dropped over dropped plus stored)',
});

/**
 * Why a call was capped: `full` the tenant had taken its whole day's cap (the allowance is the cap,
 * from 9:00 PM on the cap's clock); `spread` it had taken what the spread allowed so far today;
 * `before_day` the day's allowance had not opened yet (before 8:00 AM, or its first place). Only
 * `full` means the cap itself is too low: the three-day alert reads it alone.
 */
export type StyleCapReason = 'full' | 'spread' | 'before_day';
export const STYLE_CAP_REASONS = ['full', 'spread', 'before_day'] as const satisfies readonly StyleCapReason[];

export const agencyStyleCapReachedTotal = counter<'tenant_id' | 'reason'>(meter, 'agency_style_cap_reached_total', {
  description: 'Calls stored capped by the tenant\'s spread daily talking style allowance, by tenant and reason: full (the whole day\'s cap taken), spread (what the spread allowed so far) or before_day (the day\'s allowance not open yet). A tenant with a cap of 0 is not counted',
});

// ── Per-tenant usage (SEC130, docs/security.md §7) ──
// What each tenant spends on the AI vendors, so a day far above its usual one shows (the
// `tenant-usage` alert group). Counted when the analysis or transcript is stored: a request that
// failed is not counted. `tenant_id` is bounded by the tenant count.

/** The `kind` of `tenant_usage_ai_tokens_total`: prompt, or output as billed (Gemini's thinking added). */
export type TenantAiTokenKind = 'prompt' | 'completion';
export const TENANT_AI_TOKEN_KINDS = ['prompt', 'completion'] as const satisfies readonly TenantAiTokenKind[];

const tenantUsageAiTokensTotal = counter<'tenant_id' | 'kind'>(meter, 'tenant_usage_ai_tokens_total', {
  description: 'Tokens of stored post-call analyses, by tenant and kind: prompt, or completion (the output as billed, thinking included)',
});

const tenantUsageTranscriptionSecondsTotal = counter<'tenant_id'>(meter, 'tenant_usage_transcription_seconds_total', {
  description: 'Seconds of call audio transcribed for stored transcripts, by tenant',
});

/** Add a stored analysis's tokens. Never throws: it runs after the analysis is written. */
export function trackTenantAiTokens(tenantId: string, kind: TenantAiTokenKind, tokens: number): void {
  if (!(tokens > 0)) return;
  try { tenantUsageAiTokensTotal.inc({ tenant_id: tenantId, kind }, tokens); } catch { /* a lost count, never a lost analysis */ }
}

/** Add a stored transcript's audio length. Never throws. */
export function trackTenantTranscriptionSeconds(tenantId: string, seconds: number): void {
  if (!(seconds > 0)) return;
  try { tenantUsageTranscriptionSecondsTotal.inc({ tenant_id: tenantId }, seconds); } catch { /* a lost count */ }
}

// ── Retention purge and erasure (docs/security.md §6, SEC103, SEC109) ──

/** The tables the retention purge and an erasure delete or clear rows of: a bounded label set. */
export type RetentionTable =
  | 'agency_calls'
  | 'dialer_analysis_jobs'
  | 'agency_call_attempts'
  | 'agency_manual_calls'
  | 'agency_inbound_calls'
  | 'agency_contacts'
  | 'agency_call_style'
  | 'agency_coaching_plans'
  | 'agency_action_runs'
  | 'agency_dnc_outbox'
  | 'dnc_entry_removals'
  | 'agency_ingest_jobs'
  | 'report_runs'
  | 'inbound_voicemails';

/** The purge's steps, each failing on its own: a bounded label set. */
export type RetentionStep =
  | 'run'
  | 'tenant'
  | 'call_styles'
  | 'coaching_plans'
  | 'unrequested_recordings'
  | 'supervisor_messages'
  | 'action_runs'
  | 'integration_events'
  | 'voicemails'
  | 'roster_files'
  /** An erasure's stored files (voicemails) that could not be deleted (SEC114). Not a purge step. */
  | 'erasure_files';

export const retentionRowsDeletedTotal = counter<'table' | 'source'>(meter, 'retention_rows_deleted_total', {
  description: 'Rows of customer data deleted (or, for roster files and voicemails, stored objects removed) by the retention purge (source=purge) or an erasure (source=erasure), by table',
});

export const retentionStepFailuresTotal = counter<'step'>(meter, 'retention_step_failures_total', {
  description: 'Retention purge steps that failed in a run (the other steps still ran; the next run carries on), by step; step=run is a run that stopped part way',
});
