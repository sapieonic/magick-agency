/**
 * Settings › Team past the first invite (`03-invite-agent`): resending, a link used or withdrawn,
 * who may be invited as what, changing a role, giving a second account, signing someone out
 * everywhere and removing them, each seen from the member's own side too.
 */
import type { Page } from '@playwright/test';
import { test, expect, routeIdentity, scoped, signIn } from '../src/fixtures/test.js';
import { ConsoleApi } from '../src/fixtures/console-api.js';
import { linkInMail, sim } from '../src/fixtures/sim-client.js';
import { addMember, type World } from '../src/fixtures/world.js';

const memberRow = (page: Page, email: string) => page.getByRole('row').filter({ hasText: email });

async function openTeam(page: Page, world: World): Promise<void> {
  await page.goto(scoped(world, '/settings/team'));
  await expect(page.getByRole('heading', { name: 'Team' })).toBeVisible();
}

async function act(page: Page, email: string, item: string): Promise<void> {
  await memberRow(page, email).getByRole('button', { name: 'Member actions' }).click();
  await page.getByRole('menuitem', { name: item }).click();
}

test('an invitation is resent, and a withdrawn one opens nothing', async ({ page, world, browser }) => {
  const email = `late.${world.tag}@e2e.test`;
  await signIn(page, world.owner);
  await openTeam(page, world);
  await page.getByRole('button', { name: 'Invite member' }).click();
  await page.locator('#invite-email').fill(email);
  await page.locator('#invite-role').selectOption({ label: 'Agent' });
  await page.getByRole('dialog').getByLabel('Account', { exact: true }).selectOption({ label: 'Default' });
  await page.getByRole('button', { name: 'Send invite' }).click();
  await expect(page.getByTestId('invite-emailed')).toContainText(email);
  await expect.poll(async () => (await sim.mail(email)).length).toBe(1);
  const first = (await linkInMail(email))!;

  await openTeam(page, world);
  await expect(memberRow(page, email)).toContainText('Pending');
  await act(page, email, 'Resend invite');
  await page.getByRole('dialog').getByRole('button', { name: /^(Resend|Send)/ }).click();
  await expect.poll(async () => (await sim.mail(email)).length).toBe(2);
  const link = (await linkInMail(email))!;
  const context = await browser.newContext({ baseURL: new URL(link).origin });
  await routeIdentity(context);
  const visitor = await context.newPage();
  // The new link opens the join page; the one before it no longer does.
  await visitor.goto(link);
  await expect(visitor.getByText('Create a password instead')).toBeVisible();
  await visitor.goto(first);
  await expect(visitor.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(visitor.getByText('Create a password instead')).toHaveCount(0);

  await openTeam(page, world);
  await act(page, email, 'Remove');
  await page.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(memberRow(page, email)).toHaveCount(0);

  await visitor.goto(link);
  await expect(visitor.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(visitor.getByText('Create a password instead')).toHaveCount(0);
  await expect(visitor.locator('input[type=password]')).toHaveCount(0);
  await context.close();
});

test('who may be invited: never a role at or above one’s own, never twice, never into another organisation', async ({ world, supervisorApi }) => {
  const invite = (body: Record<string, unknown>) => supervisorApi.raw('POST', '/users/invite', { account_id: world.accountId, ...body });
  expect((await invite({ email: `up.${world.tag}@e2e.test`, role: 'account_admin' })).status, 'a supervisor').toBe(403);
  // An organisation admin belongs to no one account, so not to the supervisor's either.
  expect((await invite({ email: `up.${world.tag}@e2e.test`, role: 'tenant_admin' })).status).toBe(400);
  expect((await invite({ email: world.agents[0].email, role: 'agent' })).status, 'already a member').toBe(409);
  expect((await invite({ email: 'not-an-address', role: 'agent' })).status).toBe(400);
  // An account of another organisation (a made-up id).
  const owner = await ConsoleApi.as(world, world.owner);
  expect((await owner.raw('POST', '/users/invite', { email: `x.${world.tag}@e2e.test`, role: 'agent', account_id: '00000000-0000-4000-8000-000000000001' })).status).toBe(400);
  expect(await sim.mail(`up.${world.tag}@e2e.test`)).toEqual([]);

});

// Product bug: the Role list is the same for everyone (`INVITE_ROLES`), so a supervisor is offered
// "Supervisor (account admin)", which the server refuses them on Send (403).
test('a supervisor is offered only the roles they may invite', async ({ page, world }) => {
  test.fail(true, 'the invite form offers a supervisor their own role, which the server refuses');
  await signIn(page, world.supervisor);
  await openTeam(page, world);
  await page.getByRole('button', { name: 'Invite member' }).click();
  const role = page.locator('#invite-role');
  await expect(role.locator('option', { hasText: 'Agent' })).toHaveCount(1);
  await expect(role.locator('option', { hasText: /^Supervisor/ })).toHaveCount(0, { timeout: 2_000 });
});

test('a role changed and a second account given are the member’s at once', async ({ page, world, newUserPage }) => {
  const owner = await ConsoleApi.as(world, world.owner);
  const { account } = await owner.req<{ account: { id: string; name: string } }>('POST', '/accounts', { name: `Branch ${world.tag}` });
  const member = await addMember(world, 'agent', 'Devika');
  const memberApi = await ConsoleApi.as(world, member);
  const branch = { tenantId: world.tenantId, accountId: account.id };
  expect(await memberApi.statusOf('/proxy/agency/inbound/queue')).toBe(403);
  expect(await memberApi.statusOf('/proxy/agency/campaigns', branch)).toBe(403);

  await signIn(page, world.owner);
  await openTeam(page, world);
  await act(page, member.email, 'Change role');
  await page.getByRole('menuitem', { name: 'Supervisor' }).click();
  await expect(memberRow(page, member.email)).toContainText('Supervisor');
  await expect.poll(() => memberApi.statusOf('/proxy/agency/campaigns')).toBe(200);

  await act(page, member.email, 'Account access');
  const access = page.getByRole('dialog', { name: 'Account access' });
  await access.getByRole('checkbox', { name: account.name }).check();
  await access.getByRole('button', { name: 'Save access' }).click();
  await expect(access).toHaveCount(0);
  await expect.poll(() => memberApi.statusOf('/proxy/agency/campaigns', branch)).toBe(200);
  const theirs = await newUserPage(member);
  await theirs.goto(`/t/${world.tenantId}/a/${account.id}/agency/campaigns`);
  await expect(theirs.getByRole('heading', { name: /campaign/i }).first()).toBeVisible();
  expect(theirs.url()).toContain(account.id);
});

test('signed out everywhere, then removed: the member’s session stops working', async ({ page, world, newUserPage }) => {
  const agent = world.agents[0];
  const theirs = await newUserPage(agent);
  const api = await ConsoleApi.as(world, agent);
  expect(await api.statusOf('/proxy/agency/my-campaigns')).toBe(200);
  await signIn(page, world.owner);
  await openTeam(page, world);
  await act(page, agent.email, 'Sign out of all devices');
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect.poll(() => api.statusOf('/proxy/agency/my-campaigns'), { timeout: 15_000 }).toBe(401);
  await theirs.reload();
  await theirs.waitForURL(/\/login/);

  // They may sign in again, until they are removed.
  // (A sign-in in the same second as the sign-out is still before it: tokens count in seconds.)
  let second!: ConsoleApi;
  await expect(async () => { second = await ConsoleApi.as(world, agent); }).toPass({ timeout: 10_000 });
  expect(await second.statusOf('/proxy/agency/my-campaigns')).toBe(200);
  await openTeam(page, world);
  await act(page, agent.email, 'Remove');
  await expect(page.getByText('They will lose access')).toBeVisible();
  await page.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(memberRow(page, agent.email)).toHaveCount(0);
  await expect.poll(() => second.statusOf('/proxy/agency/my-campaigns'), { timeout: 15_000 }).toBeGreaterThanOrEqual(401);
});

test('the last owner stays, and nobody removes themselves or someone above them', async ({ world, supervisorApi }) => {
  const owner = await ConsoleApi.as(world, world.owner);
  const admin = await ConsoleApi.as(world, await addMember(world, 'tenant_admin', 'Admin'));
  expect((await owner.raw('DELETE', `/users/${owner.userId}/membership`)).status).toBe(400);
  expect((await admin.raw('DELETE', `/users/${owner.userId}/membership`)).status).toBe(403);
  expect((await admin.raw('PUT', `/users/${owner.userId}/role`, { role: 'agent' })).status).toBe(403);
  expect((await supervisorApi.raw('DELETE', `/users/${admin.userId}/membership`)).status).toBe(403);
  expect(await owner.statusOf('/proxy/agency/campaigns')).toBe(200);
});
