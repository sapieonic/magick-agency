/** A tenant's own carrier account, Plivo or Twilio: a power campaign's calls, and dials the carrier refuses. */
import { test, expect, signIn } from '../src/fixtures/test.js';
import { phoneWithPersona } from '../src/fixtures/console-api.js';
import { seedCarrier } from '../src/fixtures/carriers.js';
import { sim } from '../src/fixtures/sim-client.js';
import { Station } from '../src/pages/station.js';

for (const provider of ['plivo', 'twilio'] as const) {
  test(`${provider}: a campaign's customers are rung on the tenant's own account; busy and unanswered ones are logged`, async ({ page, world, supervisorApi }) => {
    const carrier = await seedCarrier(world, provider);
    const [busy, silent, answers] = [phoneWithPersona('02'), phoneWithPersona('03'), phoneWithPersona('01')];
    const { id } = await supervisorApi.createCampaign(world, {
      name: `On ${provider}`, agents: [world.agents[0]], carrier: { provider, credentialId: carrier.credentialId, callerIds: carrier.callerIds },
      contacts: [{ name: 'Busy Bala', phone: busy }, { name: 'Silent Sara', phone: silent }, { name: 'Anil Kumar', phone: answers }],
    });
    await signIn(page, world.agents[0]);
    const station = new Station(page);
    await station.startWork();
    await station.expectOnCallWith('Anil Kumar', 80_000);
    await expect.poll(async () => (await sim.calls(answers))[0]!.nonSilentFramesFromServer, { timeout: 20_000 }).toBeGreaterThan(20);
    expect((await sim.calls(answers))[0]).toMatchObject({ carrier: provider, direction: 'outbound' });
    await station.endCall();
    await station.expectWrapUp();
    await station.fileOutcome('Voicemail');
    await expect.poll(async () => (await sim.calls(answers))[0]!.state).toBe('ended');
    const outcomes = async () => Object.fromEntries((await supervisorApi.req<{ rows: Array<{ phone_e164: string; outcome: string }> }>('GET', `/proxy/agency/campaigns/${id}/attempts?limit=20`)).rows.map((r) => [r.phone_e164.slice(3), r.outcome]));
    await expect.poll(outcomes, { timeout: 60_000 }).toEqual({ [busy]: 'busy', [silent]: 'no_answer', [answers]: 'connected' });
  });
}

for (const provider of ['voicelink', 'plivo', 'twilio'] as const) {
  test(`${provider} refuses the dials: they are logged as failed, are not put through to the agent, and calls go on once it recovers`, async ({ page, world, supervisorApi }) => {
    const carrier = provider === 'voicelink' ? null : await seedCarrier(world, provider);
    const contacts = ['Anil Kumar', 'Bela Bose'].map((name) => ({ name, phone: phoneWithPersona('01') }));
    const { id } = await supervisorApi.createCampaign(world, {
      name: 'Refused', agents: [world.agents[0]], contacts,
      ...(carrier ? { carrier: { provider: carrier.provider, credentialId: carrier.credentialId, callerIds: carrier.callerIds } } : {}),
    });
    await sim.failDials(provider, 400, 1, carrier?.accountRef);
    await signIn(page, world.agents[0]);
    const station = new Station(page);
    await station.startWork();
    await expect(page.getByText('On call', { exact: true })).toBeVisible({ timeout: 60_000 });
    // The one call the carrier placed is the one the agent is on; the refused dial is the other customer's.
    const placed = (await Promise.all(contacts.map((c) => sim.calls(c.phone)))).flat();
    expect(placed).toHaveLength(1);
    const [on, refused] = placed[0]!.number === contacts[0]!.phone ? contacts : [...contacts].reverse();
    await station.expectOnCallWith(on!.name);
    const { rows } = await supervisorApi.req<{ rows: Array<{ outcome: string | null; phone_e164: string }> }>('GET', `/proxy/agency/campaigns/${id}/attempts?limit=20`);
    expect(rows.filter((r) => r.outcome === 'failed').map((r) => r.phone_e164)).toEqual([`+91${refused!.phone}`]);
    await station.endCall();
    await station.expectWrapUp();
    await station.fileOutcome('Voicemail', 'break');
  });
}
