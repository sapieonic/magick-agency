/**
 * DialerAnalysisRunner unit test.
 *
 * Constructs the runner directly with a mock transcriber + analysis service and
 * drives `run(job)`, asserting the job lifecycle:
 *  - happy path: fetch → transcribe → persistTranscript (BEFORE analyze) →
 *    markAnalyzing → analyze → completeWithAnalysis → metrics/posthog/audit.
 *  - transcript persisted before analysis (ordering).
 *  - RESUME: a populated conversation_log skips fetch/transcribe/persist.
 *  - analysis failure leaves the transcript intact (persist happened, no complete).
 *  - empty transcript ⇒ skipped, NOT failed (no charge, no retry).
 *  - role mapping agent→assistant, customer→user, unknown→user.
 *  - snapshot used, never a live profile lookup, even if the profile was deactivated.
 *  - stale claim_generation write rejected: persist fence false ⇒ abandon.
 *  - truncated recordings (TR1, TR2): an MP3 or WAV is judged by the file's own length,
 *    so a file holding the call is analysed however early its speech ends and a short
 *    file is never transcribed; other bytes by the transcript (identical audio found short
 *    once is transcribed once more, rescuing a transcriber's miss). Identical bytes found
 *    truncated again fail the job, no requeue: by the transcript at once (each verdict is
 *    paid for); by the file only on the next attempt, so it is requeued at most once.
 *  - the runner NEVER throws.
 *
 * Mocking: vi.hoisted + vi.mock with ESM .js imports.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

/*
 * The call fixture is an `agency_calls` row. One case pins that the fetch is handed
 * the VoiceLink recording-host allow-list (and an unconfigured runner hands it an
 * empty one, i.e. fails closed). The B21 suite runs a Plivo call through the real
 * carrier table: Basic auth to the exact media host, and a revoked credential ending
 * the analysis (on the first fetch and on a resumed run's audio re-fetch).
 */
vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
  createChildLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

// ── Repositories ────────────────────────────────────────────────────────────
const { mockJobRepo, mockWebrtcRepo } = vi.hoisted(() => ({
  mockJobRepo: {
    markSkipped: vi.fn().mockResolvedValue(true),
    heartbeat: vi.fn().mockResolvedValue(true),
    markAnalyzing: vi.fn().mockResolvedValue(true),
    persistTranscript: vi.fn().mockResolvedValue(true),
    completeWithAnalysis: vi.fn().mockResolvedValue(true),
    requeueForRetry: vi.fn().mockResolvedValue(true),
    requeueRateLimited: vi.fn().mockResolvedValue(true),
    markFailed: vi.fn().mockResolvedValue(true),
  },
  mockWebrtcRepo: {
    findById: vi.fn(),
  },
}));
vi.mock('@magick-agency/db/repositories/dialer-analysis-job.repository', () => ({
  dialerAnalysisJobRepository: mockJobRepo,
}));
vi.mock('@magick-agency/db/repositories/agency-call.repository', () => ({
  webrtcCallRepository: mockWebrtcRepo,
}));

// ── Recording fetcher ───────────────────────────────────────────────────────
const { mockFetchRecordingBytes } = vi.hoisted(() => ({
  mockFetchRecordingBytes: vi.fn().mockResolvedValue({ bytes: Buffer.from('audio'), mimeType: 'audio/wav' }),
}));
vi.mock('../../../src/transcription/recording-fetcher.js', () => ({
  fetchRecordingBytes: mockFetchRecordingBytes,
}));

// ── Metrics ─────────────────────────────────────────────────────────────────
vi.mock('@magick-agency/observability/metrics/analysis', () => ({
  dialerAnalysisTotal: { inc: vi.fn() },
  dialerAnalysisDurationSeconds: { observe: vi.fn() },
  dialerTranscriptionAudioSeconds: { observe: vi.fn() },
  setDialerAnalysisQueueDepth: vi.fn(),
  trackTenantAiTokens: vi.fn(),
  trackTenantTranscriptionSeconds: vi.fn(),
}));

// ── Analytics ───────────────────────────────────────────────────────────────
const { mockTrackDialerCallAnalyzed, mockTrackDialerTranscription, mockTrackDialerLlmAnalysis } = vi.hoisted(() => ({
  mockTrackDialerCallAnalyzed: vi.fn(),
  mockTrackDialerTranscription: vi.fn(),
  mockTrackDialerLlmAnalysis: vi.fn(),
}));
vi.mock('../../../src/analytics/posthog.js', () => ({
  trackDialerCallAnalyzed: mockTrackDialerCallAnalyzed,
}));
vi.mock('../../../src/analytics/llm-observability.js', () => ({
  trackDialerTranscription: mockTrackDialerTranscription,
  trackDialerLlmAnalysis: mockTrackDialerLlmAnalysis,
}));

const { mockTrackRecordingFetchFailure } = vi.hoisted(() => ({ mockTrackRecordingFetchFailure: vi.fn() }));
vi.mock('@magick-agency/observability/metrics/voice', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackRecordingFetchFailure: mockTrackRecordingFetchFailure,
}));

// ── The talking style store (only `release`: a skipped job's taken place) ─────
const { mockStyleRepo } = vi.hoisted(() => ({ mockStyleRepo: { release: vi.fn().mockResolvedValue(true) } }));
vi.mock('../../../src/db/repositories/agency.repository.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  agencyCallStyleRepository: mockStyleRepo,
}));

// ── Audit ───────────────────────────────────────────────────────────────────
const { mockAuditLogger } = vi.hoisted(() => ({ mockAuditLogger: { log: vi.fn() } }));
vi.mock('../../../src/audit/audit-logger.js', () => ({ auditLogger: mockAuditLogger }));

import { createHash } from 'node:crypto';
import { dialerAnalysisTotal, trackTenantAiTokens, trackTenantTranscriptionSeconds } from '@magick-agency/observability/metrics/analysis';
import {
  ANALYSIS_TOO_SHORT,
  DialerAnalysisRunner,
  fileIsShort,
  formatTruncatedAudio,
  rateLimitCauseOf,
  toAnalysisEntries,
  truncatedAudioOf,
  type DialerAnalysisConfig,
} from '../../../src/core/dialer-analysis-runner.js';
import { TranscriptionError } from '../../../src/transcription/types.js';
import { RecordingByteBudget } from '../../../src/core/recording-byte-budget.js';
import { AiError } from '../../../src/ai/index.js';
import { createRecordingAccessResolver } from '../../../src/telephony/recording-access.js';
import { CredentialUnavailableError, type CredentialUnavailableKind } from '../../../src/telephony/credentials/credential-service.js';
import { Secret } from '../../../src/telephony/credentials/secret.js';
import { RUNNER_CONFIG as CFG, makeAnalysedCall as makeCall, makeClaimedJob as makeJob } from '../../helpers/dialer-analysis-job.js';
import { mp3Recording, wavRecording } from '../../helpers/recording-audio.js';
import type { WebRtcCallRecord } from '@magick-agency/db/models/agency-call.model';
import type { CallAnalysisResult } from '@magick-agency/db/models/call.model';

function analysisResult(): CallAnalysisResult {
  return {
    common: {
      overall_sentiment: { label: 'positive', score: 0.7 },
      turn_sentiments: [],
      key_topics: ['payment'],
      conversation_quality: { coherence: 8, resolution_achieved: true, effectiveness_score: 7 },
      summary: 's',
    },
    custom: { promised_to_pay: true },
    _meta: { model: 'gpt-4o-mini', provider: 'openai', latency_ms: 100, prompt_tokens: 10, completion_tokens: 5, analyzed_at: new Date().toISOString() },
  };
}

function makeTranscriber(over: Record<string, unknown> = {}) {
  return {
    provider: 'gemini' as const,
    transcribe: vi.fn().mockResolvedValue({
      entries: [
        { role: 'agent', content: 'Hello', start_seconds: 0, end_seconds: 50 },
        { role: 'customer', content: 'Hi', start_seconds: 50, end_seconds: 95 },
      ],
      detectedLanguage: 'English',
      durationSeconds: 95,
      model: 'gemini-2.5-flash',
      diarizationFailed: false,
    }),
    ...over,
  };
}

function makeAnalysisService(result = analysisResult()) {
  return { analyze: vi.fn().mockResolvedValue(result) };
}

/** Successive fetches return these bodies in turn; the last one repeats. */
function fetchReturns(...bodies: string[]): void {
  let n = 0;
  mockFetchRecordingBytes.mockImplementation(async () => ({
    bytes: Buffer.from(bodies[Math.min(n++, bodies.length - 1)]!),
    mimeType: 'audio/wav',
  }));
}

/** The fingerprint the runner keeps of a fetched body. */
function fingerprint(body: string): { bytes: number; sha256: string } {
  const bytes = Buffer.from(body);
  return { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}

/** A transcript covering 40 s of the call's 100 s: short of the 80 % a complete one covers. */
const SHORT = {
  entries: [{ role: 'agent', content: 'hi', start_seconds: 0, end_seconds: 40 }],
  detectedLanguage: 'English', durationSeconds: 40, model: 'gemini-2.5-flash', diarizationFailed: false,
};
/** A transcript covering the call. */
const FULL = {
  entries: [{ role: 'agent', content: 'full call', start_seconds: 0, end_seconds: 98 }],
  detectedLanguage: 'English', durationSeconds: 98, model: 'gemini-2.5-flash', diarizationFailed: false,
};

/** The config with `n` in-attempt re-fetches and no wait before them. */
const retries = (n: number) => ({ ...CFG, recordingFetchRetries: n, recordingFetchRetryDelaySeconds: 0 } as DialerAnalysisConfig);

/** A runner whose transcriber is this mock. */
function runner(transcribe: ReturnType<typeof vi.fn>, cfg: DialerAnalysisConfig = CFG): DialerAnalysisRunner {
  return new DialerAnalysisRunner({
    transcriber: makeTranscriber({ transcribe }) as never,
    analysisService: makeAnalysisService() as never,
    config: cfg,
  });
}

/** The tag the requeue just wrote, read back as the next attempt reads it. */
const requeuedTag = () => truncatedAudioOf({ error_code: 'AUDIO_TOO_SHORT', error_message: mockJobRepo.requeueForRetry.mock.calls[0]![4] });

/** The audio the transcriber's `n`th call was handed, as text. */
function transcribedBody(transcribe: ReturnType<typeof vi.fn>, n: number): string {
  return (transcribe.mock.calls[n]![0] as { audio: Buffer }).audio.toString();
}

beforeEach(() => {
  vi.clearAllMocks();
  mockFetchRecordingBytes.mockReset();
  mockFetchRecordingBytes.mockResolvedValue({ bytes: Buffer.from('audio'), mimeType: 'audio/wav' });
  mockWebrtcRepo.findById.mockResolvedValue(makeCall());
  mockJobRepo.markSkipped.mockResolvedValue(true);
  mockJobRepo.heartbeat.mockResolvedValue(true);
  mockJobRepo.markAnalyzing.mockResolvedValue(true);
  mockJobRepo.persistTranscript.mockResolvedValue(true);
  mockJobRepo.completeWithAnalysis.mockResolvedValue(true);
});

describe('DialerAnalysisRunner.run', () => {
  // SEC130: Gemini reports its thinking apart from (and bills it on top of) its completion count.
  it("counts Gemini's thinking tokens into the tenant's billed output, and no one else's", async () => {
    const withThinking = (provider: string) => {
      const r = analysisResult();
      return { ...r, _meta: { ...r._meta, provider, thinking_tokens: 7 } } as ReturnType<typeof analysisResult>;
    };
    for (const [provider, completion] of [['gemini', 12], ['anthropic', 5]] as const) {
      vi.mocked(trackTenantAiTokens).mockClear();
      const runner = new DialerAnalysisRunner({ transcriber: makeTranscriber() as never, analysisService: makeAnalysisService(withThinking(provider)) as never, config: CFG });
      expect(await runner.run(makeJob())).toBe('completed');
      expect(vi.mocked(trackTenantAiTokens).mock.calls).toEqual([['ten-1', 'prompt', 10], ['ten-1', 'completion', completion]]);
    }
  });

  it('happy path: fetch → transcribe → persistTranscript → analyze → complete', async () => {
    const transcriber = makeTranscriber();
    const analysisService = makeAnalysisService();
    const runner = new DialerAnalysisRunner({ transcriber: transcriber as never, analysisService: analysisService as never, config: CFG });

    await runner.run(makeJob());

    expect(mockFetchRecordingBytes).toHaveBeenCalledOnce();
    expect(transcriber.transcribe).toHaveBeenCalledOnce();
    expect(mockJobRepo.persistTranscript).toHaveBeenCalledOnce();
    expect(mockJobRepo.markAnalyzing).toHaveBeenCalledWith('job-1', 5);
    expect(analysisService.analyze).toHaveBeenCalledOnce();
    expect(mockJobRepo.completeWithAnalysis).toHaveBeenCalledOnce();
    // analysis_audio_seconds = min(recording 100, transcriber 95) = 95
    expect(mockJobRepo.completeWithAnalysis.mock.calls[0]![3].analysis_audio_seconds).toBe(95);
    expect(mockTrackDialerCallAnalyzed).toHaveBeenCalledOnce();
    expect(mockTrackDialerLlmAnalysis).toHaveBeenCalledOnce();
    // Per-tenant usage (SEC130): the transcript's audio and the analysis's tokens, on the job's tenant.
    expect(vi.mocked(trackTenantTranscriptionSeconds).mock.calls).toEqual([['ten-1', 95]]);
    expect(vi.mocked(trackTenantAiTokens).mock.calls).toEqual([['ten-1', 'prompt', 10], ['ten-1', 'completion', 5]]);
    expect(mockAuditLogger.log).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'dialer_call.analysis.completed' }));
    expect(mockJobRepo.markFailed).not.toHaveBeenCalled();
  });

  it('hands the fetch the VoiceLink recording-host allow-list (empty = fail closed when unconfigured)', async () => {
    const hosts = ['recordings.voicelink.test'];
    await new DialerAnalysisRunner({
      transcriber: makeTranscriber() as never, analysisService: makeAnalysisService() as never, config: CFG, recordingHosts: hosts,
    }).run(makeJob());
    expect(mockFetchRecordingBytes).toHaveBeenLastCalledWith('https://rec/call-1.wav', expect.objectContaining({ allowedHosts: hosts }));
    // No credential id is passed any more.
    expect(mockFetchRecordingBytes.mock.calls[0]![1]).not.toHaveProperty('telephonyCredentialId');

    await new DialerAnalysisRunner({
      transcriber: makeTranscriber() as never, analysisService: makeAnalysisService() as never, config: CFG,
    }).run(makeJob());
    expect(mockFetchRecordingBytes).toHaveBeenLastCalledWith('https://rec/call-1.wav', expect.objectContaining({ allowedHosts: [] }));
  });

  // docs/twilio.md TW14: the access's check of the first URL goes to the fetch, which applies it
  // before any request (`recording-url-allowed.test.ts`).
  it('hands the fetch the access`s urlAllowed, when the access has one', async () => {
    const urlAllowed = vi.fn(() => false);
    await new DialerAnalysisRunner({
      transcriber: makeTranscriber() as never, analysisService: makeAnalysisService() as never, config: CFG,
      resolveRecordingAccess: async () => ({ allowedHosts: ['rec'], headers: {}, exactHosts: true, urlAllowed }),
    }).run(makeJob());
    expect(mockFetchRecordingBytes).toHaveBeenLastCalledWith('https://rec/call-1.wav', expect.objectContaining({ urlAllowed }));

    await new DialerAnalysisRunner({
      transcriber: makeTranscriber() as never, analysisService: makeAnalysisService() as never, config: CFG,
      resolveRecordingAccess: async () => ({ allowedHosts: ['rec'], headers: {}, exactHosts: true }),
    }).run(makeJob());
    expect(mockFetchRecordingBytes.mock.calls.at(-1)![1]).not.toHaveProperty('urlAllowed');
  });

  describe('a BYOC (Plivo) recording on the tenant credential (B21)', () => {
    const AUTH = `Basic ${Buffer.from('MAXXXXXXXXXXXXXXXXXX:tok_abcdefghijklmnop').toString('base64')}`;
    const plivoCall = (over: Partial<WebRtcCallRecord> = {}) => makeCall({
      provider: 'plivo', telephony_credential_id: 'cred-1',
      recording_url: 'https://media.plivo.com/v1/Account/MAXXXXXXXXXXXXXXXXXX/Recording/r.mp3', ...over,
    });
    function credentials(kind: CredentialUnavailableKind | null = null) {
      return {
        resolve: vi.fn(async (id: string) => {
          if (kind) throw new CredentialUnavailableError(id, kind, kind);
          return {
            id, tenantId: 'ten-1', provider: 'plivo', accountRef: 'MAXXXXXXXXXXXXXXXXXX', publicConfig: {},
            version: 1, secret: new Secret({ auth_token: 'tok_abcdefghijklmnop' }), previous: [],
          };
        }),
      };
    }
    const runner = (creds: ReturnType<typeof credentials>, analysisService: object = makeAnalysisService()) =>
      new DialerAnalysisRunner({
        transcriber: makeTranscriber() as never, analysisService: analysisService as never, config: CFG,
        resolveRecordingAccess: createRecordingAccessResolver({ voicelinkHosts: ['rec'], credentials: () => creds }),
      });

    it("fetches with Basic auth to Plivo's media hosts (media.plivo.com and its subdomains), the credential resolved for recording", async () => {
      mockWebrtcRepo.findById.mockResolvedValue(plivoCall());
      const creds = credentials();
      expect(await runner(creds).run(makeJob())).toBe('completed');
      expect(creds.resolve).toHaveBeenCalledWith('cred-1', 'recording');
      expect(mockFetchRecordingBytes.mock.calls[0]![1]).toEqual({
        // No `exactHosts`: exact-or-subdomain of media.plivo.com (PL6 as amended 2026-11-18).
        allowedHosts: ['media.plivo.com'], headers: { Authorization: AUTH },
        maxBytes: CFG.maxRecordingBytes, timeoutMs: CFG.recordingFetchTimeoutMs, provider: 'plivo',
      });
    });

    it('a revoked credential ends the analysis: failed at once, nothing fetched, no retry', async () => {
      mockWebrtcRepo.findById.mockResolvedValue(plivoCall());
      expect(await runner(credentials('status')).run(makeJob())).toBe('failed');
      expect(mockFetchRecordingBytes).not.toHaveBeenCalled();
      expect(mockJobRepo.markFailed).toHaveBeenCalledWith('job-1', 'call-1', 5, 'TRANSCRIPTION_FAILED', expect.stringContaining('credential_unavailable'));
      expect(mockJobRepo.requeueForRetry).not.toHaveBeenCalled();
    });

    it('a credential revoked before the audio re-fetch of a resumed run ends it too', async () => {
      mockWebrtcRepo.findById.mockResolvedValue(plivoCall({
        conversation_log: [{ role: 'agent', content: 'prior' }],
        transcript_meta: { provider: 'gemini', model: 'm', detected_language: 'en', duration_seconds: 90, turn_count: 1, latency_ms: 1, transcribed_at: new Date().toISOString() },
      }));
      const analysisService = { ...makeAnalysisService(), needsAudio: true };
      expect(await runner(credentials('status'), analysisService).run(makeJob())).toBe('failed');
      expect(mockFetchRecordingBytes).not.toHaveBeenCalled();
      expect(analysisService.analyze).not.toHaveBeenCalled();
    });

    it('a Plivo call with no pinned credential fails without asking the store (no fallback, B20)', async () => {
      mockWebrtcRepo.findById.mockResolvedValue(plivoCall({ telephony_credential_id: null }));
      const creds = credentials();
      expect(await runner(creds).run(makeJob())).toBe('failed');
      expect(creds.resolve).not.toHaveBeenCalled();
      expect(mockFetchRecordingBytes).not.toHaveBeenCalled();
    });

    it('a refused access counts access_refused; an access that throws (not a refusal) counts access_error (RC3)', async () => {
      mockWebrtcRepo.findById.mockResolvedValue(plivoCall());
      mockTrackRecordingFetchFailure.mockClear();
      await runner(credentials('status')).run(makeJob());
      expect(mockTrackRecordingFetchFailure).toHaveBeenCalledWith('plivo', 'analysis', 'access_refused');

      mockTrackRecordingFetchFailure.mockClear();
      const broken = new DialerAnalysisRunner({
        transcriber: makeTranscriber() as never, analysisService: makeAnalysisService() as never, config: CFG,
        resolveRecordingAccess: vi.fn().mockRejectedValue(new Error('connection terminated unexpectedly')),
      });
      await broken.run(makeJob());
      expect(mockTrackRecordingFetchFailure).toHaveBeenCalledWith('plivo', 'analysis', 'access_error');
      expect(mockTrackRecordingFetchFailure).toHaveBeenCalledOnce();
      expect(mockFetchRecordingBytes).not.toHaveBeenCalled();
    });

    it('a keyring fault (unopenable) is retried, not failed: an operator can fix it', async () => {
      mockWebrtcRepo.findById.mockResolvedValue(plivoCall());
      expect(await runner(credentials('unopenable')).run(makeJob())).toBe('retry');
      expect(mockJobRepo.requeueForRetry).toHaveBeenCalledOnce();
      expect(mockJobRepo.markFailed).not.toHaveBeenCalled();
    });
  });

  it('persists the transcript BEFORE calling analyze', async () => {
    const order: string[] = [];
    mockJobRepo.persistTranscript.mockImplementation(async () => { order.push('persist'); return true; });
    const analysisService = { analyze: vi.fn().mockImplementation(async () => { order.push('analyze'); return analysisResult(); }) };
    const runner = new DialerAnalysisRunner({ transcriber: makeTranscriber() as never, analysisService: analysisService as never, config: CFG });

    await runner.run(makeJob());

    expect(order).toEqual(['persist', 'analyze']);
  });

  it('abandons immediately when a transcription-progress heartbeat is fenced out', async () => {
    mockJobRepo.heartbeat
      .mockResolvedValueOnce(true)  // post-fetch heartbeat
      .mockResolvedValueOnce(false); // MAX_TOKENS/split progress heartbeat
    const transcribe = vi.fn().mockImplementation(async (_req, onProgress) => {
      await onProgress(0);
      throw new Error('should be replaced by the stale-claim signal');
    });
    const runner = new DialerAnalysisRunner({
      transcriber: makeTranscriber({ transcribe }) as never,
      analysisService: makeAnalysisService() as never,
      config: CFG,
    });

    await runner.run(makeJob());

    expect(mockJobRepo.persistTranscript).not.toHaveBeenCalled();
    expect(mockJobRepo.requeueForRetry).not.toHaveBeenCalled();
    expect(mockJobRepo.markFailed).not.toHaveBeenCalled();
  });

  it('RESUME: a populated conversation_log skips fetch/transcribe/persist', async () => {
    mockWebrtcRepo.findById.mockResolvedValue(makeCall({
      conversation_log: [{ role: 'agent', content: 'prior' }],
      transcript_meta: { provider: 'gemini', model: 'gemini-2.5-flash', detected_language: 'English', duration_seconds: 90, turn_count: 1, latency_ms: 10, transcribed_at: new Date().toISOString() },
    }));
    const transcriber = makeTranscriber();
    const analysisService = makeAnalysisService();
    const runner = new DialerAnalysisRunner({ transcriber: transcriber as never, analysisService: analysisService as never, config: CFG });

    await runner.run(makeJob());

    expect(mockFetchRecordingBytes).not.toHaveBeenCalled();
    expect(transcriber.transcribe).not.toHaveBeenCalled();
    expect(mockJobRepo.persistTranscript).not.toHaveBeenCalled();
    expect(mockJobRepo.markAnalyzing).toHaveBeenCalledOnce();
    expect(analysisService.analyze).toHaveBeenCalledOnce();
    expect(mockJobRepo.completeWithAnalysis).toHaveBeenCalledOnce();
  });

  it('audio analysis: the recording fetched for transcription is handed to analyze, with no second fetch', async () => {
    const analysisService = { ...makeAnalysisService(), needsAudio: true };
    const runner = new DialerAnalysisRunner({ transcriber: makeTranscriber() as never, analysisService: analysisService as never, config: CFG });

    await runner.run(makeJob());

    expect(mockFetchRecordingBytes).toHaveBeenCalledOnce();
    expect(analysisService.analyze.mock.calls[0]![3]).toMatchObject({
      audio: { bytes: Buffer.from('audio'), mimeType: 'audio/wav' },
    });
    expect(mockJobRepo.completeWithAnalysis).toHaveBeenCalledOnce();
  });

  it('audio analysis on RESUME: fetches the recording again (same allow-list), still skips transcription', async () => {
    mockWebrtcRepo.findById.mockResolvedValue(makeCall({
      conversation_log: [{ role: 'agent', content: 'prior' }],
      transcript_meta: { provider: 'gemini', model: 'gemini-2.5-flash', detected_language: 'English', duration_seconds: 90, turn_count: 1, latency_ms: 10, transcribed_at: new Date().toISOString() },
    }));
    const transcriber = makeTranscriber();
    const analysisService = { ...makeAnalysisService(), needsAudio: true };
    const runner = new DialerAnalysisRunner({
      transcriber: transcriber as never, analysisService: analysisService as never, config: CFG, recordingHosts: ['rec'],
    });

    await runner.run(makeJob());

    expect(transcriber.transcribe).not.toHaveBeenCalled();
    expect(mockFetchRecordingBytes).toHaveBeenCalledOnce();
    expect(mockFetchRecordingBytes.mock.calls[0]![0]).toBe('https://rec/call-1.wav');
    expect(mockFetchRecordingBytes.mock.calls[0]![1]).toEqual({
      allowedHosts: ['rec'], maxBytes: CFG.maxRecordingBytes, timeoutMs: CFG.recordingFetchTimeoutMs, provider: 'voicelink',
    });
    expect(analysisService.analyze.mock.calls[0]![3]).toHaveProperty('audio');
    expect(mockJobRepo.completeWithAnalysis).toHaveBeenCalledOnce();
  });

  // The audio and the transcript must be the same file.
  it('audio analysis on RESUME: refetches the URL the transcript was made from', async () => {
    mockWebrtcRepo.findById.mockResolvedValue(makeCall({
      conversation_log: [{ role: 'agent', content: 'prior' }],
      transcript_meta: {
        provider: 'gemini', model: 'gemini-2.5-flash', detected_language: 'English', duration_seconds: 90,
        turn_count: 1, latency_ms: 10, transcribed_at: new Date().toISOString(), source_url: 'https://rec/first.wav',
      },
    }));
    const analysisService = { ...makeAnalysisService(), needsAudio: true };
    await new DialerAnalysisRunner({ transcriber: makeTranscriber() as never, analysisService: analysisService as never, config: CFG }).run(makeJob());

    expect(mockFetchRecordingBytes.mock.calls[0]![0]).toBe('https://rec/first.wav');
  });

  it('audio analysis on RESUME: abandons when the claim is fenced out during the refetch', async () => {
    mockWebrtcRepo.findById.mockResolvedValue(makeCall({
      conversation_log: [{ role: 'agent', content: 'prior' }],
      transcript_meta: { provider: 'gemini', model: 'gemini-2.5-flash', detected_language: 'English', duration_seconds: 90, turn_count: 1, latency_ms: 10, transcribed_at: new Date().toISOString() },
    }));
    mockJobRepo.heartbeat
      .mockResolvedValueOnce(true)   // after markAnalyzing
      .mockResolvedValueOnce(false); // after the refetch
    const analysisService = { ...makeAnalysisService(), needsAudio: true };
    await new DialerAnalysisRunner({ transcriber: makeTranscriber() as never, analysisService: analysisService as never, config: CFG }).run(makeJob());

    expect(mockFetchRecordingBytes).toHaveBeenCalledOnce();
    expect(analysisService.analyze).not.toHaveBeenCalled();
    expect(mockJobRepo.requeueForRetry).not.toHaveBeenCalled();
    expect(mockJobRepo.markFailed).not.toHaveBeenCalled();
  });

  it('a slow analysis heartbeats the claim, and a fenced heartbeat abandons the run', async () => {
    const analysisService = {
      analyze: vi.fn().mockImplementation(async (_id, _log, _cfg, opts: { heartbeat: () => Promise<void> }) => {
        await opts.heartbeat();
        mockJobRepo.heartbeat.mockResolvedValueOnce(false);
        await opts.heartbeat();
        return analysisResult();
      }),
    };
    await new DialerAnalysisRunner({ transcriber: makeTranscriber() as never, analysisService: analysisService as never, config: CFG }).run(makeJob());

    expect(mockJobRepo.heartbeat).toHaveBeenLastCalledWith('job-1', 5);
    expect(mockJobRepo.completeWithAnalysis).not.toHaveBeenCalled();
    expect(mockJobRepo.requeueForRetry).not.toHaveBeenCalled();
    expect(mockJobRepo.markFailed).not.toHaveBeenCalled();
  });

  it('transcript analysis (the default) is never handed the recording', async () => {
    const analysisService = makeAnalysisService();
    const runner = new DialerAnalysisRunner({ transcriber: makeTranscriber() as never, analysisService: analysisService as never, config: CFG });

    await runner.run(makeJob());

    expect(analysisService.analyze.mock.calls[0]![3]).not.toHaveProperty('audio');
  });

  it('analysis failure leaves the transcript intact (persist happened, no complete, requeue)', async () => {
    const analysisService = { analyze: vi.fn().mockRejectedValue(new Error('LLM down')) };
    const runner = new DialerAnalysisRunner({ transcriber: makeTranscriber() as never, analysisService: analysisService as never, config: CFG });

    await runner.run(makeJob({ attempts: 1 }));

    expect(mockJobRepo.persistTranscript).toHaveBeenCalledOnce();
    expect(mockJobRepo.completeWithAnalysis).not.toHaveBeenCalled();
    // attempts (1) < maxAttempts (3) ⇒ retryable requeue, not markFailed.
    expect(mockJobRepo.requeueForRetry).toHaveBeenCalledOnce();
    expect(mockJobRepo.markFailed).not.toHaveBeenCalled();
  });

  it('empty transcript ⇒ skipped, NOT failed', async () => {
    const transcriber = makeTranscriber({
      transcribe: vi.fn().mockResolvedValue({ entries: [], detectedLanguage: 'unknown', durationSeconds: 0, model: 'gemini-2.5-flash', diarizationFailed: false }),
    });
    const runner = new DialerAnalysisRunner({ transcriber: transcriber as never, analysisService: makeAnalysisService() as never, config: CFG });

    await runner.run(makeJob());

    expect(mockJobRepo.markSkipped).toHaveBeenCalledWith('job-1', 'call-1', 5, 'TRANSCRIPTION_EMPTY', expect.any(String));
    expect(mockJobRepo.markFailed).not.toHaveBeenCalled();
    expect(mockJobRepo.completeWithAnalysis).not.toHaveBeenCalled();
  });

  it('truncated fetch (duration shortfall) ⇒ retryable AUDIO_TOO_SHORT requeue', async () => {
    // recording_duration 100, transcript only covers ~40s (< 80%).
    await runner(vi.fn().mockResolvedValue(SHORT)).run(makeJob({ attempts: 1 }));

    // Transcript persisted first? No — the cross-check throws before persist.
    expect(mockJobRepo.persistTranscript).not.toHaveBeenCalled();
    expect(mockJobRepo.requeueForRetry).toHaveBeenCalledWith('job-1', 5, expect.any(Number), 'AUDIO_TOO_SHORT', expect.any(String));
  });

  // ── pre-finalization race: in-attempt re-fetch ────────────────────────────
  // A carrier can serve `recording_url` a moment before the file is finalized, so
  // the first fetch returns truncated audio. These retries re-fetch WITHOUT burning
  // a job attempt (a late-finalizing carrier isn't a failure of the job).

  it('re-fetches a truncated recording in-attempt and succeeds on the retry', async () => {
    // First fetch is truncated (40s of 100s), second returns the full (longer) recording.
    fetchReturns('short audio', 'the whole recording');
    const transcribe = vi.fn().mockResolvedValueOnce(SHORT).mockResolvedValueOnce(FULL);

    await runner(transcribe, retries(2)).run(makeJob({ attempts: 1 }));

    expect(transcribe).toHaveBeenCalledTimes(2);
    // The second transcription was of the re-fetched (different) audio.
    expect(transcribedBody(transcribe, 1)).toBe('the whole recording');
    // The retry is transparent: the job completes normally and never burns an attempt.
    expect(mockJobRepo.persistTranscript).toHaveBeenCalledTimes(1);
    expect(mockJobRepo.completeWithAnalysis).toHaveBeenCalledTimes(1);
    expect(mockJobRepo.requeueForRetry).not.toHaveBeenCalled();
    expect(mockJobRepo.markFailed).not.toHaveBeenCalled();
  });

  it('re-transcribes IDENTICAL audio once when its first transcript came back short, and succeeds (a transcriber miss, TR1)', async () => {
    // The file is complete and every fetch returns the same bytes, but the first
    // transcript stops at 40 s of 100 s (an early stop, squeezed timestamps). The second
    // transcription of the very same bytes covers the call.
    const transcribe = vi.fn().mockResolvedValueOnce(SHORT).mockResolvedValueOnce(FULL);

    expect(await runner(transcribe, retries(2)).run(makeJob({ attempts: 1 }))).toBe('completed');

    expect(mockFetchRecordingBytes).toHaveBeenCalledTimes(2);
    expect(transcribe).toHaveBeenCalledTimes(2);
    expect(transcribedBody(transcribe, 0)).toBe('audio');
    expect(transcribedBody(transcribe, 1)).toBe('audio');
    expect(mockJobRepo.persistTranscript).toHaveBeenCalledTimes(1);
    expect(mockJobRepo.persistTranscript.mock.calls[0]![3].conversation_log).toEqual(FULL.entries);
    expect(mockJobRepo.completeWithAnalysis).toHaveBeenCalledTimes(1);
    expect(mockJobRepo.requeueForRetry).not.toHaveBeenCalled();
    expect(mockJobRepo.markFailed).not.toHaveBeenCalled();
  });

  it('gives up as retryable AUDIO_TOO_SHORT once the in-attempt re-fetches are exhausted', async () => {
    // Always truncated — the carrier is still writing (each fetch differs) but never
    // finishes within the retry window, so every fetch is new audio and transcribed.
    fetchReturns('audio 1', 'audio 12', 'audio 123');
    const transcribe = vi.fn().mockResolvedValue(SHORT);

    await runner(transcribe, retries(2)).run(makeJob({ attempts: 1 }));

    expect(transcribe).toHaveBeenCalledTimes(3); // initial + 2 retries
    expect(mockJobRepo.persistTranscript).not.toHaveBeenCalled();
    // Still retryable — the job backs off and tries again later, not terminal. The
    // message carries the last audio transcribed (found short once), for the next attempt.
    expect(mockJobRepo.requeueForRetry).toHaveBeenCalledWith('job-1', 5, expect.any(Number), 'AUDIO_TOO_SHORT', expect.any(String));
    expect(requeuedTag()).toEqual({ ...fingerprint('audio 123'), coveredSeconds: 40, shortCount: 1, lengthFrom: 'transcript' });
  });

  // ── identical audio, judged by its transcript: twice, then final (TR1, TR2) ──
  // These bodies are not audio the runner can measure, so the transcript is the measure.
  // A transcription is paid for. Identical audio found short once is transcribed once
  // more (the transcriber may have missed on a complete file); found short again, the
  // carrier is not changing the file, and the job fails at once: no further re-fetch, no
  // requeue (TR2).

  describe('a re-fetch that returns audio already found truncated (transcript fallback)', () => {
    /** The job as its previous attempt left it: requeued AUDIO_TOO_SHORT with that audio's fingerprint and count. */
    const requeuedShort = (body: string, shortCount: number, coveredSeconds = 40) => makeJob({
      attempts: 2,
      error_code: 'AUDIO_TOO_SHORT',
      error_message: `transcribed 40s of an expected 100s recording after 2 re-fetch(es) (likely a truncated fetch) ${formatTruncatedAudio({ ...fingerprint(body), coveredSeconds, shortCount, lengthFrom: 'transcript' })}`,
    });
    /** The fingerprint the final failure wrote, read back. */
    const failedTag = () => truncatedAudioOf({ error_code: 'AUDIO_TOO_SHORT', error_message: mockJobRepo.markFailed.mock.calls[0]![4] });

    it('is transcribed twice, then the job fails at once: no further re-fetch, no requeue', async () => {
      // The default fetch returns the same bytes every time: the file is not changing.
      const transcribe = vi.fn().mockResolvedValue(SHORT);

      expect(await runner(transcribe, retries(3)).run(makeJob({ attempts: 1 }))).toBe('failed');

      expect(mockFetchRecordingBytes).toHaveBeenCalledTimes(2); // not the 3rd and 4th
      expect(transcribe).toHaveBeenCalledTimes(2);
      expect(mockJobRepo.persistTranscript).not.toHaveBeenCalled();
      expect(mockJobRepo.requeueForRetry).not.toHaveBeenCalled();
      expect(mockJobRepo.markFailed).toHaveBeenCalledWith('job-1', 'call-1', 5, 'AUDIO_TOO_SHORT', expect.stringMatching(/^recording unchanged since it was found truncated \(transcribed 40s of an expected 100s recording\); not retried /));
      expect(failedTag()).toEqual({ ...fingerprint('audio'), coveredSeconds: 40, shortCount: 2, lengthFrom: 'transcript' });
      expect(mockAuditLogger.log).toHaveBeenCalledWith(expect.objectContaining({
        eventType: 'dialer_call.analysis.failed',
        eventData: expect.objectContaining({ error_code: 'AUDIO_TOO_SHORT', retryable: false, exhausted: false }),
      }));
    });

    it('changed audio still short is re-fetched as before, and a finished file then succeeds', async () => {
      fetchReturns('short audio', 'longer audio', 'the whole recording');
      const transcribe = vi.fn().mockResolvedValueOnce(SHORT).mockResolvedValueOnce(SHORT).mockResolvedValueOnce(FULL);

      expect(await runner(transcribe, retries(3)).run(makeJob({ attempts: 1 }))).toBe('completed');

      expect(mockFetchRecordingBytes).toHaveBeenCalledTimes(3);
      expect(transcribe).toHaveBeenCalledTimes(3);
      expect(transcribedBody(transcribe, 2)).toBe('the whole recording');
      expect(mockJobRepo.persistTranscript).toHaveBeenCalledOnce();
      expect(mockJobRepo.persistTranscript.mock.calls[0]![3].conversation_log).toEqual(FULL.entries);
      expect(mockJobRepo.completeWithAnalysis).toHaveBeenCalledOnce();
      expect(mockJobRepo.requeueForRetry).not.toHaveBeenCalled();
      expect(mockJobRepo.markFailed).not.toHaveBeenCalled();
    });

    it('across attempts: the count rides in the requeue, and the next attempt\'s second short transcript of the same bytes fails the job', async () => {
      // No in-attempt re-fetch: each attempt fetches once, and gets the same bytes.
      const transcribe = vi.fn().mockResolvedValue(SHORT);

      // Attempt 1: transcribed, short once: retryable (nothing yet says the file is not changing).
      expect(await runner(transcribe, retries(0)).run(makeJob({ attempts: 1 }))).toBe('retry');
      const first = mockJobRepo.requeueForRetry.mock.calls[0]![4] as string;
      expect(requeuedTag()).toEqual({ ...fingerprint('audio'), coveredSeconds: 40, shortCount: 1, lengthFrom: 'transcript' });

      // Attempt 2 (of 3): the same bytes, found short once, are transcribed once more; short
      // again, the job fails now rather than using its last attempt.
      vi.clearAllMocks();
      expect(await runner(transcribe, retries(0)).run(makeJob({ attempts: 2, error_code: 'AUDIO_TOO_SHORT', error_message: first }))).toBe('failed');
      expect(transcribe).toHaveBeenCalledOnce();
      expect(mockJobRepo.requeueForRetry).not.toHaveBeenCalled();
      expect(mockJobRepo.markFailed).toHaveBeenCalledWith('job-1', 'call-1', 5, 'AUDIO_TOO_SHORT', expect.any(String));
      expect(failedTag()).toEqual({ ...fingerprint('audio'), coveredSeconds: 40, shortCount: 2, lengthFrom: 'transcript' });
    });

    it('across attempts: audio the previous attempt found short once is transcribed again, and a complete transcript completes the job', async () => {
      const transcribe = vi.fn().mockResolvedValue(FULL);

      expect(await runner(transcribe, retries(0)).run(requeuedShort('audio', 1))).toBe('completed');
      expect(transcribe).toHaveBeenCalledOnce();
      expect(mockJobRepo.completeWithAnalysis).toHaveBeenCalledOnce();
    });

    it('audio found short twice already (a tag written before TR2) fails at once, not transcribed, with no re-fetch', async () => {
      const transcribe = vi.fn().mockResolvedValue(FULL);

      expect(await runner(transcribe, retries(2)).run(requeuedShort('audio', 2))).toBe('failed');
      expect(mockFetchRecordingBytes).toHaveBeenCalledOnce();
      expect(transcribe).not.toHaveBeenCalled();
      expect(mockJobRepo.requeueForRetry).not.toHaveBeenCalled();
      expect(mockJobRepo.markFailed).toHaveBeenCalledWith('job-1', 'call-1', 5, 'AUDIO_TOO_SHORT', expect.any(String));
    });

    it('the next attempt transcribes audio that changed since, and completes', async () => {
      fetchReturns('the whole recording');
      const transcribe = vi.fn().mockResolvedValue(FULL);

      expect(await runner(transcribe, retries(2)).run(requeuedShort('short audio', 2))).toBe('completed');

      expect(mockFetchRecordingBytes).toHaveBeenCalledOnce();
      expect(transcribe).toHaveBeenCalledOnce();
      expect(mockJobRepo.completeWithAnalysis).toHaveBeenCalledOnce();
    });

    it('different audio found short starts its own count: transcribed twice, then final', async () => {
      // The previous attempt found other bytes short twice; this attempt's file differs.
      const transcribe = vi.fn().mockResolvedValue(SHORT);

      expect(await runner(transcribe, retries(2)).run(requeuedShort('older audio', 2))).toBe('failed');
      expect(mockFetchRecordingBytes).toHaveBeenCalledTimes(2);
      expect(transcribe).toHaveBeenCalledTimes(2);
      expect(failedTag()).toEqual({ ...fingerprint('audio'), coveredSeconds: 40, shortCount: 2, lengthFrom: 'transcript' });
    });

    it("the previous attempt's audio is transcribed again when the call's duration no longer finds it short", async () => {
      // 40 s covered: short of 100 s, not of 45 s (the carrier corrected the duration).
      mockWebrtcRepo.findById.mockResolvedValue(makeCall({ recording_duration_seconds: 45 }));
      const transcribe = vi.fn().mockResolvedValue(SHORT);

      expect(await runner(transcribe, retries(0)).run(requeuedShort('audio', 2))).toBe('completed');
      expect(transcribe).toHaveBeenCalledOnce();
    });

    it('a fingerprint under any other error code is not read: a rate limit or a manual retry since then transcribes', async () => {
      const transcribe = vi.fn().mockResolvedValue(FULL);
      const job = { ...requeuedShort('audio', 2), error_code: 'RATE_LIMITED' };

      expect(await runner(transcribe, retries(0)).run(job)).toBe('completed');
      expect(transcribe).toHaveBeenCalledOnce();
    });
  });

  describe('the AUDIO_TOO_SHORT tag (formatTruncatedAudio, truncatedAudioOf)', () => {
    const sha = 'a'.repeat(64);

    it('round-trips the fingerprint, coverage, count and measure at the end of the message', () => {
      for (const lengthFrom of ['file', 'transcript'] as const) {
        const t = { sha256: sha, bytes: 1234, coveredSeconds: 40.25, shortCount: 2, lengthFrom };
        const message = `transcribed 40s of an expected 100s recording ${formatTruncatedAudio(t)}`;
        expect(message.endsWith(`[recording sha256=${sha} bytes=1234 covered=40.3s shortCount=2 from=${lengthFrom}]`)).toBe(true);
        expect(truncatedAudioOf({ error_code: 'AUDIO_TOO_SHORT', error_message: message }))
          .toEqual({ sha256: sha, bytes: 1234, coveredSeconds: 40.3, shortCount: 2, lengthFrom });
      }
    });

    it('reads a tag written before the count or the measure as one transcript verdict', () => {
      expect(truncatedAudioOf({ error_code: 'AUDIO_TOO_SHORT', error_message: `x [recording sha256=${sha} bytes=9 covered=40s shortCount=2]` }))
        .toEqual({ sha256: sha, bytes: 9, coveredSeconds: 40, shortCount: 2, lengthFrom: 'transcript' });
      expect(truncatedAudioOf({ error_code: 'AUDIO_TOO_SHORT', error_message: `x [recording sha256=${sha} bytes=9 covered=40s]` }))
        .toEqual({ sha256: sha, bytes: 9, coveredSeconds: 40, shortCount: 1, lengthFrom: 'transcript' });
    });

    it('reads nothing under another error code, without a message, or without the tag at its end', () => {
      const tagged = `x [recording sha256=${sha} bytes=1 covered=1s shortCount=2 from=file]`;
      expect(truncatedAudioOf({ error_code: 'RATE_LIMITED', error_message: tagged })).toBeNull();
      expect(truncatedAudioOf({ error_code: 'AUDIO_TOO_SHORT', error_message: null })).toBeNull();
      expect(truncatedAudioOf({ error_code: 'AUDIO_TOO_SHORT', error_message: `${tagged} trailing` })).toBeNull();
    });
  });

  // ── truncation judged by the recording file's own length (TR2) ───────────
  // MP3 and WAV recordings are measured before they are transcribed: a file holding the
  // call is analysed however early its speech ends, a file itself short is never
  // transcribed, and the same short file is fetched again within the attempt (a download
  // only), requeued once, and fails the job when the next attempt fetches it unchanged.

  describe("the recording file's own length decides truncation (TR2)", () => {
    type File = { bytes: Buffer; mimeType: string };
    const mp3 = (seconds: number): File => ({ bytes: mp3Recording(seconds), mimeType: 'audio/mpeg' });
    const wav = (seconds: number): File => ({ bytes: wavRecording(seconds), mimeType: 'audio/wav' });
    /** Successive fetches return these files in turn; the last one repeats. */
    function filesReturn(...files: File[]): void {
      let n = 0;
      mockFetchRecordingBytes.mockImplementation(async () => files[Math.min(n++, files.length - 1)]!);
    }
    /** A transcript whose last word ends at `end` seconds. */
    const spokenUntil = (end: number) => ({
      entries: [{ role: 'agent', content: 'hello', start_seconds: 0, end_seconds: end / 2 }, { role: 'customer', content: 'bye', start_seconds: end / 2, end_seconds: end }],
      detectedLanguage: 'English', durationSeconds: end, model: 'gemini-2.5-flash', diarizationFailed: false,
    });
    const failedMessage = () => mockJobRepo.markFailed.mock.calls[0]![4] as string;

    it('a file holding the whole call is analysed though its speech ends early: no transcript check, no re-fetch', async () => {
      filesReturn(mp3(100));
      // The last word at 13 s of a 100 s call: the transcript fallback would call this truncated.
      const transcribe = vi.fn().mockResolvedValue(spokenUntil(13));

      expect(await runner(transcribe, retries(2)).run(makeJob({ attempts: 1 }))).toBe('completed');

      expect(mockFetchRecordingBytes).toHaveBeenCalledOnce();
      expect(transcribe).toHaveBeenCalledOnce();
      expect(mockJobRepo.persistTranscript).toHaveBeenCalledOnce();
      expect(mockJobRepo.completeWithAnalysis).toHaveBeenCalledOnce();
      expect(mockJobRepo.requeueForRetry).not.toHaveBeenCalled();
    });

    it("the staging report's call: 19 s of talk, a 78,336-byte file and a last word at 13.1 s is analysed", async () => {
      // `recording_duration_seconds` is never written: the expected length is the talk time.
      mockWebrtcRepo.findById.mockResolvedValue(makeCall({ recording_duration_seconds: null, talk_time_seconds: 19 }));
      const file = mp3(19.58);
      expect(file.bytes.length).toBe(78_336);
      filesReturn(file);
      const transcribe = vi.fn().mockResolvedValue(spokenUntil(13.1));

      expect(await runner(transcribe, retries(2)).run(makeJob({ attempts: 1 }))).toBe('completed');
      expect(transcribe).toHaveBeenCalledOnce();
    });

    // TR3 (ClickUp 14ygtkjhkvn): a recording that starts before the answer is longer than the
    // talk time by its ringing. Bounded by the talk time, the transcript of a 20 s call that
    // rang for 25 s held the ringing and the greeting and stopped before the rest.
    it('a file longer than the talk time (ringing before the answer) is transcribed whole, not cut at the talk time', async () => {
      mockWebrtcRepo.findById.mockResolvedValue(makeCall({ recording_duration_seconds: null, talk_time_seconds: 20 }));
      filesReturn(mp3(45.3));
      const transcribe = vi.fn().mockResolvedValue(spokenUntil(44));

      expect(await runner(transcribe, retries(2)).run(makeJob({ attempts: 1 }))).toBe('completed');

      expect(transcribe).toHaveBeenCalledOnce();
      expect(transcribe.mock.calls[0]![0]).toMatchObject({ expectedDurationSeconds: 46 });
      expect(mockJobRepo.completeWithAnalysis).toHaveBeenCalledOnce();
    });

    it('a file a little shorter than the talk time is still read to the call\'s end', async () => {
      filesReturn(mp3(98.6));
      const transcribe = vi.fn().mockResolvedValue(spokenUntil(90));

      expect(await runner(transcribe, retries(2)).run(makeJob({ attempts: 1 }))).toBe('completed');
      expect(transcribe.mock.calls[0]![0]).toMatchObject({ expectedDurationSeconds: 100 });
    });

    it('a file whose length cannot be read is transcribed against the talk time, as before', async () => {
      fetchReturns('not an mp3 or a wav');
      const transcribe = vi.fn().mockResolvedValue(FULL);

      expect(await runner(transcribe, retries(2)).run(makeJob({ attempts: 1 }))).toBe('completed');
      expect(transcribe.mock.calls[0]![0]).toMatchObject({ expectedDurationSeconds: 100 });
    });

    it('a WAV holding the call is analysed though its speech ends early', async () => {
      filesReturn(wav(99));
      const transcribe = vi.fn().mockResolvedValue(spokenUntil(20));

      expect(await runner(transcribe, retries(2)).run(makeJob({ attempts: 1 }))).toBe('completed');
      expect(transcribe).toHaveBeenCalledOnce();
    });

    it('a file itself short is not transcribed; with no re-fetch left the job is requeued retryable, its fingerprint in the tag', async () => {
      const file = mp3(40);
      filesReturn(file);
      const transcribe = vi.fn().mockResolvedValue(FULL);

      expect(await runner(transcribe, retries(0)).run(makeJob({ attempts: 1 }))).toBe('retry');

      expect(transcribe).not.toHaveBeenCalled();
      expect(mockJobRepo.persistTranscript).not.toHaveBeenCalled();
      expect(mockJobRepo.markFailed).not.toHaveBeenCalled();
      expect(mockJobRepo.requeueForRetry).toHaveBeenCalledWith('job-1', 5, expect.any(Number), 'AUDIO_TOO_SHORT',
        expect.stringMatching(/^the recording file holds 40\.0s of an expected 100s call after 0 re-fetch\(es\) \(likely a truncated fetch\) \[recording /));
      const sha256 = createHash('sha256').update(file.bytes).digest('hex');
      expect(requeuedTag()).toEqual({ sha256, bytes: file.bytes.length, coveredSeconds: 40, shortCount: 1, lengthFrom: 'file' });
    });

    it('a short WAV is not transcribed either', async () => {
      filesReturn(wav(30));
      const transcribe = vi.fn().mockResolvedValue(FULL);

      expect(await runner(transcribe, retries(0)).run(makeJob({ attempts: 1 }))).toBe('retry');
      expect(transcribe).not.toHaveBeenCalled();
      expect(requeuedTag()).toMatchObject({ coveredSeconds: 30, lengthFrom: 'file' });
    });

    it('a short file re-fetched once the carrier finished it is transcribed once, the whole file, and completes', async () => {
      const whole = mp3(100);
      filesReturn(mp3(40), whole);
      const transcribe = vi.fn().mockResolvedValue(spokenUntil(60));

      expect(await runner(transcribe, retries(2)).run(makeJob({ attempts: 1 }))).toBe('completed');

      expect(mockFetchRecordingBytes).toHaveBeenCalledTimes(2);
      expect(transcribe).toHaveBeenCalledOnce();
      expect((transcribe.mock.calls[0]![0] as { audio: Buffer }).audio.equals(whole.bytes)).toBe(true);
      expect(mockJobRepo.completeWithAnalysis).toHaveBeenCalledOnce();
    });

    it('the same short file on every in-attempt re-fetch is a download, not a verdict: all re-fetches made, then requeued retryable', async () => {
      // A CDN can serve the same partial object for longer than one re-fetch delay.
      filesReturn(mp3(40));
      const transcribe = vi.fn().mockResolvedValue(FULL);

      expect(await runner(transcribe, retries(3)).run(makeJob({ attempts: 1 }))).toBe('retry');

      expect(mockFetchRecordingBytes).toHaveBeenCalledTimes(4); // the first fetch and all 3 re-fetches
      expect(transcribe).not.toHaveBeenCalled();
      expect(mockJobRepo.markFailed).not.toHaveBeenCalled();
      expect(mockJobRepo.requeueForRetry).toHaveBeenCalledWith('job-1', 5, expect.any(Number), 'AUDIO_TOO_SHORT',
        expect.stringMatching(/^the recording file holds 40\.0s of an expected 100s call after 3 re-fetch\(es\)/));
      expect(requeuedTag()).toMatchObject({ coveredSeconds: 40, lengthFrom: 'file' });
    });

    it('a re-fetch within the attempt that finds the file finished still completes, after identical short fetches', async () => {
      filesReturn(mp3(40), mp3(40), mp3(100));
      const transcribe = vi.fn().mockResolvedValue(spokenUntil(60));

      expect(await runner(transcribe, retries(3)).run(makeJob({ attempts: 1 }))).toBe('completed');
      expect(mockFetchRecordingBytes).toHaveBeenCalledTimes(3);
      expect(transcribe).toHaveBeenCalledOnce();
    });

    it('an unchanged short file costs at most one requeue: the next attempt\'s first fetch of the same bytes fails the job', async () => {
      filesReturn(mp3(40));
      const transcribe = vi.fn().mockResolvedValue(FULL);
      const outcomes: string[] = [];
      let job = makeJob({ attempts: 1 });
      // Drive the job as the worker would, each attempt with its in-attempt re-fetches, until it ends.
      for (let attempt = 1; attempt <= CFG.maxAttempts; attempt++) {
        vi.clearAllMocks();
        const outcome = await runner(transcribe, retries(2)).run(job);
        outcomes.push(outcome);
        if (outcome !== 'retry') break;
        job = makeJob({ attempts: attempt + 1, error_code: 'AUDIO_TOO_SHORT', error_message: mockJobRepo.requeueForRetry.mock.calls[0]![4] });
      }

      expect(outcomes).toEqual(['retry', 'failed']);
      // The failing attempt made one fetch: no in-attempt wait once the bytes matched the previous attempt's.
      expect(mockFetchRecordingBytes).toHaveBeenCalledOnce();
      expect(mockJobRepo.requeueForRetry).not.toHaveBeenCalled();
      expect(transcribe).not.toHaveBeenCalled();
      expect(failedMessage()).toMatch(/^recording unchanged since it was found truncated \(the recording file holds 40\.0s of an expected 100s call\); not retried \[recording sha256=[0-9a-f]{64} bytes=\d+ covered=40s shortCount=\d+ from=file\]$/);
      expect(dialerAnalysisTotal.inc).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }));
    });

    it("across attempts: the previous attempt's short file, fetched unchanged, fails the job on the first fetch with attempts left", async () => {
      filesReturn(mp3(40));
      const transcribe = vi.fn().mockResolvedValue(FULL);

      expect(await runner(transcribe, retries(0)).run(makeJob({ attempts: 1 }))).toBe('retry');
      const first = mockJobRepo.requeueForRetry.mock.calls[0]![4] as string;

      vi.clearAllMocks();
      // Attempt 2 of 3, with in-attempt re-fetches configured: none is made.
      expect(await runner(transcribe, retries(2)).run(makeJob({ attempts: 2, error_code: 'AUDIO_TOO_SHORT', error_message: first }))).toBe('failed');
      expect(mockFetchRecordingBytes).toHaveBeenCalledOnce();
      expect(transcribe).not.toHaveBeenCalled();
      expect(mockJobRepo.requeueForRetry).not.toHaveBeenCalled();
      expect(mockJobRepo.markFailed).toHaveBeenCalledWith('job-1', 'call-1', 5, 'AUDIO_TOO_SHORT', expect.stringMatching(/^recording unchanged since it was found truncated/));
    });

    it('a file still changing and still short when the re-fetches are spent is requeued retryable, as before', async () => {
      const last = mp3(30);
      filesReturn(mp3(10), mp3(20), last);
      const transcribe = vi.fn().mockResolvedValue(FULL);

      expect(await runner(transcribe, retries(2)).run(makeJob({ attempts: 1 }))).toBe('retry');

      expect(mockFetchRecordingBytes).toHaveBeenCalledTimes(3);
      expect(transcribe).not.toHaveBeenCalled();
      expect(mockJobRepo.markFailed).not.toHaveBeenCalled();
      expect(requeuedTag()).toMatchObject({ bytes: last.bytes.length, coveredSeconds: 30, shortCount: 1, lengthFrom: 'file' });
    });

    it("a file the previous attempt's transcripts found short (a tag from before TR2) is measured, and analysed when it holds the call", async () => {
      // The 960-attempt class: complete files failed by early speech. The same bytes come back.
      const file = mp3(100);
      filesReturn(file);
      const sha256 = createHash('sha256').update(file.bytes).digest('hex');
      const job = makeJob({
        attempts: 2, error_code: 'AUDIO_TOO_SHORT',
        error_message: `transcribed 13s of an expected 100s recording after 2 re-fetch(es) (likely a truncated fetch) [recording sha256=${sha256} bytes=${file.bytes.length} covered=13s shortCount=2]`,
      });
      const transcribe = vi.fn().mockResolvedValue(spokenUntil(13));

      expect(await runner(transcribe, retries(2)).run(job)).toBe('completed');
      expect(transcribe).toHaveBeenCalledOnce();
    });

    it('a file whose length cannot be read (OGG) falls back to the transcript: a short one is re-fetched, a full one completes', async () => {
      const ogg = { bytes: Buffer.from('OggS and then pages the runner does not read'), mimeType: 'audio/ogg' };
      filesReturn(ogg);
      expect(await runner(vi.fn().mockResolvedValue(SHORT), retries(0)).run(makeJob({ attempts: 1 }))).toBe('retry');
      expect(requeuedTag()).toMatchObject({ coveredSeconds: 40, shortCount: 1, lengthFrom: 'transcript' });

      vi.clearAllMocks();
      filesReturn(ogg);
      const transcribe = vi.fn().mockResolvedValue(FULL);
      expect(await runner(transcribe, retries(0)).run(makeJob({ attempts: 1 }))).toBe('completed');
      expect(transcribe).toHaveBeenCalledOnce();
    });

    it('an MP3 the frame walk cannot read to its end falls back to the transcript rather than being called short', async () => {
      const file = mp3Recording(100);
      const corrupt = Buffer.concat([file.subarray(0, 288 * 100), Buffer.alloc(4096, 0x55), file.subarray(288 * 100)]);
      filesReturn({ bytes: corrupt, mimeType: 'audio/mpeg' });
      const transcribe = vi.fn().mockResolvedValue(FULL);

      expect(await runner(transcribe, retries(0)).run(makeJob({ attempts: 1 }))).toBe('completed');
      expect(transcribe).toHaveBeenCalledOnce();
    });

    it('with no expected length (no duration, no talk time) no file is short', async () => {
      mockWebrtcRepo.findById.mockResolvedValue(makeCall({ recording_duration_seconds: null, talk_time_seconds: null }));
      filesReturn(mp3(1));
      const transcribe = vi.fn().mockResolvedValue(spokenUntil(1));

      expect(await runner(transcribe, retries(2)).run(makeJob({ attempts: 1 }))).toBe('completed');
      expect(transcribe).toHaveBeenCalledOnce();
    });

    it('a short call keeps a grace: a 5 s call whose file holds 3.5 s is analysed', async () => {
      mockWebrtcRepo.findById.mockResolvedValue(makeCall({ recording_duration_seconds: null, talk_time_seconds: 5 }));
      filesReturn(wav(3.5));
      const transcribe = vi.fn().mockResolvedValue(spokenUntil(2));

      expect(await runner(transcribe, retries(2)).run(makeJob({ attempts: 1 }))).toBe('completed');
      expect(transcribe).toHaveBeenCalledOnce();
    });
  });

  describe('fileIsShort: under 80 % of the call, and more than 2 s short', () => {
    it.each([
      [79.9, 100, true], [80, 100, false], [100, 100, false],
      [15.1, 19, true], [15.3, 19, false], [19.58, 19, false],
      [2.9, 5, true], [3, 5, false],
      [0, 0, false], [0, -1, false],
    ])('%s s of an expected %s s: short %s', (file, expected, short) => {
      expect(fileIsShort(file, expected)).toBe(short);
    });
  });

  it('does not re-fetch an empty transcript (silent recording is not a truncation)', async () => {
    const cfg = { ...CFG, recordingFetchRetries: 2, recordingFetchRetryDelaySeconds: 0 } as DialerAnalysisConfig;
    const transcribe = vi.fn().mockResolvedValue({
      entries: [], detectedLanguage: 'unknown', durationSeconds: 0, model: 'gemini-2.5-flash', diarizationFailed: false,
    });
    const runner = new DialerAnalysisRunner({
      transcriber: makeTranscriber({ transcribe }) as never,
      analysisService: makeAnalysisService() as never,
      config: cfg,
    });

    await runner.run(makeJob({ attempts: 1 }));

    expect(transcribe).toHaveBeenCalledTimes(1); // no pointless re-fetch
    expect(mockJobRepo.markSkipped).toHaveBeenCalledWith('job-1', 'call-1', 5, 'TRANSCRIPTION_EMPTY', expect.any(String));
  });

  it('uses the SNAPSHOT dimensions/context, never a live profile lookup', async () => {
    const analysisService = makeAnalysisService();
    const snapshot = { context: 'renewals', custom_dimensions: [{ key: 'renewed', description: 'd', type: 'boolean' as const }], language_hint: 'hi-IN' };
    const runner = new DialerAnalysisRunner({ transcriber: makeTranscriber() as never, analysisService: analysisService as never, config: CFG });

    await runner.run(makeJob({ profile_snapshot: snapshot }));

    const [, entries, cfg, opts] = analysisService.analyze.mock.calls[0]!;
    expect(cfg).toEqual({ custom_dimensions: snapshot.custom_dimensions });
    expect(opts).toEqual({ context: 'renewals', heartbeat: expect.any(Function) });
    expect(entries.length).toBe(2);
  });

  it('language hint precedence: job.analysis_language wins over snapshot', async () => {
    const transcriber = makeTranscriber();
    const runner = new DialerAnalysisRunner({ transcriber: transcriber as never, analysisService: makeAnalysisService() as never, config: CFG });

    await runner.run(makeJob({ analysis_language: 'te-IN', profile_snapshot: { custom_dimensions: [], language_hint: 'en-IN' } }));

    expect(transcriber.transcribe.mock.calls[0]![0].languageHint).toBe('te-IN');
  });

  it('stale claim_generation: persist fence false ⇒ abandon, no analyze/complete', async () => {
    mockJobRepo.persistTranscript.mockResolvedValue(false);
    const analysisService = makeAnalysisService();
    const runner = new DialerAnalysisRunner({ transcriber: makeTranscriber() as never, analysisService: analysisService as never, config: CFG });

    await runner.run(makeJob());

    expect(analysisService.analyze).not.toHaveBeenCalled();
    expect(mockJobRepo.completeWithAnalysis).not.toHaveBeenCalled();
    expect(mockJobRepo.markFailed).not.toHaveBeenCalled();
  });

  it('bails skipped when the call has no recording_url', async () => {
    mockWebrtcRepo.findById.mockResolvedValue(makeCall({ recording_url: null }));
    const runner = new DialerAnalysisRunner({ transcriber: makeTranscriber() as never, analysisService: makeAnalysisService() as never, config: CFG });

    await runner.run(makeJob());

    expect(mockJobRepo.markSkipped).toHaveBeenCalledWith('job-1', 'call-1', 5, 'NO_RECORDING', expect.any(String));
    expect(mockFetchRecordingBytes).not.toHaveBeenCalled();
  });

  it('bails skipped when the call is already analysed', async () => {
    mockWebrtcRepo.findById.mockResolvedValue(makeCall({ analysis_status: 'completed' }));
    const runner = new DialerAnalysisRunner({ transcriber: makeTranscriber() as never, analysisService: makeAnalysisService() as never, config: CFG });

    await runner.run(makeJob());

    expect(mockJobRepo.markSkipped).toHaveBeenCalledWith('job-1', 'call-1', 5, 'ALREADY_ANALYSED', expect.any(String));
  });

  it('rate-limited ⇒ requeue without consuming an attempt', async () => {
    const transcriber = makeTranscriber({
      transcribe: vi.fn().mockRejectedValue(new TranscriptionError('RATE_LIMITED', '429')),
    });
    const runner = new DialerAnalysisRunner({ transcriber: transcriber as never, analysisService: makeAnalysisService() as never, config: CFG });

    await runner.run(makeJob());

    expect(mockJobRepo.requeueRateLimited).toHaveBeenCalledOnce();
    expect(mockJobRepo.requeueForRetry).not.toHaveBeenCalled();
    expect(mockJobRepo.markFailed).not.toHaveBeenCalled();
  });

  it('an AI-layer rate limit during analysis ⇒ requeue without consuming an attempt', async () => {
    const analysisService = { analyze: vi.fn().mockRejectedValue(new AiError('rate_limited', 'gemini', '429', 429)) };
    await new DialerAnalysisRunner({ transcriber: makeTranscriber() as never, analysisService: analysisService as never, config: CFG }).run(makeJob());

    expect(mockJobRepo.requeueRateLimited).toHaveBeenCalledOnce();
    expect(mockJobRepo.requeueForRetry).not.toHaveBeenCalled();
    expect(mockJobRepo.markFailed).not.toHaveBeenCalled();
  });

  it.each(['unsupported_input', 'unsupported_operation', 'invalid_config', 'refused', 'output_truncated'] as const)(
    'an AI-layer %s error during analysis ⇒ failed immediately',
    async (kind) => {
      const analysisService = { analyze: vi.fn().mockRejectedValue(new AiError(kind, 'gemini', 'no')) };
      await new DialerAnalysisRunner({ transcriber: makeTranscriber() as never, analysisService: analysisService as never, config: CFG }).run(makeJob({ attempts: 1 }));

      expect(mockJobRepo.markFailed).toHaveBeenCalledWith('job-1', 'call-1', 5, 'ANALYSIS_FAILED', 'no');
      expect(mockJobRepo.requeueForRetry).not.toHaveBeenCalled();
    },
  );

  it('an AI-layer request_failed during analysis is retried as usual', async () => {
    const analysisService = { analyze: vi.fn().mockRejectedValue(new AiError('request_failed', 'gemini', '500', 500)) };
    await new DialerAnalysisRunner({ transcriber: makeTranscriber() as never, analysisService: analysisService as never, config: CFG }).run(makeJob({ attempts: 1 }));

    expect(mockJobRepo.requeueForRetry).toHaveBeenCalledOnce();
    expect(mockJobRepo.markFailed).not.toHaveBeenCalled();
  });

  it('non-retryable transcription error ⇒ failed immediately', async () => {
    const transcriber = makeTranscriber({
      transcribe: vi.fn().mockRejectedValue(new TranscriptionError('UNSUPPORTED_AUDIO', 'bad', false)),
    });
    const runner = new DialerAnalysisRunner({ transcriber: transcriber as never, analysisService: makeAnalysisService() as never, config: CFG });

    await runner.run(makeJob({ attempts: 1 }));

    expect(mockJobRepo.markFailed).toHaveBeenCalledWith('job-1', 'call-1', 5, 'UNSUPPORTED_AUDIO', expect.any(String));
    expect(mockJobRepo.requeueForRetry).not.toHaveBeenCalled();
  });

  it('attempts exhausted ⇒ failed even when the error is retryable', async () => {
    const transcriber = makeTranscriber({ transcribe: vi.fn().mockRejectedValue(new Error('boom')) });
    const runner = new DialerAnalysisRunner({ transcriber: transcriber as never, analysisService: makeAnalysisService() as never, config: CFG });

    await runner.run(makeJob({ attempts: 3 })); // == maxAttempts

    expect(mockJobRepo.markFailed).toHaveBeenCalledOnce();
    expect(mockAuditLogger.log).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'dialer_call.analysis.failed' }));
  });

  it('NEVER throws even when completeWithAnalysis throws', async () => {
    mockJobRepo.completeWithAnalysis.mockRejectedValue(new Error('db down'));
    const runner = new DialerAnalysisRunner({ transcriber: makeTranscriber() as never, analysisService: makeAnalysisService() as never, config: CFG });

    // Never throws: it requeues and reports a retry.
    await expect(runner.run(makeJob())).resolves.toBe('retry');
  });
});

describe('DialerAnalysisRunner outcome, recording lease and rate-limit pause', () => {
  const runnerWith = (over: { transcriber?: unknown; analysisService?: unknown; config?: DialerAnalysisConfig } = {}) =>
    new DialerAnalysisRunner({
      transcriber: (over.transcriber ?? makeTranscriber()) as never,
      analysisService: (over.analysisService ?? makeAnalysisService()) as never,
      config: over.config ?? CFG,
    });

  it('reports how each run ended', async () => {
    expect(await runnerWith().run(makeJob())).toBe('completed');

    mockWebrtcRepo.findById.mockResolvedValueOnce(makeCall({ recording_url: null }));
    expect(await runnerWith().run(makeJob())).toBe('skipped');

    mockJobRepo.persistTranscript.mockResolvedValueOnce(false);
    expect(await runnerWith().run(makeJob())).toBe('abandoned');

    const failing = makeTranscriber({ transcribe: vi.fn().mockRejectedValue(new Error('boom')) });
    expect(await runnerWith({ transcriber: failing }).run(makeJob({ attempts: 1 }))).toBe('retry');
    expect(await runnerWith({ transcriber: failing }).run(makeJob({ attempts: 3 }))).toBe('failed');

    const limited = makeTranscriber({ transcribe: vi.fn().mockRejectedValue(new TranscriptionError('RATE_LIMITED', '429')) });
    expect(await runnerWith({ transcriber: limited }).run(makeJob())).toBe('rate_limited');
  });

  it('transcript analysis: the lease shrinks to the recording once fetched, and to zero once transcribed', async () => {
    const budget = new RecordingByteBudget(1000 * 1024 * 1024);
    const lease = budget.tryAcquire(CFG.maxRecordingBytes * 2)!;
    const seen: number[] = [];
    const transcriber = makeTranscriber();
    transcriber.transcribe.mockImplementationOnce(async (...args: unknown[]) => {
      seen.push(lease.bytes);
      return (makeTranscriber().transcribe as (...a: unknown[]) => unknown)(...args);
    });
    const analysisService = { analyze: vi.fn(async () => { seen.push(lease.bytes); return analysisResult(); }) };

    expect(await runnerWith({ transcriber, analysisService }).run(makeJob(), { lease })).toBe('completed');
    // 'audio' is 5 bytes: two copies while it is transcribed, nothing while the transcript is analysed.
    expect(seen).toEqual([10, 0]);
  });

  it('audio analysis: the lease keeps the recording until the analysis has it', async () => {
    const budget = new RecordingByteBudget(1000 * 1024 * 1024);
    const lease = budget.tryAcquire(CFG.maxRecordingBytes * 2)!;
    let atAnalyze = -1;
    const analysisService = { needsAudio: true, analyze: vi.fn(async () => { atAnalyze = lease.bytes; return analysisResult(); }) };
    await runnerWith({ analysisService }).run(makeJob(), { lease });
    expect(atAnalyze).toBe(10);
  });

  it('a transcript-only RESUME gives the whole reservation back at once', async () => {
    mockWebrtcRepo.findById.mockResolvedValue(makeCall({
      conversation_log: [{ role: 'agent', content: 'x', start_seconds: 0, end_seconds: 90 }],
      transcript_meta: { provider: 'gemini', model: 'm', detected_language: 'en', duration_seconds: 90, turn_count: 1, latency_ms: 1, transcribed_at: new Date().toISOString() },
    }));
    const budget = new RecordingByteBudget(1000 * 1024 * 1024);
    const lease = budget.tryAcquire(CFG.maxRecordingBytes * 2)!;
    let atAnalyze = -1;
    const analysisService = { analyze: vi.fn(async () => { atAnalyze = lease.bytes; return analysisResult(); }) };
    await runnerWith({ analysisService }).run(makeJob(), { lease });
    expect(atAnalyze).toBe(0);
    expect(mockFetchRecordingBytes).not.toHaveBeenCalled();
  });

  it('a truncated-recording re-fetch takes the worst case again before fetching', async () => {
    const cfg = { ...CFG, recordingFetchRetries: 1, recordingFetchRetryDelaySeconds: 0 } as DialerAnalysisConfig;
    const budget = new RecordingByteBudget(1000 * 1024 * 1024);
    const lease = budget.tryAcquire(cfg.maxRecordingBytes * 2)!;
    const atFetch: number[] = [];
    // The re-fetch returns the longer, finished file.
    const bodies = ['audio', 'audio, all of it'];
    mockFetchRecordingBytes.mockImplementation(async () => {
      atFetch.push(lease.bytes);
      return { bytes: Buffer.from(bodies[atFetch.length - 1]!), mimeType: 'audio/wav' };
    });
    const transcribe = vi.fn()
      .mockResolvedValueOnce({ entries: [{ role: 'agent', content: 'hi', start_seconds: 0, end_seconds: 40 }], detectedLanguage: 'en', durationSeconds: 40, model: 'm', diarizationFailed: false })
      .mockResolvedValueOnce({ entries: [{ role: 'agent', content: 'all', start_seconds: 0, end_seconds: 98 }], detectedLanguage: 'en', durationSeconds: 98, model: 'm', diarizationFailed: false });
    try {
      expect(await runnerWith({ transcriber: makeTranscriber({ transcribe }), config: cfg }).run(makeJob(), { lease })).toBe('completed');
    } finally {
      mockFetchRecordingBytes.mockReset();
      mockFetchRecordingBytes.mockResolvedValue({ bytes: Buffer.from('audio'), mimeType: 'audio/wav' });
    }
    expect(atFetch).toEqual([cfg.maxRecordingBytes * 2, cfg.maxRecordingBytes * 2]);
  });

  it('a rate-limited job is requeued no earlier than the shared pause', async () => {
    const limited = makeTranscriber({ transcribe: vi.fn().mockRejectedValue(new TranscriptionError('RATE_LIMITED', '429')) });
    const onRateLimited = vi.fn(() => 900);
    await runnerWith({ transcriber: limited }).run(makeJob({ attempts: 1 }), { onRateLimited });
    expect(onRateLimited).toHaveBeenCalledOnce();
    // Its own backoff would be ~120 s (60 × 2^1); the pause wins.
    expect(mockJobRepo.requeueRateLimited).toHaveBeenCalledWith('job-1', 5, 900, 'rate-limited (transcribe): 429');
  });

  it('without a pause the job keeps its own rate-limit backoff', async () => {
    const limited = makeTranscriber({ transcribe: vi.fn().mockRejectedValue(new TranscriptionError('RATE_LIMITED', '429')) });
    await runnerWith({ transcriber: limited }).run(makeJob({ attempts: 1 }), { onRateLimited: () => 0 });
    const backoff = mockJobRepo.requeueRateLimited.mock.calls[0]![2] as number;
    expect(backoff).toBeGreaterThanOrEqual(108);
    expect(backoff).toBeLessThanOrEqual(132);
  });

  it('hands the breaker what the vendor said, from the transcriber\'s error', async () => {
    const refused = new TranscriptionError('RATE_LIMITED', 'Gemini transcription failed: {…}', true, {
      provider: 'gemini',
      status: 429,
      rateLimit: {
        vendorCode: 'RESOURCE_EXHAUSTED',
        quotaIds: ['GenerateRequestsPerDayPerProjectPerModel-FreeTier', 'GenerateRequestsPerMinutePerProjectPerModel'],
        retryAfterSeconds: 36,
        vendorMessage: 'You exceeded your current quota',
      },
    });
    const limited = makeTranscriber({ transcribe: vi.fn().mockRejectedValue(refused) });
    const onRateLimited = vi.fn(() => 30);
    await runnerWith({ transcriber: limited }).run(makeJob({ attempts: 1 }), { onRateLimited });
    expect(onRateLimited).toHaveBeenCalledWith({
      stage: 'transcribe',
      vendor: 'gemini',
      vendorStatus: 429,
      vendorCode: 'RESOURCE_EXHAUSTED',
      quotaIds: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier,GenerateRequestsPerMinutePerProjectPerModel',
      vendorRetryAfterSeconds: 36,
      vendorReason: 'You exceeded your current quota',
    });
    expect(mockJobRepo.requeueRateLimited).toHaveBeenCalledWith('job-1', 5, expect.any(Number), 'rate-limited (transcribe, gemini): You exceeded your current quota');
  });

  it('names the analysis stage when the analysis call is the one refused', async () => {
    const analysisService = { analyze: vi.fn().mockRejectedValue(new AiError('rate_limited', 'openai_compatible', '429', 429)) };
    const onRateLimited = vi.fn(() => 30);
    await new DialerAnalysisRunner({ transcriber: makeTranscriber() as never, analysisService: analysisService as never, config: CFG })
      .run(makeJob(), { onRateLimited });
    expect(onRateLimited).toHaveBeenCalledWith({ stage: 'analyze', vendor: 'openai_compatible', vendorStatus: 429, vendorReason: '429' });
    // The job row keeps the same reason, for whoever reads the queue.
    expect(mockJobRepo.requeueRateLimited).toHaveBeenCalledWith('job-1', 5, expect.any(Number), 'rate-limited (analyze, openai_compatible): 429');
  });
});

describe('rateLimitCauseOf', () => {
  it('without vendor detail, the reason is the error\'s own message, trimmed to 500 characters', () => {
    expect(rateLimitCauseOf(new TranscriptionError('RATE_LIMITED', 'rate-limited: slow down'), 'transcribe')).toEqual({
      stage: 'transcribe', vendorReason: 'rate-limited: slow down',
    });
    expect(rateLimitCauseOf(new TranscriptionError('RATE_LIMITED', 'x'.repeat(2_000)), 'transcribe').vendorReason).toHaveLength(500);
  });

  it('an AiError without parsed detail still names its provider and status', () => {
    expect(rateLimitCauseOf(new AiError('rate_limited', 'openai_compatible', 'Too many requests', 429), 'analyze')).toEqual({
      stage: 'analyze', vendor: 'openai_compatible', vendorStatus: 429, vendorReason: 'Too many requests',
    });
  });
});

describe('toAnalysisEntries', () => {
  it('maps agent→assistant, customer→user, unknown→user', () => {
    const out = toAnalysisEntries([
      { role: 'agent', content: 'a' },
      { role: 'customer', content: 'c' },
      { role: 'unknown', content: 'u' },
    ]);
    expect(out.map((e) => e.role)).toEqual(['assistant', 'user', 'user']);
    expect(out.map((e) => e.content)).toEqual(['a', 'c', 'u']);
  });
});

describe('DIALER_ANALYSIS_MIN_ANALYSIS_TALK_TIME_SECONDS: transcribed, not analysed', () => {
  const threshold = (n: number | undefined) => ({ ...CFG, minAnalysisTalkTimeSeconds: n } as DialerAnalysisConfig);

  function setup(cfg: DialerAnalysisConfig, call: Partial<WebRtcCallRecord> = {}) {
    mockWebrtcRepo.findById.mockResolvedValue(makeCall(call));
    const transcriber = makeTranscriber();
    const analysisService = { ...makeAnalysisService(), analyzeCall: vi.fn() };
    const r = new DialerAnalysisRunner({ transcriber: transcriber as never, analysisService: analysisService as never, config: cfg });
    return { r, transcriber, analysisService };
  }

  it('unset: a short call is analysed as before', async () => {
    const { r, analysisService } = setup(threshold(undefined), { talk_time_seconds: 11 });
    expect(await r.run(makeJob())).toBe('completed');
    expect(analysisService.analyze).toHaveBeenCalledOnce();
    expect(mockJobRepo.markSkipped).not.toHaveBeenCalled();
  });

  it('under it: the transcript is persisted, then the job ends skipped ANALYSIS_TOO_SHORT with no analysis, no retry, no failure', async () => {
    const { r, transcriber, analysisService } = setup(threshold(30), { talk_time_seconds: 29 });

    expect(await r.run(makeJob())).toBe('skipped');

    expect(transcriber.transcribe).toHaveBeenCalledOnce();
    expect(mockJobRepo.persistTranscript).toHaveBeenCalledOnce();
    // The transcription was paid for: its audio (min of the recording's 100 s and the transcript's
    // 95 s, as a completion records it) is metered on the skipped job.
    expect(mockJobRepo.markSkipped).toHaveBeenCalledWith(
      'job-1', 'call-1', 5, ANALYSIS_TOO_SHORT,
      'talk time 29s is under the analysis threshold of 30s; transcribed, not analysed',
      { analysisAudioSeconds: 95 },
    );
    // A job without the checklist took no style place: nothing to give back.
    expect(mockStyleRepo.release).not.toHaveBeenCalled();
    expect(mockJobRepo.persistTranscript.mock.invocationCallOrder[0]!)
      .toBeLessThan(mockJobRepo.markSkipped.mock.invocationCallOrder[0]!);
    expect(analysisService.analyze).not.toHaveBeenCalled();
    expect(analysisService.analyzeCall).not.toHaveBeenCalled();
    expect(mockJobRepo.markAnalyzing).not.toHaveBeenCalled();
    expect(mockJobRepo.completeWithAnalysis).not.toHaveBeenCalled();
    expect(mockJobRepo.requeueForRetry).not.toHaveBeenCalled();
    expect(mockJobRepo.requeueRateLimited).not.toHaveBeenCalled();
    expect(mockJobRepo.markFailed).not.toHaveBeenCalled();
    expect(dialerAnalysisTotal.inc).toHaveBeenCalledWith({ tenant_id: 'ten-1', status: 'skipped', transcriber: 'gemini' });
    expect(dialerAnalysisTotal.inc).toHaveBeenCalledTimes(1);
  });

  it('at it: analysed (the threshold is the shortest call analysed)', async () => {
    const { r, analysisService } = setup(threshold(30), { talk_time_seconds: 30 });
    expect(await r.run(makeJob())).toBe('completed');
    expect(analysisService.analyze).toHaveBeenCalledOnce();
  });

  it('a call with a talking style checklist is skipped the same way (the checklist is never asked)', async () => {
    const { r, analysisService } = setup(threshold(30), { talk_time_seconds: 12 });
    const job = makeJob({ profile_snapshot: { custom_dimensions: [], style_rubric_version: 1 } });
    expect(await r.run(job)).toBe('skipped');
    expect(analysisService.analyzeCall).not.toHaveBeenCalled();
    expect(mockJobRepo.markSkipped).toHaveBeenCalledWith('job-1', 'call-1', 5, ANALYSIS_TOO_SHORT, expect.any(String), { analysisAudioSeconds: 95 });
    // Enqueued with the checklist before the threshold covered it: its taken place is given back,
    // after the skip is written.
    expect(mockStyleRepo.release).toHaveBeenCalledWith('call-1');
    expect(mockJobRepo.markSkipped.mock.invocationCallOrder[0]!).toBeLessThan(mockStyleRepo.release.mock.invocationCallOrder[0]!);
  });

  it('a failed give-back is logged, not thrown: the job is still skipped', async () => {
    const { r } = setup(threshold(30), { talk_time_seconds: 12 });
    mockStyleRepo.release.mockRejectedValueOnce(new Error('db down'));
    const job = makeJob({ profile_snapshot: { custom_dimensions: [], style_rubric_version: 1 } });
    expect(await r.run(job)).toBe('skipped');
    expect(mockJobRepo.requeueForRetry).not.toHaveBeenCalled();
    expect(mockJobRepo.markFailed).not.toHaveBeenCalled();
  });

  it('a RESUMED job (transcript already stored) is skipped without transcribing again', async () => {
    const { r, transcriber } = setup(threshold(30), {
      talk_time_seconds: 20,
      conversation_log: [{ role: 'agent', content: 'Hello', start_seconds: 0, end_seconds: 10 }],
      transcript_meta: { provider: 'gemini', model: 'm', detected_language: 'English', duration_seconds: 20, turn_count: 1, latency_ms: 1, transcribed_at: new Date().toISOString(), source_url: 'https://rec/call-1.wav', diarization_failed: false },
      analysis_status: 'pending',
    });
    expect(await r.run(makeJob())).toBe('skipped');
    expect(transcriber.transcribe).not.toHaveBeenCalled();
    expect(mockJobRepo.persistTranscript).not.toHaveBeenCalled();
    // The earlier attempt's transcription is metered: its 20 s of transcript, under the 100 s recording.
    expect(mockJobRepo.markSkipped).toHaveBeenCalledWith('job-1', 'call-1', 5, ANALYSIS_TOO_SHORT, expect.any(String), { analysisAudioSeconds: 20 });
  });

  it('no talk time on the row: analysed (nothing says it is short)', async () => {
    const { r, analysisService } = setup(threshold(30), { talk_time_seconds: null });
    expect(await r.run(makeJob())).toBe('completed');
    expect(analysisService.analyze).toHaveBeenCalledOnce();
  });

  it('a skip fenced out (another generation owns the job) abandons the run, uncounted', async () => {
    const { r } = setup(threshold(30), { talk_time_seconds: 29 });
    mockJobRepo.markSkipped.mockResolvedValueOnce(false);
    expect(await r.run(makeJob({ profile_snapshot: { custom_dimensions: [], style_rubric_version: 1 } }))).toBe('abandoned');
    expect(dialerAnalysisTotal.inc).not.toHaveBeenCalled();
    // The successor owns the job and its style place.
    expect(mockStyleRepo.release).not.toHaveBeenCalled();
    expect(mockJobRepo.markAnalyzing).not.toHaveBeenCalled();
  });
});
