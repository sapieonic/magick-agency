/**
 * The super-admin's number inventory (add, refuse a duplicate, assign, unassign, retire,
 * reactivate) and a tenant's own carrier account (refused with a wrong secret, synced, disabled,
 * enabled, rotated, revoked), with what each does to the tenant's campaigns.
 */
import { test, expect } from '../src/fixtures/test.js';
import { phoneWithPersona } from '../src/fixtures/console-api.js';
import { seedPlivoAccount } from '../src/fixtures/predictive.js';
import { sim } from '../src/fixtures/sim-client.js';
import { openSuperAdmin, superAdminRaw } from '../src/fixtures/super-admin-session.js';
import { Station } from '../src/pages/station.js';
import { SuperAdminApi, uniqueE164 } from '../src/fixtures/world.js';

const numberId = async (phone: string): Promise<string> => {
  const { json } = await superAdminRaw('GET', '/phone-numbers');
  const row = (json['phone_numbers'] as Array<{ id: string; phone_number: string }>).find((n) => n.phone_number === phone);
  if (!row) throw new Error(`${phone} is not in the inventory`);
  return row.id;
};

test('a number is added, refused a second time, assigned to the tenant and taken away', async ({ page, world, supervisorApi }) => {
  const phone = uniqueE164();
  await openSuperAdmin(page, '/phone-numbers');
  const add = async () => {
    await page.getByRole('button', { name: 'Add number' }).first().click();
    const dialog = page.getByRole('dialog', { name: 'Add phone number' });
    await dialog.getByPlaceholder('+919876543210').fill(phone);
    await dialog.getByLabel('Provider').selectOption({ label: 'Swar (VoiceLink)' });
    await dialog.getByPlaceholder('e.g. Primary, Collections').fill('Collections desk');
    await dialog.getByRole('button', { name: 'Add number' }).click();
    return dialog;
  };
  await expect(await add()).toBeHidden();
  await page.getByRole('textbox', { name: 'Search phone numbers' }).fill(phone);
  await expect(page.getByRole('row').filter({ hasText: phone })).toContainText('Collections desk');
  await expect((await add()).getByText(`Phone number ${phone} already exists`)).toBeVisible();

  await page.goto(page.url().replace(/\/phone-numbers.*/, `/tenants/${world.tenantId}`));
  await page.getByRole('button', { name: 'Assign number' }).click();
  const assign = page.getByRole('dialog', { name: 'Assign phone number' });
  await expect(assign.getByRole('option', { name: phone })).toBeAttached();
  await assign.getByLabel('Phone Number').selectOption({ label: `${phone} (Swar (VoiceLink)) - Collections desk` });
  await assign.getByRole('button', { name: 'Assign', exact: true }).click();
  await expect(page.getByRole('row').filter({ hasText: phone })).toBeVisible();
  const callerIds = () => supervisorApi.raw('GET', '/phone-numbers');
  await expect.poll(async () => (await callerIds()).text).toContain(phone);

  const id = await numberId(phone);
  // Twice to one tenant is refused, and a number in use is not retired.
  expect((await superAdminRaw('POST', `/phone-numbers/${id}/assign`, { tenant_id: world.tenantId })).status).toBe(409);
  expect((await superAdminRaw('DELETE', `/phone-numbers/${id}`)).status).toBe(409);

  await page.getByRole('button', { name: `Unassign ${phone}` }).click();
  await page.getByRole('dialog', { name: 'Unassign phone number' }).getByRole('button', { name: 'Unassign' }).click();
  await expect(page.getByRole('row').filter({ hasText: phone })).toHaveCount(0);
  await expect.poll(async () => (await callerIds()).text).not.toContain(phone);

  // Retired: not to be assigned until it is reactivated.
  expect((await superAdminRaw('DELETE', `/phone-numbers/${id}`)).status).toBe(200);
  expect(await superAdminRaw('POST', `/phone-numbers/${id}/assign`, { tenant_id: world.tenantId })).toMatchObject({ status: 400, json: { message: 'Phone number is not active' } });
  expect((await superAdminRaw('POST', `/phone-numbers/${id}/reactivate`)).status).toBe(200);
  expect((await superAdminRaw('POST', `/phone-numbers/${id}/assign`, { tenant_id: world.tenantId })).status).toBe(201);
});

test('a number that is no number, or on no carrier, is refused', async () => {
  const voicelink = await new SuperAdminApi().providerId('voicelink');
  for (const body of [
    { phone_number: '12', provider_id: voicelink },
    { phone_number: uniqueE164(), provider_id: '00000000-0000-4000-8000-000000000000' },
    { phone_number: uniqueE164() },
  ]) expect((await superAdminRaw('POST', '/phone-numbers', body)).status, JSON.stringify(body)).toBe(400);
});

test("a tenant's carrier account is refused with a wrong secret, and saved with the right one", async ({ page, world }) => {
  const account = await sim.createPlivoAccount(2);
  await openSuperAdmin(page, '/telephony-credentials');
  await page.getByRole('button', { name: 'Add credential' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add telephony credential' });
  await dialog.getByRole('combobox', { name: 'Tenant' }).fill(world.tag);
  await page.getByRole('option', { name: new RegExp(world.tag) }).click();
  await dialog.getByLabel('Label').fill(`Own Plivo ${world.tag}`);
  await dialog.getByLabel('Auth ID').fill(account.authId);
  await dialog.getByLabel('Auth Token').fill('not-the-token-of-this-account');
  await dialog.getByRole('button', { name: 'Verify and save' }).click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  const list = () => superAdminRaw('GET', `/telephony-credentials?tenant_id=${world.tenantId}`);
  expect((await list()).json['credentials']).toEqual([]);

  await dialog.getByLabel('Auth Token').fill(account.authToken);
  await dialog.getByRole('button', { name: 'Verify and save' }).click();
  await expect(dialog).toBeHidden();
  const row = page.getByRole('row').filter({ hasText: `Own Plivo ${world.tag}` });
  await expect(row).toContainText('Active');
  // The secret is write-only: no answer ever holds it.
  const after = await list();
  expect(after.json['credentials']).toHaveLength(1);
  expect(after.text).not.toContain(account.authToken);
  await expect(page.locator('body')).not.toContainText(account.authToken);
});

test('a disabled carrier account pauses its campaign at the next dial; enabled again, it waits for a supervisor; revoked is final', async ({ world, supervisorApi, newUserPage }) => {
  const plivo = await seedPlivoAccount(world);
  const campaign = await supervisorApi.createCampaign(world, {
    name: 'On our own Plivo', agents: [world.agents[0]], contacts: [{ name: 'Anil Kumar', phone: phoneWithPersona('01') }],
    carrier: { provider: 'plivo', credentialId: plivo.credentialId, callerIds: [plivo.callerIds[0]!] },
  });
  const status = async () => (await supervisorApi.req<{ status: string }>('GET', `/proxy/agency/campaigns/${campaign.id}`)).status;
  expect(await status()).toBe('running');
  const act = (what: string, body?: unknown) => superAdminRaw('POST', `/telephony-credentials/${plivo.credentialId}/${what}`, body);

  expect((await act('disable')).status).toBe(200);
  // An agent asks for a customer: the dial is refused before the carrier, and the campaign pauses.
  const station = new Station(await newUserPage(world.agents[0]));
  await station.startWork();
  await expect.poll(status).toBe('paused');
  expect((await sim.plivoRequests(plivo.authId)).filter((r) => r.route === 'create_call')).toEqual([]);
  expect(await supervisorApi.raw('POST', `/proxy/agency/campaigns/${campaign.id}/resume`), 'a campaign on a disabled account')
    .toMatchObject({ status: 409, json: { code: 'telephony_credential_not_active' } });
  expect(await status()).toBe('paused');
  expect(await act('sync-numbers'), 'no sync while disabled').toMatchObject({ status: 409, json: { error: 'credential_not_active' } });

  expect((await act('enable')).status).toBe(200);
  expect(await status()).toBe('paused');
  await supervisorApi.req('POST', `/proxy/agency/campaigns/${campaign.id}/resume`);
  await expect.poll(async () => (await sim.plivoRequests(plivo.authId)).filter((r) => r.route === 'create_call').length).toBe(1);
  await station.expectOnCallWith('Anil Kumar');

  // Not while a campaign that is not finished is on it.
  expect((await act('revoke')).status).toBe(409);
  await supervisorApi.req('POST', `/proxy/agency/campaigns/${campaign.id}/stop`);
  await station.endCall();
  await station.expectWrapUp();
  await station.fileOutcome('Voicemail', 'break');
  await expect.poll(async () => (await act('revoke')).status).toBe(200);
  for (const what of ['enable', 'verify', 'disable']) expect(await act(what), `${what} once revoked`).toMatchObject({ status: 409, json: { error: 'invalid_transition' } });
});

test('a secret is rotated only to one the carrier accepts, and never over a newer one', async ({ world }) => {
  const plivo = await seedPlivoAccount(world);
  const path = `/telephony-credentials/${plivo.credentialId}`;
  const { credential } = (await superAdminRaw('GET', path)).json as { credential: { secret_version: number } };
  const rotate = (auth_token: string, expected_version: number) => superAdminRaw('PUT', `${path}/secret`, { fields: { auth_token }, expected_version });
  expect(await rotate('a-token-the-carrier-refuses', credential.secret_version)).toMatchObject({ status: 422, json: { error: 'carrier_rejected' } });
  expect((await superAdminRaw('GET', path)).json).toMatchObject({ credential: { status: 'active', secret_version: credential.secret_version } });
  // Over a version that is not the one shown: another admin rotated it meanwhile.
  expect((await rotate(plivo.authToken, credential.secret_version + 5)).status).toBe(409);
  expect((await rotate(plivo.authToken, credential.secret_version)).json).toMatchObject({ credential: { secret_version: credential.secret_version + 1 } });
  expect((await superAdminRaw('PATCH', `${path}/concurrency`, { max_concurrent_calls: 0 })).status).toBe(400);
  expect((await superAdminRaw('PATCH', `${path}/concurrency`, { max_concurrent_calls: 3 })).status).toBe(200);
  expect((await superAdminRaw('GET', path)).json).toMatchObject({ credential: { max_concurrent_calls: 3 } });
});
