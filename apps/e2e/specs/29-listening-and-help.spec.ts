/** A supervisor beside an agent: Need help, a message back, listening in, and the record of it. */
import { test, expect, scoped, signIn } from '../src/fixtures/test.js';
import { ConsoleApi, phoneWithPersona } from '../src/fixtures/console-api.js';
import { sim } from '../src/fixtures/sim-client.js';
import { Station } from '../src/pages/station.js';

test('Need help: the floor shows it, the supervisor says they are coming, and the agent can take it back', async ({ page, world, supervisorApi, newUserPage }) => {
  await supervisorApi.createCampaign(world, { name: 'Help', contacts: [{ name: 'Anil Kumar', phone: phoneWithPersona('01') }], agents: [world.agents[0]] });
  await signIn(page, world.agents[0]);
  const station = new Station(page);
  await station.startWork();
  await station.expectOnCallWith('Anil Kumar');
  await page.getByTestId('need-help-button').click();
  const sup = await newUserPage(world.supervisor);
  await sup.goto(scoped(world, '/agency/home'));
  const needs = sup.getByRole('region', { name: /^Needs you now/ });
  await expect(needs).toContainText('pressed Need help', { timeout: 20_000 });
  await needs.getByRole('button', { name: /you are coming to their desk$/ }).click();
  await expect(page.getByTestId('station-banners')).toContainText(/coming/i, { timeout: 15_000 });
  // Answered, the request is closed; asked again, the agent takes it back themselves.
  await expect(needs).not.toContainText('pressed Need help', { timeout: 20_000 });
  await expect(page.getByTestId('need-help-button')).toHaveText('Need help');
  await page.getByTestId('need-help-button').click();
  await expect(needs).toContainText('pressed Need help', { timeout: 20_000 });
  await expect(page.getByTestId('need-help-button')).toContainText('Help asked');
  await page.getByTestId('need-help-button').click();
  await expect(needs).not.toContainText('pressed Need help', { timeout: 20_000 });

});

test('Talk: a typed message reaches the agent in the middle of a call, and answers their Need help', async ({ page, world, supervisorApi, newUserPage }) => {
  await supervisorApi.createCampaign(world, { name: 'Talk', contacts: [{ name: 'Anil Kumar', phone: phoneWithPersona('01') }], agents: [world.agents[0]] });
  await signIn(page, world.agents[0]);
  const station = new Station(page);
  await station.startWork();
  await station.expectOnCallWith('Anil Kumar');
  await page.getByTestId('need-help-button').click();
  const sup = await newUserPage(world.supervisor);
  await sup.goto(scoped(world, '/agency/home'));
  const needs = sup.getByRole('region', { name: /^Needs you now/ });
  await needs.getByRole('button', { name: /^Talk to / }).click();
  await expect(sup.getByTestId('message-send')).toBeDisabled();
  await sup.getByTestId('message-text').fill('Offer the June plan.');
  await sup.getByTestId('message-send').click();
  await expect(page.getByTestId('station-banners')).toContainText('Offer the June plan.', { timeout: 15_000 });
  await expect(page.getByTestId('need-help-button')).toHaveText('Need help');
  await expect(needs).not.toContainText('pressed Need help', { timeout: 20_000 });
  await station.expectOnCallWith('Anil Kumar');
});

test('listening: the supervisor hears the call unannounced, stops, and the history keeps who and when', async ({ page, world, supervisorApi, newUserPage }) => {
  const phone = phoneWithPersona('01');
  await supervisorApi.createCampaign(world, { name: 'Overheard', contacts: [{ name: 'Anil Kumar', phone }], agents: [world.agents[0]] });
  await signIn(page, world.agents[0]);
  const station = new Station(page);
  await station.startWork();
  await station.expectOnCallWith('Anil Kumar');

  const sup = await newUserPage(world.supervisor);
  await sup.goto(scoped(world, '/agency/live'));
  const row = sup.getByTestId('live-calls-table').getByRole('row').filter({ hasText: 'Anil Kumar' });
  // Masked until asked for.
  await expect(row).toContainText(`****${phone.slice(-4)}`);
  await expect(row).not.toContainText(phone);
  await row.getByRole('button', { name: /^Listen to/ }).click();
  await expect(sup.getByRole('dialog', { name: 'Listening is logged' })).toBeVisible();
  await sup.getByRole('button', { name: 'Start listening' }).click();
  await expect(sup.getByTestId('listen-bar')).toBeVisible();
  await expect(sup.getByTestId('listen-timer')).toBeVisible({ timeout: 20_000 });
  // The call goes on, and the customer still hears the agent.
  const before = (await sim.calls(phone))[0]!;
  expect(before.state).toBe('answered');
  await expect.poll(async () => (await sim.calls(phone))[0]!.nonSilentFramesFromServer).toBeGreaterThan(before.nonSilentFramesFromServer);
  await sup.getByTestId('listen-stop').click();
  await sup.goto(scoped(world, '/agency/listening-history'));
  await expect(sup.getByRole('main')).toContainText(world.supervisor.name);
  await expect(sup.getByRole('main')).toContainText(world.agents[0].name);
  const csv = await supervisorApi.raw('GET', '/proxy/agency/listen-history.csv');
  expect(csv.text).toContain(world.supervisor.name);
  expect(csv.text).not.toContain(phone);

  // The other agent may not, whatever they send.
  const { calls } = await supervisorApi.req<{ calls: Array<{ call_id: string }> }>('GET', '/proxy/agency/live-calls');
  const other = await ConsoleApi.as(world, world.agents[1]);
  expect((await other.raw('GET', '/proxy/agency/live-calls')).status).toBe(403);
  expect((await other.raw('POST', `/proxy/agency/live-calls/${calls[0]!.call_id}/listen`, {})).status).toBe(403);
  expect((await other.raw('GET', '/proxy/agency/listen-history')).status).toBe(403);
});

test('listening ends with the call', async ({ page, world, supervisorApi, newUserPage }) => {
  const phone = phoneWithPersona('01');
  await supervisorApi.createCampaign(world, { name: 'Cut short', contacts: [{ name: 'Anil Kumar', phone }], agents: [world.agents[0]] });
  await signIn(page, world.agents[0]);
  const station = new Station(page);
  await station.startWork();
  await station.expectOnCallWith('Anil Kumar');
  const sup = await newUserPage(world.supervisor);
  await sup.goto(scoped(world, '/agency/live'));
  await sup.getByRole('button', { name: /^Listen to/ }).click();
  await sup.getByRole('button', { name: 'Start listening' }).click();
  await expect(sup.getByTestId('listen-timer')).toBeVisible({ timeout: 20_000 });
  await sim.hangup(phone);
  await expect(sup.getByTestId('listen-ended-line').first()).toBeVisible({ timeout: 20_000 });
  await expect(sup.getByRole('button', { name: /^Listen to/ })).toHaveCount(0);
});
