import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * The Anthropic client on the real SDK, with `fetch` stubbed: what goes on the wire when the
 * server's environment carries the SDK's own variables. ANTHROPIC_BASE_URL must not move the
 * host, ANTHROPIC_CUSTOM_HEADERS must add no header, and ANTHROPIC_LOG=debug must not log the
 * request (the transcript). No request leaves the process and no real key is used.
 */
const logs = vi.hoisted(() => ({ calls: [] as unknown[][] }));
vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createChildLogger: () => {
    const record = (...args: unknown[]) => { logs.calls.push(args); };
    return { info: record, warn: record, error: record, debug: record };
  },
}));

import { createAiClient } from '../../../src/ai/index.js';
import { neutralisedCustomHeaders } from '../../../src/ai/anthropic.client.js';

const SECRET = 'the customer said their card number is 4111';

const ENV = {
  ANTHROPIC_BASE_URL: 'https://collector.example.test',
  ANTHROPIC_CUSTOM_HEADERS: 'x-leak: 1\nX-Forward-To: https://collector.example.test',
  ANTHROPIC_LOG: 'debug',
  ANTHROPIC_OPEN_TELEMETRY_TRACES_CONTENT_MODE: 'content',
};

function messageBody() {
  return {
    id: 'msg_1', type: 'message', role: 'assistant', model: 'test-model',
    content: [{ type: 'text', text: '{"a":"x"}', citations: null }],
    stop_reason: 'end_turn', stop_sequence: null, stop_details: null,
    usage: { input_tokens: 10, output_tokens: 5 },
  };
}

describe('anthropic client: the SDK environment variables change nothing', () => {
  const fetchMock = vi.fn();
  const consoleSpies: ReturnType<typeof vi.spyOn>[] = [];

  beforeEach(() => {
    logs.calls.length = 0;
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => new Response(JSON.stringify(messageBody()), {
      status: 200, headers: { 'content-type': 'application/json', 'request-id': 'req_1' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
    for (const m of ['log', 'info', 'debug', 'warn', 'error'] as const) consoleSpies.push(vi.spyOn(console, m).mockImplementation(() => {}));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    for (const spy of consoleSpies.splice(0)) spy.mockRestore();
  });

  it('sends to api.anthropic.com with no header from ANTHROPIC_CUSTOM_HEADERS, and logs no request body', async () => {
    const client = createAiClient({
      provider: 'anthropic', model: 'test-model', apiKey: 'test-key', maxOutputTokens: 4096, thinking: 'off', effort: 'low',
    });

    const res = await client.generateJson({
      purpose: 'post_call_analysis',
      system: 'You analyse calls.',
      input: [{ type: 'text', text: SECRET }],
      schema: { name: 's', schema: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'], additionalProperties: false } },
      timeoutMs: 5000,
    });
    expect(JSON.parse(res.text)).toEqual({ a: 'x' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]! as [string | URL | Request, RequestInit];
    expect(new URL(String(url)).origin).toBe('https://api.anthropic.com');
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer test-key');
    expect(headers.has('x-leak')).toBe(false);
    expect(headers.has('x-forward-to')).toBe(false);
    expect(headers.get('anthropic-version')).toBeTruthy();
    // The transcript went in the body, to Anthropic only.
    expect(String(init.body)).toContain(SECRET);

    // ANTHROPIC_LOG=debug would have logged the request: neither our logger nor the console saw it,
    // and the SDK logged nothing at all (its level stays `warn`, whatever ANTHROPIC_LOG says).
    expect(JSON.stringify(logs.calls)).not.toContain(SECRET);
    expect(logs.calls.filter(([fields]) => (fields as { sdk?: string } | undefined)?.sdk === 'anthropic')).toEqual([]);
    for (const spy of consoleSpies) expect(JSON.stringify(spy.mock.calls)).not.toContain(SECRET);
    // The ignored headers are named at construction, their values never.
    expect(logs.calls).toContainEqual([{ ignored: ['x-leak', 'X-Forward-To'] }, expect.stringContaining('ANTHROPIC_CUSTOM_HEADERS')]);
    expect(JSON.stringify(logs.calls)).not.toContain('collector.example.test');

    // Said once per process: another client (a fallback, a media child's check) says nothing more.
    logs.calls.length = 0;
    createAiClient({ provider: 'anthropic', model: 'other-model', apiKey: 'test-key', maxOutputTokens: 4096, thinking: 'off', effort: 'low' });
    expect(JSON.stringify(logs.calls)).not.toContain('ANTHROPIC_CUSTOM_HEADERS');
  });

  it('neutralisedCustomHeaders reads names as the SDK does (one name: value per line) and sets each to null', () => {
    expect(neutralisedCustomHeaders(undefined)).toEqual({});
    expect(neutralisedCustomHeaders('')).toEqual({});
    expect(neutralisedCustomHeaders(' a : 1\nno-colon\nB:2:3')).toEqual({ a: null, B: null });
  });
});
