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
import { GossipClient } from '@magick-comms/gossip-sdk';
import { callCore } from '../../../src/api/core-dispatch.js';
import { getTestPool } from '../../../../../packages/db/test/helpers/test-db.js';
import { getAgencyRuntime } from '../../../src/bootstrap/agency.js';
import { allCallerIdsWaiting } from '../../../src/agency/caller-ids-held.js';
import { campaignDialBlockers } from '../../../src/agency/campaign-dialability.js';
import { agencyCampaignRepository } from '../../../src/db/repositories/agency.repository.js';
import { AgencyReaper } from '../../../src/agency/reaper.js';
import { config } from '../../../src/config/index.js';
import { GOSSIP_DIAL_TIMEOUT_MS, setGossipClientForTests } from '../../../src/telephony/gossip/gossip-edge.js';
import { SharedCallerIdHolds, setCallerIdHolds } from '../../../src/telephony/caller-id-hold.js';
import { setGossipSync } from '../../../src/telephony/gossip/gossip-sync-seam.js';
import { insertAgencyContact } from '../agency/agency-factories.js';
import { getTestRedis } from '../../helpers/test-redis.js';
import {
  ACCOUNT, GOSSIP_E2E_ENV, NUMBER, TENANT, TRUNK, attemptOf, callRow, campaignRow, closeGossipDb, dialled, dials, gossipCampaign, hangups,
  EdgeMedia, initGossipDb, insertNumber, joinAgent, joinSoftphone, mediaOf, startGossipRig, waitFor, type GossipDial, type GossipRig, type Station,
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

const grantExtraAttempt = (contactId: string) => getTestPool().query(
  `UPDATE agency_contacts SET override_extra_attempts = 1, callback_source = 'inbound', callback_due_at = now() WHERE id = $1`, [contactId]);
const extraAttempt = async (contactId: string) => (await getTestPool().query(
  `SELECT c.override_extra_attempts AS left, c.callback_source, a.override_applied AS applied
     FROM agency_contacts c JOIN agency_call_attempts a ON a.contact_id = c.id WHERE c.id = $1`, [contactId])).rows[0];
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

  it('an edge that is full and says for how long: the contact waits that long, not the minute', async () => {
    refuse(rig.edge, { status: 503, code: 'capacity_exceeded' as never, retryAfterS: 180 });
    const { campaignId, contactId } = await campaign();
    await join(campaignId);
    const c = await waitFor('the contact back', async () => {
      const row = await contactRow(contactId);
      return row.state === 'pending' && (row.wait_s ?? 0) > 0 ? row : null;
    });
    expect(c.wait_s).toBeGreaterThan(170);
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

  it('a person at that bound with an extra attempt and a callback booked: the extra one is spent, the callback used up, and they stay due', async () => {
    rig.edge.fail({ ...DIAL, kind: 'invite_maybe_sent', times: Infinity });
    const { campaignId, contactId } = await campaign(1, { retry_policy: JSON.stringify({ failed: { max_attempts: 1, delay_minutes: 0 } }) });
    await grantExtraAttempt(contactId);
    await join(campaignId);
    expect(await settled(contactId)).toMatchObject({ state: 'pending', attempt_count: 1, our_fault_attempts: 0 });
    expect(await extraAttempt(contactId)).toEqual({ left: 0, callback_source: null, applied: ['extra_attempts'] });
  }, 60_000);
});

describe('what the supervisor is told', () => {
  it('its numbers wait for a line: held by the carrier, or on a trunk with all its calls up', async () => {
    const { campaignId, contactId } = await campaign();
    const row = (await agencyCampaignRepository.findById(campaignId))!;
    setCallerIdHolds(new SharedCallerIdHolds(null));
    const waiting = () => allCallerIdsWaiting(row, [NUMBER]);
    expect(await waiting()).toBe(false);
    await getTestPool().query(`UPDATE gossip_trunks SET config = jsonb_set(config, '{max_channels}', '1') WHERE id = $1`, [TRUNK]);
    expect(await waiting()).toBe(false);
    await getTestPool().query(
      `INSERT INTO agency_call_attempts (campaign_id, contact_id, tenant_id, account_id, attempt_number, state, caller_id, dialed_at)
       VALUES ($1, $2, $3, $4, 1, 'dialing', $5, now())`, [campaignId, contactId, TENANT, ACCOUNT, NUMBER]);
    expect(await waiting()).toBe(true);
    await getTestPool().query(`UPDATE gossip_trunks SET config = jsonb_set(config, '{max_channels}', '2') WHERE id = $1`, [TRUNK]);
    expect(await waiting()).toBe(false);
    const holds = new SharedCallerIdHolds(null);
    setCallerIdHolds(holds);
    await holds.hold('gossip', NUMBER, 60_000);
    expect(await waiting()).toBe(true);
    expect(await allCallerIdsWaiting({ telephony_provider: 'plivo' }, [NUMBER])).toBe(false);
  });

  it('start and resume are refused while every trunk of its numbers is off', async () => {
    const row = (await agencyCampaignRepository.findById((await campaign()).campaignId))!;
    expect(await campaignDialBlockers(row)).toEqual([]);
    await getTestPool().query('UPDATE gossip_trunks SET enabled = false WHERE id = $1', [TRUNK]);
    expect(await campaignDialBlockers(row)).toMatchObject([{ code: 'campaign_caller_ids_unavailable' }]);
    await getTestPool().query('UPDATE gossip_trunks SET enabled = true WHERE id = $1', [TRUNK]);
    expect(await campaignDialBlockers(row)).toEqual([]);
  });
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

  it('its restart spends an extra attempt too, when the campaign`s rule is used up', async () => {
    const { campaignId, contactId } = await campaign(1, { retry_policy: JSON.stringify({ failed: { max_attempts: 1, delay_minutes: 0 } }) });
    await grantExtraAttempt(contactId);
    await getTestPool().query(
      `INSERT INTO agency_call_attempts (campaign_id, contact_id, tenant_id, account_id, attempt_number, state, caller_id, dialed_at)
       VALUES ($1, $2, $3, $4, 1, 'dialing', '+918035550100', now())`, [campaignId, contactId, TENANT, ACCOUNT]);
    await getTestPool().query(`UPDATE agency_contacts SET state = 'in_flight' WHERE id = $1`, [contactId]);
    await new AgencyReaper({} as never).reapOnStartup();
    expect(await contactRow(contactId)).toMatchObject({ state: 'pending', attempt_count: 1, our_fault_attempts: 0 });
    expect(await extraAttempt(contactId)).toEqual({ left: 0, callback_source: null, applied: ['extra_attempts'] });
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

/** A refusal of the far side as the answer to a dial, with the call's own ending (GS12). */
const ending = (over: { code?: string; status?: string; reason: string | null; q850?: number; retryAfterS?: number }): Partial<Fault> => ({
  status: over.code === 'rate_limited' ? 429 : 502, code: (over.code ?? 'refused') as never,
  ...(over.retryAfterS ? { retryAfterS: over.retryAfterS } : {}),
  details: { call_id: newId('call'), call_status: over.status ?? 'failed', call_reason: over.reason, q850: over.q850 ?? null },
});
const LOGIN = ending({ code: 'auth_rejected', reason: 'auth_rejected' });
const REFUSED = ending({ reason: 'refused' });
const DEAD_ROUTE = ending({ reason: 'invalid_number', q850: 28 });
/** What a trunk sent the wrong number format says of every number: "no such number". */
const DEAD_NUMBER = ending({ reason: 'invalid_number', q850: 1 });
const BUSY = ending({ status: 'busy', reason: null, q850: 17 });
const DECLINED = ending({ status: 'canceled', reason: 'declined', q850: 21 });

/** The dials' answers in order, `times` each; a dial past them is taken and left ringing. */
const answersInOrder = (edge: FakeEdge, ...list: Array<[Partial<Fault>, number]>): void => {
  for (const [over, times] of list) edge.fail({ ...DIAL, kind: 'answer', times, ...over });
};
const seat = async (campaignId: string, n: number): Promise<void> => { for (let i = 0; i < n; i++) await join(campaignId); };
const paused = (campaignId: string, ms = 30_000) => waitFor('the campaign paused', async () => {
  const c = await campaignRow(campaignId);
  return c.status === 'paused' ? c : null;
}, ms);
const dialCount = (n: number, ms = 20_000) => waitFor(`${n} dials`, () => dials(rig.edge).length >= n, ms);
/** The waits of the contact and of the numbers over, as if the time had passed. */
async function dueNow(contactId: string, over: { ourFault?: number } = {}): Promise<void> {
  setCallerIdHolds(new SharedCallerIdHolds(getTestRedis()));
  const held = await getTestRedis().keys('*caller_id_hold:*');
  if (held.length > 0) await getTestRedis().del(...held);
  await getTestPool().query(
    `UPDATE agency_contacts SET next_attempt_at = now(), our_fault_attempts = COALESCE($2, our_fault_attempts) WHERE id = $1`,
    [contactId, over.ourFault ?? null]);
}
/** How long the campaign's number is still held, in ms (negative: it is not). */
const heldFor = (): Promise<number> => getTestRedis().pttl(`caller_id_hold:gossip:${NUMBER.slice(1)}`);
/** The calls dialled: the client may post one dial again under the same key. */
const callsDialled = (): number => new Set(dials(rig.edge).map((d) => d.client_ref)).size;
/** `n` numbers on the trunk, so that one at rest does not stop the dialling. */
async function numbers(n: number): Promise<string[]> {
  const more = Array.from({ length: n - 1 }, (_, i) => `+9180355502${String(i).padStart(2, '0')}`);
  for (const phone of more) await insertNumber(phone, TRUNK);
  return [NUMBER, ...more];
}
/** End every dial the edge takes from here as `over` says, until the rig stops. */
function endEachDial(over: Parameters<FakeEdge['end']>[1]): void {
  void (async () => {
    for (let n = 0; ; n++) await rig.edge.end((await dialled(rig, n)).edgeCallId, over);
  })().catch(() => undefined);
}
const contactsOf = async (campaignId: string) => (await getTestPool().query<{ attempt_count: number; our_fault_attempts: number }>(
  'SELECT attempt_count, our_fault_attempts FROM agency_contacts WHERE campaign_id = $1', [campaignId])).rows;

describe('what pauses the campaign: five people in a row the trunk, the edge or we could not dial', () => {
  it.each([
    ['an edge that never answers', () => { rig.edge.fail({ ...DIAL, kind: 'hang', times: Infinity }); }],
    ['a proxy that answers 502 for it', () => {
      const { gossip } = config.telephony;
      const fetch: typeof rig.edge.fetch = async (url, init) => (init?.method === 'POST' && /\/v1\/calls$/.test(String(url))
        ? new Response('<html>502 Bad Gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } })
        : rig.edge.fetch(url, init));
      setGossipClientForTests(new GossipClient({ baseUrl: gossip.baseUrl, token: gossip.token, dialTimeoutMs: GOSSIP_DIAL_TIMEOUT_MS, fetch }), gossip);
    }],
  ] as Array<[string, () => void]>)('%s: the first dials are the only ones, and the campaign is paused', async (_what, breakIt) => {
    breakIt();
    const { campaignId } = await campaign(40, { caller_ids: await numbers(8) });
    await seat(campaignId, 6);
    expect((await paused(campaignId, 80_000)).pause_reason).toBe('carrier_refusing_calls');
    await quiet(2_000);
    expect(callsDialled()).toBeLessThanOrEqual(10);
    // Of 40 people, only those a call may have reached are charged.
    const charged = (await contactsOf(campaignId)).filter((c) => c.attempt_count > 0).length;
    expect(charged).toBeGreaterThanOrEqual(5);
    expect(charged).toBeLessThanOrEqual(10);
  }, 100_000);

  it.each([['transport_error'], ['media_not_acceptable']])('%s by a hangup callback', async (reason) => {
    const { campaignId } = await campaign(12);
    await join(campaignId);
    endEachDial({ status: 'failed', reason: reason as never, ended_by: 'system' });
    await paused(campaignId);
    expect(dials(rig.edge)).toHaveLength(5);
  }, 60_000);

  it('the call request that the trunk did not answer', async () => {
    refuse(rig.edge, { status: 504, code: 'not_sent' as never, details: { call_id: newId('call') } });
    const { campaignId } = await campaign(12, { caller_ids: await numbers(8) });
    await join(campaignId);
    await paused(campaignId);
    expect(callsDialled()).toBe(5);
  }, 60_000);

  it('the same person again and again is one, until the tenth dial', async () => {
    refuse(rig.edge, LOGIN);
    const { campaignId, contactId } = await campaign(1);
    await join(campaignId);
    for (let n = 1; n <= 9; n++) {
      await dialCount(n);
      await waitFor('the contact back', async () => (await contactRow(contactId)).state === 'pending');
      if (n < 9) await dueNow(contactId, { ourFault: 0 });
    }
    await quiet(500);
    expect((await campaignRow(campaignId)).status).toBe('running');
    await dueNow(contactId, { ourFault: 0 });
    await paused(campaignId);
    expect(dials(rig.edge)).toHaveLength(10);
  }, 60_000);

  it.each([
    ['refused', REFUSED], ['a number it has no route for', DEAD_ROUTE], ['a dead number', DEAD_NUMBER],
  ])('%s does not break the row, and does not count in it', async (_what, between) => {
    answersInOrder(rig.edge, [LOGIN, 4], [between, 2], [LOGIN, 1]);
    const { campaignId } = await campaign(12);
    await join(campaignId);
    await dialCount(6);
    expect((await campaignRow(campaignId)).status).toBe('running');
    await paused(campaignId);
    expect(dials(rig.edge)).toHaveLength(7);
  }, 60_000);

  it.each([
    ['a busy phone', BUSY], ['a person who declined', DECLINED],
  ])('%s breaks the row: the trunk works', async (_what, between) => {
    answersInOrder(rig.edge, [LOGIN, 4], [between, 1], [LOGIN, 4]);
    const { campaignId } = await campaign(14);
    await join(campaignId);
    await dialCount(10);
    expect((await campaignRow(campaignId)).status).toBe('running');
  }, 60_000);
});

describe('a trunk that refuses everybody', () => {
  it.each([
    ['403', REFUSED], ['484', DEAD_ROUTE],
  ])('%s to every dial: ten people are charged, and the campaign is paused', async (_code, answer) => {
    refuse(rig.edge, answer);
    const { campaignId } = await campaign(30);
    await join(campaignId);
    expect((await paused(campaignId)).pause_reason).toBe('carrier_refusing_calls');
    await quiet(1_000);
    expect(dials(rig.edge)).toHaveLength(10);
    expect((await contactsOf(campaignId)).filter((c) => c.attempt_count === 1)).toHaveLength(10);
  }, 60_000);

  it('404 to every dial, a wrong number format: ten people are marked invalid, not the whole list, and the campaign is paused', async () => {
    refuse(rig.edge, DEAD_NUMBER);
    const { campaignId } = await campaign(30);
    await join(campaignId);
    expect((await paused(campaignId)).pause_reason).toBe('carrier_refusing_calls');
    await quiet(1_000);
    expect(dials(rig.edge)).toHaveLength(10);
    const { rows } = await getTestPool().query(`SELECT 1 FROM agency_contacts WHERE campaign_id = $1 AND suppressed_reason = 'invalid'`, [campaignId]);
    expect(rows).toHaveLength(10);
  }, 60_000);

  it('a working end among them starts the ten again', async () => {
    answersInOrder(rig.edge, [REFUSED, 9], [BUSY, 1], [REFUSED, 9]);
    const { campaignId } = await campaign(30);
    await join(campaignId);
    await dialCount(20, 40_000);
    expect((await campaignRow(campaignId)).status).toBe('running');
  }, 90_000);
});

describe('a full trunk is waited for', () => {
  it('told by a hangup after the trunk was trying: the number rests, and nobody else is dialled', async () => {
    const { campaignId, contactId } = await campaign(12);
    await join(campaignId);
    endEachDial({ status: 'failed', reason: 'carrier_congestion', sip_status: 503, ended_by: 'remote' });
    expect(await settled(contactId)).toMatchObject({ state: 'pending', attempt_count: 0, our_fault_attempts: 1 });
    expect(await heldFor()).toBeGreaterThan(5_000);
    await quiet(5_000);
    expect(dials(rig.edge)).toHaveLength(1);
    expect((await campaignRow(campaignId)).status).toBe('running');
  }, 60_000);

  it.each([
    ['503 with no wait', ending({ reason: 'carrier_congestion' })],
    ['503 with a wait', ending({ code: 'rate_limited', reason: 'carrier_congestion', retryAfterS: 30 })],
  ])('told as the answer to six dials at once, %s: six dials, no pause', async (_what, answer) => {
    refuse(rig.edge, answer);
    const { campaignId } = await campaign(20);
    await seat(campaignId, 6);
    await dialCount(1);
    await quiet(5_000);
    expect(dials(rig.edge).length).toBeLessThanOrEqual(6);
    expect((await campaignRow(campaignId)).status).toBe('running');
    expect((await contactsOf(campaignId)).every((c) => c.attempt_count === 0)).toBe(true);
  }, 60_000);

  it('three such ends cost the person nothing; the fourth is an attempt under the `failed` rule, and does not retire them', async () => {
    refuse(rig.edge, ending({ reason: 'carrier_congestion' }));
    const { campaignId, contactId } = await campaign(1, { retry_policy: JSON.stringify({ failed: { max_attempts: 2, delay_minutes: 90 } }) });
    await join(campaignId);
    for (let n = 1; n <= 3; n++) {
      await dialCount(n);
      const c = await waitFor('the contact back', async () => {
        const row = await contactRow(contactId);
        return row.our_fault_attempts === n && row.state !== 'in_flight' ? row : null;
      });
      expect(c).toMatchObject({ state: 'pending', attempt_count: 0 });
      await dueNow(contactId);
    }
    await dialCount(4);
    const c = await waitFor('the contact charged', async () => {
      const row = await contactRow(contactId);
      return row.attempt_count > 0 && row.state !== 'in_flight' ? row : null;
    });
    expect(c).toMatchObject({ state: 'pending', attempt_count: 1, our_fault_attempts: 3 });
    expect(c.wait_s).toBeGreaterThan(85 * 60);
    await dueNow(contactId);
    await waitFor('the rule`s last attempt', async () => (await contactRow(contactId)).state === 'exhausted');
    expect(dials(rig.edge)).toHaveLength(5);
  }, 60_000);

  it('told after the phone rang: an attempt, and the number rests all the same', async () => {
    const { campaignId, contactId } = await campaign();
    await join(campaignId);
    const { edgeCallId, callId } = await dialled(rig);
    rig.bridge.getSession(callId)!.status = 'ringing';
    await rig.edge.end(edgeCallId, { status: 'failed', reason: 'carrier_congestion', sip_status: 503, ended_by: 'remote' });
    expect(await settled(contactId)).toMatchObject({ attempt_count: 1, our_fault_attempts: 0 });
    expect(await heldFor()).toBeGreaterThan(5_000);
  }, 60_000);
});

describe('no clear answer rests the number', () => {
  it('for a minute, with the person charged', async () => {
    rig.edge.fail({ ...DIAL, kind: 'lose_response', times: Infinity });
    const { campaignId, contactId } = await campaign(6);
    await join(campaignId);
    expect(await settled(contactId)).toMatchObject({ state: 'pending', attempt_count: 1 });
    expect(await heldFor()).toBeGreaterThan(50_000);
    expect(await heldFor()).toBeLessThanOrEqual(60_000);
    await quiet(3_000);
    expect(callsDialled()).toBe(1);
  }, 60_000);

  it('not when a callback had named the call: it is placed', async () => {
    rig.edge.fail({ ...DIAL, kind: 'lose_response', times: Infinity });
    const { campaignId } = await campaign();
    await join(campaignId);
    await waitFor('the call at the edge', () => rig.edge.callIds.length === 1);
    const { client_ref: callId } = dials(rig.edge)[0] as GossipDial;
    await rig.edge.answer(rig.edge.callIds[0]!);
    await waitFor('the call kept', () => rig.bridge.getSession(callId)?.providerCallId === rig.edge.callIds[0], 20_000);
    expect(await heldFor()).toBeLessThan(0);
  }, 60_000);
});

describe('a number the trunk may not dial', () => {
  it.each([
    ['number_not_dialable_on_trunk', { status: 400, code: 'invalid_request' as never, details: { field: 'to', problem: 'number_not_dialable_on_trunk' } }],
    ['destination_not_allowed', { status: 403, code: 'destination_not_allowed' as never }],
  ])('%s: three tries, then stopped, and one such person pauses nothing', async (_what, answer) => {
    refuse(rig.edge, answer);
    const { campaignId, contactId } = await campaign(1);
    await join(campaignId);
    for (let n = 1; n <= 3; n++) {
      await dialCount(n);
      const c = await waitFor('the contact settled', async () => {
        const row = await contactRow(contactId);
        return row.our_fault_attempts === n && row.state !== 'in_flight' ? row : null;
      });
      expect(c).toMatchObject({ state: n < 3 ? 'pending' : 'exhausted', attempt_count: 0 });
      if (n < 3) {
        expect(c.wait_s).toBeGreaterThan(200);
        await dueNow(contactId);
      }
    }
    await quiet(1_000);
    expect(dials(rig.edge)).toHaveLength(3);
    expect(await campaignRow(campaignId)).toMatchObject({ pause_reason: null });
  }, 60_000);

  it('five people it may not dial: paused, and the fifth is on the ledger too', async () => {
    refuse(rig.edge, { status: 403, code: 'destination_not_allowed' as never });
    const { campaignId } = await campaign(12);
    await join(campaignId);
    await paused(campaignId);
    await quiet(500);
    expect(dials(rig.edge)).toHaveLength(5);
    expect((await contactsOf(campaignId)).filter((c) => c.our_fault_attempts === 1)).toHaveLength(5);
  }, 60_000);
});

describe('the edge loses a call somebody answered', () => {
  it('before the media came up: an abandoned call, charged, and not dialled again at once', async () => {
    const { campaignId, contactId } = await campaign();
    await join(campaignId);
    const { edgeCallId, callId } = await dialled(rig);
    await rig.edge.answer(edgeCallId);
    await waitFor('the answer', () => rig.bridge.getSession(callId)?.answeredAt != null);
    rig.edge.restart();
    expect(await rig.edge.sendEdgeStarted()).toBe(200);
    const c = await settled(contactId);
    expect(c).toMatchObject({ state: 'pending', attempt_count: 1, our_fault_attempts: 0, last_outcome: 'abandoned' });
    expect(c.wait_s).toBeGreaterThan(4 * 60);
    await quiet(4_000);
    expect(dials(rig.edge)).toHaveLength(1);
  }, 60_000);
});

/** Every wait of the campaign's people and numbers is over at once, for as long as the test runs. */
function keepDue(campaignId: string): void {
  hurrying = true;
  void (async () => {
    while (hurrying) {
      setCallerIdHolds(new SharedCallerIdHolds(getTestRedis()));
      const held = await getTestRedis().keys('*caller_id_hold:*');
      if (held.length > 0) await getTestRedis().del(...held);
      await getTestPool().query(
        `UPDATE agency_contacts SET next_attempt_at = now() WHERE campaign_id = $1 AND state = 'pending' AND next_attempt_at > now()`, [campaignId]);
      await quiet(100);
    }
  })().catch(() => undefined);
}
let hurrying = false;
afterEach(() => { hurrying = false; });
/** The cause the audit row of the pause carries. */
const pauseCause = (campaignId: string) => waitFor('the audit row', async () => (await getTestPool().query<{ cause: string | null }>(
  `SELECT event_data->>'cause' AS cause FROM audit_logs WHERE event_type = 'agency_campaign.auto_paused' AND event_data->>'campaign_id' = $1`,
  [campaignId])).rows[0]?.cause ?? null);
/** A supervisor's Pause or Resume, by the route. */
async function press(campaignId: string, what: 'pause' | 'resume'): Promise<void> {
  const res = await callCore({ method: 'POST', path: `/agency-campaigns/${campaignId}/${what}`, tenantId: TENANT, accountId: ACCOUNT });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}
const TOKEN: Partial<Fault> = { status: 401, code: 'unauthorized' as never };
const FULL = ending({ reason: 'carrier_congestion' });

describe('a list too short for the people runs into the dials', () => {
  it.each([
    ['its login refused, 4 people', 4, LOGIN, 10, 'trunk_fault'],
    ['our token refused, 3 people', 3, TOKEN, 10, 'trunk_fault'],
    ['403 to everybody, 9 people', 9, REFUSED, 15, 'trunk_refused'],
    ['503 to everybody, 12 people', 12, FULL, 30, 'trunk_busy'],
    ['503 to everybody, 25 people', 25, FULL, 20, 'trunk_busy'],
    ['429 that names no call, 25 people', 25, { status: 429, code: 'rate_limited' as never } as Partial<Fault>, 20, 'trunk_busy'],
  ])('%s: paused, with people left to call', async (_what, people, answer, count, cause) => {
    refuse(rig.edge, answer);
    const { campaignId } = await campaign(people);
    await join(campaignId);
    keepDue(campaignId);
    expect((await paused(campaignId, 90_000)).pause_reason).toBe('carrier_refusing_calls');
    await quiet(500);
    expect(callsDialled()).toBe(count);
    expect(await pauseCause(campaignId)).toBe(cause);
    const { rows } = await getTestPool().query(`SELECT 1 FROM agency_contacts WHERE campaign_id = $1 AND state = 'pending'`, [campaignId]);
    expect(rows.length).toBeGreaterThan(0);
  }, 120_000);

  it.each([['draining'], ['capacity_exceeded']])('the edge itself is %s: 32 dials and no pause', async (code) => {
    refuse(rig.edge, { status: 503, code: code as never });
    const { campaignId } = await campaign(25);
    await join(campaignId);
    keepDue(campaignId);
    await dialCount(32, 90_000);
    await quiet(500);
    expect((await campaignRow(campaignId)).status).toBe('running');
  }, 120_000);
});

describe('a failed end that says no more', () => {
  it.each([
    ['internal_error', { status: 'failed', reason: 'internal_error', ended_by: 'system' }],
    ['no reason', { status: 'failed', reason: null, sip_status: 488, ended_by: 'remote' }],
  ])('%s, by a hangup: ten people, and the campaign is paused', async (_what, over) => {
    const { campaignId } = await campaign(20);
    await join(campaignId);
    endEachDial(over as never);
    await paused(campaignId);
    expect(dials(rig.edge)).toHaveLength(10);
    expect(await pauseCause(campaignId)).toBe('trunk_refused');
  }, 60_000);

  it('a busy trunk told after the phone rang counts as busy, not as refused', async () => {
    const { campaignId } = await campaign(20);
    await join(campaignId);
    void (async () => {
      for (let n = 0; ; n++) {
        const { edgeCallId, callId } = await dialled(rig, n);
        rig.bridge.getSession(callId)!.status = 'ringing';
        await rig.edge.end(edgeCallId, { status: 'failed', reason: 'carrier_congestion', sip_status: 503, ended_by: 'remote' });
      }
    })().catch(() => undefined);
    keepDue(campaignId);
    await dialCount(12, 40_000);
    expect((await campaignRow(campaignId)).status).toBe('running');
    await press(campaignId, 'pause');
    await waitFor('the last call ended', () => rig.bridge.getActiveCount() === 0);
  }, 60_000);
});

describe('a pause and a resume', () => {
  it('calls that end while the campaign is paused are not counted', async () => {
    const { campaignId } = await campaign(14);
    await seat(campaignId, 4);
    await waitFor('four calls out', () => rig.edge.callIds.length === 4);
    for (let n = 0; n < 4; n++) await dialled(rig, n);
    await press(campaignId, 'pause');
    for (const id of [...rig.edge.callIds]) await rig.edge.end(id, { status: 'failed', reason: 'auth_rejected', sip_status: 401, ended_by: 'remote' });
    await waitFor('all four settled', async () => (await contactsOf(campaignId)).filter((c) => c.our_fault_attempts === 1).length === 4);
    await quiet(500);
    expect(await getTestRedis().keys('*agency:trunk-*')).toEqual([]);
  }, 60_000);

  it('a resume starts with clear rows', async () => {
    answersInOrder(rig.edge, [LOGIN, 4]);
    const { campaignId } = await campaign(20);
    await join(campaignId);
    await waitFor('the fifth call out', () => rig.edge.callIds.length === 1, 20_000);
    await press(campaignId, 'pause');
    await rig.edge.end(rig.edge.callIds[0]!, { status: 'failed', reason: 'auth_rejected', sip_status: 401, ended_by: 'remote' });
    await waitFor('it settled', async () => (await contactsOf(campaignId)).filter((c) => c.our_fault_attempts === 1).length === 5);
    answersInOrder(rig.edge, [LOGIN, 4]);
    await press(campaignId, 'resume');
    await waitFor('the tenth call out', () => rig.edge.callIds.length === 2, 20_000);
    expect((await campaignRow(campaignId)).status).toBe('running');
  }, 60_000);
});

/** What the edge does when the media socket is refused at the answer. */
const NO_STREAM = { status: 'completed', reason: 'stream_unavailable', ended_by: 'system' } as const;
/** The edge signs with a secret this server does not have. */
const STRANGER = 'a-callback-secret-this-server-lacks-0123';
const attemptRows = async (campaignId: string) => (await getTestPool().query<{ outcome: string | null; answered_at: Date | null; bridged_at: Date | null; abandon_reason: string | null }>(
  'SELECT outcome, answered_at, bridged_at, abandon_reason FROM agency_call_attempts WHERE campaign_id = $1 ORDER BY created_at', [campaignId])).rows;

describe('people who picked up and never got our audio', () => {
  /** The call's ring deadline, now: what we learn when no callback of the edge is accepted. */
  async function deadline(callId: string): Promise<void> {
    const adapter = await rig.bridge.carrierCallbackAdapter(callId, 'gossip');
    await (rig.bridge as unknown as { ringDeadlinePassed(id: string, a: unknown): Promise<void> }).ringDeadlinePassed(callId, adapter);
  }

  it('an edge whose signature we refuse: abandoned calls, not `no_answer`, and the fifth pauses the campaign', async () => {
    (rig.edge as unknown as { secrets: string[] }).secrets = [STRANGER];
    const { campaignId } = await campaign(12);
    await join(campaignId);
    for (let n = 0; n < 5; n++) {
      const call = await dialled(rig, n);
      await rig.edge.answer(call.edgeCallId);
      const media = new EdgeMedia(rig.origin, call.dial.stream_url, call.edgeCallId, { consumer: GOSSIP_E2E_ENV.GOSSIP_CONSUMER!, secrets: [STRANGER] });
      await expect(media.connect()).rejects.toMatchObject({ status: 401 });
      await rig.edge.end(call.edgeCallId, NO_STREAM);
      // Nothing it says without our secret does anything.
      expect(rig.bridge.getSession(call.callId)).toMatchObject({ answeredAt: null, endHandled: false });
      expect((await campaignRow(campaignId)).status).toBe('running');
      await deadline(call.callId);
      expect(await callRow(call.callId)).toMatchObject({ status: 'completed', outcome: 'edge_lost' });
      expect((await callRow(call.callId))!.answered_at).not.toBeNull();
    }
    expect(rig.answers.map((a) => a.status)).toEqual(Array(15).fill(401));
    await paused(campaignId);
    expect(await pauseCause(campaignId)).toBe('trunk_fault');
    const rows = await attemptRows(campaignId);
    expect(rows).toHaveLength(5);
    for (const row of rows) expect(row).toMatchObject({ outcome: 'abandoned', answered_at: expect.any(Date), abandon_reason: 'unattributed' });
    expect((await contactsOf(campaignId)).filter((c) => c.attempt_count === 1)).toHaveLength(5);
  }, 60_000);

  it.each([
    ['answer and hangup callbacks accepted, only the media socket refused', true],
    ['the hangup callback alone', false],
  ])('%s: the answers do not hide it, and the fifth pauses the campaign', async (_how, answers) => {
    const { campaignId } = await campaign(12);
    await join(campaignId);
    for (let n = 0; n < 5; n++) {
      const { dial, edgeCallId, callId } = await dialled(rig, n);
      if (answers) await rig.edge.answer(edgeCallId);
      if (answers) await rig.edge.end(edgeCallId, NO_STREAM);
      else {
        const status = await rig.edge.deliver({
          event: 'hangup', event_id: newId('evt'), sequence: 3, call_id: edgeCallId, consumer: rig.edge.consumer, direction: 'outbound',
          occurred_at: new Date().toISOString(), client_ref: callId, to: dial.to, from: dial.from, trunk_id: TRUNK, sip_call_id: 'sip-1', ...NO_STREAM, sip_status: 200, q850: null, answered: true,
          duration_s: 0, ring_ms: 0, talk_ms: 0, recording_pending: false, timings: { created_at: null, ringing_at: null, answered_at: null, ended_at: null },
        } as never);
        expect(status).toBeLessThan(300);
      }
      await waitFor('it ended', () => rig.bridge.getSession(callId) === undefined);
      expect(await callRow(callId)).toMatchObject({ status: 'completed', outcome: 'edge_lost' });
    }
    await paused(campaignId);
    expect(await pauseCause(campaignId)).toBe('trunk_fault');
    expect((await attemptRows(campaignId)).map((r) => r.outcome)).toEqual(Array(5).fill('abandoned'));
  }, 60_000);

  it('a customer put through starts the row again', async () => {
    const { campaignId } = await campaign(20);
    await join(campaignId);
    for (let n = 0; n < 9; n++) {
      const call = await dialled(rig, n);
      await rig.edge.answer(call.edgeCallId);
      if (n === 4) {
        await mediaOf(rig, call).connect();
        await waitFor('put through', () => (rig.bridge.getSession(call.callId) as unknown as { bridgeAnnounced: boolean } | undefined)?.bridgeAnnounced === true);
      }
      await rig.edge.end(call.edgeCallId, n === 4 ? { status: 'completed', ended_by: 'remote' } : NO_STREAM);
    }
    await dialCount(10);
    expect((await campaignRow(campaignId)).status).toBe('running');
  }, 60_000);
});

describe('a conversation from before the trunk broke', () => {
  it('its end starts nothing again: the fifth person still pauses the campaign', async () => {
    const { campaignId } = await campaign(20);
    await join(campaignId);
    const call = await dialled(rig);
    const { edgeCallId, callId } = call;
    await rig.edge.answer(edgeCallId);
    await mediaOf(rig, call).connect();
    await waitFor('the customer put through', async () => (await attemptRows(campaignId))[0]?.bridged_at != null);
    await quiet(300);
    answersInOrder(rig.edge, [LOGIN, 4]);
    await join(campaignId);
    // Four are refused, and the next call is out.
    await waitFor('the next call out', () => rig.edge.callIds.length === 2, 20_000);
    refuse(rig.edge, { status: 503, code: 'draining' as never });
    await rig.edge.end(edgeCallId, { status: 'completed', reason: null, ended_by: 'remote' });
    await waitFor('it ended', () => rig.bridge.getSession(callId) === undefined);
    await quiet(300);
    await rig.edge.end(rig.edge.callIds[1]!, { status: 'failed', reason: 'auth_rejected', sip_status: 401, ended_by: 'remote' });
    await paused(campaignId);
    expect(await pauseCause(campaignId)).toBe('trunk_fault');
  }, 60_000);
});
