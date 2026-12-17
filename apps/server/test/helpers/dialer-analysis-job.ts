import type { DialerAnalysisJobRecord } from '@magick-agency/db/models/dialer-analysis-job.model';
import type { WebRtcCallRecord } from '@magick-agency/db/models/agency-call.model';
import type { DialerAnalysisConfig } from '../../src/core/dialer-analysis-runner.js';

/**
 * A dialer-analysis job row as the repository returns it: a queued job never claimed,
 * tried or refused, with every column the model has. Suites override what they test,
 * so a new column is added here once rather than in each suite's factory.
 */
export function makeJobRecord(over: Partial<DialerAnalysisJobRecord> = {}): DialerAnalysisJobRecord {
  return {
    id: 'job-1', call_id: 'call-1', tenant_id: 'ten-1', account_id: 'acc-1',
    profile_id: null, profile_snapshot: null, analysis_language: null,
    status: 'queued', attempts: 0, attempts_total: 0, claim_generation: 0,
    claimed_at: null, heartbeat_at: null, next_attempt_at: null,
    analysis_audio_seconds: null,
    error_code: null, error_message: null, vendor_refused_at: null, completed_at: null, bulk_retry_at: null,
    created_at: new Date(), updated_at: new Date(),
    ...over,
  };
}

/** The dialer-analysis config block the runner suites run under (no talk-time threshold for analysis). */
export const RUNNER_CONFIG: DialerAnalysisConfig = {
  enabled: true,
  transcriber: 'gemini',
  geminiModel: 'gemini-2.5-flash',
  geminiApiKey: 'k',
  transcribeTimeoutMs: 180000,
  recordingFetchTimeoutMs: 120000,
  transcribeWindowSeconds: 600,
  maxRecordingBytes: 50 * 1024 * 1024,
  minTalkTimeSeconds: 10,
  recordingWaitMinutes: 30,
  maxAttempts: 3,
  maxAttemptsTotal: 8,
  concurrency: 2,
  pollIntervalMs: 60000,
  settleSeconds: 15,
} as DialerAnalysisConfig;

/** A job the runner has claimed: transcribing, on its first attempt, with a profile snapshot. */
export function makeClaimedJob(over: Partial<DialerAnalysisJobRecord> = {}): DialerAnalysisJobRecord {
  return makeJobRecord({
    profile_id: 'prof-1',
    profile_snapshot: { context: 'debt collection', custom_dimensions: [{ key: 'promised_to_pay', description: 'x', type: 'boolean' }], language_hint: 'en-IN' },
    status: 'transcribing',
    attempts: 1,
    attempts_total: 1,
    claim_generation: 5,
    claimed_at: new Date(),
    heartbeat_at: new Date(),
    ...over,
  });
}

/** The claimed job's call: answered, 100 s of talk, recorded and awaiting its recording. */
export function makeAnalysedCall(over: Partial<WebRtcCallRecord> = {}): WebRtcCallRecord {
  return {
    id: 'call-1',
    tenant_id: 'ten-1',
    account_id: 'acc-1',
    caller_id: '+1000',
    destination_phone: '+1999',
    provider: 'voicelink',
    provider_call_id: 'p1',
    provider_request_id: null,
    telephony_credential_id: null,
    status: 'completed',
    outcome: 'ended_by_user',
    error_code: null,
    error_message: null,
    carrier_hangup_cause: null,
    carrier_sip_code: null,
    initiated_by: 'user-1',
    metadata: {},
    recording_requested: true,
    recording_url: 'https://rec/call-1.wav',
    recording_duration_seconds: 100,
    answered_at: new Date(),
    ended_at: new Date(),
    duration_seconds: 110,
    talk_time_seconds: 100,
    analysis_profile_id: 'prof-1',
    analysis_language: null,
    analysis_status: 'awaiting_recording',
    call_analysis: null,
    conversation_log: null,
    transcript_meta: null,
    analysis_consent: null,
    analysis_consent_at: null,
    campaign_id: 'camp-1',
    agency_attempt_id: 'att-1',
    origin: 'campaign',
    manual_call_id: null,
    inbound_call_id: null,
    created_at: new Date(),
    updated_at: new Date(),
    ...over,
  };
}
