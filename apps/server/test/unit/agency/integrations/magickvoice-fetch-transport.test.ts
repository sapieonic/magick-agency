import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ERROR_CODES, parseRetryAfter } from '@magick-comms/sdk';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { summarizeAutomation } from '../../../../src/agency/integrations/automation-summary.js';
import { IntegrationCatalog } from '../../../../src/agency/integrations/integration-catalog.js';
import { IntegrationEventSweep } from '../../../../src/agency/integrations/integration-event-sweep.js';
import {
  createMagickVoiceFetchTransport,
  AUTOMATIONS_PAGE_MAX_BODY_BYTES,
  AUTOMATION_MAX_BODY_BYTES,
  EVENTS_PAGE_MAX_BODY_BYTES,
  MAX_BODY_BYTES,
  MAX_NAME_LENGTH,
  neverSent,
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
  // MagickVoice's `/me` answers its whole catalogue of features, by dotted key (MV17).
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

/** Each v1 code's status and `retryable`, as the SDK marks it (docs/integrations.md MV16, MV38). */
const SDK_ERROR_CODES = ERROR_CODES;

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

  it('parses Retry-After exactly by the SDK\'s rules (MV16)', () => {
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
    // Refused: the request never left (MV97).
    expect(err.requestSent).toBe(false);
    expect(err.message).not.toContain(KEY);
  });

  it('a connection reset after the request went is connection_error with the request maybe sent (MV97)', async () => {
    handler = (req) => { req.socket.destroy(); };
    const err = await failure(transport().sendMessage(KEY, SEND));
    expect([err.code, err.requestSent]).toEqual(['connection_error', null]);
  });

  it('neverSent reads the connect-phase codes on the error or its causes, and nothing else', () => {
    expect(neverSent(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }))).toBe(true);
    expect(neverSent(Object.assign(new TypeError('fetch failed'), { cause: { cause: { code: 'ENOTFOUND' } } }))).toBe(true);
    expect(neverSent(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }))).toBe(false);
    expect(neverSent(Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_SOCKET' } }))).toBe(false);
    expect(neverSent(new Error('x'))).toBe(false);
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

// ── The messaging surface (MV68): every route, its request, its answer and its refusals ─────────

const CONNECTION = {
  id: '7b1c2d3e-0000-4000-8000-000000000001', channel: 'whatsapp', name: 'Collections WhatsApp', status: 'active',
  phone_number: '+919800000099', created_at: '2026-11-01T10:00:00.000Z', updated_at: '2026-11-01T10:00:00.000Z',
};
const TEMPLATE = {
  id: 'tpl_1', channel: 'whatsapp', name: 'payment_thanks', language: 'en', category: 'utility', status: 'approved',
  header_format: 'text', requires_media_header: false,
  parameters: [
    { component: 'header', type: 'text', position: null, name: 'name', example: 'Ravi', variable: 'header.name', button_index: null, button_sub_type: null },
    { component: 'body', type: 'text', position: 1, name: null, example: '12,500', variable: '1', button_index: null, button_sub_type: null },
    { component: 'button', type: 'text', position: null, name: 'code', example: 'X1', variable: 'button.0.code', button_index: 0, button_sub_type: 'copy_code' },
  ],
  created_at: '2026-11-01T10:00:00.000Z', updated_at: '2026-11-01T10:00:00.000Z',
};
const MESSAGE = {
  id: 'msg_1', connection_id: CONNECTION.id, channel: 'whatsapp', to: '+919800000001', type: 'template',
  template: { name: 'payment_thanks', language: 'en' }, status: 'queued', failure: null,
  created_at: '2026-11-29T10:00:00.000Z', updated_at: '2026-11-29T10:00:00.000Z',
  sent_at: null, delivered_at: null, read_at: null, failed_at: null,
};
const SEND = {
  idempotencyKey: 'run_8f2c',
  connectionId: CONNECTION.id,
  to: '+919800000001',
  template: { name: 'payment_thanks', language: 'en', variables: { '1': '12,500', 'header.name': 'Ravi' } },
};

/** One request as the server read it: its headers and body. */
interface Got { method?: string; url?: string; headers: IncomingMessage['headers']; body: string }

/** Answer with `status` and `body`, keeping what was asked. */
function capture(status: number, body: unknown, headers: Record<string, string> = {}): { got: Got[]; handler: Handler } {
  const got: Got[] = [];
  return {
    got,
    handler: (req, res) => {
      let raw = '';
      req.on('data', (c: Buffer) => { raw += c.toString('utf8'); });
      req.on('end', () => {
        got.push({ method: req.method, url: req.url, headers: req.headers, body: raw });
        res.writeHead(status, { 'content-type': 'application/json', 'x-request-id': 'req_hdr', ...headers });
        res.end(typeof body === 'string' ? body : JSON.stringify(body));
      });
    },
  };
}

/** Phase 3's shapes (MV105), as the plan specifies them. */
const AUTOMATION = { id: 'auto_1', name: 'Follow up payers', status: 'active', event_names: ['call.dispositioned'], sample_payload: { a: 1 }, updated_at: '2026-11-30T10:00:00.000Z' };
const AUTOMATION_RUN = { id: 'mvrun_1', automation_id: 'auto_1', status: 'queued', error: null, created_at: '2026-11-30T10:00:00.000Z', finished_at: null };
const RUN = {
  idempotencyKey: 'run_8f2c', automationId: 'auto_1', eventName: 'call.dispositioned',
  variables: { name: 'Ravi' }, data: { campaign_id: 'c1', trigger: 'call.dispositioned' },
};
const WIRE_EVENT = {
  id: 'evt_1', type: 'message.delivered', version: 1, occurred_at: '2026-11-30T10:00:00.000Z', account_id: 'acc_1',
  idempotency_key: 'run_8f2c', data: { message_id: 'msg_1', to: '+919800000001' },
};

/** Each operation of the port, called, with the body its 2xx answers. */
const OPERATIONS = [
  ['listConnections', () => transport().listConnections(KEY), { data: [CONNECTION], next_cursor: null }],
  ['getConnection', () => transport().getConnection(KEY, CONNECTION.id), CONNECTION],
  ['listTemplates', () => transport().listTemplates(KEY), { data: [TEMPLATE], next_cursor: null }],
  ['getTemplate', () => transport().getTemplate(KEY, 'tpl_1'), TEMPLATE],
  ['sendMessage', () => transport().sendMessage(KEY, SEND), MESSAGE],
  ['getMessage', () => transport().getMessage(KEY, 'msg_1'), MESSAGE],
  ['listAutomations', () => transport().listAutomations(KEY), { data: [AUTOMATION], has_more: false }],
  ['getAutomation', () => transport().getAutomation(KEY, 'auto_1'), AUTOMATION],
  ['runAutomation', () => transport().runAutomation(KEY, RUN), AUTOMATION_RUN],
  ['getAutomationRun', () => transport().getAutomationRun(KEY, 'mvrun_1'), AUTOMATION_RUN],
  ['listEvents', () => transport().listEvents(KEY), { data: [WIRE_EVENT], next_cursor: 'evt_1', has_more: false }],
] as const;

describe('the MagickVoice fetch adapter: automations and events (SDK 0.3, MV105)', () => {
  it('listAutomations: GET /automations, a page with has_more; getAutomation: GET /automations/{id}, one segment', async () => {
    const c = capture(200, { data: [{ ...AUTOMATION, extra: 1 }], has_more: true });
    handler = c.handler;
    expect(await transport().listAutomations(KEY, { limit: 20, cursor: 'c1' })).toEqual({ data: [AUTOMATION], next_cursor: null, has_more: true, requestId: 'req_hdr' });
    expect(c.got[0]).toMatchObject({ method: 'GET', url: '/integrations/v1/automations?cursor=c1&limit=20' });
    handler = capture(200, AUTOMATION).handler;
    expect((await transport().getAutomation(KEY, 'auto/1')).data).toEqual(AUTOMATION);
    expect(seen.at(-1)!.url).toBe('/integrations/v1/automations/auto%2F1');
  });

  it("runAutomation: POST /automations/{id}/runs with the run's Idempotency-Key and { event_name, variables, data }; 202 is the run", async () => {
    const c = capture(202, AUTOMATION_RUN);
    handler = c.handler;
    expect(await transport().runAutomation(KEY, RUN)).toEqual({ data: AUTOMATION_RUN, requestId: 'req_hdr', replayed: false });
    const g = c.got[0]!;
    expect(g).toMatchObject({ method: 'POST', url: '/integrations/v1/automations/auto_1/runs' });
    expect(g.headers['idempotency-key']).toBe('run_8f2c');
    expect(g.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(g.body)).toEqual({ event_name: 'call.dispositioned', variables: { name: 'Ravi' }, data: { campaign_id: 'c1', trigger: 'call.dispositioned' } });
    handler = capture(202, AUTOMATION_RUN, { 'idempotent-replayed': 'true' }).handler;
    expect((await transport().runAutomation(KEY, RUN)).replayed).toBe(true);
  });

  it('runAutomation answered 2xx whose body cannot be read is unexpected_response, retryable, as a send (MV96)', async () => {
    handler = reply(202, 'not json');
    expect(await failure(transport().runAutomation(KEY, RUN))).toMatchObject({ code: 'unexpected_response', status: 202, retryable: true });
  });

  it('getAutomationRun: GET /automation-runs/{id}', async () => {
    const c = capture(200, { ...AUTOMATION_RUN, status: 'succeeded', finished_at: '2026-11-30T10:01:00.000Z' });
    handler = c.handler;
    expect((await transport().getAutomationRun(KEY, 'mvrun_1')).data.status).toBe('succeeded');
    expect(c.got[0]!.url).toBe('/integrations/v1/automation-runs/mvrun_1');
  });

  it('listEvents: GET /events?after=&limit=, each entry read as an event (the number dropped); an entry that is not one is listed by its id, never failing the page (MV121 amended)', async () => {
    const c = capture(200, { data: [WIRE_EVENT, { ...WIRE_EVENT, id: 'evt_2', type: 'brand.new' }], next_cursor: 'evt_2', has_more: true });
    handler = c.handler;
    const page = await transport().listEvents(KEY, { after: 'evt_0', limit: 50 });
    expect(c.got[0]!.url).toBe('/integrations/v1/events?after=evt_0&limit=50');
    expect(page).toMatchObject({ next_cursor: 'evt_2', has_more: true, requestId: 'req_hdr' });
    expect(page.data.map((e) => [e.kind, e.id])).toEqual([['message', 'evt_1'], ['other', 'evt_2']]);
    expect(page.unreadable).toEqual([]);
    expect(JSON.stringify(page)).not.toContain('+9198');
    handler = reply(200, {
      data: [{ ...WIRE_EVENT, id: 'evt_3', data: {} }, WIRE_EVENT, { id: 42 }, 'junk', { ...WIRE_EVENT, id: 'x'.repeat(129), type: 7 }],
      next_cursor: 'evt_9', has_more: false,
    });
    const mixed = await transport().listEvents(KEY);
    expect(mixed.data.map((e) => e.id)).toEqual(['evt_1']);
    expect(mixed.unreadable).toEqual([{ id: 'evt_3' }, { id: null }, { id: null }, { id: null }]);
    expect(mixed.next_cursor).toBe('evt_9');
    expect(JSON.stringify(mixed)).not.toContain('+9198');
    // A page that is not a page is still unreadable.
    handler = reply(200, { data: 'nope', next_cursor: null, has_more: false });
    expect(await failure(transport().listEvents(KEY))).toMatchObject({ code: 'unexpected_response', retryable: false });
  });
});

describe('a page that does not say has_more is read on by its cursor (MV158)', () => {
  /**
   * Pages of `pages[i]` by `?cursor=` / `?after=` (`c<i>`), each with its next cursor and NO has_more.
   * `events`: as MagickVoice's events feed, a cursor is a position, kept on the last page and past it
   * (the position after the last event served); else, as its automations list, null on the last page.
   */
  function paged(pages: unknown[][], events: boolean): Handler {
    return (req, res) => {
      const url = new URL(req.url!, 'http://x');
      const at = url.searchParams.get('cursor') ?? url.searchParams.get('after');
      const i = at === null ? 0 : Number(at.slice(1));
      const data = pages[i] ?? [];
      const next = events ? `c${Math.min(i + 1, pages.length)}` : (i + 1 < pages.length ? `c${i + 1}` : null);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data, next_cursor: next }));
    };
  }

  it('the adapter leaves an absent has_more absent, never false', async () => {
    handler = reply(200, { data: [AUTOMATION], next_cursor: 'c2' });
    expect((await transport().listAutomations(KEY)).has_more).toBeUndefined();
    handler = reply(200, { data: [WIRE_EVENT], next_cursor: 'c2' });
    expect((await transport().listEvents(KEY)).has_more).toBeUndefined();
    handler = reply(200, { data: [WIRE_EVENT], next_cursor: 'c2', has_more: null });
    expect((await transport().listEvents(KEY)).has_more).toBeUndefined();
    handler = reply(200, { data: [WIRE_EVENT], next_cursor: 'c2', has_more: false });
    expect((await transport().listEvents(KEY)).has_more).toBe(false);
  });

  it('the automations picker: next_cursor set and has_more absent reads the next page; the last page ends it, not cut', async () => {
    handler = paged([[{ ...AUTOMATION, id: 'auto_1' }], [{ ...AUTOMATION, id: 'auto_2' }]], false);
    const catalog = new IntegrationCatalog({
      linkRef: async () => ({ kind: 'ok', keyRef: 'link_1:1' }),
      openKey: async () => ({ kind: 'key', apiKey: KEY, keyRef: 'link_1:1' }),
      transport: () => transport(),
    });
    const res = await catalog.automations({ tenantId: 't', accountId: 'a' });
    expect(res.ok && res.value).toMatchObject({ truncated: false, automations: [{ id: 'auto_1' }, { id: 'auto_2' }] });
    expect(seen.map((r) => r.url)).toEqual([
      expect.stringMatching(/^\/integrations\/v1\/automations\?limit=/),
      expect.stringMatching(/^\/integrations\/v1\/automations\?cursor=c1&limit=/),
    ]);
  });

  it('the events sweep: next_cursor set and has_more absent reads the next page, caught up once a page moves the cursor no further', async () => {
    // MagickVoice's last page keeps the position after the last event served as its cursor.
    handler = paged([[WIRE_EVENT], [{ ...WIRE_EVENT, id: 'evt_2' }]], true);
    const moves: Array<[string | null, string | null]> = [];
    const finished: Array<string | null> = [];
    const sweep = new IntegrationEventSweep({
      transport: transport(),
      resolveApiKey: async () => ({ kind: 'key', apiKey: KEY, keyRef: 'link_1:1' }),
      isEnabled: async () => true,
      repo: {
        claimEventSweeps: async () => [{
          id: 'link_1', tenant_id: 't', account_id: 'a', external_account_id: 'acc_1', events_cursor: null,
          events_claimed_at: new Date(), events_poll_error: null, events_apply_failures: 0,
          events_apply_failed_event_id: null, events_apply_passed_event_ids: [],
        }],
        moveEventsCursor: async (_id, _at, from, to) => { moves.push([from, to]); return true; },
        finishEventSweep: async (_id, _at, error) => { finished.push(error); return true; },
      },
      // Every event judged as the receiver would judge one naming no run of Agency's.
      events: { transaction: async (fn) => fn({ query: async () => ({ rows: [] }) } as never), claimEvent: async () => true, setEventResult: async () => {},
        applyMessageEvent: async () => 'unknown_run', applyAutomationRunEvent: async () => 'unknown_run' },
    }, { pageSize: 1, maxPages: 10 });
    expect(await sweep.tick()).toMatchObject({ caught_up: 1 });
    expect(seen.map((r) => r.url)).toEqual([
      '/integrations/v1/events?limit=1',
      '/integrations/v1/events?after=c1&limit=1',
      '/integrations/v1/events?after=c2&limit=1',
    ]);
    expect(moves).toEqual([[null, 'c1'], ['c1', 'c2']]);
    expect(finished).toEqual([null]);
  });
});

describe('the MagickVoice fetch adapter: the pages that are larger than one answer (MV147)', () => {
  /** A `message.delivered` as MagickVoice sends it: the whole v1 Message plus `message_id`, about 800 bytes. */
  const fullMessageEvent = (n: number) => ({
    id: `0b6a1c2e-0000-4000-8000-${String(n).padStart(12, '0')}`, type: 'message.delivered', version: 1,
    occurred_at: '2026-11-30T10:00:00.000Z', account_id: '5f1e2d3c-0000-4000-8000-000000000001', idempotency_key: `run_${'8f2c'.repeat(9)}`,
    data: {
      id: `9a8b7c6d-0000-4000-8000-${String(n).padStart(12, '0')}`, message_id: `9a8b7c6d-0000-4000-8000-${String(n).padStart(12, '0')}`,
      connection_id: '1c2d3e4f-0000-4000-8000-000000000001', channel: 'whatsapp', to: '+919800000001', type: 'template',
      template: { name: 'payment_reminder_with_a_long_descriptive_name_for_collections', language: 'en' }, status: 'delivered', failure: null,
      created_at: '2026-11-30T09:59:00.000Z', updated_at: '2026-11-30T10:00:00.000Z', sent_at: '2026-11-30T09:59:01.000Z',
      delivered_at: '2026-11-30T10:00:00.000Z', read_at: null, failed_at: null, padding: 'p'.repeat(250),
    },
  });

  it('a full page of 100 events (MagickVoice\'s default, about 90 KB) is read; only past its own cap is it unexpected_response', async () => {
    const full = { data: Array.from({ length: 100 }, (_, i) => fullMessageEvent(i + 1)), next_cursor: 'cur_100', has_more: true };
    const bytes = Buffer.byteLength(JSON.stringify(full));
    expect(bytes).toBeGreaterThan(74_000);
    expect(bytes).toBeGreaterThan(MAX_BODY_BYTES);
    handler = reply(200, full);
    const page = await transport().listEvents(KEY, { limit: 100 });
    expect(page.data).toHaveLength(100);
    expect(page.unreadable).toEqual([]);
    expect(page.next_cursor).toBe('cur_100');
    handler = reply(200, JSON.stringify(full).padEnd(EVENTS_PAGE_MAX_BODY_BYTES + 1, ' '));
    expect(await failure(transport().listEvents(KEY))).toMatchObject({ code: 'unexpected_response', status: 200, retryable: false });
  });

  it('a page of 20 automations each with a 16 KiB sample payload is read; one alone keeps the default cap', async () => {
    const sample = { variables: { customer_name: 'Ravi' }, note: 'n'.repeat(16 * 1024 - 60) };
    const twenty = { data: Array.from({ length: 20 }, (_, i) => ({ ...AUTOMATION, id: `auto_${i}`, sample_payload: sample })), next_cursor: null, has_more: false };
    expect(Buffer.byteLength(JSON.stringify(twenty))).toBeGreaterThan(300 * 1024);
    handler = reply(200, twenty);
    expect((await transport().listAutomations(KEY, { limit: 20 })).data).toHaveLength(20);
    handler = reply(200, JSON.stringify(twenty).padEnd(AUTOMATIONS_PAGE_MAX_BODY_BYTES + 1, ' '));
    expect(await failure(transport().listAutomations(KEY))).toMatchObject({ code: 'unexpected_response', status: 200 });
    // The worst page of 20: each automation with a 16 KiB sample, 50 event names of 128 characters and a long name, about 500 KB.
    const worst = {
      data: Array.from({ length: 20 }, (_, i) => ({
        ...AUTOMATION, id: `auto_w${i}`, name: 'n'.repeat(1000), sample_payload: { blob: 'x'.repeat(16 * 1024 - 12) },
        event_names: Array.from({ length: 50 }, (_, j) => `${String(j).padStart(2, '0')}${'e'.repeat(126)}`),
      })),
      next_cursor: null, has_more: false,
    };
    const worstBytes = Buffer.byteLength(JSON.stringify(worst));
    expect(worstBytes).toBeGreaterThan(480_000);
    expect(worstBytes).toBeLessThan(AUTOMATIONS_PAGE_MAX_BODY_BYTES);
    handler = reply(200, worst);
    expect((await transport().listAutomations(KEY, { limit: 20 })).data).toHaveLength(20);
    // One automation has its own cap (MV171): its sample and its steps.
    handler = reply(200, { ...AUTOMATION, sample_payload: sample });
    expect((await transport().getAutomation(KEY, 'auto_1')).data.id).toBe('auto_1');
    handler = reply(200, JSON.stringify(AUTOMATION).padEnd(AUTOMATION_MAX_BODY_BYTES, ' '));
    expect((await transport().getAutomation(KEY, 'auto_1')).data.id).toBe('auto_1');
    handler = reply(200, JSON.stringify(AUTOMATION).padEnd(AUTOMATION_MAX_BODY_BYTES + 1, ' '));
    expect(await failure(transport().getAutomation(KEY, 'auto_1'))).toMatchObject({ code: 'unexpected_response' });
    // Every other answer keeps 64 KiB: a run, or `/me`.
    handler = reply(200, JSON.stringify(AUTOMATION_RUN).padEnd(MAX_BODY_BYTES + 1, ' '));
    expect(await failure(transport().getAutomationRun(KEY, 'mvrun_1'))).toMatchObject({ code: 'unexpected_response', status: 200, retryable: false });
  });

  it('the worst page of 100 finished events, each a run of 20 sends, is under the events cap (MV171)', async () => {
    const steps = Array.from({ length: 20 }, (_, i) => ({
      index: i, step_id: `step_${'a'.repeat(30)}_${i}`, kind: 'send', channel: 'whatsapp_personal', status: 'failed',
      error_code: 'template_not_approved', blank: null, connection_name: 'c'.repeat(60), template_name: 't'.repeat(60),
    }));
    const page = {
      data: Array.from({ length: 100 }, (_, i) => ({
        ...WIRE_EVENT, id: `evt_${i}`, type: 'automation_run.finished', idempotency_key: 'k'.repeat(64),
        data: { id: `mvrun_${i}`, automation_id: 'auto_1', status: 'failed', error: { code: 'step_failed', message: 'm'.repeat(200) }, finished_at: '2026-11-30T10:00:00.000Z', steps, waiting_until: null },
      })),
      next_cursor: 'evt_99', has_more: false,
    };
    expect(Buffer.byteLength(JSON.stringify(page))).toBeGreaterThan(512 * 1024);
    handler = reply(200, page);
    const read = await transport().listEvents(KEY);
    expect([read.data.length, read.unreadable.length]).toEqual([100, 0]);
    expect(read.data[0]).toMatchObject({ kind: 'automation_run', data: { steps: { length: 20 } } });
  });
});

describe('the MagickVoice fetch adapter: connections and templates', () => {
  it('listConnections: GET /connections with its filters, the key as a bearer token, a page and its request id', async () => {
    const c = capture(200, { data: [{ ...CONNECTION, extra_field: 'ignored' }], next_cursor: 'cur_2' });
    handler = c.handler;
    const page = await transport().listConnections(KEY, { channel: 'whatsapp', limit: 20, cursor: 'cur_1' });
    expect(page).toEqual({ data: [CONNECTION], next_cursor: 'cur_2', requestId: 'req_hdr' });
    expect(c.got[0]).toMatchObject({ method: 'GET', url: '/integrations/v1/connections?channel=whatsapp&cursor=cur_1&limit=20', body: '' });
    expect(c.got[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(c.got[0]!.headers['idempotency-key']).toBeUndefined();
  });

  it('getConnection: GET /connections/{id}, the id one path segment whatever it holds', async () => {
    const c = capture(200, CONNECTION);
    handler = c.handler;
    expect(await transport().getConnection(KEY, CONNECTION.id)).toEqual({ data: CONNECTION, requestId: 'req_hdr' });
    await transport().getConnection(KEY, '../me?x=1');
    expect(c.got.map((g) => g.url)).toEqual([`/integrations/v1/connections/${CONNECTION.id}`, '/integrations/v1/connections/..%2Fme%3Fx%3D1']);
  });

  it('listTemplates: GET /templates with language and status; each parameter with its variable key', async () => {
    const c = capture(200, { data: [TEMPLATE], next_cursor: null });
    handler = c.handler;
    const page = await transport().listTemplates(KEY, { language: 'en', status: 'approved' });
    expect(page.data[0]!.parameters.map((p) => p.variable)).toEqual(['header.name', '1', 'button.0.code']);
    expect(c.got[0]!.url).toBe('/integrations/v1/templates?language=en&status=approved');
  });

  it('getTemplate: GET /templates/{id}', async () => {
    const c = capture(200, TEMPLATE);
    handler = c.handler;
    expect((await transport().getTemplate(KEY, 'tpl_1')).data).toEqual(TEMPLATE);
    expect(c.got[0]!.url).toBe('/integrations/v1/templates/tpl_1');
  });
});

describe('the MagickVoice fetch adapter: messages', () => {
  it('sendMessage: POST /messages with the run\'s Idempotency-Key and the template\'s variables; 201 is the message', async () => {
    const c = capture(201, MESSAGE);
    handler = c.handler;
    expect(await transport().sendMessage(KEY, SEND)).toEqual({ data: MESSAGE, requestId: 'req_hdr', replayed: false });
    const g = c.got[0]!;
    expect(g).toMatchObject({ method: 'POST', url: '/integrations/v1/messages' });
    expect(g.headers['idempotency-key']).toBe('run_8f2c');
    expect(g.headers['content-type']).toBe('application/json');
    expect(g.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(g.body)).toEqual({
      connection_id: CONNECTION.id, to: '+919800000001',
      template: { name: 'payment_thanks', language: 'en', variables: { '1': '12,500', 'header.name': 'Ravi' } },
    });
  });

  it('a template with no variables is sent without the key; a replay answers Idempotent-Replayed', async () => {
    const c = capture(201, MESSAGE, { 'idempotent-replayed': 'true' });
    handler = c.handler;
    const answer = await transport().sendMessage(KEY, { ...SEND, template: { ...SEND.template, variables: {} } });
    expect(answer.replayed).toBe(true);
    expect(JSON.parse(c.got[0]!.body).template).toEqual({ name: 'payment_thanks', language: 'en' });
  });

  it('getMessage: GET /messages/{id}, the message and its status', async () => {
    const delivered = { ...MESSAGE, status: 'delivered', delivered_at: '2026-11-29T10:01:00.000Z' };
    const c = capture(200, delivered);
    handler = c.handler;
    expect(await transport().getMessage(KEY, 'msg_1')).toEqual({ data: delivered, requestId: 'req_hdr' });
    expect(c.got[0]!.url).toBe('/integrations/v1/messages/msg_1');
  });

  it('a 422 validation_failed: its details.reason when on the closed list, the keys it names, never a value (MV68)', async () => {
    handler = reply(422, { error: {
      code: 'validation_failed', message: `bad ${KEY}`, request_id: 'req_env',
      details: { reason: 'missing_variables', variables: ['2', 'header.name', 'not a key!', 42, `${'x'.repeat(65)}`] },
    } });
    const err = await failure(transport().sendMessage(KEY, SEND));
    expect(err).toMatchObject({ code: 'validation_failed', status: 422, retryable: false, validationReason: 'missing_variables', variables: ['2', 'header.name'] });
    expect(err.message).not.toContain(KEY);
  });

  it.each([
    'template_not_found', 'template_not_approved', 'missing_variables', 'unknown_variables', 'components_required',
    'template_not_supported', 'text_not_supported', 'connection_inactive', 'rejected_by_provider',
  ])('reads the 422 reason %s', async (reason) => {
    handler = reply(422, { error: { code: 'validation_failed', message: 'm', request_id: 'r', details: { reason } } });
    expect((await failure(transport().sendMessage(KEY, SEND))).validationReason).toBe(reason);
  });

  it('reads a paused automation\'s 422 on a start: automation_paused, final, MagickVoice\'s message never the reason (MV148)', async () => {
    handler = reply(422, { error: {
      code: 'validation_failed', message: 'This automation is paused. Switch it on before starting a run.', request_id: 'r',
      details: { reason: 'automation_paused' },
    } });
    expect(await failure(transport().runAutomation(KEY, RUN))).toMatchObject({
      code: 'validation_failed', status: 422, retryable: false, validationReason: 'automation_paused',
    });
  });

  it('a reason off the list, details that are not an object, or another code: no reason', async () => {
    handler = reply(422, { error: { code: 'validation_failed', message: 'm', request_id: 'r', details: { reason: 'new_reason' } } });
    expect(await failure(transport().sendMessage(KEY, SEND))).toMatchObject({ code: 'validation_failed', validationReason: null, variables: null });
    handler = reply(422, { error: { code: 'validation_failed', message: 'm', request_id: 'r', details: ['missing_variables'] } });
    expect((await failure(transport().sendMessage(KEY, SEND))).validationReason).toBeNull();
    handler = reply(400, { error: { code: 'invalid_request', message: 'm', request_id: 'r', details: { reason: 'missing_variables' } } });
    expect(await failure(transport().sendMessage(KEY, SEND))).toMatchObject({ code: 'invalid_request', validationReason: null });
  });

  it('cuts the key out of an error body\'s details too', async () => {
    handler = reply(422, { error: { code: 'validation_failed', message: 'm', request_id: 'r', details: { reason: 'unknown_variables', variables: [KEY] } } });
    const err = await failure(transport().sendMessage(KEY, SEND));
    expect(JSON.stringify(err.variables)).not.toContain(KEY);
  });
});

describe('the MagickVoice fetch adapter: every operation as the SDK raises it (MV16)', () => {
  it.each(OPERATIONS)('%s: the error envelope by the SDK\'s table, Retry-After and the header\'s request id', async (_name, call) => {
    handler = reply(429, envelope('rate_limited'), { 'retry-after': '7' });
    expect(await failure(call())).toMatchObject({ code: 'rate_limited', status: 429, retryable: true, retryAfterSeconds: 7, requestId: 'req_hdr' });
    handler = reply(404, envelope('not_found'));
    expect(await failure(call())).toMatchObject({ code: 'not_found', status: 404, retryable: false });
    handler = reply(503, '<html>gateway</html>');
    expect(await failure(call())).toMatchObject({ code: 'unexpected_response', status: 503, retryable: true });
  });

  it.each(OPERATIONS.filter(([name]) => name !== 'sendMessage' && name !== 'runAutomation'))('%s: a 2xx that is not the operation\'s body is unexpected_response, not retryable', async (_name, call) => {
    handler = reply(200, { data: 'nope' });
    expect(await failure(call())).toMatchObject({ code: 'unexpected_response', retryable: false });
  });

  it('a send answered 2xx whose body cannot be read is unexpected_response, retryable: accepted, asked again under its key (MV96)', async () => {
    for (const body of ['not json', { data: 'nope' }, { ...MESSAGE, id: 42 }]) {
      handler = reply(201, body);
      expect(await failure(transport().sendMessage(KEY, SEND))).toMatchObject({ code: 'unexpected_response', status: 201, retryable: true, requestSent: true });
    }
    handler = reply(201, { ...MESSAGE, template: { name: 'x'.repeat(MAX_BODY_BYTES), language: 'en' } });
    expect(await failure(transport().sendMessage(KEY, SEND))).toMatchObject({ code: 'unexpected_response', status: 201, retryable: true });
  });

  it('a nullable field left out of a 2xx reads as null: a 201 without failed_at is the message (MV96)', async () => {
    const { failed_at: _f, failure: _x, sent_at: _s, template: _t, ...lean } = MESSAGE;
    void _f; void _x; void _s; void _t;
    handler = reply(201, lean);
    const sent = await transport().sendMessage(KEY, SEND);
    expect(sent.data).toEqual({ ...MESSAGE, failed_at: null, failure: null, sent_at: null, template: null });
    const { phone_number: _p, ...bareConnection } = CONNECTION;
    void _p;
    handler = reply(200, { data: [bareConnection] });
    expect((await transport().listConnections(KEY)).data).toEqual([{ ...CONNECTION, phone_number: null }]);
    const { category: _c, header_format: _h, ...bareTemplate } = TEMPLATE;
    void _c; void _h;
    handler = reply(200, { ...bareTemplate, parameters: [{ component: 'body', type: 'text', variable: '1' }] });
    expect((await transport().getTemplate(KEY, 'tpl_1')).data).toMatchObject({
      category: null, header_format: null,
      parameters: [{ component: 'body', type: 'text', variable: '1', position: null, name: null, example: null, button_index: null, button_sub_type: null }],
    });
  });

  it.each(OPERATIONS)('%s: its own 2xx body is read', async (_name, call, body) => {
    handler = reply(200, body);
    await expect(call()).resolves.toBeDefined();
  });

  it.each(OPERATIONS)('%s: a redirect is never followed (the key stays here), one request, not retryable', async (_name, call) => {
    handler = reply(307, {}, { location: 'https://elsewhere.example/steal' });
    expect(await failure(call())).toMatchObject({ code: 'unexpected_response', status: 307, retryable: false });
    expect(seen).toHaveLength(1);
  });

  it.each(OPERATIONS)('%s: no retries, one request per call', async (_name, call) => {
    handler = reply(500, envelope('internal_error'));
    await failure(call());
    expect(seen).toHaveLength(1);
  });

  it('a list page over 64 KiB is cut: unexpected_response', async () => {
    handler = reply(200, { data: [{ ...TEMPLATE, name: 'x'.repeat(MAX_BODY_BYTES) }], next_cursor: null });
    expect(await failure(transport().listTemplates(KEY))).toMatchObject({ code: 'unexpected_response', retryable: false });
  });

  it('a send that is not answered in time is a timeout, retryable, maybe sent', async () => {
    handler = () => { /* never answers */ };
    expect(await failure(transport(50).sendMessage(KEY, SEND))).toMatchObject({ code: 'timeout', retryable: true, requestSent: null });
  });
});

describe('through the SDK (MV171)', () => {
  it('a list asks for the page it was asked for and never the next, though there is one', async () => {
    const c = capture(200, { data: [WIRE_EVENT], next_cursor: 'evt_1', has_more: true });
    handler = c.handler;
    expect((await transport().listEvents(KEY, { limit: 1 })).data).toHaveLength(1);
    handler = (req, res) => { c.got.push({ method: req.method, url: req.url, headers: req.headers, body: '' }); reply(200, { data: [AUTOMATION], next_cursor: 'c2', has_more: true })(req, res); };
    expect((await transport().listAutomations(KEY, { limit: 1 })).next_cursor).toBe('c2');
    expect(c.got.map((g) => g.url)).toEqual(['/integrations/v1/events?limit=1', '/integrations/v1/automations?limit=1']);
  });

  it('a send answered 503 is asked once: the worker owns the retries, a Retry-After included', async () => {
    const c = capture(503, envelope('service_unavailable'), { 'retry-after': '0' });
    handler = c.handler;
    expect(await failure(transport().runAutomation(KEY, RUN))).toMatchObject({ code: 'service_unavailable', retryable: true, retryAfterSeconds: 0 });
    expect(c.got).toHaveLength(1);
  });

  it('a failed fetch keeps no trace of the request: not its cause, not the key', async () => {
    const boom = Object.assign(new TypeError(`fetch failed for Bearer ${KEY}`), { cause: { code: 'ECONNRESET' } });
    const err = await failure(createMagickVoiceFetchTransport({ baseUrl, timeoutMs: 1000, fetch: () => Promise.reject(boom) }).me(KEY));
    expect(err).toMatchObject({ code: 'connection_error', requestSent: null });
    expect(err.cause).toBeUndefined();
    expect(`${err.message}${err.stack ?? ''}${JSON.stringify(err)}`).not.toContain(KEY);
  });

  it('what the SDK will not ask for was never sent, and says nothing of the key', async () => {
    const err = await failure(transport().me('mvk_live_short'));
    expect(err).toMatchObject({ code: 'invalid_request', retryable: false, requestSent: false });
    expect(err.message).not.toContain('mvk_live_short');
    expect(await failure(transport().getAutomation(KEY, '..'))).toMatchObject({ code: 'invalid_request', requestSent: false });
    expect(seen).toEqual([]);
  });

  it('a list without its cursor is a last page, as before the SDK (MV96, MV158)', async () => {
    handler = reply(200, { data: [CONNECTION] });
    expect(await transport().listConnections(KEY)).toMatchObject({ data: [CONNECTION], next_cursor: null });
    handler = reply(200, { data: [WIRE_EVENT], next_cursor: 'evt_1' });
    expect((await transport().listEvents(KEY)).has_more).toBeUndefined();
  });
});

describe('what an automation does and how its run went (MV166, MV169)', () => {
  const STEP = {
    index: 0, step_id: 's1', kind: 'send', depth: 0, label: null, arm: null, conditional: false, channel: 'email',
    connection: { id: 'c1', name: 'Acme mail', address: 'hello@example.com', status: 'active' },
    template: { name: 'Details', status: 'approved' }, wait_seconds: null, reads: ['customer_email'],
  };
  const described = {
    ...AUTOMATION, source: 'agency_call', inputs: [{ name: 'customer_email', label: "Customer's email", steps: [0] }],
    steps: [STEP], ready: false, problems: [{ step: 0, code: 'unfilled_blank', blank: 'policy_number' }],
  };
  const get = async (body: unknown) => {
    handler = reply(200, body);
    return (await transport().getAutomation(KEY, 'auto_1')).data;
  };

  it('reads them as they are, words it does not know too, and leaves them out where MagickVoice does', async () => {
    expect(await get(described)).toEqual(described);
    expect(await get({ ...described, steps: [{ ...STEP, kind: 'call', channel: 'fax', later: 1 }] }))
      .toEqual({ ...described, steps: [{ ...STEP, kind: 'call', channel: 'fax' }] });
    expect(await get(AUTOMATION)).toEqual(AUTOMATION);
    expect((await get({ ...described, ready: null })).ready).toBeNull();
  });

  it('one that cannot be read is no description, never an unreadable automation', async () => {
    expect(await get({ ...described, steps: [{ index: 'first' }] })).toMatchObject({ id: 'auto_1', steps: null, inputs: described.inputs });
    expect(await get({ ...described, steps: Array.from({ length: 201 }, () => STEP) })).toMatchObject({ steps: null });
    expect(await get({ ...described, inputs: 'none', problems: 3, ready: 'yes', source: 7 }))
      .toMatchObject({ id: 'auto_1', inputs: null, problems: null, ready: null, source: null });
  });

  it('a list of problems with one entry that cannot be read is never "ready"; an absent or an empty one is (MV167)', async () => {
    const good = described.problems[0]!;
    const { problems: _none, ...silent } = { ...described, ready: true };
    const state = async (body: unknown) => summarizeAutomation(await get(body)).state;
    for (const problems of [[good, { step: 'first', code: 'x' }], [{}], 'none', {}, Array.from({ length: 201 }, () => good)]) {
      expect(await state({ ...silent, problems }), JSON.stringify(problems).slice(0, 80)).toBe('not_checked');
      expect(await state({ ...silent, ready: false, problems })).toBe('needs_attention');
    }
    expect(await state({ ...silent, problems: [good] })).toBe('needs_attention');
    expect([await state(silent), await state({ ...silent, problems: [] })]).toEqual(['ready', 'ready']);
  });

  it("a run's steps and wait, on the start, the read and the finished event; absent from an older one", async () => {
    const steps = [{ index: 0, step_id: 's1', kind: 'send', channel: 'email', status: 'waiting', error_code: null, blank: null, connection_name: 'Acme mail', template_name: null }];
    const progress = { steps, waiting_until: '2026-12-02T10:00:00.000Z' };
    handler = reply(202, { ...AUTOMATION_RUN, ...progress });
    expect((await transport().runAutomation(KEY, RUN)).data).toEqual({ ...AUTOMATION_RUN, ...progress });
    expect((await transport().getAutomationRun(KEY, 'mvrun_1')).data).toEqual({ ...AUTOMATION_RUN, ...progress });
    handler = reply(200, { ...AUTOMATION_RUN, steps: 'x', waiting_until: 'tomorrow' });
    expect((await transport().getAutomationRun(KEY, 'mvrun_1')).data).toEqual({ ...AUTOMATION_RUN, steps: null, waiting_until: null });
    const finished = { id: 'mvrun_1', automation_id: 'auto_1', status: 'succeeded', error: null, finished_at: '2026-11-30T10:00:00.000Z' };
    const event = (data: object) => ({ ...WIRE_EVENT, type: 'automation_run.finished', data });
    handler = reply(200, { data: [event({ ...finished, ...progress }), event(finished)], next_cursor: null, has_more: false });
    expect((await transport().listEvents(KEY)).data.map((e) => e.data)).toEqual([{ ...finished, ...progress }, finished]);
  });
});
