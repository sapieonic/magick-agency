/**
 * The super-admin's feature flags (one tenant's override, its reason, the policies on the risky
 * ones, a roll-out), the usage counts after a real call, the audit log, and the super-admins
 * themselves.
 */
import { test, expect } from '../src/fixtures/test.js';
import { phoneWithPersona } from '../src/fixtures/console-api.js';
import { totpCode } from '../src/fixtures/totp.js';
import { openSuperAdmin, superAdminLoginStep, superAdminRaw } from '../src/fixtures/super-admin-session.js';
import { SUPER_ADMIN, urls } from '../src/env.js';
import { Station } from '../src/pages/station.js';
import { sim } from '../src/fixtures/sim-client.js';

test("a flag is turned off for one tenant, with a reason, and given back to the default", async ({ page, world, supervisorApi }) => {
  expect(await supervisorApi.statusOf('/proxy/agency/reports')).toBe(200);
  await openSuperAdmin(page, `/tenants/${world.tenantId}?tab=flags`);
  const state = page.getByRole('radiogroup', { name: 'Agency Reports Enabled availability' });
  await expect(state.getByRole('radio', { name: 'Inherit' })).toBeChecked();
  await state.getByRole('radio', { name: 'Off' }).click();
  // Asked first: it hides the capability from people who have it.
  await page.getByRole('alertdialog').getByRole('button', { name: 'Turn off' }).click();
  const dialog = page.getByRole('dialog', { name: 'Set Agency Reports Enabled → Off' });
  await expect(dialog.getByRole('button', { name: 'Save override' })).toBeDisabled();
  await dialog.getByLabel('Reason (required)').fill('Not in their plan');
  await dialog.getByRole('button', { name: 'Save override' }).click();
  await expect(state.getByRole('radio', { name: 'Off' })).toBeChecked();
  await expect.poll(() => supervisorApi.statusOf('/proxy/agency/reports')).toBe(403);

  await state.getByRole('radio', { name: 'Inherit' }).click();
  await expect(state.getByRole('radio', { name: 'Inherit' })).toBeChecked();
  await expect.poll(() => supervisorApi.statusOf('/proxy/agency/reports')).toBe(200);
});

test('a risky flag needs a reason and is never rolled out at once; an unknown flag or value is refused', async ({ world }) => {
  const put = (flag: string, body: Record<string, unknown>) => superAdminRaw('PUT', `/feature-flags/${flag}/overrides`, { scope_type: 'tenant', tenant_id: world.tenantId, ...body });
  expect(await put('agency_live_listen_enabled', { value: true })).toMatchObject({ status: 400, json: { code: 'flag_reason_required' } });
  expect((await put('agency_live_listen_enabled', { value: true, reason: 'Signed' })).status).toBe(200);
  const bulk = await superAdminRaw('POST', '/feature-flags/agency_live_listen_enabled/overrides/bulk', { tenant_ids: [world.tenantId], value: true, reason: 'All' });
  expect(bulk).toMatchObject({ status: 422, json: { code: 'flag_bulk_not_allowed' } });
  expect((await put('agency_no_such_flag', { value: true, reason: 'x' })).status).toBe(404);
  expect((await put('agency_reports_enabled', { value: 'yes', reason: 'x' })).status).toBe(422);
  const rolled = await superAdminRaw('POST', '/feature-flags/agency_reports_enabled/overrides/bulk', { tenant_ids: [world.tenantId, '00000000-0000-4000-8000-000000000000'], value: false, reason: 'Trial' });
  expect(rolled.text).toContain(world.tenantId);
  const { overrides } = (await superAdminRaw('GET', '/feature-flags/agency_reports_enabled')).json as { overrides: Array<{ tenant_id: string | null; value: unknown }> };
  expect(overrides.find((o) => o.tenant_id === world.tenantId)).toMatchObject({ value: false });
});

test("usage counts the tenant's call, its answer and its talk time", async ({ page, world, supervisorApi, newUserPage }) => {
  const phone = phoneWithPersona('01');
  await supervisorApi.createCampaign(world, { name: 'Counted', contacts: [{ name: 'Anil Kumar', phone }], agents: [world.agents[0]] });
  const agent = await newUserPage(world.agents[0]);
  const station = new Station(agent);
  await station.startWork();
  await station.expectOnCallWith('Anil Kumar');
  await expect.poll(async () => (await sim.calls(phone))[0]?.framesToServer ?? 0).toBeGreaterThan(100);
  await station.endCall();
  await station.expectWrapUp();
  await station.fileOutcome('Voicemail', 'break');

  await openSuperAdmin(page, '/usage');
  await page.getByRole('combobox', { name: 'Tenant' }).fill(world.tag);
  await page.getByRole('option', { name: new RegExp(world.tag) }).click();
  const row = page.getByRole('row').filter({ hasText: world.tag });
  await expect(row).toBeVisible();
  // It is ticked by the page's address, a moment after the click: `check()` looks too soon.
  await page.getByLabel('Show accounts').click();
  await expect(page.getByLabel('Show accounts')).toBeChecked();
  await expect(row).toContainText(/0:00:0[2-9]|0:00:[1-5]\d/);
  await expect(page.getByRole('row').filter({ hasText: 'Default' })).toBeVisible();

  const window = `from=${encodeURIComponent(new Date(Date.now() - 3600_000).toISOString())}&to=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`;
  const { json } = await superAdminRaw('GET', `/usage?${window}&tenant_id=${world.tenantId}`);
  expect(json).toMatchObject({ totals: { dials: 1, answered_calls: 1, connected_calls: 1 } });
  expect((json['totals'] as { talk_seconds: number }).talk_seconds).toBeGreaterThanOrEqual(2);
  // An account alone, a window back to front, and one longer than 400 days.
  expect((await superAdminRaw('GET', `/usage?${window}&account_id=${world.accountId}`)).status).toBe(400);
  expect((await superAdminRaw('GET', '/usage?from=2026-02-01T00:00:00Z&to=2026-01-01T00:00:00Z')).status).toBe(400);
  expect((await superAdminRaw('GET', '/usage?from=2024-01-01T00:00:00Z&to=2026-01-01T00:00:00Z')).status).toBe(400);
});

test('the audit log says who did what to the tenant, and filters by its action', async ({ page, world }) => {
  await superAdminRaw('PUT', `/tenants/${world.tenantId}/dialling-policy`, { allowed_calling_codes: ['91', '971'], reason: `Dubai desk ${world.tag}` });
  await openSuperAdmin(page, '/audit');
  await page.getByRole('textbox', { name: 'Resource id' }).fill(world.tenantId);
  const row = page.getByRole('row').filter({ hasText: 'Changed dialling policy' });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText(SUPER_ADMIN.email);
  const actions = async (query: string) => {
    const { json } = await superAdminRaw('GET', `/audit?resource_id=${world.tenantId}${query}`);
    return Object.values(json).filter(Array.isArray).flat().map((e: { action: string }) => e.action);
  };
  // The seed left other entries about this tenant: the filter leaves them out.
  expect((await actions('')).length).toBeGreaterThan(1);
  expect(await actions('&action=update_dialling_policy')).toEqual(['update_dialling_policy']);
  expect((await superAdminRaw('GET', '/audit?limit=5000')).status).toBe(400);
});

test('a new super-admin sets up two-step sign-in, and is shut out once removed', async ({ page, browser, world }) => {
  const email = `admin.${world.tag}@e2e.test`;
  const password = `Zx-${world.tag}-longer-than-twelve`;
  await openSuperAdmin(page, '/admins');
  await page.getByRole('button', { name: 'Add admin' }).click();
  const dialog = page.getByRole('dialog', { name: 'Create super admin' });
  await dialog.getByLabel('Name').fill('Second Admin');
  await dialog.getByLabel('Email').fill(email);
  await dialog.getByRole('textbox', { name: 'Password' }).fill(password);
  await dialog.getByRole('button', { name: 'Create admin' }).click();
  const row = page.getByRole('row').filter({ hasText: email });
  await expect(row).toContainText('Active');
  expect((await superAdminRaw('POST', '/admins', { email, password, name: 'Again' })).status).toBe(409);
  expect((await superAdminRaw('POST', '/admins', { email: `b.${email}`, password: 'short', name: 'Weak' })).status).toBe(400);

  // Their first sign-in: the set-up screen, its key in an authenticator, then the recovery codes.
  const context = await browser.newContext();
  const theirs = await context.newPage();
  await theirs.goto(`${urls.superAdmin}/login`);
  await theirs.locator('#email').fill(email);
  await theirs.locator('#password').fill(password);
  await theirs.getByRole('button', { name: 'Sign In as Admin' }).click();
  await expect(theirs.getByRole('heading', { name: 'Set up two-step sign-in' })).toBeVisible();
  const secret = (await theirs.getByTestId('mfa-secret').innerText()).replace(/\s/g, '');
  await theirs.locator('#mfa-code').fill(totpCode(secret));
  await theirs.locator('#mfa-code').press('Enter');
  await expect(theirs.getByRole('heading', { name: 'Save your recovery codes' })).toBeVisible();
  await expect(theirs.getByRole('list', { name: 'Recovery codes' }).getByRole('listitem')).toHaveCount(10);
  const recovery = (await theirs.getByRole('list', { name: 'Recovery codes' }).getByRole('listitem').first().innerText()).trim();

  // A recovery code signs in once and is then spent.
  const signIn = async (second: Record<string, string>) => {
    const first = await superAdminLoginStep('/login', { email, password });
    return superAdminLoginStep('/login/mfa/verify', { challenge_token: first.json['challenge_token'], ...second });
  };
  const session = await signIn({ recovery_code: recovery });
  expect(session.status).toBe(200);
  expect((await signIn({ recovery_code: recovery })).status).toBe(401);
  const token = session.json['token'] as string;
  expect((await superAdminRaw('GET', '/tenants', undefined, token)).status).toBe(200);

  // Nobody removes themselves, and another's two-step sign-in is reset only with one's own password.
  const { admins } = (await superAdminRaw('GET', '/admins')).json as { admins: Array<{ id: string; email: string }> };
  const root = admins.find((a) => a.email === SUPER_ADMIN.email)!;
  expect((await superAdminRaw('DELETE', `/admins/${root.id}`)).status).toBe(400);
  const them = admins.find((a) => a.email === email)!;
  expect((await superAdminRaw('POST', `/admins/${them.id}/mfa/reset`, { admin_password: 'wrong' })).status).toBe(422);

  expect((await superAdminRaw('DELETE', `/admins/${them.id}`)).status).toBe(200);
  expect((await superAdminRaw('GET', '/tenants', undefined, token)).status).toBe(401);
  expect((await superAdminLoginStep('/login', { email, password })).status).toBe(401);
  await page.reload();
  await expect(row).toContainText('Inactive');
  await context.close();
});
