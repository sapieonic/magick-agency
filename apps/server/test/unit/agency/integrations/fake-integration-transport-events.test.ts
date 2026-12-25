import { describe, expect, it } from 'vitest';
import {
  FakeIntegrationTransport,
  fakeAutomation,
  fakeDescribedAutomation,
  signedDelivery,
} from '../../../../src/agency/integrations/fake-integration-transport.js';
import { verifyWebhook } from '../../../../src/agency/integrations/magickvoice-fetch-transport.js';

/**
 * The fake's phase-3 surface (docs/integrations.md MV105): scriptable automations, runs with
 * MagickVoice's idempotency, the events it records, and the signed delivery helper the receiver's
 * tests (and the e2e simulator) post.
 */

const KEY = `mvk_live_${'ab'.repeat(20)}`;
const OTHER = `mvk_live_${'cd'.repeat(20)}`;
const SEND = {
  idempotencyKey: 'run_1', connectionId: '7b1c2d3e-0000-4000-8000-000000000001', to: '+919800000001',
  template: { name: 'payment_thanks', language: 'en', variables: { '1': 'Ravi' } },
};
const RUN = {
  idempotencyKey: 'run_a1', automationId: 'auto_fake_1', eventName: 'call.dispositioned', variables: { name: 'Ravi' }, data: { campaign_id: 'c1' },
};

describe('the fake: automations, runs and events (MV105)', () => {
  it('lists and gets the scripted automations; an unknown id is not_found', async () => {
    const fake = new FakeIntegrationTransport();
    fake.setAutomations(KEY, [fakeAutomation(), fakeAutomation({ id: 'auto_2', status: 'paused' })]);
    expect((await fake.listAutomations(KEY)).data.map((a) => a.id)).toEqual(['auto_fake_1', 'auto_2']);
    expect((await fake.listAutomations(KEY, { limit: 1 })).has_more).toBe(true);
    expect((await fake.getAutomation(KEY, 'auto_2')).data.status).toBe('paused');
    await expect(fake.getAutomation(KEY, 'nope')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('serves the scripted list as MagickVoice orders it, newest made first: one edited between pages keeps its place', async () => {
    const fake = new FakeIntegrationTransport();
    fake.setAutomations(KEY, ['auto_c', 'auto_b', 'auto_a'].map((id) => fakeAutomation({ id, name: id })));
    const first = await fake.listAutomations(KEY, { limit: 1 });
    expect(first.data.map((a) => a.id)).toEqual(['auto_c']);
    const edited = fake.editAutomation(KEY, 'auto_a', { name: 'A, renamed', status: 'paused' });
    expect(edited).toMatchObject({ id: 'auto_a', name: 'A, renamed', status: 'paused' });
    expect(edited.updated_at > '2026-11-01T10:00:00.000Z').toBe(true);
    const rest = await fake.listAutomations(KEY, { limit: 5, cursor: first.next_cursor! });
    expect(rest.data.map((a) => [a.id, a.name])).toEqual([['auto_b', 'auto_b'], ['auto_a', 'A, renamed']]);
    expect(() => fake.editAutomation(KEY, 'auto_gone', { name: 'x' })).toThrow(/no automation auto_gone/);
  });

  it("runAutomation keeps MagickVoice's idempotency: the same request replays the original run, another under the key is idempotency_key_reused", async () => {
    const fake = new FakeIntegrationTransport();
    const first = await fake.runAutomation(KEY, RUN);
    expect(first).toMatchObject({ replayed: false, data: { id: 'fake_run_1', automation_id: 'auto_fake_1', status: 'queued' } });
    expect(await fake.runAutomation(KEY, RUN)).toMatchObject({ replayed: true, data: { id: 'fake_run_1' } });
    await expect(fake.runAutomation(KEY, { ...RUN, variables: { name: 'Asha' } })).rejects.toMatchObject({ code: 'idempotency_key_reused', status: 409 });
    await expect(fake.runAutomation(KEY, { ...RUN, data: { campaign_id: 'c2' } })).rejects.toMatchObject({ code: 'idempotency_key_reused' });
    expect(fake.automationRuns()).toHaveLength(1);
    expect(fake.calls.filter((c) => c.method === 'runAutomation').map((c) => c.automationRequest?.idempotencyKey))
      .toEqual(['run_a1', 'run_a1', 'run_a1', 'run_a1']);
  });

  it('where automations are scripted: an unknown one is not_found, one not active validation_failed, each stored for the key', async () => {
    const fake = new FakeIntegrationTransport();
    fake.setAutomations(KEY, [fakeAutomation({ id: 'paused', status: 'paused' })]);
    await expect(fake.runAutomation(KEY, { ...RUN, idempotencyKey: 'run_x', automationId: 'gone' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(fake.runAutomation(KEY, { ...RUN, idempotencyKey: 'run_y', automationId: 'paused' })).rejects.toMatchObject({ code: 'validation_failed', validationReason: 'automation_paused' });
    // Stored: the same request is refused the same way even once the automation exists.
    fake.setAutomations(KEY, [fakeAutomation({ id: 'gone' })]);
    await expect(fake.runAutomation(KEY, { ...RUN, idempotencyKey: 'run_x', automationId: 'gone' })).rejects.toMatchObject({ code: 'not_found' });
    expect(fake.automationRuns()).toEqual([]);
  });

  it('finishRun ends a run once and records automation_run.finished with the account and the key; getAutomationRun reads it', async () => {
    const fake = new FakeIntegrationTransport();
    const { data: run } = await fake.runAutomation(KEY, RUN);
    const event = fake.finishRun(run.id, 'failed', { code: 'step_failed', message: 'x' });
    expect(event).toMatchObject({
      kind: 'automation_run', type: 'automation_run.finished', account_id: 'acc_fake_1', idempotency_key: 'run_a1',
      data: { id: run.id, status: 'failed', error: { code: 'step_failed' } },
    });
    expect(fake.finishRun(run.id, 'succeeded')).toBeNull();
    expect((await fake.getAutomationRun(KEY, run.id)).data.status).toBe('failed');
    fake.setIdentity(OTHER, { account: { id: 'acc_other', name: 'Other' } });
    await expect(fake.getAutomationRun(OTHER, run.id)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('getAutomationRun is scoped to the integration that started the run: another integration on the same account is not_found (MV154)', async () => {
    const fake = new FakeIntegrationTransport();
    const SAME_INTEGRATION = `mvk_live_${'ef'.repeat(20)}`;
    fake.setIdentity(KEY, { integration: { id: 'int_a', name: 'A' } });
    const { data: run } = await fake.runAutomation(KEY, RUN);
    fake.setIdentity(OTHER, { integration: { id: 'int_b', name: 'B' } });
    await expect(fake.getAutomationRun(OTHER, run.id)).rejects.toMatchObject({ code: 'not_found', status: 404 });
    // A replaced key of the same integration still reads it.
    fake.setIdentity(SAME_INTEGRATION, { integration: { id: 'int_a', name: 'A' } });
    expect((await fake.getAutomationRun(SAME_INTEGRATION, run.id)).data.id).toBe(run.id);
  });

  it("Disconnect, then Connect another integration on the same account: the new integration's feed does not see the old one's events (MV155)", async () => {
    const fake = new FakeIntegrationTransport();
    const REPLACED = `mvk_live_${'ef'.repeat(20)}`;
    fake.setIdentity(KEY, { integration: { id: 'int_a', name: 'A' } });
    const { data: m } = await fake.sendMessage(KEY, SEND);
    fake.moveMessage(m.id, 'delivered');
    const { data: run } = await fake.runAutomation(KEY, RUN);
    fake.finishRun(run.id, 'succeeded');
    // The account's link is disconnected and connected again with another integration's key.
    fake.setIdentity(OTHER, { integration: { id: 'int_b', name: 'B' } });
    const { data: later } = await fake.sendMessage(OTHER, { ...SEND, idempotencyKey: 'run_2' });
    fake.moveMessage(later.id, 'read');
    const theirs = await fake.listEvents(OTHER);
    expect(theirs.data.map((e) => [e.type, e.idempotency_key])).toEqual([['message.read', 'run_2']]);
    expect(theirs.has_more).toBe(false);
    expect((await fake.listEvents(OTHER, { after: 'evt_fake_0' })).data.map((e) => e.id)).toEqual(theirs.data.map((e) => e.id));
    // The first integration's own feed is whole, and a replaced key of it reads the same feed.
    const mine = (await fake.listEvents(KEY)).data.map((e) => e.type);
    expect(mine).toEqual(['message.delivered', 'automation_run.finished']);
    fake.setIdentity(REPLACED, { integration: { id: 'int_a', name: 'A' } });
    expect((await fake.listEvents(REPLACED)).data.map((e) => e.type)).toEqual(mine);
    expect(fake.events()).toHaveLength(3);
  });

  it("a message's moves are events; listEvents pages the account's after a cursor", async () => {
    const fake = new FakeIntegrationTransport();
    const { data: m } = await fake.sendMessage(KEY, SEND);
    fake.moveMessage(m.id, 'delivered');
    fake.moveMessage(m.id, 'sent'); // backwards: no move, no event
    fake.moveMessage(m.id, 'read');
    expect(fake.events().map((e) => e.type)).toEqual(['message.delivered', 'message.read']);
    expect(fake.events()[0]).toMatchObject({ idempotency_key: 'run_1', data: { message_id: m.id, failure: null } });
    const first = await fake.listEvents(KEY, { limit: 1 });
    expect(first).toMatchObject({ has_more: true, next_cursor: 'evt_fake_1' });
    const rest = await fake.listEvents(KEY, { after: first.next_cursor! });
    expect(rest.data.map((e) => e.type)).toEqual(['message.read']);
    fake.setIdentity(OTHER, { account: { id: 'acc_other', name: 'Other' } });
    expect((await fake.listEvents(OTHER)).data).toEqual([]);
    fake.reset();
    expect(fake.events()).toEqual([]);
  });

  it('as MagickVoice answers (MV149, MV152): a start the automation does not listen for ends cancelled at once; a run not succeeded always has an error', async () => {
    const fake = new FakeIntegrationTransport();
    fake.setAutomations(KEY, [fakeAutomation({ event_names: ['call.dispositioned'] }), fakeAutomation({ id: 'auto_any', event_names: [] })]);
    const ignored = await fake.runAutomation(KEY, { ...RUN, eventName: 'campaign.paused' });
    expect(ignored.data).toMatchObject({ status: 'cancelled', error: { code: 'event_not_accepted' }, finished_at: expect.any(String) });
    expect(fake.events().at(-1)).toMatchObject({ type: 'automation_run.finished', data: { id: ignored.data.id, status: 'cancelled', error: { code: 'event_not_accepted' } } });
    expect((await fake.runAutomation(KEY, { ...RUN, idempotencyKey: 'run_a2' })).data.status).toBe('queued');
    const any = await fake.runAutomation(KEY, { ...RUN, idempotencyKey: 'run_a3', automationId: 'auto_any', eventName: 'anything' });
    expect(any.data.status).toBe('queued');
    expect(fake.finishRun(any.data.id, 'cancelled')).toMatchObject({ data: { status: 'cancelled', error: { code: 'cancelled' } } });
    const failing = await fake.runAutomation(KEY, { ...RUN, idempotencyKey: 'run_a4' });
    expect(fake.finishRun(failing.data.id, 'failed')).toMatchObject({ data: { status: 'failed', error: { code: 'engine_error' } } });
  });

  it('listEvents: 100 a page unless asked; a cursor whose event aged out serves the events after it; one that is not a cursor is invalid_request (MV152)', async () => {
    const fake = new FakeIntegrationTransport();
    for (let i = 0; i < 105; i++) {
      const { data: run } = await fake.runAutomation(KEY, { ...RUN, idempotencyKey: `run_p${i}` });
      fake.finishRun(run.id, 'succeeded');
    }
    const page = await fake.listEvents(KEY);
    expect(page.data).toHaveLength(100);
    expect(page).toMatchObject({ has_more: true, next_cursor: 'evt_fake_100' });
    fake.expireEvents(102);
    const after = await fake.listEvents(KEY, { after: 'evt_fake_2' });
    expect(after.data.map((e) => e.id)).toEqual(['evt_fake_103', 'evt_fake_104', 'evt_fake_105']);
    await expect(fake.listEvents(KEY, { after: 'not-a-cursor' })).rejects.toMatchObject({ code: 'invalid_request', status: 400 });
  });

  it('signedDelivery signs an event as MagickVoice does, and verifyWebhook reads it back as the same event', async () => {
    const fake = new FakeIntegrationTransport();
    const { data: m } = await fake.sendMessage(KEY, SEND);
    fake.moveMessage(m.id, 'failed', { code: 'recipient_unavailable', message: 'x' });
    const event = fake.events()[0]!;
    const secret = 'whsec_fake_secret_0000000000000';
    const d = signedDelivery(FakeIntegrationTransport.wireOf(event), secret);
    expect(d.headers['x-magick-signature']).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    expect(d.headers['x-magick-timestamp']).toMatch(/^\d+$/);
    expect(d.headers['x-magick-delivery-id']).toMatch(/^dlv_/);
    expect(d.rawBody).not.toContain('"kind"');
    expect(verifyWebhook(d.rawBody, d.headers, secret)).toEqual(event);
  });
});

describe('the fake: what an automation does and how its run went (MV166, MV169)', () => {
  const described = fakeDescribedAutomation({ id: 'auto_fake_1' });

  it('gives the steps, details and problems on the get, the source alone on the list, and none scripted without them', async () => {
    const fake = new FakeIntegrationTransport();
    fake.setAutomations(KEY, [described, fakeAutomation({ id: 'auto_old' })]);
    expect((await fake.getAutomation(KEY, 'auto_fake_1')).data).toMatchObject({ source: 'agency_call', ready: true, problems: [], steps: [{ kind: 'send' }, { kind: 'wait' }, { channel: 'email' }] });
    const [first, second] = (await fake.listAutomations(KEY)).data;
    expect(first).toMatchObject({ source: 'agency_call' });
    for (const key of ['inputs', 'steps', 'ready', 'problems']) expect(first, key).not.toHaveProperty(key);
    expect(second).not.toHaveProperty('source');
    expect((await fake.getAutomation(KEY, 'auto_old')).data).not.toHaveProperty('steps');
  });

  it('a run carries its sends, moves as told, and its finished event ends what was left', async () => {
    const fake = new FakeIntegrationTransport();
    fake.setAutomations(KEY, [described]);
    const run = await fake.runAutomation(KEY, RUN);
    expect(run.data.steps?.map((s) => [s.index, s.channel, s.status])).toEqual([[0, 'whatsapp_personal', 'pending'], [2, 'email', 'pending']]);
    fake.reportSteps(run.data.id, [{ index: 0, status: 'sent' }, { index: 2, status: 'waiting' }], '2026-11-22T10:00:00.000Z');
    expect((await fake.getAutomationRun(KEY, run.data.id)).data).toMatchObject({
      status: 'running', waiting_until: '2026-11-22T10:00:00.000Z', steps: [{ status: 'sent' }, { status: 'waiting' }],
    });
    const event = fake.finishRun(run.data.id, 'succeeded');
    expect(event!.data).toMatchObject({ waiting_until: null, steps: [{ status: 'sent' }, { status: 'sent' }] });
    expect(() => fake.reportSteps(run.data.id, [{ index: 9 }])).toThrow(/no step 9/);
  });

  it('answers as an older MagickVoice when told: none of the later fields anywhere', async () => {
    const fake = new FakeIntegrationTransport();
    fake.setAutomations(KEY, [described]);
    fake.answerAsOlder();
    const got = (await fake.getAutomation(KEY, 'auto_fake_1')).data;
    for (const key of ['source', 'inputs', 'steps', 'ready', 'problems']) expect(got, key).not.toHaveProperty(key);
    expect((await fake.listAutomations(KEY)).data[0]).not.toHaveProperty('source');
    const run = await fake.runAutomation(KEY, RUN);
    expect(run.data).not.toHaveProperty('steps');
    expect((await fake.getAutomationRun(KEY, run.data.id)).data).not.toHaveProperty('waiting_until');
    expect(fake.finishRun(run.data.id, 'succeeded')!.data).not.toHaveProperty('steps');
  });
});
