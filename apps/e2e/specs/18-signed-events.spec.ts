/**
 * MagickVoice's signed events at the link's receiver (docs/integrations.md §10, MV106–MV116): the
 * account's signing secret saved, the simulator posting each event to the receiver URL, signed
 * with it (`X-Magick-Timestamp`, `X-Magick-Signature: t=…,v1=…`, `X-Magick-Delivery-Id`).
 *
 *  - a `message.delivered` event moves a WhatsApp run to Delivered at once, with no look at the
 *    message (the status check's first look is 30 s after the send, §2 of docs/e2e.md; the event
 *    lands seconds after the send, and no `GET /messages/{id}` was made by then);
 *  - an `automation_run.finished` event posted with its body changed after signing, or signed with
 *    another secret, is refused 401 and moves nothing; the genuine one then moves the run to
 *    Completed (the refused ones never claimed its id), and that delivery replayed verbatim is
 *    answered 200 and changes nothing.
 *
 * Both rules are seeded through the campaign's settings API: 17 drives the editor. The events
 * sweep never runs during a run (MV129), so only the receiver moves a run here.
 */
import { test, expect, signIn } from '../src/fixtures/test.js';
import { DEFAULT_OUTCOMES, phoneWithPersona, type ConsoleApi } from '../src/fixtures/console-api.js';
import { sim } from '../src/fixtures/sim-client.js';
import type { World } from '../src/fixtures/world.js';
import { SIM_DEFAULT_CONNECTION } from '../src/sim/integrations-wire.js';
import { connectWebhook, expectRunInLog, linkAccount, runsOf, type AutomationRunRow } from '../src/fixtures/automations.js';
import { Station } from '../src/pages/station.js';
import type { Page } from '@playwright/test';

const OUTCOMES = [...DEFAULT_OUTCOMES, { code: 'interested', label: 'Interested' }];
const TEMPLATE = 'payment_followup';

const whatsappRule = {
  id: 'thank-interested', name: 'Thank interested customers', enabled: true, call_types: ['campaign'],
  trigger: { kind: 'call.dispositioned', codes: ['interested'] },
  action: {
    kind: 'whatsapp_template', connection_id: SIM_DEFAULT_CONNECTION.id, template_name: TEMPLATE, language: 'en',
    variables: { agent_name: { source: 'fact', fact: 'agent_name' } },
  },
};
const automationRule = {
  id: 'start-follow-up', name: 'Start the follow-up', enabled: true, call_types: ['campaign'],
  trigger: { kind: 'call.dispositioned', codes: ['interested'] },
  action: { kind: 'run_automation', automation_id: 'auto_follow', variables: { outcome: { source: 'fact', fact: 'disposition_label' } } },
};

/** A campaign with `rule`, started; the agent takes the one call and saves Interested. */
async function callFiledInterested(page: Page, world: World, api: ConsoleApi, name: string, customer: string, rule: unknown): Promise<string> {
  const campaign = await api.createCampaign(world, {
    name, contacts: [{ name: customer, phone: phoneWithPersona('01'), city: 'Pune' }], agents: [world.agents[0]], outcomes: OUTCOMES, start: false,
  });
  await api.req('PATCH', `/proxy/agency/campaigns/${campaign.id}`, { automation_rules: [rule] });
  await api.req('POST', `/proxy/agency/campaigns/${campaign.id}/start`);
  const station = new Station(page);
  await signIn(page, world.agents[0]);
  await station.startWork();
  await station.expectOnCallWith(customer);
  await station.endCall();
  await station.expectWrapUp();
  await station.fileOutcome('Interested', 'break');
  return campaign.id;
}

/** The campaign's one run, once its status is `status` (through the API: faster than the page). */
async function runWhen(api: ConsoleApi, campaignId: string, status: string, timeout = 30_000): Promise<AutomationRunRow> {
  await expect.poll(async () => (await runsOf(api, campaignId))[0]?.status, { timeout }).toBe(status);
  return (await runsOf(api, campaignId))[0]!;
}

test('a message.delivered event moves a WhatsApp run to Delivered with no look at the message', async ({ page, world, supervisorApi, newUserPage }) => {
  const key = await linkAccount(supervisorApi, {
    account: { id: 'acc_e2e_events', name: 'Collections events' },
    templates: [{ name: TEMPLATE, language: 'en', parameters: [{ variable: 'agent_name' }] }],
  });
  const prefix = key.slice(0, 15);
  await connectWebhook(supervisorApi, key);
  const campaignId = await callFiledInterested(page, world, supervisorApi, 'Delivered by event', 'Chetan Shah', whatsappRule);

  const run = await runWhen(supervisorApi, campaignId, 'sent');
  const [send] = await sim.integrationSends(prefix);
  expect(send).toMatchObject({ status: 201, idempotencyKey: `run_${run.id}` });

  // WhatsApp delivers it; MagickVoice posts message.delivered, signed, and the receiver takes it.
  const { delivery } = await sim.moveIntegrationMessage(send!.messageId!, 'delivered');
  expect(delivery).toMatchObject({ kind: 'signed', status: 200, eventType: 'message.delivered' });
  // Moved as the receiver answered, not by a look: nothing read the message.
  expect((await runsOf(supervisorApi, campaignId))[0]).toMatchObject({ status: 'delivered', external_id: send!.messageId });
  expect((await sim.integrationRequests()).filter((r) => r.keyPrefix === prefix && r.path === `/integrations/v1/messages/${send!.messageId}`)).toEqual([]);

  const sup = await newUserPage(world.supervisor);
  await expectRunInLog(sup, world, campaignId, 'Delivered', ['Chetan Shah', `WhatsApp: ${TEMPLATE} (en)`], 15_000);
});

test('a tampered or wrongly signed event is refused, and a replayed one changes nothing', async ({ page, world, supervisorApi, newUserPage }) => {
  const key = await linkAccount(supervisorApi, {
    account: { id: 'acc_e2e_replay', name: 'Collections replays' },
    automations: [{ id: 'auto_follow', name: 'Follow up' }],
  });
  const prefix = key.slice(0, 15);
  await connectWebhook(supervisorApi, key);
  const campaignId = await callFiledInterested(page, world, supervisorApi, 'Signed events', 'Deepa Nair', automationRule);

  await runWhen(supervisorApi, campaignId, 'sent');
  const [start] = await sim.integrationRunStarts(prefix);
  // MagickVoice finishes the run; its event is not posted yet.
  const { event } = await sim.finishIntegrationRun(start!.runId!, 'succeeded', { deliver: false });

  // Its body changed after it was signed, and signed with a secret that is not the link's: both 401, nothing moved.
  const tampered = await sim.deliverIntegrationEvent(event.id, 'body');
  expect(tampered).toMatchObject({ kind: 'body', status: 401 });
  const wrong = await sim.deliverIntegrationEvent(event.id, 'wrong_secret');
  expect(wrong).toMatchObject({ kind: 'wrong_secret', status: 401 });
  // One body for every signature failure: it never says which check failed.
  expect(wrong.answer).toBe(tampered.answer);
  expect((await runsOf(supervisorApi, campaignId))[0]!.status).toBe('sent');

  // The genuine event moves it: the refused ones never claimed its id.
  const genuine = await sim.deliverIntegrationEvent(event.id);
  expect(genuine).toMatchObject({ kind: 'signed', status: 200 });
  const done = (await runsOf(supervisorApi, campaignId))[0]!;
  expect(done).toMatchObject({ status: 'delivered', external_id: start!.runId });

  // The same delivery again, byte for byte: 200 (so MagickVoice stops), and nothing changes. The
  // receiver says it found the event id already claimed (MV111): the de-dup answered, not the run's
  // forward-only rule (which would also leave a replay with nothing to move).
  expect(JSON.parse(genuine.answer)).toEqual({ received: true });
  const replay = await sim.replayIntegrationDelivery(genuine.seq);
  expect(replay).toMatchObject({ kind: 'replay', status: 200, deliveryId: genuine.deliveryId });
  expect(JSON.parse(replay.answer)).toEqual({ received: true, duplicate: true });
  expect(await runsOf(supervisorApi, campaignId)).toEqual([done]);

  const sup = await newUserPage(world.supervisor);
  await expectRunInLog(sup, world, campaignId, 'Completed', ['Deepa Nair', 'MagickVoice automation auto_follow'], 15_000);
  expect((await sim.integrationDeliveries()).filter((d) => d.keyPrefix === prefix).map((d) => [d.kind, d.status]))
    .toEqual([['body', 401], ['wrong_secret', 401], ['signed', 200], ['replay', 200]]);
  expect(await sim.integrationRunStarts(prefix)).toHaveLength(1);
});
