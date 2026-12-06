import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ConversationEntry } from '@magick-agency/db/models/conversation-entry.model';
import type { AnalyticsConfig } from '@magick-agency/db/models/prompt.model';


const mocks = vi.hoisted(() => ({
  chatCompletionsCreate: vi.fn(),
  azureChatCompletionsCreate: vi.fn(),
  OpenAICtor: vi.fn(),
  AzureOpenAICtor: vi.fn(),
  logWarn: vi.fn(),
  logInfo: vi.fn(),
  anthropicCreate: vi.fn(),
  spanSetAttribute: vi.fn(),
}));

vi.mock('@anthropic-ai/sdk', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  default: class MockAnthropic {
    messages = { create: mocks.anthropicCreate };
  },
}));

vi.mock('openai', () => ({
  default: class MockOpenAI {
    chat = { completions: { create: mocks.chatCompletionsCreate } };
    constructor(opts: any) { mocks.OpenAICtor(opts); }
  },
  AzureOpenAI: class MockAzureOpenAI {
    chat = { completions: { create: mocks.azureChatCompletionsCreate } };
    constructor(opts: any) { mocks.AzureOpenAICtor(opts); }
  },
}));

vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createChildLogger: () => ({
    info: mocks.logInfo,
    warn: mocks.logWarn,
    error: vi.fn(),
    debug: vi.fn(),
  }),
  Traced: Object.assign(
    () => (_method: any, _ctx: any) => _method,
    { getSpan: () => ({ setAttribute: mocks.spanSetAttribute, setStatus: vi.fn(), end: vi.fn() }) },
  ),
}));

import { PostCallAnalysisService, bothProvidersFailed } from '../../../src/analysis/analysis.service.js';
import { AiError, PERMANENT_AI_ERROR_KINDS, createAiClient, type AiClient, type AiClientConfig } from '../../../src/ai/index.js';

/** The service on a real AI client over the mocked `openai` SDK. */
function makeService(client: AiClientConfig, temperature: number | null = 0.3): PostCallAnalysisService {
  return new PostCallAnalysisService({
    client: createAiClient(client),
    timeoutMs: 30000,
    maxConversationTurns: 200,
    temperature,
  });
}

function makeLog(turns = 4): ConversationEntry[] {
  return Array.from({ length: turns }, (_, i) => ({
    role: i % 2 === 0 ? 'assistant' as const : 'user' as const,
    content: `Turn ${i}`,
    timestamp: new Date().toISOString(),
  }));
}

const emptyConfig: AnalyticsConfig = { custom_dimensions: [] };

const validAnalysisResponse = {
  common: {
    overall_sentiment: { label: 'neutral', score: 0.1 },
    turn_sentiments: [
      { turn_index: 0, role: 'assistant', sentiment: { label: 'neutral', score: 0.0 } },
    ],
    key_topics: ['greeting', 'scheduling'],
    conversation_quality: { coherence: 7, resolution_achieved: true, effectiveness_score: 8 },
    summary: 'A brief scheduling conversation.',
  },
  custom: {},
};

describe('PostCallAnalysisService', () => {
  let service: PostCallAnalysisService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = makeService({ provider: 'openai_compatible', apiKey: 'test-key', model: 'gpt-4o-mini' });
  });

  it('returns structured analysis result on success', async () => {
    mocks.chatCompletionsCreate.mockResolvedValueOnce({
      choices: [{ message: { content: JSON.stringify(validAnalysisResponse) } }],
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    });

    const result = await service.analyze('call-1', makeLog(), emptyConfig);

    expect(result.common.overall_sentiment.label).toBe('neutral');
    expect(result.common.key_topics).toEqual(['greeting', 'scheduling']);
    expect(result.common.conversation_quality.coherence).toBe(7);
    expect(result._meta.provider).toBe('openai_compatible');
    expect(result._meta.model).toBe('gpt-4o-mini');
    expect(result._meta.prompt_tokens).toBe(100);
    expect(result._meta.completion_tokens).toBe(50);
    expect(result._meta.latency_ms).toBeGreaterThanOrEqual(0);
    expect(result._meta.analyzed_at).toBeDefined();
  });

  it('passes custom dimensions through to result', async () => {
    const responseWithCustom = {
      ...validAnalysisResponse,
      custom: { payment_intent: true, objection_category: 'affordability' },
    };

    mocks.chatCompletionsCreate.mockResolvedValueOnce({
      choices: [{ message: { content: JSON.stringify(responseWithCustom) } }],
      usage: { prompt_tokens: 120, completion_tokens: 60 },
    });

    const config: AnalyticsConfig = {
      custom_dimensions: [
        { key: 'payment_intent', description: 'Willingness to pay', type: 'boolean' },
        { key: 'objection_category', description: 'Primary objection', type: 'enum', options: ['affordability', 'dispute'] },
      ],
    };

    const result = await service.analyze('call-2', makeLog(), config);
    expect(result.custom.payment_intent).toBe(true);
    expect(result.custom.objection_category).toBe('affordability');
  });

  it('throws on empty response from LLM after retries', async () => {
    mocks.chatCompletionsCreate.mockResolvedValue({
      choices: [{ message: { content: null } }],
      usage: null,
    });

    await expect(service.analyze('call-3', makeLog(), emptyConfig)).rejects.toThrow('Empty response');
    expect(mocks.chatCompletionsCreate).toHaveBeenCalledTimes(3);
  }, 15000);

  it('throws on invalid JSON response after retries', async () => {
    mocks.chatCompletionsCreate.mockResolvedValue({
      choices: [{ message: { content: 'not json' } }],
      usage: null,
    });

    await expect(service.analyze('call-4', makeLog(), emptyConfig)).rejects.toThrow('Invalid JSON');
    expect(mocks.chatCompletionsCreate).toHaveBeenCalledTimes(3);
  }, 15000);

  it('retries on failure then succeeds', async () => {
    mocks.chatCompletionsCreate
      .mockRejectedValueOnce(new Error('rate limited'))
      .mockRejectedValueOnce(new Error('rate limited again'))
      .mockResolvedValueOnce({
        choices: [{ message: { content: JSON.stringify(validAnalysisResponse) } }],
        usage: { prompt_tokens: 100, completion_tokens: 50 },
      });

    const result = await service.analyze('call-5', makeLog(), emptyConfig);
    expect(result.common.overall_sentiment.label).toBe('neutral');
    expect(mocks.chatCompletionsCreate).toHaveBeenCalledTimes(3);
  }, 15000);

  it('throws after retry exhaustion (3 attempts)', async () => {
    mocks.chatCompletionsCreate
      .mockRejectedValueOnce(new Error('error 1'))
      .mockRejectedValueOnce(new Error('error 2'))
      .mockRejectedValueOnce(new Error('error 3'));

    await expect(service.analyze('call-6', makeLog(), emptyConfig)).rejects.toThrow('error 3');
    expect(mocks.chatCompletionsCreate).toHaveBeenCalledTimes(3);
  }, 15000);

  it('uses response_format json_schema in API call', async () => {
    mocks.chatCompletionsCreate.mockResolvedValueOnce({
      choices: [{ message: { content: JSON.stringify(validAnalysisResponse) } }],
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    });

    await service.analyze('call-7', makeLog(), emptyConfig);

    const callArgs = mocks.chatCompletionsCreate.mock.calls[0]![0];
    expect(callArgs.response_format.type).toBe('json_schema');
    expect(callArgs.response_format.json_schema.name).toBe('call_analysis');
    expect(callArgs.temperature).toBe(0.3);
  });

  it('sends a de-duplicated schema and warns when a stored config repeats a dimension key', async () => {
    mocks.chatCompletionsCreate.mockResolvedValueOnce({
      choices: [{ message: { content: JSON.stringify({ ...validAnalysisResponse, custom: { payment_intent: true } }) } }],
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    });
    const dupConfig: AnalyticsConfig = {
      custom_dimensions: [
        { key: 'payment_intent', description: 'First wording', type: 'boolean' },
        { key: 'payment_intent', description: 'Second wording', type: 'string' },
      ],
    };

    await service.analyze('call-dup', makeLog(), dupConfig);

    const custom = mocks.chatCompletionsCreate.mock.calls[0]![0].response_format.json_schema.schema.properties.custom;
    expect(custom.required).toEqual(['payment_intent']);
    expect(custom.properties.payment_intent).toEqual({ type: 'boolean' });
    expect(mocks.logWarn).toHaveBeenCalledWith(
      { callId: 'call-dup', droppedKeys: ['payment_intent'] },
      'Dropped duplicate custom dimension keys from a stored analytics config',
    );
  });

  it('does not warn when every dimension key is unique', async () => {
    mocks.chatCompletionsCreate.mockResolvedValueOnce({
      choices: [{ message: { content: JSON.stringify(validAnalysisResponse) } }],
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    });

    await service.analyze('call-uniq', makeLog(), {
      custom_dimensions: [{ key: 'payment_intent', description: 'Paid?', type: 'boolean' }],
    });

    expect(mocks.logWarn).not.toHaveBeenCalled();
  });

  it('sends no temperature when configured with none (models that refuse one)', async () => {
    const noTemp = makeService({ provider: 'openai_compatible', apiKey: 'k', model: 'o4-mini' }, null);
    mocks.chatCompletionsCreate.mockResolvedValueOnce({
      choices: [{ message: { content: JSON.stringify(validAnalysisResponse) } }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });

    await noTemp.analyze('call-no-temp', makeLog(), emptyConfig);

    expect(mocks.chatCompletionsCreate.mock.calls[0]![0]).not.toHaveProperty('temperature');
  });

  describe('azure_openai provider', () => {
    let azureService: PostCallAnalysisService;

    beforeEach(() => {
      azureService = makeService({
        provider: 'azure_openai',
        apiKey: 'azure-key',
        model: 'gpt-4o',
        endpoint: 'https://myresource.openai.azure.com',
        apiVersion: '2024-12-01-preview',
        deployment: 'gpt-4o',
      });
    });

    it('constructs AzureOpenAI client with correct options', () => {
      expect(mocks.AzureOpenAICtor).toHaveBeenCalledWith({
        apiKey: 'azure-key',
        endpoint: 'https://myresource.openai.azure.com',
        apiVersion: '2024-12-01-preview',
        deployment: 'gpt-4o',
        maxRetries: 0,
      });
    });

    it('returns structured analysis result via Azure client', async () => {
      mocks.azureChatCompletionsCreate.mockResolvedValueOnce({
        choices: [{ message: { content: JSON.stringify(validAnalysisResponse) } }],
        usage: { prompt_tokens: 80, completion_tokens: 40 },
      });

      const result = await azureService.analyze('call-azure-1', makeLog(), emptyConfig);

      expect(result.common.overall_sentiment.label).toBe('neutral');
      expect(result._meta.provider).toBe('azure_openai');
      expect(result._meta.model).toBe('gpt-4o');
      expect(result._meta.prompt_tokens).toBe(80);
      expect(mocks.azureChatCompletionsCreate).toHaveBeenCalledTimes(1);
    });

    it('passes custom dimensions through with Azure provider', async () => {
      const responseWithCustom = {
        ...validAnalysisResponse,
        custom: { payment_intent: true, objection_category: 'dispute' },
      };

      mocks.azureChatCompletionsCreate.mockResolvedValueOnce({
        choices: [{ message: { content: JSON.stringify(responseWithCustom) } }],
        usage: { prompt_tokens: 100, completion_tokens: 60 },
      });

      const config: AnalyticsConfig = {
        custom_dimensions: [
          { key: 'payment_intent', description: 'Willingness to pay', type: 'boolean' },
          { key: 'objection_category', description: 'Primary objection', type: 'enum', options: ['affordability', 'dispute'] },
        ],
      };

      const result = await azureService.analyze('call-azure-2', makeLog(), config);
      expect(result.custom.payment_intent).toBe(true);
      expect(result.custom.objection_category).toBe('dispute');
      expect(result._meta.provider).toBe('azure_openai');
    });

    it('uses json_schema response format with Azure client', async () => {
      mocks.azureChatCompletionsCreate.mockResolvedValueOnce({
        choices: [{ message: { content: JSON.stringify(validAnalysisResponse) } }],
        usage: { prompt_tokens: 100, completion_tokens: 50 },
      });

      await azureService.analyze('call-azure-3', makeLog(), emptyConfig);

      const callArgs = mocks.azureChatCompletionsCreate.mock.calls[0]![0];
      expect(callArgs.response_format.type).toBe('json_schema');
      expect(callArgs.response_format.json_schema.name).toBe('call_analysis');
      expect(callArgs.response_format.json_schema.strict).toBe(true);
    });
  });
});

describe('PostCallAnalysisService with audio input', () => {
  const FILE = { provider: 'gemini' as const, id: 'files/rec', uri: 'https://files/rec', mimeType: 'audio/mpeg' };
  const AUDIO = { bytes: Buffer.from('mp3-bytes'), mimeType: 'audio/mpeg' };

  function fakeClient(fileInput = true) {
    return {
      provider: 'gemini' as const,
      model: 'gemini-3.5-flash',
      capabilities: { fileInput },
      generateJson: vi.fn(),
      uploadFile: vi.fn().mockResolvedValue(FILE),
      deleteFile: vi.fn().mockResolvedValue(undefined),
    };
  }

  function audioService(client: ReturnType<typeof fakeClient>) {
    return new PostCallAnalysisService({ client, timeoutMs: 180000, maxConversationTurns: 200, temperature: 0.3, input: 'audio' });
  }

  const okResponse = {
    text: JSON.stringify(validAnalysisResponse), finish: 'stop', usage: { inputTokens: 900, outputTokens: 50 }, model: 'gemini-3.5-flash',
  };

  beforeEach(() => vi.clearAllMocks());

  it('uploads the recording, sends it before the transcript, records input=audio, then deletes it', async () => {
    const client = fakeClient();
    client.generateJson.mockResolvedValueOnce(okResponse);

    const result = await audioService(client).analyze('call-a1', makeLog(), emptyConfig, { audio: AUDIO });

    expect(client.uploadFile).toHaveBeenCalledWith(AUDIO.bytes, 'audio/mpeg');
    const req = client.generateJson.mock.calls[0]![0];
    expect(req.input[0]).toEqual({ type: 'file', file: FILE });
    expect(req.input[1].type).toBe('text');
    expect(req.input[1].text).toContain('using the attached recording');
    expect(req.system).toContain('## Call Recording');
    expect(req.timeoutMs).toBe(180000);
    expect(result._meta).toMatchObject({ input: 'audio', provider: 'gemini', prompt_tokens: 900 });
    expect(client.deleteFile).toHaveBeenCalledWith(FILE);
  });

  it('uploads once across retries, and still deletes the upload when every attempt fails', async () => {
    vi.useFakeTimers();
    const client = fakeClient();
    client.generateJson.mockRejectedValue(new Error('model overloaded'));
    try {
      // The retry backoff is real seconds; advance through it instead of waiting.
      const outcome = expect(audioService(client).analyze('call-a2', makeLog(), emptyConfig, { audio: AUDIO }))
        .rejects.toThrow('model overloaded');
      await vi.advanceTimersByTimeAsync(30_000);
      await outcome;
    } finally {
      vi.useRealTimers();
    }

    expect(client.generateJson).toHaveBeenCalledTimes(3);
    expect(client.uploadFile).toHaveBeenCalledTimes(1);
    expect(client.deleteFile).toHaveBeenCalledWith(FILE);
  });

  it('heartbeats after the upload and before every request', async () => {
    vi.useFakeTimers();
    const client = fakeClient();
    const order: string[] = [];
    client.uploadFile.mockImplementation(async () => { order.push('upload'); return FILE; });
    client.generateJson
      .mockImplementationOnce(async () => { order.push('request'); throw new Error('model overloaded'); })
      .mockImplementationOnce(async () => { order.push('request'); return okResponse; });
    const heartbeat = vi.fn(async () => { order.push('heartbeat'); });
    try {
      const outcome = audioService(client).analyze('call-h1', makeLog(), emptyConfig, { audio: AUDIO, heartbeat });
      await vi.advanceTimersByTimeAsync(30_000);
      await outcome;
    } finally {
      vi.useRealTimers();
    }

    expect(order).toEqual(['upload', 'heartbeat', 'request', 'heartbeat', 'request']);
  });

  it('a heartbeat that throws a nonRetryable error stops at once, and the upload is still deleted', async () => {
    const client = fakeClient();
    const fenced = Object.assign(new Error('fenced'), { nonRetryable: true });

    await expect(audioService(client).analyze('call-h2', makeLog(), emptyConfig, {
      audio: AUDIO, heartbeat: vi.fn().mockRejectedValue(fenced),
    })).rejects.toBe(fenced);

    expect(client.generateJson).not.toHaveBeenCalled();
    expect(client.deleteFile).toHaveBeenCalledWith(FILE);
  });

  it('does not retry in place an AI error a retry cannot fix (rate limit, rejected input)', async () => {
    for (const kind of ['rate_limited', 'unsupported_input'] as const) {
      const client = fakeClient();
      client.generateJson.mockRejectedValue(new AiError(kind, 'gemini', kind));
      await expect(audioService(client).analyze('call-h3', makeLog(), emptyConfig, { audio: AUDIO })).rejects.toThrow(kind);
      expect(client.generateJson).toHaveBeenCalledTimes(1);
      expect(client.deleteFile).toHaveBeenCalledWith(FILE);
    }
  });

  it('a failed delete is logged, not thrown: the analysis result still comes back', async () => {
    const client = fakeClient();
    client.generateJson.mockResolvedValueOnce(okResponse);
    client.deleteFile.mockRejectedValueOnce(new Error('delete failed'));

    const result = await audioService(client).analyze('call-a3', makeLog(), emptyConfig, { audio: AUDIO });

    expect(result.common.overall_sentiment.label).toBe('neutral');
    expect(mocks.logWarn).toHaveBeenCalledWith(expect.objectContaining({ fileId: 'files/rec' }), expect.any(String));
  });

  it('refuses audio input on a client without file input, and an analyze call without the recording', async () => {
    expect(() => audioService(fakeClient(false))).toThrow(/needs a provider that accepts audio/);

    const client = fakeClient();
    expect(audioService(client).needsAudio).toBe(true);
    await expect(audioService(client).analyze('call-a4', makeLog(), emptyConfig)).rejects.toThrow(/without the recording/);
    expect(client.uploadFile).not.toHaveBeenCalled();
  });

  it('transcript input (the default) never uploads, even when audio is passed', async () => {
    const client = fakeClient();
    client.generateJson.mockResolvedValueOnce(okResponse);
    const service = new PostCallAnalysisService({ client, timeoutMs: 30000, maxConversationTurns: 200, temperature: 0.3 });

    const result = await service.analyze('call-t1', makeLog(), emptyConfig, { audio: AUDIO });

    expect(service.needsAudio).toBe(false);
    expect(client.uploadFile).not.toHaveBeenCalled();
    expect(client.generateJson.mock.calls[0]![0].input).toEqual([{ type: 'text', text: expect.any(String) }]);
    expect(result._meta.input).toBe('transcript');
  });
});

describe('PostCallAnalysisService usage: thinking tokens in _meta, one log line per request', () => {
  /** The transcript the model is shown carries this, so a log line holding it would leak the call. */
  const SECRET = 'my card number is 4111';
  const transcript: ConversationEntry[] = [
    { role: 'assistant', content: 'Hello, this is Acme.', timestamp: new Date().toISOString() },
    { role: 'user', content: SECRET, timestamp: new Date().toISOString() },
  ];

  function fakeClient() {
    return {
      provider: 'gemini' as const,
      model: 'gemini-3.5-flash',
      capabilities: { fileInput: true },
      generateJson: vi.fn(),
      uploadFile: vi.fn(),
      deleteFile: vi.fn(),
    };
  }
  const service = (client: ReturnType<typeof fakeClient>) =>
    new PostCallAnalysisService({ client, timeoutMs: 30000, maxConversationTurns: 200, temperature: null });
  const responseLines = () => mocks.logInfo.mock.calls.filter((c) => c[1] === 'Post-call analysis response');

  beforeEach(() => vi.clearAllMocks());

  it('stores the thinking tokens beside prompt and completion tokens, and logs the request without content', async () => {
    const client = fakeClient();
    client.generateJson.mockResolvedValueOnce({
      text: JSON.stringify(validAnalysisResponse),
      finish: 'stop',
      providerFinishReason: 'STOP',
      finishMessage: SECRET,
      usage: { inputTokens: 900, outputTokens: 50, thoughtTokens: 400, totalTokens: 1350 },
      model: 'gemini-3.5-flash',
      modelVersion: 'gemini-3.5-flash-001',
    });

    const result = await service(client).analyze('call-u1', transcript, emptyConfig);

    expect(result._meta).toEqual({
      model: 'gemini-3.5-flash',
      provider: 'gemini',
      input: 'transcript',
      latency_ms: expect.any(Number),
      prompt_tokens: 900,
      completion_tokens: 50,
      thinking_tokens: 400,
      analyzed_at: expect.any(String),
    });
    expect(responseLines()).toEqual([[
      {
        callId: 'call-u1',
        provider: 'gemini',
        model: 'gemini-3.5-flash',
        modelVersion: 'gemini-3.5-flash-001',
        purpose: 'post_call_analysis',
        input: 'transcript',
        outcome: 'ok',
        finishReason: 'STOP',
        promptBlockReason: undefined,
        durationMs: expect.any(Number),
        promptTokens: 900,
        candidateTokens: 50,
        thoughtTokens: 400,
        totalTokens: 1350,
      },
      'Post-call analysis response',
    ]]);
    expect(JSON.stringify(mocks.logInfo.mock.calls)).not.toContain(SECRET);
    expect(JSON.stringify(mocks.logInfo.mock.calls)).not.toContain('Acme');
  });

  it('a provider that reports no thinking tokens: no thinking_tokens in _meta (absent, not 0), none in the log', async () => {
    const client = fakeClient();
    client.generateJson.mockResolvedValueOnce({
      text: JSON.stringify(validAnalysisResponse), finish: 'stop', usage: { inputTokens: 10, outputTokens: 5 }, model: 'gemini-3.5-flash',
    });

    const result = await service(client).analyze('call-u2', transcript, emptyConfig);

    expect(result._meta).not.toHaveProperty('thinking_tokens');
    expect(result._meta).toMatchObject({ prompt_tokens: 10, completion_tokens: 5 });
    const [fields] = responseLines()[0]!;
    expect(fields).toMatchObject({ promptTokens: 10, candidateTokens: 5 });
    expect(fields).not.toHaveProperty('thoughtTokens');
    expect(fields).not.toHaveProperty('totalTokens');
  });

  it('logs every answered request, a retried one included', async () => {
    vi.useFakeTimers();
    const client = fakeClient();
    client.generateJson
      .mockResolvedValueOnce({ text: '', finish: 'max_tokens', providerFinishReason: 'MAX_TOKENS', usage: { inputTokens: 900, outputTokens: 8192, thoughtTokens: 30 }, model: 'gemini-3.5-flash' })
      .mockResolvedValueOnce({ text: JSON.stringify(validAnalysisResponse), finish: 'stop', usage: { inputTokens: 900, outputTokens: 60 }, model: 'gemini-3.5-flash' });
    try {
      const outcome = service(client).analyze('call-u3', transcript, emptyConfig);
      await vi.advanceTimersByTimeAsync(30_000);
      await outcome;
    } finally {
      vi.useRealTimers();
    }

    expect(responseLines().map(([fields]) => [fields.finishReason, fields.candidateTokens, fields.thoughtTokens])).toEqual([
      ['MAX_TOKENS', 8192, 30],
      [undefined, 60, undefined],
    ]);
  });
});

describe('PostCallAnalysisService with a fallback provider', () => {
  function fakeClient(provider: 'anthropic' | 'gemini', model: string) {
    return {
      provider,
      model,
      capabilities: { fileInput: provider === 'gemini' },
      generateJson: vi.fn(),
      uploadFile: vi.fn(),
      deleteFile: vi.fn(),
    };
  }

  const ok = (model: string) => ({
    text: JSON.stringify(validAnalysisResponse), finish: 'stop', usage: { inputTokens: 700, outputTokens: 40 }, model,
  });

  const withFallback = (primary: AiClient, fallback: AiClient, fallbackTemperature: number | null = 0.3) =>
    new PostCallAnalysisService({
      client: primary,
      timeoutMs: 30000,
      maxConversationTurns: 200,
      temperature: null,
      fallback: { client: fallback, temperature: fallbackTemperature },
    });

  beforeEach(() => vi.clearAllMocks());

  it('a refusal on the primary (the real Anthropic client) is answered by the fallback, once, and _meta says so', async () => {
    const primary = createAiClient({
      provider: 'anthropic', model: 'test-model', apiKey: 'test-key', maxOutputTokens: 16000, thinking: 'off', effort: 'low',
    });
    mocks.anthropicCreate.mockResolvedValue({
      id: 'msg_1', type: 'message', role: 'assistant', model: 'test-model', content: [],
      stop_reason: 'refusal', stop_sequence: null, stop_details: { type: 'refusal', category: null, explanation: null },
      usage: { input_tokens: 10, output_tokens: 0 },
    });
    const fallback = fakeClient('gemini', 'gemini-3.5-flash');
    fallback.generateJson.mockResolvedValueOnce(ok('gemini-3.5-flash'));

    const result = await withFallback(primary, fallback).analyze('call-f1', makeLog(), emptyConfig);

    // Not retried in place: a refusal gets the same answer again.
    expect(mocks.anthropicCreate).toHaveBeenCalledTimes(1);
    expect(mocks.anthropicCreate.mock.calls[0]![0]).not.toHaveProperty('temperature');
    expect(fallback.generateJson).toHaveBeenCalledTimes(1);
    const req = fallback.generateJson.mock.calls[0]![0];
    expect(req.temperature).toBe(0.3);
    expect(req.input).toEqual([{ type: 'text', text: expect.any(String) }]);
    expect(result.common.summary).toBe('A brief scheduling conversation.');
    expect(result._meta).toMatchObject({
      provider: 'gemini',
      model: 'gemini-3.5-flash',
      prompt_tokens: 700,
      fallback_used: true,
      primary: { provider: 'anthropic', model: 'test-model', failure: 'refused' },
    });
    expect(mocks.logWarn).toHaveBeenCalledWith(
      expect.objectContaining({ callId: 'call-f1', failure: 'refused', fallbackProvider: 'gemini' }),
      expect.stringContaining('asking the fallback'),
    );
  });

  it('a primary that fails all three requests (a retryable error) falls back; no temperature when it has none', async () => {
    vi.useFakeTimers();
    const primary = fakeClient('anthropic', 'test-model');
    primary.generateJson.mockRejectedValue(new AiError('request_failed', 'anthropic', 'overloaded', 529));
    const fallback = fakeClient('gemini', 'gemini-3.5-flash');
    fallback.generateJson.mockResolvedValueOnce(ok('gemini-3.5-flash'));
    let result;
    try {
      const outcome = withFallback(primary, fallback, null).analyze('call-f2', makeLog(), emptyConfig);
      await vi.advanceTimersByTimeAsync(30_000);
      result = await outcome;
    } finally {
      vi.useRealTimers();
    }

    expect(primary.generateJson).toHaveBeenCalledTimes(3);
    expect(fallback.generateJson).toHaveBeenCalledTimes(1);
    expect(fallback.generateJson.mock.calls[0]![0]).not.toHaveProperty('temperature');
    expect(result._meta).toMatchObject({ provider: 'gemini', fallback_used: true, primary: { failure: 'request_failed' } });
  });

  it('logs every answered request with the client that answered, and _meta takes the fallback\'s thinking tokens', async () => {
    vi.useFakeTimers();
    const primary = fakeClient('anthropic', 'test-model');
    // Answered, but empty: logged as the primary's, then retried, three times.
    primary.generateJson.mockResolvedValue({ text: '', finish: 'no_output', providerFinishReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 1 }, model: 'test-model' });
    const fallback = fakeClient('gemini', 'gemini-3.5-flash');
    fallback.generateJson.mockResolvedValueOnce({ ...ok('gemini-3.5-flash'), usage: { inputTokens: 700, outputTokens: 40, thoughtTokens: 90 } });
    let result;
    try {
      const outcome = withFallback(primary, fallback).analyze('call-f8', makeLog(), emptyConfig);
      await vi.advanceTimersByTimeAsync(30_000);
      result = await outcome;
    } finally {
      vi.useRealTimers();
    }

    const lines = mocks.logInfo.mock.calls.filter((c) => c[1] === 'Post-call analysis response').map(([f]) => [f.provider, f.model, f.fallback]);
    expect(lines).toEqual([
      ['anthropic', 'test-model', false],
      ['anthropic', 'test-model', false],
      ['anthropic', 'test-model', false],
      ['gemini', 'gemini-3.5-flash', true],
    ]);
    expect(result._meta).toMatchObject({
      provider: 'gemini', model: 'gemini-3.5-flash', prompt_tokens: 700, completion_tokens: 40, thinking_tokens: 90,
      fallback_used: true, primary: { provider: 'anthropic', failure: 'error' },
    });
  });

  it('a fallback that is not needed is not asked: _meta records fallback_used false and no primary failure', async () => {
    const primary = fakeClient('anthropic', 'test-model');
    primary.generateJson.mockResolvedValueOnce(ok('test-model'));
    const fallback = fakeClient('gemini', 'gemini-3.5-flash');

    const result = await withFallback(primary, fallback).analyze('call-f3', makeLog(), emptyConfig);

    expect(primary.generateJson.mock.calls[0]![0]).not.toHaveProperty('temperature');
    expect(fallback.generateJson).not.toHaveBeenCalled();
    expect(result._meta).toMatchObject({ provider: 'anthropic', model: 'test-model', fallback_used: false });
    expect(result._meta).not.toHaveProperty('primary');
  });

  it('without a fallback a refusal fails the analysis as before, and _meta has no fallback fields', async () => {
    const primary = fakeClient('anthropic', 'test-model');
    primary.generateJson.mockRejectedValueOnce(new AiError('refused', 'anthropic', 'declined'));
    const service = new PostCallAnalysisService({ client: primary, timeoutMs: 30000, maxConversationTurns: 200, temperature: null });

    await expect(service.analyze('call-f4', makeLog(), emptyConfig)).rejects.toMatchObject({ kind: 'refused' });
    expect(primary.generateJson).toHaveBeenCalledTimes(1);

    primary.generateJson.mockResolvedValueOnce(ok('test-model'));
    const result = await service.analyze('call-f5', makeLog(), emptyConfig);
    expect(result._meta).not.toHaveProperty('fallback_used');
    expect(result._meta).not.toHaveProperty('primary');
  });

  it('a failed heartbeat (the job lost its claim) never falls back', async () => {
    const primary = fakeClient('anthropic', 'test-model');
    const fallback = fakeClient('gemini', 'gemini-3.5-flash');
    const fenced = Object.assign(new Error('fenced'), { nonRetryable: true });
    const heartbeat = vi.fn().mockRejectedValue(fenced);

    await expect(withFallback(primary, fallback).analyze('call-f6', makeLog(), emptyConfig, { heartbeat }))
      .rejects.toBe(fenced);

    // Once: the fallback is not even tried (its own heartbeat would fail the same way).
    expect(heartbeat).toHaveBeenCalledTimes(1);
    expect(primary.generateJson).not.toHaveBeenCalled();
    expect(fallback.generateJson).not.toHaveBeenCalled();
    expect(mocks.logWarn).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining('asking the fallback'));
  });

  it('a rate-limited primary does not fall back: its error goes to the worker as it is (the breaker pauses, no attempt used)', async () => {
    const primary = fakeClient('anthropic', 'test-model');
    const limited = new AiError('rate_limited', 'anthropic', '429', 429, { rateLimit: { vendorCode: 'rate_limit_error' } });
    primary.generateJson.mockRejectedValueOnce(limited);
    const fallback = fakeClient('gemini', 'gemini-3.5-flash');

    await expect(withFallback(primary, fallback).analyze('call-f9', makeLog(), emptyConfig)).rejects.toBe(limited);
    expect(primary.generateJson).toHaveBeenCalledTimes(1);
    expect(fallback.generateJson).not.toHaveBeenCalled();
  });

  it('both fail, one of them retryably: a retryable error naming both, so the job is tried again', async () => {
    vi.useFakeTimers();
    const primary = fakeClient('anthropic', 'test-model');
    primary.generateJson.mockRejectedValue(new AiError('request_failed', 'anthropic', 'overloaded', 529));
    const fallback = fakeClient('gemini', 'gemini-3.5-flash');
    // The fallback refuses the input outright (e.g. a schema it cannot take).
    fallback.generateJson.mockRejectedValue(new AiError('unsupported_input', 'gemini', 'schema too complex', 400));
    let err: unknown;
    try {
      const outcome = withFallback(primary, fallback).analyze('call-f10', makeLog(), emptyConfig).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(30_000);
      err = await outcome;
    } finally {
      vi.useRealTimers();
    }

    expect(err).toBeInstanceOf(AiError);
    expect(err).toMatchObject({ kind: 'request_failed', nonRetryable: false });
    expect((err as Error).message).toBe(
      'Post-call analysis failed on the primary (anthropic test-model: request_failed: overloaded) '
      + 'and on the fallback (gemini gemini-3.5-flash: unsupported_input: schema too complex)',
    );
    expect(primary.generateJson).toHaveBeenCalledTimes(3);
    expect(fallback.generateJson).toHaveBeenCalledTimes(1);
  });

  it('primary refused, fallback rate-limited: the primary\'s refusal, naming both; never the fallback\'s rate limit', async () => {
    const primary = fakeClient('anthropic', 'test-model');
    primary.generateJson.mockRejectedValueOnce(new AiError('output_truncated', 'anthropic', 'cut off'));
    const fallback = fakeClient('gemini', 'gemini-3.5-flash');
    fallback.generateJson.mockRejectedValueOnce(new AiError('rate_limited', 'gemini', 'quota', 429));

    const err = await withFallback(primary, fallback).analyze('call-f7', makeLog(), emptyConfig).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(AiError);
    expect(err).toMatchObject({ kind: 'output_truncated', provider: 'anthropic', nonRetryable: true });
    expect((err as Error).message).toContain('gemini gemini-3.5-flash: rate_limited: quota');
    expect(primary.generateJson).toHaveBeenCalledTimes(1);
    expect(fallback.generateJson).toHaveBeenCalledTimes(1);
  });

  it('primary unusable three times, fallback at its spend cap (402): a retryable request_failed, not a rate limit', async () => {
    vi.useFakeTimers();
    const primary = fakeClient('anthropic', 'test-model');
    primary.generateJson.mockResolvedValue({ text: 'not json', finish: 'stop', usage: { inputTokens: 5, outputTokens: 1 }, model: 'test-model' });
    const fallback = fakeClient('gemini', 'gemini-3.5-flash');
    fallback.generateJson.mockRejectedValue(new AiError('rate_limited', 'gemini', 'billing', 402, { rateLimit: { vendorCode: 'billing_error' } }));
    let err: unknown;
    try {
      const outcome = withFallback(primary, fallback).analyze('call-f13', makeLog(), emptyConfig).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(30_000);
      err = await outcome;
    } finally {
      vi.useRealTimers();
    }

    expect(err).toBeInstanceOf(AiError);
    expect(err).toMatchObject({ kind: 'request_failed', provider: 'anthropic', nonRetryable: false });
    expect((err as AiError).rateLimit).toBeUndefined();
    expect(primary.generateJson).toHaveBeenCalledTimes(3);
    // A rate limit is not retried in place: one request to the fallback.
    expect(fallback.generateJson).toHaveBeenCalledTimes(1);
  });

  it('a heartbeat that fails while the fallback is about to be asked ends the run with its own error, not a request_failed', async () => {
    vi.useFakeTimers();
    const primary = fakeClient('anthropic', 'test-model');
    primary.generateJson.mockRejectedValue(new AiError('request_failed', 'anthropic', 'overloaded', 529));
    const fallback = fakeClient('gemini', 'gemini-3.5-flash');
    const fenced = Object.assign(new Error('fenced'), { nonRetryable: true });
    // Three heartbeats for the primary's three requests, then the claim is gone.
    const heartbeat = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(fenced);
    let err: unknown;
    try {
      const outcome = withFallback(primary, fallback).analyze('call-f14', makeLog(), emptyConfig, { heartbeat }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(30_000);
      err = await outcome;
    } finally {
      vi.useRealTimers();
    }

    expect(err).toBe(fenced);
    expect(heartbeat).toHaveBeenCalledTimes(4);
    expect(primary.generateJson).toHaveBeenCalledTimes(3);
    expect(fallback.generateJson).not.toHaveBeenCalled();
  });

  it('logs the billed requests that failed: a refusal with its usage, an answer that is not JSON', async () => {
    const primary = createAiClient({
      provider: 'anthropic', model: 'test-model', apiKey: 'test-key', maxOutputTokens: 16000, thinking: 'off', effort: 'low',
    });
    mocks.anthropicCreate.mockResolvedValueOnce({
      id: 'msg_1', type: 'message', role: 'assistant', model: 'test-model', content: [],
      stop_reason: 'refusal', stop_sequence: null, stop_details: null,
      usage: { input_tokens: 800, output_tokens: 3 },
    });
    const fallback = fakeClient('gemini', 'gemini-3.5-flash');
    fallback.generateJson
      .mockResolvedValueOnce({ ...ok('gemini-3.5-flash'), text: 'not json', providerFinishReason: 'STOP' })
      .mockResolvedValueOnce(ok('gemini-3.5-flash'));
    vi.useFakeTimers();
    try {
      const outcome = withFallback(primary, fallback).analyze('call-f11', makeLog(), emptyConfig);
      await vi.advanceTimersByTimeAsync(30_000);
      await outcome;
    } finally {
      vi.useRealTimers();
    }

    const lines = mocks.logInfo.mock.calls.filter((c) => c[1] === 'Post-call analysis response').map(([f]) => f);
    expect(lines.map((f) => [f.provider, f.fallback, f.outcome, f.finishReason, f.promptTokens, f.candidateTokens])).toEqual([
      ['anthropic', false, 'refused', 'refusal', 800, 3],
      ['gemini', true, 'invalid_json', 'STOP', 700, 40],
      ['gemini', true, 'ok', undefined, 700, 40],
    ]);
    expect(JSON.stringify(mocks.logInfo.mock.calls)).not.toContain('Turn 1');
  });

  it('the span names the client that answered, as _meta does', async () => {
    const primary = fakeClient('anthropic', 'test-model');
    primary.generateJson.mockRejectedValueOnce(new AiError('refused', 'anthropic', 'declined'));
    const fallback = fakeClient('gemini', 'gemini-3.5-flash');
    fallback.generateJson.mockResolvedValueOnce(ok('gemini-3.5-flash'));

    await withFallback(primary, fallback).analyze('call-f12', makeLog(), emptyConfig);

    const last = (name: string) => mocks.spanSetAttribute.mock.calls.filter(([n]) => n === name).at(-1)?.[1];
    expect([last('analysis.provider'), last('analysis.model'), last('analysis.fallback_used')]).toEqual(['gemini', 'gemini-3.5-flash', true]);
  });

  it('refuses a fallback with audio input: the fallback reads the transcript only', () => {
    expect(() => new PostCallAnalysisService({
      client: fakeClient('gemini', 'gemini-3.5-flash'),
      timeoutMs: 30000,
      maxConversationTurns: 200,
      temperature: 0.3,
      input: 'audio',
      fallback: { client: fakeClient('anthropic', 'test-model'), temperature: null },
    })).toThrow(/needs input=transcript/);
  });
});

describe('bothProvidersFailed: the more retryable outcome when the primary and the fallback both failed', () => {
  const primary = { provider: 'anthropic' as const, model: 'test-model' } as AiClient;
  const fallback = { provider: 'gemini' as const, model: 'gemini-3.5-flash' } as AiClient;
  const ai = (kind: ConstructorParameters<typeof AiError>[0], provider: 'anthropic' | 'gemini') => new AiError(kind, provider, `${kind} here`);

  it.each([
    // [primary failure, fallback failure, kind thrown, retried by the worker]
    ['request_failed', 'refused', 'request_failed', true],
    ['request_failed', 'unsupported_input', 'request_failed', true],
    ['timeout', 'invalid_config', 'request_failed', true],
    ['refused', 'request_failed', 'request_failed', true],
    ['output_truncated', 'timeout', 'request_failed', true],
    ['refused', 'unsupported_input', 'refused', false],
    ['output_truncated', 'refused', 'output_truncated', false],
    ['unsupported_input', 'invalid_config', 'unsupported_input', false],
  ] as const)('primary %s, fallback %s: %s', (p, f, kind, retried) => {
    const err = bothProvidersFailed(primary, ai(p, 'anthropic'), fallback, ai(f, 'gemini'));
    expect(err).toBeInstanceOf(AiError);
    expect(err).toMatchObject({ kind, provider: 'anthropic' });
    expect(PERMANENT_AI_ERROR_KINDS.has((err as AiError).kind)).toBe(!retried);
    expect((err as Error).message).toContain(`anthropic test-model: ${p}: ${p} here`);
    expect((err as Error).message).toContain(`gemini gemini-3.5-flash: ${f}: ${f} here`);
  });

  it('an unusable answer from the primary (no AI error: empty or not JSON) is retryable', () => {
    const err = bothProvidersFailed(primary, new Error('Invalid JSON in analysis response'), fallback, ai('refused', 'gemini'));
    expect(err).toMatchObject({ kind: 'request_failed' });
    expect((err as Error).message).toContain('anthropic test-model: error: Invalid JSON in analysis response');
  });

  it('a rate-limited fallback: the primary\'s outcome alone, never the fallback\'s rate limit (no breaker, no free requeue)', () => {
    const limited = ai('rate_limited', 'gemini');
    for (const [p, kind] of [
      ['refused', 'refused'],
      ['output_truncated', 'output_truncated'],
      ['request_failed', 'request_failed'],
      ['timeout', 'request_failed'],
    ] as const) {
      const err = bothProvidersFailed(primary, ai(p, 'anthropic'), fallback, limited);
      expect(err).not.toBe(limited);
      expect(err).toMatchObject({ kind, provider: 'anthropic' });
      expect(err.message).toContain('gemini gemini-3.5-flash: rate_limited: rate_limited here');
    }
    const unusable = bothProvidersFailed(primary, new Error('Empty response from analysis LLM'), fallback, limited);
    expect(unusable).toMatchObject({ kind: 'request_failed', provider: 'anthropic' });
  });
});
