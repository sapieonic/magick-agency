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
 * The campaign is made through the API that New campaign calls (`predictiveCampaign`).
 * FALLBACK, to be replaced: New campaign's Power / Predictive cards (step 4, Agents & timing) are
 * being built; the first test will make its campaign in the console once they land.
 */
import { test, expect, signIn } from '../src/fixtures/test.js';
import { phoneWithPersona, seededPhone } from '../src/fixtures/console-api.js';
import { predictiveCampaign } from '../src/fixtures/predictive.js';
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
  test('predictive: rings first and the longest-waiting agent takes the customer who answers', async ({ page, world, supervisorApi, newUserPage }) => {
    const meera = phoneWithPersona('09');
    const kiran = phoneWithPersona('09');
    const setup = await predictiveCampaign(supervisorApi, world, {
      name: 'Predictive ring first',
      contacts: [{ name: 'Meera Iyer', phone: meera, city: 'Chennai' }, { name: 'Kiran Rao', phone: kiran, city: 'Mysuru' }],
      // One: a lone agent already rings first (under the minimum it would dial 1:1, an agent
      // reserved before the dial, PD9).
      minAgents: 1,
    });

    // Asha starts first, so she has waited longest; one free agent rings one customer.
    const asha = new Station(page);
    await signIn(page, world.agents[0]);
    await asha.startWork();
    await expect.poll(async () => (await sim.calls()).filter((c) => [meera, kiran].includes(c.number) && c.state === 'ringing').length,
      { timeout: 30_000 }).toBe(1);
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

    // The customers hear the agents, and the dials named the campaign's Plivo number.
    for (const phone of [meera, kiran]) {
      await expect.poll(async () => (await latestCall(phone))?.nonSilentFramesFromServer ?? 0, { timeout: 20_000 }).toBeGreaterThan(10);
    }
    const dials = (await sim.plivoRequests(setup.plivo.authId)).filter((r) => r.route === 'create_call');
    expect(dials.map((d) => d.from)).toEqual([setup.plivo.callerIds[0]!.slice(1), setup.plivo.callerIds[0]!.slice(1)]);

    // Each agent ends and files the call as usual.
    for (const s of [asha, ravi]) {
      await s.endCall();
      await s.expectWrapUp();
      await s.fileOutcome('Voicemail', 'break');
    }
    for (const phone of [meera, kiran]) await expect.poll(async () => (await latestCall(phone))?.endedBy).toBe('agent');

    const log = new CampaignPages(await newUserPage(world.supervisor), world, setup.campaignId);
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
    // PINNED DEFECT (server, phase 2): on Plivo the agent is picked in the answer callback, before
    // Plivo opens the `<Stream>` the answer XML names, so `playClipToCarrierThenHangUp` finds no
    // open carrier socket and the call is hung up bare ("Abandon clip could not be played —
    // hanging up bare"); the stream's connect is then refused. The customer hears nothing. When
    // the clip plays, this test passes and Playwright reports it: drop the `test.fail` then.
    test.fail(true, 'the static_audio clip is not played on Plivo: the pick runs before the stream opens');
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
    const oneToOne = sup.getByText(/Dialling 1:1: fewer agents are on the campaign than its minimum/);
    await expect(oneToOne).toHaveCount(0);

    // The supervisor raises the minimum to three, above the two agents on it: the campaign dials
    // 1:1 and its health strip says why (PD9). (Through the settings API: the predictive settings'
    // screens are not in the console yet.)
    await supervisorApi.req('PATCH', `/proxy/agency/campaigns/${setup.campaignId}`, { predictive_min_agents: 3 });
    // The overview refreshes the campaign's health every 10 s by itself.
    await expect(oneToOne.first()).toBeVisible({ timeout: 90_000 });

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

    // Each agent works the floor: any customer put through is talked to briefly, ended and filed.
    const handled: Array<{ agent: number; name: string }> = [];
    const done = async () => {
      const calls = (await sim.calls(undefined, testStart)).filter((c) => phones.includes(c.number));
      const dialled = new Set(calls.map((c) => c.number));
      return dialled.size === phones.length && calls.every((c) => c.state === 'ended');
    };
    const deadline = Date.now() + 180_000;
    while (!(await done())) {
      expect(Date.now(), `the floor did not finish: ${JSON.stringify(await sim.calls(undefined, testStart))}`).toBeLessThan(deadline);
      for (const [i, s] of stations.entries()) {
        if (!(await s.page.getByText('On call', { exact: true }).isVisible())) continue;
        const shown = [];
        for (const n of names) if (await s.page.getByText(n).first().isVisible().catch(() => false)) shown.push(n);
        expect(shown, 'one customer on the card').toHaveLength(1);
        handled.push({ agent: i, name: shown[0]! });
        await s.endCall();
        await s.expectWrapUp();
        await s.fileOutcome('Voicemail', 'next');
      }
      await page.waitForTimeout(250);
    }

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
