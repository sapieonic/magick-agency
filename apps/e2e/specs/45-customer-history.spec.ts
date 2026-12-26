/**
 * Customer history beyond the search itself (11-customer-history): its filters, the CSV, erasing a
 * customer's data, and what is refused (docs/customer-history.md).
 */
import { readFile } from 'node:fs/promises';
import { test, expect, scoped, signIn } from '../src/fixtures/test.js';
import { ConsoleApi, phoneWithPersona } from '../src/fixtures/console-api.js';
import { sim } from '../src/fixtures/sim-client.js';
import { workCalls } from '../src/fixtures/worked-calls.js';
import { seedWorld } from '../src/fixtures/world.js';
import { Station } from '../src/pages/station.js';

const search = (api: ConsoleApi, value: string) => api.raw('POST', '/proxy/agency/customers/search', { by: 'phone', value });

test('a supervisor filters and exports a history, then erases it: the rows go and the number is not called again', async ({ page, world, supervisorApi, newUserPage }) => {
  const phone = phoneWithPersona('01');
  const campaign = await supervisorApi.createCampaign(world, {
    name: 'Erasable campaign', agents: [world.agents[0]], contacts: [{ name: 'Farah Khan', phone, city: 'Hyderabad' }],
  });
  await workCalls(page, world.agents[0], ['Voicemail']);

  const sup = await newUserPage(world.supervisor);
  await sup.goto(scoped(world, '/agency/customers'));
  await sup.getByRole('textbox', { name: 'Phone number' }).fill(phone);
  await sup.getByRole('button', { name: 'Search', exact: true }).click();
  const results = sup.getByTestId('customer-results');
  const rows = results.getByRole('list', { name: 'Timeline, newest first' }).getByRole('listitem').filter({ hasText: 'Campaign call · Erasable campaign' });
  await expect(rows).toHaveCount(1);
  await results.getByLabel('To', { exact: true }).fill('2026-01-31');
  await expect(results.getByTestId('customer-timeline-empty')).toHaveText('Nothing in this history matches these filters.');
  await results.getByLabel('To', { exact: true }).fill('');
  await expect(rows).toHaveCount(1);

  const [download] = await Promise.all([sup.waitForEvent('download'), results.getByRole('button', { name: 'Export CSV' }).click()]);
  const csv = await readFile((await download.path())!, 'utf8');
  expect(csv).toContain('Erasable campaign');
  expect(csv).toContain('voicemail');
  expect(csv.trim().split('\n').length).toBeGreaterThan(1);

  await results.getByRole('button', { name: 'Erase this number' }).click();
  const ask = sup.getByRole('dialog').or(sup.getByRole('alertdialog'));
  await expect(ask).toContainText('This cannot be undone.');
  await ask.getByRole('button', { name: 'Erase', exact: true }).click();
  await expect(sup.getByTestId('customer-erase-note')).toBeVisible();

  const contacts = await supervisorApi.raw('GET', `/proxy/agency/campaigns/${campaign.id}/contacts`);
  expect(contacts.text).not.toContain(phone);
  expect(contacts.text).not.toContain('Farah Khan');
  const again = await search(supervisorApi, phone);
  expect(again.text).not.toContain('Farah Khan');
  expect((again.json['summary'] as { dnc: unknown[] }).dnc).toHaveLength(1);
});

test('erasing waits for the call in progress to end', async ({ page, world, supervisorApi }) => {
  const phone = phoneWithPersona('01');
  await supervisorApi.createCampaign(world, { name: 'On the line', agents: [world.agents[0]], contacts: [{ name: 'Still Talking', phone }] });
  await signIn(page, world.agents[0]);
  const station = new Station(page);
  await station.startWork();
  await station.expectOnCallWith('Still Talking');
  const { search_id } = (await search(supervisorApi, phone)).json as { search_id: string };
  const erase = () => supervisorApi.raw('POST', '/proxy/agency/customers/erase', { search_id, add_to_dnc: false });
  expect(await erase()).toMatchObject({ status: 409, json: { code: 'call_in_progress' } });
  await station.endCall();
  await station.expectWrapUp();
  await station.fileOutcome('Voicemail', 'break');
  await expect.poll(async () => (await erase()).status).toBe(200);
  expect(await sim.calls(phone)).toHaveLength(1);
  // They asked for erasure without the Do Not Call list: it is not on it.
  expect(((await search(supervisorApi, phone)).json['summary'] as { dnc: unknown[] }).dnc).toHaveLength(0);
});

test('a number that is none is told so, one never called has no history, and a search belongs to who made it', async ({ page, world, supervisorApi }) => {
  for (const [value, why] of [['', 'empty'], ['call me', 'invalid_characters'], ['12345', 'too_short'], ['9.19876E+11', 'spreadsheet_number']] as const) {
    expect(await search(supervisorApi, value), value).toMatchObject({ status: 400, json: { code: 'invalid_number', number_error: why } });
  }
  const phone = phoneWithPersona('01');
  await supervisorApi.createCampaign(world, { name: 'Mine only', contacts: [{ name: 'Private Person', phone }], start: false });
  const mine = await search(supervisorApi, phone);
  expect(mine.text).toContain('Private Person');
  const search_id = mine.json['search_id'];

  const other = await seedWorld('Next door');
  const theirs = await ConsoleApi.as(other, other.supervisor);
  expect((await search(theirs, phone)).text, "another organisation's roster").not.toContain('Private Person');
  const agent = await ConsoleApi.as(world, world.agents[0]);
  for (const api of [theirs, agent]) {
    expect((await api.raw('POST', '/proxy/agency/customers/timeline', { search_id })).status).toBe(404);
    expect((await api.raw('POST', '/proxy/agency/customers/export', { search_id })).status).toBe(404);
  }
  expect((await agent.raw('POST', '/proxy/agency/customers/erase', { search_id })).status).toBe(403);
  expect((await supervisorApi.raw('POST', '/proxy/agency/customers/timeline', { search_id, cursor: 'made-up' })).status).toBe(400);

  await signIn(page, world.supervisor);
  await page.goto(scoped(world, '/agency/customers'));
  const box = page.getByRole('textbox', { name: 'Phone number' });
  await box.fill('12345');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(page.getByTestId('customer-search-error')).toBeVisible();
  await expect(page.getByTestId('customer-results')).toHaveCount(0);
  await box.fill(phoneWithPersona('02'));
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(page.getByTestId('customer-results')).toContainText('Nobody has called this number');
});
