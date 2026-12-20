import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../../src/config/load.js';

/**
 * The env reader for the analysis block. Covers the `createAnalysisService` API-key
 * fallbacks (they live in the reader), the VoiceLink recording-host allow-list and
 * the signing secret.
 */
const base = {
  DATABASE_URL: 'postgresql://u:p@localhost:5436/magick_agency',
  REDIS_URL: 'redis://localhost:6383/0',
};

function parse(extra: Record<string, string> = {}) {
  const r = parseConfig({ ...base, ...extra });
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  return r.config;
}

describe('analysis config block', () => {
  // Recording hosts default to VoiceLink's, transcript retention to 30 days; the row
  // window to 180 days (SEC100).
  it('defaults: dialer analysis off, VoiceLink recording host, no secret, row retention 180 days, transcripts 30 days', () => {
    const c = parse();
    expect(c.dialerAnalysis).toBeUndefined();
    expect(c.voicelinkRecording.allowedHosts).toEqual(['recording.app.voicelink.co.in']);
    expect(c.recordingUrlSigningSecret).toBeUndefined();
    expect(c.retention.agencyRetentionDays).toBe(180);
    expect(c.retention.agencyTranscriptRetentionDays).toBe(30);
    expect(c.postCallAnalysis).toMatchObject({
      enabled: true,
      provider: 'openai_compatible',
      model: 'gpt-4o-mini',
      headers: {},
      structuredOutput: 'json_schema',
      temperature: 0.3,
      input: 'transcript',
      timeoutMs: 30000,
      azureApiVersion: '2024-12-01-preview',
    });
    expect(c.postCallAnalysis.baseUrl).toBeUndefined();
  });

  it('parses VOICELINK_RECORDING_HOSTS as a trimmed comma list', () => {
    expect(parse({ VOICELINK_RECORDING_HOSTS: ' a.test, b.test ,,' }).voicelinkRecording.allowedHosts).toEqual(['a.test', 'b.test']);
  });

  // RC4: off by default (no redirect from media.plivo.com is followed); a list of bare hosts.
  it('PLIVO_RECORDING_REDIRECT_HOSTS: empty by default, unset or blank; a trimmed, lower-cased comma list', () => {
    expect(parse().plivoRecording.redirectHosts).toEqual([]);
    expect(parse({ PLIVO_RECORDING_REDIRECT_HOSTS: '' }).plivoRecording.redirectHosts).toEqual([]);
    expect(parse({ PLIVO_RECORDING_REDIRECT_HOSTS: ' Files.Example.com , cdn.example.net,,' }).plivoRecording.redirectHosts)
      .toEqual(['files.example.com', 'cdn.example.net']);
  });

  it.each([
    'https://files.example.com', 'files.example.com/path', 'files.example.com:443', '*.example.com',
    '169.254.169.254', '10.0.0.1', 'localhost', 'api.localhost', 'example', 'user@files.example.com', '[::1]',
  ])('PLIVO_RECORDING_REDIRECT_HOSTS refuses %s at load', (host) => {
    const r = parseConfig({ ...base, PLIVO_RECORDING_REDIRECT_HOSTS: host });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(JSON.stringify(r.issues)).toContain('PLIVO_RECORDING_REDIRECT_HOSTS');
  });

  // docs/twilio.md §2.8: Twilio's redirect list, by the same rule.
  it('TWILIO_RECORDING_REDIRECT_HOSTS: empty by default, unset or blank; a trimmed, lower-cased comma list; apart from Plivo`s', () => {
    expect(parse().twilioRecording.redirectHosts).toEqual([]);
    expect(parse({ TWILIO_RECORDING_REDIRECT_HOSTS: '' }).twilioRecording.redirectHosts).toEqual([]);
    const c = parse({ TWILIO_RECORDING_REDIRECT_HOSTS: ' Files.Example.com , cdn.example.net,,' });
    expect(c.twilioRecording.redirectHosts).toEqual(['files.example.com', 'cdn.example.net']);
    expect(c.plivoRecording.redirectHosts).toEqual([]);
  });

  it.each(['https://files.example.com', '*.example.com', '169.254.169.254', 'localhost', 'files.example.com:443'])(
    'TWILIO_RECORDING_REDIRECT_HOSTS refuses %s at load', (host) => {
      const r = parseConfig({ ...base, TWILIO_RECORDING_REDIRECT_HOSTS: host });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(JSON.stringify(r.issues)).toContain('TWILIO_RECORDING_REDIRECT_HOSTS');
    },
  );

  it('post-call analysis key falls back to OPENAI_API_KEY, or GEMINI_API_KEY for gemini', () => {
    expect(parse({ OPENAI_API_KEY: 'o' }).postCallAnalysis.apiKey).toBe('o');
    expect(parse({ POST_CALL_ANALYSIS_PROVIDER: 'gemini', GEMINI_API_KEY: 'g', OPENAI_API_KEY: 'o' }).postCallAnalysis.apiKey).toBe('g');
    expect(parse({ POST_CALL_ANALYSIS_API_KEY: 'dedicated', OPENAI_API_KEY: 'o' }).postCallAnalysis.apiKey).toBe('dedicated');
  });

  // OpenAI's key is a bearer token: a base URL sends requests to another host.
  it('never sends OPENAI_API_KEY to a base URL or to Azure', () => {
    const third = parse({ OPENAI_API_KEY: 'o', POST_CALL_ANALYSIS_BASE_URL: 'https://openrouter.ai/api/v1' });
    expect(third.postCallAnalysis.apiKey).toBeUndefined();
    expect(parse({ OPENAI_API_KEY: 'o', POST_CALL_ANALYSIS_PROVIDER: 'azure_openai' }).postCallAnalysis.apiKey).toBeUndefined();
    expect(parse({
      OPENAI_API_KEY: 'o', POST_CALL_ANALYSIS_BASE_URL: 'https://openrouter.ai/api/v1', POST_CALL_ANALYSIS_API_KEY: 'or',
    }).postCallAnalysis.apiKey).toBe('or');
  });

  it('defaults the model per provider', () => {
    expect(parse({ POST_CALL_ANALYSIS_PROVIDER: 'gemini' }).postCallAnalysis.model).toBe('gemini-3.5-flash');
    expect(parse({ POST_CALL_ANALYSIS_PROVIDER: 'azure_openai' }).postCallAnalysis.model).toBe('gpt-4o-mini');
    expect(parse({ POST_CALL_ANALYSIS_PROVIDER: 'gemini', POST_CALL_ANALYSIS_MODEL: '' }).postCallAnalysis.model).toBe('gemini-3.5-flash');
    expect(parse({ POST_CALL_ANALYSIS_PROVIDER: 'gemini', POST_CALL_ANALYSIS_MODEL: 'gemini-2.5-pro' }).postCallAnalysis.model).toBe('gemini-2.5-pro');
  });

  it('accepts openai as the older spelling of openai_compatible', () => {
    expect(parse({ POST_CALL_ANALYSIS_PROVIDER: 'openai' }).postCallAnalysis.provider).toBe('openai_compatible');
    expect(parse({ POST_CALL_ANALYSIS_PROVIDER: 'azure_openai' }).postCallAnalysis.provider).toBe('azure_openai');
    expect(parseConfig({ ...base, POST_CALL_ANALYSIS_PROVIDER: 'mistral' }).ok).toBe(false);
  });

  it('reads the OpenAI-compatible endpoint settings', () => {
    const c = parse({
      POST_CALL_ANALYSIS_BASE_URL: 'https://openrouter.ai/api/v1',
      POST_CALL_ANALYSIS_HEADERS: 'HTTP-Referer=https://agency.test, X-Title = Magick Agency ,',
      POST_CALL_ANALYSIS_STRUCTURED_OUTPUT: 'json_object',
    }).postCallAnalysis;
    expect(c.baseUrl).toBe('https://openrouter.ai/api/v1');
    expect(c.headers).toEqual({ 'HTTP-Referer': 'https://agency.test', 'X-Title': 'Magick Agency' });
    expect(c.structuredOutput).toBe('json_object');
    expect(parse({ POST_CALL_ANALYSIS_BASE_URL: '' }).postCallAnalysis.baseUrl).toBeUndefined();
    // Whitespace only is blank too (`blankAsUnset`, shared with the other blocks), not a URL to refuse.
    expect(parse({ POST_CALL_ANALYSIS_BASE_URL: '  ' }).postCallAnalysis.baseUrl).toBeUndefined();
    expect(parseConfig({ ...base, POST_CALL_ANALYSIS_BASE_URL: 'not a url' }).ok).toBe(false);
    expect(parseConfig({ ...base, POST_CALL_ANALYSIS_STRUCTURED_OUTPUT: 'xml' }).ok).toBe(false);
  });

  it('refuses a malformed header entry without echoing its value', () => {
    const r = parseConfig({ ...base, POST_CALL_ANALYSIS_HEADERS: 'Authorization: Bearer sk-secret' });
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain('sk-secret');
    const badName = parseConfig({ ...base, POST_CALL_ANALYSIS_HEADERS: 'My Header=sk-secret' });
    expect(badName.ok).toBe(false);
    expect(JSON.stringify(badName)).toContain('not a valid HTTP token');
    expect(JSON.stringify(badName)).not.toContain('sk-secret');
  });

  it('temperature: a number, or none to send none; anything else fails boot', () => {
    expect(parse({ POST_CALL_ANALYSIS_TEMPERATURE: '0' }).postCallAnalysis.temperature).toBe(0);
    expect(parse({ POST_CALL_ANALYSIS_TEMPERATURE: 'none' }).postCallAnalysis.temperature).toBeNull();
    expect(parse({ POST_CALL_ANALYSIS_TEMPERATURE: '' }).postCallAnalysis.temperature).toBe(0.3);
    expect(parseConfig({ ...base, POST_CALL_ANALYSIS_TEMPERATURE: 'warm' }).ok).toBe(false);
    expect(parseConfig({ ...base, POST_CALL_ANALYSIS_TEMPERATURE: '3' }).ok).toBe(false);
  });

  it('audio input: gemini only, with a 180 s default timeout on standard that an explicit value overrides', () => {
    const standard = { POST_CALL_ANALYSIS_SERVICE_TIER: 'standard' };
    const audio = parse({ ...standard, POST_CALL_ANALYSIS_PROVIDER: 'gemini', POST_CALL_ANALYSIS_INPUT: 'audio' }).postCallAnalysis;
    expect(audio).toMatchObject({ input: 'audio', timeoutMs: 180000 });
    expect(parse({
      POST_CALL_ANALYSIS_PROVIDER: 'gemini', POST_CALL_ANALYSIS_INPUT: 'audio', POST_CALL_ANALYSIS_TIMEOUT_MS: '60000',
    }).postCallAnalysis.timeoutMs).toBe(60000);

    const refused = parseConfig({ ...base, POST_CALL_ANALYSIS_INPUT: 'audio' });
    expect(refused.ok).toBe(false);
    expect(JSON.stringify(refused)).toContain('needs a provider that accepts audio (gemini)');
    expect(parseConfig({ ...base, POST_CALL_ANALYSIS_PROVIDER: 'azure_openai', POST_CALL_ANALYSIS_INPUT: 'audio' }).ok).toBe(false);
    expect(parseConfig({ ...base, POST_CALL_ANALYSIS_INPUT: 'video' }).ok).toBe(false);
    // Empty is unset, and a disabled block is not refused for its input.
    expect(parse({ POST_CALL_ANALYSIS_INPUT: '' }).postCallAnalysis.input).toBe('transcript');
    expect(parse({ POST_CALL_ANALYSIS_STRUCTURED_OUTPUT: '' }).postCallAnalysis.structuredOutput).toBe('json_schema');
    expect(parseConfig({ ...base, POST_CALL_ANALYSIS_ENABLED: 'false', POST_CALL_ANALYSIS_INPUT: 'audio' }).ok).toBe(true);
  });

  it('POST_CALL_ANALYSIS_THINKING_LEVEL: unset by default (the client\'s low); model_default; gemini only, refused at boot with another provider', () => {
    expect(parse().postCallAnalysis.thinkingLevel).toBeUndefined();
    const gemini = { POST_CALL_ANALYSIS_PROVIDER: 'gemini' };
    expect(parse(gemini).postCallAnalysis.thinkingLevel).toBeUndefined();
    expect(parse({ ...gemini, POST_CALL_ANALYSIS_THINKING_LEVEL: '' }).postCallAnalysis.thinkingLevel).toBeUndefined();
    expect(parse({ ...gemini, POST_CALL_ANALYSIS_THINKING_LEVEL: 'High' }).postCallAnalysis.thinkingLevel).toBe('high');
    // The way back to the model's own default thinking (no thinkingConfig), as before 2026-12.
    expect(parse({ ...gemini, POST_CALL_ANALYSIS_THINKING_LEVEL: 'MODEL_DEFAULT' }).postCallAnalysis.thinkingLevel).toBe('model_default');
    expect(parseConfig({ ...base, ...gemini, POST_CALL_ANALYSIS_THINKING_LEVEL: 'max' }).ok).toBe(false);

    for (const provider of ['openai_compatible', 'azure_openai']) {
      const refused = parseConfig({ ...base, POST_CALL_ANALYSIS_PROVIDER: provider, POST_CALL_ANALYSIS_THINKING_LEVEL: 'low' });
      expect(refused.ok, provider).toBe(false);
      expect(JSON.stringify(refused)).toContain(`POST_CALL_ANALYSIS_THINKING_LEVEL is a Gemini setting: it needs POST_CALL_ANALYSIS_PROVIDER=gemini, not ${provider}`);
    }
    // A disabled block is not refused for it, as for audio input.
    expect(parseConfig({ ...base, POST_CALL_ANALYSIS_ENABLED: 'false', POST_CALL_ANALYSIS_THINKING_LEVEL: 'low' }).ok).toBe(true);
  });

  it('POST_CALL_ANALYSIS_SERVICE_TIER: flex by default with gemini, with a 15 min timeout; a tier; refused with another provider', () => {
    // No gemini client: no tier, and the standard timeouts.
    expect(parse().postCallAnalysis).toMatchObject({ serviceTier: undefined, timeoutMs: 30000 });
    const gemini = { POST_CALL_ANALYSIS_PROVIDER: 'gemini' };
    expect(parse(gemini).postCallAnalysis).toMatchObject({ serviceTier: 'flex', timeoutMs: 15 * 60_000 });
    expect(parse({ ...gemini, POST_CALL_ANALYSIS_SERVICE_TIER: '' }).postCallAnalysis.serviceTier).toBe('flex');
    expect(parse({ ...gemini, POST_CALL_ANALYSIS_INPUT: 'audio' }).postCallAnalysis.timeoutMs).toBe(15 * 60_000);
    expect(parse({ ...gemini, POST_CALL_ANALYSIS_TIMEOUT_MS: '60000' }).postCallAnalysis.timeoutMs).toBe(60000);
    // standard (the way back) keeps the standard timeouts.
    expect(parse({ ...gemini, POST_CALL_ANALYSIS_SERVICE_TIER: 'standard' }).postCallAnalysis.timeoutMs).toBe(30000);
    expect(parse({ ...gemini, POST_CALL_ANALYSIS_SERVICE_TIER: 'priority' }).postCallAnalysis.timeoutMs).toBe(30000);
    // A gemini fallback behind another primary is on flex too, and so the block's timeout.
    expect(parse({
      OPENAI_API_KEY: 'o', POST_CALL_ANALYSIS_FALLBACK_PROVIDER: 'gemini', POST_CALL_ANALYSIS_FALLBACK_API_KEY: 'g',
    }).postCallAnalysis).toMatchObject({ serviceTier: 'flex', timeoutMs: 15 * 60_000 });
    for (const tier of ['flex', 'standard', 'priority']) {
      expect(parse({ ...gemini, POST_CALL_ANALYSIS_SERVICE_TIER: tier }).postCallAnalysis.serviceTier).toBe(tier);
    }
    expect(parse({ ...gemini, POST_CALL_ANALYSIS_SERVICE_TIER: 'FLEX' }).postCallAnalysis.serviceTier).toBe('flex');
    expect(parseConfig({ ...base, ...gemini, POST_CALL_ANALYSIS_SERVICE_TIER: 'batch' }).ok).toBe(false);
    const refused = parseConfig({ ...base, POST_CALL_ANALYSIS_SERVICE_TIER: 'flex' });
    expect(refused.ok).toBe(false);
    expect(JSON.stringify(refused)).toContain('POST_CALL_ANALYSIS_SERVICE_TIER is a Gemini setting: it needs POST_CALL_ANALYSIS_PROVIDER=gemini, not openai_compatible');
    expect(parseConfig({ ...base, POST_CALL_ANALYSIS_ENABLED: 'false', POST_CALL_ANALYSIS_SERVICE_TIER: 'flex' }).ok).toBe(true);
  });

  it('DIALER_TRANSCRIBE_SERVICE_TIER: flex by default, with a 15 min window timeout but the 180 s recording fetch; a tier; refused with sarvam', () => {
    const on = { DIALER_ANALYSIS_ENABLED: 'true' };
    expect(parse(on).dialerAnalysis).toMatchObject({
      transcribeServiceTier: 'flex', transcribeTimeoutMs: 15 * 60_000, recordingFetchTimeoutMs: 180_000,
    });
    // standard (the way back): the timeouts of before.
    expect(parse({ ...on, DIALER_TRANSCRIBE_SERVICE_TIER: 'standard' }).dialerAnalysis).toMatchObject({
      transcribeServiceTier: 'standard', transcribeTimeoutMs: 180_000, recordingFetchTimeoutMs: 180_000,
    });
    // An explicit timeout is both, whatever the tier, as before.
    expect(parse({ ...on, DIALER_TRANSCRIBE_TIMEOUT_MS: '240000' }).dialerAnalysis).toMatchObject({
      transcribeServiceTier: 'flex', transcribeTimeoutMs: 240_000, recordingFetchTimeoutMs: 240_000,
    });
    expect(parseConfig({ ...base, ...on, DIALER_TRANSCRIBE_SERVICE_TIER: 'cheap' }).ok).toBe(false);
    // The thinking level is the client's default (low) unless set; model_default is accepted.
    expect(parse(on).dialerAnalysis?.transcribeThinkingLevel).toBeUndefined();
    expect(parse({ ...on, DIALER_TRANSCRIBE_THINKING_LEVEL: 'model_default' }).dialerAnalysis?.transcribeThinkingLevel).toBe('model_default');

    const sarvam = { ...on, DIALER_TRANSCRIBER: 'sarvam' };
    expect(parseConfig({ ...base, ...sarvam }).ok).toBe(true);
    // Sarvam has no tier, and keeps the standard timeout.
    expect(parse(sarvam).dialerAnalysis).toMatchObject({ transcribeServiceTier: undefined, transcribeTimeoutMs: 180_000 });
    for (const env of ['DIALER_TRANSCRIBE_SERVICE_TIER', 'DIALER_TRANSCRIBE_THINKING_LEVEL']) {
      const refused = parseConfig({ ...base, ...sarvam, [env]: env.endsWith('TIER') ? 'flex' : 'low' });
      expect(refused.ok, env).toBe(false);
      expect(JSON.stringify(refused)).toContain(`${env} is a Gemini setting: it needs DIALER_TRANSCRIBER=gemini, not sarvam`);
    }
  });

  describe('anthropic', () => {
    const anthropic = { POST_CALL_ANALYSIS_PROVIDER: 'anthropic', POST_CALL_ANALYSIS_MODEL: 'test-model' };
    const issues = (extra: Record<string, string>) => JSON.stringify(parseConfig({ ...base, ...extra }));

    it('boots with only the provider and a model: no temperature, max output tokens 16000, thinking off, effort low', () => {
      const c = parse({ ...anthropic, ANTHROPIC_API_KEY: 'a', OPENAI_API_KEY: 'o' }).postCallAnalysis;
      expect(c).toMatchObject({
        provider: 'anthropic',
        model: 'test-model',
        apiKey: 'a',
        temperature: null,
        maxOutputTokens: 16000,
        anthropicThinking: 'off',
        anthropicEffort: 'low',
        input: 'transcript',
        timeoutMs: 30000,
      });
      expect(c.fallback).toBeUndefined();
      // The shared key never stands in for a dedicated one.
      expect(parse({ ...anthropic, ANTHROPIC_API_KEY: 'a', POST_CALL_ANALYSIS_API_KEY: 'd' }).postCallAnalysis.apiKey).toBe('d');
    });

    it('needs POST_CALL_ANALYSIS_MODEL: there is no default Claude model', () => {
      const r = issues({ POST_CALL_ANALYSIS_PROVIDER: 'anthropic' });
      expect(r).toContain('"ok":false');
      expect(r).toContain('POST_CALL_ANALYSIS_MODEL must be set for POST_CALL_ANALYSIS_PROVIDER=anthropic');
      expect(issues({ POST_CALL_ANALYSIS_PROVIDER: 'anthropic', POST_CALL_ANALYSIS_MODEL: ' ' })).toContain('POST_CALL_ANALYSIS_MODEL must be set');
      // A disabled block is not refused for it.
      expect(parseConfig({ ...base, POST_CALL_ANALYSIS_PROVIDER: 'anthropic', POST_CALL_ANALYSIS_ENABLED: 'false' }).ok).toBe(true);
    });

    it('refuses a temperature (Claude models return a 400 for one); none and blank are fine', () => {
      expect(issues({ ...anthropic, POST_CALL_ANALYSIS_TEMPERATURE: '0.3' }))
        .toContain('POST_CALL_ANALYSIS_TEMPERATURE must be unset or none for anthropic');
      expect(parseConfig({ ...base, ...anthropic, POST_CALL_ANALYSIS_TEMPERATURE: '0' }).ok).toBe(false);
      expect(parse({ ...anthropic, POST_CALL_ANALYSIS_TEMPERATURE: 'none' }).postCallAnalysis.temperature).toBeNull();
      expect(parse({ ...anthropic, POST_CALL_ANALYSIS_TEMPERATURE: '' }).postCallAnalysis.temperature).toBeNull();
      // Every other provider keeps 0.3 when unset.
      expect(parse({ POST_CALL_ANALYSIS_PROVIDER: 'gemini' }).postCallAnalysis.temperature).toBe(0.3);
    });

    it('refuses audio input: Claude reads the transcript only', () => {
      const r = issues({ ...anthropic, POST_CALL_ANALYSIS_INPUT: 'audio' });
      expect(r).toContain('"ok":false');
      expect(r).toContain('POST_CALL_ANALYSIS_INPUT=audio needs a provider that accepts audio (gemini), not anthropic');
    });

    it('reads max output tokens, thinking and effort, and refuses values outside their sets', () => {
      const c = parse({
        ...anthropic,
        POST_CALL_ANALYSIS_MAX_OUTPUT_TOKENS: '8000',
        POST_CALL_ANALYSIS_ANTHROPIC_THINKING: 'adaptive',
        POST_CALL_ANALYSIS_ANTHROPIC_EFFORT: 'high',
      }).postCallAnalysis;
      expect(c).toMatchObject({ maxOutputTokens: 8000, anthropicThinking: 'adaptive', anthropicEffort: 'high' });
      expect(parse({ ...anthropic, POST_CALL_ANALYSIS_ANTHROPIC_EFFORT: 'medium' }).postCallAnalysis.anthropicEffort).toBe('medium');
      expect(parse({ ...anthropic, POST_CALL_ANALYSIS_ANTHROPIC_THINKING: '' }).postCallAnalysis.anthropicThinking).toBe('off');
      expect(parse({ ...anthropic, POST_CALL_ANALYSIS_MAX_OUTPUT_TOKENS: '' }).postCallAnalysis.maxOutputTokens).toBe(16000);
      for (const [key, bad] of [
        ['POST_CALL_ANALYSIS_ANTHROPIC_THINKING', 'enabled'],
        ['POST_CALL_ANALYSIS_ANTHROPIC_EFFORT', 'max'],
        ['POST_CALL_ANALYSIS_ANTHROPIC_EFFORT', 'xhigh'],
        ['POST_CALL_ANALYSIS_MAX_OUTPUT_TOKENS', '512'],
        ['POST_CALL_ANALYSIS_MAX_OUTPUT_TOKENS', '100000'],
        ['POST_CALL_ANALYSIS_MAX_OUTPUT_TOKENS', '1.5'],
      ] as const) {
        expect(parseConfig({ ...base, ...anthropic, [key]: bad }).ok, `${key}=${bad}`).toBe(false);
      }
    });

    it('max output tokens, thinking and effort are Anthropic settings: refused at boot unless the primary or the fallback is anthropic', () => {
      const settings = {
        POST_CALL_ANALYSIS_MAX_OUTPUT_TOKENS: '8000',
        POST_CALL_ANALYSIS_ANTHROPIC_THINKING: 'adaptive',
        POST_CALL_ANALYSIS_ANTHROPIC_EFFORT: 'medium',
      };
      for (const provider of ['openai_compatible', 'azure_openai', 'gemini']) {
        for (const [env, value] of Object.entries(settings)) {
          const refused = parseConfig({ ...base, POST_CALL_ANALYSIS_PROVIDER: provider, [env]: value });
          expect(refused.ok, `${provider} ${env}`).toBe(false);
          expect(JSON.stringify(refused)).toContain(
            `${env} is an Anthropic setting: it needs POST_CALL_ANALYSIS_PROVIDER=anthropic, not ${provider} (or POST_CALL_ANALYSIS_FALLBACK_PROVIDER=anthropic)`,
          );
        }
        // Blank is unset, and the defaults are not refused.
        expect(parseConfig({ ...base, POST_CALL_ANALYSIS_PROVIDER: provider, POST_CALL_ANALYSIS_MAX_OUTPUT_TOKENS: '' }).ok, provider).toBe(true);
      }
      // A disabled block is not refused for them.
      expect(parseConfig({ ...base, POST_CALL_ANALYSIS_ENABLED: 'false', ...settings }).ok).toBe(true);
      // An anthropic fallback behind another primary takes them.
      expect(parse({
        POST_CALL_ANALYSIS_PROVIDER: 'gemini',
        POST_CALL_ANALYSIS_FALLBACK_PROVIDER: 'anthropic',
        POST_CALL_ANALYSIS_FALLBACK_MODEL: 'test-model',
        ANTHROPIC_API_KEY: 'a',
        ...settings,
      }).postCallAnalysis).toMatchObject({ maxOutputTokens: 8000, anthropicThinking: 'adaptive', anthropicEffort: 'medium' });
    });
  });

  describe('fallback provider', () => {
    it('unset or blank: no fallback', () => {
      expect(parse().postCallAnalysis.fallback).toBeUndefined();
      expect(parse({ POST_CALL_ANALYSIS_FALLBACK_PROVIDER: ' ' }).postCallAnalysis.fallback).toBeUndefined();
    });

    it('gemini behind anthropic: the default model and GEMINI_API_KEY, resolved like the primary', () => {
      const c = parse({
        POST_CALL_ANALYSIS_PROVIDER: 'anthropic',
        POST_CALL_ANALYSIS_MODEL: 'test-model',
        ANTHROPIC_API_KEY: 'a',
        POST_CALL_ANALYSIS_FALLBACK_PROVIDER: 'gemini',
        GEMINI_API_KEY: 'g',
      }).postCallAnalysis;
      expect(c.apiKey).toBe('a');
      expect(c.fallback).toEqual({ provider: 'gemini', model: 'gemini-3.5-flash', apiKey: 'g', temperature: 0.3 });
    });

    it('reads its own model, key and temperature; openai (OpenAI itself) takes OPENAI_API_KEY even when the primary has a base URL', () => {
      expect(parse({
        POST_CALL_ANALYSIS_FALLBACK_PROVIDER: 'gemini',
        POST_CALL_ANALYSIS_FALLBACK_MODEL: 'gemini-2.5-pro',
        POST_CALL_ANALYSIS_FALLBACK_API_KEY: 'fk',
        POST_CALL_ANALYSIS_FALLBACK_TEMPERATURE: 'none',
        GEMINI_API_KEY: 'g',
      }).postCallAnalysis.fallback).toEqual({ provider: 'gemini', model: 'gemini-2.5-pro', apiKey: 'fk', temperature: null });
      expect(parse({
        POST_CALL_ANALYSIS_BASE_URL: 'https://openrouter.ai/api/v1',
        POST_CALL_ANALYSIS_FALLBACK_PROVIDER: 'openai',
        OPENAI_API_KEY: 'o',
      }).postCallAnalysis.fallback).toEqual({ provider: 'openai_compatible', model: 'gpt-4o-mini', apiKey: 'o', temperature: 0.3 });
    });

    it('anthropic as the fallback: needs its model, takes ANTHROPIC_API_KEY, refuses a temperature', () => {
      const ok = parse({
        POST_CALL_ANALYSIS_PROVIDER: 'gemini',
        POST_CALL_ANALYSIS_FALLBACK_PROVIDER: 'anthropic',
        POST_CALL_ANALYSIS_FALLBACK_MODEL: 'test-model',
        ANTHROPIC_API_KEY: 'a',
      }).postCallAnalysis.fallback;
      expect(ok).toEqual({ provider: 'anthropic', model: 'test-model', apiKey: 'a', temperature: null });
      const noModel = JSON.stringify(parseConfig({ ...base, POST_CALL_ANALYSIS_FALLBACK_PROVIDER: 'anthropic' }));
      expect(noModel).toContain('POST_CALL_ANALYSIS_FALLBACK_MODEL must be set');
      expect(parseConfig({
        ...base,
        POST_CALL_ANALYSIS_FALLBACK_PROVIDER: 'anthropic',
        POST_CALL_ANALYSIS_FALLBACK_MODEL: 'test-model',
        POST_CALL_ANALYSIS_FALLBACK_TEMPERATURE: '0.2',
      }).ok).toBe(false);
    });

    it('the Gemini thinking level and service tier: accepted behind another primary when the fallback is gemini, refused otherwise', () => {
      const anthropicFirst = { POST_CALL_ANALYSIS_PROVIDER: 'anthropic', POST_CALL_ANALYSIS_MODEL: 'test-model' };
      const settings = { POST_CALL_ANALYSIS_THINKING_LEVEL: 'low', POST_CALL_ANALYSIS_SERVICE_TIER: 'flex' };
      expect(parse({ ...anthropicFirst, ...settings, POST_CALL_ANALYSIS_FALLBACK_PROVIDER: 'gemini', GEMINI_API_KEY: 'g' }).postCallAnalysis)
        .toMatchObject({ thinkingLevel: 'low', serviceTier: 'flex', fallback: { provider: 'gemini' } });
      for (const fallback of [{}, { POST_CALL_ANALYSIS_FALLBACK_PROVIDER: 'openai' }]) {
        const refused = JSON.stringify(parseConfig({ ...base, ...anthropicFirst, ...settings, ...fallback }));
        expect(refused).toContain('POST_CALL_ANALYSIS_THINKING_LEVEL is a Gemini setting: it needs POST_CALL_ANALYSIS_PROVIDER=gemini, not anthropic (or POST_CALL_ANALYSIS_FALLBACK_PROVIDER=gemini)');
        expect(refused).toContain('POST_CALL_ANALYSIS_SERVICE_TIER is a Gemini setting');
      }
    });

    it('a blank POST_CALL_ANALYSIS_FALLBACK_API_KEY is unset: the shared key; no key at all is refused at boot', () => {
      const gemini = { POST_CALL_ANALYSIS_FALLBACK_PROVIDER: 'gemini' };
      expect(parse({ ...gemini, POST_CALL_ANALYSIS_FALLBACK_API_KEY: '', GEMINI_API_KEY: 'g' }).postCallAnalysis.fallback?.apiKey).toBe('g');
      expect(parse({ ...gemini, POST_CALL_ANALYSIS_FALLBACK_API_KEY: '  ', GEMINI_API_KEY: 'g' }).postCallAnalysis.fallback?.apiKey).toBe('g');
      for (const keys of [{}, { POST_CALL_ANALYSIS_FALLBACK_API_KEY: '' }, { GEMINI_API_KEY: '' }]) {
        const refused = parseConfig({ ...base, ...gemini, ...keys });
        expect(refused.ok, JSON.stringify(keys)).toBe(false);
        expect(JSON.stringify(refused)).toContain('POST_CALL_ANALYSIS_FALLBACK_PROVIDER=gemini has no API key: set POST_CALL_ANALYSIS_FALLBACK_API_KEY or GEMINI_API_KEY');
      }
      expect(JSON.stringify(parseConfig({ ...base, POST_CALL_ANALYSIS_FALLBACK_PROVIDER: 'openai' })))
        .toContain('has no API key: set POST_CALL_ANALYSIS_FALLBACK_API_KEY or OPENAI_API_KEY');
      // A disabled block is not refused for it.
      expect(parseConfig({ ...base, ...gemini, POST_CALL_ANALYSIS_ENABLED: 'false' }).ok).toBe(true);
    });

    it('refuses a fallback that is the primary again (same provider and model), not another model or endpoint', () => {
      const same = parseConfig({
        ...base, POST_CALL_ANALYSIS_PROVIDER: 'gemini', GEMINI_API_KEY: 'g', POST_CALL_ANALYSIS_FALLBACK_PROVIDER: 'gemini',
      });
      expect(JSON.stringify(same)).toContain('name the primary\'s provider and model: a fallback must be another provider or model');
      expect(parseConfig({
        ...base, POST_CALL_ANALYSIS_PROVIDER: 'anthropic', POST_CALL_ANALYSIS_MODEL: 'test-model', ANTHROPIC_API_KEY: 'a',
        POST_CALL_ANALYSIS_FALLBACK_PROVIDER: 'anthropic', POST_CALL_ANALYSIS_FALLBACK_MODEL: 'test-model',
      }).ok).toBe(false);
      // Another model of the same provider is a fallback.
      expect(parse({
        POST_CALL_ANALYSIS_PROVIDER: 'anthropic', POST_CALL_ANALYSIS_MODEL: 'test-model', ANTHROPIC_API_KEY: 'a',
        POST_CALL_ANALYSIS_FALLBACK_PROVIDER: 'anthropic', POST_CALL_ANALYSIS_FALLBACK_MODEL: 'other-test-model',
      }).postCallAnalysis.fallback?.model).toBe('other-test-model');
      // An openai_compatible primary elsewhere (a base URL) and OpenAI itself behind it, same model name.
      expect(parse({
        POST_CALL_ANALYSIS_BASE_URL: 'https://openrouter.ai/api/v1', POST_CALL_ANALYSIS_FALLBACK_PROVIDER: 'openai', OPENAI_API_KEY: 'o',
      }).postCallAnalysis.fallback?.model).toBe('gpt-4o-mini');
      expect(parseConfig({ ...base, POST_CALL_ANALYSIS_FALLBACK_PROVIDER: 'openai', OPENAI_API_KEY: 'o' }).ok).toBe(false);
    });

    it('refuses audio input with a fallback, and a provider it does not take', () => {
      const audio = JSON.stringify(parseConfig({
        ...base, POST_CALL_ANALYSIS_PROVIDER: 'gemini', POST_CALL_ANALYSIS_INPUT: 'audio', POST_CALL_ANALYSIS_FALLBACK_PROVIDER: 'gemini',
      }));
      expect(audio).toContain('POST_CALL_ANALYSIS_FALLBACK_PROVIDER needs POST_CALL_ANALYSIS_INPUT=transcript');
      expect(parseConfig({ ...base, POST_CALL_ANALYSIS_FALLBACK_PROVIDER: 'azure_openai' }).ok).toBe(false);
      expect(parseConfig({ ...base, POST_CALL_ANALYSIS_FALLBACK_PROVIDER: 'mistral' }).ok).toBe(false);
    });
  });

  it('dialer analysis block appears only when DIALER_ANALYSIS_ENABLED is set, with the transcriber key fallback', () => {
    const c = parse({ DIALER_ANALYSIS_ENABLED: 'true', GEMINI_API_KEY: 'g' });
    expect(c.dialerAnalysis).toMatchObject({ enabled: true, geminiApiKey: 'g', geminiModel: 'gemini-3.5-flash' });
    expect(parse({ DIALER_ANALYSIS_ENABLED: 'true', GEMINI_API_KEY: 'g', DIALER_TRANSCRIBE_API_KEY: 'd' }).dialerAnalysis?.geminiApiKey).toBe('d');
  });

  it('DIALER_TRANSCRIBE_THINKING_LEVEL: unset by default (the client sends medium); a level in any case; anything else refused at boot', () => {
    const on = { DIALER_ANALYSIS_ENABLED: 'true' };
    expect(parse(on).dialerAnalysis?.transcribeThinkingLevel).toBeUndefined();
    expect(parse({ ...on, DIALER_TRANSCRIBE_THINKING_LEVEL: '' }).dialerAnalysis?.transcribeThinkingLevel).toBeUndefined();
    for (const level of ['minimal', 'low', 'medium', 'high']) {
      expect(parse({ ...on, DIALER_TRANSCRIBE_THINKING_LEVEL: level }).dialerAnalysis?.transcribeThinkingLevel).toBe(level);
    }
    expect(parse({ ...on, DIALER_TRANSCRIBE_THINKING_LEVEL: ' LOW ' }).dialerAnalysis?.transcribeThinkingLevel).toBe('low');
    for (const bad of ['none', 'max', '0']) {
      const r = parseConfig({ ...base, ...on, DIALER_TRANSCRIBE_THINKING_LEVEL: bad });
      expect(r.ok, bad).toBe(false);
    }
  });

  it('reads DIALER_ANALYSIS_MIN_ANALYSIS_TALK_TIME_SECONDS; 30 by default, 0 analyses every transcribed call', () => {
    const on = { DIALER_ANALYSIS_ENABLED: 'true' };
    expect(parse(on).dialerAnalysis?.minAnalysisTalkTimeSeconds).toBe(30);
    expect(parse({ ...on, DIALER_ANALYSIS_MIN_ANALYSIS_TALK_TIME_SECONDS: '45' }).dialerAnalysis?.minAnalysisTalkTimeSeconds).toBe(45);
    expect(parse({ ...on, DIALER_ANALYSIS_MIN_ANALYSIS_TALK_TIME_SECONDS: '0' }).dialerAnalysis?.minAnalysisTalkTimeSeconds).toBe(0);
    expect(parseConfig({ ...base, ...on, DIALER_ANALYSIS_MIN_ANALYSIS_TALK_TIME_SECONDS: '5' }).ok).toBe(false);
    // The default is not held to a raised transcription floor: calls under that are never transcribed.
    expect(parse({ ...on, DIALER_ANALYSIS_MIN_TALK_TIME_SECONDS: '40' }).dialerAnalysis?.minAnalysisTalkTimeSeconds).toBe(30);
  });

  it('reads the retention windows and refuses a row window below the floor', () => {
    const c = parse({ AGENCY_RETENTION_DAYS: '400', AGENCY_TRANSCRIPT_RETENTION_DAYS: '7' });
    expect(c.retention.agencyRetentionDays).toBe(400);
    expect(c.retention.agencyTranscriptRetentionDays).toBe(7);
    expect(parseConfig({ ...base, AGENCY_RETENTION_DAYS: '4' }).ok).toBe(false);
  });

  it('ANALYSIS_WORKERS: 0 by default (slots in the server process), 0-32 accepted, anything else refused at boot', () => {
    const on = { DIALER_ANALYSIS_ENABLED: 'true' };
    expect(parse(on).dialerAnalysis?.processes).toBe(0);
    expect(parse({ ...on, ANALYSIS_WORKERS: '3' }).dialerAnalysis?.processes).toBe(3);
    expect(parse({ ...on, ANALYSIS_WORKERS: '32' }).dialerAnalysis?.processes).toBe(32);
    for (const bad of ['-1', '33', '1.5', 'two']) {
      const r = parseConfig({ ...base, ...on, ANALYSIS_WORKERS: bad });
      expect(r.ok, bad).toBe(false);
    }
  });
});

