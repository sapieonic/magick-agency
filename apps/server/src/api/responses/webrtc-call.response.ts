import { resolveClientRecordingUrl } from '../../utils/recording-url-resolver.js';
import { tenantCallErrorMessage } from './call-error-message.js';
import type { TranscriptMeta, WebRtcCallRecord } from '@magick-agency/db/models/agency-call.model';
import type { CallAnalysisResult } from '@magick-agency/db/models/call.model';
import type { DialerAnalysisDelay, TenantTranscriptMeta } from '@magick-agency/contracts/api/agency/webrtc-call';

/**
 * A call's summary as a tenant sees it: the stored result without `_meta`. `_meta` is the
 * service's own record of the run (the AI vendor and model, the fallback's, token counts,
 * latency); it is for our logs and analytics, never a tenant's screen. Every other key goes
 * out as stored, legacy flat rows included.
 */
export function tenantCallAnalysis(analysis: CallAnalysisResult | null): Omit<CallAnalysisResult, '_meta'> | null {
  // Only an object row carries `_meta`; anything else a stray write left is passed on as stored.
  if (!analysis || typeof analysis !== 'object' || Array.isArray(analysis)) return analysis ?? null;
  const { _meta: _omit, ...rest } = analysis;
  return rest;
}

/**
 * A transcript's provenance as a tenant sees it: an allow-list, so the transcriber's vendor and
 * model, its latency and the recording URL it read (`source_url`, a raw carrier media URL) stay
 * in the row. A key added to the stored meta is withheld until it is added here.
 */
export function tenantTranscriptMeta(meta: TranscriptMeta | null): TenantTranscriptMeta | null {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
  return {
    detected_language: meta.detected_language,
    duration_seconds: meta.duration_seconds,
    turn_count: meta.turn_count,
    transcribed_at: meta.transcribed_at,
    // Only a boolean: a stored null or other stray value is left out, as on older rows.
    ...(typeof meta.diarization_failed === 'boolean' ? { diarization_failed: meta.diarization_failed } : {}),
  };
}

/**
 * Shape a WebRTC call row for a TENANT-facing API (the agency spine and the soft phone).
 * `error_message` is the vendor-free sentence for `error_code`, never the row's raw text.
 * An explicit allow-list (deny-by-default)
 * so a future column added to `webrtc_calls` isn't auto-exposed. `recording_url`
 * is replaced with an authenticated proxy path (when a recording exists) so the
 * raw, auth-gated carrier media URL is never leaked; for unauthenticated
 * `<audio src>` playback, clients fetch a signed URL from the surface's own
 * `recording-url` route.
 *
 * ── Why `recordingPath` is a required argument ──────────────────────────────
 *
 * The recording route belongs to the surface serving the row — an agency leg's
 * is under its campaign's attempt — so the path cannot be derived from the
 * record: only the caller knows which surface it is answering for. Making it
 * required rather than defaulted is the same choice the repository's `scope`
 * parameter makes: a default would silently hand a caller a dead link, and a
 * dead media link looks like a missing recording rather than a wiring bug.
 *
 * `campaign_id` is deliberately NOT exposed. It is the internal scope
 * discriminator, and a client that branches on it would be reimplementing the
 * boundary the server already enforces.
 *
 * ── The one provider that overrides `recordingPath` ─────────────────────────
 *
 * A direct-recording carrier (VoiceLink, on the service's own account) serves its
 * recording as a public URL on a host our own egress is firewalled from, so there the
 * raw URL IS the playable resource and pointing at any proxy path would 502.
 * `resolveClientRecordingUrl` makes that call from the one rule
 * (`isDirectRecordingProvider`: the carrier catalogue, and no pinned credential), so
 * the surfaces cannot drift. Consumers therefore
 * get either an absolute URL or a relative path and must not blindly prepend an
 * API base.
 *
 * ── `analysisDelay`, required for the same reason ──────────────────────────
 *
 * Why a `pending` summary is held up (`vendor_unavailable` while the AI service refuses)
 * is not on the call row: the caller reads it from the analysis queue
 * (`analysisDelayForRecord`, `api/routes/helpers/analysis-delay.ts`). Required, because a default of null would put every
 * surface that forgot it back to "we're writing the summary" for a summary nobody can
 * write until the vendor answers, the sentence this field exists to correct.
 *
 * ── No AI vendor or model ───────────────────────────────────────────────────
 *
 * `call_analysis` goes out without `_meta` and `transcript_meta` as an allow-list
 * ({@link tenantCallAnalysis}, {@link tenantTranscriptMeta}): which AI vendor and model wrote a
 * summary or transcript is the service's business, never shown to a tenant.
 */
export function formatWebRtcCallResponse(
  record: WebRtcCallRecord,
  recordingPath: string,
  analysisDelay: DialerAnalysisDelay | null,
) {
  return {
    id: record.id,
    tenant_id: record.tenant_id,
    account_id: record.account_id,
    caller_id: record.caller_id,
    destination_phone: record.destination_phone,
    provider: record.provider,
    provider_call_id: record.provider_call_id,
    status: record.status,
    outcome: record.outcome,
    error_code: record.error_code,
    // Never the row's raw text (a carrier's response body, a server setting's name): a
    // vendor-free sentence from the code (`call-error-message.ts`). The raw text stays in
    // the row and the logs.
    error_message: tenantCallErrorMessage(record.error_code, record.error_message),
    initiated_by: record.initiated_by,
    metadata: record.metadata,
    recording_requested: record.recording_requested,
    recording_url: resolveClientRecordingUrl({
      recordingUrl: record.recording_url,
      provider: record.provider,
      telephonyCredentialId: record.telephony_credential_id,
      proxyPath: recordingPath,
    }),
    recording_duration_seconds: record.recording_duration_seconds,
    // ── Post-call analysis (dialer) ──
    analysis_profile_id: record.analysis_profile_id,
    analysis_status: record.analysis_status,
    // Only beside `pending`: a delay on any other state would contradict it.
    analysis_delay: record.analysis_status === 'pending' ? analysisDelay : null,
    // List-only scalar sentiment (projected in SQL from call_analysis via
    // WEBRTC_LIST_COLUMNS); undefined on the detail path, which returns the blob.
    ...(record.analysis_sentiment_label !== undefined
      ? { analysis_sentiment_label: record.analysis_sentiment_label }
      : {}),
    call_analysis: tenantCallAnalysis(record.call_analysis),
    conversation_log: record.conversation_log,
    transcript_meta: tenantTranscriptMeta(record.transcript_meta),
    answered_at: record.answered_at,
    ended_at: record.ended_at,
    duration_seconds: record.duration_seconds,
    talk_time_seconds: record.talk_time_seconds,
    created_at: record.created_at,
    updated_at: record.updated_at,
  };
}
