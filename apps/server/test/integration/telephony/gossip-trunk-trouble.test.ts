import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * What a busy, broken or silent trunk does to the dialling (docs/gossip.md §5), on the real pacing
 * loop, dialer, bridge and adapter against the fake edge: how often one person and one number are
 * dialled, what each failure costs the contact, when the campaign is paused, and that a leg whose
 * dial was never answered is hung up. Every bound here is one a reviewer found broken.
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

import type { FakeEdge, Fault } from '@magick-comms/gossip-sdk/testing';
import { newId } from '@magick-comms/gossip-sdk/testing';
import { getTestPool } from '../../../../../packages/db/test/helpers/test-db.js';
import { getAgencyRuntime } from '../../../src/bootstrap/agency.js';
import { AgencyReaper } from '../../../src/agency/reaper.js';
import { setGossipSync } from '../../../src/telephony/gossip/gossip-sync-seam.js';
import { insertAgencyContact } from '../agency/agency-factories.js';
import {
  ACCOUNT, GOSSIP_E2E_ENV, TENANT, attemptOf, callRow, campaignRow, closeGossipDb, dialled, dials, gossipCampaign, hangups,
  initGossipDb, joinAgent, joinSoftphone, startGossipRig, waitFor, type GossipDial, type GossipRig, type Station,
} from './gossip-rig.js';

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
  for (const s of stations) await s.close();
  stations = [];
  setGossipSync(null);
  await rig.stop();
});
afterAll(closeGossipDb);

const DIAL = { method: 'POST', path: /^\/v1\/calls$/ } as const;
const refuse = (edge: FakeEdge, over: Partial<Fault>): void => edge.fail({ ...DIAL, kind: 'answer', times: Infinity, ...over });
/** Retries at once and without limit, so nothing but the rule under test bounds a dial. */
const EAGER = JSON.stringify(Object.fromEntries(['busy', 'no_answer', 'failed', 'unreachable', 'orphaned', 'canceled', 'agent_disconnected']
  .map((o) => [o, { max_attempts: 50, delay_minutes: 0 }])));

interface ContactRow { state: string; attempt_count: number; our_fault_attempts: number; wait_s: number | null; last_outcome: string | null }
async function contactRow(id: string): Promise<ContactRow> {
  const { rows: [row] } = await getTestPool().query<ContactRow>(
    `SELECT state, attempt_count, our_fault_attempts, last_outcome,
            extract(epoch FROM next_attempt_at - now())::float8 AS wait_s FROM agency_contacts WHERE id = $1`, [id]);
  return row!;
}
const settled = (id: string) => waitFor('the contact settled', async () => {
  const c = await contactRow(id);
  return c.state !== 'in_flight' && c.last_outcome !== null ? c : null;
}, 25_000);

async function campaign(contacts = 1, over: Record<string, unknown> = {}): Promise<{ campaignId: string; contactId: string }> {
  const made = await gossipCampaign({ retry_policy: EAGER, ...over });
  for (let i = 1; i < contacts; i++) {
    await insertAgencyContact(made.campaignId, {
      tenant_id: TENANT, account_id: ACCOUNT, phone_e164: `+9198123457${String(i).padStart(2, '0')}`, source_row_number: i + 1,
    });
  }
  return made;
}
const join = async (campaignId: string): Promise<void> => { stations.push(await joinAgent(rig, campaignId)); };
const quiet = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });

describe('back-pressure is bounded', () => {
  it('a trunk that is busy with a call and asks for two minutes: that person is dialled once, charged as busy, and the number rests', async () => {
    refuse(rig.edge, {
      status: 429, code: 'rate_limited' as never, retryAfterS: 120, details: { call_id: newId('call'), call_status: 'busy', call_reason: null, q850: 17 },
    });
    const { campaignId, contactId } = await campaign(3);
    await join(campaignId);
    expect(await settled(contactId)).toMatchObject({ state: 'pending', attempt_count: 1, our_fault_attempts: 0, last_outcome: 'busy' });
    // With a retry due at once and two more people waiting: nothing goes out on that number.
    await quiet(5_000);
    expect(dials(rig.edge)).toHaveLength(1);
    expect((await campaignRow(campaignId)).status).toBe('running');
  }, 60_000);

  it('an edge that is full, and does not say for how long: one dial, the contact uncharged and not due for a minute', async () => {
    refuse(rig.edge, { status: 503, code: 'capacity_exceeded' as never });
    const { campaignId, contactId } = await campaign(3);
    await join(campaignId);
    const c = await waitFor('the contact back', async () => {
      const row = await contactRow(contactId);
      return row.state === 'pending' && (row.wait_s ?? 0) > 0 ? row : null;
    });
    expect(c).toMatchObject({ attempt_count: 0, our_fault_attempts: 0 });
    expect(c.wait_s).toBeGreaterThan(50);
    await quiet(5_000);
    expect(dials(rig.edge)).toHaveLength(1);
  }, 60_000);

  it('the hold ends: the next contact is dialled', async () => {
    rig.edge.fail({ ...DIAL, kind: 'answer', status: 503, code: 'draining' as never, retryAfterS: 1, times: 1 });
    const { campaignId } = await campaign(3);
    await join(campaignId);
    await waitFor('the second dial', () => dials(rig.edge).length === 2, 15_000);
    expect(new Set(dials(rig.edge).map((d) => d.to)).size).toBe(2);
  }, 60_000);
});

describe('a broken trunk costs the list nothing and pauses the campaign', () => {
  it.each([
    ['as the answer to the dial', 'answer'],
    ['by a hangup callback', 'callback'],
  ])('its login refused, told %s', async (_how, how) => {
    if (how === 'answer') {
      refuse(rig.edge, { status: 502, code: 'auth_rejected' as never, details: { call_id: newId('call'), call_status: 'failed', call_reason: 'auth_rejected', q850: null } });
    }
    const { campaignId, contactId } = await campaign(12);
    await join(campaignId);
    if (how === 'callback') {
      const over = { done: false };
      void (async () => {
        for (let n = 0; !over.done && n < 12; n++) {
          await dialled(rig, n).then(({ edgeCallId }) => rig.edge.end(edgeCallId, { status: 'failed', reason: 'auth_rejected', sip_status: 401, ended_by: 'remote' }), () => { over.done = true; });
        }
      })();
    }
    const row = await waitFor('the campaign paused', async () => {
      const c = await campaignRow(campaignId);
      return c.status === 'paused' ? c : null;
    }, 30_000);
    expect(row.pause_reason).toBe('carrier_refusing_calls');
    expect(dials(rig.edge).length).toBeGreaterThanOrEqual(5);
    expect(dials(rig.edge).length).toBeLessThanOrEqual(6);
    const c = await settled(contactId);
    expect(c).toMatchObject({ state: 'pending', attempt_count: 0, our_fault_attempts: 1 });
    expect(c.wait_s).toBeGreaterThan(200);
  }, 60_000);

  it('the same fault after the phone rang is an attempt, as before', async () => {
    const { campaignId, contactId } = await campaign();
    await join(campaignId);
    const { edgeCallId, callId } = await dialled(rig);
    // The fake edge rings only on its way to an answer: post the ringing alone.
    const session = rig.bridge.getSession(callId)!;
    session.status = 'ringing';
    await rig.edge.end(edgeCallId, { status: 'failed', reason: 'carrier_congestion', sip_status: 503, ended_by: 'remote' });
    expect(await settled(contactId)).toMatchObject({ attempt_count: 1, our_fault_attempts: 0 });
  }, 60_000);
});

describe('the edge loses a ringing call', () => {
  it('edge-started ends it at once, uncharged, with the agent free', async () => {
    const { campaignId, contactId } = await campaign();
    await join(campaignId);
    const { callId } = await dialled(rig);
    rig.edge.restart();
    expect(await rig.edge.sendEdgeStarted()).toBe(200);
    await waitFor('the call ended', () => rig.bridge.getSession(callId) === undefined, 5_000);
    expect(await callRow(callId)).toMatchObject({ status: 'failed', outcome: 'service_shutdown' });
    expect(await settled(contactId)).toMatchObject({ state: 'pending', attempt_count: 0, our_fault_attempts: 1 });
    await waitFor('the agent free', async () => (await getAgencyRuntime()!.agents.get(stations[0]!.sessionId))?.state === 'available');
  }, 60_000);
});

describe('a dial with no clear answer', () => {
  it('a callback had already named the call: it is placed, and carries on', async () => {
    rig.edge.fail({ ...DIAL, kind: 'lose_response', times: Infinity });
    const { campaignId } = await campaign();
    await join(campaignId);
    await waitFor('the call at the edge', () => rig.edge.callIds.length === 1);
    const [edgeCallId] = rig.edge.callIds as [string];
    const { client_ref: callId } = dials(rig.edge)[0] as GossipDial;
    await rig.edge.answer(edgeCallId);
    // Past the dial's own timeout and its recovery.
    await waitFor('the dial returned, the call kept', () => rig.bridge.getSession(callId)?.providerCallId === edgeCallId, 20_000);
    expect(hangups(rig.edge)).toEqual([]);
    expect((await callRow(callId))!.ended_at).toBeNull();
    const attempt = await attemptOf(campaignId);
    expect(attempt!.outcome).toBeNull();
    await getAgencyRuntime()!.dialer.hangupAttempt(attempt!.id);
    await waitFor('the hang-up at the edge', () => hangups(rig.edge).includes(edgeCallId));
  }, 60_000);

  it('named only after we gave up: hung up then, the contact charged one attempt and not due for 15 minutes', async () => {
    rig.edge.fail({ ...DIAL, kind: 'lose_response', times: Infinity });
    const { campaignId, contactId } = await campaign();
    await join(campaignId);
    const c = await settled(contactId);
    expect(c).toMatchObject({ state: 'pending', attempt_count: 1, our_fault_attempts: 0 });
    expect(c.wait_s).toBeGreaterThan(14 * 60);
    expect(hangups(rig.edge)).toEqual([]);
    const [edgeCallId] = rig.edge.callIds as [string];
    await rig.edge.answer(edgeCallId);
    await waitFor('the hang-up at the edge', () => hangups(rig.edge).includes(edgeCallId));
    expect(rig.edge.callIds).toHaveLength(1);
  }, 60_000);

  it('the campaign`s `failed` rule bounds it: with one attempt allowed, the person is not called again', async () => {
    rig.edge.fail({ ...DIAL, kind: 'invite_maybe_sent', times: Infinity });
    const { campaignId, contactId } = await campaign(1, { retry_policy: JSON.stringify({ failed: { max_attempts: 1, delay_minutes: 0 } }) });
    await join(campaignId);
    expect(await settled(contactId)).toMatchObject({ state: 'exhausted', attempt_count: 1, our_fault_attempts: 0 });
    // Its answer named the call, so it is hung up by that.
    await waitFor('the hang-up at the edge', () => hangups(rig.edge).length === 1);
  }, 60_000);
});

describe('the soft phone', () => {
  it('a call of unknown outcome to a contact of the campaign spends one of its attempts, and waits as long', async () => {
    rig.edge.fail({ ...DIAL, kind: 'lose_response', times: Infinity });
    const { campaignId, contactId } = await campaign(1, { status: 'paused' });
    const joined = await joinSoftphone(rig);
    stations.push(joined.station);
    const placed = await getAgencyRuntime()!.softphone.placeCall(
      { tenantId: TENANT, accountId: ACCOUNT, userId: joined.userId, supervise: true },
      { sessionId: joined.station.sessionId, to: '+919812345678', campaignId });
    expect(placed, JSON.stringify(placed)).toMatchObject({ ok: true });
    const c = await settled(contactId);
    expect(c).toMatchObject({ state: 'pending', attempt_count: 1, our_fault_attempts: 0 });
    expect(c.wait_s).toBeGreaterThan(14 * 60);
  }, 60_000);
});

describe('the server dies with a dial in flight', () => {
  it('its restart charges the contact one attempt, waits 15 minutes, and rings nobody again', async () => {
    const { campaignId, contactId } = await campaign();
    const { rows: [attempt] } = await getTestPool().query<{ id: string }>(
      `INSERT INTO agency_call_attempts (campaign_id, contact_id, tenant_id, account_id, attempt_number, state, caller_id, dialed_at)
       VALUES ($1, $2, $3, $4, 1, 'dialing', '+918035550100', now()) RETURNING id`, [campaignId, contactId, TENANT, ACCOUNT]);
    await getTestPool().query(`UPDATE agency_contacts SET state = 'in_flight' WHERE id = $1`, [contactId]);
    await new AgencyReaper({} as never).reapOnStartup();
    const c = await contactRow(contactId);
    expect(c).toMatchObject({ state: 'pending', attempt_count: 1, our_fault_attempts: 0 });
    expect(c.wait_s).toBeGreaterThan(14 * 60);
    expect(attempt).toBeDefined();
    await join(campaignId);
    await quiet(2_000);
    expect(dials(rig.edge)).toEqual([]);
  }, 60_000);

  it('another carrier`s contact is charged as before: the our-fault ledger', async () => {
    const { campaignId, contactId } = await campaign(1, { telephony_provider: 'voicelink' });
    await getTestPool().query(
      `INSERT INTO agency_call_attempts (campaign_id, contact_id, tenant_id, account_id, attempt_number, state, caller_id, dialed_at)
       VALUES ($1, $2, $3, $4, 1, 'dialing', '+918035550100', now())`, [campaignId, contactId, TENANT, ACCOUNT]);
    await getTestPool().query(`UPDATE agency_contacts SET state = 'in_flight' WHERE id = $1`, [contactId]);
    await new AgencyReaper({} as never).reapOnStartup();
    expect(await contactRow(contactId)).toMatchObject({ state: 'pending', attempt_count: 0, our_fault_attempts: 1 });
  }, 60_000);
});

