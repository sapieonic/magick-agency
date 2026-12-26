/**
 * The security controls a person meets (docs/security.md): signing out everywhere, a sign-in too
 * old, the super-admin's two-step codes and lockout, how large an upload
 * may be, and the Data tab's retention period and erasure. (The web security headers are set by the
 * production nginx, which this stack does not run.)
 */
import { test, expect, scoped, signIn } from '../src/fixtures/test.js';
import { ConsoleApi, phoneWithPersona } from '../src/fixtures/console-api.js';
import { sim } from '../src/fixtures/sim-client.js';
import { openSuperAdmin, superAdminLoginStep, superAdminRaw } from '../src/fixtures/super-admin-session.js';
import { totpCode } from '../src/fixtures/totp.js';
import { SuperAdminApi, addMember, seedWorld, type World, type WorldUser } from '../src/fixtures/world.js';
import { recordingWav } from '../src/sim/vendors.js';
import { SUPER_ADMIN, urls } from '../src/env.js';

const campaignsWith = (world: World, token: string) => fetch(`${urls.server}/proxy/agency/campaigns`, {
  headers: { authorization: `Bearer ${token}`, 'x-tenant-id': world.tenantId, 'x-account-id': world.accountId },
});

test('signing out of all devices ends the other browser too, and signing in again works', async ({ page, world, newUserPage }) => {
  const other = await newUserPage(world.supervisor);
  await other.goto(scoped(world, '/agency/campaigns'));
  await expect(other.getByRole('heading', { name: 'Campaigns', exact: true })).toBeVisible();

  await signIn(page, world.supervisor);
  await page.getByRole('button', { name: /account menu|profile menu|Supervisor/i }).first().click();
  await page.getByRole('menuitem', { name: 'Sign out of all devices' }).or(page.getByRole('button', { name: 'Sign out of all devices' })).first().click();
  const ask = page.getByRole('dialog', { name: 'Sign out of all devices' }).or(page.getByRole('alertdialog'));
  await ask.getByRole('button', { name: /^Sign out/ }).click();
  await expect(page).toHaveURL(/\/login/);
  const signedOutAt = Math.floor(Date.now() / 1000);

  await other.reload();
  await expect(other).toHaveURL(/\/login/);
  // A sign-in in the very second of the sign-out is refused too (docs/security.md, SEC23).
  await expect.poll(() => Math.floor(Date.now() / 1000)).toBeGreaterThan(signedOutAt);
  await signIn(other, world.supervisor);
  await other.goto(scoped(world, '/agency/campaigns'));
  await expect(other.getByRole('heading', { name: 'Campaigns', exact: true })).toBeVisible();
});

test('an organisation admin signs a person out everywhere; a supervisor may not, nor anyone the owner', async ({ world, supervisorApi }) => {
  const agent = await ConsoleApi.as(world, world.agents[0]);
  const owner = await ConsoleApi.as(world, world.owner);
  const admin = await ConsoleApi.as(world, await addMember(world, 'tenant_admin', 'Admin'));
  expect(await agent.statusOf('/proxy/agency/my-campaigns')).toBe(200);
  const signOut = (by: ConsoleApi, who: string) => by.raw('POST', `/users/${who}/sign-out-everywhere`);
  expect((await signOut(supervisorApi, agent.userId)).status).toBe(403);
  expect((await signOut(admin, owner.userId)).status).toBe(403);
  expect((await signOut(admin, admin.userId)).status).toBe(403);
  expect((await signOut(admin, agent.userId)).status).toBe(200);
  await expect.poll(async () => (await agent.raw('GET', '/proxy/agency/my-campaigns')).json).toMatchObject({ code: 'session_revoked' });
  expect(await owner.statusOf('/proxy/agency/campaigns')).toBe(200);
});

test('a sign-in older than 30 days is refused however fresh its token is', async ({ world, supervisorApi }) => {
  expect(supervisorApi.userId).toBeTruthy();
  const day = 24 * 3600;
  const { email } = world.supervisor;
  expect((await campaignsWith(world, await sim.idToken(email, undefined, 29 * day))).status).toBe(200);
  const old = await campaignsWith(world, await sim.idToken(email, undefined, 31 * day));
  expect(old.status).toBe(401);
  expect(await old.json()).toMatchObject({ code: 'session_too_old', message: 'Your sign-in has expired. Please sign in again.' });
});

test('the super-admin sign-in says the same for a wrong password, no such person and a wrong code, and locks after ten', async ({ world }) => {
  const email = `locked.${world.tag}@e2e.test`;
  const password = `Zx-${world.tag}-longer-than-twelve`;
  expect((await superAdminRaw('POST', '/admins', { email, password, name: 'Locked Soon' })).status).toBe(201);
  const wrong = await superAdminLoginStep('/login', { email, password: 'not-it' });
  const nobody = await superAdminLoginStep('/login', { email: `nobody.${world.tag}@e2e.test`, password });
  expect(wrong.status).toBe(401);
  expect(nobody).toEqual(wrong);

  // An admin of their own with two-step sign-in on: wrong codes count towards a lockout too.
  const enrolled = { email: `coded.${world.tag}@e2e.test`, password };
  expect((await superAdminRaw('POST', '/admins', { ...enrolled, name: 'Coded' })).status).toBe(201);
  const { json: setUp } = await superAdminLoginStep('/login', enrolled);
  const { json: key } = await superAdminLoginStep('/login/mfa/enrol', { challenge_token: setUp['challenge_token'] });
  const confirmed = await superAdminLoginStep('/login/mfa/enrol/confirm', { challenge_token: setUp['challenge_token'], code: totpCode(key['secret'] as string) });
  expect(confirmed.status, confirmed.text).toBe(200);

  const first = await superAdminLoginStep('/login', enrolled);
  expect(first.json['token'], 'the password alone is no session').toBeUndefined();
  expect(await superAdminLoginStep('/login/mfa/verify', { challenge_token: first.json['challenge_token'], code: '000000' })).toEqual(wrong);
  expect((await superAdminRaw('GET', '/tenants', undefined, first.json['challenge_token'] as string)).status, 'a challenge is no session').toBe(401);
  expect((await superAdminLoginStep('/login/mfa/verify', { challenge_token: 'made-up', code: '123456' })).status).toBe(401);

  for (let i = 0; i < 9; i++) await superAdminLoginStep('/login', { email, password: `wrong-${i}` });
  const locked = await superAdminLoginStep('/login', { email, password });
  expect(locked, 'the right password, once locked').toMatchObject({ status: 429, json: { code: 'sign_in_locked' } });
});

test('a super-admin path without a session, or with a console sign-in, is refused', async ({ world, supervisorApi }) => {
  expect(supervisorApi.userId).toBeTruthy();
  const console_ = await sim.idToken(world.supervisor.email);
  for (const path of ['/tenants', '/users', '/admins', '/audit', '/phone-numbers', '/telephony-credentials', '/feature-flags', '/me', `/tenants/${world.tenantId}/access`]) {
    expect((await superAdminRaw('GET', path, undefined, null)).status, path).toBe(401);
    expect((await superAdminRaw('GET', path, undefined, console_)).status, path).toBe(401);
  }
});

test('a sound file over the size limit, and one that is no sound, are refused', async ({ supervisorApi }) => {
  const upload = (path: string, name: string, type: string, data: Buffer) => {
    const form = new FormData();
    form.append('name', 'Too much');
    form.append('file', new Blob([new Uint8Array(data)], { type }), name);
    return supervisorApi.raw('POST', path, form);
  };
  const big = Buffer.concat([recordingWav(1), Buffer.alloc(30 * 1024 * 1024)]);
  expect(await upload('/proxy/agency/abandon-clips', 'long.wav', 'audio/wav', big)).toMatchObject({ status: 413, json: { upload_reason: 'too_large' } });
  const sound = await upload('/proxy/agency/abandon-clips', 'words.wav', 'audio/wav', Buffer.from('these are words, not sound'));
  expect(sound).toMatchObject({ status: 400, json: { code: 'inbound_clip_invalid', upload_reason: 'undecodable' } });
  const clips = async () => (await supervisorApi.req<{ clips: unknown[] }>('GET', '/proxy/agency/abandon-clips')).clips;
  expect(await clips()).toHaveLength(0);
  // The same upload with real sound is kept.
  const good = await upload('/proxy/agency/abandon-clips', 'short.wav', 'audio/wav', recordingWav(2));
  expect(good.status, good.text).toBe(201);
  expect(await clips()).toHaveLength(1);
});

test("the retention period is the organisation's own within the limits, and is given back", async ({ page, world }) => {
  await openSuperAdmin(page, `/tenants/${world.tenantId}?tab=data`);
  await page.getByRole('radio', { name: "Keep this organisation's data for its own period" }).check();
  await page.locator('#tenant-retention-days').fill('90');
  await page.getByRole('button', { name: 'Save period' }).click();
  const path = `/tenants/${world.tenantId}/retention`;
  await expect.poll(async () => (await superAdminRaw('GET', path)).json).toMatchObject({ retention_days: 90, effective_days: 90, deployment_days: 180, updated_by: { email: SUPER_ADMIN.email } });
  const { min_days, max_days } = (await superAdminRaw('GET', path)).json as { min_days: number; max_days: number };
  for (const days of [min_days - 1, max_days + 1, 0, 45.5]) expect((await superAdminRaw('PUT', path, { retention_days: days })).status, String(days)).toBe(400);
  expect((await superAdminRaw('PUT', path, { retention_days: null })).json).toMatchObject({ retention_days: null, effective_days: 180 });
});

test('the super-admin erases a number: its roster rows go from this organisation alone, and it is not called again', async ({ page, world, supervisorApi }) => {
  const phone = phoneWithPersona('01');
  const kept = phoneWithPersona('01');
  const other = await seedWorld('Another organisation');
  const otherApi = await ConsoleApi.as(other, other.supervisor);
  const contacts = [{ name: 'Erase Me', phone }, { name: 'Keep Me', phone: kept }];
  const mine = await supervisorApi.createCampaign(world, { name: 'Has the number', contacts, start: false });
  const theirs = await otherApi.createCampaign(other, { name: 'Has it too', contacts, start: false });
  const roster = async (api: ConsoleApi, id: string) => (await api.raw('GET', `/proxy/agency/campaigns/${id}/contacts`)).text;
  expect(await roster(supervisorApi, mine.id)).toContain(phone);

  await openSuperAdmin(page, `/tenants/${world.tenantId}?tab=data`);
  const erase = page.getByRole('button', { name: 'Erase this number' });
  await expect(erase).toBeDisabled();
  await page.getByLabel(/Number, with country code/).fill(`+91${phone}`);
  await erase.click();
  const ask = page.getByRole('dialog').or(page.getByRole('alertdialog'));
  await ask.getByRole('button', { name: /^Erase/ }).click();
  await expect(ask).toBeHidden();
  await expect.poll(() => roster(supervisorApi, mine.id)).not.toContain(phone);
  expect(await roster(supervisorApi, mine.id)).toContain(kept);
  expect(await roster(otherApi, theirs.id)).toContain(phone);
  const owner = await ConsoleApi.as(world, world.owner);
  expect((await owner.raw('GET', `/dnc?phone=${encodeURIComponent(`+91${phone}`)}`)).json).toMatchObject({ total: 1 });

  // The audit keeps that it happened, never the number.
  const audit = await superAdminRaw('GET', `/audit?resource_id=${world.tenantId}&action=erase_customer_data`);
  expect(audit.text).toContain('number_hash');
  expect(audit.text).not.toContain(phone);
  expect((await superAdminRaw('POST', `/tenants/${world.tenantId}/erasures`, { phone_e164: phone })).status).toBe(400);
});

test("a person of one organisation reads nothing of another's by its ids", async ({ world, supervisorApi }) => {
  const other = await seedWorld('The neighbours');
  const otherApi = await ConsoleApi.as(other, other.supervisor);
  const campaign = await otherApi.createCampaign(other, { name: 'Private', contacts: [{ name: 'Someone Else', phone: phoneWithPersona('01') }], start: false });
  // Their own scope, the neighbour's id: not found. The neighbour's scope: not a member.
  for (const path of ['', '/contacts', '/stats', '/attempts']) {
    expect(await supervisorApi.statusOf(`/proxy/agency/campaigns/${campaign.id}${path}`), path).toBe(404);
    expect(await supervisorApi.statusOf(`/proxy/agency/campaigns/${campaign.id}${path}`, other), path).toBe(403);
  }
  expect((await supervisorApi.raw('POST', `/proxy/agency/campaigns/${campaign.id}/start`)).status).toBe(404);
  const theirUsers = await new SuperAdminApi().req<{ members: Array<{ user_id: string; email: string }> }>('GET', `/tenants/${other.tenantId}`);
  const them: WorldUser = other.agents[0];
  const id = theirUsers.members.find((m) => m.email === them.email)!.user_id;
  const owner = await ConsoleApi.as(world, world.owner);
  expect((await owner.raw('POST', `/users/${id}/sign-out-everywhere`)).status).toBe(404);
  expect((await owner.raw('DELETE', `/users/${id}/membership`)).status).toBe(404);
});
