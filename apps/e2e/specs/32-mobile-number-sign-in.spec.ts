/**
 * An agent with no email address (docs/mobile-number-sign-in.md): invited by mobile number from
 * Team, they join from the link the supervisor passes on, or simply sign in with the number.
 */
import type { Browser, Page } from '@playwright/test';
import { test, expect, routeIdentity, scoped, signIn } from '../src/fixtures/test.js';
import { phoneWithPersona } from '../src/fixtures/console-api.js';
import { sim } from '../src/fixtures/sim-client.js';
import type { World } from '../src/fixtures/world.js';
import { urls } from '../src/env.js';

/** Invite `number` as an agent on Team; the hand-off with the link stays open. */
async function inviteByNumber(page: Page, world: World, number: string, name: string): Promise<string> {
  await page.goto(scoped(world, '/settings/team'));
  await page.getByRole('button', { name: 'Invite member' }).click();
  await page.getByLabel('Email or mobile number').fill(number);
  await page.getByLabel('Name', { exact: true }).fill(name);
  await expect(page.getByLabel('Role')).toHaveValue('Agent');
  await page.getByRole('button', { name: 'Create invite' }).click();
  const handoff = page.getByTestId('phone-handoff');
  await expect(handoff).toContainText('We have not sent anything to');
  const link = /https?:\/\/\S+\/agency\/join\/[\w-]+/.exec(
    decodeURIComponent((await handoff.getByRole('link', { name: 'Share on WhatsApp' }).getAttribute('href')) ?? ''),
  );
  expect(link, 'the WhatsApp message carries the link').not.toBeNull();
  return link![0];
}

/** The phone of somebody who is signed in to nothing. */
async function agentPhone(browser: Browser): Promise<Page> {
  const context = await browser.newContext({ baseURL: urls.console, permissions: ['microphone'], viewport: { width: 390, height: 844 } });
  await routeIdentity(context);
  return context.newPage();
}

async function askForCode(agent: Page, number: string): Promise<string> {
  await agent.getByLabel('Mobile number').fill(number);
  await agent.getByRole('button', { name: 'Send code' }).click();
  await expect(agent.getByLabel('Code from the SMS')).toBeVisible();
  const code = await sim.smsCode(`+91${number}`);
  expect(code).not.toBeNull();
  return code!;
}

async function expectJoined(page: Page, name: string): Promise<void> {
  await page.reload();
  const row = page.getByRole('row').filter({ hasText: name });
  await expect(row).toContainText('Agent');
  await expect(row).toContainText('Joined');
}

test('an agent invited by mobile number joins from the link', async ({ page, world, browser }) => {
  const number = phoneWithPersona('01');
  const name = `Kiran ${world.tag}`;
  await signIn(page, world.supervisor);
  const link = await inviteByNumber(page, world, number, name);

  const agent = await agentPhone(browser);
  await agent.goto(link);
  await expect(agent.getByText(`Use the number ending ${number.slice(-4)}.`)).toBeVisible();
  await expect(agent.getByText(number)).toBeHidden();
  // Whoever the link was forwarded to has another number, and is stopped before a code is sent.
  await agent.getByLabel('Mobile number').fill('9800000099');
  await agent.getByRole('button', { name: 'Send code' }).click();
  await expect(agent.getByRole('alert')).toContainText(`ending ${number.slice(-4)}`);

  const code = await askForCode(agent, number);
  await agent.getByLabel('Code from the SMS').fill(code === '123456' ? '654321' : '123456');
  await expect(agent.getByRole('alert')).toContainText('This code is not right');
  // The sixth digit sends it.
  await agent.getByLabel('Code from the SMS').fill(code);
  await agent.waitForURL(/\/t\/[^/]+\/a\/[^/]+\//, { timeout: 30_000 });
  await expect(agent.getByText('No work for you yet')).toBeVisible();
  await agent.context().close();

  await expectJoined(page, name);
});

test('an agent invited by mobile number signs in without the link and accepts', async ({ page, world, browser }) => {
  const number = phoneWithPersona('01');
  const name = `Sunita ${world.tag}`;
  await signIn(page, world.supervisor);
  await inviteByNumber(page, world, number, name);

  const agent = await agentPhone(browser);
  await agent.goto('/login');
  await agent.getByRole('button', { name: 'Sign in with mobile number' }).click();
  const code = await askForCode(agent, number);
  await agent.getByLabel('Code from the SMS').fill(code);

  // Signing in is not accepting: they are told who invited them, and the seat waits for a yes.
  await expect(agent.getByRole('heading', { name: `Accept invitation from ${world.tenantName}?` })).toBeVisible();
  await agent.getByRole('button', { name: 'Accept', exact: true }).click();
  await agent.waitForURL(/\/t\/[^/]+\/a\/[^/]+\//, { timeout: 30_000 });
  await expect(agent.getByText('No work for you yet')).toBeVisible();
  await agent.context().close();

  await expectJoined(page, name);
});
