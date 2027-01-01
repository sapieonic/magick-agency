/**
 * A campaign's life past New campaign: a draft that cannot start yet, its settings changed, calling
 * hours and time zones obeyed, retries, a copy for the customers not reached, stopped, archived and
 * restored; and the settings it refuses.
 */
import { test, expect, scoped, signIn } from '../src/fixtures/test.js';
import { ConsoleApi, phoneWithPersona } from '../src/fixtures/console-api.js';
import { sim } from '../src/fixtures/sim-client.js';
import { CampaignPages } from '../src/pages/campaign.js';
import type { World } from '../src/fixtures/world.js';
import { Station } from '../src/pages/station.js';

interface Campaign { id: string; name: string; status: string; calling_window_start: string; wrapup_seconds: number; contacts_total: number }
const path = (id: string, rest = '') => `/proxy/agency/campaigns/${id}${rest}`;
const read = (api: ConsoleApi, id: string) => api.req<Campaign>('GET', path(id));

/** `HH:MM` in `zone`, `minutes` from now. */
function clockIn(zone: string, minutes: number): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .format(new Date(Date.now() + minutes * 60_000));
}

test('a draft with no customers does not start; stopped, it is archived and restored but never runs again', async ({ page, world, supervisorApi }) => {
  const empty = await supervisorApi.req<Campaign>('POST', '/proxy/agency/campaigns', { name: 'No customers', caller_ids: [world.callerIds[0]], telephony_provider: 'voicelink' });
  expect((await supervisorApi.raw('POST', path(empty.id, '/start'), {})).json).toMatchObject({ code: 'campaign_roster_empty' });

  const { id } = await supervisorApi.createCampaign(world, { name: 'Autumn dues', contacts: [{ name: 'Anil Kumar', phone: phoneWithPersona('01') }], start: false });
  await signIn(page, world.supervisor);
  const pages = new CampaignPages(page, world, id);
  await pages.openOverview();
  await page.getByRole('button', { name: 'Start dialling' }).click();
  await expect(page.getByText('Running', { exact: true }).first()).toBeVisible();
  expect((await supervisorApi.raw('POST', path(id, '/archive'), {})).json).toMatchObject({ code: 'campaign_not_archivable' });

  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  const ask = page.getByRole('dialog');
  await expect(ask).toContainText('A stopped campaign cannot be restarted.');
  await ask.getByRole('button', { name: 'Stop campaign' }).click();
  await expect.poll(async () => (await read(supervisorApi, id)).status, { timeout: 45_000 }).not.toMatch(/running|stopping/);
  for (const again of ['/start', '/resume']) {
    expect((await supervisorApi.raw('POST', path(id, again), {})).json, again).toMatchObject({ code: 'invalid_campaign_transition' });
  }

  await page.reload();
  await page.getByRole('button', { name: 'Archive', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Archive campaign' }).click();
  await expect.poll(async () => (await supervisorApi.raw('POST', path(id, '/archive'), {})).json['code']).toBe('campaign_archived');
  await page.goto(scoped(world, '/agency/campaigns'));
  await expect(page.getByText('No customers')).toBeVisible();
  await expect(page.getByText('Autumn dues')).toHaveCount(0);
  await page.goto(scoped(world, '/agency/campaigns/archived'));
  await expect(page.getByText('Autumn dues')).toBeVisible();
  await page.getByRole('button', { name: /^Restore/ }).click();
  await expect(page.getByText('Autumn dues')).toHaveCount(0);
  await page.goto(scoped(world, '/agency/campaigns'));
  await expect(page.getByText('Autumn dues')).toBeVisible();
});

test('Settings: a change is saved, the history says who made it, and bad settings are refused with the field named', async ({ page, world, supervisorApi }) => {
  const { id } = await supervisorApi.createCampaign(world, { name: 'Before', contacts: [{ name: 'Anil Kumar', phone: phoneWithPersona('01') }], start: false });
  await signIn(page, world.supervisor);
  await page.goto(scoped(world, `/agency/campaigns/${id}/settings`));
  await page.getByRole('textbox', { name: /Campaign name/ }).fill('After');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect.poll(async () => (await read(supervisorApi, id)).name).toBe('After');
  await expect(page.getByRole('heading', { level: 1, name: 'After' })).toBeVisible();
  // Its own entry, with both names: the supervisor made the campaign too, which is another one.
  const entry = page.locator('[data-testid^="activity-row-"]').filter({ hasText: 'Before' }).filter({ hasText: 'After' });
  // The history is written in batches, a few seconds behind the save, and the page reads it once.
  await expect(async () => {
    await page.goto(scoped(world, `/agency/campaigns/${id}/activity`));
    await expect(entry).toHaveCount(1, { timeout: 2_000 });
  }).toPass({ timeout: 20_000 });
  await expect(entry).toContainText(world.supervisor.name);

  const refused: Array<[string, Record<string, unknown>]> = [
    ['calling_window_start', { calling_window_start: '25:00' }],
    ['calling_days', { calling_days: [] }],
    ['default_timezone', { default_timezone: 'Mars/One' }],
    ['caller_ids', { caller_ids: [] }],
    ['abandonment_ceiling_pct', { abandonment_ceiling_pct: 50 }],
    ['retry_policy.busy.max_attempts', { retry_policy: { busy: { max_attempts: 99, delay_minutes: 1 } } }],
    ['disposition_catalog[0].label', { disposition_catalog: [{ code: 'a', label: '' }] }],
  ];
  for (const [field, body] of refused) {
    const r = await supervisorApi.raw('PATCH', path(id), body);
    expect(r.status, field).toBe(400);
    expect(Object.keys(r.json['details'] as object), field).toContain(field);
  }
});

test('Settings: a blank name is refused', async ({ world, supervisorApi }) => {
  const { id } = await supervisorApi.createCampaign(world, { name: 'Named', contacts: [{ name: 'Anil Kumar', phone: phoneWithPersona('01') }], start: false });
  const { status, text } = await supervisorApi.raw('PATCH', path(id), { name: '   ' });
  expect(status, text).toBe(400);
});

// Product bug: the campaign PATCH does not check `wrapup_seconds` (the column says "0 = no wrap-up").
test('Settings: a negative wrap-up is refused', async ({ world, supervisorApi }) => {
  const { id } = await supervisorApi.createCampaign(world, { name: 'Named', contacts: [{ name: 'Anil Kumar', phone: phoneWithPersona('01') }], start: false });
  const { status, text } = await supervisorApi.raw('PATCH', path(id), { wrapup_seconds: -4 });
  // Saved is the bug; any other answer is something else, and fails.
  expect([200, 400], text).toContain(status);
  test.fail(true, 'PATCH /campaigns/:id stores a negative wrap-up');
  expect(status).toBe(400);
});

const ZONE = 'Asia/Kolkata';
/** A running campaign open from `from` to `to` minutes from now in India: Anil there, Priya in Honolulu. */
async function clockCampaign(world: World, api: ConsoleApi, from: number, to: number) {
  const [here, abroad] = [phoneWithPersona('01'), phoneWithPersona('01')];
  const { id } = await api.req<Campaign>('POST', '/proxy/agency/campaigns', {
    name: 'By the clock', caller_ids: [world.callerIds[0]], telephony_provider: 'voicelink', default_timezone: ZONE,
    calling_window_start: clockIn(ZONE, from), calling_window_end: clockIn(ZONE, to), calling_days: [1, 2, 3, 4, 5, 6, 7],
    template_id: null, wrapup_seconds: 60,
  });
  const form = new FormData();
  form.append('file', new Blob([`name,phone,zone\nAnil Kumar,${here},\nPriya Shah,${abroad},Pacific/Honolulu`], { type: 'text/csv' }), 'zones.csv');
  const up = await api.req<{ s3_key: string; file_name: string }>('POST', '/proxy/agency/ingest/upload', form);
  const job = await api.req<{ job_id: string }>('POST', '/proxy/agency/ingest/jobs', { ...up, campaign_id: id, phone_column: 'phone', timezone_column: 'zone' });
  await expect.poll(async () => (await api.req<{ status: string }>('GET', `/proxy/agency/ingest/jobs/${job.job_id}`)).status).toBe('completed');
  await api.req('POST', path(id, '/agents'), { user_id: (await ConsoleApi.as(world, world.agents[0])).userId });
  await api.req('POST', path(id, '/start'), {});
  return { id, here, abroad };
}
const CALLS_START = /Calls start (at|again)/;

test('calling hours: each customer is judged on their own time zone, and the station says when the next call is', async ({ page, world, supervisorApi }) => {
  const { here, abroad } = await clockCampaign(world, supervisorApi, -60, 60);
  await signIn(page, world.agents[0]);
  const station = new Station(page);
  await station.startWork();
  await station.expectOnCallWith('Anil Kumar');
  await station.endCall();
  await station.expectWrapUp();
  await station.fileOutcome('Voicemail');
  // Priya's window is the same clock time in Honolulu, hours away: a call later, not now.
  await expect(page.getByText(/Your next call is at/)).toBeVisible({ timeout: 20_000 });
  expect(await sim.calls(here)).toHaveLength(1);
  expect(await sim.calls(abroad)).toHaveLength(0);
});

// Product bug: a customer met outside the hours is put off to that window's next opening
// (`pre-dial-gates.ts`), and changing the hours does not look at them again.
test('calling hours: widened to now, the customers put off are rung', async ({ page, world, supervisorApi }) => {
  const { id, here } = await clockCampaign(world, supervisorApi, 120, 180);
  await signIn(page, world.agents[0]);
  const station = new Station(page);
  await station.startWork();
  await expect(page.getByText(CALLS_START)).toBeVisible({ timeout: 20_000 });
  expect(await sim.calls(here)).toHaveLength(0);
  await supervisorApi.req('PATCH', path(id), { calling_window_start: clockIn(ZONE, -60), calling_window_end: clockIn(ZONE, 60) });
  test.fail(true, 'customers put off by the old calling hours stay put off when the hours are changed');
  await station.expectOnCallWith('Anil Kumar', 20_000);
});

test('retries: a busy customer is tried again until the attempts are used, and one tried once is not', async ({ page, world, supervisorApi }) => {
  const [busy, silent] = [phoneWithPersona('02'), phoneWithPersona('04')];
  const { id } = await supervisorApi.createCampaign(world, {
    name: 'Try again', contacts: [{ name: 'Busy Bala', phone: busy }, { name: 'Failed Farah', phone: silent }], agents: [world.agents[0]],
    fields: { retry_policy: { busy: { max_attempts: 3, delay_minutes: 0 }, failed: { max_attempts: 1, delay_minutes: 0 } } },
  });
  await signIn(page, world.agents[0]);
  await new Station(page).startWork();
  await expect.poll(async () => (await sim.calls(busy)).length, { timeout: 60_000 }).toBe(3);
  interface Row { phone_e164: string; state: string; attempt_count: number; last_outcome: string }
  const contact = async (phone: string) => (await supervisorApi.req<{ rows: Row[] }>('GET', path(id, '/contacts?limit=50'))).rows.find((r) => r.phone_e164 === `+91${phone}`);
  await expect.poll(async () => (await contact(busy))?.state, { timeout: 30_000 }).toBe('exhausted');
  expect(await contact(busy)).toMatchObject({ attempt_count: 3, last_outcome: 'busy' });
  await expect.poll(async () => (await contact(silent))?.state, { timeout: 30_000 }).toBe('exhausted');
  expect(await sim.calls(busy)).toHaveLength(3);
  expect(await sim.calls(silent)).toHaveLength(1);

  // A copy for the customers not reached: its own campaign, a draft, with only those customers.
  const none = await supervisorApi.raw('POST', path(id, '/retry'), { selector: { state: ['connected'] } });
  expect(none.json).toMatchObject({ code: 'retry_selection_empty' });
  const { campaign: again } = await supervisorApi.req<{ campaign: Campaign }>('POST', path(id, '/retry'), { name: 'Second try', selector: { last_outcome: ['busy'] } });
  expect(again).toMatchObject({ name: 'Second try', status: 'draft', contacts_total: 1 });
  const family = await supervisorApi.req<{ campaigns: Array<{ name: string; retry_generation: number }> }>('GET', path(again.id, '/lineage'));
  expect(family.campaigns.map((c) => [c.name, c.retry_generation])).toEqual([['Try again', 0], ['Second try', 1]]);
});
