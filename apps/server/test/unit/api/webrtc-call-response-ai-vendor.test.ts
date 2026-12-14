import { describe, expect, it } from 'vitest';
import {
  formatWebRtcCallResponse,
  tenantCallAnalysis,
  tenantTranscriptMeta,
} from '../../../src/api/responses/webrtc-call.response.js';
import type { TranscriptMeta, WebRtcCallRecord } from '@magick-agency/db/models/agency-call.model';
import type { CallAnalysisResult } from '@magick-agency/db/models/call.model';

/**
 * A call's summary and transcript, as a tenant sees them (the attempt, inbound and soft-phone
 * call detail): never the AI vendor or model that wrote them. The stored row keeps both, for our
 * logs and analytics; the tenant-facing formatter strips them.
 */

const VENDOR = /gemini|sarvam|openai|anthropic|claude|gpt|azure|flash|sonnet|haiku/i;

const ANALYSIS: CallAnalysisResult = {
  common: {
    overall_sentiment: { label: 'positive', score: 0.6 },
    turn_sentiments: [],
    key_topics: ['payment date'],
    conversation_quality: { coherence: 0.9, resolution_achieved: true, effectiveness_score: 0.8 },
    summary: 'The customer agreed to pay on Friday.',
  },
  custom: { promised_amount: 5000 },
  _meta: {
    model: 'gemini-2.5-flash',
    provider: 'gemini',
    input: 'transcript',
    latency_ms: 1840,
    prompt_tokens: 1200,
    completion_tokens: 300,
    thinking_tokens: 50,
    analyzed_at: '2026-12-09T07:30:00.000Z',
    fallback_used: true,
    primary: { provider: 'anthropic', model: 'claude-sonnet-4-5', failure: 'rate_limited' },
  },
};

const TRANSCRIPT_META: TranscriptMeta = {
  provider: 'sarvam',
  model: 'saarika:v2.5',
  detected_language: 'hi-IN',
  duration_seconds: 92,
  turn_count: 14,
  latency_ms: 5100,
  transcribed_at: '2026-12-09T07:29:00.000Z',
  source_url: 'https://media.carrier.example/rec/abc.mp3',
  diarization_failed: false,
};

const row = (over: Partial<WebRtcCallRecord> = {}) => ({
  id: 'c1', tenant_id: 't1', account_id: 'a1', caller_id: '+14155550100', destination_phone: '+14155550199',
  provider: 'plivo', provider_call_id: null, status: 'completed', outcome: 'completed',
  error_code: null, error_message: null, initiated_by: null, metadata: {}, recording_requested: true, recording_url: null,
  recording_duration_seconds: 92, analysis_profile_id: 'p1', analysis_status: 'completed',
  call_analysis: ANALYSIS, conversation_log: [], transcript_meta: TRANSCRIPT_META,
  answered_at: null, ended_at: null, duration_seconds: 92, talk_time_seconds: 92,
  created_at: new Date(), updated_at: new Date(),
  ...over,
}) as unknown as WebRtcCallRecord;

describe('a call`s summary and transcript, as a tenant sees them', () => {
  it('name no AI vendor or model anywhere in the response', () => {
    const body = formatWebRtcCallResponse(row(), '/rec', null);
    expect(JSON.stringify(body.call_analysis)).not.toMatch(VENDOR);
    expect(JSON.stringify(body.transcript_meta)).not.toMatch(VENDOR);
    expect(body.call_analysis).not.toHaveProperty('_meta');
  });

  it('keep the summary itself, and what the console reads of the transcript meta', () => {
    const body = formatWebRtcCallResponse(row(), '/rec', null);
    expect(body.call_analysis).toEqual({ common: ANALYSIS.common, custom: ANALYSIS.custom });
    expect(body.transcript_meta).toEqual({
      detected_language: 'hi-IN',
      duration_seconds: 92,
      turn_count: 14,
      transcribed_at: '2026-12-09T07:29:00.000Z',
      diarization_failed: false,
    });
  });

  it('never send the transcriber`s raw recording URL', () => {
    expect(tenantTranscriptMeta(TRANSCRIPT_META)).not.toHaveProperty('source_url');
  });

  it('strip `_meta` off a legacy flat result too, and pass nulls through', () => {
    const legacy = { summary: 'old row', key_topics: ['x'], _meta: { model: 'gpt-4o-mini', provider: 'openai' } };
    expect(tenantCallAnalysis(legacy as unknown as CallAnalysisResult)).toEqual({ summary: 'old row', key_topics: ['x'] });
    expect(tenantCallAnalysis(null)).toBeNull();
    expect(tenantTranscriptMeta(null)).toBeNull();
    const body = formatWebRtcCallResponse(row({ call_analysis: null, transcript_meta: null }), '/rec', null);
    expect(body.call_analysis).toBeNull();
    expect(body.transcript_meta).toBeNull();
  });

  it('leave out `diarization_failed` when the stored meta has none, or not a boolean', () => {
    const { diarization_failed: _d, ...rest } = TRANSCRIPT_META;
    expect(tenantTranscriptMeta(rest)).not.toHaveProperty('diarization_failed');
    const stray = { ...TRANSCRIPT_META, diarization_failed: null } as unknown as TranscriptMeta;
    expect(tenantTranscriptMeta(stray)).not.toHaveProperty('diarization_failed');
    expect(tenantTranscriptMeta([] as unknown as TranscriptMeta)).toBeNull();
  });
});
