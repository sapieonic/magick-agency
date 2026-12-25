/**
 * The simulator's automations, runs and events (`src/sim/integrations.ts`,
 * `src/sim/integrations-events.ts`) read by the server's own fetch transport, and its signed
 * deliveries checked by the server's own verifier (`verifyWebhook`): the signer against the
 * verifier's pinned vector, a delivery as a receiver gets it verified, a tampered body and a wrong
 * secret refused as `mismatch`, a replay the same bytes and headers; the automations list and one
 * automation, a run started under an Idempotency-Key (replayed, reused, unknown, not active), a run
 * finished and its `automation_run.finished`, a message's event read by the envelope's reader, and
 * the events list's stable cursor.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createMagickVoiceFetchTransport,
  parseIntegrationEvent,
  verifyWebhook,
} from '../../server/src/agency/integrations/magickvoice-fetch-transport.js';
import { IntegrationWebhookSignatureError } from '../../server/src/agency/integrations/integration-transport.js';
import { INTEGRATIONS_API_PREFIX, IntegrationsApiSim } from '../src/sim/integrations.js';
import { SIM_DEFAULT_CONNECTION } from '../src/sim/integrations-messaging.js';
import { simSignature } from '../src/sim/integrations-events.js';

const sim = new IntegrationsApiSim();
const SECRET = 'whsec_e2e_0123456789abcdef0123';
const key = (hex: string) => `mvk_live_${hex.repeat(40 / hex.length)}`;
const SCOPES = ['messaging.send', 'messaging.read', 'automations.read', 'automations.trigger', 'events.read'];

let api: http.Server;
let baseUrl: string;
/** A receiver that keeps each POST's raw bytes and headers, and answers 200. */
let receiver: http.Server;
let receiverUrl: string;
const received: Array<{ rawBody: string; headers: http.IncomingHttpHeaders }> = [];

const listen = async (server: http.Server): Promise<string> => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const close = async (server: http.Server) => { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); };

beforeAll(async () => {
  api = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://sim.local');
      sim.handle({
        method: req.method ?? 'GET', path: url.pathname.slice(INTEGRATIONS_API_PREFIX.length), search: url.search,
        headers: req.headers, body: Buffer.concat(chunks).toString('utf8'),
      }, res);
    });
  });
  baseUrl = `${await listen(api)}${INTEGRATIONS_API_PREFIX}`;
  receiver = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      received.push({ rawBody: Buffer.concat(chunks).toString('utf8'), headers: req.headers });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"received":true}');
    });
  });
  receiverUrl = `${await listen(receiver)}/api/v1/webhooks/magickvoice/0b7e1f2a-1c3d-4e5f-8a9b-0c1d2e3f4a5b`;
});
afterAll(async () => { await close(api); await close(receiver); });
beforeEach(() => { sim.reset(); received.length = 0; });

const transport = () => createMagickVoiceFetchTransport({ baseUrl, timeoutMs: 2000 });

function reasonOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof IntegrationWebhookSignatureError) return err.reason;
    throw err;
  }
  return 'verified';
}

const RUN_REQUEST = {
  idempotencyKey: 'run_00000000-0000-4000-8000-000000000001', automationId: 'auto_1', eventName: 'call.dispositioned',
  variables: { customer: 'Anil' }, data: { campaign_id: 'c1', outcome: 'interested' },
};

describe('the simulator\'s signer, against the server\'s verifier', () => {
  it('signs the verifier\'s pinned vector byte for byte', () => {
    // apps/server/test/unit/agency/integrations/integration-webhook-verify.test.ts pins this signature.
    expect(simSignature('{"id":"evt_1"}', 'whsec_test_0123456789abcdef0123', 1_764_496_800))
      .toBe('t=1764496800,v1=4844889c647d4c2209975b92e426874963ac0478d7750c37aacfb3b0f2050499');
  });

  it('a delivery verifies as the receiver gets it; a tampered body and a wrong secret are a mismatch; a replay is the same bytes', async () => {
    const k = key('ab');
    sim.register(k, { account: { id: 'acc_x', name: 'X' }, scopes: SCOPES, automations: [{ id: 'auto_1', name: 'Follow up' }] });
    sim.setWebhook(k, { url: receiverUrl, secret: SECRET });
    const started = await transport().runAutomation(k, RUN_REQUEST);
    const { event } = sim.finishRun(started.data.id, 'succeeded');

    const signed = await sim.deliver(event.id);
    expect(signed).toMatchObject({ seq: 1, kind: 'signed', status: 200, eventId: event.id, eventType: 'automation_run.finished' });
    const got = received[0]!;
    expect(got.headers['x-magick-delivery-id']).toBe(signed.deliveryId);
    expect(verifyWebhook(got.rawBody, got.headers, SECRET)).toMatchObject({
      id: event.id, kind: 'automation_run', account_id: 'acc_x', idempotency_key: RUN_REQUEST.idempotencyKey,
      data: { id: started.data.id, automation_id: 'auto_1', status: 'succeeded', error: null },
    });
    // MagickVoice's data: { id, automation_id, status, error, finished_at, event_name }, error null when it succeeded.
    expect(Object.keys(JSON.parse(got.rawBody).data).sort()).toEqual(['automation_id', 'error', 'event_name', 'finished_at', 'id', 'status']);
    expect(JSON.parse(got.rawBody).data.error).toBeNull();
    expect(JSON.parse(got.rawBody).data.event_name).toBe('call.dispositioned');

    await sim.deliver(event.id, 'body');
    expect(reasonOf(() => verifyWebhook(received[1]!.rawBody, received[1]!.headers, SECRET))).toBe('mismatch');
    await sim.deliver(event.id, 'wrong_secret');
    expect(reasonOf(() => verifyWebhook(received[2]!.rawBody, received[2]!.headers, SECRET))).toBe('mismatch');

    const replay = await sim.replay(1);
    expect(replay).toMatchObject({ seq: 4, kind: 'replay', deliveryId: signed.deliveryId, status: 200 });
    expect(received[3]!.rawBody).toBe(got.rawBody);
    for (const h of ['x-magick-timestamp', 'x-magick-signature', 'x-magick-delivery-id']) expect(received[3]!.headers[h]).toBe(got.headers[h]);
    expect(sim.deliveries.map((d) => d.kind)).toEqual(['signed', 'body', 'wrong_secret', 'replay']);
  });

  it('a message\'s event is the whole v1 Message plus message_id, carries its key, and the reader drops the number', async () => {
    const k = key('cd');
    sim.register(k, { account: { id: 'acc_m', name: 'M' }, templates: [{ name: 'hello', parameters: [] }] });
    const sent = await transport().sendMessage(k, {
      idempotencyKey: 'run_m1', connectionId: SIM_DEFAULT_CONNECTION.id, to: '+919800000099',
      template: { name: 'hello', language: 'en', variables: {} },
    });
    const { event } = sim.setMessageStatus(sent.data.id, 'delivered');
    expect(event).toMatchObject({ type: 'message.delivered', version: 1, account_id: 'acc_m', idempotency_key: 'run_m1' });
    // The message as GET /messages/{id} answers it, plus message_id.
    const asRead = (await transport().getMessage(k, sent.data.id)).data;
    expect(event!.data).toEqual({ ...asRead, message_id: sent.data.id });
    expect(event!.data).toMatchObject({ to: '+919800000099', status: 'delivered', failure: null, type: 'template', channel: 'whatsapp' });
    expect(parseIntegrationEvent(JSON.parse(JSON.stringify(event)))).toEqual({
      id: event!.id, kind: 'message', type: 'message.delivered', version: 1, occurred_at: event!.occurred_at,
      account_id: 'acc_m', idempotency_key: 'run_m1', data: { message_id: sent.data.id, failure: null },
    });
  });

  it('refuses to deliver without a webhook', async () => {
    const k = key('ef');
    sim.register(k, { scopes: SCOPES, automations: [{ id: 'auto_1', name: 'A' }] });
    const run = await transport().runAutomation(k, RUN_REQUEST);
    const { event } = sim.finishRun(run.data.id, 'failed');
    await expect(sim.deliver(event.id)).rejects.toThrow(/no webhook/);
  });

  it('a run that did not succeed always carries one of MagickVoice\'s six codes: unless said, cancelled when cancelled, engine_error when failed', async () => {
    const k = key('a1');
    sim.register(k, { scopes: SCOPES, automations: [{ id: 'auto_1', name: 'A' }] });
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push((await transport().runAutomation(k, { ...RUN_REQUEST, idempotencyKey: `run_e${i}` })).data.id);
    expect(sim.finishRun(ids[0]!, 'cancelled').event.data).toMatchObject({
      status: 'cancelled', error: { code: 'cancelled', message: 'A person stopped this run.' },
    });
    expect(sim.finishRun(ids[3]!, 'failed').event.data).toMatchObject({
      status: 'failed', error: { code: 'engine_error', message: 'The run could not continue. Quote the run id if you contact support.' },
    });
    expect(sim.finishRun(ids[1]!, 'failed', { code: 'automation_deleted' }).run.error).toEqual({
      code: 'automation_deleted', message: 'The automation was deleted before this run finished.',
    });
    expect(() => sim.finishRun(ids[2]!, 'failed', { code: 'step_failed', message: 'x' })).toThrow(/one of conditions_not_met/);
  });
});

describe('the simulated automations and runs, as the fetch transport reads them', () => {
  it('lists the automations newest first, page by page, none as null, and answers one; an unknown one 404', async () => {
    const k = key('ab');
    sim.register(k, {
      scopes: SCOPES,
      automations: [
        { id: 'auto_1', name: 'Follow up', event_names: ['call.dispositioned'], sample_payload: { variables: { customer: 'x' } }, updated_at: '2026-11-20T10:00:00.000Z', created_at: '2026-11-20T10:00:00.000Z' },
        { id: 'auto_2', name: 'Old flow', status: 'paused', event_names: [], sample_payload: {}, updated_at: '2026-11-10T10:00:00.000Z', created_at: '2026-11-10T10:00:00.000Z' },
      ],
    });
    const first = await transport().listAutomations(k, { limit: 1 });
    expect(first).toMatchObject({ data: [{ id: 'auto_1', status: 'active', event_names: ['call.dispositioned'] }], has_more: true });
    const second = await transport().listAutomations(k, { limit: 1, cursor: first.next_cursor! });
    expect(second).toMatchObject({ data: [{ id: 'auto_2', status: 'paused', event_names: null, sample_payload: null }], has_more: false, next_cursor: null });
    // Newest made first, whatever order they were added in; 25 a page unless asked.
    sim.addAutomation(k, { id: 'auto_3', name: 'Newest', created_at: '2026-11-25T10:00:00.000Z' });
    for (let i = 0; i < 25; i++) sim.addAutomation(k, { id: `auto_old_${String(i).padStart(2, '0')}`, name: 'Older', created_at: '2026-01-01T00:00:00.000Z' });
    const page = await transport().listAutomations(k);
    expect(page.data).toHaveLength(25);
    expect(page.data.slice(0, 3).map((a) => a.id)).toEqual(['auto_3', 'auto_1', 'auto_2']);
    expect(page.has_more).toBe(true);
    expect(() => sim.addAutomation(k, { id: 'auto_draft', name: 'Draft', status: 'draft' as never })).toThrow(/active or paused/);
    expect((await transport().getAutomation(k, 'auto_2')).data.name).toBe('Old flow');
    await expect(transport().getAutomation(k, 'auto_9')).rejects.toMatchObject({ code: 'not_found', status: 404 });
  });

  it('a described automation: only `source` on the list, what it does on its own read, its run’s steps as they went and on its event', async () => {
    const k = key('d1');
    sim.register(k, {
      scopes: SCOPES,
      automations: [{
        id: 'auto_d', name: 'Follow up', source: 'agency_call', ready: false,
        inputs: [{ name: 'customer_number', label: 'Customer’s number', steps: [0] }],
        steps: [
          { kind: 'send', channel: 'whatsapp_personal', connection: { id: 'conn_1', name: 'Sales phone', address: null, status: 'inactive' }, reads: ['customer_number'] },
          { kind: 'wait', wait_seconds: 3600 },
          { kind: 'send', channel: 'email' },
        ],
        problems: [{ step: 0, code: 'connection_inactive' }],
      }, { id: 'auto_old', name: 'Old' }],
    });
    const listed = (await transport().listAutomations(k)).data;
    expect(listed.map((a) => [a.id, a.source])).toEqual([['auto_old', undefined], ['auto_d', 'agency_call']]);
    for (const a of listed) for (const field of ['inputs', 'steps', 'ready', 'problems']) expect(a).not.toHaveProperty(field);
    const read = (await transport().getAutomation(k, 'auto_d')).data;
    expect(read).toMatchObject({ ready: false, problems: [{ step: 0, code: 'connection_inactive' }], inputs: [{ name: 'customer_number', steps: [0] }] });
    expect(read.steps!.map((s) => [s.index, s.kind, s.channel, s.wait_seconds])).toEqual([[0, 'send', 'whatsapp_personal', null], [1, 'wait', null, 3600], [2, 'send', 'email', null]]);
    // Linked again: MagickVoice says so on the next read, and nothing else moved.
    sim.editAutomation(k, 'auto_d', { ready: true, problems: [] });
    expect((await transport().getAutomation(k, 'auto_d')).data).toMatchObject({ ready: true, problems: [], source: 'agency_call' });

    const run = (await transport().runAutomation(k, { ...RUN_REQUEST, automationId: 'auto_d', eventName: 'call.finished' })).data;
    expect(run.steps!.map((s) => [s.index, s.status, s.connection_name])).toEqual([[0, 'pending', 'Sales phone'], [2, 'pending', null]]);
    sim.reportRunSteps(run.id, [{ index: 0, status: 'sent' }, { index: 2, status: 'waiting' }], '2026-12-26T09:30:00.000Z');
    expect((await transport().getAutomationRun(k, run.id)).data).toMatchObject({ status: 'running', waiting_until: '2026-12-26T09:30:00.000Z', steps: [{ status: 'sent' }, { status: 'waiting' }] });
    const { event } = sim.finishRun(run.id, 'succeeded', undefined, [{ index: 2, status: 'failed', error_code: 'recipient_missing' }]);
    expect(event.data).toMatchObject({ status: 'succeeded', waiting_until: null, steps: [{ index: 0, status: 'sent' }, { index: 2, status: 'failed', error_code: 'recipient_missing' }] });
    expect(parseIntegrationEvent(JSON.parse(JSON.stringify(event)))).toMatchObject({ data: { steps: [{ status: 'sent' }, { status: 'failed' }] } });
    expect(() => sim.reportRunSteps(run.id, [])).toThrow(/already finished/);

    // One not described answers as an older MagickVoice, its runs and their events too.
    const old = (await transport().runAutomation(k, { ...RUN_REQUEST, automationId: 'auto_old', idempotencyKey: 'run_old' })).data;
    expect(old).not.toHaveProperty('steps');
    expect(() => sim.reportRunSteps(old.id, [{ index: 0, status: 'sent' }])).toThrow(/no step 0/);
    expect(sim.finishRun(old.id, 'succeeded').event.data).not.toHaveProperty('steps');
  });

  it('pages by when each was made: an automation edited between pages keeps its place, none skipped or served twice', async () => {
    const k = key('a7');
    sim.register(k, {
      scopes: SCOPES,
      automations: [
        { id: 'auto_a', name: 'A', created_at: '2026-11-01T10:00:00.000Z', updated_at: '2026-11-01T10:00:00.000Z' },
        { id: 'auto_b', name: 'B', created_at: '2026-11-02T10:00:00.000Z', updated_at: '2026-11-02T10:00:00.000Z' },
        { id: 'auto_c', name: 'C', created_at: '2026-11-03T10:00:00.000Z', updated_at: '2026-11-03T10:00:00.000Z' },
      ],
    });
    const first = await transport().listAutomations(k, { limit: 1 });
    expect(first.data.map((a) => a.id)).toEqual(['auto_c']);
    // The oldest is edited: newest by updated_at now, but its place is by when it was made.
    sim.editAutomation(k, 'auto_a', { name: 'A, renamed', updated_at: '2026-11-30T10:00:00.000Z' });
    const rest = await transport().listAutomations(k, { limit: 5, cursor: first.next_cursor! });
    expect(rest.data.map((a) => [a.id, a.name])).toEqual([['auto_b', 'B'], ['auto_a', 'A, renamed']]);
    expect(rest.data[1]).not.toHaveProperty('created_at');
  });

  it('GET /events: a blank limit is unset (100 a page); one not a whole number from 1 to 100 is a 400', async () => {
    const k = key('a8');
    sim.register(k, { scopes: SCOPES });
    const get = (limit: string) => fetch(`${baseUrl}/integrations/v1/events?limit=${limit}`, { headers: { authorization: `Bearer ${k}` } });
    const blank = await get('');
    expect(blank.status).toBe(200);
    expect(await blank.json()).toMatchObject({ data: [], has_more: false });
    for (const bad of ['abc', '0', '101', '2.5']) expect((await get(bad)).status, bad).toBe(400);
  });

  it('needs the scopes: automations.read to list, automations.trigger to start, events.read for events', async () => {
    const k = key('cd');
    sim.register(k, { scopes: ['messaging.send'], automations: [{ id: 'auto_1', name: 'A' }] });
    await expect(transport().listAutomations(k)).rejects.toMatchObject({ code: 'permission_denied', status: 403 });
    await expect(transport().runAutomation(k, RUN_REQUEST)).rejects.toMatchObject({ code: 'permission_denied' });
    await expect(transport().listEvents(k)).rejects.toMatchObject({ code: 'permission_denied' });
    expect(sim.runStarts).toEqual([]);
  });

  it('needs the automations capability for the automations\' reads and a start, not for the events list', async () => {
    const k = key('ef');
    sim.register(k, { scopes: SCOPES, capabilities: { automations: false }, automations: [{ id: 'auto_1', name: 'A' }] });
    const off = { code: 'capability_disabled', status: 403 };
    await expect(transport().listAutomations(k)).rejects.toMatchObject(off);
    await expect(transport().getAutomation(k, 'auto_1')).rejects.toMatchObject(off);
    await expect(transport().getAutomationRun(k, 'run_sim_1')).rejects.toMatchObject(off);
    await expect(transport().runAutomation(k, RUN_REQUEST)).rejects.toMatchObject(off);
    await expect(transport().listEvents(k)).resolves.toMatchObject({ data: [] });
    // Still not found first: an unknown automation is 404, capability or not.
    await expect(transport().runAutomation(k, { ...RUN_REQUEST, idempotencyKey: 'run_c2', automationId: 'auto_9' })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('checks a start\'s body as MagickVoice does: 400 naming each field, never claiming the key', async () => {
    const k = key('a2');
    sim.register(k, { scopes: SCOPES, automations: [{ id: 'auto_1', name: 'A' }] });
    const refused = async (body: { eventName?: string; variables?: Record<string, string>; data?: Record<string, unknown> }, field: string) => {
      const err = await transport().runAutomation(k, { ...RUN_REQUEST, ...body }).then(() => null, (e: unknown) => e);
      expect(err, field).toMatchObject({ code: 'invalid_request', status: 400 });
      expect(sim.runStarts.at(-1)!.status, field).toBe(400);
    };
    await refused({ eventName: 'call outcome' }, 'event_name');
    await refused({ eventName: 'e'.repeat(129) }, 'event_name');
    await refused({ variables: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`v${i}`, 'x'])) }, 'variables');
    await refused({ variables: { 'header.name': 'x' } }, 'variables.header.name');
    await refused({ variables: { long: 'x'.repeat(2001) } }, 'variables.long');
    await refused({ data: { blob: 'x'.repeat(16 * 1024) } }, 'data');
    // At the bounds it is taken.
    const ok = await transport().runAutomation(k, {
      ...RUN_REQUEST, eventName: 'call.outcome:v1-x', data: { blob: 'x'.repeat(16 * 1024 - 20) },
      variables: Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`v_${i}`, 'x'.repeat(2000)])),
    });
    expect(ok.data.status).toBe('queued');
  });

  it('a start whose event name the automation does not list is recorded and ends cancelled, event_not_accepted, with its finish', async () => {
    const k = key('a3');
    sim.register(k, { scopes: SCOPES, automations: [{ id: 'auto_1', name: 'A', event_names: ['call.dispositioned'] }, { id: 'auto_2', name: 'Any' }] });
    const run = await transport().runAutomation(k, { ...RUN_REQUEST, eventName: 'campaign.paused' });
    expect(run.data).toMatchObject({
      status: 'cancelled', finished_at: expect.any(String),
      error: { code: 'event_not_accepted', message: 'The automation does not listen for this event name, so it did nothing.' },
    });
    const finished = sim.events().filter((e) => e.type === 'automation_run.finished');
    expect(finished).toHaveLength(1);
    expect(finished[0]!.data).toMatchObject({ id: run.data.id, status: 'cancelled', error: { code: 'event_not_accepted' }, event_name: 'campaign.paused' });
    // A listed name, or an automation with no names, runs.
    expect((await transport().runAutomation(k, { ...RUN_REQUEST, idempotencyKey: 'run_n2' })).data.status).toBe('queued');
    expect((await transport().runAutomation(k, { ...RUN_REQUEST, idempotencyKey: 'run_n3', automationId: 'auto_2', eventName: 'anything' })).data.status).toBe('queued');
  });

  it('starts a run under its Idempotency-Key: 202 queued; the same request replayed; another under the key 409', async () => {
    const k = key('ab');
    sim.register(k, { scopes: SCOPES, automations: [{ id: 'auto_1', name: 'Follow up' }] });
    const run = await transport().runAutomation(k, RUN_REQUEST);
    expect(run).toMatchObject({ replayed: false, data: { automation_id: 'auto_1', status: 'queued', finished_at: null } });
    const again = await transport().runAutomation(k, RUN_REQUEST);
    expect(again).toMatchObject({ replayed: true, data: { id: run.data.id } });
    await expect(transport().runAutomation(k, { ...RUN_REQUEST, variables: { customer: 'Bina' } }))
      .rejects.toMatchObject({ code: 'idempotency_key_reused', status: 409 });
    expect(sim.runStarts.map((r) => [r.status, r.replayed, r.runId])).toEqual([
      [202, false, run.data.id], [202, true, run.data.id], [409, false, null],
    ]);
    expect(sim.runStarts[0]).toMatchObject({
      idempotencyKey: RUN_REQUEST.idempotencyKey,
      body: { event_name: 'call.dispositioned', variables: { customer: 'Anil' }, data: { campaign_id: 'c1', outcome: 'interested' } },
    });
    expect((await transport().getAutomationRun(k, run.data.id)).data.status).toBe('queued');
    sim.finishRun(run.data.id, 'failed', { code: 'engine_error', message: 'A step failed.' });
    expect((await transport().getAutomationRun(k, run.data.id)).data).toMatchObject({ status: 'failed', error: { code: 'engine_error' } });
    expect(() => sim.finishRun(run.data.id, 'succeeded')).toThrow(/already finished/);
  });

  it('refuses an unknown automation 404 and a paused one 422 automation_paused, each stored for its key', async () => {
    const k = key('ab');
    sim.register(k, { scopes: SCOPES, automations: [{ id: 'auto_2', name: 'Old', status: 'paused' }] });
    await expect(transport().runAutomation(k, RUN_REQUEST)).rejects.toMatchObject({ code: 'not_found', status: 404 });
    const paused = { ...RUN_REQUEST, idempotencyKey: 'run_2', automationId: 'auto_2' };
    const want = { code: 'validation_failed', status: 422, validationReason: 'automation_paused' };
    await expect(transport().runAutomation(k, paused)).rejects.toMatchObject(want);
    await expect(transport().runAutomation(k, paused)).rejects.toMatchObject(want);
    expect(sim.runStarts.map((r) => [r.status, r.replayed])).toEqual([[404, false], [422, false], [422, true]]);
  });
});

describe('the simulated events list', () => {
  it('pages the account\'s events oldest first on a stable cursor, kept on an empty last page; only a malformed cursor 400', async () => {
    const k = key('ab');
    const other = key('cd');
    sim.register(k, { account: { id: 'acc_a', name: 'A' }, scopes: SCOPES, automations: [{ id: 'auto_1', name: 'A' }] });
    sim.register(other, { account: { id: 'acc_b', name: 'B' }, scopes: SCOPES, automations: [{ id: 'auto_1', name: 'B' }] });
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const run = await transport().runAutomation(k, { ...RUN_REQUEST, idempotencyKey: `run_${i}` });
      ids.push(sim.finishRun(run.data.id, 'succeeded').event.id);
    }
    const theirs = await transport().runAutomation(other, RUN_REQUEST);
    sim.finishRun(theirs.data.id, 'cancelled');

    const page1 = await transport().listEvents(k, { limit: 2 });
    expect(page1.data.map((e) => e.id)).toEqual(ids.slice(0, 2));
    expect(page1).toMatchObject({ has_more: true, next_cursor: ids[1], unreadable: [] });
    const page2 = await transport().listEvents(k, { after: page1.next_cursor!, limit: 2 });
    expect(page2.data.map((e) => e.id)).toEqual([ids[2]]);
    expect(page2).toMatchObject({ has_more: false, next_cursor: ids[2] });
    const empty = await transport().listEvents(k, { after: page2.next_cursor!, limit: 2 });
    expect(empty).toMatchObject({ data: [], has_more: false, next_cursor: ids[2] });
    await expect(transport().listEvents(k, { after: 'evt_gone' })).rejects.toMatchObject({ code: 'invalid_request', status: 400 });
    // 100 a page unless asked.
    for (let i = 3; i < 104; i++) {
      const run = await transport().runAutomation(k, { ...RUN_REQUEST, idempotencyKey: `run_${i}` });
      ids.push(sim.finishRun(run.data.id, 'succeeded').event.id);
    }
    const full = await transport().listEvents(k);
    expect(full.data).toHaveLength(100);
    expect(full.has_more).toBe(true);
  });

  it('an old cursor whose event MagickVoice no longer keeps serves the events after it, never a 400', async () => {
    const k = key('a4');
    sim.register(k, { scopes: SCOPES, automations: [{ id: 'auto_1', name: 'A' }] });
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const run = await transport().runAutomation(k, { ...RUN_REQUEST, idempotencyKey: `run_o${i}` });
      ids.push(sim.finishRun(run.data.id, 'succeeded').event.id);
    }
    sim.forgetEvents(k, 2);
    const page = await transport().listEvents(k, { after: ids[0]! });
    expect(page.data.map((e) => e.id)).toEqual(ids.slice(2));
    expect(page).toMatchObject({ has_more: false, next_cursor: ids[3] });
  });
});
