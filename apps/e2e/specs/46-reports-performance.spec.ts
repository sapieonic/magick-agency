/**
 * Reports over calls that were really worked: Team performance, Compare agents, Analytics and the
 * campaign's Insights agree with what the two agents did; each refuses what it cannot answer.
 */
import type { Page } from '@playwright/test';
import { test, expect, scoped } from '../src/fixtures/test.js';
import { ConsoleApi, phoneWithPersona } from '../src/fixtures/console-api.js';
import { ZONE, day } from '../src/fixtures/dates.js';
import { workCalls } from '../src/fixtures/worked-calls.js';
import { seedWorld, setFlag, type World, type WorldUser } from '../src/fixtures/world.js';

const OUTCOMES = [
  { code: 'interested', label: 'Interested', is_success: true },
  { code: 'refused', label: 'Not interested' },
  { code: 'voicemail', label: 'Voicemail', retry: { delay_minutes: 240, max_attempts: 2 } },
];
const people = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `Customer ${i}`, phone: phoneWithPersona('01') }));

/** Asha takes two calls (Interested, Not interested), Ravi one (Interested). */
async function workedCampaign(world: World, api: ConsoleApi, asha: Page, newUserPage: (user: WorldUser) => Promise<Page>): Promise<{ id: string }> {
  const campaign = await api.createCampaign(world, { name: 'Worked campaign', contacts: people(3), outcomes: OUTCOMES });
  // Ravi takes the first call and goes on a break; Asha takes the rest.
  await workCalls(await newUserPage(world.agents[1]), world.agents[1], ['Interested']);
  await workCalls(asha, world.agents[0], ['Interested', 'Not interested']);
  return campaign;
}

test('Team performance, Compare agents, Analytics and Insights all say what the agents did', async ({ page, world, supervisorApi, newUserPage }) => {
  await setFlag(world, 'agency_team_performance_enabled', true);
  const campaign = await workedCampaign(world, supervisorApi, page, newUserPage);
  const [ashaName, raviName] = [world.agents[0].name, world.agents[1].name];
  const sup = await newUserPage(world.supervisor);

  // The reports read the hourly rollup: wait until it has the last call and its outcome.
  const trends = () => supervisorApi.req<{ buckets: Array<{ dials: number; connected: number; successes: number }> }>('GET', `/proxy/agency/campaigns/${campaign.id}/insights/trends`);
  await expect.poll(async () => (await trends()).buckets.reduce((a, b) => ({ dials: a.dials + b.dials, connected: a.connected + b.connected, successes: a.successes + b.successes }), { dials: 0, connected: 0, successes: 0 }))
    .toEqual({ dials: 3, connected: 3, successes: 2 });

  await test.step('Team performance', async () => {
    await sup.goto(scoped(world, '/agency/reports'));
    await sup.getByRole('navigation', { name: 'Reports pages' }).getByRole('link', { name: 'Team performance' }).click();
    await expect(sup.getByRole('heading', { name: 'Team performance', level: 1 })).toBeVisible();
    // "Today" is the reader's own day; the last 7 days hold the calls in every zone.
    await sup.getByRole('combobox', { name: 'When' }).selectOption({ label: 'Last 7 days' });
    const table = sup.getByRole('region', { name: 'Agents table' });
    await expect(table.getByRole('row').filter({ hasText: ashaName }).getByRole('cell').first()).toHaveText('2');
    await expect(table.getByRole('row').filter({ hasText: raviName }).getByRole('cell').first()).toHaveText('1');
    const outcomes = sup.getByRole('region', { name: /^What happened on/ });
    // The last call may be counted a moment before its outcome is ("No outcome chosen 1").
    // The server reuses an answer for 30 s, so one read too early is served that long: wait past it.
    await expect(async () => {
      await sup.reload();
      await expect(outcomes.getByRole('listitem').filter({ hasText: 'Not interested' })).toContainText('1', { timeout: 3_000 });
    }).toPass({ timeout: 45_000 });
    await expect(outcomes.getByRole('listitem').filter({ hasText: /^Interested/ })).toContainText('2');
    await sup.getByRole('combobox', { name: 'Campaign' }).selectOption({ label: 'Worked campaign' });
    await expect(table.getByRole('row').filter({ hasText: ashaName })).toBeVisible();
  });

  await test.step('Compare agents', async () => {
    await sup.goto(scoped(world, '/agency/compare'));
    await sup.getByRole('button', { name: new RegExp(`^${ashaName}`) }).click();
    await sup.getByRole('button', { name: new RegExp(`^${raviName}`) }).click();
    const handled = sup.getByRole('table', { name: /^Every figure on this page/ }).getByRole('row').filter({ hasText: 'Calls handled' });
    await expect(handled.getByRole('cell').nth(0)).toHaveText('2');
    await expect(handled.getByRole('cell').nth(1)).toHaveText('1');
    // Three calls judge nobody.
    await expect(sup.getByRole('region', { name: 'What stands out' })).toContainText('Nothing is judged yet');
    await sup.getByRole('button', { name: 'Save as new view' }).click();
    await sup.getByRole('textbox', { name: /name/i }).fill('Morning pair');
    await sup.getByRole('button', { name: /^Save/ }).last().click();
    await sup.reload();
    await expect(sup.getByLabel('Saved views')).toContainText('Morning pair');
  });

  await test.step('Analytics, by agent', async () => {
    await sup.goto(scoped(world, '/agency/analytics'));
    await sup.getByRole('tab', { name: 'By agent' }).click();
    const row = (name: string) => sup.getByRole('table', { name: /^Everyone who dialled/ }).getByRole('row').filter({ hasText: name }).getByRole('cell');
    await expect(row(ashaName).nth(0)).toHaveText('2');
    await expect(row(raviName).nth(0)).toHaveText('1');
    await expect(row('Team · this window').nth(0)).toHaveText('3');
  });

  await test.step("the campaign's Insights", async () => {
    await sup.goto(scoped(world, `/agency/campaigns/${campaign.id}/overview`));
    const insights = sup.getByRole('region', { name: 'Campaign insights' });
    await expect(insights.getByRole('link', { name: '3 dials', exact: true })).toBeVisible();
    await expect(insights.getByRole('link', { name: '3 contacts attempted', exact: true }).first()).toBeVisible();
    await insights.getByRole('button', { name: 'Yesterday' }).click();
    await expect(insights.getByRole('link', { name: '3 dials', exact: true })).toHaveCount(0);
    await insights.getByRole('button', { name: 'Lifetime' }).click();
    await expect(insights.getByRole('link', { name: '3 dials', exact: true })).toBeVisible();
  });
});

test('Insights before a campaign starts say what is ready and what is not, and what was uploaded', async ({ world, supervisorApi }) => {
  const draft = await supervisorApi.createCampaign(world, { name: 'Not started', contacts: people(4), agents: [], start: false });
  const base = `/proxy/agency/campaigns/${draft.id}/insights`;
  const ready = await supervisorApi.req<{ ready: boolean; checks: Array<{ code: string; result: string; count: number | null }> }>('GET', `${base}/readiness`);
  const check = (code: string) => ready.checks.find((c) => c.code === code);
  expect(check('roster_uploaded')).toMatchObject({ result: 'pass', count: 4 });
  expect(check('agents_staffed')?.result).not.toBe('pass');
  const { uploads } = await supervisorApi.req<{ uploads: Array<Record<string, unknown>> }>('GET', `${base}/uploads`);
  expect(uploads).toHaveLength(1);
  expect(uploads[0]).toMatchObject({ rows_read: 4, accepted: 4, rejected: 0 });
  expect((await supervisorApi.req<{ roster: { total: number; attempted: number } }>('GET', `${base}/summary`)).roster).toMatchObject({ total: 4, attempted: 0 });
  expect((await supervisorApi.raw('GET', `${base}/activity?from=yesterday&to=today`)).json).toMatchObject({ code: 'invalid_insights_query' });
});

test("a report refuses a bad window, zone or agent, an agent's sign-in, and another account's campaign", async ({ world, supervisorApi }) => {
  await setFlag(world, 'agency_team_performance_enabled', true);
  const campaign = await supervisorApi.createCampaign(world, { name: 'Quiet', contacts: people(1), start: false });
  const team = (q: Record<string, string>) => supervisorApi.raw('GET', `/proxy/agency/team-performance?${new URLSearchParams({ from: day(-1), to: day(), timezone: ZONE, ...q })}`);
  expect((await team({})).status).toBe(200);
  expect((await team({ from: day(-100) })).status).toBe(400);
  expect((await team({ to: day(3) })).status).toBe(400);
  expect((await team({ timezone: 'Asia/Atlantis' })).status).toBe(400);
  expect((await team({ campaign_id: '00000000-0000-4000-8000-000000000000' })).status).toBe(404);

  const agent = await ConsoleApi.as(world, world.agents[0]);
  const compare = (body: Record<string, unknown>, api = supervisorApi) => api.raw('POST', '/proxy/agency/compare/query', {
    campaign_id: campaign.id, agent_ids: [agent.userId], metrics: [{ kind: 'builtin', key: 'calls_handled' }], from: day(-1), to: day(), timezone: ZONE, ...body,
  });
  expect(await compare({})).toMatchObject({ status: 404, json: { code: 'compare_agent_not_in_cohort' } });
  expect(await compare({ metrics: [{ kind: 'builtin', key: 'charm' }] })).toMatchObject({ status: 400, json: { code: 'compare_metric_invalid' } });
  expect(await compare({ from: day(), to: day(-2) })).toMatchObject({ status: 400, json: { code: 'compare_window_invalid' } });
  expect(await compare({ campaign_id: undefined })).toMatchObject({ status: 400, json: { code: 'compare_campaign_required' } });

  const other = await seedWorld('Their reports');
  const theirs = await ConsoleApi.as(other, other.supervisor);
  expect(await compare({}, theirs)).toMatchObject({ status: 404, json: { code: 'compare_campaign_not_found' } });
  expect((await compare({}, agent)).status).toBe(403);
  for (const path of ['/proxy/agency/team-performance', '/proxy/agency/report-subscriptions', `/proxy/agency/campaigns/${campaign.id}/insights/summary`]) {
    expect(await agent.statusOf(path), path).toBe(403);
  }
});
