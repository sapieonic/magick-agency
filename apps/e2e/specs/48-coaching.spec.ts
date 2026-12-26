/**
 * Talking style coaching (docs/talking-style.md): a call long enough is read against the checklist
 * and shown on its page, "Not right?" is kept, the Coaching tab counts it and judges nobody on one
 * call, and a plan is agreed, shown and completed. A full verdict needs 40 calls of 30 s an agent,
 * more than a suite in real time can talk.
 */
import { test, expect, scoped } from '../src/fixtures/test.js';
import { analysisOn } from '../src/fixtures/call-analysis.js';
import { ConsoleApi, phoneWithPersona } from '../src/fixtures/console-api.js';
import { ZONE, day } from '../src/fixtures/dates.js';
import { sim } from '../src/fixtures/sim-client.js';
import { workCalls } from '../src/fixtures/worked-calls.js';
import { seedWorld, setFlag } from '../src/fixtures/world.js';

const OUTCOMES = [{ code: 'interested', label: 'Interested', is_success: true }, { code: 'refused', label: 'Not interested' }];
/**
 * The day's readings open at 8 AM India time and spread to 9 PM (TS25), whatever the campaign's
 * hours: a call before then is recorded as over the limit, never read. The spec checks which it is, but for
 * a run in which 8 AM or midnight passes between its start and the reading.
 */
const readingsOpen = () => Number(new Intl.DateTimeFormat('en-GB', { timeZone: ZONE, hour: 'numeric', hour12: false }).format(new Date())) % 24 >= 8;
const SUCCESS = { kind: 'builtin', key: 'success_rate' };

test('a call of 30 seconds is read for talking style, shown on its page and in Coaching, and a plan follows', async ({ page, world, supervisorApi, newUserPage }) => {
  test.slow();
  await setFlag(world, 'agency_talking_style_enabled', true);
  // So that the first minutes of the day already have room for a call.
  await setFlag(world, 'agency_talking_style_daily_cap', 2000);
  const openAtStart = readingsOpen();
  await sim.scriptAnalysis({ style: { greeted: { answer: true, turn_index: 0 }, empathy_shown: { answer: false, turn_index: null } } });
  const campaign = await supervisorApi.createCampaign(world, {
    name: 'Coached campaign', outcomes: OUTCOMES, fields: await analysisOn(world, supervisorApi),
    contacts: [{ name: 'Long Talker', phone: phoneWithPersona('01') }, { name: 'Short Talker', phone: phoneWithPersona('01') }],
  });
  const ravi = await newUserPage(world.agents[1]);
  await Promise.all([
    workCalls(page, world.agents[0], ['Interested'], { talkMs: 31_000 }),
    workCalls(ravi, world.agents[1], ['Not interested'], { talkMs: 4_000 }),
  ]);
  const [asha, other] = await Promise.all(world.agents.map((a) => ConsoleApi.as(world, a)));

  const attempts = async () => (await supervisorApi.req<{ rows: Array<{ id: string; agent_user_id: string; webrtc_call_id: string }> }>('GET', `/proxy/agency/campaigns/${campaign.id}/attempts`)).rows;
  const long = (await attempts()).find((r) => r.agent_user_id === asha!.userId)!;
  const style = () => supervisorApi.raw('GET', `/proxy/agency/coaching/calls/${long.webrtc_call_id}`);
  await expect.poll(async () => (await style()).text, { timeout: 60_000 }).toMatch(/"status":"(scored|capped)"/);
  const open = (await style()).text.includes('"status":"scored"');
  if (readingsOpen() === openAtStart) expect(open, 'read from 8 AM India time, over the limit before').toBe(openAtStart);
  test.info().annotations.push({ type: 'readings', description: open ? 'open: the call is read' : 'before 8 AM India time: the call is over the limit' });

  const sup = await newUserPage(world.supervisor);
  await sup.goto(scoped(world, `/agency/campaigns/${campaign.id}/attempts/${long.id}`));
  const panel = sup.getByTestId('call-style-panel');
  await expect(panel).toHaveAttribute('data-status', open ? 'scored' : 'capped');
  await expect(panel.getByRole('list', { name: 'Checklist' })).toHaveCount(open ? 1 : 0);
  if (open) await expect(panel.getByTestId('call-style-result')).toHaveText('This call: Connected.');
  else await expect(panel.getByTestId('call-style-none')).toBeVisible();

  await test.step('the Coaching tab counts the calls and judges nobody on them', async () => {
    await sup.goto(scoped(world, '/agency/coaching'));
    await sup.getByRole('button', { name: new RegExp(`^${world.agents[0].name}`) }).click();
    await sup.getByRole('button', { name: new RegExp(`^${world.agents[1].name}`) }).click();
    await expect(sup.getByRole('progressbar', { name: new RegExp(`^${world.agents[0].name}: ${open ? 1 : 0} of 40`) })).toBeVisible();
    await expect(sup.getByRole('progressbar', { name: new RegExp(`^${world.agents[1].name}: 0 of 40`) })).toBeVisible();
  });

  const query = (body: Record<string, unknown>) => supervisorApi.raw('POST', '/proxy/agency/coaching/query', {
    campaign_id: campaign.id, agent_ids: [asha!.userId, other!.userId], result: SUCCESS, from: day(-1), to: day(), timezone: ZONE, ...body,
  });
  const answer = await query({});
  expect(answer.status, answer.text).toBe(200);
  const agents = answer.json['agents'] as Array<{ agent_user_id: string; coverage: Record<string, number> }>;
  expect(agents.map((a) => [a.agent_user_id, a.coverage['scored']])).toEqual([[asha!.userId, open ? 1 : 0], [other!.userId, 0]]);
  expect(answer.json['verdict']).toMatchObject({ leading_agent_id: null, weaker_agent_id: null });
  expect(await query({ agent_ids: [asha!.userId, asha!.userId] })).toMatchObject({ status: 400, json: { code: 'coaching_agents_invalid' } });
  expect(await query({ result: { kind: 'builtin', key: 'choose_time' } })).toMatchObject({ status: 400, json: { code: 'coaching_result_invalid' } });

  await test.step('a plan: one active per agent, reviewed and completed', async () => {
    const make = (more: Record<string, unknown> = {}) => supervisorApi.raw('POST', '/proxy/agency/coaching/plans', {
      campaign_id: campaign.id, agent_user_id: asha!.userId, compared_with_agent_id: other!.userId, result: SUCCESS,
      from: day(-1), to: day(), timezone: ZONE, focus_facets: ['empathy_shown'], note: 'Name the feeling first', ...more,
    });
    expect(await make({ focus_facets: ['charm'] })).toMatchObject({ status: 400, json: { code: 'coaching_plan_invalid' } });
    const plan = await make();
    expect(plan.status, plan.text).toBe(201);
    expect(await make()).toMatchObject({ status: 409, json: { code: 'coaching_plan_exists' } });
    await sup.goto(scoped(world, '/agency/coaching/plans'));
    await expect(sup.getByText(world.agents[0].name).first()).toBeVisible();
    await sup.goto(scoped(world, `/agency/coaching/plans/${String(plan.json['id'])}`));
    await expect(sup.getByText('Name the feeling first')).toBeVisible();
    const done = await supervisorApi.raw('PATCH', `/proxy/agency/coaching/plans/${String(plan.json['id'])}`, { action: 'review', decision: 'complete', timezone: ZONE });
    expect(done.status, done.text).toBe(200);
    expect((await make()).status, 'the next plan, once the last is done').toBe(201);
    expect((await asha!.raw('GET', '/proxy/agency/coaching/plans')).status).toBe(403);
  });

  if (open) await test.step('"Not right?" on a cited line', async () => {
    const facets = ((await style()).json['moments'] as Array<{ facet: string; turn_index: number }>);
    expect(facets.length).toBeGreaterThan(0);
    const path = `/proxy/agency/coaching/calls/${long.webrtc_call_id}/feedback`;
    expect(await supervisorApi.raw('POST', path, { facet: facets[0]!.facet, turn_index: 99, verdict: 'did_not_happen' })).toMatchObject({ status: 400, json: { code: 'coaching_moment_invalid' } });
    expect((await supervisorApi.raw('POST', path, { facet: facets[0]!.facet, turn_index: facets[0]!.turn_index, verdict: 'did_not_happen' })).status).toBeLessThan(300);
    expect((await style()).json['my_feedback']).toHaveLength(1);
  });
});

test('Coaching says analysis is off, and refuses a campaign of another account', async ({ world, supervisorApi }) => {
  await setFlag(world, 'agency_talking_style_enabled', true);
  await setFlag(world, 'agency_call_analysis', false);
  const campaign = await supervisorApi.createCampaign(world, { name: 'Not analysed', contacts: [{ name: 'A', phone: phoneWithPersona('01') }], start: false });
  const options = (id: string) => supervisorApi.raw('GET', `/proxy/agency/coaching/options?campaign_id=${id}&from=${day(-1)}&to=${day()}&timezone=${ZONE}`);
  const other = await seedWorld('Another organisation');
  const theirs = await (await ConsoleApi.as(other, other.supervisor)).createCampaign(other, { name: 'Theirs', contacts: [{ name: 'B', phone: phoneWithPersona('01') }], start: false });
  expect((await options(campaign.id)).status).toBe(200);
  for (const id of [theirs.id, '00000000-0000-4000-8000-000000000000']) {
    expect(await options(id)).toMatchObject({ status: 404, json: { code: 'coaching_campaign_not_found' } });
  }
  const [a, b] = await Promise.all(world.agents.map((x) => ConsoleApi.as(world, x)));
  const off = await supervisorApi.raw('POST', '/proxy/agency/coaching/query', {
    campaign_id: campaign.id, agent_ids: [a!.userId, b!.userId], result: SUCCESS, from: day(-1), to: day(), timezone: ZONE,
  });
  expect(off).toMatchObject({ status: 409, json: { code: 'coaching_analysis_off' } });
});
