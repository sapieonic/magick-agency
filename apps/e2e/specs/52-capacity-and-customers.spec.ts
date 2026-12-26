/**
 * What bounds a floor and feeds it: the account's call limit, a supervisor freeing a stuck agent,
 * customers added to a campaign on the page and read back, and the vendors a call's record needs
 * failing (storage at an upload, the recording's host, the transcription).
 */
import { readFile } from 'node:fs/promises';
import { test, expect, scoped, signIn } from '../src/fixtures/test.js';
import { analysisOn } from '../src/fixtures/call-analysis.js';
import { ConsoleApi, phoneWithPersona } from '../src/fixtures/console-api.js';
import { sim } from '../src/fixtures/sim-client.js';
import { superAdminRaw } from '../src/fixtures/super-admin-session.js';
import { workCalls } from '../src/fixtures/worked-calls.js';
import { Station } from '../src/pages/station.js';

test('the account’s call limit: with two agents free and one call allowed, the second waits for the first to end', async ({ page, world, supervisorApi, newUserPage }) => {
  expect((await superAdminRaw('PUT', `/tenants/${world.tenantId}/accounts/${world.accountId}/concurrency`, { max_concurrent_calls: 1 })).status).toBe(200);
  const phones = [phoneWithPersona('01'), phoneWithPersona('01')];
  const { id } = await supervisorApi.createCampaign(world, { name: 'One line', start: false, contacts: phones.map((phone, i) => ({ name: `Customer ${i}`, phone })) });
  const other = await newUserPage(world.agents[1]);
  await signIn(page, world.agents[0]);
  for (const p of [page, other]) await new Station(p).startWork();
  await supervisorApi.req('POST', `/proxy/agency/campaigns/${id}/start`, {});
  const calls = async () => (await Promise.all(phones.map((p) => sim.calls(p)))).flat();
  await expect.poll(async () => (await calls()).filter((c) => c.state === 'answered').length, { timeout: 30_000 }).toBe(1);
  // Long enough for several pacing rounds, with an agent free all the while.
  await page.waitForTimeout(5_000);
  expect(await calls()).toHaveLength(1);

  const [first] = await calls();
  await sim.hangup(first!.number);
  await expect.poll(async () => (await calls()).length, { timeout: 30_000 }).toBe(2);
  const second = (await calls()).find((c) => c.callId !== first!.callId)!;
  const ended = (await calls()).find((c) => c.callId === first!.callId)!.endedAt!;
  // The hangup and the server's word of it cross on the way: a second of grace, no more.
  expect(second.placedAt).toBeGreaterThan(ended - 1_000);
});

test('an agent stuck in wrap-up: the supervisor ends it, and the next customer comes', async ({ page, world, supervisorApi, newUserPage }) => {
  const { id } = await supervisorApi.createCampaign(world, {
    name: 'Stuck', agents: [world.agents[0]], contacts: ['Anil Kumar', 'Bela Bose'].map((name) => ({ name, phone: phoneWithPersona('01') })),
  });
  await signIn(page, world.agents[0]);
  const station = new Station(page);
  await station.startWork();
  await expect(page.getByText('On call', { exact: true })).toBeVisible({ timeout: 60_000 });
  await station.endCall();
  await station.expectWrapUp();
  const sup = await newUserPage(world.supervisor);
  await sup.goto(scoped(world, `/agency/campaigns/${id}/agents`));
  const row = sup.locator('[data-testid^="floor-row-"]').filter({ hasText: world.agents[0].name });
  const session = (await row.getAttribute('data-testid'))!.replace('floor-row-', '');
  const agent = await ConsoleApi.as(world, world.agents[1]);
  expect((await agent.raw('POST', `/proxy/agency/sessions/${session}/force-available`, {})).status, 'another agent').toBe(403);
  await row.getByRole('button').first().click();
  await sup.getByLabel(/^Reason/).fill('Left the desk');
  await sup.getByTestId('force-available-button').click();
  await sup.getByRole('dialog').last().getByRole('button', { name: 'End wrap-up' }).click();
  await expect(page.getByText('On call', { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect.poll(async () => (await supervisorApi.raw('GET', `/proxy/agency/campaigns/${id}/activity`)).text).toContain('Left the desk');
});

test('customers added on the page: checked, the bad row handed back, imported, and read back on their own page', async ({ page, world, supervisorApi }) => {
  const [good, kept] = [phoneWithPersona('01'), phoneWithPersona('01')];
  const { id } = await supervisorApi.createCampaign(world, { name: 'Growing', contacts: [{ name: 'Already Here', phone: kept }], agents: [], start: false });
  await signIn(page, world.supervisor);
  await page.goto(scoped(world, `/agency/campaigns/${id}/contacts/add`));
  await page.locator('input[type="file"]').setInputFiles({
    name: 'more.csv', mimeType: 'text/csv', buffer: Buffer.from(`name,phone,city\nAnil Kumar,${good},Pune\nShort Sanjay,12345,Surat\nAlready Here,${kept},Delhi`),
  });
  await page.getByRole('button', { name: 'Check the file' }).click();
  await expect(page.getByTestId('dry-run-note')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('rejected-sample')).toContainText('12345');
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download rejected rows' }).click();
  const rejected = await readFile(await (await download).path(), 'utf8');
  expect(rejected).toContain('Short Sanjay');
  expect(rejected).not.toContain('Anil Kumar');
  const roster = async () => (await supervisorApi.req<{ rows: Array<{ id: string; phone_e164: string }> }>('GET', `/proxy/agency/campaigns/${id}/contacts?limit=50`)).rows;
  expect(await roster(), 'a check adds nobody').toHaveLength(1);

  await page.getByTestId('review-next-steps').getByRole('button', { name: /^Import \d+ contacts?$/ }).click();
  await expect(page.locator('[data-testid="ingest-summary"][data-kind="import"]')).toBeVisible({ timeout: 30_000 });
  const rows = await roster();
  expect(rows.map((r) => r.phone_e164).sort()).toEqual([`+91${good}`, `+91${kept}`].sort());

  await page.goto(scoped(world, `/agency/campaigns/${id}/contacts/${rows.find((r) => r.phone_e164 === `+91${good}`)!.id}`));
  await expect(page.getByRole('main')).toContainText('Anil Kumar');
  await expect(page.getByRole('main')).toContainText('Pune');
  const csv = await supervisorApi.raw('GET', `/proxy/agency/campaigns/${id}/contacts.csv`);
  expect(csv.status).toBe(200);
  for (const phone of [good, kept]) expect(csv.text).toContain(phone);
  const agent = await ConsoleApi.as(world, world.agents[0]);
  expect((await agent.raw('GET', `/proxy/agency/campaigns/${id}/contacts.csv`)).status).toBe(403);
});

test('storage down at an upload: the list is refused and nothing is added, then it is taken', async ({ world, supervisorApi }) => {
  const { id } = await supervisorApi.createCampaign(world, { name: 'No storage', contacts: [], agents: [], start: false });
  const upload = () => {
    const form = new FormData();
    form.append('file', new Blob([`name,phone\nAnil Kumar,${phoneWithPersona('01')}`], { type: 'text/csv' }), 'list.csv');
    return supervisorApi.raw('POST', '/proxy/agency/ingest/upload', form);
  };
  await sim.failVendor('s3', 503, 100);
  const refused = await upload();
  expect(refused.status, refused.text).toBeGreaterThanOrEqual(500);
  expect((await sim.faultHits()).s3).toBeGreaterThan(0);
  await sim.clearFaults();
  expect((await upload()).status).toBe(201);
  expect((await supervisorApi.req<{ contacts_total: number }>('GET', `/proxy/agency/campaigns/${id}`)).contacts_total).toBe(0);
});

for (const vendor of ['recordings', 'gemini'] as const) {
  test(`${vendor === 'gemini' ? 'transcription' : 'the recording’s host'} down: the call is kept and its summary fails, then trying again makes it`, async ({ page, world, supervisorApi }) => {
    await sim.scriptAnalysis({ common: { summary: 'The customer will pay on Friday.' } });
    await supervisorApi.createCampaign(world, { name: 'Unheard', contacts: [{ name: 'Anil Kumar', phone: phoneWithPersona('01') }], agents: [world.agents[0]], fields: await analysisOn(world, supervisorApi) });
    await sim.failVendor(vendor, 503, 1000);
    await workCalls(page, world.agents[0], ['Voicemail'], { talkMs: 3_500 });
    const failures = async () => (await supervisorApi.raw('GET', '/proxy/agency/calls/analysis-failures')).text;
    await expect.poll(failures, { timeout: 60_000 }).toMatch(/:1[,}]/);
    expect((await sim.faultHits())[vendor]).toBeGreaterThan(0);
    const { rows } = await supervisorApi.req<{ rows: unknown[] }>('GET', '/proxy/agency/calls?limit=5');
    expect(rows).toHaveLength(1);

    await sim.clearFaults();
    expect((await supervisorApi.raw('POST', '/proxy/agency/calls/analysis-failures/retry', {})).status).toBeLessThan(300);
    await expect.poll(failures, { timeout: 40_000 }).toMatch(/:0[,}]/);
  });
}
