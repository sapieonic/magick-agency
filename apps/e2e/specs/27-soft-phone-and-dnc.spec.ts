/**
 * The soft phone past `10-soft-phone`, and the Do Not Call list: who may call a listed number and
 * with what note, how many times a day, unanswered and mistyped numbers, calls filed under a
 * campaign, and what each scope of the list blocks.
 */
import type { Page } from '@playwright/test';
import { test, expect, scoped, signIn } from '../src/fixtures/test.js';
import { ConsoleApi, phoneWithPersona } from '../src/fixtures/console-api.js';
import { sim } from '../src/fixtures/sim-client.js';
import { Station } from '../src/pages/station.js';
import type { World } from '../src/fixtures/world.js';

async function openSoftPhone(page: Page, world: World): Promise<void> {
  await page.goto(scoped(world, '/dialer/phone'));
  await expect(page.getByTestId('dial-number')).toBeVisible({ timeout: 20_000 });
  await new Station(page).dismissNotices();
}
async function dial(page: Page, phone: string): Promise<void> {
  await page.getByTestId('dial-number').fill(phone);
  await page.getByTestId('dial-call').click();
}

test('a listed number: the agent is refused, the supervisor may call with a note, five times a day', async ({ page, world, supervisorApi, newUserPage }) => {
  const phone = phoneWithPersona('02');
  await supervisorApi.doNotCall(world, phone);
  await signIn(page, world.agents[0]);
  await openSoftPhone(page, world);
  await dial(page, phone);
  await expect(page.getByTestId('dial-error')).toContainText('Only a supervisor can call this number.');
  expect(await sim.calls(phone)).toHaveLength(0);

  const sup = await newUserPage(world.supervisor);
  await openSoftPhone(sup, world);
  for (let i = 1; i <= 5; i++) {
    await dial(sup, phone);
    await expect(sup.getByRole('dialog', { name: 'This customer asked us not to call them' })).toBeVisible();
    await sup.getByTestId('override-note').fill('ok');
    await expect(sup.getByTestId('override-confirm')).toBeDisabled();
    await sup.getByTestId('override-note').fill('They asked us to ring back about a refund');
    await sup.getByTestId('override-confirm').click();
    await expect.poll(async () => (await sim.calls(phone)).length, { timeout: 20_000 }).toBe(i);
    await sup.getByTestId('dial-number').or(sup.getByText('What happened?')).first().waitFor({ timeout: 20_000 });
    if (await sup.getByText('What happened?').isVisible()) {
      await sup.getByRole('button', { name: 'Voicemail', exact: true }).click();
      await sup.getByTestId('softphone-save').click();
    }
    await expect(sup.getByTestId('dial-number')).toBeVisible({ timeout: 20_000 });
  }
  await dial(sup, phone);
  await sup.getByTestId('override-note').fill('A sixth time in one day');
  await sup.getByTestId('override-confirm').click();
  await expect(sup.getByTestId('override-error').or(sup.getByTestId('dial-error'))).toContainText('You have called 5 numbers on the do-not-call list in the last 24 hours');
  expect(await sim.calls(phone)).toHaveLength(5);
});

test('soft phone: a number that cannot be dialled, and a customer who does not answer', async ({ page, world }) => {
  await signIn(page, world.agents[0]);
  await openSoftPhone(page, world);
  await page.getByTestId('dial-number').fill('12345');
  await expect(async () => {
    const call = page.getByTestId('dial-call');
    if (await call.isEnabled()) { await call.click(); await expect(page.getByTestId('dial-error')).toBeVisible({ timeout: 2_000 }); }
  }).toPass({ timeout: 10_000 });
  expect(await sim.calls('12345')).toHaveLength(0);

  const phone = phoneWithPersona('03');
  await dial(page, phone);
  await expect.poll(async () => (await sim.calls(phone))[0]?.state, { timeout: 40_000 }).toBe('ended');
  await expect(page.getByTestId('softphone-last-call').or(page.getByText('What happened?')).first()).toBeVisible({ timeout: 20_000 });
  expect((await sim.calls(phone))[0]!.answeredAt).toBeFalsy();
});

test('soft phone: a call saved to a campaign is in that campaign’s call log with its outcome', async ({ page, world, supervisorApi }) => {
  const phone = phoneWithPersona('01');
  const { id } = await supervisorApi.createCampaign(world, { name: 'General', contacts: [{ name: 'Someone Else', phone: phoneWithPersona('01') }] });
  await supervisorApi.req('POST', `/proxy/agency/campaigns/${id}/pause`, {});
  await signIn(page, world.agents[0]);
  await openSoftPhone(page, world);
  await page.getByTestId('log-to-select').selectOption({ label: 'General' });
  await dial(page, phone);
  await expect.poll(async () => (await sim.calls(phone))[0]?.state, { timeout: 30_000 }).toBe('answered');
  await expect(page.getByRole('heading', { name: 'On call' })).toBeVisible();
  await sim.hangup(phone);
  await expect(page.getByText('What happened?')).toBeVisible({ timeout: 20_000 });
  await page.getByRole('button', { name: 'Voicemail', exact: true }).click();
  await page.getByTestId('softphone-save').click();
  await expect(page.getByText('What happened?')).toBeHidden();
  const log = await supervisorApi.req<{ rows: Array<{ type: string; phone_e164: string; disposition_code: string }> }>('GET', `/proxy/agency/campaigns/${id}/call-log?limit=10`);
  expect(log.rows).toEqual([expect.objectContaining({ phone_e164: `+91${phone}`, disposition_code: 'voicemail' })]);
});

test('Do Not Call scopes: a campaign’s entry blocks that campaign alone; removed, the number is dialled again', async ({ page, world, supervisorApi, newUserPage }) => {
  const [one, all] = [phoneWithPersona('01'), phoneWithPersona('01')];
  const contacts = [{ name: 'Only Here', phone: one }, { name: 'Nowhere Nina', phone: all }];
  const agents = (i: 0 | 1) => [world.agents[i]];
  // Listed after the import, so it is the check before each dial that stops them.
  const a = await supervisorApi.createCampaign(world, { name: 'First list', contacts, agents: agents(0), start: false });
  const b = await supervisorApi.createCampaign(world, { name: 'Second list', contacts, agents: agents(1), start: false });
  await supervisorApi.doNotCall(world, one, a.id);
  const wide = await supervisorApi.doNotCall(world, all);
  for (const c of [a, b]) await supervisorApi.req('POST', `/proxy/agency/campaigns/${c.id}/start`, {});

  await signIn(page, world.agents[0]);
  await new Station(page).startWork();
  const second = await newUserPage(world.agents[1]);
  const station = new Station(second);
  await station.startWork();
  await station.expectOnCallWith('Only Here');
  const suppressed = async (id: string) => (await supervisorApi.req<{ rows: Array<{ phone_e164: string; suppressed_reason: string | null }> }>('GET', `/proxy/agency/campaigns/${id}/contacts?limit=10`))
    .rows.filter((r) => r.suppressed_reason).map((r) => r.phone_e164).sort();
  await expect.poll(() => suppressed(a.id), { timeout: 30_000 }).toEqual([`+91${one}`, `+91${all}`].sort());
  // The second campaign rang the first one's number, and stops at the account's when it comes to it.
  await station.endCall();
  await station.expectWrapUp();
  await station.fileOutcome('Voicemail');
  await expect.poll(() => suppressed(b.id), { timeout: 30_000 }).toEqual([`+91${all}`]);
  expect((await sim.calls(one)).length).toBe(1);
  expect(await sim.calls(all)).toHaveLength(0);

  // Off the list, the number can be dialled.
  const agent = await ConsoleApi.as(world, world.agents[0]);
  expect((await agent.raw('DELETE', `/dnc/${wide.entry_id}`)).status).toBe(403);
  const sup = await newUserPage(world.supervisor);
  await sup.goto(scoped(world, '/agency/dnc'));
  await sup.getByRole('button', { name: `Remove +91${all}` }).click();
  await sup.getByRole('dialog').getByRole('button', { name: /remove/i }).click();
  await expect(sup.getByRole('row').filter({ hasText: `+91${all}` })).toHaveCount(0);
  await openSoftPhone(sup, world);
  await dial(sup, all);
  await expect.poll(async () => (await sim.calls(all)).length, { timeout: 30_000 }).toBe(1);
});
