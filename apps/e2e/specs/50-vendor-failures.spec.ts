/**
 * An outside vendor failing outside a call: what the person is told, what is kept, and that trying
 * again works once the vendor is back (mail, storage, the identity provider, MagickVoice).
 */
import { test, expect, scoped, signIn } from '../src/fixtures/test.js';
import { linkAccount, newIntegrationKey } from '../src/fixtures/automations.js';
import { ZONE, day } from '../src/fixtures/dates.js';
import { sim } from '../src/fixtures/sim-client.js';

test('mail down: the invitation is kept and can be sent again', async ({ world, supervisorApi }) => {
  const email = `new.${world.tag}@e2e.test`;
  await sim.failVendor('mail', 500, 10);
  const invited = await supervisorApi.raw('POST', '/users/invite', { email, name: 'New Agent', role: 'agent', account_id: world.accountId });
  expect(invited.status, invited.text).toBeLessThan(300);
  // The inviter is told that the mail did not go, and has the link to pass on.
  expect(invited.json['invite_email']).toMatchObject({ sent: false });
  expect(invited.json['sign_in_url']).toContain('/join/');
  expect((await sim.faultHits()).mail).toBeGreaterThan(0);
  expect(await sim.mail(email)).toEqual([]);
  await sim.clearFaults();
  const again = await supervisorApi.raw('POST', '/invites/resend', { membership_id: (invited.json['membership'] as { id: string }).id });
  expect(again.status, again.text).toBeLessThan(300);
  await expect.poll(async () => (await sim.mail(email)).length).toBe(1);
});

test('storage down: the report fails in words, and running it again works', async ({ world, supervisorApi, newUserPage }) => {
  await sim.failVendor('s3', 503, 1000);
  const made = await supervisorApi.raw('POST', '/proxy/agency/reports', {
    kind: 'account', subject_id: world.accountId, from: day(-6), to: day(), timezone: ZONE, formats: ['xlsx'],
  });
  expect(made.status, made.text).toBe(202);
  const path = `/proxy/agency/reports/${String(made.json['id'])}`;
  const run = () => supervisorApi.req<{ status: string; error: { message: string } | null; files: unknown[] }>('GET', path);
  await expect.poll(async () => (await run()).status, { timeout: 90_000 }).toBe('failed');
  expect(await run()).toMatchObject({ files: [], error: { message: 'The report data could not be gathered.' } });
  expect(await supervisorApi.raw('GET', `${path}/files/xlsx`)).toMatchObject({ status: 409, json: { code: 'report_not_ready' } });
  const page = await newUserPage(world.supervisor);
  await page.goto(scoped(world, '/agency/reports'));
  await expect(page.getByRole('region', { name: 'Report history' })).toContainText(/Failed/);

  await sim.clearFaults();
  const retried = await supervisorApi.raw('POST', `${path}/retry`);
  expect(retried.status, retried.text).toBe(202);
  await expect.poll(async () => (await supervisorApi.raw('GET', `/proxy/agency/reports/${String(retried.json['id'])}`)).json['status'], { timeout: 30_000 }).toBe('ready');
});

test('the identity provider down: the sign-in says so and stays on the page, then works', async ({ page, world }) => {
  await sim.failVendor('firebase', 503, 100);
  await page.goto('/login');
  await page.locator('#agency-email').fill(world.supervisor.email);
  await page.locator('#agency-password').fill(world.supervisor.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('alert').first()).toBeVisible();
  await expect(page).toHaveURL(/\/login/);
  await sim.clearFaults();
  await signIn(page, world.supervisor);
});

test('MagickVoice down: linking is refused without keeping the key, and a link made before stays', async ({ world, supervisorApi }) => {
  const path = '/proxy/agency/integrations/magickvoice';
  const key = newIntegrationKey();
  await sim.registerIntegrationKey(key, {});
  await sim.failVendor('integrations', 503, 100);
  const refused = await supervisorApi.raw('POST', path, { api_key: key });
  expect(refused).toMatchObject({ status: 503, json: { code: 'integration_unavailable' } });
  expect(refused.text).not.toContain(key);
  await sim.clearFaults();
  expect((await supervisorApi.raw('GET', path)).json['link'] ?? null).toBeNull();

  await linkAccount(supervisorApi, {});
  const linked = (await supervisorApi.raw('GET', path)).json['link'] as { id: string };
  await sim.failVendor('integrations', 503, 100);
  expect(await supervisorApi.raw('GET', `${path}/templates`)).toMatchObject({ status: 503, json: { code: 'integration_unavailable' } });
  expect((await supervisorApi.raw('GET', path)).json['link']).toMatchObject({ id: linked.id });
  await sim.clearFaults();
  expect((await supervisorApi.raw('POST', `${path}/verify`)).status).toBeLessThan(300);
});
