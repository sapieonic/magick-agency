import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  upload: vi.fn(),
  get: vi.fn(),
  del: vi.fn(),
  generateContent: vi.fn(),
  ctor: vi.fn(),
}));

vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    files = { upload: mocks.upload, get: mocks.get, delete: mocks.del };
    models = { generateContent: mocks.generateContent };
    constructor(opts: unknown) { mocks.ctor(opts); }
  },
  createPartFromUri: (uri: string, mimeType: string) => ({ fileData: { fileUri: uri, mimeType } }),
}));

vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const { createAiClient } = await import('../../../src/ai/index.js');
const { geminiRateLimitDetail, isGemini3Model } = await import('../../../src/ai/gemini.client.js');
import type { AiJsonRequest } from '../../../src/ai/index.js';

const SCHEMA = { name: 'call_analysis', strict: true, schema: { type: 'object', additionalProperties: false } };

function analysisRequest(overrides: Partial<AiJsonRequest> = {}): AiJsonRequest {
  return {
    purpose: 'post_call_analysis',
    system: 'You analyse calls.',
    input: [{ type: 'text', text: 'Transcript here' }],
    schema: SCHEMA,
    temperature: 0.3,
    ...overrides,
  };
}

function gemini(model = 'gemini-3.5-flash') {
  return createAiClient({ provider: 'gemini', apiKey: 'g-key', model, timeoutMs: 5000 });
}

describe('gemini client', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.del.mockResolvedValue({});
  });

  it('uses the native SDK with the key and timeout, and sends the JSON Schema as responseJsonSchema', async () => {
    mocks.generateContent.mockResolvedValueOnce({
      text: '{"ok":true}',
      candidates: [{ finishReason: 'STOP', tokenCount: 7 }],
      modelVersion: 'gemini-3.5-flash-001',
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 7, thoughtsTokenCount: 3, totalTokenCount: 110 },
    });

    const res = await gemini().generateJson(analysisRequest());

    expect(mocks.ctor).toHaveBeenCalledWith({ apiKey: 'g-key', httpOptions: { timeout: 5000 } });
    const args = mocks.generateContent.mock.calls[0]![0];
    expect(args.model).toBe('gemini-3.5-flash');
    expect(args.contents).toEqual([{ role: 'user', parts: [{ text: 'Transcript here' }] }]);
    expect(args.config).toEqual({
      responseMimeType: 'application/json',
      responseJsonSchema: SCHEMA.schema,
      systemInstruction: 'You analyse calls.',
      thinkingConfig: { thinkingLevel: 'LOW' },
    });
    expect(res).toEqual({
      text: '{"ok":true}',
      finish: 'stop',
      providerFinishReason: 'STOP',
      usage: { inputTokens: 100, outputTokens: 7, thoughtTokens: 3, totalTokens: 110 },
      model: 'gemini-3.5-flash',
      modelVersion: 'gemini-3.5-flash-001',
      outputTokenCount: 7,
    });
  });

  it('Gemini 3.x: drops temperature (Google migration guidance); analysis gets LOW thinking unless model_default', async () => {
    mocks.generateContent.mockResolvedValue({ text: '{}', candidates: [{ finishReason: 'STOP' }] });
    await createAiClient({ provider: 'gemini', apiKey: 'k', model: 'models/gemini-3.5-flash' }).generateJson(analysisRequest());
    await createAiClient({ provider: 'gemini', apiKey: 'k', model: 'gemini-3.5-flash', thinkingLevel: 'model_default' })
      .generateJson(analysisRequest());
    const [config, modelDefault] = mocks.generateContent.mock.calls.map((c) => c[0].config);
    expect(config).not.toHaveProperty('temperature');
    expect(config.thinkingConfig).toEqual({ thinkingLevel: 'LOW' });
    expect(modelDefault).not.toHaveProperty('thinkingConfig');
  });

  it('Gemini 2.x: keeps the requested temperature; analysis keeps default thinking', async () => {
    mocks.generateContent.mockResolvedValueOnce({ text: '{}', candidates: [{ finishReason: 'STOP' }] });
    await gemini('gemini-2.5-flash').generateJson(analysisRequest());
    const config = mocks.generateContent.mock.calls[0]![0].config;
    expect(config.temperature).toBe(0.3);
    expect(config).not.toHaveProperty('thinkingConfig');
  });

  it('transcription purpose: LOW thinking on 3.x, thinking off on 2.x', async () => {
    mocks.generateContent.mockResolvedValue({ text: '{}', candidates: [{ finishReason: 'STOP' }] });
    const req = analysisRequest({ purpose: 'transcription', temperature: 0, maxOutputTokens: 1024 });
    await gemini('gemini-3.5-flash').generateJson(req);
    await gemini('gemini-2.5-flash').generateJson(req);
    expect(mocks.generateContent.mock.calls[0]![0].config).toMatchObject({
      maxOutputTokens: 1024, thinkingConfig: { thinkingLevel: 'LOW' },
    });
    expect(mocks.generateContent.mock.calls[1]![0].config).toMatchObject({
      maxOutputTokens: 1024, temperature: 0, thinkingConfig: { thinkingBudget: 0 },
    });
  });

  // With no thinking level configured: LOW on 3.x (the cheaper default since 2026-12); 2.x as ever.
  it('transcription purpose, nothing configured: the exact config sent on 3.x and on 2.x', async () => {
    mocks.generateContent.mockResolvedValue({ text: '{}', candidates: [{ finishReason: 'STOP' }] });
    const req = analysisRequest({ purpose: 'transcription', system: undefined, temperature: 0, maxOutputTokens: 1024 });
    await gemini('gemini-3.5-flash').generateJson(req);
    await gemini('gemini-2.5-flash').generateJson(req);
    expect(mocks.generateContent.mock.calls[0]![0].config).toEqual({
      responseMimeType: 'application/json',
      responseJsonSchema: SCHEMA.schema,
      maxOutputTokens: 1024,
      thinkingConfig: { thinkingLevel: 'LOW' },
    });
    expect(mocks.generateContent.mock.calls[1]![0].config).toEqual({
      responseMimeType: 'application/json',
      responseJsonSchema: SCHEMA.schema,
      maxOutputTokens: 1024,
      temperature: 0,
      thinkingConfig: { thinkingBudget: 0 },
    });
  });

  it('a configured thinking level: sent upper-cased on 3.x for transcription; never on 2.x, which keeps thinking off', async () => {
    mocks.generateContent.mockResolvedValue({ text: '{}', candidates: [{ finishReason: 'STOP' }] });
    const req = analysisRequest({ purpose: 'transcription', temperature: 0 });
    for (const thinkingLevel of ['minimal', 'low', 'medium', 'high', 'model_default'] as const) {
      await createAiClient({ provider: 'gemini', apiKey: 'k', model: 'gemini-3.5-flash', thinkingLevel }).generateJson(req);
    }
    await createAiClient({ provider: 'gemini', apiKey: 'k', model: 'gemini-2.5-flash', thinkingLevel: 'high' }).generateJson(req);
    await createAiClient({ provider: 'gemini', apiKey: 'k', model: 'gemini-2.5-flash', thinkingLevel: 'model_default' }).generateJson(req);
    const sent = mocks.generateContent.mock.calls.map((c) => c[0].config.thinkingConfig);
    expect(sent).toEqual([
      { thinkingLevel: 'MINIMAL' },
      { thinkingLevel: 'LOW' },
      { thinkingLevel: 'MEDIUM' },
      { thinkingLevel: 'HIGH' },
      undefined, // model_default: the model's own default thinking
      { thinkingBudget: 0 },
      { thinkingBudget: 0 },
    ]);
  });

  it('a configured thinking level on another purpose: sent on 3.x, not on 2.x (no thinking level there)', async () => {
    mocks.generateContent.mockResolvedValue({ text: '{}', candidates: [{ finishReason: 'STOP' }] });
    await createAiClient({ provider: 'gemini', apiKey: 'k', model: 'gemini-3.5-flash', thinkingLevel: 'low' }).generateJson(analysisRequest());
    await createAiClient({ provider: 'gemini', apiKey: 'k', model: 'gemini-2.5-flash', thinkingLevel: 'low' }).generateJson(analysisRequest());
    expect(mocks.generateContent.mock.calls[0]![0].config.thinkingConfig).toEqual({ thinkingLevel: 'LOW' });
    expect(mocks.generateContent.mock.calls[1]![0].config).not.toHaveProperty('thinkingConfig');
  });

  it('a configured service tier goes on every request, any model and purpose; none is sent for standard or none', async () => {
    mocks.generateContent.mockResolvedValue({ text: '{}', candidates: [{ finishReason: 'STOP' }] });
    await createAiClient({ provider: 'gemini', apiKey: 'k', model: 'gemini-3.5-flash', serviceTier: 'flex' })
      .generateJson(analysisRequest({ purpose: 'transcription' }));
    await createAiClient({ provider: 'gemini', apiKey: 'k', model: 'gemini-2.5-flash', serviceTier: 'flex' }).generateJson(analysisRequest());
    await gemini().generateJson(analysisRequest());
    await createAiClient({ provider: 'gemini', apiKey: 'k', model: 'gemini-3.5-flash', serviceTier: 'standard' }).generateJson(analysisRequest());
    await createAiClient({ provider: 'gemini', apiKey: 'k', model: 'gemini-3.5-flash', serviceTier: 'priority' }).generateJson(analysisRequest());
    const configs = mocks.generateContent.mock.calls.map((c) => c[0].config);
    expect(configs[0]).toMatchObject({ serviceTier: 'flex', thinkingConfig: { thinkingLevel: 'LOW' } });
    expect(configs[1]).toMatchObject({ serviceTier: 'flex' });
    expect(configs[2]).not.toHaveProperty('serviceTier');
    // standard is the API's default: sent as none, the request of before the setting.
    expect(configs[3]).not.toHaveProperty('serviceTier');
    expect(configs[4]).toMatchObject({ serviceTier: 'priority' });
  });

  it('isGemini3Model: a 3.x or later id, with or without models/; an alias it cannot read is not', () => {
    expect(isGemini3Model('gemini-3.5-flash')).toBe(true);
    expect(isGemini3Model('models/gemini-3-pro')).toBe(true);
    expect(isGemini3Model('gemini-2.5-flash')).toBe(false);
    expect(isGemini3Model('gemini-flash-latest')).toBe(false);
  });

  it('maps finishes: no candidate (blocked or not), MAX_TOKENS, a safety stop', async () => {
    const client = gemini();
    mocks.generateContent.mockResolvedValueOnce({ promptFeedback: { blockReason: 'SAFETY', blockReasonMessage: 'nope' } });
    expect(await client.generateJson(analysisRequest())).toMatchObject({
      finish: 'blocked', blockReason: 'SAFETY', blockReasonMessage: 'nope', text: '',
    });
    mocks.generateContent.mockResolvedValueOnce({ usageMetadata: { totalTokenCount: 1 } });
    expect((await client.generateJson(analysisRequest())).finish).toBe('no_output');
    mocks.generateContent.mockResolvedValueOnce({ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '{"a"' }] } }] });
    expect(await client.generateJson(analysisRequest())).toMatchObject({ finish: 'max_tokens', text: '{"a"' });
    mocks.generateContent.mockResolvedValueOnce({ candidates: [{ finishReason: 'SAFETY', finishMessage: 'unsafe' }] });
    expect(await client.generateJson(analysisRequest())).toMatchObject({
      finish: 'blocked', providerFinishReason: 'SAFETY', finishMessage: 'unsafe',
    });
  });

  it('classifies RESOURCE_EXHAUSTED / 429 as rate_limited, other failures as request_failed', async () => {
    const client = gemini();
    mocks.generateContent.mockRejectedValueOnce(new Error('429 RESOURCE_EXHAUSTED: quota'));
    await expect(client.generateJson(analysisRequest())).rejects.toMatchObject({ kind: 'rate_limited', provider: 'gemini' });
    mocks.generateContent.mockRejectedValueOnce(new Error('500 internal'));
    await expect(client.generateJson(analysisRequest())).rejects.toMatchObject({ kind: 'request_failed' });
  });

  // The SDK's ApiError: `message` is the response body as JSON, `status` the HTTP status
  // (@google/genai `throwErrorIfNotOK`).
  const QUOTA_BODY = {
    error: {
      code: 429,
      message: 'You exceeded your current quota, please check your plan and billing details.',
      status: 'RESOURCE_EXHAUSTED',
      details: [
        {
          '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
          violations: [
            { quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests', quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier', quotaValue: '250' },
            { quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests', quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier', quotaValue: '250' },
          ],
        },
        { '@type': 'type.googleapis.com/google.rpc.Help', links: [{ description: 'Learn more', url: 'https://ai.google.dev/gemini-api/docs/rate-limits' }] },
        { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '35.4s' },
      ],
    },
  };

  it('a 429 carries what Gemini said: its status, the quotas exceeded, its retry delay and its message', async () => {
    const client = gemini();
    mocks.generateContent.mockRejectedValueOnce(Object.assign(new Error(JSON.stringify(QUOTA_BODY)), { status: 429 }));
    await expect(client.generateJson(analysisRequest())).rejects.toMatchObject({
      kind: 'rate_limited',
      status: 429,
      rateLimit: {
        vendorCode: 'RESOURCE_EXHAUSTED',
        quotaIds: ['GenerateRequestsPerDayPerProjectPerModel-FreeTier'],
        retryAfterSeconds: 36,
        vendorMessage: 'You exceeded your current quota, please check your plan and billing details.',
      },
    });
  });

  it('geminiRateLimitDetail reads a prefixed body, and yields what it can from anything else without throwing', () => {
    expect(geminiRateLimitDetail(`got status: 429 Too Many Requests. ${JSON.stringify(QUOTA_BODY)}`))
      .toMatchObject({ vendorCode: 'RESOURCE_EXHAUSTED', retryAfterSeconds: 36 });
    expect(geminiRateLimitDetail('429 RESOURCE_EXHAUSTED: quota')).toEqual({});
    expect(geminiRateLimitDetail('{not json')).toEqual({});
    expect(geminiRateLimitDetail('{"error":null}')).toEqual({});
    // The SDK's shape for a non-JSON 429 body: the HTTP status text is no vendor code.
    expect(geminiRateLimitDetail('{"error":{"message":"<html>busy</html>","code":429,"status":"Too Many Requests"}}'))
      .toEqual({ vendorMessage: '<html>busy</html>' });
    expect(geminiRateLimitDetail('{"error":{"message":"m","status":"RESOURCE_EXHAUSTED","details":[null,{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"soon"}]}}'))
      .toEqual({ vendorCode: 'RESOURCE_EXHAUSTED', vendorMessage: 'm' });
  });

  it('uploads a file, polls until ACTIVE, and references it as a file part', async () => {
    vi.useFakeTimers();
    try {
      mocks.upload.mockResolvedValueOnce({ name: 'files/a', state: 'PROCESSING' });
      mocks.get.mockResolvedValueOnce({ name: 'files/a', uri: 'https://files/a', mimeType: 'audio/mpeg', state: 'ACTIVE' });
      const client = gemini();

      const pending = client.uploadFile(Buffer.from('audio'), 'audio/mpeg');
      await vi.advanceTimersByTimeAsync(1100);
      const file = await pending;

      expect(file).toEqual({ provider: 'gemini', id: 'files/a', uri: 'https://files/a', mimeType: 'audio/mpeg' });
      mocks.generateContent.mockResolvedValueOnce({ text: '{}', candidates: [{ finishReason: 'STOP' }] });
      await client.generateJson(analysisRequest({ input: [{ type: 'file', file }, { type: 'text', text: 'go' }] }));
      expect(mocks.generateContent.mock.calls[0]![0].contents[0].parts).toEqual([
        { fileData: { fileUri: 'https://files/a', mimeType: 'audio/mpeg' } },
        { text: 'go' },
      ]);
      await client.deleteFile(file);
      expect(mocks.del).toHaveBeenCalledWith({ name: 'files/a' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('deletes an upload that is rejected (unsupported_input) or never becomes ACTIVE (timeout)', async () => {
    mocks.upload.mockResolvedValueOnce({ name: 'files/bad', state: 'FAILED' });
    await expect(gemini().uploadFile(Buffer.from('a'), 'audio/mpeg')).rejects.toMatchObject({ kind: 'unsupported_input' });
    expect(mocks.del).toHaveBeenCalledWith({ name: 'files/bad' });

    vi.useFakeTimers();
    try {
      mocks.upload.mockResolvedValueOnce({ name: 'files/slow', state: 'PROCESSING' });
      mocks.get.mockResolvedValue({ name: 'files/slow', state: 'PROCESSING' });
      const client = createAiClient({ provider: 'gemini', apiKey: 'k', model: 'gemini-3.5-flash', timeoutMs: 2000 });
      const pending = expect(client.uploadFile(Buffer.from('a'), 'audio/mpeg')).rejects.toMatchObject({ kind: 'timeout' });
      await vi.advanceTimersByTimeAsync(4000);
      await pending;
      expect(mocks.del).toHaveBeenCalledWith({ name: 'files/slow' });
    } finally {
      vi.useRealTimers();
      mocks.get.mockReset();
    }
  });
});
