// ─── WebRTC Human Calls ─────────────────────────────────────────────
//
// A browser→PSTN human bridge call.
// No AI pipeline; the browser leg and the VoBiz leg are relayed directly.
//
// The table is `agency_calls` (the baseline's rename of `webrtc_calls`); the
// WebRtc* type names are kept so the bridge and the runtime import them
// (docs/seams.md). `sip_connection_id` (SIP) is dropped from the record and the
// create input, as the baseline dropped the column. `telephony_credential_id`
// (BYOC) and `provider_request_id` came back in 0002_telephony_credentials.sql;
// `origin` and `manual_call_id` (the soft phone) are 0005_softphone.sql's.

import type { CallAnalysisResult } from './call.model.js';

export type WebRtcCallStatus =
  | 'initiating'
  | 'ringing'
  | 'in_progress'
  | 'completed'
  | 'failed'
  | 'no_answer'
  | 'busy'
  /** The carrier said the phone is switched off or not reachable (0102, docs/decisions.md SO1). */
  | 'unreachable'
  | 'canceled';

/**
 * Which spine a media leg belongs to (`agency_calls.origin`, 0005, 0024): `campaign`, placed
 * by pacing for an `agency_call_attempts` row; `manual`, a soft-phone dial for an
 * `agency_manual_calls` row (docs/softphone.md); `inbound`, a customer's call to an inbound
 * route, for an `agency_inbound_calls` row (docs/inbound.md). All are agency calls (SP5).
 */
export type WebRtcCallOrigin = 'campaign' | 'manual' | 'inbound';

/** Statuses a call may still be live in (used by the stale-call sweep). */
export const WEBRTC_NON_TERMINAL_STATUSES: readonly WebRtcCallStatus[] = [
  'initiating',
  'ringing',
  'in_progress',
];

// ─── Dialer post-call analysis ──────────────────────────────────────────
//
// The dialer call is transcribed from its recording, then analysed by the
// (call-type-agnostic) post-call analysis service. These types are
// the persisted, human↔human-flavoured shapes; the durable job that produces
// them lives in dialer-analysis-job.model.ts.

/**
 * Read-convenience mirror of the job status, collapsed to the vocabulary the console
 * already knows plus dialer-specific states. `deleted` is the DSAR erasure state
 * — the transcript/analysis have been nulled on a data-subject request.
 */
export type DialerAnalysisStatus =
  | 'awaiting_recording'
  | 'pending'
  | 'completed'
  | 'failed'
  | 'skipped'
  | 'expired'
  | 'deleted';

/** Human↔human roles. NOT the generic assistant/user. */
export type DialerSpeakerRole = 'agent' | 'customer' | 'unknown';

export interface DialerTranscriptEntry {
  role: DialerSpeakerRole;
  content: string;
  /** Seconds from recording start — enables transcript↔playback sync. */
  start_seconds?: number;
  end_seconds?: number;
  language?: string;
  confidence?: number;
}

export interface TranscriptMeta {
  provider: 'gemini' | 'sarvam';
  model: string;
  detected_language: string;
  duration_seconds: number;
  turn_count: number;
  latency_ms: number;
  transcribed_at: string;
  /** The recording URL the job actually consumed (M16) — diagnoses a mid-run swap. */
  source_url?: string;
  /** True when diarization was unavailable and all turns are 'unknown'. */
  diarization_failed?: boolean;
}

export interface WebRtcCallRecord {
  id: string;
  tenant_id: string;
  account_id: string;
  /** The allocated DID used as the outbound caller ID (from). */
  caller_id: string;
  /** The dialed PSTN number (to), E.164. */
  destination_phone: string;
  provider: string;
  provider_call_id: string | null;
  /**
   * The carrier's id for the dial REQUEST when it differs from the call id (Plivo:
   * `request_uuid`, the only id that cancels a ringing call). Null otherwise.
   */
  provider_request_id: string | null;
  /**
   * The tenant carrier credential the call was placed on, pinned at dial time and
   * immutable (decision B20). Null = the service's own VoiceLink account.
   */
  telephony_credential_id: string | null;
  status: WebRtcCallStatus;
  outcome: string | null;
  error_code: string | null;
  error_message: string | null;
  /**
   * The carrier's own words for why a terminal call ended (0102): the classifier's `rawCause`
   * (status, hang-up cause and reason as the carrier sent them, lower-cased). Written on every
   * carrier-reported terminal, answered or not, so a Busy or No answer row says what the carrier
   * sent. Causes only, never a number. Null before 0102, and on a call we ended ourselves.
   */
  carrier_hangup_cause: string | null;
  /** The carrier's SIP response code on that terminal (`480`, `486`, ...), when it sent one (0102). */
  carrier_sip_code: string | null;
  initiated_by: string | null;
  metadata: Record<string, unknown>;
  /** Whether recording was requested at dial time (the per-call `record` opt-in). */
  recording_requested: boolean;
  /** Finalized recording URL, persisted from the VoBiz recording callback. */
  recording_url: string | null;
  recording_duration_seconds: number | null;
  answered_at: Date | null;
  ended_at: Date | null;
  duration_seconds: number | null;
  /** Answer-anchored talk time — what billing rounds to minutes. */
  talk_time_seconds: number | null;
  // ── Post-call analysis ──
  /** Provenance of the analysis dimensions used (immutable after insert). */
  analysis_profile_id: string | null;
  /** Per-call transcription language override (immutable after insert). */
  analysis_language: string | null;
  analysis_status: DialerAnalysisStatus | null;
  /** The analysis service's own type — it is call-type-agnostic. */
  call_analysis: CallAnalysisResult | null;
  conversation_log: DialerTranscriptEntry[] | null;
  transcript_meta: TranscriptMeta | null;
  /**
   * List-only projected scalar: the overall sentiment label extracted in SQL from
   * `call_analysis` (WEBRTC_LIST_COLUMNS) so the list Sentiment column renders
   * without the blob. Absent on the detail path (which returns the full blob).
   */
  analysis_sentiment_label?: string | null;
  /** Durable consent record (immutable after insert). */
  analysis_consent: boolean | null;
  analysis_consent_at: Date | null;
  // ── Agency dialer back-references ──
  /**
   * The agency campaign this media leg was placed for; NULL for an ordinary
   * browser dialer call. Correlation only — no FK, and its *presence* is what
   * selects the agency billing rate over the per-minute `webrtc_call` one.
   */
  campaign_id: string | null;
  /** The `agency_call_attempts.id` this leg belongs to. Correlation only, no FK. */
  agency_attempt_id: string | null;
  /**
   * `manual` for a soft-phone leg, whose `campaign_id` and `agency_attempt_id` stay
   * NULL (CHECKed), so no campaign aggregation counts it. Immutable after insert.
   * `scopeClause('agency')` takes it as well as `campaign_id IS NOT NULL`, so a
   * manual leg is in the agency call scope (SP5).
   */
  origin: WebRtcCallOrigin;
  /** The `agency_manual_calls.id` this leg belongs to (set exactly when `origin` is `manual`). Correlation only, no FK. */
  manual_call_id: string | null;
  /**
   * The `agency_inbound_calls.id` this leg belongs to (set exactly when `origin` is `inbound`,
   * `ck_agency_calls_inbound_correlation`). Correlation only, no FK. On an inbound leg
   * `caller_id` is the number rung and `destination_phone` the caller's (empty when withheld).
   */
  inbound_call_id: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface CreateWebRtcCallInput {
  tenant_id: string;
  account_id: string;
  caller_id: string;
  destination_phone: string;
  provider?: string;
  /**
   * Pinned at intake, immutable after; null = the service's own VoiceLink account.
   * Non-null: the insert happens only while the credential is `active`, else `create`
   * throws `TelephonyCredentialNotActiveError` and writes nothing.
   */
  telephony_credential_id?: string | null;
  /** The carrier's dial-request id, when already known at insert (Plivo `request_uuid`). */
  provider_request_id?: string | null;
  initiated_by?: string | null;
  metadata?: Record<string, unknown>;
  recording_requested?: boolean;
  // ── Immutable analysis fields, set at intake ──
  analysis_profile_id?: string | null;
  analysis_language?: string | null;
  analysis_consent?: boolean | null;
  analysis_consent_at?: Date | null;
  // ── Agency dialer back-references, set at intake and immutable after ──
  campaign_id?: string | null;
  agency_attempt_id?: string | null;
  /**
   * `manual` for a soft-phone leg (docs/softphone.md §4.3): then `manual_call_id` is
   * required and `campaign_id` / `agency_attempt_id` must be NULL
   * (`ck_agency_calls_manual_correlation` refuses anything else). Omitted: `campaign`.
   * Both are in `create`'s INSERT column list — an optional field that is not would
   * typecheck and be dropped silently.
   */
  /**
   * Never `inbound`: an inbound leg is written with its spine row, in one transaction, by
   * `AgencyInboundCallRepository.insertArrival` (it answers a call that already arrived, so it
   * is not refused for a credential that stopped being active, docs/inbound.md §10).
   */
  origin?: Exclude<WebRtcCallOrigin, 'inbound'>;
  /** The `agency_manual_calls.id` a manual leg is placed for. Correlation only, no FK. */
  manual_call_id?: string | null;
}

export interface UpdateWebRtcCallInput {
  provider_call_id?: string | null;
  provider_request_id?: string | null;
  status?: WebRtcCallStatus;
  outcome?: string | null;
  error_code?: string | null;
  error_message?: string | null;
  carrier_hangup_cause?: string | null;
  carrier_sip_code?: string | null;
  recording_url?: string | null;
  recording_duration_seconds?: number | null;
  answered_at?: Date | null;
  ended_at?: Date | null;
  duration_seconds?: number | null;
  talk_time_seconds?: number | null;
  // ── Mutable analysis columns (the runner writes these; blobs are JSON-serialized) ──
  analysis_status?: DialerAnalysisStatus | null;
  call_analysis?: CallAnalysisResult | null;
  conversation_log?: DialerTranscriptEntry[] | null;
  transcript_meta?: TranscriptMeta | null;
}
