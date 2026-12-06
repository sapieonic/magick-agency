/*
 * The factory has no fallback to a live pipeline's key (there are no live pipelines);
 * the fallback lives in the env reader (OPENAI_API_KEY /
 * GEMINI_API_KEY -> `postCallAnalysis.apiKey`) and is tested in
 * test/unit/config/analysis-config.test.ts. "returns null when no API key" now just
 * omits the key.
 */
import { describe, it, expect, vi } from 'vitest';

const logs = vi.hoisted(() => ({ warn: vi.fn() }));

vi.mock('openai', () => ({
  default: class MockOpenAI {
    chat = { completions: { create: vi.fn() } };
    constructor() {}
  },
  AzureOpenAI: class MockAzureOpenAI {
    chat = { completions: { create: vi.fn() } };
    constructor() {}
  },
}));

vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createChildLogger: () => ({
    info: vi.fn(),
    warn: logs.warn,
    error: vi.fn(),
    debug: vi.fn(),
  }),
  Traced: Object.assign(
    () => (_method: any, _ctx: any) => _method,
    { getSpan: () => ({ setAttribute: vi.fn(), setStatus: vi.fn(), end: vi.fn() }) },
  ),
}));

import {
  createAnalysisService,
  postCallAnalysisClientConfig,
  postCallAnalysisFallbackClientConfig,
} from '../../../src/analysis/index.js';
import type { AppConfig } from '../../../src/config/schema.js';

function makeConfig(overrides: Record<string, any> = {}): AppConfig {
  return {
    postCallAnalysis: {
      enabled: true,
      provider: 'openai_compatible',
      model: 'gpt-4o-mini',
      timeoutMs: 30000,
      maxConversationTurns: 200,
      apiKey: 'test-key',
      headers: {},
      structuredOutput: 'json_schema',
      temperature: 0.3,
      azureApiVersion: '2024-12-01-preview',
      ...overrides,
    },
  } as unknown as AppConfig;
}

describe('createAnalysisService (factory)', () => {
  it('returns null when disabled', () => {
    const service = createAnalysisService(makeConfig({ enabled: false }));
    expect(service).toBeNull();
  });

  it('creates openai_compatible service with dedicated API key', () => {
    const service = createAnalysisService(makeConfig({ provider: 'openai_compatible', apiKey: 'my-openai-key' }));
    expect(service).not.toBeNull();
  });

  it('creates gemini service with dedicated API key', () => {
    const service = createAnalysisService(makeConfig({ provider: 'gemini', apiKey: 'my-gemini-key' }));
    expect(service).not.toBeNull();
  });

  it('returns null when no API key available', () => {
    const service = createAnalysisService(makeConfig({ provider: 'openai_compatible', apiKey: undefined }));
    expect(service).toBeNull();
  });

  it('creates a keyless openai_compatible service only when a base URL is set (self-hosted endpoint)', () => {
    expect(createAnalysisService(makeConfig({
      provider: 'openai_compatible', apiKey: undefined, baseUrl: 'http://localhost:11434/v1',
    }))).not.toBeNull();
  });

  it('returns null for gemini without an API key', () => {
    expect(createAnalysisService(makeConfig({ provider: 'gemini', apiKey: undefined }))).toBeNull();
  });

  it('creates azure_openai service with dedicated azure key', () => {
    const service = createAnalysisService(makeConfig({
      provider: 'azure_openai',
      azureApiKey: 'azure-specific-key',
      azureEndpoint: 'https://myresource.openai.azure.com',
      azureDeployment: 'gpt-4o',
    }));
    expect(service).not.toBeNull();
  });

  it('azure_openai falls back to shared apiKey when no azureApiKey', () => {
    const service = createAnalysisService(makeConfig({
      provider: 'azure_openai',
      apiKey: 'shared-key',
      azureApiKey: undefined,
      azureEndpoint: 'https://myresource.openai.azure.com',
      azureDeployment: 'gpt-4o',
    }));
    expect(service).not.toBeNull();
  });

  it('returns null for azure_openai when endpoint is missing', () => {
    const service = createAnalysisService(makeConfig({
      provider: 'azure_openai',
      azureApiKey: 'azure-key',
      azureEndpoint: undefined,
      azureDeployment: 'gpt-4o',
    }));
    expect(service).toBeNull();
  });

  it('anthropic: builds the client config from the block (max output tokens, thinking, effort, timeout)', () => {
    const config = makeConfig({
      provider: 'anthropic', model: 'test-model', apiKey: 'a', temperature: null,
      maxOutputTokens: 16000, anthropicThinking: 'off', anthropicEffort: 'low',
    });
    expect(postCallAnalysisClientConfig(config)).toEqual({
      provider: 'anthropic', model: 'test-model', apiKey: 'a',
      maxOutputTokens: 16000, thinking: 'off', effort: 'low', timeoutMs: 30000,
    });
    expect(createAnalysisService(config)?.['client'].provider).toBe('anthropic');
    expect(createAnalysisService(makeConfig({ ...config.postCallAnalysis, apiKey: undefined }))).toBeNull();
  });
});

describe('POST_CALL_ANALYSIS_SERVICE_TIER on the gemini client', () => {
  it('set: handed to the gemini client (unset: see the thinking level tests, no serviceTier)', () => {
    expect(postCallAnalysisClientConfig(makeConfig({
      provider: 'gemini', model: 'gemini-3.5-flash', apiKey: 'g', serviceTier: 'flex',
    }))).toEqual({ provider: 'gemini', model: 'gemini-3.5-flash', apiKey: 'g', timeoutMs: 30000, serviceTier: 'flex' });
  });
});

describe('POST_CALL_ANALYSIS_THINKING_LEVEL on the gemini client', () => {
  it('unset: the gemini client config is exactly what it was (no thinking level)', () => {
    expect(postCallAnalysisClientConfig(makeConfig({ provider: 'gemini', model: 'gemini-3.5-flash', apiKey: 'g' }))).toEqual({
      provider: 'gemini', model: 'gemini-3.5-flash', apiKey: 'g', timeoutMs: 30000,
    });
  });

  it('set: handed to the gemini client', () => {
    expect(postCallAnalysisClientConfig(makeConfig({
      provider: 'gemini', model: 'gemini-3.5-flash', apiKey: 'g', thinkingLevel: 'low',
    }))).toEqual({ provider: 'gemini', model: 'gemini-3.5-flash', apiKey: 'g', timeoutMs: 30000, thinkingLevel: 'low' });
  });

  it('warns at boot when the model is not Gemini 3.x (the level is not sent there), and not otherwise', () => {
    logs.warn.mockClear();
    expect(createAnalysisService(makeConfig({ provider: 'gemini', model: 'gemini-3.5-flash', apiKey: 'g', thinkingLevel: 'low' }))).not.toBeNull();
    expect(createAnalysisService(makeConfig({ provider: 'gemini', model: 'gemini-2.5-flash', apiKey: 'g' }))).not.toBeNull();
    expect(logs.warn).not.toHaveBeenCalled();
    expect(createAnalysisService(makeConfig({ provider: 'gemini', model: 'gemini-2.5-flash', apiKey: 'g', thinkingLevel: 'low' }))).not.toBeNull();
    expect(logs.warn).toHaveBeenCalledWith(
      { model: 'gemini-2.5-flash', thinkingLevel: 'low' },
      expect.stringContaining('Gemini 3.x setting'),
    );
  });
});

describe('createAnalysisService: fallback provider', () => {
  const withFallback = (fallback: Record<string, unknown> | undefined) => makeConfig({
    provider: 'anthropic', model: 'test-model', apiKey: 'a', temperature: null,
    maxOutputTokens: 16000, anthropicThinking: 'adaptive', anthropicEffort: 'medium', fallback,
  });

  it('no fallback configured: none built', () => {
    const config = withFallback(undefined);
    expect(postCallAnalysisFallbackClientConfig(config)).toBeNull();
    expect(createAnalysisService(config)?.['fallback']).toBeNull();
  });

  it('gemini fallback: its own model and key, the shared timeout, its temperature passed to the service', () => {
    const config = withFallback({ provider: 'gemini', model: 'gemini-3.5-flash', apiKey: 'g', temperature: 0.3 });
    expect(postCallAnalysisFallbackClientConfig(config)).toEqual({
      provider: 'gemini', model: 'gemini-3.5-flash', apiKey: 'g', timeoutMs: 30000,
    });
    const fallback = createAnalysisService(config)?.['fallback'];
    expect([fallback?.client.provider, fallback?.client.model, fallback?.temperature]).toEqual(['gemini', 'gemini-3.5-flash', 0.3]);
  });

  it('anthropic and openai fallbacks: anthropic shares the block settings; openai is OpenAI itself (no base URL)', () => {
    const behindGemini = makeConfig({
      provider: 'gemini', apiKey: 'g', baseUrl: 'https://example.test/v1',
      maxOutputTokens: 8000, anthropicThinking: 'off', anthropicEffort: 'high',
      fallback: { provider: 'anthropic', model: 'test-model', apiKey: 'a', temperature: null },
    });
    expect(postCallAnalysisFallbackClientConfig(behindGemini)).toEqual({
      provider: 'anthropic', model: 'test-model', apiKey: 'a',
      maxOutputTokens: 8000, thinking: 'off', effort: 'high', timeoutMs: 30000,
    });
    expect(postCallAnalysisFallbackClientConfig(makeConfig({
      baseUrl: 'https://example.test/v1',
      fallback: { provider: 'openai_compatible', model: 'gpt-4o-mini', apiKey: 'o', temperature: 0.3 },
    }))).toEqual({ provider: 'openai_compatible', model: 'gpt-4o-mini', apiKey: 'o', timeoutMs: 30000 });
  });

  it('gemini fallback: takes the block\'s Gemini thinking level and service tier, and warns when its model has no thinking level', () => {
    const config = withFallback({ provider: 'gemini', model: 'gemini-3.5-flash', apiKey: 'g', temperature: 0.3 });
    config.postCallAnalysis.thinkingLevel = 'low';
    config.postCallAnalysis.serviceTier = 'flex';
    expect(postCallAnalysisFallbackClientConfig(config)).toEqual({
      provider: 'gemini', model: 'gemini-3.5-flash', apiKey: 'g', timeoutMs: 30000, thinkingLevel: 'low', serviceTier: 'flex',
    });
    // The anthropic primary takes neither.
    expect(postCallAnalysisClientConfig(config)).not.toHaveProperty('thinkingLevel');
    expect(postCallAnalysisClientConfig(config)).not.toHaveProperty('serviceTier');

    logs.warn.mockClear();
    expect(createAnalysisService(config)).not.toBeNull();
    expect(logs.warn).not.toHaveBeenCalled();
    config.postCallAnalysis.fallback!.model = 'gemini-2.5-flash';
    expect(createAnalysisService(config)?.['fallback']?.client.model).toBe('gemini-2.5-flash');
    expect(logs.warn).toHaveBeenCalledWith(
      { model: 'gemini-2.5-flash', thinkingLevel: 'low', fallback: true },
      expect.stringContaining('Gemini 3.x setting'),
    );
  });

  it('a fallback without its key is refused, not run without (the config block refuses it at boot first)', () => {
    expect(() => createAnalysisService(withFallback({ provider: 'gemini', model: 'gemini-3.5-flash', apiKey: undefined, temperature: 0.3 })))
      .toThrow('POST_CALL_ANALYSIS_FALLBACK_PROVIDER is set but gemini: no API key');
  });

  it('warns at boot when a known Claude family refuses the thinking or effort configured, primary and fallback', () => {
    logs.warn.mockClear();
    createAnalysisService(withFallback(undefined));
    expect(logs.warn).not.toHaveBeenCalled();

    // Thinking off on a family that cannot turn it off; adaptive (withFallback's) is fine.
    createAnalysisService(makeConfig({
      provider: 'anthropic', model: 'claude-sonnet-5-5-test', apiKey: 'a', temperature: null,
      maxOutputTokens: 16000, anthropicThinking: 'off', anthropicEffort: 'low',
    }));
    expect(logs.warn).toHaveBeenCalledWith(
      { model: 'claude-sonnet-5-5-test', thinking: 'off', effort: 'low', role: 'primary' },
      expect.stringContaining('cannot turn thinking off'),
    );

    logs.warn.mockClear();
    createAnalysisService(makeConfig({
      provider: 'gemini', model: 'gemini-3.5-flash', apiKey: 'g',
      maxOutputTokens: 16000, anthropicThinking: 'off', anthropicEffort: 'low',
      fallback: { provider: 'anthropic', model: 'claude-haiku-4-5-test', apiKey: 'a', temperature: null },
    }));
    expect(logs.warn).toHaveBeenCalledWith(
      { model: 'claude-haiku-4-5-test', thinking: 'off', effort: 'low', role: 'fallback' },
      expect.stringContaining('takes no effort setting'),
    );
  });
});
