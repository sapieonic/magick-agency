/**
 * Predictive dialling (docs/predictive.md) on a tenant's own Plivo account, the carrier that can
 * cancel a ringing call (PD3, PR2): ring first and pick the agent at the answer, the clip for a
 * customer who answers with nobody free, 1:1 with too few agents and the surplus cancel.
 *
 * Every test seeds its own tenant with its own simulated Plivo account (credential added and its
 * numbers synced over the super-admin API), `agency_predictive_enabled` on for its account, and
 * the clip. Customers on cue (suffix 09) ring until the spec answers them, so each step happens
 * when the spec says, not on a timer.
 *
 * The first test makes its campaign in New campaign (How to dial: Predictive, the message uploaded in
 * the picker); the others seed theirs through the API New campaign calls (`predictiveCampaign`).
 */
import { test, expect, scoped, signIn } from '../src/fixtures/test.js';
import { phoneWithPersona, seededPhone, type Contact } from '../src/fixtures/console-api.js';
import { enablePredictive, predictiveCampaign, seedPlivoAccount, type PlivoSeed } from '../src/fixtures/predictive.js';
import { recordingWav } from '../src/sim/vendors.js';
import { sim } from '../src/fixtures/sim-client.js';
import { CampaignPages } from '../src/pages/campaign.js';
import { Station } from '../src/pages/station.js';
import type { Page } from '@playwright/test';

/** The newest call the simulator holds to `phone`. */
async function latestCall(phone: string) {
  const calls = await sim.calls(phone);
  return calls.at(-1) ?? null;
}

async function expectRinging(phone: string): Promise<void> {
  await expect.poll(async () => (await latestCall(phone))?.state, { timeout: 30_000, message: `a call to ${phone} rings` }).toBe('ringing');
}

/** The customer on cue answers (retried until the call is there to answer). */
async function answer(phone: string): Promise<void> {
  await expect.poll(() => sim.answer(phone), { timeout: 15_000, message: `the call to ${phone} answered on cue` }).toBe(true);
}

async function expectNotOnCall(page: Page): Promise<void> {
  await expect(page.getByText('On call', { exact: true })).toBeHidden();
}

type Fixtures = Parameters<Parameters<typeof test>[2]>[0];

/**
 * New campaign in the console, as a supervisor makes a predictive campaign: name, the tenant's
 * Plivo account as the carrier and its number; the customers' file; the built-in outcomes; both
 * agents, every hour of every day, and How to dial: Predictive (the shared-list question answered
 * "Use a shared list" if it is asked), the message for when no agent is free uploaded in the
 * picker, Fewest agents 1 (a lone agent already rings first; under the minimum it dials 1:1,
 * PD9). Started; the campaign's id.
 */
async function createInNewCampaign(sup: Page, world: Fixtures['world'], plivo: PlivoSeed, contacts: Contact[]): Promise<string> {
  await sup.goto(scoped(world, '/agency/campaigns/new'));

  // 1. Name & number: the tenant's own Plivo account, then its number.
  await sup.getByLabel('Campaign name').fill('Predictive ring first');
  const carrier = sup.getByLabel(/^Carrier/);
  const option = carrier.locator('option').filter({ hasText: `Plivo ${world.tag}` });
  await carrier.selectOption(await option.getAttribute('value') ?? '');
  // The account's synced numbers are offered; the first is ticked.
  for (const n of plivo.callerIds) await expect(sup.getByTestId('caller-id-field')).toContainText(n.slice(-4));
  await sup.getByTestId('caller-id-field').getByRole('checkbox').first().check();
  await sup.getByRole('button', { name: 'Continue' }).click();

  // 2. Customers.
  const csv = ['name,phone,city', ...contacts.map((c) => `${c.name},${c.phone},${c.city ?? ''}`)].join('\n');
  await sup.locator('input[type=file]').setInputFiles({ name: 'customers.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await expect(sup.getByText(`${contacts.length} customers ready`)).toBeVisible();
  await sup.getByRole('button', { name: `Add ${contacts.length} customers` }).click();

  // 3. Purpose & buttons: the built-in outcomes.
  await expect(sup.getByText('What is this campaign for?')).toBeVisible();
  await sup.getByRole('button', { name: 'Continue' }).click();

  // 4. Agents & timing.
  await expect(sup.getByRole('heading', { name: 'Who will call' })).toBeVisible();
  for (const agent of world.agents) await sup.getByRole('checkbox', { name: new RegExp(agent.name) }).check();
  await sup.getByText('Custom', { exact: true }).click();
  await sup.locator('#window-start').fill('00:00');
  await sup.locator('#window-end').fill('23:59');
  for (const day of ['Saturday', 'Sunday']) {
    const pill = sup.getByRole('button', { name: day, exact: true });
    if ((await pill.getAttribute('aria-pressed')) !== 'true') await pill.click();
  }

  // How to dial: the two cards, each with its one sentence; Power chosen until the supervisor picks.
  const cards = sup.getByTestId('dialling-mode-cards');
  await expect(cards).toContainText('One call for each free agent. Every customer who answers reaches an agent.');
  await expect(cards).toContainText('Rings more customers than free agents so agents wait less. A few customers may answer when nobody is free.');
  await expect(sup.getByRole('radio', { name: 'Power' })).toBeChecked();
  await sup.getByRole('radio', { name: 'Predictive' }).check({ force: true });
  const conflict = sup.getByTestId('dialling-conflict');
  if (await conflict.isVisible().catch(() => false)) {
    await expect(conflict).toContainText('Predictive needs a shared list: any free agent may take any customer.');
    await conflict.getByRole('button', { name: 'Use a shared list' }).click();
  }
  await expect(sup.getByRole('radio', { name: 'Predictive' })).toBeChecked();

  // The fold, the message first: none yet on this account, so one is uploaded (and chosen).
  await expect(sup.getByTestId('no-agent-action-line')).toHaveText('Play a recorded message, then end the call.');
  await sup.getByTestId('abandon-clip-file').setInputFiles({ name: 'sorry.wav', mimeType: 'audio/wav', buffer: recordingWav(4) });
  // The recording is named before it is sent (CS44), prefilled from the file's name.
  await expect(sup.getByTestId('abandon-clip-name')).not.toHaveValue('');
  await sup.getByTestId('abandon-clip-upload-confirm').click();
  await expect(sup.getByTestId('abandon-clip-select')).not.toHaveValue('', { timeout: 20_000 });
  await expect(sup.getByTestId('abandon-clip-play')).toBeVisible();
  await sup.getByTestId('predictive-min-agents').fill('1');

  await sup.getByRole('button', { name: 'Start campaign' }).click();
  await expect(sup).toHaveURL(/\/agency\/campaigns\/[0-9a-f-]+\/overview/, { timeout: 30_000 });
  await expect(sup.getByText('Running', { exact: true }).first()).toBeVisible();
  return /campaigns\/([0-9a-f-]+)\//.exec(sup.url())![1]!;
}

/**
 * Two customers ring for two free agents; Ravi takes a break while they ring (one agent free for
 * two ringing customers: at 1:1 the allowance is one more than the free agents, so nothing is
 * cancelled); Arjun answers and reaches Asha; then Leela answers with Asha on a call and Ravi on
 * his break, nobody free, and her call ends with the no-agent action (`static_audio`).
 */
async function nobodyFree({ page, world, supervisorApi, newUserPage }: Pick<Fixtures, 'page' | 'world' | 'supervisorApi' | 'newUserPage'>) {
  const arjun = phoneWithPersona('09');
  const leela = phoneWithPersona('09');
  const setup = await predictiveCampaign(supervisorApi, world, {
    name: 'Predictive no agent',
    contacts: [{ name: 'Arjun Shah', phone: arjun }, { name: 'Leela Das', phone: leela }],
    minAgents: 1,
  });
  await signIn(page, world.agents[0]);
  const asha = new Station(page);
  await asha.startWork();
  const raviPage = await newUserPage(world.agents[1]);
  const ravi = new Station(raviPage);
  await ravi.startWork();
  await expectRinging(arjun);
  await expectRinging(leela);

  await ravi.takeBreak();
  await answer(arjun);
  await asha.expectOnCallWith('Arjun Shah');

  await answer(leela);
  await expect.poll(async () => (await latestCall(leela))?.state, { timeout: 30_000 }).toBe('ended');
  return { setup, asha, raviPage, arjun, leela };
}

test.describe('predictive dialling on Plivo', () => {
  test('predictive: rings first and the longest-waiting agent takes the customer who answers', async ({ page, world, newUserPage }) => {
    const meera = phoneWithPersona('09');
    const kiran = phoneWithPersona('09');
    const plivo = await seedPlivoAccount(world);
    await enablePredictive(world);
    const sup = await newUserPage(world.supervisor);
    const setup = {
      plivo,
      campaignId: await createInNewCampaign(sup, world, plivo, [
        { name: 'Meera Iyer', phone: meera, city: 'Chennai' },
        { name: 'Kiran Rao', phone: kiran, city: 'Mysuru' },
      ]),
    };

    // Asha starts first, so she has waited longest; one free agent rings one customer, and her
    // station says calls ring for the team (she is not told which customer).
    const asha = new Station(page);
    await signIn(page, world.agents[0]);
    await asha.startWork();
    await expect.poll(async () => (await sim.calls()).filter((c) => [meera, kiran].includes(c.number) && c.state === 'ringing').length,
      { timeout: 30_000 }).toBe(1);
    await expect(page.getByText('Calls are ringing for your team…')).toBeVisible({ timeout: 20_000 });
    // The team's words sit in the waiting card, out of the band's live region (AS21, PR56).
    await expect(page.getByTestId('team-line')).toHaveText('You will see the customer as soon as they answer.');
    for (const name of ['Meera Iyer', 'Kiran Rao']) await expect(page.getByText(name)).toHaveCount(0);
    const first = (await sim.calls()).find((c) => [meera, kiran].includes(c.number))!.number;
    const second = first === meera ? kiran : meera;

    // Ravi joins: the second customer rings too. Neither agent is told anything while they ring.
    const raviPage = await newUserPage(world.agents[1]);
    const ravi = new Station(raviPage);
    await ravi.startWork();
    await expectRinging(second);
    await expectNotOnCall(page);
    await expectNotOnCall(raviPage);

    // The customer rung for Ravi's arrival answers first: she reaches Asha, the longest waiting,
    // and her card arrives with the answer.
    const secondName = second === meera ? 'Meera Iyer' : 'Kiran Rao';
    const firstName = second === meera ? 'Kiran Rao' : 'Meera Iyer';
    await answer(second);
    await asha.expectOnCallWith(secondName);
    await expectNotOnCall(raviPage);
    await expect(raviPage.getByText(secondName)).toHaveCount(0);

    // The other answers: Ravi, the only one free, takes her.
    await answer(first);
    await ravi.expectOnCallWith(firstName);
    await expect(page.getByText(firstName)).toHaveCount(0);

    // The customers hear the agents, and the dials named one of the account's Plivo numbers, the one ticked.
    for (const phone of [meera, kiran]) {
      await expect.poll(async () => (await latestCall(phone))?.nonSilentFramesFromServer ?? 0, { timeout: 20_000 }).toBeGreaterThan(10);
    }
    const dials = (await sim.plivoRequests(setup.plivo.authId)).filter((r) => r.route === 'create_call');
    expect(dials).toHaveLength(2);
    expect(setup.plivo.callerIds.map((n) => n.slice(1))).toContain(dials[0]!.from);
    expect(dials[1]!.from).toBe(dials[0]!.from);

    // Each agent ends and files the call as usual.
    for (const s of [asha, ravi]) {
      await s.endCall();
      await s.expectWrapUp();
      await s.fileOutcome('Voicemail', 'break');
    }
    for (const phone of [meera, kiran]) await expect.poll(async () => (await latestCall(phone))?.endedBy).toBe('agent');

    const log = new CampaignPages(sup, world, setup.campaignId);
    await log.expectCallLogRow(second, 'Voicemail', world.agents[0].name);
    await log.expectCallLogRow(first, 'Voicemail', world.agents[1].name);
  });

  test('predictive: a customer who answers with no agent free is abandoned, and never reaches an agent', async ({ page, world, supervisorApi, newUserPage }) => {
    const { setup, asha, raviPage, arjun, leela } = await nobodyFree({ page, world, supervisorApi, newUserPage });
    const call = (await latestCall(leela))!;
    expect(call.answeredAt).not.toBeNull();
    expect(call.endedBy, 'the server ended the call').toBe('agent');
    await expect(page.getByText('Leela Das')).toHaveCount(0);
    await expect(raviPage.getByText('Leela Das')).toHaveCount(0);

    await asha.endCall();
    await asha.expectWrapUp();
    await asha.fileOutcome('Voicemail', 'break');

    const log = new CampaignPages(await newUserPage(world.supervisor), world, setup.campaignId);
    await log.expectCallLogRow(leela, 'No agent was free');
    await log.expectCallLogRow(arjun, 'Voicemail', world.agents[0].name);
  });

  test('predictive: a customer who answers with no agent free hears the campaign\'s clip', async ({ page, world, supervisorApi, newUserPage }) => {
    // The pick runs in the answer callback, before Plivo opens the stream the answer XML names: the
    // clip waits for the carrier's stream (up to 5 s) and then plays.
    const { leela } = await nobodyFree({ page, world, supervisorApi, newUserPage });
    // The clip is 4 s of tone; most of it reaches the customer before the hangup.
    expect((await latestCall(leela))!.nonSilentFramesFromServer).toBeGreaterThan(50);
  });

  test('predictive: too few agents dials 1:1 and says so, and the surplus ringing is cancelled', async ({ page, world, supervisorApi, newUserPage }) => {
    const phones = [phoneWithPersona('09'), phoneWithPersona('09'), phoneWithPersona('09'), phoneWithPersona('09')];
    const setup = await predictiveCampaign(supervisorApi, world, {
      name: 'Predictive one to one',
      contacts: phones.map((phone, i) => ({ name: `Customer ${i + 1}`, phone })),
      minAgents: 1,
    });
    const sup = await newUserPage(world.supervisor);
    const campaignPages = new CampaignPages(sup, world, setup.campaignId);

    await signIn(page, world.agents[0]);
    const asha = new Station(page);
    await asha.startWork();
    const raviPage = await newUserPage(world.agents[1]);
    const ravi = new Station(raviPage);
    await ravi.startWork();
    // Two agents, over the minimum: it rings first, one customer per free agent at the start (the
    // brake starts at 1:1 and climbs only every 15 s).
    await expect.poll(async () => (await sim.calls()).filter((c) => phones.includes(c.number) && c.state === 'ringing').length,
      { timeout: 30_000 }).toBe(2);
    await campaignPages.openOverview();
    const oneToOne = sup.getByText(/Dialling 1:1/);
    await expect(oneToOne).toHaveCount(0);

    // The supervisor raises Fewest agents to three in the campaign's Settings (Agents & timing ›
    // How to dial), above the two agents on it: the campaign dials 1:1 and its health strip says why
    // (PD9).
    await sup.goto(scoped(world, `/agency/campaigns/${setup.campaignId}/settings#dialling-mode`));
    const fewest = sup.getByTestId('predictive-min-agents');
    await expect(sup.getByRole('radio', { name: 'Predictive' })).toBeChecked({ timeout: 30_000 });
    if (!(await fewest.isVisible())) await sup.getByText('Predictive settings', { exact: true }).click();
    await expect(fewest).toBeVisible();
    await expect(fewest).toHaveValue('1');
    await fewest.fill('3');
    await sup.getByRole('button', { name: 'Save changes' }).click();
    await expect(sup.getByRole('button', { name: 'Save changes' })).toBeHidden({ timeout: 20_000 });
    await campaignPages.openOverview();
    // The overview refreshes the campaign's health every 10 s by itself.
    await expect(sup.getByText('Dialling 1:1: 2 agents on the campaign, predictive needs 3.').first()).toBeVisible({ timeout: 90_000 });

    // Both agents go on a break: nobody free, two customers ringing, one allowed (free + 1). The
    // newest is hung up while it rings, on the carrier that can.
    await ravi.takeBreak();
    await asha.takeBreak();
    await expect.poll(async () => (await sim.calls()).filter((c) => phones.includes(c.number) && c.cancelled).length,
      { timeout: 30_000, message: 'a ringing call cancelled as surplus' }).toBe(1);
    const cancels = (await sim.plivoRequests(setup.plivo.authId)).filter((r) => r.route === 'cancel_request' || r.route === 'hangup_call');
    expect(cancels.length).toBeGreaterThanOrEqual(1);
    expect(cancels.every((r) => r.status === 204)).toBe(true);
    // Nothing more is dialled while nobody is free.
    expect((await sim.calls()).filter((c) => phones.includes(c.number)).length).toBe(2);
  });

  test('predictive: random customers on a two-agent floor each reach one agent or are logged', async ({ page, world, supervisorApi, newUserPage }) => {
    test.setTimeout(240_000);
    const { seed } = await sim.health();
    const testStart = Date.now();
    // Twenty customers, two in five answer after 2–8 s: agents wait often enough for the brake to
    // climb above 1:1 inside the run (0.1 every 15 s).
    const phones = [...new Set(Array.from({ length: 20 }, (_, i) => seededPhone(seed, 'predictive-floor', i, '07')))];
    for (const phone of phones) await sim.setPersona(phone, 'random', { answerProbability: 0.4, minRingMs: 2_000, ringMs: 8_000 });
    const names = phones.map((_, i) => `Floor ${String.fromCharCode(65 + i)} Customer`);
    const setup = await predictiveCampaign(supervisorApi, world, {
      name: 'Predictive floor',
      contacts: phones.map((phone, i) => ({ name: names[i]!, phone })),
      minAgents: 1,
    });


    await signIn(page, world.agents[0]);
    const stations = [new Station(page), new Station(await newUserPage(world.agents[1]))];
    await Promise.all(stations.map((s) => s.startWork()));

    // Each agent works the floor on its own: any customer put through is ended and filed. A call
    // is caught by the screen it leaves behind, not by sampling "On call": every call put through
    // ends on "What happened?" (held for the campaign's 120 s wrap-up), whoever hung up, so a call
    // the customer ends at once is still seen, with its customer's card, and filed.
    const handled: Array<{ agent: number; name: string }> = [];
    const done = async () => {
      const calls = (await sim.calls(undefined, testStart)).filter((c) => phones.includes(c.number));
      const dialled = new Set(calls.map((c) => c.number));
      return dialled.size === phones.length && calls.every((c) => c.state === 'ended');
    };
    let finished = false;
    const work = async (i: number, s: Station) => {
      const onCall = s.page.getByText('On call', { exact: true });
      const wrapUp = s.page.getByText('What happened?');
      while (!finished) {
        // Waits on the screen itself; the bounded timeout only lets the worker see the floor finish.
        const arrived = await onCall.or(wrapUp).first().waitFor({ state: 'visible', timeout: 2_000 }).then(() => true, () => false);
        if (!arrived) continue;
        const shown = [];
        for (const n of names) if (await s.page.getByText(n).first().isVisible().catch(() => false)) shown.push(n);
        expect(shown, 'one customer on the card').toHaveLength(1);
        handled.push({ agent: i, name: shown[0]! });
        if (await onCall.isVisible()) await s.endCall();
        await s.expectWrapUp();
        await s.fileOutcome('Voicemail', 'next');
      }
    };
    // A worker that fails stops the floor at once; the floor finishing stops the workers.
    const workers = stations.map((s, i) => work(i, s).catch((err: unknown) => {
      finished = true;
      throw err;
    }));
    const floor = expect.poll(done, { message: 'the floor did not finish', timeout: 180_000 }).toBe(true)
      .catch(async (err: unknown) => {
        throw new Error(`${String(err)}\n${JSON.stringify(await sim.calls(undefined, testStart))}`);
      })
      .finally(() => { finished = true; });
    await Promise.all([floor, ...workers]);

    // Every customer who answered reached exactly one agent once, or was ended by the server with
    // nobody free (the no-agent action; whether the clip is heard is the pinned test above); a
    // customer who never answered reached nobody.
    const calls = (await sim.calls(undefined, testStart)).filter((c) => phones.includes(c.number));
    const answered = calls.filter((c) => c.answeredAt !== null);
    const byName = new Map(phones.map((p, i) => [p, names[i]!]));
    const reached = handled.map((h) => h.name);
    expect(new Set(reached).size, 'no customer reached two agents').toBe(reached.length);
    let abandoned = 0;
    for (const c of calls) {
      const name = byName.get(c.number)!;
      if (c.answeredAt === null) {
        expect(reached, `${name} never answered, so never reached an agent`).not.toContain(name);
      } else if (!reached.includes(name)) {
        abandoned += 1;
        expect(c.endedBy, `${name} answered with nobody free: the server ended the call`).toBe('agent');
      }
    }
    expect(reached.length + abandoned).toBe(answered.length);
    // How many rang at once at the most: above two (the agents) is the brake's ratio climbing.
    const edges = calls.flatMap((c) => [[c.placedAt, 1], [c.answeredAt ?? c.endedAt ?? Date.now(), -1]] as const)
      .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let ringing = 0;
    let mostRinging = 0;
    for (const [, d] of edges) mostRinging = Math.max(mostRinging, (ringing += d));
    test.info().annotations.push({
      type: 'floor',
      description: `seed ${seed}: ${calls.length} calls, ${answered.length} answered, ${reached.length} reached an agent, `
        + `${abandoned} with nobody free, at most ${mostRinging} ringing at once`,
    });
    console.log(`[e2e] predictive floor, ${test.info().annotations.at(-1)!.description}`);
    void setup;
  });
});
