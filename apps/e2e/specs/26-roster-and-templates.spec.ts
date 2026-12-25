/**
 * The two things a campaign starts from: its customer list (bad rows, duplicates, numbers on Do Not
 * Call, the wrong column, the wrong file) and its template (the account's default, what a campaign
 * keeps of it, two people editing one).
 */
import { test, expect, scoped, signIn } from '../src/fixtures/test.js';
import { ConsoleApi, phoneWithPersona } from '../src/fixtures/console-api.js';
import { sim } from '../src/fixtures/sim-client.js';
import { Station } from '../src/pages/station.js';

interface Job { status: string; accepted: number; rejected: number; duplicates: number; rejected_by_reason: Record<string, number>; error_code?: string | null }

async function upload(api: ConsoleApi, csv: string, name = 'customers.csv', type = 'text/csv') {
  const form = new FormData();
  form.append('file', new Blob([csv], { type }), name);
  return api.raw('POST', '/proxy/agency/ingest/upload', form);
}
async function runJob(api: ConsoleApi, body: Record<string, unknown>): Promise<Job & { id: string }> {
  const { job_id: id } = await api.req<{ job_id: string }>('POST', '/proxy/agency/ingest/jobs', body);
  let job!: Job;
  await expect.poll(async () => (job = await api.req<Job>('GET', `/proxy/agency/ingest/jobs/${id}`)).status, { timeout: 30_000 }).toMatch(/completed|failed/);
  return { ...job, id };
}

test('a list with bad rows: the good customers are taken, each refused row says why, and nobody on Do Not Call is rung', async ({ page, world, supervisorApi }) => {
  const [good, blocked] = [phoneWithPersona('01'), phoneWithPersona('01')];
  await supervisorApi.doNotCall(world, blocked);
  const { id } = await supervisorApi.createCampaign(world, { name: 'Messy list', contacts: [], agents: [world.agents[0]], start: false });
  const csv = [
    'customer,mobile,city',
    `Anil Kumar,${good},Pune`,
    `Anil Again,+91 ${good},Pune`,
    'Short Sanjay,12345,Surat',
    'Blank Bina,,Nagpur',
    `Blocked Bharat,${blocked},Delhi`,
  ].join('\n');
  const up = await upload(supervisorApi, csv);
  const body = { ...up.json, campaign_id: id, phone_column: 'mobile' };

  // A dry run counts and adds nobody.
  const tried = await runJob(supervisorApi, { ...body, dry_run: true });
  expect(tried).toMatchObject({ status: 'completed', accepted: 1 });
  const contacts = async () => (await supervisorApi.req<{ rows: Array<{ phone_e164: string }> }>('GET', `/proxy/agency/campaigns/${id}/contacts?limit=50`)).rows.map((r) => r.phone_e164);
  expect(await contacts()).toEqual([]);

  const job = await runJob(supervisorApi, body);
  expect(job).toMatchObject({ status: 'completed', accepted: 1 });
  expect(job.rejected_by_reason).toMatchObject({ invalid_phone: 1, dnc_suppressed: 1, duplicate_phone: 1, missing_phone_value: 1 });
  const rejected = (await supervisorApi.raw('GET', `/proxy/agency/ingest/jobs/${job.id}/rejected.csv`)).text;
  for (const who of ['Short Sanjay', 'Blank Bina', 'Blocked Bharat']) expect(rejected).toContain(who);
  expect(rejected).not.toContain('Anil Kumar');

  // The same list again adds nobody twice.
  await runJob(supervisorApi, body);
  expect(await contacts()).toEqual([`+91${good}`]);

  await supervisorApi.req('POST', `/proxy/agency/campaigns/${id}/start`, {});
  await signIn(page, world.agents[0]);
  const station = new Station(page);
  await station.startWork();
  await station.expectOnCallWith('Anil Kumar');
  await station.endCall();
  await station.expectWrapUp();
  await station.fileOutcome('Voicemail');
  expect(await sim.calls(blocked)).toHaveLength(0);
  expect(await sim.calls(good)).toHaveLength(1);
});

test('a list that cannot be read: the wrong column, a file of the wrong kind, an empty file, another account’s file', async ({ world, supervisorApi }) => {
  const { id } = await supervisorApi.createCampaign(world, { name: 'Unreadable', contacts: [], start: false });
  const up = await upload(supervisorApi, `name,phone\nAnil Kumar,${phoneWithPersona('01')}`);
  expect(await runJob(supervisorApi, { ...up.json, campaign_id: id, phone_column: 'mobile' })).toMatchObject({ status: 'failed', error_code: 'phone_column_missing' });
  // Neither a picture nor an empty file has a phone column to read.
  for (const [what, file] of [
    ['a picture', await upload(supervisorApi, '\u0089PNG', 'photo.png', 'image/png')],
    ['an empty file', await upload(supervisorApi, '')],
  ] as const) {
    if (file.status !== 201) { expect(file.status, what).toBeLessThan(500); continue; }
    expect(await runJob(supervisorApi, { ...file.json, campaign_id: id, phone_column: 'phone' }), what).toMatchObject({ accepted: 0 });
  }
  const elsewhere = await supervisorApi.raw('POST', '/proxy/agency/ingest/jobs', { s3_key: 'agency-ingest/00000000-0000-4000-8000-000000000000/x/list.csv', file_name: 'list.csv', campaign_id: id, phone_column: 'phone' });
  expect(elsewhere.status).toBe(403);
  expect((await supervisorApi.req<{ contacts_total: number }>('GET', `/proxy/agency/campaigns/${id}`)).contacts_total).toBe(0);
});

const T = '/proxy/agency/campaign-templates';
interface Template { id: string; version: number }
const HOURS = { calling_window_start: '10:00', calling_window_end: '18:00', calling_days: [1, 2, 3], default_timezone: 'Asia/Kolkata' };

test('templates: a new campaign starts from the account’s default, and changing the template leaves it alone', async ({ page, world, supervisorApi }) => {
  const made = await supervisorApi.req<Template>('POST', T, { scope: 'account', name: 'Collections', make_default: true, sections: { hours: HOURS } });
  const create = (name: string, fields = {}) => supervisorApi.req<{ id: string; calling_window_start: string; calling_days: number[] }>('POST', '/proxy/agency/campaigns', { name, caller_ids: [world.callerIds[0]], telephony_provider: 'voicelink', ...fields });
  const first = await create('From the default');
  expect(first).toMatchObject({ calling_window_start: '10:00:00', calling_days: [1, 2, 3] });
  expect(await create('From no template', { template_id: null })).toMatchObject({ calling_days: [1, 2, 3, 4, 5] });

  const put = (sections: object, expected_version: number) => supervisorApi.raw('PUT', `${T}/${made.id}`, { name: 'Collections', description: null, based_on_template_id: null, sections, expected_version });
  expect((await put({ hours: { ...HOURS, calling_days: [6] } }, made.version)).status).toBe(200);
  // Someone else had it open on the old version: their save does not undo this one.
  expect((await put({}, made.version)).json).toMatchObject({ code: 'campaign_template_changed', current_version: made.version + 1 });
  expect(await create('After the change')).toMatchObject({ calling_days: [6] });
  expect(await supervisorApi.req('GET', `/proxy/agency/campaigns/${first.id}`)).toMatchObject({ calling_days: [1, 2, 3] });

  // Applied by hand, to a draft only.
  const apply = (id: string) => supervisorApi.raw('POST', `${T}/${made.id}/apply`, { campaign_ids: [id], sections: ['hours'] });
  expect((await apply(first.id)).json).toMatchObject({ results: [{ result: 'applied', changed_sections: ['hours'] }] });
  const running = await supervisorApi.createCampaign(world, { name: 'Already running', contacts: [{ name: 'Anil Kumar', phone: phoneWithPersona('01') }] });
  expect(JSON.stringify((await apply(running.id)).json)).toContain('campaign_not_draft');
  expect(await supervisorApi.req('GET', `/proxy/agency/campaigns/${running.id}`)).toMatchObject({ calling_days: [1, 2, 3, 4, 5, 6, 7] });

  await signIn(page, world.supervisor);
  await page.goto(scoped(world, '/settings/campaign-templates'));
  const list = page.getByRole('list', { name: 'This account’s templates' });
  await expect(list).toContainText('Account default');
  await expect(list).toContainText('version 2');
  await page.getByRole('button', { name: 'Stop using Collections as the default' }).click();
  await expect(page.getByRole('region', { name: 'New campaigns in this account start from' })).toContainText('Built-in settings');
  await expect.poll(async () => (await create('No default now')).calling_days).toEqual([1, 2, 3, 4, 5]);
  await page.getByRole('button', { name: 'Archive Collections' }).click();
  const ask = page.getByRole('dialog');
  if (await ask.isVisible().catch(() => false)) await ask.getByRole('button', { name: /^Archive/ }).click();
  await expect(list.getByText('Collections')).toHaveCount(0);
  await page.getByRole('button', { name: 'Archived', exact: true }).click();
  await expect(page.getByRole('main')).toContainText('Collections');
});

test('templates: what is refused, and for whom', async ({ world, supervisorApi }) => {
  const make = (body: object) => supervisorApi.raw('POST', T, { scope: 'account', name: 'Dues', sections: {}, ...body });
  expect((await make({})).status).toBe(201);
  expect((await make({ name: 'dues' })).json).toMatchObject({ code: 'campaign_template_name_taken' });
  expect((await make({ name: '  ' })).json).toMatchObject({ code: 'campaign_template_invalid' });
  expect((await make({ name: 'Never', sections: { hours: { ...HOURS, calling_days: [] } } })).json).toMatchObject({ code: 'campaign_template_section_invalid', sections: ['hours'] });
  expect((await make({ name: 'Unknown', sections: { hats: {} } })).status).toBe(400);
  const agent = await ConsoleApi.as(world, world.agents[0]);
  expect((await agent.raw('POST', T, { scope: 'account', name: 'Mine', sections: {} })).status).toBe(403);
});
