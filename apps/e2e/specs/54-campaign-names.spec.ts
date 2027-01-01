/**
 * Campaign names (docs/decisions.md CN1–CN6): one of a name in an account. New campaign, Settings,
 * Retry contacts and a restore from the archive, each told of a taken name where it is typed.
 */
import { test, expect, scoped, signIn } from '../src/fixtures/test.js';
import { phoneWithPersona } from '../src/fixtures/console-api.js';
import { CampaignPages } from '../src/pages/campaign.js';

const taken = (name: string) => `There is already a campaign called "${name}" in this account. Choose another name.`;
const path = (id: string, rest = '') => `/proxy/agency/campaigns/${id}${rest}`;
const anil = () => [{ name: 'Anil Kumar', phone: phoneWithPersona('01') }];

test('New campaign: a taken name is said under the name when the customers are added, and the file is kept', async ({ page, world, supervisorApi }) => {
  await supervisorApi.createCampaign(world, { name: 'Diwali dues', contacts: anil(), start: false });
  await signIn(page, world.supervisor);
  await page.goto(scoped(world, '/agency/campaigns/new'));
  const name = page.getByLabel('Campaign name');
  await name.fill(' diwali DUES ');
  const number = page.getByTestId('caller-id-field').getByRole('checkbox').first();
  if (!(await number.isChecked())) await number.check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.locator('input[type=file]').setInputFiles({
    name: 'customers.csv', mimeType: 'text/csv', buffer: Buffer.from(`name,phone\nPriya Shah,${phoneWithPersona('01')}`),
  });
  await page.getByRole('button', { name: 'Add 1 customer' }).click();

  await expect(page.getByText(taken('diwali DUES'))).toHaveCount(1);
  await expect(name).toHaveValue(' diwali DUES ');
  await expect(name).toBeFocused();
  await expect(number).toBeChecked();
  await page.screenshot({ path: test.info().outputPath('new-campaign-name-taken.png') });

  await name.fill('Diwali dues, second list');
  await expect(page.getByText(taken('diwali DUES'))).toHaveCount(0);
  await page.getByRole('button', { name: 'Continue' }).click();
  // The checked file is still there: nothing is uploaded again.
  await page.getByRole('button', { name: 'Add 1 customer' }).click();
  await expect(page.getByText('What is this campaign for?')).toBeVisible({ timeout: 30_000 });
  const { campaigns } = await supervisorApi.req<{ campaigns: Array<{ name: string; contacts_total: number }> }>('GET', '/proxy/agency/campaigns');
  expect(Object.fromEntries(campaigns.map((c) => [c.name, c.contacts_total]))).toEqual({ 'Diwali dues': 1, 'Diwali dues, second list': 1 });
  expect(campaigns).toHaveLength(2);
});

test('Settings: a rename to a taken name keeps the other edits, and both save under a free one', async ({ page, world, supervisorApi }) => {
  await supervisorApi.createCampaign(world, { name: 'Diwali dues', contacts: anil(), start: false });
  const { id } = await supervisorApi.createCampaign(world, { name: 'Holi dues', contacts: anil(), start: false });
  await signIn(page, world.supervisor);
  await page.goto(scoped(world, `/agency/campaigns/${id}/settings`));
  const name = page.getByRole('textbox', { name: /Campaign name/ });
  await name.fill('DIWALI dues');
  const number = page.getByTestId('caller-id-field').getByRole('checkbox').nth(1);
  await expect(number).not.toBeChecked();
  await number.check();
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByText(taken('DIWALI dues'))).toBeVisible();
  await expect(name).toHaveValue('DIWALI dues');
  await expect(number).toBeChecked();
  await page.screenshot({ path: test.info().outputPath('settings-name-taken.png') });
  await name.fill('Holi dues 2');
  await expect(page.getByText(taken('DIWALI dues'))).toHaveCount(0);
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Holi dues 2' })).toBeVisible();
  const saved = await supervisorApi.req<{ name: string; caller_ids: string[] }>('GET', path(id));
  expect(saved.name).toBe('Holi dues 2');
  expect(saved.caller_ids).toHaveLength(2);
});

test('Retry contacts: the name offered is free each time, and a typed one that is taken is said under it', async ({ page, world, supervisorApi }) => {
  const { id } = await supervisorApi.createCampaign(world, { name: 'Diwali dues', contacts: anil(), start: false });
  // The first retry has the plain default name.
  const first = await supervisorApi.req<{ campaign: { name: string } }>('POST', path(id, '/retry'), { selector: { state: ['pending'] } });
  expect(first.campaign.name).toBe('Diwali dues — Retry 1');
  await supervisorApi.req('POST', path(id, '/start'), {});
  await supervisorApi.req('POST', path(id, '/stop'), {});
  await expect.poll(async () => (await supervisorApi.req<{ status: string }>('GET', path(id))).status, { timeout: 45_000 }).toBe('stopped');

  await signIn(page, world.supervisor);
  await new CampaignPages(page, world, id).openOverview();
  await page.getByRole('button', { name: /^Retry/ }).first().click();
  const dialog = page.getByRole('dialog');
  const name = dialog.getByLabel('Campaign name');
  await expect(name).toHaveValue('Diwali dues — Retry 1 (2)');
  // The dialog's own first focus comes a moment after it opens, and would take the keys below.
  await expect(dialog.getByRole('button', { name: 'Close' })).toBeFocused();

  const create = async () => {
    await dialog.getByRole('button', { name: 'Create retry campaign' }).focus();
    await page.keyboard.press('e');
    await page.keyboard.press('e');
  };
  await name.fill('diwali dues');
  await create();
  await expect(dialog.getByText(taken('diwali dues'))).toBeVisible();
  await expect(name).toBeFocused();
  await expect(name).toHaveValue('diwali dues');
  await page.screenshot({ path: test.info().outputPath('retry-name-taken.png') });
  await name.fill('Diwali dues, again');
  await create();
  await expect(page.getByRole('heading', { level: 1, name: 'Diwali dues, again' })).toBeVisible({ timeout: 20_000 });
});

test('Archive: the name is free while archived, and a restore is refused while another campaign has it', async ({ page, world, supervisorApi }) => {
  const { id } = await supervisorApi.createCampaign(world, { name: 'Diwali dues', contacts: anil(), start: false });
  await supervisorApi.req('POST', path(id, '/archive'), {});
  await supervisorApi.createCampaign(world, { name: 'Diwali dues', contacts: anil(), start: false });
  await signIn(page, world.supervisor);
  await page.goto(scoped(world, '/agency/campaigns/archived'));
  await page.getByRole('button', { name: /^Restore/ }).click();
  await expect(page.getByText('Another campaign in this account now has the name "Diwali dues". Rename one of them, then restore this one.')).toBeVisible();
  await supervisorApi.req('PATCH', path(id), { name: 'Diwali dues, last year' });
  await page.reload();
  await page.getByRole('button', { name: /^Restore/ }).click();
  await expect(page.getByRole('button', { name: /^Restore/ })).toHaveCount(0);
});
