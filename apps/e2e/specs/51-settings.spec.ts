/**
 * Settings: each choice is kept and does what it says (theme, report mails, the calls rule and the
 * calling hours, the call summaries' setups), and who may not change it.
 */
import { test, expect, scoped, signIn } from '../src/fixtures/test.js';
import { analysisOn } from '../src/fixtures/call-analysis.js';
import { ConsoleApi, phoneWithPersona } from '../src/fixtures/console-api.js';
import { ZONE, day } from '../src/fixtures/dates.js';
import { sim } from '../src/fixtures/sim-client.js';

test('the theme is dark after a reload, in this browser alone', async ({ page, world, newUserPage }) => {
  await signIn(page, world.supervisor);
  await page.goto(scoped(world, '/settings/profile'));
  const theme = page.getByRole('group', { name: 'Theme' });
  const background = (p: typeof page) => p.evaluate(() => getComputedStyle(document.body).backgroundColor);
  await theme.getByRole('radio', { name: 'Light' }).check();
  const light = await background(page);
  await theme.getByRole('radio', { name: 'Dark' }).check();
  await expect.poll(() => background(page)).not.toBe(light);
  const dark = await background(page);
  await page.reload();
  await expect(theme.getByRole('radio', { name: 'Dark' })).toBeChecked();
  expect(await background(page)).toBe(dark);
  const other = await newUserPage(world.supervisor);
  await other.goto(scoped(world, '/settings/profile'));
  await expect(other.getByRole('group', { name: 'Theme' }).getByRole('radio', { name: 'Dark' })).not.toBeChecked();
});

test('"Report ready" off: the report is made and its mail is not sent, to them alone', async ({ page, world, supervisorApi }) => {
  await signIn(page, world.supervisor);
  await page.goto(scoped(world, '/settings/notifications'));
  const ready = page.getByRole('switch', { name: /^Report ready/ });
  const save = page.getByRole('button', { name: 'Save changes' });
  const set = async (on: boolean) => {
    await expect(ready).toBeChecked({ checked: !on });
    await ready.setChecked(on);
    await save.click();
    await expect.poll(async () => {
      const { events } = (await supervisorApi.raw('GET', '/notifications/preferences')).json as { events: Array<{ key: string; enabled: boolean }> };
      return events.find((e) => e.key === 'agency.report.ready')?.enabled;
    }).toBe(on);
  };
  const report = async (by: ConsoleApi) => {
    const r = await by.raw('POST', '/proxy/agency/reports', { kind: 'account', subject_id: world.accountId, from: day(-6), to: day(), timezone: ZONE, formats: ['xlsx'], email_me: true });
    expect(r.status, r.text).toBe(202);
    await expect.poll(async () => (await by.raw('GET', `/proxy/agency/reports/${String(r.json['id'])}`)).json['status'], { timeout: 30_000 }).toBe('ready');
    return String(r.json['id']);
  };
  const mailed = async (to: string) => (await sim.mail(to)).map((m) => m.text).filter((t) => t.includes('/agency/reports/'));
  await report(supervisorApi);
  await expect.poll(async () => (await mailed(world.supervisor.email)).length, 'on by default').toBe(1);
  await set(false);
  await report(supervisorApi);
  // The owner asks after them and is mailed: the supervisor's turn has passed.
  await report(await ConsoleApi.as(world, world.owner));
  await expect.poll(async () => (await mailed(world.owner.email)).length).toBe(1);
  expect(await mailed(world.supervisor.email)).toHaveLength(1);
});

test('calls settings: every call in a campaign is asked for twice and kept; the calling hours are checked; an agent has no say', async ({ page, world, supervisorApi }) => {
  const base = '/proxy/agency/call-settings';
  const required = async () => ((await supervisorApi.raw('GET', base)).json['settings'] as { require_campaign: boolean }).require_campaign;
  expect(await required()).toBe(false);
  await signIn(page, world.supervisor);
  await page.goto(scoped(world, '/settings/calls'));
  await page.getByTestId('calls-require-switch').click();
  expect(await required(), 'nothing changes before it is confirmed').toBe(false);
  await page.getByTestId('calls-confirm-on').click();
  await expect.poll(required).toBe(true);
  await page.reload();
  await expect(page.getByRole('switch', { name: /Every call must belong to a campaign/ })).toHaveAttribute('aria-checked', 'true');

  const hours = (body: Record<string, unknown>, api = supervisorApi) => api.raw('PUT', `${base}/calling-window`, { start: '10:00', end: '18:00', days: [1, 2, 3], timezone: ZONE, ...body });
  for (const bad of [{ end: '10:00' }, { start: '9am' }, { days: [] }, { days: [1, 1] }, { timezone: 'India' }]) expect((await hours(bad)).status, JSON.stringify(bad)).toBe(400);
  const kept = await hours({});
  expect(kept.status, kept.text).toBe(200);
  await page.reload();
  await expect(page.getByRole('radio', { name: 'Only between these hours' })).toBeChecked();
  expect((await supervisorApi.raw('GET', base)).text).toContain('"10:00"');

  const agent = await ConsoleApi.as(world, world.agents[0]);
  expect((await agent.raw('PUT', base, { require_campaign: false })).status).toBe(403);
  expect((await hours({}, agent)).status).toBe(403);
  expect(await required()).toBe(true);
});

test('a call summary setup is made, edited, and protected; an agent and a bad field are refused', async ({ page, world, supervisorApi }) => {
  const fields = await analysisOn(world, supervisorApi);
  const base = '/proxy/call-analysis-profiles';
  await signIn(page, world.supervisor);
  await page.goto(scoped(world, '/settings/call-summaries'));
  await expect(page.getByRole('cell', { name: 'Collections', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'New summary' }).click();
  await page.getByRole('textbox', { name: /name/i }).first().fill('Surveys');
  await page.getByRole('button', { name: /^(Create|Save)/ }).last().click();
  await expect(page.getByRole('cell', { name: 'Surveys', exact: true })).toBeVisible();
  const make = (body: Record<string, unknown>) => supervisorApi.raw('POST', base, body);
  expect((await make({ name: 'Surveys' })).status, 'a name twice').toBe(409);
  expect((await make({ name: 'Bad', custom_dimensions: [{ key: 'Not Snake', description: 'x', type: 'boolean' }] })).status).toBe(400);
  expect((await make({ name: 'Bad', custom_dimensions: [{ key: 'mood', description: 'x', type: 'enum', options: ['one'] }] })).status).toBe(400);
  const agent = await ConsoleApi.as(world, world.agents[0]);
  expect((await agent.raw('POST', base, { name: 'Mine' })).status).toBe(403);

  const edit = () => supervisorApi.raw('PUT', `${base}/${fields.analysis_profile_id}`, { context: 'Loans of a made-up bank' });
  expect((await edit()).status).toBe(200);
  // A campaign's own setup is not replaced or taken from under it.
  const { profiles, data } = (await supervisorApi.raw('GET', base)).json as Record<string, Array<{ id: string; name: string; context?: string }>>;
  const collections = (profiles ?? data)!.find((p) => p.name === 'Collections')!;
  await supervisorApi.createCampaign(world, { name: 'Summarised', contacts: [{ name: 'A', phone: phoneWithPersona('01') }], start: false, fields: { ...fields, analysis_profile_id: collections.id } });
  expect(await supervisorApi.raw('PUT', `${base}/${collections.id}`, { context: 'Another' })).toMatchObject({ status: 409, json: { code: 'profile_in_use_by_agency_campaign' } });
  expect((await supervisorApi.raw('DELETE', `${base}/${collections.id}`)).status).toBe(409);
});

test('phone numbers: a supervisor is told who may change them, the organisation owner sees them', async ({ page, world, newUserPage }) => {
  await signIn(page, world.supervisor);
  await page.goto(scoped(world, '/settings/phone-numbers'));
  await expect(page.getByText(/Only an admin with access to the whole organisation can/)).toBeVisible();
  const owner = await newUserPage(world.owner);
  await owner.goto(scoped(world, '/settings/phone-numbers'));
  await expect(owner.getByText(/Only an admin with access to the whole organisation can/)).toHaveCount(0);
  await expect(owner.locator('main')).toContainText(world.callerIds[0]!.slice(-4));
});
