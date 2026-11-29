/**
 * WhatsApp after an outcome (docs/integrations.md §9, MV42–MV76): an account linked to MagickVoice,
 * a campaign rule "when the agent saves Interested, send the WhatsApp template payment_followup",
 * an agent who takes a call and saves that outcome in the station. The server's worker sends the
 * template through the real fetch transport to the simulator's v1 API with the rendered values
 * and the run's `run_<id>` as its Idempotency-Key; the campaign's Automations tab shows it Sent,
 * then Delivered once the simulated WhatsApp delivers it and the status check reads that.
 *
 * And the safety checks, each its own world: an outcome that suppresses the customer, a number on
 * the Do Not Call list, and the customer's calling hours closed (a wait, not a skip). None of
 * them sends anything.
 *
 * The rule is seeded through the campaign API (its settings PATCH) in a step of its own
 * (`addRule`): the console's rule editor can take that step's place once it ships.
 */
import { randomBytes } from 'node:crypto';
import type { Page } from '@playwright/test';
import { test, expect, scoped, signIn } from '../src/fixtures/test.js';
import { DEFAULT_OUTCOMES, phoneWithPersona, type ConsoleApi } from '../src/fixtures/console-api.js';
import { sim } from '../src/fixtures/sim-client.js';
import type { World } from '../src/fixtures/world.js';
import { SIM_DEFAULT_CONNECTION } from '../src/sim/integrations-messaging.js';
import { Station } from '../src/pages/station.js';

const TEMPLATE = 'payment_followup';
const OUTCOMES = [...DEFAULT_OUTCOMES, { code: 'interested', label: 'Interested' }];
const OFFER = '10% off this week';
const ZONE = 'Asia/Kolkata';

interface RunRow {
  id: string;
  status: string;
  reason: string | null;
  tries: number;
  next_attempt_at: string;
  external_id?: string | null;
}

const newKey = () => `mvk_live_${randomBytes(20).toString('hex')}`;

/**
 * The account's MagickVoice link, made as Settings › Integrations makes it (spec 15 drives that
 * page): the key's MagickVoice account has one WhatsApp Business number and the template.
 */
async function linkAccount(api: ConsoleApi): Promise<string> {
  const key = newKey();
  await sim.registerIntegrationKey(key, {
    account: { id: 'acc_e2e_wa', name: 'Collections WhatsApp' },
    templates: [{
      name: TEMPLATE,
      language: 'en',
      parameters: [
        { variable: 'customer_city' },
        { variable: 'agent_name' },
        { variable: 'outcome' },
        { variable: 'offer' },
        { variable: 'called_at' },
      ],
    }],
  });
  await api.req('POST', '/proxy/agency/integrations/magickvoice', { api_key: key });
  return key;
}

/** The rule, as the rule editor will write it: on Interested, the template with a variable for each kind of source. */
function followUpRule(codes: string[]) {
  return {
    id: 'thank-interested',
    name: 'Thank interested customers',
    enabled: true,
    call_types: ['campaign'],
    trigger: { kind: 'call.dispositioned', codes },
    action: {
      kind: 'whatsapp_template',
      connection_id: SIM_DEFAULT_CONNECTION.id,
      template_name: TEMPLATE,
      language: 'en',
      variables: {
        customer_city: { source: 'contact_field', field: 'city' },
        agent_name: { source: 'fact', fact: 'agent_name' },
        outcome: { source: 'fact', fact: 'disposition_label' },
        offer: { source: 'literal', value: OFFER },
        called_at: { source: 'fact', fact: 'ended_at' },
      },
    },
  };
}

/** A supervisor adds the rule to the campaign's settings. The rule editor replaces this step later. */
async function addRule(api: ConsoleApi, campaignId: string, codes: string[]): Promise<void> {
  await test.step('a supervisor adds the WhatsApp rule to the campaign', async () => {
    await api.req('PATCH', `/proxy/agency/campaigns/${campaignId}`, { automation_rules: [followUpRule(codes)] });
  });
}

/** A campaign with the rule, started, and the agent on the call with its one customer, ending it. */
async function callToWrapUp(
  page: Page,
  world: World,
  api: ConsoleApi,
  name: string,
  contact: { name: string; phone: string; city: string },
  codes: string[],
): Promise<{ id: string; station: Station }> {
  const campaign = await api.createCampaign(world, { name, contacts: [contact], agents: [world.agents[0]], outcomes: OUTCOMES, start: false });
  await addRule(api, campaign.id, codes);
  await api.req('POST', `/proxy/agency/campaigns/${campaign.id}/start`);

  const station = new Station(page);
  await signIn(page, world.agents[0]);
  await station.startWork();
  await station.expectOnCallWith(contact.name);
  await station.endCall();
  await station.expectWrapUp();
  return { id: campaign.id, station };
}

const runsOf = async (api: ConsoleApi, campaignId: string) =>
  (await api.req<{ rows: RunRow[] }>('GET', `/proxy/agency/campaigns/${campaignId}/automation-runs`)).rows;

/** The campaign's Automations tab, refreshed until its one row shows `status` and every text. */
async function expectRunInLog(page: Page, world: World, campaignId: string, status: string, texts: string[], timeout = 45_000): Promise<void> {
  await page.goto(scoped(world, `/agency/campaigns/${campaignId}/automations`));
  const rows = page.getByTestId('automation-run-row');
  await expect(async () => {
    await page.getByRole('button', { name: 'Refresh automations' }).click();
    await expect(rows).toHaveCount(1, { timeout: 2_000 });
    await expect(rows.first().getByTestId('automation-run-status')).toHaveText(status, { timeout: 2_000 });
  }).toPass({ timeout });
  for (const t of texts) await expect(rows.first()).toContainText(t);
}

/** "29 Nov" for now in `zone`: the house style's day (MV64). */
const todayIn = (zone: string) =>
  new Intl.DateTimeFormat('en-GB', { timeZone: zone, day: 'numeric', month: 'short' }).format(new Date());

test('an agent\'s outcome sends the WhatsApp template, and the run log follows it to delivered', async ({ page, world, supervisorApi, newUserPage }) => {
  // The first status check is about a minute after the send, then every 30 s a pass (MV73, MV74).
  test.setTimeout(300_000);
  const phone = phoneWithPersona('01');
  const key = await linkAccount(supervisorApi);
  const { id: campaignId, station } = await callToWrapUp(page, world, supervisorApi, 'WhatsApp follow-up',
    { name: 'Anil Kumar', phone, city: 'Pune' }, ['interested']);
  await station.fileOutcome('Interested', 'break');

  // MagickVoice received one send, with the values rendered in house style and the run's key.
  const prefix = key.slice(0, 15);
  await expect.poll(async () => (await sim.integrationSends(prefix)).length, { timeout: 30_000 }).toBe(1);
  const [send] = await sim.integrationSends(prefix);
  expect(send).toMatchObject({ status: 201, to: `+91${phone}`, replayed: false, code: null });
  expect(send!.body).toEqual({
    connection_id: SIM_DEFAULT_CONNECTION.id,
    to: `+91${phone}`,
    template: {
      name: TEMPLATE,
      language: 'en',
      variables: {
        customer_city: 'Pune',
        agent_name: world.agents[0].name,
        outcome: 'Interested',
        offer: OFFER,
        called_at: expect.stringMatching(/^\d{1,2} [A-Z][a-z]{2}, \d{1,2}:\d{2} (AM|PM)$/),
      },
    },
  });
  const calledAt = (send!.body as { template: { variables: Record<string, string> } }).template.variables['called_at']!;
  expect(calledAt.startsWith(`${todayIn(ZONE)}, `)).toBe(true);
  // The Idempotency-Key is the run's own `run_<id>`, so every try of it is one message.
  const runs = await runsOf(supervisorApi, campaignId);
  expect(runs).toHaveLength(1);
  expect(send!.idempotencyKey).toBe(`run_${runs[0]!.id}`);

  // The supervisor sees it Sent on the campaign's Automations tab.
  const sup = await newUserPage(world.supervisor);
  await expectRunInLog(sup, world, campaignId, 'Sent', ['Thank interested customers', 'Anil Kumar', `WhatsApp: ${TEMPLATE} (en)`]);

  // WhatsApp delivers it; the status check reads that and the log says Delivered.
  await sim.setIntegrationMessageStatus(send!.messageId!, 'delivered');
  await expectRunInLog(sup, world, campaignId, 'Delivered', ['Anil Kumar'], 150_000);
  // The check read the message from MagickVoice, and nothing was sent twice.
  const reads = (await sim.integrationRequests()).filter((r) => r.keyPrefix === prefix && r.path === `/integrations/v1/messages/${send!.messageId}`);
  expect(reads.length).toBeGreaterThan(0);
  expect(reads.every((r) => r.status === 200)).toBe(true);
  expect(await sim.integrationSends(prefix)).toHaveLength(1);
});

test('an outcome set to suppress the customer is skipped, and nothing is sent', async ({ page, world, supervisorApi, newUserPage }) => {
  const key = await linkAccount(supervisorApi);
  const { id: campaignId, station } = await callToWrapUp(page, world, supervisorApi, 'WhatsApp suppressed',
    { name: 'Bina Rao', phone: phoneWithPersona('01'), city: 'Nagpur' }, ['do_not_call']);
  await station.fileOutcome('Do not call', 'break', { confirm: 'Yes, stop calls' });

  const sup = await newUserPage(world.supervisor);
  await expectRunInLog(sup, world, campaignId, 'Skipped', ['Bina Rao', 'This outcome is set to suppress the customer, so nothing is sent.']);
  expect((await runsOf(supervisorApi, campaignId))[0]).toMatchObject({ status: 'skipped', reason: 'outcome_suppressed' });
  expect(await sim.integrationSends(key.slice(0, 15))).toEqual([]);
});

test('a number put on the Do Not Call list during the call is skipped, and nothing is sent', async ({ page, world, supervisorApi, newUserPage }) => {
  const key = await linkAccount(supervisorApi);
  const phone = phoneWithPersona('01');
  const { id: campaignId, station } = await callToWrapUp(page, world, supervisorApi, 'WhatsApp DNC',
    { name: 'Chetan Shah', phone, city: 'Surat' }, ['interested']);
  // The customer asked not to be contacted; a supervisor lists the number while the agent wraps up.
  await supervisorApi.req('POST', '/dnc', { phone_numbers: [`+91${phone}`], scope: 'account', account_id: world.accountId });
  await station.fileOutcome('Interested', 'break');

  const sup = await newUserPage(world.supervisor);
  await expectRunInLog(sup, world, campaignId, 'Skipped', ['Chetan Shah', 'The number is on the do-not-call list.']);
  expect((await runsOf(supervisorApi, campaignId))[0]).toMatchObject({ status: 'skipped', reason: 'dnc_listed' });
  expect(await sim.integrationSends(key.slice(0, 15))).toEqual([]);
});

test('a message due outside the customer\'s calling hours waits for them to open, and is not sent', async ({ page, world, supervisorApi, newUserPage }) => {
  const key = await linkAccount(supervisorApi);
  const { id: campaignId, station } = await callToWrapUp(page, world, supervisorApi, 'WhatsApp quiet hours',
    { name: 'Deepa Nair', phone: phoneWithPersona('01'), city: 'Kochi' }, ['interested']);
  // The calling days close while the agent wraps up: today and tomorrow (ISO 1 Mon … 7 Sun, in
  // the campaign's zone) are taken out, so the next opening is the day after tomorrow at 00:00.
  const isoToday = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
    .indexOf(new Intl.DateTimeFormat('en-GB', { timeZone: ZONE, weekday: 'short' }).format(new Date())) + 1;
  const closed = new Set([isoToday, (isoToday % 7) + 1]);
  await supervisorApi.req('PATCH', `/proxy/agency/campaigns/${campaignId}`, {
    calling_days: [1, 2, 3, 4, 5, 6, 7].filter((d) => !closed.has(d)),
  });
  await station.fileOutcome('Interested', 'break');

  const sup = await newUserPage(world.supervisor);
  await expectRunInLog(sup, world, campaignId, 'Waiting', ['Deepa Nair', "Waiting for the customer's calling hours to open."]);
  const [run] = await runsOf(supervisorApi, campaignId);
  expect(run).toMatchObject({ status: 'pending', reason: 'outside_calling_hours', tries: 0 });
  // Due at the next opening: 00:00 in Kolkata (18:30 UTC), more than a day away.
  const due = new Date(run!.next_attempt_at);
  expect(due.getTime() - Date.now()).toBeGreaterThan(24 * 3600 * 1000);
  expect(due.toISOString().slice(11, 16)).toBe('18:30');
  expect(await sim.integrationSends(key.slice(0, 15))).toEqual([]);
});
