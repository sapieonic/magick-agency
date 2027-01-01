import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Predictive dialling on GosSIP (docs/gossip.md GS9, docs/predictive.md), through the whole server
 * against the fake edge: the real pacing loop and brake ring more people than there are free
 * agents, the edge's signed callbacks answer, the dialler picks the agent, the media socket carries
 * the audio, and a customer nobody could take hears the clip.
 * What a trunk does to it is `gossip-predictive-trunk.test.ts`.
 */
const { env } = vi.hoisted(() => {
  const e = {
    FF_AGENCY_DIALER: 'true',
    GOSSIP_BASE_URL: 'http://edge.test:8080',
    GOSSIP_CONSUMER: 'agency-test',
    GOSSIP_TOKEN: 'gossip-e2e-control-token-0123456789',
    GOSSIP_CALLBACK_SECRETS: 'gossip-e2e-callback-secret-new-01234,gossip-e2e-callback-secret-old-01234',
    GOSSIP_WEBHOOK_BASE_URL: 'https://agency.test/api/v1/webhooks/gossip',
    GOSSIP_RECONNECT_WINDOW_MS: '1000',
    VOICELINK_WEBHOOK_BASE_URL: 'https://agency.test/api/v1/webhooks/voicelink',
    MAX_CONCURRENT_CALLS: '100000',
    RATE_LIMIT_WEBHOOK_MAX: '1000000',
    RATE_LIMIT_CARRIER_MEDIA_MAX: '1000000',
    LOG_LEVEL: 'warn',
  };
  Object.assign(process.env, e);
  return { env: e };
});

import { getTestPool } from '../../../../../packages/db/test/helpers/test-db.js';
import { getAgencyRuntime } from '../../../src/bootstrap/agency.js';
import { setGossipSync } from '../../../src/telephony/gossip/gossip-sync-seam.js';
import { bits, isLoudPcm16 } from '../../mocks/voicelink/audio-pattern.js';
import {
  GOSSIP_E2E_ENV, NUMBER, callRow, campaignRow, closeGossipDb, dials, hangups, initGossipDb, mediaOf, startGossipRig, waitFor,
  type GossipRig, type Station,
} from './gossip-rig.js';
import { RETRY, apology, attemptsOf, away, predictiveCampaign, predictiveFloor, quiet, release, seat, stateOf, trunkOf } from './gossip-predictive-rig.js';

let rig: GossipRig;
let stations: Station[] = [];

beforeAll(() => {
  expect(env).toEqual(GOSSIP_E2E_ENV);
  initGossipDb();
});
beforeEach(async () => {
  rig = await startGossipRig();
  setGossipSync({ requestSync: vi.fn(), handleCallback: () => true });
});
afterEach(async () => {
  rig.onDeliver = null;
  for (const s of stations) await s.close();
  stations = [];
  setGossipSync(null);
  await rig.stop();
});
afterAll(closeGossipDb);

const at = predictiveFloor(() => rig);
const { answered, attemptFor, callsDialled, pickUp, ringing, settled } = at;
const floor = async (agents: number, contacts: number, over: Record<string, unknown> = {}): Promise<string> => {
  const placed = await at.floor(agents, contacts, over);
  stations = placed.stations;
  return placed.campaignId;
};

describe('ringing ahead', () => {
  it('two agents, four phones ring with no agent held, and no more than four', async () => {
    const campaignId = await floor(2, 8);
    await ringing(3);
    await quiet(1_500);
    expect(callsDialled()).toBe(4);
    expect(await Promise.all(stations.map(stateOf))).toEqual(['available', 'available']);
    expect((await attemptsOf(campaignId)).map((a) => a.reserved_agent_id)).toEqual([null, null, null, null]);
    expect(new Set(dials(rig.edge).map((d) => d.to)).size).toBe(4);
    expect(new Set(dials(rig.edge).map((d) => d.from))).toEqual(new Set([NUMBER]));
  }, 60_000);

  it('somebody picks up: a free agent has them at once, audio both ways, and hangs up', async () => {
    const campaignId = await floor(2, 8);
    const call = await ringing(1);
    const media = await pickUp(call);
    const a = await waitFor('the agent picked', async () => { const x = await attemptFor(campaignId, call); return x.reserved_agent_id ? x : null; });
    const agent = stations.find((s) => s.sessionId === a.reserved_agent_id)!;
    await waitFor('the relay open', () => rig.bridge.getSession(call.callId)?.providerMediaReady);
    expect(await stateOf(agent)).toBe('on_call');
    const pattern = Array.from({ length: 25 }, (_, i) => i % 3 !== 1);
    const before = agent.media.length;
    media.speak(pattern);
    await waitFor('the customer heard', () => agent.media.length - before >= pattern.length);
    expect(bits(agent.media.slice(before, before + pattern.length).map(isLoudPcm16))).toBe(bits(pattern));
    agent.talk(25, true);
    await waitFor('the agent heard', () => media.heard().filter(Boolean).length > 10);
    // The other agent hears none of it.
    expect(stations.find((s) => s !== agent)!.media).toHaveLength(0);
    await getAgencyRuntime()!.dialer.hangupAttempt(a.id);
    await waitFor('the hang-up at the edge', () => hangups(rig.edge).includes(call.edgeCallId));
    expect(await callRow(call.callId)).toMatchObject({ status: 'completed' });
  }, 60_000);

  it('as agents take calls, more phones ring only for the ones still free', async () => {
    const campaignId = await floor(2, 12);
    const calls = [await ringing(0), await ringing(1), await ringing(2), await ringing(3)];
    await pickUp(calls[0]!);
    await waitFor('one connected', async () => (await answered(campaignId)) === 1);
    await quiet(1_500);
    // One free: up to two should ring, and three do.
    expect(callsDialled()).toBe(4);
    await rig.edge.end(calls[1]!.edgeCallId, { status: 'no_answer' });
    await rig.edge.end(calls[2]!.edgeCallId, { status: 'busy' });
    await ringing(4);
    await quiet(1_000);
    expect(callsDialled()).toBe(5);
    expect(await settled(campaignId, calls[1]!)).toMatchObject({ outcome: 'no_answer', attempt_count: 1 });
    expect(await settled(campaignId, calls[2]!)).toMatchObject({ outcome: 'busy', attempt_count: 1 });
  }, 60_000);

  it('a batch of the busiest floor goes out in tens', async () => {
    await trunkOf(40);
    let most = 0;
    let inTick = 0;
    const { pacing } = getAgencyRuntime()!;
    pacing.registerTickObserver((o) => { if (o.mode === 'full' && o.plan) inTick = Math.max(inTick, o.plan.toDial); });
    await floor(8, 30);
    await waitFor('sixteen ringing', () => { most = Math.max(most, callsDialled()); return most >= 16; }, 20_000);
    await quiet(1_000);
    expect(callsDialled()).toBe(16);
    expect(inTick).toBeLessThanOrEqual(10);
  }, 60_000);
});

describe('more answers than agents', () => {
  it('the second hears the whole clip over the edge`s own media, and is an abandoned call', async () => {
    const campaignId = await floor(1, 4);
    const [first, second] = [await ringing(0), await ringing(1)];
    await pickUp(first);
    await waitFor('the first connected', async () => (await attemptFor(campaignId, first)).reserved_agent_id);
    const media = await pickUp(second);
    const a = await settled(campaignId, second);
    expect(a).toMatchObject({ outcome: 'abandoned', answered: true, reserved_agent_id: null, attempt_count: 1 });
    // 400 ms of tone, in 20 ms frames.
    expect(media.heard().filter(Boolean).length).toBeGreaterThanOrEqual(18);
    await waitFor('hung up after it', () => hangups(rig.edge).includes(second.edgeCallId));
    expect(hangups(rig.edge)).not.toContain(first.edgeCallId);
    expect((await campaignRow(campaignId)).status).toBe('running');
    // The brake hears of the customer who waited: fewer phones ring from now on.
    const { pacing } = getAgencyRuntime()!;
    await pacing.tickOnce(campaignId);
    await pacing.runPredictiveCadence();
    expect(pacing.predictive!.ratioNow(campaignId)).toBeLessThan(2);
  }, 60_000);

  it('the customer hangs up during the clip: the call is over, abandoned, and no agent is taken', async () => {
    const campaignId = await floor(1, 4, { abandon_announcement_id: await apology(2_000) });
    const [first, second] = [await ringing(0), await ringing(1)];
    await pickUp(first);
    await waitFor('the first connected', async () => (await attemptFor(campaignId, first)).reserved_agent_id);
    const media = await pickUp(second);
    await waitFor('the clip begun', () => media.heard().length >= 10);
    await rig.edge.end(second.edgeCallId, { status: 'completed' });
    expect(await settled(campaignId, second)).toMatchObject({ outcome: 'abandoned', reserved_agent_id: null, attempt_count: 1 });
  }, 60_000);

  it('the media drops during the clip and comes back: it is played again from the start', async () => {
    const campaignId = await floor(1, 4, { abandon_announcement_id: await apology(2_000) });
    const [first, second] = [await ringing(0), await ringing(1)];
    await pickUp(first);
    await waitFor('the first connected', async () => (await attemptFor(campaignId, first)).reserved_agent_id);
    const media = await pickUp(second);
    await waitFor('the clip begun', () => media.heard().length >= 10);
    media.ws!.terminate();
    await quiet(100);
    const before = media.heard().length;
    await media.connect(true);
    expect(await settled(campaignId, second)).toMatchObject({ outcome: 'abandoned' });
    expect(media.heard().length - before).toBeGreaterThanOrEqual(95);
  }, 60_000);

  it('both at the same instant: one agent, one clip, never two on one agent', async () => {
    const campaignId = await floor(1, 4);
    const calls = [await ringing(0), await ringing(1)];
    await Promise.all(calls.map(pickUp));
    const rows = await waitFor('one settled', async () => {
      const list = await Promise.all(calls.map((c) => attemptFor(campaignId, c)));
      return list.some((a) => a.outcome === 'abandoned') && list.some((a) => a.reserved_agent_id) ? list : null;
    });
    expect(rows.filter((a) => a.reserved_agent_id)).toHaveLength(1);
    expect(rows.filter((a) => a.outcome === 'abandoned')).toHaveLength(1);
  }, 60_000);

  it('the audio never comes: the line is not left open', async () => {
    const campaignId = await floor(1, 4);
    const [first, second] = [await ringing(0), await ringing(1)];
    await pickUp(first);
    await waitFor('the first connected', async () => (await attemptFor(campaignId, first)).reserved_agent_id);
    await rig.edge.answer(second.edgeCallId);
    expect(await settled(campaignId, second, 20_000)).toMatchObject({ outcome: 'abandoned', answered: true });
    await waitFor('hung up', () => hangups(rig.edge).includes(second.edgeCallId));
  }, 60_000);

  it('the audio opens before the answer is told: the agent has it all the same', async () => {
    const campaignId = await floor(1, 4);
    const call = await ringing(0);
    const media = mediaOf(rig, call);
    await media.connect();
    await quiet(300);
    await rig.edge.answer(call.edgeCallId);
    await waitFor('connected', async () => (await attemptFor(campaignId, call)).reserved_agent_id);
    media.speak([true, true, true, true, true]);
    await waitFor('heard', () => stations[0]!.media.length >= 5);
  }, 60_000);

  it('the answer is told before the dial has returned: the agent has it', async () => {
    const campaignId = await predictiveCampaign(1, { retry_policy: RETRY });
    stations = await seat(rig, campaignId, 1);
    rig.edge.fail({ method: 'POST', path: /^\/v1\/calls$/, kind: 'lose_response', times: 1 });
    await release(campaignId);
    const edgeCallId = await waitFor('the call at the edge', () => rig.edge.callIds[0], 15_000);
    const callId = dials(rig.edge)[0]!.client_ref;
    const call = { edgeCallId, callId, dial: dials(rig.edge)[0]! };
    await pickUp(call);
    const a = await waitFor('connected', async () => { const x = await attemptFor(campaignId, call); return x?.reserved_agent_id ? x : null; }, 20_000);
    expect(a.outcome).toBeNull();
    expect(hangups(rig.edge)).toEqual([]);
  }, 60_000);
});

describe('surplus ringing', () => {
  it('agents leave: the calls over what the brake allows stop ringing at the edge, uncharged and due again', async () => {
    const campaignId = await floor(3, 6);
    const calls = await Promise.all([0, 1, 2, 3, 4, 5].map(ringing));
    await away(stations[0]!);
    await away(stations[1]!);
    // One free: FLOOR(2 × (1 + 1)) = 4 may go on.
    await waitFor('two cancelled', () => hangups(rig.edge).length === 2, 15_000);
    await quiet(1_500);
    expect(hangups(rig.edge)).toHaveLength(2);
    for (const call of calls.filter((c) => hangups(rig.edge).includes(c.edgeCallId))) {
      expect(await settled(campaignId, call)).toMatchObject({
        outcome: 'canceled', answered: false, contact_state: 'pending', attempt_count: 0, our_fault_attempts: 0,
      });
    }
    // The edge's own word for the end comes after ours and changes nothing.
    const cancelled = calls.find((c) => hangups(rig.edge).includes(c.edgeCallId))!;
    await rig.edge.end(cancelled.edgeCallId, { status: 'canceled', ended_by: 'api' as never });
    expect(await attemptFor(campaignId, cancelled)).toMatchObject({ outcome: 'canceled', attempt_count: 0 });
  }, 60_000);

  it('one of them has just been picked up, and its answer is still on the way: it is kept, and an agent has it', async () => {
    const campaignId = await floor(3, 6);
    const calls = await Promise.all([0, 1, 2, 3, 4, 5].map(ringing));
    // The edge has the newest two answered; their callbacks are not here yet.
    let go!: () => void;
    const late = new Promise<void>((r) => { go = r; });
    let holding = false;
    rig.onDeliver = (event) => (event === 'answer' ? (holding = true, late) : undefined);
    const newest = await attemptsOf(campaignId).then((rows) => rows.at(-1)!.webrtc_call_id);
    const picked = calls.find((c) => c.callId === newest)!;
    const media = mediaOf(rig, picked);
    const answering = rig.edge.answer(picked.edgeCallId);
    await waitFor('the answer on its way', () => holding);
    await away(stations[0]!);
    await away(stations[1]!);
    await waitFor('the surplus cancelled', () => hangups(rig.edge).length >= 1, 15_000);
    await quiet(1_000);
    expect(hangups(rig.edge)).not.toContain(picked.edgeCallId);
    go();
    await answering;
    await media.connect();
    await waitFor('an agent has it', async () => (await attemptFor(campaignId, picked)).reserved_agent_id);
    expect((await attemptFor(campaignId, picked)).outcome).toBeNull();
  }, 60_000);

  it('two just picked up, their answers late: the next ones are cancelled in their place', async () => {
    const campaignId = await floor(3, 6);
    const calls = await Promise.all([0, 1, 2, 3, 4, 5].map(ringing));
    let go!: () => void;
    const late = new Promise<void>((r) => { go = r; });
    rig.onDeliver = (event) => (event === 'answer' ? late : undefined);
    const newest = (await attemptsOf(campaignId)).slice(-2).map((a) => a.webrtc_call_id);
    const picked = calls.filter((c) => newest.includes(c.callId));
    const answering = picked.map((c) => rig.edge.answer(c.edgeCallId));
    await away(stations[0]!);
    await away(stations[1]!);
    await waitFor('two others cancelled', () => hangups(rig.edge).length === 2, 10_000);
    for (const c of picked) expect(hangups(rig.edge)).not.toContain(c.edgeCallId);
    go();
    await Promise.all(answering);
  }, 60_000);

  it('they turn out busy while we ask: that is their result, charged as one', async () => {
    const campaignId = await floor(3, 6);
    const calls = await Promise.all([0, 1, 2, 3, 4, 5].map(ringing));
    const asked = new Set<string>();
    rig.edge.onRequest = async (r) => {
      const id = r.path.split('/').pop()!;
      if (r.method !== 'GET' || !r.path.startsWith('/v1/calls/') || asked.has(id)) return;
      asked.add(id);
      await rig.edge.end(id, { status: 'busy' });
      await quiet(150);
    };
    await away(stations[0]!);
    await away(stations[1]!);
    await waitFor('two asked about', () => asked.size === 2, 10_000);
    for (const c of calls.filter((x) => asked.has(x.edgeCallId))) {
      expect(await settled(campaignId, c)).toMatchObject({ outcome: 'busy', attempt_count: 1 });
    }
    expect(hangups(rig.edge)).toEqual([]);
  }, 60_000);

  it('the campaign is paused with phones ringing: nobody new is called, and an answer still has its agent', async () => {
    const campaignId = await floor(2, 8);
    const calls = await Promise.all([0, 1, 2, 3].map(ringing));
    await getTestPool().query(`UPDATE agency_campaigns SET status = 'paused' WHERE id = $1`, [campaignId]);
    await quiet(3_000);
    expect(callsDialled()).toBe(4);
    expect(hangups(rig.edge)).toEqual([]);
    await pickUp(calls[0]!);
    await waitFor('an agent has it', async () => (await attemptFor(campaignId, calls[0]!)).reserved_agent_id);
    expect(callsDialled()).toBe(4);
  }, 60_000);
});
