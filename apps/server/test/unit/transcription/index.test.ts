import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockWarn } = vi.hoisted(() => ({ mockWarn: vi.fn() }));

vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createChildLogger: () => ({ info: vi.fn(), warn: mockWarn, error: vi.fn(), debug: vi.fn() }),
}));

const { SarvamTranscriber } = await import('../../../src/transcription/sarvam-transcriber.js');
const { createTranscriber, isSarvamSupportedLanguage } = await import('../../../src/transcription/index.js');

const CFG = { apiKey: 'k', model: 'saarika:v2', timeoutMs: 5000, baseUrl: 'https://api.sarvam.test' };

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

describe('SarvamTranscriber', () => {
  const origFetch = global.fetch;
  beforeEach(() => {
    global.fetch = vi.fn();
  });
  afterEach(() => {
    global.fetch = origFetch;
    vi.restoreAllMocks();
  });

  it('maps speaker_0 → agent, speaker_1 → customer (first speaker = agent)', async () => {
    (global.fetch as any).mockResolvedValueOnce(
      jsonResponse({
        language_code: 'hi-IN',
        diarized_transcript: {
          entries: [
            { speaker: 'speaker_0', transcript: 'Namaste, Acme se.', start_time_seconds: 0, end_time_seconds: 2 },
            { speaker: 'speaker_1', transcript: 'Ji boliye.', start_time_seconds: 3, end_time_seconds: 4 },
            { speaker: 'speaker_0', transcript: 'Aapka payment due hai.' },
          ],
        },
      }),
    );
    const result = await new SarvamTranscriber(CFG).transcribe({ audio: Buffer.from('a'), mimeType: 'audio/wav' });
    expect(result.entries.map((e) => e.role)).toEqual(['agent', 'customer', 'agent']);
    expect(result.detectedLanguage).toBe('hi-IN');
    expect(result.diarizationFailed).toBe(false);
    expect(result.entries[0]!.start_seconds).toBe(0);
  });

  it('sets diarizationFailed when only one speaker is detected', async () => {
    (global.fetch as any).mockResolvedValueOnce(
      jsonResponse({
        language_code: 'en-IN',
        diarized_transcript: {
          entries: [
            { speaker: 'speaker_0', transcript: 'Hello?' },
            { speaker: 'speaker_0', transcript: 'Anyone there?' },
          ],
        },
      }),
    );
    const result = await new SarvamTranscriber(CFG).transcribe({ audio: Buffer.from('a'), mimeType: 'audio/wav' });
    expect(result.diarizationFailed).toBe(true);
  });

  it('falls back to a single unknown turn when no diarization is present', async () => {
    (global.fetch as any).mockResolvedValueOnce(jsonResponse({ transcript: 'flat text', language_code: 'en-IN' }));
    const result = await new SarvamTranscriber(CFG).transcribe({ audio: Buffer.from('a'), mimeType: 'audio/wav' });
    expect(result.entries).toEqual([{ role: 'unknown', content: 'flat text' }]);
  });

  it('maps a 429 to retryable RATE_LIMITED', async () => {
    (global.fetch as any).mockResolvedValueOnce(jsonResponse({}, 429));
    await expect(
      new SarvamTranscriber(CFG).transcribe({ audio: Buffer.from('a'), mimeType: 'audio/wav' }),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED' });
  });

  it('respects channelRoles when speaker index is resolvable', async () => {
    (global.fetch as any).mockResolvedValueOnce(
      jsonResponse({
        diarized_transcript: {
          entries: [
            { speaker: 'speaker_1', transcript: 'from channel one' },
            { speaker: 'speaker_0', transcript: 'from channel zero' },
          ],
        },
      }),
    );
    const result = await new SarvamTranscriber(CFG).transcribe({
      audio: Buffer.from('a'),
      mimeType: 'audio/wav',
      channelRoles: { 0: 'customer', 1: 'agent' },
    });
    expect(result.entries.map((e) => e.role)).toEqual(['agent', 'customer']);
  });
});

describe('createTranscriber', () => {
  const base = {
    enabled: true,
    transcriber: 'gemini' as const,
    geminiModel: 'gemini-3.5-flash',
    geminiApiKey: 'gk',
    sarvamApiKey: 'sk',
    transcribeTimeoutMs: 180000,
    transcribeWindowSeconds: 600,
    transcribeMaxOutputTokens: 16384,
    maxRecordingBytes: 1000,
    minTalkTimeSeconds: 10,
    recordingWaitMinutes: 30,
    maxAttempts: 3,
    maxAttemptsTotal: 8,
    concurrency: 2,
    pollIntervalMs: 60000,
    settleSeconds: 15,
  };

  it('returns null when dialerAnalysis is absent', () => {
    expect(createTranscriber({ dialerAnalysis: undefined } as any)).toBeNull();
  });

  it('returns null when dialerAnalysis is present but disabled', () => {
    expect(createTranscriber({ dialerAnalysis: { ...base, enabled: false } } as any)).toBeNull();
  });

  it('constructs a Gemini transcriber by default', () => {
    const t = createTranscriber({ dialerAnalysis: base } as any);
    expect(t?.provider).toBe('gemini');
  });

  it('hands DIALER_TRANSCRIBE_THINKING_LEVEL to the Gemini client, and nothing when it is unset', () => {
    const clientConfig = (t: unknown) => (t as { cfg: { client: { cfg: Record<string, unknown> } } }).cfg.client.cfg;
    expect(clientConfig(createTranscriber({ dialerAnalysis: base } as any))).toEqual({
      provider: 'gemini', apiKey: 'gk', model: 'gemini-3.5-flash', timeoutMs: 180000,
    });
    expect(clientConfig(createTranscriber({ dialerAnalysis: { ...base, transcribeThinkingLevel: 'low' } } as any)))
      .toMatchObject({ thinkingLevel: 'low' });
  });

  it('hands DIALER_TRANSCRIBE_SERVICE_TIER to the Gemini client', () => {
    const clientConfig = (t: unknown) => (t as { cfg: { client: { cfg: Record<string, unknown> } } }).cfg.client.cfg;
    expect(clientConfig(createTranscriber({ dialerAnalysis: { ...base, transcribeServiceTier: 'flex' } } as any))).toEqual({
      provider: 'gemini', apiKey: 'gk', model: 'gemini-3.5-flash', timeoutMs: 180000, serviceTier: 'flex',
    });
  });

  describe('DIALER_TRANSCRIBE_THINKING_LEVEL on a model that cannot use it', () => {
    const IGNORED = 'DIALER_TRANSCRIBE_THINKING_LEVEL is a Gemini 3.x setting; this model keeps thinking off';
    const ignoredWarnings = () => mockWarn.mock.calls.filter((c) => c[1] === IGNORED);
    beforeEach(() => mockWarn.mockClear());

    it('warns when a level is set on a pre-3 Gemini model, once per process for that model and level', () => {
      const cfg = { dialerAnalysis: { ...base, geminiModel: 'gemini-2.5-flash', transcribeThinkingLevel: 'low' } } as any;
      expect(createTranscriber(cfg)?.provider).toBe('gemini');
      expect(ignoredWarnings()).toEqual([[{ model: 'gemini-2.5-flash', thinkingLevel: 'low' }, IGNORED]]);
      createTranscriber(cfg);
      expect(ignoredWarnings()).toHaveLength(1);
      createTranscriber({ dialerAnalysis: { ...cfg.dialerAnalysis, transcribeThinkingLevel: 'high' } } as any);
      expect(ignoredWarnings()).toEqual([
        [{ model: 'gemini-2.5-flash', thinkingLevel: 'low' }, IGNORED],
        [{ model: 'gemini-2.5-flash', thinkingLevel: 'high' }, IGNORED],
      ]);
    });

    it('says nothing on a Gemini 3.x model, with no level, with model_default, or with Sarvam', () => {
      // A model and level no other case uses, so the once-per-process memo cannot hide a warning.
      createTranscriber({ dialerAnalysis: { ...base, geminiModel: 'gemini-3-pro-preview', transcribeThinkingLevel: 'minimal' } } as any);
      createTranscriber({ dialerAnalysis: { ...base, geminiModel: 'gemini-2.0-flash' } } as any);
      // model_default asks for no level, so there is nothing for a pre-3 model to ignore.
      createTranscriber({ dialerAnalysis: { ...base, geminiModel: 'gemini-2.0-flash-lite', transcribeThinkingLevel: 'model_default' } } as any);
      createTranscriber({ dialerAnalysis: { ...base, transcriber: 'sarvam', geminiModel: 'gemini-1.5-pro', transcribeThinkingLevel: 'low' } } as any);
      expect(ignoredWarnings()).toEqual([]);
    });
  });

  it('constructs a Sarvam transcriber when selected', () => {
    const t = createTranscriber({ dialerAnalysis: { ...base, transcriber: 'sarvam' } } as any);
    expect(t?.provider).toBe('sarvam');
  });

  it('returns null when the selected provider has no API key', () => {
    expect(createTranscriber({ dialerAnalysis: { ...base, geminiApiKey: undefined } } as any)).toBeNull();
    expect(
      createTranscriber({ dialerAnalysis: { ...base, transcriber: 'sarvam', sarvamApiKey: undefined } } as any),
    ).toBeNull();
  });

  it('isSarvamSupportedLanguage recognises Indian languages only', () => {
    expect(isSarvamSupportedLanguage('hi-IN')).toBe(true);
    expect(isSarvamSupportedLanguage('en-IN')).toBe(true);
    expect(isSarvamSupportedLanguage('fr-FR')).toBe(false);
  });
});
