import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * The Anthropic client over a mocked SDK: only the client class is replaced, so the SDK's own
 * error classes (what the client branches on) are the real ones. No request leaves the process
 * and no real key is used.
 */
const mocks = vi.hoisted(() => ({ create: vi.fn(), ctor: vi.fn() }));

vi.mock('@anthropic-ai/sdk', async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  class MockAnthropic {
    messages = { create: mocks.create };
    constructor(opts: unknown) { mocks.ctor(opts); }
  }
  return { ...real, default: MockAnthropic };
});

const { APIError, APIConnectionTimeoutError } = await import('@anthropic-ai/sdk');
const { createAiClient, AiError } = await import('../../../src/ai/index.js');
import type { AiJsonRequest, AnthropicClientConfig } from '../../../src/ai/index.js';

const SCHEMA = {
  name: 'call_analysis',
  strict: true,
  schema: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'], additionalProperties: false },
};

const CONFIG: AnthropicClientConfig = {
  provider: 'anthropic',
  model: 'test-model',
  apiKey: 'test-key',
  maxOutputTokens: 16000,
  thinking: 'off',
  effort: 'low',
};

function client(overrides: Partial<AnthropicClientConfig> = {}) {
  return createAiClient({ ...CONFIG, ...overrides });
}

function request(overrides: Partial<AiJsonRequest> = {}): AiJsonRequest {
  return {
    purpose: 'post_call_analysis',
    system: 'You analyse calls.',
    input: [{ type: 'text', text: 'Transcript here' }],
    schema: SCHEMA,
    ...overrides,
  };
}

function message(overrides: Record<string, unknown> = {}) {
  return {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'test-model',
    content: [{ type: 'text', text: '{"a":"x"}', citations: null }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    stop_details: null,
    container: null,
    diagnostics: null,
    usage: {
      input_tokens: 100,
      output_tokens: 20,
      cache_read_input_tokens: null,
      cache_creation_input_tokens: null,
      cache_creation: null,
      output_tokens_details: null,
      inference_geo: null,
      server_tool_use: null,
      service_tier: 'standard',
      speed: null,
    },
    ...overrides,
  };
}

/** A real SDK error for `status`, as the SDK builds it from a response. */
function apiError(status: number, type: string, headers: Record<string, string> = {}, details?: Record<string, unknown>) {
  return APIError.generate(
    status,
    { type: 'error', error: { type, message: `${type} happened`, ...(details ? { details } : {}) } },
    undefined,
    new Headers(headers),
  );
}

describe('anthropic client', () => {
  beforeEach(() => vi.clearAllMocks());

  it('builds the SDK client on the first request, once, passing the key, host, log level, logger and span content mode explicitly with the SDK retries off; reports no file input', async () => {
    const c = client();
    // A client built only to check the config (a media child's factory run) builds no SDK client.
    expect(mocks.ctor).not.toHaveBeenCalled();
    mocks.create.mockResolvedValue(message());
    await c.generateJson(request());
    await c.generateJson(request());
    expect(mocks.ctor).toHaveBeenCalledOnce();
    expect(mocks.ctor).toHaveBeenCalledWith({
      apiKey: 'test-key',
      maxRetries: 0,
      baseURL: 'https://api.anthropic.com',
      defaultHeaders: {},
      logLevel: 'warn',
      logger: expect.objectContaining({ warn: expect.any(Function), debug: expect.any(Function) }),
      openTelemetry: { traces: { contentMode: 'metadata_only' } },
    });
    expect([c.provider, c.model, c.capabilities.fileInput]).toEqual(['anthropic', 'test-model', false]);
  });

  it('sends model, max_tokens, system, one user turn, the schema as output_config.format, effort and thinking disabled; never a sampling parameter', async () => {
    mocks.create.mockResolvedValueOnce(message());

    await client().generateJson(request({ temperature: 0.3, timeoutMs: 1234 }));

    const [body, opts] = mocks.create.mock.calls[0]!;
    expect(body).toEqual({
      model: 'test-model',
      max_tokens: 16000,
      system: 'You analyse calls.',
      messages: [{ role: 'user', content: 'Transcript here' }],
      thinking: { type: 'disabled' },
      output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA.schema } },
    });
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('top_p');
    expect(body).not.toHaveProperty('top_k');
    // The last message is the user's: no assistant prefill.
    expect(body.messages.at(-1).role).toBe('user');
    expect(opts).toEqual({ timeout: 1234 });
  });

  it('adaptive thinking and another effort when configured; the config timeout when the request sets none; the request max tokens wins', async () => {
    mocks.create.mockResolvedValueOnce(message());

    await client({ thinking: 'adaptive', effort: 'high', timeoutMs: 45000 }).generateJson(request({ maxOutputTokens: 4096 }));

    const [body, opts] = mocks.create.mock.calls[0]!;
    expect(body.thinking).toEqual({ type: 'adaptive' });
    expect(body.output_config.effort).toBe('high');
    expect(body.max_tokens).toBe(4096);
    expect(opts).toEqual({ timeout: 45000 });
  });

  it('sends the schema adapted to Anthropic limits (a nullable boolean becomes an enum), leaving the request untouched', async () => {
    mocks.create.mockResolvedValueOnce(message());
    const schema = {
      name: 'x',
      schema: {
        type: 'object',
        properties: { ok: { type: ['boolean', 'null'] } },
        required: ['ok'],
        additionalProperties: false,
      },
    };

    await client().generateJson(request({ schema }));

    expect(mocks.create.mock.calls[0]![0].output_config.format.schema.properties.ok).toEqual({ enum: [true, false, null] });
    expect(schema.schema.properties.ok).toEqual({ type: ['boolean', 'null'] });
  });

  it('reads the text blocks by type: leading thinking blocks are skipped', async () => {
    mocks.create.mockResolvedValueOnce(message({
      content: [
        { type: 'thinking', thinking: '', signature: 'sig-1' },
        { type: 'redacted_thinking', data: 'opaque' },
        { type: 'text', text: '{"a":', citations: null },
        { type: 'text', text: '"x"}', citations: null },
      ],
    }));

    const res = await client({ thinking: 'adaptive' }).generateJson(request());

    expect(res.text).toBe('{"a":"x"}');
    expect(JSON.parse(res.text)).toEqual({ a: 'x' });
    expect(res.finish).toBe('stop');
    expect(res.providerFinishReason).toBe('end_turn');
    expect(res.model).toBe('test-model');
  });

  it('a response with no text block is no_output, not a throw', async () => {
    mocks.create.mockResolvedValueOnce(message({ content: [{ type: 'thinking', thinking: '', signature: 's' }] }));
    const res = await client().generateJson(request());
    expect(res).toMatchObject({ text: '', finish: 'no_output' });
  });

  it('maps usage: the whole prompt (cache reads and writes added back) and the cache figures apart; thinking tokens; the total', async () => {
    mocks.create.mockResolvedValueOnce(message({
      usage: {
        ...message().usage,
        input_tokens: 100,
        cache_read_input_tokens: 30,
        cache_creation_input_tokens: 10,
        output_tokens: 50,
        output_tokens_details: { thinking_tokens: 12 },
      },
    }));

    const res = await client().generateJson(request());

    expect(res.usage).toEqual({
      inputTokens: 140,
      outputTokens: 50,
      thoughtTokens: 12,
      totalTokens: 190,
      cacheReadInputTokens: 30,
      cacheCreationInputTokens: 10,
    });
    expect(res.outputTokenCount).toBe(50);
  });

  it('usage without cache or thinking figures leaves them out', async () => {
    mocks.create.mockResolvedValueOnce(message());
    const res = await client().generateJson(request());
    expect(res.usage).toEqual({ inputTokens: 100, outputTokens: 20, totalTokens: 120 });
  });

  it('stop_reason refusal is a refused AiError, not retried in place, naming the category', async () => {
    mocks.create.mockResolvedValueOnce(message({
      content: [],
      stop_reason: 'refusal',
      stop_details: { type: 'refusal', category: 'general_harms', explanation: 'declined' },
    }));

    const err = await client().generateJson(request()).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(AiError);
    expect(err).toMatchObject({ kind: 'refused', provider: 'anthropic', nonRetryable: true, providerFinishReason: 'refusal' });
    expect((err as Error).message).toContain('general_harms');
    // Answered and billed: what it cost travels with the error.
    expect((err as InstanceType<typeof AiError>).usage).toEqual({ inputTokens: 100, outputTokens: 20, totalTokens: 120 });
  });

  it.each(['max_tokens', 'model_context_window_exceeded'])(
    'stop_reason %s is output_truncated, not retried in place, even with JSON-looking text',
    async (stop) => {
      mocks.create.mockResolvedValueOnce(message({ stop_reason: stop, content: [{ type: 'text', text: '{"a":', citations: null }] }));

      await expect(client().generateJson(request())).rejects.toMatchObject({
        kind: 'output_truncated', provider: 'anthropic', nonRetryable: true,
        providerFinishReason: stop, usage: { inputTokens: 100, outputTokens: 20 },
      });
    },
  );

  it('429 is rate_limited with what Anthropic said: error type, message and retry-after', async () => {
    mocks.create.mockRejectedValueOnce(apiError(429, 'rate_limit_error', { 'retry-after': '20' }));

    const err = await client().generateJson(request()).catch((e: unknown) => e) as InstanceType<typeof AiError>;

    expect(err).toMatchObject({ kind: 'rate_limited', provider: 'anthropic', status: 429, nonRetryable: true });
    expect(err.rateLimit).toEqual({ vendorCode: 'rate_limit_error', vendorMessage: 'rate_limit_error happened', retryAfterSeconds: 20 });
  });

  it('a 429 spend cap reports its error code; a 402 billing stop is rate_limited too', async () => {
    mocks.create.mockRejectedValueOnce(apiError(429, 'rate_limit_error', {}, { error_code: 'enforced_spend_limit_reached' }));
    await expect(client().generateJson(request())).rejects.toMatchObject({
      kind: 'rate_limited', rateLimit: { vendorCode: 'enforced_spend_limit_reached' },
    });

    mocks.create.mockRejectedValueOnce(apiError(402, 'billing_error'));
    await expect(client().generateJson(request())).rejects.toMatchObject({
      kind: 'rate_limited', status: 402, rateLimit: { vendorCode: 'billing_error' },
    });
  });

  it.each([
    [500, 'api_error'],
    [503, 'api_error'],
    [504, 'timeout_error'],
    [529, 'overloaded_error'],
  ])('%i (%s) is request_failed, which the caller retries', async (status, type) => {
    mocks.create.mockRejectedValueOnce(apiError(status, type));
    const err = await client().generateJson(request()).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: 'request_failed', status, nonRetryable: false });
  });

  it('a connection timeout is request_failed, retried by the caller', async () => {
    mocks.create.mockRejectedValueOnce(new APIConnectionTimeoutError());
    await expect(client().generateJson(request())).rejects.toMatchObject({ kind: 'request_failed', nonRetryable: false });
  });

  it.each([
    [401, 'authentication_error', 'invalid_config'],
    [403, 'permission_error', 'invalid_config'],
    [404, 'not_found_error', 'invalid_config'],
    [400, 'invalid_request_error', 'unsupported_input'],
    [413, 'request_too_large', 'unsupported_input'],
  ])('%i (%s) is %s, not retried', async (status, type, kind) => {
    mocks.create.mockRejectedValueOnce(apiError(status, type));
    await expect(client().generateJson(request())).rejects.toMatchObject({ kind, status, nonRetryable: true });
  });

  it('refuses file input and file upload: Claude takes no audio', async () => {
    const file = { provider: 'gemini' as const, id: 'f', uri: 'u', mimeType: 'audio/mpeg' };
    await expect(client().generateJson(request({ input: [{ type: 'file', file }] })))
      .rejects.toMatchObject({ kind: 'unsupported_operation' });
    await expect(client().uploadFile(Buffer.from('x'), 'audio/mpeg')).rejects.toMatchObject({ kind: 'unsupported_operation' });
    expect(mocks.create).not.toHaveBeenCalled();
  });
});
