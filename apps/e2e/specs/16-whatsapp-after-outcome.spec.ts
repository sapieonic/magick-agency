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
 * In the first test a supervisor (the world's account admin) adds the rule in the console's rule
 * editor, campaign Settings › Purpose & buttons › "Then send WhatsApp" (MV85–MV94): the number and
 * the template picked from what the server read from MagickVoice (the browser never calls it,
 * MV94), each parameter mapped, saved. The three safety-check tests seed the rule through the
 * campaign's settings PATCH (`addRuleThroughApi`): they are about the skips, not the editor.
 */
import { randomBytes } from 'node:crypto';
import type { Page, Request } from '@playwright/test';
import { urls } from '../src/env.js';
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
const RULE_NAME = 'Thank interested customers';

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

/** The rule, as the rule editor writes it: on Interested, the template with a variable for each kind of source. */
function followUpRule(codes: string[]) {
  return {
    id: 'thank-interested',
    name: RULE_NAME,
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

/** The safety checks' rule, seeded through the campaign's settings PATCH: those tests are about the skips. */
const addRuleThroughApi = (api: ConsoleApi, codes: string[]) => async (campaignId: string): Promise<void> => {
  await api.req('PATCH', `/proxy/agency/campaigns/${campaignId}`, { automation_rules: [followUpRule(codes)] });
};

/**
 * A supervisor adds the rule in campaign Settings › Purpose & buttons: "Then send WhatsApp" on the
 * Interested button, the number and the template picked, each of the template's parameters mapped
 * (a roster column, the agent's name, the outcome, a fixed text, when the call ended), named, saved.
 * The pickers list what the server read from MagickVoice (the console's
 * `GET /proxy/agency/integrations/magickvoice/connections` and
 * `/proxy/agency/integrations/magickvoice/templates`, which the simulator saw under the key); the
 * browser never calls the simulator's MagickVoice API itself (MV94).
 */
async function addRuleInEditor(page: Page, world: World, campaignId: string, key: string): Promise<void> {
  await test.step('a supervisor adds the WhatsApp rule in campaign Settings › Purpose & buttons', async () => {
    const straightToSim: string[] = [];
    const watch = (request: Request) => {
      const url = request.url();
      if (url.startsWith(urls.sim) || url.includes('/integrations/v1/') || url.includes('/mv/')) straightToSim.push(url);
    };
    page.on('request', watch);

    await page.goto(scoped(world, `/agency/campaigns/${campaignId}/settings`));
    await page.getByRole('tab', { name: /^Purpose & buttons/ }).click();
    await page.getByRole('button', { name: 'Edit Interested', exact: true }).click();

    const read = (path: string) => page.waitForResponse((res) =>
      new URL(res.url()).pathname.endsWith(path) && res.request().method() === 'GET');
    const reads = Promise.all([
      read('/proxy/agency/integrations/magickvoice/connections'),
      read('/proxy/agency/integrations/magickvoice/templates'),
    ]);
    await page.getByRole('button', { name: 'Then send WhatsApp after Interested', exact: true }).click();
    for (const res of await reads) expect(res.status(), res.url()).toBe(200);

    const editor = page.getByRole('group', { name: 'WhatsApp message after Interested', exact: true });
    await expect(editor).toBeVisible();
    await editor.getByLabel('Name in the Automations log').fill(RULE_NAME);
    // Both pickers wait for their options: what the server read from MagickVoice.
    await editor.getByLabel('WhatsApp number to send from').selectOption({
      label: `${SIM_DEFAULT_CONNECTION.name} · ${SIM_DEFAULT_CONNECTION.phone_number}`,
    });
    await editor.getByLabel('Template', { exact: true }).selectOption({ label: `${TEMPLATE} (English)` });

    // One row per parameter, labelled as MagickVoice labels it.
    const part = (variable: string) => editor.getByLabel(`Body {{${variable}}}`, { exact: true });
    await part('customer_city').selectOption({ label: 'A column of the customer’s roster row' });
    await editor.getByLabel('Column for Body {{customer_city}}', { exact: true }).selectOption({ label: 'city' });
    await part('agent_name').selectOption({ label: 'Agent’s name' });
    await part('outcome').selectOption({ label: 'Outcome' });
    await part('offer').selectOption({ label: 'Fixed text' });
    await editor.getByLabel('Text for Body {{offer}}', { exact: true }).fill(OFFER);
    await part('called_at').selectOption({ label: 'When the call ended' });

    await page.getByRole('button', { name: 'Save changes', exact: true }).click();
    await expect(page.getByText('Campaign settings saved.')).toBeVisible({ timeout: 15_000 });
    page.off('request', watch);

    // The pickers' lists came from the server, which read them from MagickVoice under the key.
    expect(straightToSim).toEqual([]);
    const prefix = key.slice(0, 15);
    const asked = (await sim.integrationRequests()).filter((r) => r.keyPrefix === prefix && r.method === 'GET');
    for (const path of ['/integrations/v1/connections', '/integrations/v1/templates']) {
      expect(asked.some((r) => r.path.startsWith(path) && r.status === 200), path).toBe(true);
    }
  });
}

/** A campaign with the rule (added by `addRule`), started, and the agent on the call with its one customer, ending it. */
async function callToWrapUp(
  page: Page,
  world: World,
  api: ConsoleApi,
  name: string,
  contact: { name: string; phone: string; city: string },
  addRule: (campaignId: string) => Promise<void>,
): Promise<{ id: string; station: Station }> {
  const campaign = await api.createCampaign(world, { name, contacts: [contact], agents: [world.agents[0]], outcomes: OUTCOMES, start: false });
  await addRule(campaign.id);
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

/** "20 Nov, 3:00 PM" for `at` in `zone`: the run log's times (the console's `formatCheckedAt`). */
function houseTime(at: Date, zone: string): string {
  const day = new Intl.DateTimeFormat('en-IN', { timeZone: zone, day: 'numeric', month: 'short' }).format(at);
  const clock = new Intl.DateTimeFormat('en-IN', { timeZone: zone, hour: 'numeric', minute: '2-digit' }).format(at)
    .replace(/\b([ap])\.?m\b\.?/gi, (_m, letter: string) => `${letter.toUpperCase()}M`);
  return `${day}, ${clock}`;
}

/** "29 Nov" for now in `zone`: the house style's day (MV64). */
const todayIn = (zone: string) =>
  new Intl.DateTimeFormat('en-GB', { timeZone: zone, day: 'numeric', month: 'short' }).format(new Date());

test('an agent\'s outcome sends the WhatsApp template, and the run log follows it to delivered', async ({ page, world, supervisorApi, newUserPage }) => {
  // The first status check is about a minute after the send, then every 30 s a pass (MV73, MV74).
  test.setTimeout(300_000);
  const phone = phoneWithPersona('01');
  const key = await linkAccount(supervisorApi);
  const sup = await newUserPage(world.supervisor);
  const { id: campaignId, station } = await callToWrapUp(page, world, supervisorApi, 'WhatsApp follow-up',
    { name: 'Anil Kumar', phone, city: 'Pune' }, (id) => addRuleInEditor(sup, world, id, key));
  // The editor wrote the model's rule: one outcome, the number, the template and every part mapped.
  const { automation_rules: saved } = await supervisorApi.req<{ automation_rules: unknown[] }>('GET', `/proxy/agency/campaigns/${campaignId}`);
  const { id: _id, ...expected } = followUpRule(['interested']);
  void _id;
  expect(saved).toEqual([{ ...expected, id: expect.stringMatching(/^[0-9a-f-]{36}$/) }]);
  const dayOfCall = todayIn(ZONE);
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
  // The call's day in Kolkata: the day it ended, or the next when it ended just past midnight.
  expect([dayOfCall, todayIn(ZONE)].some((day) => calledAt.startsWith(`${day}, `))).toBe(true);
  // The Idempotency-Key is the run's own `run_<id>`, so every try of it is one message.
  const runs = await runsOf(supervisorApi, campaignId);
  expect(runs).toHaveLength(1);
  expect(send!.idempotencyKey).toBe(`run_${runs[0]!.id}`);

  // The supervisor sees it Sent on the campaign's Automations tab.
  await expectRunInLog(sup, world, campaignId, 'Sent', [RULE_NAME, 'Anil Kumar', `WhatsApp: ${TEMPLATE} (en)`]);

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
    { name: 'Bina Rao', phone: phoneWithPersona('01'), city: 'Nagpur' }, addRuleThroughApi(supervisorApi, ['do_not_call']));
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
    { name: 'Chetan Shah', phone, city: 'Surat' }, addRuleThroughApi(supervisorApi, ['interested']));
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
    { name: 'Deepa Nair', phone: phoneWithPersona('01'), city: 'Kochi' }, addRuleThroughApi(supervisorApi, ['interested']));
  // The calling days close while the agent wraps up: today and tomorrow (ISO 1 Mon … 7 Sun, in
  // the campaign's zone) are taken out, so the next opening is the day after tomorrow at 00:00.
  const now = new Date();
  const isoToday = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
    .indexOf(new Intl.DateTimeFormat('en-GB', { timeZone: ZONE, weekday: 'short' }).format(now)) + 1;
  // The next opening: 00:00 in Kolkata (UTC+5:30, no daylight saving) the day after tomorrow.
  const [y, m, d] = new Intl.DateTimeFormat('en-CA', { timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(now).split('-').map(Number) as [number, number, number];
  const nextOpening = new Date(Date.UTC(y, m - 1, d + 2) - 330 * 60 * 1000);
  const closed = new Set([isoToday, (isoToday % 7) + 1]);
  await supervisorApi.req('PATCH', `/proxy/agency/campaigns/${campaignId}`, {
    calling_days: [1, 2, 3, 4, 5, 6, 7].filter((d) => !closed.has(d)),
  });
  await station.fileOutcome('Interested', 'break');

  const sup = await newUserPage(world.supervisor);
  await expectRunInLog(sup, world, campaignId, 'Waiting', ['Deepa Nair', "Waiting for the customer's calling hours to open. It will be tried again at "]);
  const [run] = await runsOf(supervisorApi, campaignId);
  expect(run).toMatchObject({ status: 'pending', reason: 'outside_calling_hours', tries: 0 });
  // Due at the next opening, exactly.
  const due = new Date(run!.next_attempt_at);
  expect(due.toISOString()).toBe(nextOpening.toISOString());
  // The line says that time, in house style on the viewer's clock, as the log's other times.
  const viewerZone = await sup.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  await expect(sup.getByTestId('automation-run-row').first())
    .toContainText(`Waiting for the customer's calling hours to open. It will be tried again at ${houseTime(due, viewerZone)}.`);
  expect(await sim.integrationSends(key.slice(0, 15))).toEqual([]);
});
