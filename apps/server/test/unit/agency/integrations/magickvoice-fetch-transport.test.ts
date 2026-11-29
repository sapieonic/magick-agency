import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createMagickVoiceFetchTransport,
  MAX_BODY_BYTES,
  MAX_NAME_LENGTH,
  parseRetryAfter,
} from '../../../../src/agency/integrations/magickvoice-fetch-transport.js';
import {
  IntegrationTransportError,
  MAGICKVOICE_API_ERROR_CODES,
  type MagickVoiceErrorCode,
} from '../../../../src/agency/integrations/integration-transport.js';

/**
 * The fetch adapter against a local `node:http` server (docs/integrations.md §3, MV16): the
 * request it sends, the identity it returns, and the code, status, request id and `retryable`
 * of every failure, per the v1 contract's table.
 */

const KEY = `mvk_live_${'3fa9c1'.padEnd(40, 'a')}`;

const ME = {
  integration: { id: 'int_1', name: 'Agency link' },
  key: { id: 'key_1', prefix: 'mvk_live_3fa9c1' },
  scopes: ['messaging.send', 'messaging.read'],
  account: { id: 'acc_1', name: 'Collections' },
  tenant: { id: 'ten_1', name: 'Acme' },
  // Master's `/me` answers its whole governance catalogue, dotted keys (contract §4).
  capabilities: {
    calls: true, 'calls.analytics': true, 'calls.recording': true, 'calls.dialer': false, 'calls.dialer.analytics': false,
    sip: false, messaging: true, 'messaging.whatsapp': true, 'messaging.telegram': true, 'messaging.email': true,
    'messaging.whatsapp_personal': false, 'messaging.whatsapp_personal_groups': false, ivr: true, campaigns: true,
    scheduling: true, automations: true, 'automations.branching': false, knowledge_bases: false, escalation: false,
    integrations: true,
  },
};

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

let server: Server;
let baseUrl: string;
let handler: Handler;
const seen: Array<{ method?: string; url?: string; authorization?: string }> = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  seen.length = 0;
});

function reply(status: number, body: unknown, headers: Record<string, string> = {}): Handler {
  return (_req, res) => {
    res.writeHead(status, { 'content-type': 'application/json', 'x-request-id': 'req_hdr', ...headers });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
}

function envelope(code: string, message = `msg ${code}`) {
  return { error: { code, message, request_id: 'req_env' } };
}

const transport = (timeoutMs = 2000) => createMagickVoiceFetchTransport({ baseUrl: `${baseUrl}/`, timeoutMs });

async function failure(promise: Promise<unknown>): Promise<IntegrationTransportError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(IntegrationTransportError);
    return err as IntegrationTransportError;
  }
  throw new Error('expected a failure');
}

/**
 * The SDK's code table, copied as data (not imported: Agency does not depend on the SDK in phase 1).
 * Source: `@magickvoice/sdk`, `packages/node/src/errors.ts`, `ERROR_CODES` (status and `retryable`
 * per code), with contract §4's amendment: `conflict` (409) is retryable. Phase 2 swaps the SDK in;
 * until then the adapter must answer exactly this for every code.
 */
const SDK_ERROR_CODES: Record<(typeof MAGICKVOICE_API_ERROR_CODES)[number], { status: number; retryable: boolean }> = {
  invalid_request: { status: 400, retryable: false },
  unauthenticated: { status: 401, retryable: false },
  insufficient_credits: { status: 402, retryable: false },
  permission_denied: { status: 403, retryable: false },
  capability_disabled: { status: 403, retryable: false },
  not_found: { status: 404, retryable: false },
  conflict: { status: 409, retryable: true },
  idempotency_key_reused: { status: 409, retryable: false },
  validation_failed: { status: 422, retryable: false },
  rate_limited: { status: 429, retryable: true },
  internal_error: { status: 500, retryable: true },
  service_unavailable: { status: 503, retryable: true },
};
describe('the MagickVoice fetch adapter: me()', () => {
  it('sends GET /integrations/v1/me with the key as a bearer token and returns the identity', async () => {
    handler = reply(200, ME);
    await expect(transport().me(KEY)).resolves.toEqual(ME);
    expect(seen).toEqual([{ method: 'GET', url: '/integrations/v1/me', authorization: `Bearer ${KEY}` }]);
  });

  it('covers every code of the closed list in the SDK\'s table', () => {
    expect(Object.keys(SDK_ERROR_CODES).sort()).toEqual([...MAGICKVOICE_API_ERROR_CODES].sort());
  });

  it.each(MAGICKVOICE_API_ERROR_CODES)('maps the envelope code %s with the SDK\'s status and retryable', async (code) => {
    const { status, retryable } = SDK_ERROR_CODES[code];
    handler = reply(status, envelope(code));
    const err = await failure(transport().me(KEY));
    expect({ code: err.code, status: err.status, retryable: err.retryable, requestId: err.requestId, message: err.message })
      .toEqual({ code, status, retryable, requestId: 'req_hdr', message: `msg ${code}` });
    expect(err.message).not.toContain(KEY);
  });

  it('keeps a known code whatever the length of the message, and reads the message whole', async () => {
    const long = 'm'.repeat(20_000);
    handler = reply(403, { error: { code: 'capability_disabled', message: long, request_id: 'req_env' } });
    const err = await failure(transport().me(KEY));
    expect([err.code, err.retryable, err.message.length]).toEqual(['capability_disabled', false, 20_000]);
  });

  it('ignores a request_id that is not a string, and reads the envelope still', async () => {
    handler = (_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'unauthenticated', message: 'no', request_id: 42 } }));
    };
    const err = await failure(transport().me(KEY));
    expect([err.code, err.requestId]).toEqual(['unauthenticated', null]);
  });

  it.each([
    ['an empty code', { error: { code: '', message: 'x' } }],
    ['a code that is not a string', { error: { code: 401, message: 'x' } }],
    ['no message', { error: { code: 'unauthenticated' } }],
    ['an error that is an array', { error: ['unauthenticated'] }],
  ])('is not an envelope with %s: unexpected_response by status', async (_why, body) => {
    handler = reply(401, body);
    const err = await failure(transport().me(KEY));
    expect([err.code, err.retryable]).toEqual(['unexpected_response', false]);
  });

  it('prefers the X-Request-Id header to the envelope\'s request_id, and falls back to the envelope\'s', async () => {
    handler = reply(401, envelope('unauthenticated'));
    expect((await failure(transport().me(KEY))).requestId).toBe('req_hdr');
    handler = (_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify(envelope('unauthenticated')));
    };
    expect((await failure(transport().me(KEY))).requestId).toBe('req_env');
  });

  it('takes the request id from the header when the envelope has none', async () => {
    handler = reply(401, { error: { code: 'unauthenticated', message: 'no' } });
    expect((await failure(transport().me(KEY))).requestId).toBe('req_hdr');
  });

  it('cuts the key out of an error body before it is read, so no message carries it', async () => {
    handler = reply(400, { error: { code: 'invalid_request', message: `bad key ${KEY} here, and ${KEY} again` } });
    const err = await failure(transport().me(KEY));
    expect(err.code).toBe('invalid_request');
    expect(err.message).toBe('bad key [redacted] here, and [redacted] again');
    expect(JSON.stringify({ ...err, message: err.message })).not.toContain(KEY);
  });

  it.each([
    ['17', 17],
    ['1.5', 1.5],
    [' 30 ', 30],
    ['0', 0],
    ['-1', null],
    ['+5', null],
    ['3,4', null],
    ['foo 1', null],
    ['', null],
  ] as const)('reads Retry-After %j as the SDK does (%s)', async (header, seconds) => {
    handler = reply(429, envelope('rate_limited'), { 'retry-after': header });
    const err = await failure(transport().me(KEY));
    expect([err.code, err.retryable, err.retryAfterSeconds]).toEqual(['rate_limited', true, seconds]);
  });

  it('reads a Retry-After HTTP date as the seconds until it, by the SDK\'s strict forms', async () => {
    const at = new Date(Date.now() + 120_000);
    handler = reply(503, envelope('service_unavailable'), { 'retry-after': at.toUTCString() });
    const seconds = (await failure(transport().me(KEY))).retryAfterSeconds;
    expect(seconds).toBeGreaterThanOrEqual(118);
    expect(seconds).toBeLessThanOrEqual(121);
  });

  it('parses Retry-After exactly as the SDK\'s parseRetryAfter', () => {
    const now = Date.UTC(2026, 10, 29, 8, 0, 0);
    expect(parseRetryAfter('Sun, 29 Nov 2026 08:01:00 GMT', now)).toBe(60);
    expect(parseRetryAfter('Sunday, 29-Nov-26 08:00:30 GMT', now)).toBe(30);
    expect(parseRetryAfter('Sun Nov 29 08:00:10 2026', now)).toBe(10);
    expect(parseRetryAfter('Sun, 29 Nov 2026 07:00:00 GMT', now)).toBe(0);
    expect(parseRetryAfter('Sun, 31 Feb 2026 08:00:00 GMT', now)).toBeNull();
    expect(parseRetryAfter('29 Nov 2026 08:01:00 GMT', now)).toBeNull();
    expect(parseRetryAfter('Sun, 29 Nov 2026 08:01:00 UTC', now)).toBeNull();
    expect(parseRetryAfter('Sun, 29 Nov 2026 25:00:00 GMT', now)).toBeNull();
    expect(parseRetryAfter(null, now)).toBeNull();
    expect(parseRetryAfter(undefined, now)).toBeNull();
  });

  it.each([
    [502, true],
    [500, true],
    [429, true],
    [404, false],
    [400, false],
  ] as const)('maps a %i with a body that is not an envelope to unexpected_response (retryable %s)', async (status, retryable) => {
    handler = reply(status, '<html>Bad gateway</html>', { 'content-type': 'text/html' });
    const err = await failure(transport().me(KEY));
    expect([err.code, err.status, err.retryable]).toEqual(['unexpected_response', status, retryable]);
  });

  it('maps an envelope code it does not know by its status', async () => {
    handler = reply(418, envelope('teapot'));
    const err4xx = await failure(transport().me(KEY));
    expect([err4xx.code, err4xx.retryable]).toEqual(['unexpected_response', false]);
    handler = reply(504, envelope('gateway_slow'));
    const err5xx = await failure(transport().me(KEY));
    expect([err5xx.code, err5xx.retryable, err5xx.requestId]).toEqual(['unexpected_response', true, 'req_hdr']);
  });

  it('maps a 200 whose body is not a /me body to unexpected_response, not retryable', async () => {
    handler = reply(200, { integration: { id: 'int_1' } });
    const err = await failure(transport().me(KEY));
    expect([err.code, err.status, err.retryable]).toEqual(['unexpected_response', 200, false]);
  });

  it('maps no answer within the timeout to timeout, retryable', async () => {
    handler = () => { /* never answers */ };
    const err = await failure(transport(150).me(KEY));
    expect([err.code, err.status, err.retryable]).toEqual(['timeout', null, true]);
  });

  it('counts the body read in the timeout', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"integration":');
    };
    expect((await failure(transport(150).me(KEY))).code).toBe('timeout');
  });

  it('maps a refused connection to connection_error, retryable, without the key in the message', async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const err = await failure(createMagickVoiceFetchTransport({ baseUrl: `http://127.0.0.1:${port}`, timeoutMs: 2000 }).me(KEY));
    expect([err.code, err.status, err.retryable]).toEqual(['connection_error', null, true]);
    expect(err.message).not.toContain(KEY);
  });

  it('never retries: one request per call, whatever the failure', async () => {
    handler = reply(503, envelope('service_unavailable'));
    await failure(transport().me(KEY));
    expect(seen).toHaveLength(1);
  });
});

describe('the MagickVoice fetch adapter: as the SDK raises it', () => {
  it.each([301, 302, 307, 308])('a %i is unexpected_response, not retryable, and is never followed', async (status) => {
    handler = (req, res) => {
      if (req.url === '/elsewhere') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(ME)); return; }
      res.writeHead(status, { location: `${baseUrl}/elsewhere`, 'x-request-id': 'req_redirect' });
      res.end();
    };
    const err = await failure(transport().me(KEY));
    expect([err.code, err.status, err.retryable, err.requestId]).toEqual(['unexpected_response', status, false, 'req_redirect']);
    expect(seen.map((r) => r.url)).toEqual(['/integrations/v1/me']);
  });

  it('reads Retry-After on every error answer, as the SDK does, and never on a redirect or a 200', async () => {
    handler = reply(503, envelope('service_unavailable'), { 'retry-after': '30' });
    expect((await failure(transport().me(KEY))).retryAfterSeconds).toBe(30);
    handler = reply(500, envelope('internal_error'), { 'retry-after': '30' });
    expect((await failure(transport().me(KEY))).retryAfterSeconds).toBe(30);
    handler = reply(401, envelope('unauthenticated'), { 'retry-after': '30' });
    expect((await failure(transport().me(KEY))).retryAfterSeconds).toBe(30);
    handler = reply(502, '<html>Bad gateway</html>', { 'content-type': 'text/html', 'retry-after': '5' });
    expect((await failure(transport().me(KEY))).retryAfterSeconds).toBe(5);
    handler = reply(200, { nope: true }, { 'retry-after': '30' });
    expect((await failure(transport().me(KEY))).retryAfterSeconds).toBeNull();
    handler = (_req, res) => { res.writeHead(302, { location: '/x', 'retry-after': '30' }); res.end(); };
    expect((await failure(transport().me(KEY))).retryAfterSeconds).toBeNull();
  });

  it('cuts a body over 64 KiB: unexpected_response, retryable only for 429 and 5xx', async () => {
    const big = JSON.stringify({ ...ME, padding: 'x'.repeat(MAX_BODY_BYTES) });
    handler = reply(200, big);
    const ok = await failure(transport().me(KEY));
    expect([ok.code, ok.status, ok.retryable]).toEqual(['unexpected_response', 200, false]);
    handler = reply(500, big);
    const five = await failure(transport().me(KEY));
    expect([five.code, five.retryable]).toEqual(['unexpected_response', true]);
    // Just under the cap is read.
    handler = reply(200, JSON.stringify(ME).padEnd(MAX_BODY_BYTES, ' '));
    await expect(transport().me(KEY)).resolves.toEqual(ME);
  });

  it.each([
    ['an id over 128 characters', { ...ME, integration: { id: 'i'.repeat(129), name: 'x' } }],
    ['a name over 1000 characters', { ...ME, account: { id: 'acc_1', name: 'n'.repeat(MAX_NAME_LENGTH + 1) } }],
    ['more than 32 scopes', { ...ME, scopes: Array.from({ length: 33 }, (_, i) => `scope.${i}`) }],
    ['more than 200 capabilities', { ...ME, capabilities: Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`c${i}`, true])) }],
  ])('refuses a /me body with %s as unexpected_response', async (_why, body) => {
    handler = reply(200, body);
    const err = await failure(transport().me(KEY));
    expect([err.code, err.retryable]).toEqual(['unexpected_response', false]);
  });

  it('accepts the bounds themselves', async () => {
    const edge = {
      ...ME,
      integration: { id: 'i'.repeat(128), name: 'n'.repeat(MAX_NAME_LENGTH) },
      tenant: { id: 'ten_1', name: 'A tenant with a long name '.repeat(30).slice(0, 700) },
      scopes: Array.from({ length: 32 }, (_, i) => `scope.${i}`),
      capabilities: Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`c${i}`, true])),
    };
    handler = reply(200, edge);
    await expect(transport().me(KEY)).resolves.toEqual(edge);
  });
});

describe('the MagickVoice fetch adapter: send()', () => {
  it('is not built in phase 1: invalid_request, not retryable, nothing sent', async () => {
    const err = await failure(transport().send(KEY, {
      idempotencyKey: 'run_1',
      action: { kind: 'run_automation', automationId: 'a_1', eventName: 'call.ended', variables: {} },
    }));
    expect([err.code, err.retryable]).toEqual(['invalid_request' satisfies MagickVoiceErrorCode, false]);
    expect(seen).toHaveLength(0);
  });
});
