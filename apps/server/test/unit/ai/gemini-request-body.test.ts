/**
 * What actually goes on the wire to the Gemini API: the real `@google/genai` SDK under the
 * gemini client, with only `fetch` replaced. The client tests mock the SDK and check the
 * `config` handed to it; these check what the SDK makes of it, so an SDK upgrade that moves a
 * setting (the service tier goes at the top of the body, not in `generationConfig`) shows here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAiClient, type AiJsonRequest, type GeminiClientConfig } from '../../../src/ai/index.js';

const SCHEMA = { name: 'turns', schema: { type: 'object', properties: { turns: { type: 'array' } } } };

const bodies: Array<{ url: string; body: unknown }> = [];

beforeEach(() => {
  bodies.length = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: { body?: unknown }) => {
    bodies.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: '{}' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 2, thoughtsTokenCount: 3, totalTokenCount: 6 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function request(purpose: AiJsonRequest['purpose']): AiJsonRequest {
  return { purpose, input: [{ type: 'text', text: 'hello' }], schema: SCHEMA, temperature: 0, maxOutputTokens: 1024 };
}

async function send(cfg: Partial<GeminiClientConfig>, purpose: AiJsonRequest['purpose']) {
  const client = createAiClient({ provider: 'gemini', apiKey: 'k', model: 'gemini-3.5-flash', ...cfg });
  const res = await client.generateJson(request(purpose));
  expect(res.usage).toEqual({ inputTokens: 1, outputTokens: 2, thoughtTokens: 3, totalTokens: 6 });
  return bodies.at(-1)!;
}

describe('the Gemini request body', () => {
  it('nothing configured: LOW thinking for transcription and analysis, and no service tier', async () => {
    for (const purpose of ['transcription', 'post_call_analysis'] as const) {
      const { url, body } = await send({}, purpose);
      expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent');
      expect(body).toEqual({
        contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
        generationConfig: {
          responseMimeType: 'application/json',
          responseJsonSchema: SCHEMA.schema,
          maxOutputTokens: 1024,
          thinkingConfig: { thinkingLevel: 'LOW' },
        },
      });
    }
  });

  it('the way back: medium, model_default and standard send exactly the bodies of before 2026-12', async () => {
    const transcription = await send({ thinkingLevel: 'medium', serviceTier: 'standard' }, 'transcription');
    expect(transcription.body).toEqual({
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseJsonSchema: SCHEMA.schema,
        maxOutputTokens: 1024,
        thinkingConfig: { thinkingLevel: 'MEDIUM' },
      },
    });
    const analysis = await send({ thinkingLevel: 'model_default', serviceTier: 'standard' }, 'post_call_analysis');
    expect(analysis.body).toEqual({
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
      generationConfig: { responseMimeType: 'application/json', responseJsonSchema: SCHEMA.schema, maxOutputTokens: 1024 },
    });
  });

  it('a thinking level goes in generationConfig, the flex tier at the top of the body', async () => {
    for (const purpose of ['transcription', 'post_call_analysis'] as const) {
      const { body } = await send({ thinkingLevel: 'low', serviceTier: 'flex' }, purpose);
      expect(body).toEqual({
        contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
        serviceTier: 'flex',
        generationConfig: {
          responseMimeType: 'application/json',
          responseJsonSchema: SCHEMA.schema,
          maxOutputTokens: 1024,
          thinkingConfig: { thinkingLevel: 'LOW' },
        },
      });
    }
  });
});
