/**
 * What each role may and may not do, in the console and on its API: an account's operator and
 * viewer read but change nothing, a supervisor runs campaigns but not the organisation, the
 * organisation's admin and owner may do both. (An agent's own limits are in `12-access`.)
 */
import { test, expect, scoped, signIn } from '../src/fixtures/test.js';
import { ConsoleApi, phoneWithPersona } from '../src/fixtures/console-api.js';
import { urls } from '../src/env.js';
import { sim } from '../src/fixtures/sim-client.js';
import { addMember } from '../src/fixtures/world.js';

type Write = [name: string, method: string, path: string, body?: unknown];

for (const role of ['viewer', 'operator'] as const) {
  test(`${role}: reads the account's campaigns and changes nothing`, async ({ page, world, supervisorApi }) => {
    const phone = phoneWithPersona('01');
    const campaign = await supervisorApi.createCampaign(world, {
      name: 'Read only campaign', contacts: [{ name: 'Anil Kumar', phone }], start: false,
    });
    const user = await addMember(world, role, 'Watcher');
    const api = await ConsoleApi.as(world, user);

    for (const path of ['/proxy/agency/campaigns', `/proxy/agency/campaigns/${campaign.id}`, `/proxy/agency/campaigns/${campaign.id}/stats`, '/dnc']) {
      expect(await api.statusOf(path), `GET ${path}`).toBe(200);
    }
    // The customers themselves (their names and numbers) are a supervisor's and an agent's.
    expect(await api.statusOf(`/proxy/agency/campaigns/${campaign.id}/contacts`), 'the customers').toBe(403);
    const writes: Write[] = [
      ['start', 'POST', `/proxy/agency/campaigns/${campaign.id}/start`],
      ['edit', 'PATCH', `/proxy/agency/campaigns/${campaign.id}`, { name: 'Renamed' }],
      ['archive', 'POST', `/proxy/agency/campaigns/${campaign.id}/archive`],
      ['staff', 'POST', `/proxy/agency/campaigns/${campaign.id}/agents`, { user_id: supervisorApi.userId }],
      ['do not call', 'POST', '/dnc', { phone_numbers: [`+91${phone}`], account_id: world.accountId }],
      ['invite', 'POST', '/users/invite', { email: 'x@e2e.test', role: 'agent', account_id: world.accountId }],
      ['call settings', 'PUT', '/proxy/agency/call-settings', {}],
      ['erase', 'POST', '/proxy/agency/customers/erase', { phone: `+91${phone}` }],
    ];
    for (const [name, method, path, body] of writes) expect((await api.raw(method, path, body)).status, `${role} ${name}`).toBe(403);
    const after = await supervisorApi.req<{ name: string; status: string }>('GET', `/proxy/agency/campaigns/${campaign.id}`);
    expect(after).toMatchObject({ name: 'Read only campaign', status: 'draft' });

    // The console: the campaign opens, and no control that changes it is offered.
    await signIn(page, user);
    await page.goto(scoped(world, `/agency/campaigns/${campaign.id}/overview`));
    await expect(page.getByRole('heading', { name: 'Read only campaign' })).toBeVisible();
    await expect(page.getByRole('button', { name: /^(Start|Pause|Resume|Stop)/ })).toHaveCount(0);
    await page.goto(scoped(world, '/agency/campaigns'));
    await expect(page.getByText('Read only campaign')).toBeVisible();
    await expect(page.getByRole('link', { name: 'New campaign' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'New campaign' })).toHaveCount(0);
  });
}

test('a supervisor runs campaigns but not the organisation', async ({ world, supervisorApi }) => {
  const agent = await ConsoleApi.as(world, world.agents[0]);
  const refused: Write[] = [
    ['new account', 'POST', '/accounts', { name: 'Second account' }],
    ['rename account', 'PUT', `/accounts/${world.accountId}`, { name: 'Renamed' }],
    ['change a role', 'PUT', `/users/${agent.userId}/role`, { role: 'account_admin', account_id: world.accountId }],
    ['remove a member', 'DELETE', `/users/${agent.userId}/membership`],
  ];
  for (const [name, method, path, body] of refused) expect((await supervisorApi.raw(method, path, body)).status, name).toBe(403);
  expect(await agent.statusOf('/proxy/agency/my-campaigns'), 'the agent is still a member').toBe(200);
});

test('an organisation admin and the owner may do what a supervisor may not', async ({ world }) => {
  const admin = await ConsoleApi.as(world, await addMember(world, 'tenant_admin', 'Admin'));
  const owner = await ConsoleApi.as(world, world.owner);
  // Each does it to an agent of their own.
  for (const [i, api] of [admin, owner].entries()) {
    const agent = await ConsoleApi.as(world, world.agents[i]!);
    const made = await api.raw('POST', '/accounts', { name: `Branch ${i} ${world.tag}` });
    expect(made.status, made.text).toBe(201);
    expect((await api.raw('PUT', `/accounts/${world.accountId}`, { name: `Renamed ${i}` })).status, 'rename account').toBe(200);
    expect((await api.raw('PUT', `/users/${agent.userId}/role`, { role: 'account_admin', account_id: world.accountId })).status, 'change a role').toBe(200);
    expect((await api.raw('DELETE', `/users/${agent.userId}/membership`)).status, 'remove a member').toBeLessThan(300);
    expect(await api.statusOf('/proxy/agency/campaigns')).toBe(200);
  }
});

test('no sign-in, a made-up token and a super-admin path are each refused', async ({ world }) => {
  const scope = { 'x-tenant-id': world.tenantId, 'x-account-id': world.accountId };
  expect((await fetch(`${urls.console}/proxy/agency/campaigns`, { headers: scope })).status).toBe(401);
  expect((await fetch(`${urls.console}/proxy/agency/campaigns`, { headers: { ...scope, authorization: 'Bearer made-up' } })).status).toBe(401);
  // A console sign-in is no super-admin's.
  const token = await sim.idToken(world.owner.email);
  expect((await fetch(`${urls.superAdmin}/super-admin/tenants`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(401);
});
