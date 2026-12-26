/**
 * A tenant put on hold by the super-admin (docs/tenant-access.md): its users read and export,
 * its campaigns pause, every change is refused 423, the banner says why to each audience; and
 * full access given back.
 */
import { test, expect, scoped, signIn } from '../src/fixtures/test.js';
import { ConsoleApi, phoneWithPersona } from '../src/fixtures/console-api.js';
import { openSuperAdmin, superAdminRaw } from '../src/fixtures/super-admin-session.js';
import { seedWorld } from '../src/fixtures/world.js';
import { ZONE, day } from '../src/fixtures/dates.js';
import { sim } from '../src/fixtures/sim-client.js';
import { Station } from '../src/pages/station.js';

test('a hold pauses the campaigns, tells supervisors and agents, and is lifted', async ({ page, world, supervisorApi, newUserPage }) => {
  const campaign = await supervisorApi.createCampaign(world, {
    name: 'Held campaign', contacts: [{ name: 'Anil Kumar', phone: phoneWithPersona('01') }],
  });
  const status = async () => (await supervisorApi.req<{ status: string }>('GET', `/proxy/agency/campaigns/${campaign.id}`)).status;
  expect(await status()).toBe('running');

  await openSuperAdmin(page, `/tenants/${world.tenantId}?tab=access`);
  await page.getByRole('radio', { name: 'Read-only' }).check();
  await page.getByLabel('Reason', { exact: true }).selectOption({ label: 'Payment due' });
  // The reason writes a message, which is then the operator's to edit.
  const message = page.getByLabel('Message to supervisors and admins');
  await expect(message).toHaveValue(/a payment is due/);
  await message.fill(`On hold for the March invoice (${world.tag}).`);
  await page.getByLabel('Internal note').fill('Called twice, no answer');
  await page.getByRole('button', { name: 'Put on hold' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Put on hold' }).click();
  await expect(page.getByText('On hold').first()).toBeVisible();
  await expect.poll(status).toBe('paused');

  const sup = await newUserPage(world.supervisor);
  await sup.goto(scoped(world, '/agency/campaigns'));
  await expect(sup.getByTestId('tenant-access-banner')).toContainText(`On hold for the March invoice (${world.tag}).`);
  await expect(sup.locator('body')).not.toContainText('Called twice');
  await expect(sup.getByRole('link', { name: 'Held campaign' }).first()).toBeVisible();

  // Agents hear the standard words, not the reason.
  const agent = await newUserPage(world.agents[0]);
  await expect(agent.getByTestId('tenant-access-banner').first()).toContainText('Your organisation’s account is on hold. Please speak to your supervisor.');
  await expect(agent.locator('body')).not.toContainText('March invoice');

  await page.getByRole('radio', { name: 'Active' }).check();
  await page.getByRole('button', { name: /^Restore/ }).click();
  await page.getByRole('dialog').or(page.getByRole('alertdialog')).getByRole('button', { name: 'Restore access' }).click();
  await expect(page.getByTestId('tenant-access-summary').getByText('Full access.')).toBeVisible();
  // The campaign waits for a supervisor, who may now resume it.
  expect(await status()).toBe('paused');
  await expect.poll(async () => (await supervisorApi.raw('POST', `/proxy/agency/campaigns/${campaign.id}/resume`)).status).toBeLessThan(300);
  await sup.reload();
  await expect(sup.getByRole('link', { name: 'Held campaign' }).first()).toBeVisible();
  await expect(sup.getByTestId('tenant-access-banner')).toHaveCount(0);
});

test('on hold, every change is refused 423 while reading, exporting and stopping still work', async ({ world, supervisorApi }) => {
  const phone = phoneWithPersona('01');
  const campaign = await supervisorApi.createCampaign(world, { name: 'Read only now', contacts: [{ name: 'Anil Kumar', phone }] });
  const other = await seedWorld('Not on hold');
  const hold = await superAdminRaw('PUT', `/tenants/${world.tenantId}/access`, {
    level: 'read_only', reason: 'trial_ended', message: 'Your trial has ended.', agent_message: null, internal_note: null,
  });
  expect(hold).toMatchObject({ status: 200, json: { campaigns_paused: [campaign.id] } });

  const id = campaign.id;
  const refused: Array<[string, string, unknown?]> = [
    ['POST', `/proxy/agency/campaigns/${id}/resume`],
    ['PATCH', `/proxy/agency/campaigns/${id}`, { name: 'Renamed' }],
    ['POST', '/proxy/agency/campaigns', { name: 'New one' }],
    ['POST', '/dnc', { phone_numbers: [`+91${phone}`] }],
    ['POST', '/users/invite', { email: 'late@e2e.test', role: 'agent', account_id: world.accountId }],
    ['PUT', '/proxy/agency/softphone/settings', {}],
    ['PUT', '/proxy/agency/call-settings', {}],
  ];
  for (const [method, path, body] of refused) {
    await expect.poll(async () => (await supervisorApi.raw(method, path, body)).status, { message: `${method} ${path}` }).toBe(423);
  }
  const words = await supervisorApi.raw('PATCH', `/proxy/agency/campaigns/${id}`, { name: 'Renamed' });
  expect(words.json).toMatchObject({ code: 'tenant_read_only' });
  expect((await supervisorApi.req<{ name: string }>('GET', `/proxy/agency/campaigns/${id}`)).name).toBe('Read only now');

  for (const path of ['/proxy/agency/campaigns', `/proxy/agency/campaigns/${id}/contacts`, '/dnc', '/proxy/agency/reports']) {
    expect(await supervisorApi.statusOf(path), path).toBe(200);
  }
  const search = await supervisorApi.raw('POST', '/proxy/agency/customers/search', { by: 'phone', value: phone });
  expect(search.status, search.text).toBe(200);
  // A customer's wish to be forgotten is met whatever the account owes.
  expect((await supervisorApi.raw('POST', '/proxy/agency/customers/erase', { search_id: search.json['search_id'], add_to_dnc: true })).status).toBe(200);
  const report = await supervisorApi.raw('POST', '/proxy/agency/reports', {
    kind: 'account', subject_id: world.accountId, from: day(-6), to: day(), timezone: ZONE, formats: ['xlsx'],
  });
  expect(report.status, report.text).toBe(202);
  // The hold paused it already, so Pause is answered by the campaign's own rule, not by the hold.
  expect((await supervisorApi.raw('POST', `/proxy/agency/campaigns/${id}/pause`)).json).toMatchObject({ code: 'invalid_campaign_transition' });
  expect((await supervisorApi.raw('POST', `/proxy/agency/campaigns/${id}/stop`)).status).toBeLessThan(300);

  // The next organisation is untouched.
  const theirs = await ConsoleApi.as(other, other.supervisor);
  expect((await theirs.raw('POST', '/dnc', { phone_numbers: [`+91${phone}`], account_id: other.accountId })).status).toBeLessThan(300);
});

test('a call in progress is finished and filed after the hold, and no other follows', async ({ page, world, supervisorApi }) => {
  const [first, second] = [phoneWithPersona('01'), phoneWithPersona('01')];
  const campaign = await supervisorApi.createCampaign(world, {
    name: 'Mid call', agents: [world.agents[0]],
    contacts: [{ name: 'First Customer', phone: first }, { name: 'Second Customer', phone: second }],
  });
  const station = new Station(page);
  await signIn(page, world.agents[0]);
  await station.startWork();
  await expect(page.getByText('On call', { exact: true })).toBeVisible({ timeout: 60_000 });
  expect((await superAdminRaw('PUT', `/tenants/${world.tenantId}/access`, {
    level: 'read_only', reason: 'other', message: 'On hold.', agent_message: 'Please finish your call.', internal_note: null,
  })).status).toBe(200);
  await expect(page.getByTestId('tenant-access-banner')).toContainText('Please finish your call.', { timeout: 60_000 });
  await station.endCall();
  await station.expectWrapUp();
  await station.fileOutcome('Voicemail', 'next');
  expect((await supervisorApi.req<{ status: string }>('GET', `/proxy/agency/campaigns/${campaign.id}`)).status).toBe('paused');
  // Long enough for several pacing rounds: the second customer would have been rung by now.
  await page.waitForTimeout(5_000);
  const calls = [...await sim.calls(first), ...await sim.calls(second)];
  expect(calls).toHaveLength(1);
  const { rows } = await supervisorApi.req<{ rows: Array<{ last_disposition: string | null }> }>('GET', `/proxy/agency/campaigns/${campaign.id}/contacts`);
  expect(rows.filter((r) => r.last_disposition === 'voicemail')).toHaveLength(1);
});

test('a hold needs a reason and a message, and an unknown organisation is not found', async ({ world }) => {
  const put = (id: string, body: unknown) => superAdminRaw('PUT', `/tenants/${id}/access`, body);
  const good = { level: 'read_only', reason: 'other', message: 'On hold.', agent_message: null, internal_note: null };
  for (const bad of [{ ...good, message: ' ' }, { ...good, reason: 'because' }, { ...good, level: 'deleted' }, { ...good, message: 'x'.repeat(501) }]) {
    expect((await put(world.tenantId, bad)).status, JSON.stringify(bad).slice(0, 80)).toBe(400);
  }
  expect((await put('00000000-0000-4000-8000-000000000000', good)).status).toBe(404);
  expect((await superAdminRaw('GET', `/tenants/${world.tenantId}/access`)).json).toMatchObject({ level: 'active' });
});
