/**
 * Customers who ring us (docs/inbound.md), on a tenant's own Plivo and Twilio numbers: put through
 * to the agent who knows them, held while nobody is free, told we are closed, and every call nobody
 * took on the Missed list until someone follows it up.
 */
import { test, expect, scoped, signIn } from '../src/fixtures/test.js';
import { ConsoleApi, phoneWithPersona } from '../src/fixtures/console-api.js';
import { urls } from '../src/env.js';
import { ALWAYS_OPEN, openInbound, seedCarrier } from '../src/fixtures/carriers.js';
import { sim } from '../src/fixtures/sim-client.js';
import { Station } from '../src/pages/station.js';

interface Missed { id: string; reason: string; from_e164: string | null; match_name: string | null; has_voicemail: boolean; assignee_user_id: string | null; caller_dnc: boolean }

/** The one missed call from `phone`, once it is on the list. */
async function missedFrom(api: ConsoleApi, phone: string): Promise<Missed> {
  let row: Missed | undefined;
  await expect.poll(async () => {
    const { rows } = await api.req<{ rows: Missed[] }>('GET', '/proxy/agency/inbound/missed?status=open');
    row = rows.find((r) => r.from_e164 === `+91${phone}`);
    return row !== undefined;
  }, { timeout: 45_000, message: `a missed call from ${phone}` }).toBe(true);
  return row!;
}

for (const provider of ['plivo', 'twilio'] as const) {
  test(`${provider}: a customer who rings back reaches the agent who spoke to them`, async ({ page, world, supervisorApi, newUserPage }) => {
    const phone = phoneWithPersona('01');
    const carrier = await seedCarrier(world, provider);
    const line = await openInbound(supervisorApi, carrier);
    await supervisorApi.createCampaign(world, {
      name: 'Ring back', contacts: [{ name: 'Meera Iyer', phone, city: 'Kochi' }], agents: world.agents,
      carrier: { provider, credentialId: carrier.credentialId, callerIds: [line.number] },
    });

    // The campaign calls her: Asha is alone, takes the call and files it; the carrier placed it from our number.
    const asha = new Station(page);
    await signIn(page, world.agents[0]);
    await asha.startWork();
    await asha.expectOnCallWith('Meera Iyer');
    await expect.poll(() => asha.audioFramesWithSound, { timeout: 20_000 }).toBeGreaterThan(25);
    await expect.poll(async () => (await sim.calls(phone))[0]?.nonSilentFramesFromServer ?? 0, { timeout: 20_000 }).toBeGreaterThan(10);
    await asha.endCall();
    await asha.expectWrapUp();
    await asha.fileOutcome('Voicemail', 'break');
    expect((await sim.calls(phone))[0]).toMatchObject({ carrier: provider, direction: 'outbound', endedBy: 'agent' });

    // Ravi has waited longest when she rings back, but Asha knows her.
    const raviPage = await newUserPage(world.agents[1]);
    await new Station(raviPage).startWork();
    await expect(raviPage.getByTestId('take-break')).toBeVisible();
    await asha.startWork();
    await expect(page.getByTestId('take-break')).toBeVisible();
    await sim.ringInbound(`+91${phone}`, line.number);

    const body = page.getByTestId('inbound-body');
    await expect(body).toHaveAttribute('data-phase', 'connected', { timeout: 30_000 });
    await expect(body).toContainText('Meera Iyer');
    await expect(body).toContainText('Kochi');
    await expect(raviPage.getByTestId('station-inbound')).toHaveCount(0);
    await expect.poll(async () => (await sim.calls(phone)).find((c) => c.direction === 'inbound')?.nonSilentFramesFromServer ?? 0, { timeout: 20_000 }).toBeGreaterThan(10);

    await sim.hangup(phone);
    await expect(page.getByText('What happened?')).toBeVisible({ timeout: 20_000 });
    await page.getByRole('button', { name: 'Voicemail', exact: true }).click();
    await page.getByTestId('inbound-save').click();
    await expect(page.getByTestId('station-inbound')).toHaveCount(0);

    // It is a call of the account's like any other, and nobody has to follow it up.
    const { rows } = await supervisorApi.req<{ rows: unknown[] }>('GET', '/proxy/agency/inbound/missed?status=open');
    expect(rows).toEqual([]);
    const sup = await newUserPage(world.supervisor);
    await sup.goto(scoped(world, '/agency/calls'));
    const mine = sup.getByRole('row').filter({ hasText: `+91${phone}` });
    await expect(mine).toHaveCount(2);
    await expect(mine.filter({ hasText: 'Inbound' })).toContainText('came through their agent');
    await expect(mine.filter({ hasText: 'Dialler' })).toContainText('Connected');
  });
}

test('nobody at work: the caller is told, and the call is followed up', async ({ page, world, supervisorApi, newUserPage }) => {
  const phone = phoneWithPersona('01');
  const line = await openInbound(supervisorApi, await seedCarrier(world, 'plivo'), { queue_max_wait_seconds: 10, sticky_wait_seconds: 5 });
  await sim.ringInbound(`+91${phone}`, line.number);
  const missed = await missedFrom(supervisorApi, phone);
  expect(missed).toMatchObject({ reason: 'overflow', match_name: null, assignee_user_id: null, has_voicemail: false });
  // The carrier itself said so: no line was held open for a caller nobody could take.
  expect((await sim.calls(phone))[0]!.spoken).toMatch(/call you back/i);

  // An agent claims it from the team's list, and marks it handled; it can be opened again.
  await signIn(page, world.agents[0]);
  await page.goto(scoped(world, '/dialer/missed'));
  await page.getByTestId('missed-view-team').click();
  const row = page.getByTestId(`missed-row-${missed.id}`);
  await expect(row.getByTestId('missed-reason')).toHaveText('Nobody free to answer');
  await row.getByTestId('missed-claim').click();
  await expect(page.getByTestId('missed-claimed-note')).toContainText('You claimed the call');
  // Claimed: a second agent is refused it.
  const ravi = await ConsoleApi.as(world, world.agents[1]);
  expect(await ravi.raw('POST', `/proxy/agency/inbound/missed/${missed.id}/claim`, {})).toMatchObject({ status: 409, json: { code: 'inbound_missed_call_claimed' } });
  await page.getByTestId('missed-view-mine').click();
  await row.getByTestId('missed-mark-handled').click();
  await expect(row).toHaveCount(0);
  await page.getByTestId('missed-tab-handled').click();
  await expect(row.getByTestId('missed-handled')).toContainText('You');
  await row.getByTestId('missed-reopen').click();
  await page.getByTestId('missed-tab-open').click();
  await expect(row).toBeVisible();

  // The supervisor gives it to Ravi.
  const sup = await newUserPage(world.supervisor);
  await sup.goto(scoped(world, '/agency/inbound/missed'));
  const supRow = sup.getByTestId(`missed-row-${missed.id}`);
  await supRow.getByTestId('missed-reassign').click();
  await supRow.getByTestId('missed-reassign-select').selectOption({ label: world.agents[1].name });
  await supRow.getByTestId('missed-reassign-save').click();
  await expect(supRow.getByTestId('missed-assignee')).toHaveText(world.agents[1].name);
});

test('every agent busy: callers wait in the queue; one hangs up, one waits too long, one is taken after the call', async ({ page, world, supervisorApi }) => {
  const [busy, gone, late, taken] = [phoneWithPersona('01'), phoneWithPersona('01'), phoneWithPersona('01'), phoneWithPersona('01')];
  const line = await openInbound(supervisorApi, await seedCarrier(world, 'twilio'), { queue_max_wait_seconds: 15, sticky_wait_seconds: 5 });
  await supervisorApi.createCampaign(world, { name: 'Busy floor', contacts: [{ name: 'Rohan Das', phone: busy }], agents: [world.agents[0]] });
  const station = new Station(page);
  await signIn(page, world.agents[0]);
  await station.startWork();
  await station.expectOnCallWith('Rohan Das');
  const waiting = async () => (await supervisorApi.req<{ tiles: Array<{ waiting: number }> }>('GET', '/proxy/agency/inbound/queue')).tiles[0]?.waiting;

  await sim.ringInbound(`+91${gone}`, line.number);
  await expect.poll(waiting, { timeout: 10_000 }).toBe(1);
  await sim.hangup(gone);
  expect(await missedFrom(supervisorApi, gone)).toMatchObject({ reason: 'abandoned_in_queue' });
  await expect.poll(waiting).toBe(0);

  await sim.ringInbound(`+91${late}`, line.number);
  expect(await missedFrom(supervisorApi, late)).toMatchObject({ reason: 'overflow' });

  await sim.ringInbound(`+91${taken}`, line.number);
  await expect.poll(waiting, { timeout: 10_000 }).toBe(1);
  await station.endCall();
  await station.expectWrapUp();
  await station.fileOutcome('Voicemail');
  await expect(page.getByTestId('inbound-body')).toHaveAttribute('data-phase', 'connected', { timeout: 20_000 });
  await expect.poll(waiting).toBe(0);
});

test('out of hours: told we are closed even with an agent free, and a voicemail is kept', async ({ page, world, supervisorApi }) => {
  const phone = phoneWithPersona('01');
  // Open on no day at all.
  const line = await openInbound(supervisorApi, await seedCarrier(world, 'plivo'), { weekly_hours: [], after_hours_action: 'voicemail' });
  // Not started, so no customer of its own holds the agent: she waits, free.
  await supervisorApi.createCampaign(world, { name: 'Closed', contacts: [{ name: 'Rohan Das', phone: phoneWithPersona('01') }], agents: [world.agents[0]], start: false });
  await signIn(page, world.agents[0]);
  await new Station(page).startWork();
  await expect(page.getByTestId('take-break')).toBeVisible();
  await supervisorApi.req('POST', '/dnc', { phone_numbers: [`+91${phone}`], account_id: world.accountId, reason: 'Asked by phone' });
  await sim.ringInbound(`+91${phone}`, line.number, { talkMs: 25_000 });
  const missed = await missedFrom(supervisorApi, phone);
  expect(missed).toMatchObject({ reason: 'closed', has_voicemail: true, caller_dnc: true });
  // The greeting reached the caller's ear.
  expect((await sim.calls(phone))[0]!.nonSilentFramesFromServer).toBeGreaterThan(10);
  await expect(page.getByTestId('station-inbound')).toHaveCount(0);
  const mail = await supervisorApi.raw('GET', `/proxy/agency/inbound/missed/${missed.id}/voicemail`);
  expect(mail.status).toBe(200);
  expect(mail.headers.get('content-type')).toMatch(/^audio\//);
  expect(mail.text.length).toBeGreaterThan(1000);
});

test('a forged ring changes nothing, with the wrong token or the right one and a wrong signature', async ({ world, supervisorApi }) => {
  const carrier = await seedCarrier(world, 'plivo');
  const line = await openInbound(supervisorApi, carrier);

  const phone = phoneWithPersona('01');
  // The address the carrier itself rings: its token is right, so only the signature gives a forgery away.
  const real = new URL(await sim.plivoAnswerUrl(line.number));
  expect(real.searchParams.get('token')).toBeTruthy();
  for (const search of [real.search, '?token=made-up']) {
    const forged = await fetch(`${urls.server}${real.pathname}${search}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-plivo-signature-v3': 'bWFkZS11cA==', 'x-plivo-signature-v3-nonce': 'made-up' },
      body: new URLSearchParams({ From: `91${phone}`, To: line.number.slice(1), CallUUID: 'e2e-forged', Direction: 'inbound', CallStatus: 'ringing' }),
    });
    const answer = await forged.text();
    expect(answer).toContain('<Hangup');
    expect(answer).not.toMatch(/<Stream|<Speak/);
  }
  expect((await supervisorApi.req<{ rows: unknown[] }>('GET', '/proxy/agency/inbound/missed?status=open')).rows).toEqual([]);
});

test('Settings › Inbound: a route is made, warns while it is never open, and takes one number once', async ({ page, world, supervisorApi }) => {
  const line = await openInbound(supervisorApi, await seedCarrier(world, 'plivo'));
  const again = await supervisorApi.raw('POST', '/proxy/agency/inbound/routes', {
    name: 'Second line', timezone: 'Asia/Kolkata', weekly_hours: ALWAYS_OPEN, phone_number_ids: [line.numberId],
  });
  expect(again.json).toMatchObject({ code: 'inbound_number_in_use' });
  const sameName = await supervisorApi.raw('POST', '/proxy/agency/inbound/routes', { name: 'Main line', timezone: 'Asia/Kolkata' });
  expect(sameName.json).toMatchObject({ code: 'inbound_route_name_taken' });
  const wrongWait = await supervisorApi.raw('PATCH', `/proxy/agency/inbound/routes/${line.routeId}`, { sticky_wait_seconds: 60, queue_max_wait_seconds: 20 });
  expect(wrongWait.status).toBe(400);

  await signIn(page, world.supervisor);
  await page.goto(scoped(world, '/settings/inbound/new'));
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await page.getByLabel('Name', { exact: false }).first().fill('Evening line');
  await page.getByRole('button', { name: /^(Save|Create)/ }).click();
  await page.waitForURL(/\/settings\/inbound\/[0-9a-f-]{36}$/);
  await page.goto(scoped(world, '/settings/inbound'));
  await expect(page.getByText('Evening line')).toBeVisible();
  await expect(page.getByText('Main line')).toBeVisible();

  const warning = page.getByText(/Closed at all times/);
  await page.goto(scoped(world, `/settings/inbound/${line.routeId}`));
  await expect(page.getByLabel('Name', { exact: false }).first()).toHaveValue('Main line');
  await expect(warning).toHaveCount(0);
  await supervisorApi.req('PATCH', `/proxy/agency/inbound/routes/${line.routeId}`, { weekly_hours: [] });
  await page.reload();
  await expect(warning.first()).toBeVisible();
});
