/**
 * The analysis runner over the REAL post-call analysis service with a fallback provider (fake
 * AI clients underneath): what a job becomes when one or both providers fail. The service's
 * own tests cover which error it throws; these cover what the worker does with it, so the two
 * cannot drift apart: a fallback must never turn a job the primary alone would retry into a
 * permanent failure, a rate-limited primary must still reach the worker's breaker, and a
 * rate-limited fallback must not (nor requeue the job for free while the primary is billed).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
  createChildLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const { mockJobRepo, mockWebrtcRepo } = vi.hoisted(() => ({
  mockJobRepo: {
    markSkipped: vi.fn(),
    heartbeat: vi.fn(),
    markAnalyzing: vi.fn(),
    persistTranscript: vi.fn(),
    completeWithAnalysis: vi.fn(),
    requeueForRetry: vi.fn(),
    requeueRateLimited: vi.fn(),
    markFailed: vi.fn(),
  },
  mockWebrtcRepo: { findById: vi.fn() },
}));
vi.mock('@magick-agency/db/repositories/dialer-analysis-job.repository', () => ({ dialerAnalysisJobRepository: mockJobRepo }));
vi.mock('@magick-agency/db/repositories/agency-call.repository', () => ({ webrtcCallRepository: mockWebrtcRepo }));
vi.mock('../../../src/transcription/recording-fetcher.js', () => ({
  fetchRecordingBytes: vi.fn().mockResolvedValue({ bytes: Buffer.from('audio'), mimeType: 'audio/wav' }),
}));
vi.mock('@magick-agency/observability/metrics/analysis', () => ({
  dialerAnalysisTotal: { inc: vi.fn() },
  dialerAnalysisDurationSeconds: { observe: vi.fn() },
  dialerTranscriptionAudioSeconds: { observe: vi.fn() },
  setDialerAnalysisQueueDepth: vi.fn(),
}));
vi.mock('../../../src/analytics/posthog.js', () => ({ trackDialerCallAnalyzed: vi.fn() }));
vi.mock('../../../src/analytics/llm-observability.js', () => ({ trackDialerTranscription: vi.fn(), trackDialerLlmAnalysis: vi.fn() }));
vi.mock('../../../src/audit/audit-logger.js', () => ({ auditLogger: { log: vi.fn() } }));

import { DialerAnalysisRunner, type DialerAnalysisConfig } from '../../../src/core/dialer-analysis-runner.js';
import { PostCallAnalysisService } from '../../../src/analysis/analysis.service.js';
import { AiError, type AiClient, type AiErrorKind } from '../../../src/ai/index.js';
import { auditLogger } from '../../../src/audit/audit-logger.js';
import { makeJobRecord } from '../../helpers/dialer-analysis-job.js';
import type { WebRtcCallRecord } from '@magick-agency/db/models/agency-call.model';

const CFG = {
  enabled: true, transcriber: 'gemini', geminiModel: 'gemini-2.5-flash', geminiApiKey: 'k',
  transcribeTimeoutMs: 180000, transcribeWindowSeconds: 600, maxRecordingBytes: 50 * 1024 * 1024,
  minTalkTimeSeconds: 10, recordingWaitMinutes: 30, maxAttempts: 3, maxAttemptsTotal: 8,
  concurrency: 2, pollIntervalMs: 60000, settleSeconds: 15,
} as DialerAnalysisConfig;

const ANSWER = JSON.stringify({
  common: {
    overall_sentiment: { label: 'neutral', score: 0 },
    turn_sentiments: [],
    key_topics: ['payment'],
    conversation_quality: { coherence: 7, resolution_achieved: false, effectiveness_score: 6 },
    summary: 'A call.',
  },
  custom: { promised_to_pay: true },
});

function fakeClient(provider: 'anthropic' | 'gemini', model: string) {
  return {
    provider, model, capabilities: { fileInput: false },
    generateJson: vi.fn(), uploadFile: vi.fn(), deleteFile: vi.fn(),
  };
}

const ok = { text: ANSWER, finish: 'stop', usage: { inputTokens: 100, outputTokens: 20 }, model: 'gemini-3.5-flash' };
const fail = (kind: AiErrorKind, provider: 'anthropic' | 'gemini', status?: number) => new AiError(kind, provider, `${kind} here`, status);

function makeCall(): WebRtcCallRecord {
  return {
    id: 'call-1', tenant_id: 'ten-1', account_id: 'acc-1', caller_id: '+1000', destination_phone: '+1999',
    provider: 'voicelink', provider_call_id: 'p1', provider_request_id: null, telephony_credential_id: null,
    status: 'completed', outcome: 'ended_by_user', error_code: null, error_message: null, initiated_by: 'user-1',
    metadata: {}, recording_requested: true, recording_url: 'https://rec/call-1.wav', recording_duration_seconds: 100,
    answered_at: new Date(), ended_at: new Date(), duration_seconds: 110, talk_time_seconds: 100,
    analysis_profile_id: 'prof-1', analysis_language: null, analysis_status: 'awaiting_recording', call_analysis: null,
    conversation_log: null, transcript_meta: null, analysis_consent: null, analysis_consent_at: null,
    campaign_id: 'camp-1', agency_attempt_id: 'att-1', origin: 'campaign', manual_call_id: null, inbound_call_id: null,
    created_at: new Date(), updated_at: new Date(),
  };
}

const job = () => makeJobRecord({
  profile_id: 'prof-1',
  profile_snapshot: { context: 'debt collection', custom_dimensions: [{ key: 'promised_to_pay', description: 'x', type: 'boolean' }], language_hint: 'en-IN' },
  status: 'transcribing', attempts: 1, attempts_total: 1, claim_generation: 5,
  claimed_at: new Date(), heartbeat_at: new Date(),
});

const transcriber = {
  provider: 'gemini' as const,
  transcribe: vi.fn().mockResolvedValue({
    entries: [
      { role: 'agent', content: 'Hello', start_seconds: 0, end_seconds: 50 },
      { role: 'customer', content: 'Hi', start_seconds: 50, end_seconds: 95 },
    ],
    detectedLanguage: 'English', durationSeconds: 95, model: 'gemini-2.5-flash', diarizationFailed: false,
  }),
};

/** Runs one job through the runner on the real service; the retry backoff is fake time. */
async function runWith(primary: ReturnType<typeof fakeClient>, fallback: ReturnType<typeof fakeClient> | null) {
  const analysisService = new PostCallAnalysisService({
    client: primary as AiClient,
    timeoutMs: 30000,
    maxConversationTurns: 200,
    temperature: null,
    ...(fallback ? { fallback: { client: fallback as AiClient, temperature: 0.3 } } : {}),
  });
  const onRateLimited = vi.fn(() => 120);
  const runner = new DialerAnalysisRunner({ transcriber: transcriber as never, analysisService, config: CFG });
  const outcome = runner.run(job(), { onRateLimited });
  await vi.advanceTimersByTimeAsync(60_000);
  return { outcome: await outcome, onRateLimited };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  mockWebrtcRepo.findById.mockResolvedValue(makeCall());
  for (const fn of Object.values(mockJobRepo)) fn.mockResolvedValue(true);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('DialerAnalysisRunner with a fallback provider (real analysis service)', () => {
  it('primary refuses, fallback answers: completed, the result naming the fallback', async () => {
    const primary = fakeClient('anthropic', 'test-model');
    primary.generateJson.mockRejectedValue(fail('refused', 'anthropic'));
    const fallback = fakeClient('gemini', 'gemini-3.5-flash');
    fallback.generateJson.mockResolvedValue(ok);

    const { outcome } = await runWith(primary, fallback);

    expect(outcome).toBe('completed');
    const stored = mockJobRepo.completeWithAnalysis.mock.calls[0]![3].call_analysis;
    expect(stored._meta).toMatchObject({ provider: 'gemini', fallback_used: true, primary: { failure: 'refused' } });
  });

  it('primary fails three times (5xx), fallback refuses the input: requeued for retry, as without a fallback, naming both', async () => {
    const primary = fakeClient('anthropic', 'test-model');
    primary.generateJson.mockRejectedValue(fail('request_failed', 'anthropic', 503));
    const fallback = fakeClient('gemini', 'gemini-3.5-flash');
    fallback.generateJson.mockRejectedValue(fail('unsupported_input', 'gemini', 400));

    const { outcome } = await runWith(primary, fallback);

    expect(outcome).toBe('retry');
    expect(mockJobRepo.markFailed).not.toHaveBeenCalled();
    const message = mockJobRepo.requeueForRetry.mock.calls[0]![4] as string;
    expect(message).toContain('anthropic test-model: request_failed');
    expect(message).toContain('gemini gemini-3.5-flash: unsupported_input');

    // The same primary failure without a fallback: retried too.
    vi.clearAllMocks();
    for (const fn of Object.values(mockJobRepo)) fn.mockResolvedValue(true);
    expect((await runWith(primary, null)).outcome).toBe('retry');
  });

  it('primary refuses, fallback fails three times (5xx): requeued for retry, not failed', async () => {
    const primary = fakeClient('anthropic', 'test-model');
    primary.generateJson.mockRejectedValue(fail('refused', 'anthropic'));
    const fallback = fakeClient('gemini', 'gemini-3.5-flash');
    fallback.generateJson.mockRejectedValue(fail('request_failed', 'gemini', 500));

    expect((await runWith(primary, fallback)).outcome).toBe('retry');
    expect(mockJobRepo.markFailed).not.toHaveBeenCalled();
  });

  it('both refuse for good: failed at once, the message naming both', async () => {
    const primary = fakeClient('anthropic', 'test-model');
    primary.generateJson.mockRejectedValue(fail('refused', 'anthropic'));
    const fallback = fakeClient('gemini', 'gemini-3.5-flash');
    fallback.generateJson.mockRejectedValue(fail('unsupported_input', 'gemini', 400));

    expect((await runWith(primary, fallback)).outcome).toBe('failed');
    const message = mockJobRepo.markFailed.mock.calls[0]![4] as string;
    expect(message).toContain('anthropic test-model: refused');
    expect(message).toContain('gemini gemini-3.5-flash: unsupported_input');
  });

  it('primary rate-limited: no fallback asked; the breaker hears of it and the job is requeued without an attempt', async () => {
    const primary = fakeClient('anthropic', 'test-model');
    primary.generateJson.mockRejectedValue(fail('rate_limited', 'anthropic', 429));
    const fallback = fakeClient('gemini', 'gemini-3.5-flash');

    const { outcome, onRateLimited } = await runWith(primary, fallback);

    expect(outcome).toBe('rate_limited');
    expect(fallback.generateJson).not.toHaveBeenCalled();
    expect(onRateLimited).toHaveBeenCalledWith(expect.objectContaining({ stage: 'analyze', vendor: 'anthropic', vendorStatus: 429 }));
    expect(mockJobRepo.requeueRateLimited).toHaveBeenCalledOnce();
    expect(mockJobRepo.requeueForRetry).not.toHaveBeenCalled();
  });

  it('primary refuses, fallback rate-limited: failed now on the primary\'s refusal; the breaker never hears of the fallback', async () => {
    const primary = fakeClient('anthropic', 'test-model');
    primary.generateJson.mockRejectedValue(fail('refused', 'anthropic'));
    const fallback = fakeClient('gemini', 'gemini-3.5-flash');
    fallback.generateJson.mockRejectedValue(fail('rate_limited', 'gemini', 429));

    const { outcome, onRateLimited } = await runWith(primary, fallback);

    expect(outcome).toBe('failed');
    expect(onRateLimited).not.toHaveBeenCalled();
    expect(mockJobRepo.requeueRateLimited).not.toHaveBeenCalled();
    const message = mockJobRepo.markFailed.mock.calls[0]![4] as string;
    expect(message).toContain('anthropic test-model: refused');
    expect(message).toContain('gemini gemini-3.5-flash: rate_limited');
  });

  it('primary answers unusably three times, fallback at its spend cap (402): requeued for retry using an attempt; no breaker', async () => {
    const primary = fakeClient('gemini', 'gemini-3.5-flash');
    primary.generateJson.mockResolvedValue({ ...ok, text: '' });
    const fallback = fakeClient('anthropic', 'test-model');
    fallback.generateJson.mockRejectedValue(fail('rate_limited', 'anthropic', 402));

    const { outcome, onRateLimited } = await runWith(primary, fallback);

    expect(outcome).toBe('retry');
    expect(onRateLimited).not.toHaveBeenCalled();
    expect(mockJobRepo.requeueRateLimited).not.toHaveBeenCalled();
    expect(mockJobRepo.requeueForRetry).toHaveBeenCalledOnce();
    expect(primary.generateJson).toHaveBeenCalledTimes(3);
    expect(fallback.generateJson).toHaveBeenCalledOnce();

    // On the last attempt the same pair fails the job: the attempts bound what the primary is billed.
    vi.clearAllMocks();
    for (const fn of Object.values(mockJobRepo)) fn.mockResolvedValue(true);
    const analysisService = new PostCallAnalysisService({
      client: primary as AiClient, timeoutMs: 30000, maxConversationTurns: 200, temperature: null,
      fallback: { client: fallback as AiClient, temperature: null },
    });
    const runner = new DialerAnalysisRunner({ transcriber: transcriber as never, analysisService, config: CFG });
    const last = runner.run({ ...job(), attempts: CFG.maxAttempts }, { onRateLimited });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await last).toBe('failed');
    expect(onRateLimited).not.toHaveBeenCalled();
  });

  it('the claim lost just before the fallback is asked: abandoned, never failed or audited as a provider failure', async () => {
    const primary = fakeClient('anthropic', 'test-model');
    primary.generateJson.mockRejectedValue(fail('request_failed', 'anthropic', 503));
    const fallback = fakeClient('gemini', 'gemini-3.5-flash');
    // Alive while the primary is asked; fenced out once its three requests have failed.
    mockJobRepo.heartbeat.mockImplementation(async () => primary.generateJson.mock.calls.length < 3);

    const { outcome, onRateLimited } = await runWith(primary, fallback);

    expect(outcome).toBe('abandoned');
    expect(primary.generateJson).toHaveBeenCalledTimes(3);
    expect(fallback.generateJson).not.toHaveBeenCalled();
    expect(mockJobRepo.markFailed).not.toHaveBeenCalled();
    expect(mockJobRepo.requeueForRetry).not.toHaveBeenCalled();
    expect(mockJobRepo.requeueRateLimited).not.toHaveBeenCalled();
    expect(onRateLimited).not.toHaveBeenCalled();
    expect(auditLogger.log).not.toHaveBeenCalledWith(expect.objectContaining({ eventType: 'dialer_call.analysis.failed' }));
  });
});
