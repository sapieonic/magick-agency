/**
 * Who a customer belongs to (contacts assigned to agents, their own page, a caller ID of their
 * own), the account's "every call must belong to a campaign", and a station that loses its
 * connection in the middle of a call.
 */
import { test, expect, scoped, signIn } from '../src/fixtures/test.js';
import { ConsoleApi, phoneWithPersona } from '../src/fixtures/console-api.js';
import { setFlag } from '../src/fixtures/world.js';
import { sim } from '../src/fixtures/sim-client.js';
import { Station } from '../src/pages/station.js';

interface Plan { preview_token: string; moved?: number }

test('assigned customers: each agent is given only their own, from their own caller ID, and sees them on My customers', async ({ page, world, supervisorApi }) => {
  const [mine, theirs] = [phoneWithPersona('01'), phoneWithPersona('01')];
  const off = await supervisorApi.createCampaign(world, { name: 'Flag off', contacts: [{ name: 'Anil Kumar', phone: phoneWithPersona('01') }], start: false });
  expect((await supervisorApi.raw('GET', `/proxy/agency/campaigns/${off.id}/assignments/progress`)).json).toMatchObject({ code: 'assignment_disabled' });
  await setFlag(world, 'agency_contact_assignment_enabled', true);

  const { id } = await supervisorApi.createCampaign(world, {
    name: 'Own customers', start: false, fields: { assignment_mode: 'strict', caller_ids: world.callerIds },
    contacts: [{ name: 'Mine Meena', phone: mine }, { name: 'Theirs Tarun', phone: theirs }],
  });
  const asha = await ConsoleApi.as(world, world.agents[0]);
  const ravi = await ConsoleApi.as(world, world.agents[1]);
  const { rows } = await supervisorApi.req<{ rows: Array<{ id: string; phone_e164: string }> }>('GET', `/proxy/agency/campaigns/${id}/contacts?limit=10`);
  const contact = (phone: string) => rows.find((r) => r.phone_e164 === `+91${phone}`)!.id;
  const assign = async (agent: ConsoleApi, phone: string) => {
    const operation = { kind: 'range', agent_user_id: agent.userId, contact_ids: [contact(phone)] };
    const plan = await supervisorApi.req<Plan>('POST', `/proxy/agency/campaigns/${id}/assignments/preview`, operation);
    return { plan, commit: () => supervisorApi.raw('POST', `/proxy/agency/campaigns/${id}/assignments`, { operation, preview_token: plan.preview_token }) };
  };
  expect((await (await assign(asha, mine)).commit()).json).toMatchObject({ moved: 1 });
  // A preview the roster has moved past is refused, with the new one.
  const stale = await assign(ravi, theirs);
  expect((await (await assign(asha, theirs)).commit()).json).toMatchObject({ moved: 1 });
  expect((await stale.commit()).json).toMatchObject({ code: 'preview_stale' });
  expect((await (await assign(ravi, theirs)).commit()).json).toMatchObject({ moved: 1 });
  expect((await asha.raw('POST', `/proxy/agency/campaigns/${id}/assignments/preview`, {})).status).toBe(403);

  await supervisorApi.req('PUT', `/proxy/agency/campaigns/${id}/agents/${asha.userId}/caller-id`, { caller_id: world.callerIds[1] });
  await supervisorApi.req('POST', `/proxy/agency/campaigns/${id}/start`, {});
  await signIn(page, world.agents[0]);
  // With customers of their own, an agent lands on their home, not the station.
  await page.goto(scoped(world, `/station?campaign=${id}`));
  const station = new Station(page);
  await station.startWork();
  await station.expectOnCallWith('Mine Meena');
  const { rows: attempts } = await supervisorApi.req<{ rows: Array<{ phone_e164: string; caller_id: string }> }>('GET', `/proxy/agency/campaigns/${id}/attempts?limit=10`);
  expect(attempts).toEqual([expect.objectContaining({ phone_e164: `+91${mine}`, caller_id: world.callerIds[1] })]);
  await station.endCall();
  await station.expectWrapUp();
  await station.fileOutcome('Voicemail');
  // Ravi's customer waits for Ravi, though Asha is free: her next call is her own customer again, later.
  await expect(page.getByText(/^Your next call is at /).first()).toBeVisible({ timeout: 20_000 });
  expect(await sim.calls(theirs)).toHaveLength(0);
  const own = await asha.req<{ rows?: unknown[]; contacts?: unknown[] }>('GET', `/proxy/agency/my-contacts?campaign_id=${id}`);
  expect(JSON.stringify(own)).toContain(mine);
  expect(JSON.stringify(own)).not.toContain(theirs);
});

test('every call must belong to a campaign: the soft phone asks which, and an agent in no work cannot dial', async ({ page, world, supervisorApi, newUserPage }) => {
  const phone = phoneWithPersona('01');
  for (const name of ['General', 'Renewals']) {
    await supervisorApi.createCampaign(world, { name, contacts: [{ name: 'Anil Kumar', phone: phoneWithPersona('01') }], agents: [world.agents[0]] });
  }
  const agent = await ConsoleApi.as(world, world.agents[0]);
  expect((await agent.raw('PUT', '/proxy/agency/call-settings', { require_campaign: true })).status).toBe(403);
  await supervisorApi.req('PUT', '/proxy/agency/call-settings', { require_campaign: true });
  await signIn(page, world.agents[0]);
  await page.goto(scoped(world, '/dialer/phone'));
  await expect(page.getByTestId('log-to-required')).toBeVisible({ timeout: 20_000 });
  await page.getByTestId('dial-number').fill(phone);
  await expect(page.getByTestId('dial-call')).toBeDisabled();
  await page.getByTestId('log-to-select').selectOption({ label: 'Renewals' });
  // The server holds to it whatever the page sends: this dial has its campaign taken out on the way.
  await page.route((url) => url.pathname.endsWith('/softphone/calls'), async (route) => {
    const { campaign_id: _campaign, ...untagged } = route.request().postDataJSON() as Record<string, unknown>;
    await route.continue({ postData: JSON.stringify(untagged) });
  }, { times: 1 });
  const refused = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/softphone/calls'));
  await page.getByTestId('dial-call').click();
  expect(await (await refused).json()).toMatchObject({ code: 'campaign_required' });
  expect(await sim.calls(phone)).toHaveLength(0);
  await page.getByTestId('dial-call').click();
  await expect.poll(async () => (await sim.calls(phone)).length, { timeout: 20_000 }).toBe(1);

  const other = await newUserPage(world.agents[1]);
  await other.goto(scoped(world, '/dialer/phone'));
  await expect(other.getByTestId('softphone-no-work')).toContainText('You are not in any work that is running', { timeout: 20_000 });
  await expect(other.getByTestId('dial-number')).toHaveCount(0);
});

test('the connection drops in the middle of a call: the station says so, joins again, and the customer is still there', async ({ page, world, supervisorApi }) => {
  const phone = phoneWithPersona('01');
  await supervisorApi.createCampaign(world, { name: 'Shaky line', contacts: [{ name: 'Anil Kumar', phone }], agents: [world.agents[0]] });
  let drop = async () => {};
  let refuse = false;
  await page.routeWebSocket(/station/, async (ws) => {
    if (refuse) { await ws.close({ code: 1011 }); return; }
    const server = ws.connectToServer();
    drop = async () => { await ws.close({ code: 1011 }); await server.close({ code: 1011 }); };
  });
  await signIn(page, world.agents[0]);
  const station = new Station(page);
  await station.startWork();
  await station.expectOnCallWith('Anil Kumar');
  refuse = true;
  await drop();
  await expect(page.getByTestId('band-title')).toHaveText('Call problem', { timeout: 15_000 });
  refuse = false;
  await expect(page.getByText('On call', { exact: true })).toBeVisible({ timeout: 30_000 });
  const [call] = await sim.calls(phone);
  expect(call!.state).toBe('answered');
  await expect.poll(async () => (await sim.calls(phone))[0]!.nonSilentFramesFromServer, { timeout: 20_000 }).toBeGreaterThan(call!.nonSilentFramesFromServer);
  await station.endCall();
  await station.expectWrapUp();
  await station.fileOutcome('Voicemail', 'break');
});
