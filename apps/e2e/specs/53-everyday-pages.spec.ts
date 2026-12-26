/**
 * The pages people open in an ordinary week that no other spec opens: a forgotten password, an
 * agent's own figures and calls, a campaign's other tabs, the inbound summary, an organisation's
 * templates, renaming an account, the settings that only say how things stand; and floor assist off.
 */
import { test, expect, scoped, signIn } from '../src/fixtures/test.js';
import { openInbound, seedCarrier } from '../src/fixtures/carriers.js';
import { ConsoleApi, phoneWithPersona } from '../src/fixtures/console-api.js';
import { sim } from '../src/fixtures/sim-client.js';
import { workCalls } from '../src/fixtures/worked-calls.js';
import { addMember, setFlag } from '../src/fixtures/world.js';
import { Station } from '../src/pages/station.js';

test('a forgotten password: an address nobody has is told so, a member is sent the link', async ({ page, world }) => {
  await page.goto('/login');
  await page.getByRole('button', { name: /^Forgot/ }).click();
  await page.locator('#agency-forgot-email').fill(`nobody.${world.tag}@e2e.test`);
  await page.getByRole('button', { name: 'Send reset link' }).click();
  await expect(page.getByRole('alert')).toHaveText('No account found with this email address');
  await page.locator('#agency-forgot-email').fill(world.supervisor.email);
  const asked = page.waitForRequest((r) => r.url().includes('accounts:sendOobCode'));
  await page.getByRole('button', { name: 'Send reset link' }).click();
  expect((await asked).postDataJSON()).toMatchObject({ requestType: 'PASSWORD_RESET', email: world.supervisor.email });
  await expect(page.getByText('We sent a password reset link to')).toBeVisible();
  await page.getByRole('button', { name: 'Back to sign in' }).click();
  await expect(page.locator('#agency-password')).toBeVisible();
});

test('after a call: the agent’s own figures and calls, and the campaign’s other tabs, all show it', async ({ page, world, supervisorApi, newUserPage }) => {
  const phone = phoneWithPersona('01');
  const { id } = await supervisorApi.createCampaign(world, { name: 'Everyday', contacts: [{ name: 'Anil Kumar', phone }], agents: [world.agents[0]] });
  await workCalls(page, world.agents[0], ['Voicemail'], { talkMs: 2_500 });

  await page.goto(scoped(world, '/dialer/performance'));
  await expect(page.getByRole('heading', { name: 'My performance' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Campaigns you have worked' })).toContainText('Everyday');
  await page.goto(scoped(world, '/dialer/attempts'));
  await expect(page.getByRole('row').filter({ hasText: 'Anil Kumar' })).toContainText('Voicemail');
  // Their colleague has none of it.
  const ravi = await newUserPage(world.agents[1]);
  await ravi.goto(scoped(world, '/dialer/attempts'));
  await expect(ravi.getByRole('heading', { name: 'My calls' })).toBeVisible();
  await expect(ravi.getByText(/No calls/i).first()).toBeVisible();
  await expect(ravi.getByRole('row').filter({ hasText: 'Anil Kumar' })).toHaveCount(0);

  const sup = await newUserPage(world.supervisor);
  await sup.goto(scoped(world, `/agency/campaigns/${id}/calls`));
  await expect(sup.getByRole('main')).toContainText('Voicemail');
  await sup.goto(scoped(world, `/agency/campaigns/${id}/health`));
  await expect(sup.getByRole('heading', { name: 'Everyday' })).toBeVisible();
  const activity = await supervisorApi.raw('GET', `/proxy/agency/campaigns/${id}/activity.csv`);
  expect(activity.status).toBe(200);
  expect(activity.text).toContain(world.supervisor.name);
});

test('a campaign’s callbacks and live calls: both on their own tabs, the live one gone when it ends', async ({ page, world, supervisorApi, newUserPage }) => {
  await setFlag(world, 'agency_live_listen_enabled', true);
  const phone = phoneWithPersona('01');
  const { id } = await supervisorApi.createCampaign(world, { name: 'Right now', contacts: [{ name: 'Anil Kumar', phone }], agents: [world.agents[0]] });
  await signIn(page, world.agents[0]);
  await new Station(page).startWork();
  await new Station(page).expectOnCallWith('Anil Kumar');
  const sup = await newUserPage(world.supervisor);
  await sup.goto(scoped(world, `/agency/campaigns/${id}/calls/live`));
  const live = sup.getByRole('row').filter({ hasText: 'Anil Kumar' });
  await expect(live).toContainText(world.agents[0].name);
  await sim.hangup(phone);
  await expect(live).toHaveCount(0, { timeout: 30_000 });
  await sup.goto(scoped(world, `/agency/campaigns/${id}/callbacks`));
  await expect(sup.getByRole('main')).toContainText('No callback booked for this range is waiting to be dialled.');
});

test('the inbound summary counts a caller nobody could take; an agent may not read it', async ({ page, world, supervisorApi }) => {
  const line = await openInbound(supervisorApi, await seedCarrier(world, 'plivo'), { queue_max_wait_seconds: 10, sticky_wait_seconds: 5 });
  await signIn(page, world.supervisor);
  await page.goto(scoped(world, '/agency/inbound/summary'));
  await expect(page.getByText('No inbound calls on these days')).toBeVisible();
  const phone = phoneWithPersona('01');
  await sim.ringInbound(`+91${phone}`, line.number);
  await expect.poll(async () => (await supervisorApi.req<{ rows: unknown[] }>('GET', '/proxy/agency/inbound/missed?status=open')).rows.length, { timeout: 40_000 }).toBe(1);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Inbound summary' })).toBeVisible();
  await expect(page.getByTestId('summary-calls')).toContainText('1 while open');
  await expect(page.getByTestId('summary-answered')).toContainText('0 of 1 while open');
  const window = `from=${encodeURIComponent(new Date(Date.now() - 3600_000).toISOString())}&to=${encodeURIComponent(new Date().toISOString())}`;
  const agent = await ConsoleApi.as(world, world.agents[0]);
  expect((await agent.raw('GET', `/proxy/agency/inbound/summary?${window}`)).status).toBe(403);
});

test('an organisation’s template is every account’s to use and the organisation’s alone to change', async ({ page, world, supervisorApi, newUserPage }) => {
  const admin = await addMember(world, 'tenant_admin', 'Admin');
  const T = '/proxy/agency/campaign-templates';
  const body = { scope: 'organisation', name: 'House rules', sections: { hours: { calling_window_start: '10:00', calling_window_end: '18:00', calling_days: [1, 2], default_timezone: 'Asia/Kolkata' } } };
  const asOrganisation = { inAccount: false };
  expect((await supervisorApi.raw('POST', T, body, asOrganisation)).status).toBe(403);
  const adminApi = await ConsoleApi.as(world, admin);
  const created = await adminApi.raw('POST', T, body, asOrganisation);
  expect(created.status, created.text).toBe(201);
  const made = created.json as { id: string; version: number };
  await signIn(page, admin);
  await page.goto(scoped(world, '/settings/organisation-campaign-templates'));
  await expect(page.getByRole('list', { name: 'Organisation templates' })).toContainText('House rules');
  await page.getByRole('link', { name: 'Edit House rules' }).click();
  await expect(page.getByRole('heading', { name: /House rules/ })).toBeVisible();
  await page.getByRole('button', { name: /history/i }).click();
  await expect(page.getByRole('region', { name: 'History' })).toContainText(/version 1/i);

  const sup = await newUserPage(world.supervisor);
  await sup.goto(scoped(world, '/settings/campaign-templates'));
  await expect(sup.getByTestId(`template-row-${made.id}`)).toContainText('House rules');
  await expect(sup.getByRole('link', { name: 'Edit House rules' })).toHaveCount(0);
  expect((await supervisorApi.raw('PUT', `${T}/${made.id}`, { name: 'Mine now', description: null, based_on_template_id: null, sections: {}, expected_version: made.version })).status).toBe(403);
  const campaign = await supervisorApi.req<{ calling_days: number[] }>('POST', '/proxy/agency/campaigns', { name: 'By the house', caller_ids: [world.callerIds[0]], telephony_provider: 'voicelink', template_id: made.id });
  expect(campaign.calling_days).toEqual([1, 2]);
});

test('an account is renamed by an organisation admin; a supervisor is not offered it', async ({ page, world, newUserPage }) => {
  const admin = await addMember(world, 'tenant_admin', 'Admin');
  const name = `North ${world.tag}`;
  await signIn(page, admin);
  await page.goto(scoped(world, '/settings/accounts'));
  await page.getByRole('button', { name: /^Rename/ }).first().click();
  await page.getByRole('main').getByRole('textbox').last().fill(name);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByTestId(`account-row-${world.accountId}`)).toContainText(name);
  const sup = await newUserPage(world.supervisor);
  await sup.goto(scoped(world, '/settings/accounts'));
  await expect(sup.getByTestId(`account-row-${world.accountId}`)).toContainText(name);
  await expect(sup.getByRole('button', { name: /^Rename/ })).toHaveCount(0);
});

test('settings that say how things stand: listening and talking style on or off, and the soft phone’s own', async ({ page, world, supervisorApi }) => {
  await setFlag(world, 'agency_live_listen_enabled', true);
  await setFlag(world, 'agency_talking_style_enabled', true);
  await signIn(page, world.supervisor);
  await page.goto(scoped(world, '/settings/listening'));
  await expect(page.getByTestId('listening-setting-state')).toContainText(/on/i);
  await page.goto(scoped(world, '/settings/talking-style'));
  await expect(page.getByTestId('talking-style-calls-read')).toBeVisible();
  await page.goto(scoped(world, '/settings/softphone'));
  await expect(page.getByTestId('softphone-settings-dnc-agents')).not.toBeChecked();
  await page.locator('label').filter({ has: page.getByTestId('softphone-settings-dnc-agents') }).click();
  await page.getByTestId('softphone-settings-save').click();
  await expect.poll(async () => (await supervisorApi.raw('GET', '/proxy/agency/softphone/settings')).text).toContain('"agents_may_override_dnc":true');
  await page.reload();
  await expect(page.getByTestId('softphone-settings-dnc-agents')).toBeChecked();
});

test('floor assist off: the agent has no Need help, and neither asking nor a message is taken', async ({ page, world, supervisorApi }) => {
  const { id } = await supervisorApi.createCampaign(world, { name: 'On their own', contacts: [{ name: 'Anil Kumar', phone: phoneWithPersona('01') }], agents: [world.agents[0]] });
  await setFlag(world, 'agency_floor_assist_enabled', false);
  const asha = await ConsoleApi.as(world, world.agents[0]);
  await signIn(page, world.agents[0]);
  const station = new Station(page);
  await station.startWork();
  await station.expectOnCallWith('Anil Kumar');
  await expect(page.getByTestId('need-help-button')).toHaveCount(0);
  const session = /"session_id":"([0-9a-f-]{36})"/.exec((await supervisorApi.raw('GET', `/proxy/agency/campaigns/${id}/stats`)).text)![1];
  expect(await asha.raw('POST', `/proxy/agency/sessions/${session}/help`, {})).toMatchObject({ status: 403, json: { code: 'floor_assist_disabled' } });
  expect(await supervisorApi.raw('POST', `/proxy/agency/sessions/${session}/messages`, { text: 'Hello' })).toMatchObject({ status: 403, json: { code: 'floor_assist_disabled' } });
});
