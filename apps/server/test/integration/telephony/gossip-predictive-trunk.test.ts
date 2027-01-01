import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * What a trunk does to predictive dialling on GosSIP (docs/gossip.md GS9, §5), through the whole
 * server against the fake edge: full in the middle of a batch, at rest with calls ringing, broken,
 * silent, restarted, its media dropped; and the campaigns that dial one call for each free agent
 * instead. The calls themselves are `gossip-predictive-e2e.test.ts`.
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

import type { Fault } from '@magick-comms/gossip-sdk/testing';
import { newId } from '@magick-comms/gossip-sdk/testing';
import { getTestPool } from '../../../../../packages/db/test/helpers/test-db.js';
import { getAgencyRuntime } from '../../../src/bootstrap/agency.js';
import { SharedCallerIdHolds, setCallerIdHolds } from '../../../src/telephony/caller-id-hold.js';
import { setGossipSync } from '../../../src/telephony/gossip/gossip-sync-seam.js';
import { getTestRedis } from '../../helpers/test-redis.js';
import {
  GOSSIP_E2E_ENV, NUMBER, campaignRow, closeGossipDb, dials, hangups, initGossipDb, startGossipRig, waitFor, type GossipRig, type Station,
} from './gossip-rig.js';
import {
  RETRY, attemptsOf, away, climbTo, predictiveCampaign, predictiveFloor, quiet, release, seat, setPredictiveFlag, stateOf, trunkOf,
} from './gossip-predictive-rig.js';

let rig: GossipRig;
let stations: Station[] = [];

beforeAll(() => {
  expect(env).toEqual(GOSSIP_E2E_ENV);
  initGossipDb();
});
const DIAL = { method: 'POST', path: /^\/v1\/calls$/ } as const;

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
const { attemptFor, callsDialled, pickUp, ringing, settled } = at;
const floor = async (agents: number, contacts: number, over: Record<string, unknown> = {}): Promise<string> => {
  const placed = await at.floor(agents, contacts, over);
  stations = placed.stations;
  return placed.campaignId;
};

describe('the trunk', () => {
  const FULL: Partial<Fault> = { status: 429, code: 'quota_exceeded' as never, retryAfterS: 3 };
  const refuse = (over: Partial<Fault>, times: number): void => rig.edge.fail({ ...DIAL, kind: 'answer', times, ...over });

  it('fills up in the middle of a batch: the rest is not sent after it, nobody is charged, and it goes on afterwards', async () => {
    const campaignId = await predictiveCampaign(8, { retry_policy: RETRY });
    stations = await seat(rig, campaignId, 4);
    await climbTo(campaignId, 2);
    // The fault is chosen before `onRequest` runs, so the second dial arms the third's.
    let taken = 0;
    rig.edge.onRequest = (req) => {
      if (req.method === 'POST' && req.path === '/v1/calls' && ++taken === 2) refuse(FULL, 1);
    };
    await release(campaignId);
    await ringing(1);
    await quiet(1_500);
    expect(callsDialled()).toBe(3);
    const rows = await attemptsOf(campaignId);
    expect(rows).toHaveLength(3);
    expect(rows.every((a) => a.attempt_count === 0)).toBe(true);
    expect((await campaignRow(campaignId)).status).toBe('running');
    await waitFor('the rest rings', () => callsDialled() >= 8, 20_000);
    expect((await campaignRow(campaignId)).status).toBe('running');
  }, 60_000);

  it('a trunk with fewer lines than the agents could use: they are kept busy, and no dial is refused', async () => {
    await trunkOf(3);
    await floor(4, 9);
    const first = await ringing(0);
    await ringing(2);
    await quiet(2_500);
    expect(callsDialled()).toBe(3);
    await rig.edge.end(first.edgeCallId, { status: 'busy' });
    await waitFor('the line used again', () => callsDialled() === 4, 4_000);
    await quiet(1_500);
    expect(callsDialled()).toBe(4);
  }, 60_000);

  it('a soft-phone call has one of the lines', async () => {
    await trunkOf(3);
    const campaignId = await predictiveCampaign(9, { retry_policy: RETRY });
    stations = await seat(rig, campaignId, 4);
    await climbTo(campaignId, 2);
    const { rowCount } = await getTestPool().query(
      `INSERT INTO agency_manual_calls (tenant_id, account_id, session_id, agent_user_id, destination_e164, caller_id, state)
       SELECT s.tenant_id, s.account_id, s.id, s.agent_user_id, '+919990001111', $1, 'bridged' FROM agency_agent_sessions s LIMIT 1`, [NUMBER]);
    expect(rowCount).toBe(1);
    await release(campaignId);
    await ringing(1);
    await quiet(2_500);
    expect(callsDialled()).toBe(2);
  }, 60_000);

  it('at rest, with calls ringing: the surplus is cancelled all the same, and answers still have agents', async () => {
    const campaignId = await floor(3, 9);
    const calls = await Promise.all([0, 1, 2, 3, 4, 5].map(ringing));
    const holds = new SharedCallerIdHolds(getTestRedis());
    setCallerIdHolds(holds);
    await holds.hold('gossip', NUMBER, 60_000);
    await away(stations[0]!);
    await away(stations[1]!);
    await waitFor('the surplus cancelled', () => hangups(rig.edge).length === 2, 15_000);
    const left = calls.find((c) => !hangups(rig.edge).includes(c.edgeCallId))!;
    await pickUp(left);
    await waitFor('an agent has it', async () => (await attemptFor(campaignId, left)).reserved_agent_id);
    expect(callsDialled()).toBe(6);
  }, 60_000);

  it('busy, and a number that does not exist, as the answer to the dial: each is that person`s own result', async () => {
    refuse({ status: 502, code: 'refused' as never, details: { call_id: newId('call'), call_status: 'busy', call_reason: null, q850: 17 } }, 1);
    refuse({ status: 502, code: 'refused' as never, details: { call_id: newId('call'), call_status: 'failed', call_reason: 'invalid_number', q850: 1 } }, 1);
    const campaignId = await floor(2, 4);
    const rows = await waitFor('both settled', async () => {
      const done = (await attemptsOf(campaignId)).filter((a) => a.outcome);
      return done.length >= 2 ? done : null;
    });
    expect(rows.map((a) => a.outcome).sort()).toEqual(['busy', 'invalid']);
    expect(await Promise.all(stations.map(stateOf))).toEqual(['available', 'available']);
  }, 60_000);

  it('broken: the campaign is paused, and nobody on the list pays for it', async () => {
    refuse({ status: 502, code: 'refused' as never, details: { call_id: newId('call'), call_status: 'failed', call_reason: 'auth_rejected', q850: null } }, Infinity);
    const campaignId = await floor(3, 20);
    await waitFor('paused', async () => (await campaignRow(campaignId)).status === 'paused', 25_000);
    await quiet(1_000);
    expect(callsDialled()).toBeLessThanOrEqual(12);
    expect((await attemptsOf(campaignId)).every((a) => a.attempt_count === 0)).toBe(true);
  }, 60_000);

  it('a dial whose fate is not known is charged to the person, never placed again, and hung up once named', async () => {
    rig.edge.fail({ ...DIAL, kind: 'invite_maybe_sent', times: 1 });
    const campaignId = await floor(1, 2);
    const a = await waitFor('settled', async () => (await attemptsOf(campaignId)).find((x) => x.outcome && x.contact_state !== 'in_flight'), 25_000);
    expect(a).toMatchObject({ attempt_count: 1, our_fault_attempts: 0, contact_state: 'pending' });
    await waitFor('hung up', () => hangups(rig.edge).length >= 1);
    expect(new Set(dials(rig.edge).filter((d) => d.to === a.phone).map((d) => d.client_ref)).size).toBe(1);
  }, 60_000);

  it('the edge restarts with phones ringing: every one ends at once, uncharged, and the agents are still free', async () => {
    const campaignId = await floor(2, 4);
    const calls = await Promise.all([0, 1, 2, 3].map(ringing));
    rig.edge.restart();
    expect(await rig.edge.sendEdgeStarted()).toBe(200);
    for (const call of calls) expect(await settled(campaignId, call)).toMatchObject({ attempt_count: 0, our_fault_attempts: 1, answered: false });
    expect(await Promise.all(stations.map(stateOf))).toEqual(['available', 'available']);
  }, 60_000);

  it('the media drops in the call and comes back: the same agent goes on with it', async () => {
    const campaignId = await floor(1, 2);
    const call = await ringing(0);
    const media = await pickUp(call);
    await waitFor('the relay open', () => rig.bridge.getSession(call.callId)?.providerMediaReady);
    media.ws!.terminate();
    await waitFor('seen', () => !rig.bridge.getSession(call.callId)?.providerMediaReady);
    await media.connect(true);
    await waitFor('the relay open again', () => rig.bridge.getSession(call.callId)?.providerMediaReady);
    const before = stations[0]!.media.length;
    media.speak([true, true, true, true, true]);
    await waitFor('heard', () => stations[0]!.media.length - before >= 5);
    expect((await attemptFor(campaignId, call)).outcome).toBeNull();
  }, 60_000);
});

describe('one call for each free agent instead (PD5, PD9, PD10)', () => {
  const reason = (id: string) => getAgencyRuntime()!.pacing.predictive!.samples().find((s) => s.campaign_id === id)?.oneToOneReason;

  it('the feature is off for the account', async () => {
    const campaignId = await predictiveCampaign(6, { retry_policy: RETRY });
    await setPredictiveFlag(false);
    stations = await seat(rig, campaignId, 2);
    await release(campaignId);
    await ringing(1);
    await quiet(1_500);
    expect(callsDialled()).toBe(2);
    expect((await attemptsOf(campaignId)).every((a) => a.reserved_agent_id !== null)).toBe(true);
    expect(reason(campaignId)).toBe('flag_off');
  }, 60_000);

  it('fewer agents than its minimum', async () => {
    const campaignId = await predictiveCampaign(6, { retry_policy: RETRY, predictive_min_agents: 3 });
    stations = await seat(rig, campaignId, 2);
    await release(campaignId);
    await ringing(1);
    await quiet(1_500);
    expect(callsDialled()).toBe(2);
    expect(reason(campaignId)).toBe('agents_below_minimum');
  }, 60_000);

  it('this server runs media workers', async () => {
    const campaignId = await predictiveCampaign(6, { retry_policy: RETRY });
    // Read from the environment once, at the start; this process runs none.
    (getAgencyRuntime()!.pacing as unknown as { mediaWorkers: number }).mediaWorkers = 2;
    stations = await seat(rig, campaignId, 2);
    await release(campaignId);
    await ringing(1);
    await quiet(1_500);
    expect(callsDialled()).toBe(2);
    expect(reason(campaignId)).toBe('media_workers');
  }, 60_000);
});
