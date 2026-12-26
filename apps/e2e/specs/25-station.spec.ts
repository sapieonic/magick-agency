/**
 * An agent's day past the plain call of `05-core-call`: outcomes that need a time, a date or a note,
 * breaks, the wrap-up that runs out, calling again, muting, a reload in the middle of a call, a
 * second device, a blocked microphone, and finishing for the day.
 */
import { test, expect, scoped, signIn } from '../src/fixtures/test.js';
import { DEFAULT_OUTCOMES, phoneWithPersona, type ConsoleApi } from '../src/fixtures/console-api.js';
import { sim } from '../src/fixtures/sim-client.js';
import { Station } from '../src/pages/station.js';

interface ContactRow { phone_e164: string; state: string; next_attempt_at: string | null; last_disposition: string | null; promise: { date?: string; promise_date?: string; amount?: unknown } | null }
async function contactOf(api: ConsoleApi, campaignId: string, phone: string): Promise<ContactRow> {
  const { rows } = await api.req<{ rows: ContactRow[] }>('GET', `/proxy/agency/campaigns/${campaignId}/contacts?limit=50`);
  return rows.find((r) => r.phone_e164 === `+91${phone}`)!;
}

/** A zone where it is now the middle of the day, so "in an hour" is still today there. */
const daytimeZone = () => ['Asia/Kolkata', 'America/New_York', 'Pacific/Auckland'].find((timeZone) => {
  const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hourCycle: 'h23' }).format(new Date()));
  return hour >= 1 && hour < 21;
})!;

test('outcomes that need more: a call-later needs a time, a promise a date, a note is kept', async ({ page, world, supervisorApi, newUserPage }) => {
  const phones = [phoneWithPersona('01'), phoneWithPersona('01'), phoneWithPersona('01')];
  const { id } = await supervisorApi.createCampaign(world, {
    name: 'Needs more', agents: [world.agents[0]],
    contacts: [{ name: 'Later Lata', phone: phones[0]! }, { name: 'Paying Pooja', phone: phones[1]! }, { name: 'Noted Nitin', phone: phones[2]! }],
    outcomes: [...DEFAULT_OUTCOMES, { code: 'will_pay', label: 'Will pay', requires_promise: true, is_success: true }, { code: 'complaint', label: 'Complaint', requires_note: true, terminal: true }],
    fields: { default_timezone: daytimeZone() },
  });
  await signIn(page, world.agents[0]);
  const station = new Station(page);
  await station.startWork();
  const save = page.getByRole('button', { name: /^Save & next call/ });
  const wrapUp = async () => {
    await expect(page.getByText('On call', { exact: true })).toBeVisible({ timeout: 60_000 });
    const name = (await page.getByText(/Later Lata|Paying Pooja|Noted Nitin/).first().textContent())!;
    await station.endCall();
    await station.expectWrapUp();
    return name;
  };
  const done = new Set<string>();
  for (let i = 0; i < 3; i++) {
    const name = await wrapUp();
    done.add(name);
    if (name.includes('Later')) {
      await page.getByRole('button', { name: 'Callback', exact: true }).click();
      await save.click({ force: true });
      await expect(page.getByText('What happened?')).toBeVisible();
      await page.getByTestId('callback-row').getByText('In 1 hour').click();
      await expect(page.getByTestId('callback-resolved')).toBeVisible();
    } else if (name.includes('Paying')) {
      await page.getByRole('button', { name: 'Will pay', exact: true }).click();
      await save.click({ force: true });
      await expect(page.getByText('What happened?')).toBeVisible();
      await page.getByTestId('promise-row').getByText('Tomorrow', { exact: true }).click();
      await page.getByTestId('promise-amount').getByRole('textbox').fill('125000');
      await expect(page.getByTestId('promise-resolved')).toContainText('1,25,000');
    } else {
      await page.getByRole('button', { name: 'Complaint', exact: true }).click();
      await save.click({ force: true });
      await expect(page.getByText('What happened?')).toBeVisible();
      await page.getByRole('textbox', { name: /note/i }).fill('Wants a letter in Marathi');
    }
    await save.click();
    await expect(page.getByText('What happened?')).toBeHidden({ timeout: 15_000 });
  }
  expect(done.size).toBe(3);

  // Rung again in an hour, not before.
  const later = await contactOf(supervisorApi, id, phones[0]!);
  const wait = Date.parse(later.next_attempt_at!) - Date.now();
  expect(later.last_disposition).toBe('callback');
  expect(wait).toBeGreaterThan(50 * 60_000);
  expect(wait).toBeLessThan(65 * 60_000);
  await expect(page.getByTestId('call-later-list')).toContainText('Later Lata');
  expect((await contactOf(supervisorApi, id, phones[1]!)).promise).toBeTruthy();
  expect(JSON.stringify(await supervisorApi.req('GET', `/proxy/agency/campaigns/${id}/attempts?limit=20`))).toContain('Wants a letter in Marathi');

  const sup = await newUserPage(world.supervisor);
  await sup.goto(scoped(world, '/agency/callbacks'));
  await expect(sup.getByRole('main')).toContainText('No callback is overdue right now.');
  await sup.getByTestId('callbacks-tab-today').click();
  await expect(sup.getByTestId('callbacks-list').getByRole('listitem')).toHaveCount(1);
  await expect(sup.getByTestId('callbacks-list')).toContainText('Needs more');
  for (const p of phones) expect(await sim.calls(p)).toHaveLength(1);
});

test('breaks: the reason chosen is on the supervisor’s floor, and no call comes until the agent is back', async ({ page, world, supervisorApi, newUserPage }) => {
  const phone = phoneWithPersona('01');
  const { id } = await supervisorApi.createCampaign(world, {
    name: 'Tea time', contacts: [{ name: 'Anil Kumar', phone }], agents: [world.agents[0]], start: false,
    fields: { break_reasons: [{ code: 'tea', label: 'Tea' }, { code: 'lunch', label: 'Lunch' }] },
  });
  await signIn(page, world.agents[0]);
  const station = new Station(page);
  await station.startWork();
  await page.getByTestId('take-break').click();
  await page.getByTestId('break-lunch').click();
  await expect(page.getByTestId('band-title')).toContainText('Lunch');
  await supervisorApi.req('POST', `/proxy/agency/campaigns/${id}/start`, {});
  const sup = await newUserPage(world.supervisor);
  await sup.goto(scoped(world, `/agency/campaigns/${id}/agents`));
  await expect(sup.getByRole('main')).toContainText('1 on break (lunch 1)', { timeout: 20_000 });
  expect(await sim.calls(phone)).toHaveLength(0);
  await page.getByRole('button', { name: /^Start calls again/ }).click();
  await station.expectOnCallWith('Anil Kumar');
});

test('the wrap-up runs out: the agent is told, and no customer comes until the outcome is saved', async ({ page, world, supervisorApi }) => {
  const phones = [phoneWithPersona('01'), phoneWithPersona('01')];
  const { id } = await supervisorApi.createCampaign(world, {
    name: 'Out of time', agents: [world.agents[0]], wrapupSeconds: 5,
    contacts: [{ name: 'First Farhan', phone: phones[0]! }, { name: 'Second Sunita', phone: phones[1]! }],
  });
  await signIn(page, world.agents[0]);
  const station = new Station(page);
  await station.startWork();
  await expect(page.getByText('On call', { exact: true })).toBeVisible({ timeout: 60_000 });
  const first = (await sim.calls(phones[0]!)).length > 0 ? phones[0]! : phones[1]!;
  await sim.hangup(first);
  await station.expectWrapUp();
  await expect(page.getByText('This call is not saved yet.', { exact: false })).toBeVisible({ timeout: 20_000 });
  const second = first === phones[0] ? phones[1]! : phones[0]!;
  // Long enough for several pacing rounds: an agent wrongly free again would have a call by now.
  await page.waitForTimeout(5_000);
  expect(await sim.calls(second)).toHaveLength(0);
  expect((await contactOf(supervisorApi, id, first)).last_disposition).toBeNull();
  await station.fileOutcome('Voicemail');
  await station.expectOnCallWith(first === phones[0] ? 'Second Sunita' : 'First Farhan');
});

test('mute: the customer stops hearing the agent, and hears them again after', async ({ page, world, supervisorApi }) => {
  const phone = phoneWithPersona('01');
  await supervisorApi.createCampaign(world, { name: 'Quiet', contacts: [{ name: 'Anil Kumar', phone }], agents: [world.agents[0]] });
  await signIn(page, world.agents[0]);
  const station = new Station(page);
  await station.startWork();
  await station.expectOnCallWith('Anil Kumar');
  const heard = async () => (await sim.calls(phone))[0]!.nonSilentFramesFromServer;
  await expect.poll(heard, { timeout: 20_000 }).toBeGreaterThan(20);
  await page.getByRole('button', { name: 'Mute', exact: true }).click();
  await expect(page.getByText('The customer cannot hear you.')).toBeVisible();
  // What was on its way still arrives; then two looks a second apart hear nothing new.
  await expect.poll(async () => { const a = await heard(); await page.waitForTimeout(1_000); return (await heard()) - a; }, { timeout: 15_000 }).toBe(0);
  const quiet = await heard();
  await page.getByRole('button', { name: 'Unmute', exact: true }).click();
  await expect.poll(heard, { timeout: 15_000 }).toBeGreaterThan(quiet + 10);
});

test('call again: from What happened, the same customer is rung again', async ({ page, world, supervisorApi }) => {
  const phone = phoneWithPersona('05');
  await supervisorApi.createCampaign(world, {
    name: 'Cut off', contacts: [{ name: 'Cutoff Chitra', phone }], agents: [world.agents[0]], fields: { allow_wrapup_redial: true },
  });
  await signIn(page, world.agents[0]);
  const station = new Station(page);
  await station.startWork();
  await station.expectWrapUp(60_000);
  await page.getByRole('button', { name: /^Call again/ }).click();
  await expect.poll(async () => (await sim.calls(phone)).length, { timeout: 20_000 }).toBe(2);
  await station.expectOnCallWith('Cutoff Chitra');
  await station.expectWrapUp();
  await station.fileOutcome('Voicemail', 'break');
});

test('a reload in the middle of a call: the agent is put back on it, and the customer never left', async ({ page, world, supervisorApi }) => {
  const phone = phoneWithPersona('01');
  await supervisorApi.createCampaign(world, { name: 'Reload', contacts: [{ name: 'Anil Kumar', phone }], agents: [world.agents[0]] });
  await signIn(page, world.agents[0]);
  const station = new Station(page);
  await station.startWork();
  await station.expectOnCallWith('Anil Kumar');
  await expect.poll(async () => (await sim.calls(phone))[0]!.nonSilentFramesFromServer, { timeout: 20_000 }).toBeGreaterThan(10);
  await page.reload();
  await expect(async () => {
    const start = page.getByRole('button', { name: /^(Start work|Start calls again)/ });
    if (await start.isVisible().catch(() => false)) await start.click({ timeout: 2_000 });
    await expect(page.getByText('On call', { exact: true })).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 30_000 });
  await expect(page.getByText('Anil Kumar').first()).toBeVisible();
  expect(await sim.calls(phone)).toHaveLength(1);
  expect((await sim.calls(phone))[0]!.state).toBe('answered');
  const before = (await sim.calls(phone))[0]!.nonSilentFramesFromServer;
  await expect.poll(async () => (await sim.calls(phone))[0]!.nonSilentFramesFromServer, { timeout: 20_000 }).toBeGreaterThan(before + 10);
  await station.endCall();
  await station.expectWrapUp();
  await station.fileOutcome('Voicemail', 'break');
});

test('a second device takes the work over, and the first can take it back', async ({ page, world, supervisorApi, newUserPage }) => {
  await supervisorApi.createCampaign(world, { name: 'Two screens', contacts: [{ name: 'Anil Kumar', phone: phoneWithPersona('01') }], agents: [world.agents[0]], start: false });
  await signIn(page, world.agents[0]);
  await new Station(page).startWork();
  const other = await newUserPage(world.agents[0]);
  await new Station(other).startWork();
  await expect(page.getByTestId('other-device')).toBeVisible({ timeout: 20_000 });
  await page.getByRole('button', { name: 'Use this computer' }).click();
  await expect(other.getByTestId('other-device')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('other-device')).toHaveCount(0);
});

test('a blocked microphone: the station says so, and says what to do', async ({ page, world, supervisorApi }) => {
  await supervisorApi.createCampaign(world, { name: 'No mic', contacts: [{ name: 'Anil Kumar', phone: phoneWithPersona('01') }], agents: [world.agents[0]], start: false });
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('Permission denied', 'NotAllowedError'));
  });
  await signIn(page, world.agents[0]);
  await new Station(page).startWork();
  await expect(page.getByTestId('mic-failure')).toContainText('Your microphone is blocked. The customer cannot hear you.', { timeout: 20_000 });
  await expect(page.getByTestId('mic-failure')).toContainText('Allow the microphone for this site');
});

test('finish work: asked first, and after it no call comes', async ({ page, world, supervisorApi }) => {
  const phone = phoneWithPersona('01');
  const { id } = await supervisorApi.createCampaign(world, { name: 'Home time', contacts: [{ name: 'Anil Kumar', phone }], agents: [world.agents[0]], start: false });
  await signIn(page, world.agents[0]);
  await new Station(page).startWork();
  const finish = async () => { await page.getByTestId('station-more').click(); await page.getByTestId('station-menu-finish').click(); };
  await finish();
  await page.getByRole('button', { name: 'No, keep working' }).click();
  await expect(page.getByTestId('take-break')).toBeVisible();
  await finish();
  await page.getByRole('button', { name: 'Yes, finish work' }).click();
  await expect(page.getByTestId('take-break')).toHaveCount(0);
  await supervisorApi.req('POST', `/proxy/agency/campaigns/${id}/start`, {});
  const floor = async () => JSON.stringify(await supervisorApi.req('GET', `/proxy/agency/campaigns/${id}/stats`));
  await expect.poll(floor).toContain('"running"');
  // Long enough for several pacing rounds: an agent still at work would have the call by now.
  await page.waitForTimeout(5_000);
  expect(await sim.calls(phone)).toHaveLength(0);
});
