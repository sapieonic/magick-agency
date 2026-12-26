/**
 * The super-admin's tenant pages: accounts, members (add, change role, revoke), an account's
 * service settings and call capacity, the dialling limits, and what each refuses.
 * (Adding a tenant is `02`, a hold `43`, the Data tab `44`.)
 */
import { test, expect, scoped, signIn } from '../src/fixtures/test.js';
import { ConsoleApi, phoneWithPersona } from '../src/fixtures/console-api.js';
import { sim } from '../src/fixtures/sim-client.js';
import { openSuperAdmin, superAdminRaw } from '../src/fixtures/super-admin-session.js';
import { SuperAdminApi } from '../src/fixtures/world.js';

test('a member is added, given another role, and loses the organisation when revoked', async ({ page, world }) => {
  const email = `new.${world.tag}@e2e.test`;
  const password = `Zx-${world.tag}-Qv9-long`;
  await sim.registerUser(email, password, 'Nila Rao');
  await openSuperAdmin(page, `/tenants/${world.tenantId}?tab=members`);

  await page.getByRole('button', { name: 'Add user' }).click();
  const add = page.getByRole('dialog', { name: 'Add user to tenant' });
  await add.getByLabel('Email').fill(email);
  await add.getByLabel('Name (optional)').fill('Nila Rao');
  await add.getByLabel('Role', { exact: true }).selectOption({ label: 'Viewer' });
  await add.getByLabel('Account (optional)').selectOption({ label: 'Default' });
  await add.getByRole('button', { name: 'Add User' }).click();
  const row = page.getByRole('row').filter({ hasText: email });
  await expect(row).toContainText('Viewer');

  const user = { email, password, name: 'Nila Rao', role: 'viewer' as const };
  const asViewer = await ConsoleApi.as(world, user);
  expect(await asViewer.statusOf('/proxy/agency/campaigns')).toBe(200);
  expect((await asViewer.raw('POST', '/users/invite', { email: 'z@e2e.test', role: 'agent', account_id: world.accountId })).status).toBe(403);

  await row.getByRole('button', { name: `Change role for ${email}` }).click();
  const change = page.getByRole('dialog', { name: 'Change role' });
  await change.getByLabel('Role', { exact: true }).selectOption({ label: 'Account admin' });
  await change.getByLabel('Reason (optional)').fill('Runs the floor now');
  await change.getByRole('button', { name: 'Change role' }).click();
  await expect(row).toContainText('Account admin');
  await expect.poll(async () => (await asViewer.raw('POST', '/users/invite', { email: `z.${world.tag}@e2e.test`, role: 'agent', account_id: world.accountId })).status).toBe(201);

  await row.getByRole('button', { name: `Revoke ${email}` }).click();
  await page.getByRole('dialog', { name: 'Revoke membership' }).getByRole('button', { name: 'Revoke' }).click();
  await expect(row).toHaveCount(0);
  // It was their only membership, so every sign-in of theirs ended with it.
  await expect.poll(() => asViewer.statusOf('/proxy/agency/campaigns')).toBe(401);
  const back = await superAdminRaw('GET', `/tenants/${world.tenantId}`);
  expect(back.text).toContain(world.owner.email);
  expect(back.text).not.toContain(email);
});

test('the last owner is neither demoted nor removed, and nobody is added twice', async ({ page, world }) => {
  await openSuperAdmin(page, `/tenants/${world.tenantId}?tab=members`);
  const row = page.getByRole('row').filter({ hasText: world.owner.email });
  await row.getByRole('button', { name: `Revoke ${world.owner.email}` }).click();
  await page.getByRole('dialog', { name: 'Revoke membership' }).getByRole('button', { name: 'Revoke' }).click();
  await expect(page.getByText('Cannot remove the last tenant owner')).toBeVisible();
  await page.reload();
  await expect(row).toContainText('Tenant owner');

  const { members } = await new SuperAdminApi().req<{ members: Array<{ id: string; email: string }> }>('GET', `/tenants/${world.tenantId}`);
  const owner = members.find((m) => m.email === world.owner.email)!;
  const demote = await superAdminRaw('PUT', `/tenants/${world.tenantId}/memberships/${owner.id}/role`, { role: 'agent' });
  expect(demote).toMatchObject({ status: 400, json: { message: 'Cannot demote the last tenant owner' } });
  const again = await superAdminRaw('POST', `/tenants/${world.tenantId}/users`, { email: world.supervisor.email, role: 'viewer', account_id: world.accountId });
  expect(again.status).toBe(409);
});

test('a second account is made for the tenant and its owner can open it', async ({ page, world, newUserPage }) => {
  await openSuperAdmin(page, `/tenants/${world.tenantId}`);
  await page.getByRole('button', { name: 'New account' }).click();
  const dialog = page.getByRole('dialog', { name: /New account in/ });
  await expect(dialog.getByRole('button', { name: 'Create account' })).toBeDisabled();
  await dialog.getByLabel('Account name').fill('Pune branch');
  await dialog.getByRole('button', { name: 'Create account' }).click();
  await expect(dialog).toBeHidden();
  const { accounts } = await new SuperAdminApi().req<{ accounts: Array<{ id: string; name: string }> }>('GET', `/tenants/${world.tenantId}/accounts`);
  const made = accounts.find((a) => a.name === 'Pune branch')!;

  const owner = await newUserPage(world.owner);
  await owner.goto(`/t/${world.tenantId}/a/${made.id}/agency/campaigns`);
  await expect(owner.getByRole('heading', { name: 'Campaigns', exact: true })).toBeVisible();
  // The supervisor's seat is in the first account only.
  const supervisor = await ConsoleApi.as(world, world.supervisor);
  expect(await supervisor.statusOf('/proxy/agency/campaigns', { tenantId: world.tenantId, accountId: made.id })).toBe(403);
});

test("an account's recording, analysis and call length are set, and its call capacity needs a sane number", async ({ page, world }) => {
  await openSuperAdmin(page, `/tenants/${world.tenantId}?tab=service`);
  await expect(page.getByRole('heading', { name: 'Account Settings' })).toBeVisible();
  const save = page.getByRole('button', { name: 'Save settings' });
  await expect(save).toBeDisabled();
  await page.getByLabel('Allow recording').check();
  await page.getByLabel('Max call duration (seconds)').fill('600');
  await page.getByLabel('Reason (optional)').fill('Signed the recording terms');
  await save.click();
  await expect(save).toBeDisabled();
  const settings = `/tenants/${world.tenantId}/accounts/${world.accountId}/settings`;
  await expect.poll(async () => (await superAdminRaw('GET', settings)).text).toMatch(/"allow_recording":true.*"webrtc_max_duration_seconds":600|"webrtc_max_duration_seconds":600.*"allow_recording":true/);
  await page.reload();
  await expect(page.getByLabel('Allow recording')).toBeChecked();
  await expect(page.getByLabel('Max call duration (seconds)')).toHaveValue('600');
  expect((await superAdminRaw('PUT', settings, { webrtc_max_duration_seconds: 5 })).status).toBe(400);

  await page.getByRole('spinbutton', { name: 'Legacy max concurrent calls for Default' }).fill('8');
  await page.getByRole('button', { name: 'Save legacy total' }).click();
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('row').filter({ hasText: 'Legacy total' }).locator('strong').first()).toHaveText('8');
  expect((await superAdminRaw('PUT', `/tenants/${world.tenantId}/accounts/${world.accountId}/concurrency`, { max_concurrent_calls: 0 })).status).toBe(400);
});

test('a saved legacy total shows at once', async ({ page, world }) => {
  // Product bug: after "Save legacy total" the Total beside it (and "Max concurrent calls" above)
  // keeps the old figure, and the button stays enabled, until the page is reloaded:
  // `handleSaveConcurrency` (TenantServiceTab.tsx) saves and never asks for the accounts again.
  await openSuperAdmin(page, `/tenants/${world.tenantId}?tab=service`);
  await page.getByRole('spinbutton', { name: 'Legacy max concurrent calls for Default' }).fill('8');
  await page.getByRole('button', { name: 'Save legacy total' }).click();
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();
  const total = page.getByRole('row').filter({ hasText: 'Legacy total' }).locator('strong').first();
  await expect(total).toHaveText(/^\d+$/);
  test.fail(true, 'a saved legacy total is not shown until the page is reloaded');
  await expect(total).toHaveText('8', { timeout: 5_000 });
});

test('call capacity is given per carrier, with a reason and the impact confirmed', async ({ page, world }) => {
  await openSuperAdmin(page, `/tenants/${world.tenantId}?tab=service`);
  await page.getByRole('button', { name: 'Manage providers' }).click();
  const dialog = page.getByRole('dialog', { name: /Provider concurrency/ });
  await dialog.getByRole('spinbutton', { name: /VoiceLink/ }).fill('4');
  const save = dialog.getByRole('button', { name: 'Save provider allocation' });
  await expect(save).toBeDisabled();
  await dialog.getByLabel('Change reason').fill('Contract signed');
  await dialog.getByRole('checkbox', { name: /I reviewed active usage/ }).check();
  await save.click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('row').filter({ hasText: 'Default' }).filter({ hasText: 'VoiceLink' })).toContainText('4');
  // A carrier the account has no number on is given nothing.
  const path = `/tenants/${world.tenantId}/accounts/${world.accountId}/concurrency`;
  const version = (await superAdminRaw('GET', path)).text.match(/"version":(\d+)/)![1];
  const plivo = await superAdminRaw('PUT', path, {
    mode: 'provider_breakdown', version: Number(version), change_reason: 'No Plivo number', providers: [{ provider: 'plivo', max_concurrent_calls: 2 }],
  });
  expect(plivo).toMatchObject({ status: 422, json: { error: 'Unusable Provider' } });
});

test('the dialling limits: a country not allowed is not dialled, hours outside the bound are refused', async ({ page, world, supervisorApi }) => {
  await openSuperAdmin(page, `/tenants/${world.tenantId}?tab=dialling`);
  const hours = page.getByRole('group', { name: 'Calling hours' });
  await hours.getByRole('checkbox').uncheck();
  const [start, end] = [hours.getByRole('textbox').nth(0), hours.getByRole('textbox').nth(1)];
  await start.fill('09:00');
  await end.fill('18:30');
  const countries = page.getByRole('group', { name: 'Countries calls may go to' });
  await countries.getByRole('checkbox').uncheck();
  await countries.getByRole('textbox').fill('44');
  await page.getByLabel('Reason for the change').fill('UK desk only');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByRole('definition').filter({ hasText: '9:00 AM to 6:30 PM' })).toBeVisible();
  await expect(page.getByRole('definition').filter({ hasText: '+44' })).toBeVisible();

  // A roster's Indian numbers are now left out of the campaign; a British one is taken.
  const path = `/tenants/${world.tenantId}/dialling-policy`;
  expect((await superAdminRaw('GET', path)).json).toMatchObject({
    effective: { calling_ceiling: { start: '09:00', end: '18:30' }, allowed_calling_codes: ['44'] },
  });
  expect((await supervisorApi.raw('GET', '/proxy/agency/dialling-limits')).text).toContain('09:00');
  const indian = phoneWithPersona('01');
  const campaign = await supervisorApi.createCampaign(world, {
    name: 'UK desk', start: false,
    contacts: [{ name: 'Indian number', phone: indian }, { name: 'British number', phone: '+442079460123' }],
  });
  const listed = await supervisorApi.raw('GET', `/proxy/agency/campaigns/${campaign.id}/contacts`);
  expect(listed.text).toContain('+442079460123');
  expect(listed.text).not.toContain(indian);

  // No reason, nothing to change, and hours that end before they start.
  expect((await superAdminRaw('PUT', path, { allowed_calling_codes: null })).status).toBe(400);
  expect((await superAdminRaw('PUT', path, { reason: 'Nothing' })).status).toBe(400);
  expect((await superAdminRaw('PUT', path, { calling_ceiling: { start: '18:00', end: '09:00' }, reason: 'Backwards' })).status).toBe(400);
  expect((await superAdminRaw('PUT', path, { max_abandonment_ceiling_pct: 0, reason: 'None' })).status).toBe(400);
});

test('the users page finds a person across organisations, and the tenant list searches by name', async ({ page, world }) => {
  await openSuperAdmin(page, '/users');
  await page.getByRole('textbox', { name: 'Search users' }).fill(world.agents[0].email);
  await expect(page.getByRole('row').filter({ hasText: world.agents[0].email })).toContainText('(Agent)');
  await expect(page.getByRole('row').filter({ hasText: world.agents[1].email })).toHaveCount(0);
  await page.goto(page.url().replace('/users', '/tenants').replace(/\?.*/, ''));
  await page.getByRole('searchbox', { name: 'Search tenants' }).fill(world.tag);
  await expect(page.getByRole('row').filter({ hasText: world.tag })).toHaveCount(1);
  await page.getByRole('searchbox', { name: 'Search tenants' }).fill('nobody-by-this-name');
  await expect(page.getByRole('row').filter({ hasText: world.tag })).toHaveCount(0);
  expect((await superAdminRaw('GET', '/tenants/00000000-0000-4000-8000-000000000000')).status).toBe(404);
});

test('a member removed by the super-admin is put out of the console', async ({ page, world }) => {
  await signIn(page, world.supervisor);
  await page.goto(scoped(world, '/agency/campaigns'));
  await expect(page.getByRole('heading', { name: 'Campaigns', exact: true })).toBeVisible();
  const { members } = await new SuperAdminApi().req<{ members: Array<{ id: string; email: string }> }>('GET', `/tenants/${world.tenantId}`);
  const m = members.find((x) => x.email === world.supervisor.email)!;
  expect((await superAdminRaw('DELETE', `/tenants/${world.tenantId}/memberships/${m.id}`)).status).toBe(200);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Campaigns', exact: true })).toBeHidden();
  await expect(page).not.toHaveURL(new RegExp(`/t/${world.tenantId}/a/${world.accountId}/agency/campaigns`));
});
