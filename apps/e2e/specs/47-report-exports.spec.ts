/**
 * Report exports (docs/reports.md): asked for from the page, rendered in the server, stored,
 * downloaded and mailed; the schedules; who may see and ask for which.
 */
import { readFile } from 'node:fs/promises';
import { test, expect, scoped } from '../src/fixtures/test.js';
import { ConsoleApi } from '../src/fixtures/console-api.js';
import { ZONE, day } from '../src/fixtures/dates.js';
import { sim } from '../src/fixtures/sim-client.js';
import { seedWorld } from '../src/fixtures/world.js';

interface Run { id: string; status: string; files: Array<{ format: string; bytes: number }>; error: { code: string } | null; subscription_id: string | null }

const runOf = (api: ConsoleApi, id: string) => api.req<Run>('GET', `/proxy/agency/reports/${id}`);
async function finished(api: ConsoleApi, id: string): Promise<Run> {
  await expect.poll(async () => (await runOf(api, id)).status, { timeout: 60_000 }).toMatch(/^(ready|failed)$/);
  return runOf(api, id);
}
const ask = (api: ConsoleApi, kind: string, subject_id: string, more: Record<string, unknown> = {}) =>
  api.raw('POST', '/proxy/agency/reports', { kind, subject_id, from: day(-6), to: day(), timezone: ZONE, formats: ['xlsx'], ...more });

test('the account report is exported from the page as PDF and Excel, mailed, and downloaded', async ({ world, supervisorApi, newUserPage }) => {
  const page = await newUserPage(world.supervisor);
  await page.goto(scoped(world, '/agency/reports'));
  await expect(page.getByText('No reports yet')).toBeVisible();
  await page.getByRole('button', { name: 'Export account report' }).click();
  const dialog = page.getByRole('dialog', { name: 'Export account report' });
  await dialog.getByRole('checkbox', { name: 'PDF' }).uncheck();
  await dialog.getByRole('checkbox', { name: 'Excel' }).uncheck();
  await dialog.getByRole('button', { name: 'Export', exact: true }).click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  expect((await supervisorApi.req<{ runs: Run[] }>('GET', '/proxy/agency/reports')).runs, 'no format, no run').toEqual([]);
  await dialog.getByRole('checkbox', { name: 'PDF' }).check();
  await dialog.getByRole('checkbox', { name: 'Excel' }).check();
  await dialog.getByRole('checkbox', { name: 'Email me when it’s ready' }).check();
  await dialog.getByRole('button', { name: 'Export', exact: true }).click();

  const all = async () => (await supervisorApi.req<{ runs: Run[] }>('GET', '/proxy/agency/reports')).runs;
  await expect.poll(async () => (await all()).length).toBe(1);
  const runs = await all();
  const run = await finished(supervisorApi, runs[0]!.id);
  expect(run).toMatchObject({ status: 'ready', error: null });
  for (const [format, magic] of [['pdf', '%PDF'], ['xlsx', 'PK']] as const) {
    const { url } = await supervisorApi.req<{ url: string }>('GET', `/proxy/agency/reports/${run.id}/files/${format}`);
    const file = Buffer.from(await (await fetch(url)).arrayBuffer());
    expect(file.subarray(0, magic.length).toString(), format).toBe(magic);
    expect(file.length, format).toBe(run.files.find((f) => f.format === format)!.bytes);
  }
  await expect.poll(async () => (await sim.mail(world.supervisor.email)).filter((m) => /report/i.test(m.subject)).length).toBe(1);

  await page.goto(scoped(world, `/agency/reports/${run.id}`));
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: /Excel/ }).or(page.getByRole('link', { name: /Excel/ })).first().click()]);
  expect((await readFile((await download.path())!)).subarray(0, 2).toString()).toBe('PK');
});

test('an agent review and a campaign report are made; the agent sees their own review alone', async ({ world, supervisorApi }) => {
  const campaign = await supervisorApi.createCampaign(world, { name: 'Reported', contacts: [{ name: 'Anil Kumar', phone: '9000000001' }], start: false });
  const [asha, ravi] = await Promise.all(world.agents.map((a) => ConsoleApi.as(world, a)));
  const review = await ask(supervisorApi, 'agent', asha!.userId);
  const whole = await ask(supervisorApi, 'campaign', campaign.id);
  expect([review.status, whole.status], review.text + whole.text).toEqual([202, 202]);
  expect((await finished(supervisorApi, review.json['id'] as string)).status).toBe('ready');
  expect((await finished(supervisorApi, whole.json['id'] as string)).status).toBe('ready');

  const own = await ask(asha!, 'agent', asha!.userId);
  expect(own.status, own.text).toBe(202);
  expect((await finished(asha!, own.json['id'] as string)).status).toBe('ready');
  expect((await ask(asha!, 'agent', ravi!.userId)).status).toBeGreaterThanOrEqual(403);
  expect((await ask(asha!, 'campaign', campaign.id)).status).toBe(403);
  for (const id of [own.json['id'], whole.json['id']]) expect(await ravi!.statusOf(`/proxy/agency/reports/${String(id)}`)).toBe(404);
  expect(await ravi!.statusOf(`/proxy/agency/reports/${String(own.json['id'])}/files/xlsx`)).toBe(404);
});

test('a report is refused with a bad window, zone, format or subject, and another organisation finds none of it', async ({ world, supervisorApi }) => {
  const acc = world.accountId;
  for (const [more, code] of [
    [{ from: day(-80) }, 'report_window_too_long'], [{ from: day(), to: day(-1) }, 'report_window_invalid'], [{ timezone: 'Nowhere/Land' }, 'report_timezone_invalid'],
  ] as const) expect(await ask(supervisorApi, 'account', acc, more), JSON.stringify(more)).toMatchObject({ status: 400, json: { code } });
  for (const more of [{ formats: [] }, { formats: ['docx'] }, { formats: ['pdf', 'pdf'] }]) expect((await ask(supervisorApi, 'account', acc, more)).status).toBe(400);
  expect((await ask(supervisorApi, 'campaign', '00000000-0000-4000-8000-000000000000')).status).toBe(404);

  const made = await ask(supervisorApi, 'account', acc);
  const id = made.json['id'] as string;
  await finished(supervisorApi, id);
  const other = await seedWorld('Nosy');
  const theirs = await ConsoleApi.as(other, other.supervisor);
  expect(await theirs.statusOf(`/proxy/agency/reports/${id}`)).toBe(404);
  expect(await theirs.statusOf(`/proxy/agency/reports/${id}/files/xlsx`)).toBe(404);
  expect((await ask(theirs, 'account', acc)).status).toBe(404);
});

test('a scheduled report is made on the page, run now and mailed, paused, and deleted', async ({ world, supervisorApi, newUserPage }) => {
  const page = await newUserPage(world.supervisor);
  await page.goto(scoped(world, '/agency/reports'));
  await page.getByRole('tab', { name: 'Subscriptions' }).click();
  await page.getByRole('button', { name: 'New scheduled report' }).click();
  const dialog = page.getByRole('dialog', { name: 'New scheduled report' });
  await dialog.getByLabel('Report', { exact: true }).selectOption({ label: 'Account report' });
  await dialog.getByRole('radio', { name: 'Daily' }).check();
  await dialog.getByRole('button', { name: 'Create schedule' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('region', { name: 'Scheduled reports' })).toContainText(/Daily at 08:30/);

  const path = '/proxy/agency/report-subscriptions';
  const list = async () => (await supervisorApi.req<{ subscriptions: Array<{ id: string; enabled: boolean; next_run_at: string | null; cadence: string }> }>('GET', path)).subscriptions;
  const [sub] = await list();
  expect(sub).toMatchObject({ cadence: 'daily', enabled: true });
  expect(new Date(sub!.next_run_at!).getTime()).toBeGreaterThan(Date.now());

  const now = await supervisorApi.raw('POST', `${path}/${sub!.id}/run-now`);
  expect(now.status, now.text).toBe(202);
  expect((await finished(supervisorApi, now.json['id'] as string)).status).toBe('ready');
  await expect.poll(async () => (await sim.mail(world.supervisor.email)).filter((m) => /report/i.test(m.subject)).length).toBe(1);

  expect((await supervisorApi.raw('PATCH', `${path}/${sub!.id}`, { enabled: false })).status).toBe(200);
  expect((await list())[0]).toMatchObject({ enabled: false });

  // Only supervisors of this account may be sent one.
  const agent = await ConsoleApi.as(world, world.agents[0]);
  const create = (more: Record<string, unknown>) => supervisorApi.raw('POST', path, {
    kind: 'account', subject_id: world.accountId, cadence: 'daily', send_local_time: '08:30', timezone: ZONE, formats: ['pdf'], recipient_user_ids: [supervisorApi.userId], ...more,
  });
  expect(await create({ recipient_user_ids: [agent.userId] })).toMatchObject({ status: 400, json: { code: 'report_recipient_invalid' } });
  expect(await create({ send_local_time: '25:00' })).toMatchObject({ status: 400, json: { code: 'report_subscription_invalid' } });
  expect(await create({ cadence: 'weekly' })).toMatchObject({ status: 400, json: { code: 'report_subscription_invalid' } });

  expect((await supervisorApi.raw('DELETE', `${path}/${sub!.id}`)).status).toBeLessThan(300);
  expect(await list()).toEqual([]);
  expect((await supervisorApi.raw('POST', `${path}/${sub!.id}/run-now`)).status).toBe(404);
});
