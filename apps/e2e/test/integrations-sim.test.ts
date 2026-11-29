/**
 * The simulator's MagickVoice v1 API (`src/sim/integrations.ts`) read by the server's own fetch
 * transport, the one the e2e stack runs with: a registered key's identity in MagickVoice's shape,
 * each scripted refusal as the code the transport raises, an unknown key 401, and every request
 * recorded by key prefix only; the messaging routes in MagickVoice's shapes and order: the reads,
 * the send's checks before and after the `Idempotency-Key` claim, a stored answer replayed, another
 * request under a key refused, each 422 reason, a 402 not stored, a message's status moved forward
 * only; each send recorded with its body and key, never the API key.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createMagickVoiceFetchTransport } from '../../server/src/agency/integrations/magickvoice-fetch-transport.js';
import type { IntegrationSendMessageRequest } from '../../server/src/agency/integrations/integration-transport.js';
import { INTEGRATIONS_API_PREFIX, IntegrationsApiSim, SIM_CAPABILITIES, SIM_REFUSALS, type SimRefusal } from '../src/sim/integrations.js';
import { SIM_DEFAULT_CONNECTION, simUuid, type SimTemplateInput } from '../src/sim/integrations-messaging.js';

const sim = new IntegrationsApiSim();
let server: http.Server;
let baseUrl: string;
const key = (hex: string) => `mvk_live_${hex.repeat(40 / hex.length)}`;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://sim.local');
      if (!url.pathname.startsWith(`${INTEGRATIONS_API_PREFIX}/`)) { res.writeHead(404); res.end(); return; }
      sim.handle({
        method: req.method ?? 'GET', path: url.pathname.slice(INTEGRATIONS_API_PREFIX.length), search: url.search,
        headers: req.headers, body: Buffer.concat(chunks).toString('utf8'),
      }, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}${INTEGRATIONS_API_PREFIX}`;
});
afterAll(async () => { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); });
beforeEach(() => sim.reset());

const transport = () => createMagickVoiceFetchTransport({ baseUrl, timeoutMs: 2000 });

describe('the simulated MagickVoice v1 API: /me', () => {
  it('answers a registered key\'s identity, as the fetch transport reads it', async () => {
    const k = key('ab');
    sim.register(k, { account: { id: 'acc_x', name: 'Collections North' }, scopes: ['messaging.send'] });
    const me = await transport().me(k);
    expect(me).toMatchObject({
      integration: { name: 'Agency link' }, account: { id: 'acc_x', name: 'Collections North' },
      key: { prefix: k.slice(0, 15) }, scopes: ['messaging.send'], capabilities: SIM_CAPABILITIES,
    });
    expect(Object.keys(me.capabilities)).toHaveLength(20);
    expect(sim.requests).toEqual([{ method: 'GET', path: '/integrations/v1/me', keyPrefix: k.slice(0, 15), status: 200 }]);
    expect(JSON.stringify(sim.requests)).not.toContain(k);
  });

  it.each(Object.keys(SIM_REFUSALS) as SimRefusal[])('answers the scripted refusal %s as MagickVoice does, on every route', async (refusal) => {
    const k = key('cd');
    sim.register(k, { refusal });
    const { status, code, message } = SIM_REFUSALS[refusal];
    await expect(transport().me(k)).rejects.toMatchObject({ code, status, message, requestId: 'req_sim_1' });
    await expect(transport().listConnections(k)).rejects.toMatchObject({ code, status });
  });

  it('refuses an unknown key 401 on every path, and an unknown path 404 to a known key', async () => {
    await expect(transport().me(key('ef'))).rejects.toMatchObject({ code: 'unauthenticated', status: 401, retryable: false });
    const bare = await fetch(`${baseUrl}/integrations/v1/nowhere`);
    expect(bare.status).toBe(401);
    const k = key('ab');
    sim.register(k, {});
    const res = await fetch(`${baseUrl}/integrations/v1/nowhere`, { headers: { authorization: `Bearer ${k}` } });
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe('not_found');
  });

  it('refuses to register a key that is not a MagickVoice key', () => {
    expect(() => sim.register('mvk_live_short', {})).toThrow(/40 lowercase hex/);
  });
});

const CONNECTION = SIM_DEFAULT_CONNECTION.id;
const REMINDER: SimTemplateInput = {
  name: 'payment_reminder',
  language: 'en',
  parameters: [{ variable: 'customer_name' }, { variable: 'amount' }],
};
const send = (k: string, over: Partial<IntegrationSendMessageRequest> = {}) =>
  transport().sendMessage(k, {
    idempotencyKey: 'run_1', connectionId: CONNECTION, to: '+919876543210',
    template: { name: 'payment_reminder', language: 'en', variables: { customer_name: 'Asha', amount: '1,250' } },
    ...over,
  });

describe('the simulated MagickVoice v1 API: messaging', () => {
  const k = key('12');
  beforeEach(() => sim.register(k, { templates: [REMINDER] }));

  it('lists the account\'s connections and templates, filtered and paged, and reads one of each', async () => {
    sim.addConnection(k, { id: simUuid('c0000000', 9), channel: 'whatsapp_personal', name: 'Personal' });
    sim.addTemplate(k, { name: 'welcome', language: 'hi' });
    const page = await transport().listConnections(k, { channel: 'whatsapp' });
    expect(page.data.map((c) => c.id)).toEqual([CONNECTION]);
    expect(page.next_cursor).toBeNull();
    const first = await transport().listConnections(k, { limit: 1 });
    const second = await transport().listConnections(k, { limit: 1, cursor: first.next_cursor! });
    expect([...first.data, ...second.data].map((c) => c.channel).sort()).toEqual(['whatsapp', 'whatsapp_personal']);
    expect(second.next_cursor).toBeNull();
    expect((await transport().getConnection(k, CONNECTION)).data.name).toBe('Collections WhatsApp');
    await expect(transport().getConnection(k, simUuid('c0000000', 77))).rejects.toMatchObject({ code: 'not_found', status: 404 });

    const hindi = await transport().listTemplates(k, { language: 'hi' });
    expect(hindi.data.map((t) => t.name)).toEqual(['welcome']);
    const reminder = (await transport().listTemplates(k, { language: 'en' })).data[0]!;
    expect(reminder.parameters.map((p) => p.variable)).toEqual(['customer_name', 'amount']);
    expect((await transport().getTemplate(k, reminder.id)).data.status).toBe('approved');
    // An unknown query parameter is MagickVoice's 400.
    const bad = await fetch(`${baseUrl}/integrations/v1/templates?colour=red`, { headers: { authorization: `Bearer ${k}` } });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error.details.fields).toEqual(['(body)']);
  });

  it('accepts a send as queued, records it with its body and key, and replays it for the same key', async () => {
    const sent = await send(k);
    expect(sent.replayed).toBe(false);
    expect(sent.data).toMatchObject({ connection_id: CONNECTION, to: '+919876543210', status: 'queued', template: { name: 'payment_reminder' } });
    const again = await send(k);
    expect(again).toMatchObject({ replayed: true, data: { id: sent.data.id } });
    expect(sim.sends).toEqual([
      expect.objectContaining({ idempotencyKey: 'run_1', to: '+919876543210', status: 201, messageId: sent.data.id, replayed: false }),
      expect.objectContaining({ idempotencyKey: 'run_1', status: 201, messageId: sent.data.id, replayed: true }),
    ]);
    expect(sim.sends[0]!.body).toEqual({
      connection_id: CONNECTION, to: '+919876543210',
      template: { name: 'payment_reminder', language: 'en', variables: { customer_name: 'Asha', amount: '1,250' } },
    });
    expect(JSON.stringify(sim.sends)).not.toContain(k);
    expect(sim.account(k).messages).toHaveLength(1);
  });

  it('refuses another request under a used key, and a send with no key or a bad body, without claiming the key', async () => {
    await send(k);
    await expect(send(k, { to: '+919876500000' })).rejects.toMatchObject({ code: 'idempotency_key_reused', status: 409, retryable: false });
    const noKey = await fetch(`${baseUrl}/integrations/v1/messages`, {
      method: 'POST', headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' },
      body: JSON.stringify({ connection_id: CONNECTION, to: '+919876543210', template: { name: 'payment_reminder', language: 'en' } }),
    });
    expect(noKey.status).toBe(400);
    expect((await noKey.json()).error.message).toMatch(/Idempotency-Key header is required/);
    expect(sim.sends.at(-1)).toMatchObject({ idempotencyKey: null, status: 400, code: 'invalid_request' });
    // The body's shape is checked before the key: a bad `to` is a 400 naming the field, never stored.
    await expect(send(k, { idempotencyKey: 'run_2', to: '98765' })).rejects.toMatchObject({ code: 'invalid_request', status: 400 });
    await expect(send(k, { idempotencyKey: 'run_2', to: '+919876511111' })).resolves.toMatchObject({ replayed: false });
  });

  it('refuses in MagickVoice\'s order, each 422 with its reason and the keys it names, stored under the key', async () => {
    sim.addConnection(k, { id: simUuid('c0000000', 3), status: 'inactive' });
    sim.addTemplate(k, { name: 'festive_offer', status: 'pending' });
    sim.addTemplate(k, { name: 'order_update', parameters: [{ variable: null, component: 'header' }, { variable: '1' }] });
    await expect(send(k, { idempotencyKey: 'a', connectionId: simUuid('c0000000', 99) })).rejects.toMatchObject({ code: 'not_found', status: 404 });
    await expect(send(k, { idempotencyKey: 'b', connectionId: simUuid('c0000000', 3) })).rejects.toMatchObject({ validationReason: 'connection_inactive' });
    await expect(send(k, { idempotencyKey: 'c', template: { name: 'nope', language: 'en', variables: {} } })).rejects.toMatchObject({ validationReason: 'template_not_found' });
    await expect(send(k, { idempotencyKey: 'd', template: { name: 'festive_offer', language: 'en', variables: {} } })).rejects.toMatchObject({ validationReason: 'template_not_approved' });
    await expect(send(k, { idempotencyKey: 'e', template: { name: 'order_update', language: 'en', variables: { 1: 'x' } } })).rejects.toMatchObject({ validationReason: 'components_required' });
    await expect(send(k, { idempotencyKey: 'f', template: { name: 'payment_reminder', language: 'en', variables: { customer_name: 'Asha' } } }))
      .rejects.toMatchObject({ code: 'validation_failed', status: 422, validationReason: 'missing_variables', variables: ['amount'] });
    await expect(send(k, { idempotencyKey: 'g', template: { name: 'payment_reminder', language: 'en', variables: { customer_name: 'A', amount: '1', extra: 'x' } } }))
      .rejects.toMatchObject({ validationReason: 'unknown_variables', variables: ['extra'] });
    // A stored 422 is replayed for its key, even once the template would now pass.
    sim.addTemplate(k, { name: 'nope' });
    await expect(send(k, { idempotencyKey: 'c', template: { name: 'nope', language: 'en', variables: {} } })).rejects.toMatchObject({ validationReason: 'template_not_found' });
    expect(sim.sends.at(-1)).toMatchObject({ idempotencyKey: 'c', status: 422, reason: 'template_not_found', replayed: true });
  });

  it('refuses a channel switched off and a key without the scope', async () => {
    const off = key('34');
    sim.register(off, { templates: [REMINDER], capabilities: { 'messaging.whatsapp': false } });
    await expect(send(off)).rejects.toMatchObject({ code: 'capability_disabled', status: 403 });
    const readOnly = key('56');
    sim.register(readOnly, { templates: [REMINDER], scopes: ['messaging.read'] });
    await expect(send(readOnly)).rejects.toMatchObject({ code: 'permission_denied', status: 403 });
    const sendOnly = key('78');
    sim.register(sendOnly, { scopes: ['messaging.send'] });
    await expect(transport().listTemplates(sendOnly)).rejects.toMatchObject({ code: 'permission_denied', status: 403 });
  });

  it('answers a scripted failure for one send: a 429 with how long to wait and a 5xx not stored, a provider refusal stored', async () => {
    sim.account(k).failNextSend('rate_limited');
    const limited = await fetch(`${baseUrl}/integrations/v1/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json', 'idempotency-key': 'run_1' },
      body: JSON.stringify({ connection_id: CONNECTION, to: '+919876543210', template: { name: REMINDER.name, language: 'en', variables: { customer_name: 'Asha', amount: '1,250' } } }),
    });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('30');
    expect(((await limited.json()) as { error: { code: string; details: unknown } }).error).toMatchObject({ code: 'rate_limited', details: { retry_after_seconds: 30 } });
    // Not stored: the same key sends.
    sim.account(k).failNextSend('service_unavailable');
    await expect(send(k)).rejects.toMatchObject({ code: 'service_unavailable', status: 503 });
    await expect(send(k)).resolves.toMatchObject({ replayed: false, data: { status: 'queued' } });
    // A provider's refusal is stored under its key, and replayed.
    sim.account(k).failNextSend('rejected_by_provider');
    await expect(send(k, { idempotencyKey: 'run_2' })).rejects.toMatchObject({ code: 'validation_failed', status: 422 });
    await expect(send(k, { idempotencyKey: 'run_2' })).rejects.toMatchObject({ code: 'validation_failed', status: 422 });
    expect(sim.sends.filter((s) => s.idempotencyKey === 'run_2').map((s) => [s.reason, s.replayed])).toEqual([['rejected_by_provider', false], ['rejected_by_provider', true]]);
  });

  it('a key refused as rate limited says how long to wait on every path', async () => {
    const limited = key('9a');
    sim.register(limited, { refusal: 'rate_limited' });
    const res = await fetch(`${baseUrl}/integrations/v1/me`, { headers: { authorization: `Bearer ${limited}` } });
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('30');
    expect(((await res.json()) as { error: { details: unknown } }).error.details).toEqual({ retry_after_seconds: 30 });
  });

  it('answers 402 without storing it, so the same key sends once credits are there', async () => {
    sim.account(k).credits = 0;
    await expect(send(k)).rejects.toMatchObject({ code: 'insufficient_credits', status: 402 });
    sim.account(k).credits = 1;
    await expect(send(k)).resolves.toMatchObject({ replayed: false, data: { status: 'queued' } });
    expect(sim.account(k).credits).toBe(0);
  });

  it('moves a message forward only, and the read answers its status now', async () => {
    const { data } = await send(k);
    expect(sim.setMessageStatus(data.id, 'delivered')).toMatchObject({ status: 'delivered' });
    const read = await transport().retrieveMessage(k, data.id);
    expect(read.data).toMatchObject({ id: data.id, status: 'delivered' });
    expect(read.data.sent_at).not.toBeNull();
    expect(read.data.delivered_at).not.toBeNull();
    expect(() => sim.setMessageStatus(data.id, 'sent')).toThrow(/cannot move/);
    expect(() => sim.setMessageStatus(data.id, 'failed')).toThrow(/cannot become failed/);
    sim.setMessageStatus(data.id, 'read');
    expect((await transport().retrieveMessage(k, data.id)).data.status).toBe('read');
    // Another account cannot read it.
    const other = key('9a');
    sim.register(other, {});
    await expect(transport().retrieveMessage(other, data.id)).rejects.toMatchObject({ code: 'not_found', status: 404 });
  });

  it('fails a queued message with its code', async () => {
    const { data } = await send(k);
    sim.setMessageStatus(data.id, 'failed', 'recipient_unavailable');
    expect((await transport().retrieveMessage(k, data.id)).data).toMatchObject({ status: 'failed', failure: { code: 'recipient_unavailable' } });
  });
});
