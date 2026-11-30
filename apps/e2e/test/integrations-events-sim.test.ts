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

  it('a message\'s event names it by data.message_id, carries its key, and the reader drops the number', async () => {
    const k = key('cd');
    sim.register(k, { account: { id: 'acc_m', name: 'M' }, templates: [{ name: 'hello', parameters: [] }] });
    const sent = await transport().sendMessage(k, {
      idempotencyKey: 'run_m1', connectionId: SIM_DEFAULT_CONNECTION.id, to: '+919800000099',
      template: { name: 'hello', language: 'en', variables: {} },
    });
    const { event } = sim.setMessageStatus(sent.data.id, 'delivered');
    expect(event).toMatchObject({ type: 'message.delivered', version: 1, account_id: 'acc_m', idempotency_key: 'run_m1' });
    // The agreed shape, and nothing of the message besides it.
    expect(event!.data).toEqual({ message_id: sent.data.id, to: '+919800000099', status: 'delivered', failure: null });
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
});

describe('the simulated automations and runs, as the fetch transport reads them', () => {
  it('lists the automations page by page and answers one; an unknown one 404', async () => {
    const k = key('ab');
    sim.register(k, {
      scopes: SCOPES,
      automations: [
        { id: 'auto_1', name: 'Follow up', event_names: ['call.dispositioned'], sample_payload: { variables: { customer: 'x' } } },
        { id: 'auto_2', name: 'Old flow', status: 'paused' },
      ],
    });
    const first = await transport().listAutomations(k, { limit: 1 });
    expect(first).toMatchObject({ data: [{ id: 'auto_1', status: 'active', event_names: ['call.dispositioned'] }], has_more: true });
    const second = await transport().listAutomations(k, { limit: 1, cursor: first.next_cursor! });
    expect(second).toMatchObject({ data: [{ id: 'auto_2', status: 'paused' }], has_more: false, next_cursor: null });
    expect((await transport().getAutomation(k, 'auto_2')).data.name).toBe('Old flow');
    await expect(transport().getAutomation(k, 'auto_9')).rejects.toMatchObject({ code: 'not_found', status: 404 });
  });

  it('needs the scopes: automations.read to list, automations.trigger to start, events.read for events', async () => {
    const k = key('cd');
    sim.register(k, { scopes: ['messaging.send'], automations: [{ id: 'auto_1', name: 'A' }] });
    await expect(transport().listAutomations(k)).rejects.toMatchObject({ code: 'permission_denied', status: 403 });
    await expect(transport().runAutomation(k, RUN_REQUEST)).rejects.toMatchObject({ code: 'permission_denied' });
    await expect(transport().listEvents(k)).rejects.toMatchObject({ code: 'permission_denied' });
    expect(sim.runStarts).toEqual([]);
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
    sim.finishRun(run.data.id, 'failed', { code: 'step_failed', message: 'A step failed.' });
    expect((await transport().getAutomationRun(k, run.data.id)).data).toMatchObject({ status: 'failed', error: { code: 'step_failed' } });
    expect(() => sim.finishRun(run.data.id, 'succeeded')).toThrow(/already finished/);
  });

  it('refuses an unknown automation 404 and one not active 422, each stored for its key', async () => {
    const k = key('ab');
    sim.register(k, { scopes: SCOPES, automations: [{ id: 'auto_2', name: 'Draft', status: 'draft' }] });
    await expect(transport().runAutomation(k, RUN_REQUEST)).rejects.toMatchObject({ code: 'not_found', status: 404 });
    const draft = { ...RUN_REQUEST, idempotencyKey: 'run_2', automationId: 'auto_2' };
    await expect(transport().runAutomation(k, draft)).rejects.toMatchObject({ code: 'validation_failed', status: 422 });
    await expect(transport().runAutomation(k, draft)).rejects.toMatchObject({ code: 'validation_failed', status: 422 });
    expect(sim.runStarts.map((r) => [r.status, r.replayed])).toEqual([[404, false], [422, false], [422, true]]);
  });
});

describe('the simulated events list', () => {
  it('pages the account\'s events oldest first on a stable cursor, kept on an empty last page; an unknown cursor 400', async () => {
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
  });
});
