import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * My calls for agents (`docs/call-log.md` §12, CL61–CL65), on real Postgres through the real app:
 *
 *  - the outcome filter (CL61): offered on one chosen campaign by My customers' rule (AV8), the
 *    call's own saved outcome on every type, and refused 400 (never ignored) without a campaign,
 *    under To follow up, on a campaign without it, with a code it does not allow;
 *  - Play (CL62): `can_play` by each call's OWN campaign's "Playing recordings", and the agent's
 *    recording route refusing every call the hint hides;
 *  - a customer's calls (CL64): `contact_id` only for one of the agent's own customers in My
 *    customers (one 404 for any other), the calls tied to that contact of every type, and who
 *    the list is for, masked as the campaign says (AV3).
 */

const mocks = vi.hoisted(() => {
  process.env['SUPER_ADMIN_JWT_SECRET'] = 'my-calls-filters-secret-0123456789ab';
  return { verifyIdToken: vi.fn() };
});
vi.mock('../../../src/auth/firebase.js', () => ({ initFirebase: vi.fn(), verifyIdToken: mocks.verifyIdToken }));
// The carrier fetch is the proxy's own (tested in its suites): a call that passed every gate answers 200.
vi.mock('../../../src/utils/recording-proxy.js', () => ({
  proxyCallRecording: vi.fn(async (_call: unknown, _req: unknown, reply: { code: (n: number) => { send: (b: string) => unknown } }) =>
    reply.code(200).send('RECORDING-BYTES')),
}));

import { randomUUID } from 'node:crypto';
import { getTestPool, truncateAll } from '../../../../../packages/db/test/helpers/test-db.js';
import { call, drainAudits, seedFloor, startLoadApp, stopLoadApp, verifyTestToken, type Actor, type LoadApp, type TenantFloor } from '../load/load-harness.js';
import { insertInboundCall } from '../../helpers/call-log-seed.js';
import { getFeatureFlagService } from '../../../src/feature-flags/index.js';
import { accountSettingsRepository } from '@magick-agency/db/repositories/account-settings.repository';
import { AGENCY_MY_CALLS_FILTER_MESSAGES as M } from '@magick-agency/contracts/api/agency/call-log';

let loaded: LoadApp;
let floor: TenantFloor;
let other: TenantFloor;
const pool = () => getTestPool();
const q = (sql: string, values: unknown[] = []) => pool().query(sql, values);

const A = () => floor.agents[0]!;
const B = () => floor.agents[1]!;
/** ONE masks numbers, lets agents play their own calls and filter by two outcomes; TWO shows numbers and plays nothing; THREE: A is not on it. */
const ONE = () => floor.campaigns[0]!;
const TWO = () => floor.campaigns[1]!;
const THREE = () => floor.campaigns[2]!;
const ASHA = '+919700004821';
const HOUR = 3_600_000;
const id = new Map<string, string>();
const label = (rowId: string) => [...id.entries()].find(([, v]) => v === rowId)?.[0] ?? rowId;

interface Row { type: string; id: string; can_play?: boolean; disposition_code: string | null; [key: string]: unknown }
interface Page { rows: Row[]; outcome_filter?: unknown; contact?: Record<string, unknown>; callbacks_due?: Array<{ contact_id: string }>; [key: string]: unknown }

const get = async (path: string, actor: Actor = A(), status = 200, f = floor) => {
  const res = await call(loaded.app, 'GET', path, actor, f);
  expect(res.statusCode, `${path}: ${res.body}`).toBe(status);
  return res;
};
const page = async (query: string, actor: Actor = A()) => (await get(`/proxy/agency/my-calls${query}`, actor)).json<Page>();
const labels = (p: Page) => p.rows.map((r) => label(r.id)).sort();
const refusal = async (query: string, status = 400) => (await get(`/proxy/agency/my-calls${query}`, A(), status)).json<Record<string, unknown>>();

async function insert(table: string, cols: Record<string, unknown>): Promise<string> {
  const rowId = (cols['id'] as string | undefined) ?? randomUUID();
  const row = { id: rowId, ...cols };
  const keys = Object.keys(row);
  await q(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row));
  return rowId;
}

async function setVisibility(campaignId: string, v: Record<string, unknown>, extra: Record<string, unknown> = {}): Promise<void> {
  const sets = Object.keys(extra).map((k, i) => `${k} = $${i + 3}`);
  await q(`UPDATE agency_campaigns SET agent_visibility = $2::jsonb${sets.length ? `, ${sets.join(', ')}` : ''} WHERE id = $1`,
    [campaignId, JSON.stringify(v), ...Object.values(extra)]);
}

async function allowRecording(on: boolean): Promise<void> {
  await q(
    `INSERT INTO account_settings (tenant_id, account_id, allow_recording) VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, account_id) DO UPDATE SET allow_recording = EXCLUDED.allow_recording`,
    [floor.tenant, floor.account, on]);
  accountSettingsRepository.invalidate(floor.tenant, floor.account);
}

const ONE_VISIBILITY = { recordings: 'own', outcome_filter: true, outcome_filter_codes: ['callback', 'interested'] };

beforeAll(async () => {
  mocks.verifyIdToken.mockImplementation(verifyTestToken);
  loaded = await startLoadApp();
  await truncateAll();
  [floor, other] = (await seedFloor({ tenants: 2, agentsPerTenant: 2, supervisorsPerTenant: 1, campaignsPerTenant: 3, campaignStatus: 'running' })) as [TenantFloor, TenantFloor];
  for (const f of [floor, other]) {
    await q(`INSERT INTO feature_flag_overrides (flag_key, scope_type, tenant_id, value) VALUES ('agency_contact_assignment_enabled', 'tenant', $1, 'true'::jsonb)`, [f.tenant]);
    await getFeatureFlagService().invalidate({ tenantId: f.tenant });
  }
  // A on ONE and TWO; B on ONE. Nobody on THREE.
  for (const [campaign, agent] of [[ONE(), A()], [TWO(), A()], [ONE(), B()]] as const) {
    await q('INSERT INTO agency_campaign_agents (tenant_id, account_id, campaign_id, user_id) VALUES ($1, $2, $3, $4)', [floor.tenant, floor.account, campaign, agent.id]);
  }
  await q(`UPDATE agency_campaigns SET name = 'Diwali EMI Collections' WHERE id = $1`, [ONE()]);
  await q(`UPDATE agency_campaigns SET name = 'Gold Loan Renewals' WHERE id = $1`, [TWO()]);

  const t = (h: number) => new Date(Date.now() - h * HOUR);
  const contact = (label: string, campaign: string, phone: string, name: string, assignee: Actor | null, f = floor) => insert('agency_contacts', {
    campaign_id: campaign, tenant_id: f.tenant, account_id: f.account, phone_e164: phone, context: JSON.stringify({ name }),
    state: 'completed', assigned_user_id: assignee?.id ?? null, assigned_at: assignee ? new Date() : null,
  }).then((cid) => { id.set(label, cid); return cid; });
  const session = (agent: Actor, campaign: string | null) => insert('agency_agent_sessions', {
    tenant_id: floor.tenant, account_id: floor.account, campaign_id: campaign, agent_user_id: agent.id, state: 'offline',
    kind: campaign ? 'campaign' : 'softphone', joined_at: t(48), left_at: t(1),
  });
  const leg = (campaign: string | null, o: Record<string, unknown> = {}) => insert('agency_calls', {
    tenant_id: floor.tenant, account_id: floor.account, caller_id: '+919000000001', destination_phone: ASHA,
    campaign_id: campaign, recording_requested: true, recording_url: 'https://recordings.example.com/r.mp3', ...o,
  });
  const tries = new Map<string, number>();
  // A call with an outcome was put through (bridged, recorded); one without rang out: a leg was
  // placed, with no recording, unless `placed` is false (no leg at all).
  const attempt = async (
    label: string, campaign: string, contactId: string, sessionId: string, at: Date, code: string | null, placed = true,
    legOver: Record<string, unknown> = {},
  ) => {
    tries.set(contactId, (tries.get(contactId) ?? 0) + 1);
    id.set(label, await insert('agency_call_attempts', {
      campaign_id: campaign, contact_id: contactId, tenant_id: floor.tenant, account_id: floor.account, attempt_number: tries.get(contactId),
      caller_id: '+919000000001', reserved_agent_id: sessionId, state: 'ended', outcome: code ? 'connected' : 'no_answer',
      disposition_code: code, notes: code ? `note ${label}` : null, dialed_at: at, ended_at: new Date(at.getTime() + 60_000),
      bridged_at: code ? new Date(at.getTime() + 5_000) : null, created_at: at,
      webrtc_call_id: placed ? await leg(campaign, code ? legOver : { recording_requested: false, recording_url: null }) : null,
    }));
  };
  const manual = async (label: string, sessionId: string, campaign: string | null, contactId: string | null, at: Date, code: string | null, recorded: boolean) => {
    const callId = randomUUID();
    const media = await leg(null, { origin: 'manual', manual_call_id: callId });
    id.set(label, await insert('agency_manual_calls', {
      id: callId, tenant_id: floor.tenant, account_id: floor.account, session_id: sessionId, agent_user_id: A().id, campaign_id: campaign,
      contact_id: contactId, destination_e164: ASHA, caller_id: '+919000000002', state: 'ended', outcome: 'connected',
      disposition_code: code, disposition_source: code ? (campaign ? 'campaign' : 'softphone') : null, dialed_at: at, bridged_at: at,
      ended_at: new Date(at.getTime() + 60_000), settled_at: new Date(at.getTime() + 60_000), created_at: at,
      recording_requested: recorded, webrtc_call_id: media,
    }));
  };

  const asha = await contact('asha', ONE(), ASHA, 'Asha Rao', A());
  const vikram = await contact('vikram', ONE(), '+919700002210', 'Vikram Patil', B());
  const harpreet = await contact('harpreet', TWO(), '+919600000001', 'Harpreet Singh', A());
  await contact('neha', THREE(), '+919600000002', 'Neha Joshi', A());
  await contact('numbered', ONE(), '+919700009999', '+91 97000 09999', A());
  await contact('elsewhere', other.campaigns[0]!, '+919600000003', 'Other Tenant', other.agents[0]!, other);
  // A's customer in a SECOND account of the same tenant, on a campaign A is staffed on there.
  const account2 = await insert('accounts', { tenant_id: floor.tenant, name: 'Second account', slug: `second-${randomUUID().slice(0, 8)}`, settings: '{}', status: 'active' });
  const campaign2 = await insert('agency_campaigns', {
    tenant_id: floor.tenant, account_id: account2, name: 'Second account campaign', caller_ids: ['+919000000001'], status: 'running',
  });
  await q('INSERT INTO agency_campaign_agents (tenant_id, account_id, campaign_id, user_id) VALUES ($1, $2, $3, $4)', [floor.tenant, account2, campaign2, A().id]);
  await contact('second-account', campaign2, '+919600000004', 'Second Account', A(), { ...floor, account: account2 });

  const [aOne, aTwo, bOne, aSoft] = [await session(A(), ONE()), await session(A(), TWO()), await session(B(), ONE()), await session(A(), null)];
  await attempt('d-asha-interested', ONE(), asha, aOne, t(10), 'interested');
  await attempt('d-asha-callback', ONE(), asha, aOne, t(9), 'callback');
  await attempt('d-asha-unplaced', ONE(), asha, aOne, t(8), null, false);
  await attempt('d-asha-rang-out', ONE(), asha, aOne, t(7.5), null);
  // Put through, but its leg did not ask for a recording (a stale URL on the row): never played (RC1).
  await attempt('d-asha-unrequested', ONE(), asha, aOne, t(7.2), 'not_interested', true, { recording_requested: false });
  await attempt('d-harpreet', TWO(), harpreet, aTwo, t(7), 'interested');
  await attempt('d-vikram-b', ONE(), vikram, bOne, t(6), 'interested');
  await manual('s-asha-recorded', aSoft, ONE(), asha, t(5), 'interested', true);
  await manual('s-asha-unrecorded', aSoft, ONE(), asha, t(4.5), 'not_interested', false);
  await manual('s-untagged', aSoft, null, null, t(4), null, true);
  // Filed under TWO (shows numbers) to Asha, a contact of ONE (hides them): masked by ONE (AV3).
  await manual('s-two-asha', aSoft, TWO(), asha, t(3.5), null, false);
  const inbound = async (label: string, o: { answeredBy?: Actor; code?: string; followUp?: boolean; recorded?: boolean }) => {
    const callId = await insertInboundCall(label, {
      tenantId: floor.tenant, accountId: floor.account, campaign: ONE(), matched: asha, from: ASHA, to: '+919000000009', arrived: t(3),
      outcome: o.answeredBy ? 'answered' : 'abandoned_in_queue', endedAfter: 90,
      ...(o.answeredBy ? { answeredBy: o.answeredBy.id, bridgedAfter: 10, talk: 80 } : {}),
      ...(o.code ? { code: o.code } : {}),
      ...(o.followUp ? { followUp: { status: 'open' as const, reason: 'abandoned_in_queue', assignee: A().id } } : {}),
    });
    if (o.answeredBy) {
      const media = await leg(null, { origin: 'inbound', inbound_call_id: callId });
      await q('UPDATE agency_inbound_calls SET webrtc_call_id = $2, recording_requested = $3 WHERE id = $1', [callId, media, o.recorded === true]);
    }
    id.set(label, callId);
  };
  await inbound('i-asha-answered', { answeredBy: A(), code: 'interested', recorded: true });
  await inbound('m-asha-missed', { followUp: true });
  // An open Missed row written while an older server ran: filed under no campaign, matched to
  // Asha on ONE, with a note on it (CL63: judged by ONE).
  const unfiled = await insertInboundCall('m-unfiled-asha', {
    tenantId: floor.tenant, accountId: floor.account, campaign: null, from: ASHA, to: '+919000000009', arrived: t(2),
    outcome: 'abandoned_in_queue', endedAfter: 90, followUp: { status: 'open', reason: 'abandoned_in_queue', assignee: A().id },
  });
  await q(`UPDATE agency_inbound_calls SET matched_contact_id = $2, matched_campaign_id = $3, notes = 'their note'
            WHERE id = $1`, [unfiled, asha, ONE()]);
  id.set('m-unfiled-asha', unfiled);
  // Callbacks A booked on Asha, on the number-named customer (both ONE, due now) and on Harpreet
  // (TWO): the contact filter keeps one customer's.
  await q(`UPDATE agency_contacts SET state = 'pending', last_outcome = 'connected', last_disposition = 'callback', next_attempt_at = now() - interval '5 minutes',
            callback_booked_by_user_id = $2, callback_booked_at = now() - interval '1 hour', attempt_count = 2 WHERE id = ANY($1::uuid[])`,
    [[asha, harpreet, id.get('numbered')], A().id]);
}, 180_000);

afterAll(async () => {
  await stopLoadApp(loaded);
});

beforeEach(async () => {
  await setVisibility(ONE(), ONE_VISIBILITY, { phone_display: 'masked', record_calls: true });
  await setVisibility(TWO(), {}, { phone_display: 'full', record_calls: true });
  await allowRecording(true);
});

describe('the outcome filter on My calls (CL61)', () => {
  it('is offered on a chosen campaign that offers it, in the campaign\'s order and words; null on one that does not; absent without one', async () => {
    expect((await page(`?campaign_id=${ONE()}`)).outcome_filter).toEqual({
      campaign_id: ONE(), outcomes: [{ code: 'interested', label: 'Interested' }, { code: 'callback', label: 'Call back' }],
    });
    expect((await page(`?campaign_id=${TWO()}`)).outcome_filter).toBeNull();
    expect(await page('')).not.toHaveProperty('outcome_filter');
    expect(await page('?campaign_id=none')).not.toHaveProperty('outcome_filter');
    // AV8: not while other agents' outcomes are hidden.
    await setVisibility(ONE(), { ...ONE_VISIBILITY, past_outcomes: false });
    expect((await page(`?campaign_id=${ONE()}`)).outcome_filter).toBeNull();
  });

  it('filters by each call\'s own saved outcome, on every type', async () => {
    expect(labels(await page(`?campaign_id=${ONE()}&disposition_code=interested`)))
      .toEqual(['d-asha-interested', 'i-asha-answered', 's-asha-recorded'].sort());
    expect(labels(await page(`?campaign_id=${ONE()}&disposition_code=interested,callback`)))
      .toEqual(['d-asha-callback', 'd-asha-interested', 'i-asha-answered', 's-asha-recorded'].sort());
    expect(labels(await page(`?type=dialler&campaign_id=${ONE()}&disposition_code=callback`))).toEqual(['d-asha-callback']);
  });

  it('is refused, never ignored: without one campaign, under To follow up, where it is off, a code not allowed, past outcomes off', async () => {
    const issue = (body: Record<string, unknown>) => body['details'];
    expect(issue(await refusal('?disposition_code=interested'))).toEqual([{ param: 'disposition_code', message: M.outcomeNeedsCampaign }]);
    expect(issue(await refusal('?campaign_id=none&disposition_code=interested'))).toEqual([{ param: 'disposition_code', message: M.outcomeNeedsCampaign }]);
    expect(issue(await refusal(`?type=to_follow_up&campaign_id=${ONE()}&disposition_code=interested`)))
      .toEqual([{ param: 'disposition_code', message: M.outcomeNotOnFollowUp }]);
    expect(issue(await refusal(`?campaign_id=${TWO()}&disposition_code=interested`))).toEqual([{ param: 'disposition_code', message: M.outcomeFilterOff }]);
    expect(issue(await refusal(`?campaign_id=${ONE()}&disposition_code=not_interested`))).toEqual([{ param: 'disposition_code', message: M.outcomeNotAllowed }]);
    expect(issue(await refusal(`?campaign_id=${ONE()}&disposition_code=interested,not_interested`))).toEqual([{ param: 'disposition_code', message: M.outcomeNotAllowed }]);
    await setVisibility(ONE(), { ...ONE_VISIBILITY, past_outcomes: false });
    expect(issue(await refusal(`?campaign_id=${ONE()}&disposition_code=interested`))).toEqual([{ param: 'disposition_code', message: M.outcomeFilterOff }]);
  });

  it('is refused when asked for with nothing in it, never read as every outcome', async () => {
    for (const blank of ['', ',', '%20,', '%20']) {
      expect((await refusal(`?campaign_id=${ONE()}&disposition_code=${blank}`))['details'], `"${blank}"`)
        .toEqual([{ param: 'disposition_code', message: M.outcomeEmpty }]);
    }
    expect((await refusal('?contact_id='))['details']).toEqual([{ param: 'contact_id', message: M.contactEmpty }]);
  });
});

describe('Play on My calls (CL62)', () => {
  const hints = async (query = '') => new Map((await page(query)).rows.map((r) => [label(r.id), r.can_play]));
  const play = (type: string, rowId: string) => call(loaded.app, 'GET', `/proxy/agency/my-recordings/${type}/${rowId}`, A(), floor);

  it('offers Play by each call\'s own campaign: ONE plays the agent\'s own recorded calls; TWO, no campaign, unrecorded and unplaced calls do not', async () => {
    const h = await hints();
    expect(h.get('d-asha-interested')).toBe(true);
    expect(h.get('d-asha-callback')).toBe(true);
    expect(h.get('s-asha-recorded')).toBe(true);
    expect(h.get('i-asha-answered')).toBe(true);
    expect(h.get('d-asha-unplaced')).toBe(false);
    // A dial that rang out: a leg was placed but never put through, so nothing was recorded.
    expect(h.get('d-asha-rang-out')).toBe(false);
    // Put through, but its leg never asked for a recording: no Play, as the route refuses it.
    expect(h.get('d-asha-unrequested')).toBe(false);
    expect(h.get('s-asha-unrecorded')).toBe(false);
    expect(h.get('s-untagged')).toBe(false);
    expect(h.get('d-harpreet')).toBe(false);
    expect(h.get('m-asha-missed')).toBe(false);
  });

  it('the recording route plays what the hint offers and refuses every call the hint hides', async () => {
    const rows = (await page('')).rows;
    expect(rows.length).toBeGreaterThan(5);
    for (const row of rows) {
      const res = await play(row.type, row.id);
      if (row.can_play) expect(res.statusCode, `${label(row.id)}: ${res.body}`).toBe(200);
      else expect([403, 404], `${label(row.id)}: ${res.body}`).toContain(res.statusCode);
    }
  });

  it('a call never put through is refused as not recorded, in the route\'s own words', async () => {
    const res = await play('dialler', id.get('d-asha-rang-out')!);
    expect(res.statusCode, res.body).toBe(404);
    expect(res.json()).toMatchObject({ code: 'no_recording', message: 'This recording is not ready, or the call was not recorded.' });
  });

  it('a leg that did not ask for a recording is refused as not recorded before anything is audited, whatever URL its row holds', async () => {
    const res = await play('dialler', id.get('d-asha-unrequested')!);
    expect(res.statusCode, res.body).toBe(404);
    expect(res.json()).toMatchObject({ code: 'no_recording' });
    // Not the mocked proxy's 200: the route refused it itself, and wrote no audit row for a play.
    expect(res.body).not.toContain('RECORDING-BYTES');
    await drainAudits();
    const { rows } = await q(
      `SELECT count(*)::int AS n FROM platform_audit_log WHERE tenant_id = $1 AND action = 'agency_call.recording_played_by_agent'
          AND details ->> 'call_id' = $2`, [floor.tenant, id.get('d-asha-unrequested')]);
    expect(rows[0].n).toBe(0);
  });

  it('follows the setting and the account: "No recordings" or recording off for the account, no Play and the route refuses', async () => {
    await setVisibility(ONE(), { ...ONE_VISIBILITY, recordings: 'off' });
    expect([...(await hints()).values()].every((v) => v === false)).toBe(true);
    expect((await play('dialler', id.get('d-asha-interested')!)).json().code).toBe('recording_not_allowed');
    await setVisibility(ONE(), ONE_VISIBILITY);
    await allowRecording(false);
    expect([...(await hints()).values()].every((v) => v === false)).toBe(true);
    expect((await play('dialler', id.get('d-asha-interested')!)).json().code).toBe('capability_disabled');
    // "All calls with this customer" plays the agent's own too; the other campaign's turn-on reaches its rows.
    await allowRecording(true);
    await setVisibility(ONE(), { ...ONE_VISIBILITY, recordings: 'all' });
    await setVisibility(TWO(), { recordings: 'own' });
    const h = await hints();
    expect(h.get('d-asha-interested')).toBe(true);
    expect(h.get('d-harpreet')).toBe(true);
  });
});

describe('a customer\'s calls on My calls (CL64)', () => {
  it('lists only the calls tied to one of my customers, of every type, and says who they are, masked as their campaign says', async () => {
    const p = await page(`?contact_id=${id.get('asha')}&include_counts=1`);
    expect(labels(p)).toEqual([
      'd-asha-callback', 'd-asha-interested', 'd-asha-rang-out', 'd-asha-unplaced', 'd-asha-unrequested', 'i-asha-answered', 'm-asha-missed',
      'm-unfiled-asha', 's-asha-recorded', 's-asha-unrecorded', 's-two-asha',
    ].sort());
    expect(p.contact).toEqual({
      contact_id: id.get('asha'), campaign_id: ONE(), campaign_name: 'Diwali EMI Collections', name: 'Asha Rao', phone: '97••• ••821', phone_masked: true,
    });
    // The counts stay what the agent owes in all (no filter narrows them).
    expect(p['counts']).toMatchObject({ callbacks_due: 3 });
  });

  it('never sends the hidden number, in the rows or in who the list is for', async () => {
    const body = (await get(`/proxy/agency/my-calls?contact_id=${id.get('asha')}`)).body;
    expect(body.includes(ASHA)).toBe(false);
    expect(body.includes(ASHA.slice(3))).toBe(false);
    // A name that looks like a number is masked too.
    expect((await page(`?contact_id=${id.get('numbered')}`)).contact).toMatchObject({ name: '97••• ••999', phone: '97••• ••999', phone_masked: true });
    // A call filed under a campaign that shows numbers, to a customer of one that hides them: masked.
    const two = (await page(`?contact_id=${id.get('asha')}`)).rows.find((r) => r.id === id.get('s-two-asha'))!;
    expect(two).toMatchObject({ campaign_id: TWO(), phone: '97••• ••821', phone_masked: true, customer_name: 'Asha Rao' });
    // On a campaign that shows numbers, in full.
    expect((await page(`?contact_id=${id.get('harpreet')}`)).contact).toMatchObject({ name: 'Harpreet Singh', phone: '+919600000001', phone_masked: false });
  });

  it('narrows To follow up and its callbacks to that customer, and goes with the campaign and outcome filters', async () => {
    const follow = await page(`?type=to_follow_up&contact_id=${id.get('asha')}`);
    expect(labels(follow)).toEqual(['m-asha-missed', 'm-unfiled-asha']);
    expect(follow.callbacks_due?.map((c) => label(c.contact_id))).toEqual(['asha']);
    expect(labels(await page(`?contact_id=${id.get('asha')}&campaign_id=${ONE()}&disposition_code=callback`))).toEqual(['d-asha-callback']);
    expect(labels(await page(`?contact_id=${id.get('asha')}&campaign_id=${TWO()}`))).toEqual(['s-two-asha']);
    expect((await page(`?contact_id=${id.get('asha')}&campaign_id=${THREE()}`)).rows).toEqual([]);
  });

  it('refuses any customer who is not mine in My customers with one 404, and a malformed id with a 400', async () => {
    const notFound = { error: 'Not Found', code: 'contact_not_found', message: M.contactNotFound };
    // Another agent's customer, one on a campaign I am not on, another tenant's, and one that does not exist.
    for (const who of [id.get('vikram')!, id.get('neha')!, id.get('elsewhere')!, randomUUID()]) {
      expect((await refusal(`?contact_id=${who}`, 404)), label(who)).toEqual(notFound);
    }
    // Taken off the campaign: no longer in My customers, no longer here.
    await q('UPDATE agency_campaign_agents SET unassigned_at = now() WHERE campaign_id = $1 AND user_id = $2', [TWO(), A().id]);
    try {
      expect(await refusal(`?contact_id=${id.get('harpreet')}`, 404)).toEqual(notFound);
    } finally {
      await q('UPDATE agency_campaign_agents SET unassigned_at = NULL WHERE campaign_id = $1 AND user_id = $2', [TWO(), A().id]);
    }
    // My customers off for the account: none.
    await q(`UPDATE feature_flag_overrides SET value = 'false'::jsonb WHERE flag_key = 'agency_contact_assignment_enabled' AND tenant_id = $1`, [floor.tenant]);
    await getFeatureFlagService().invalidate({ tenantId: floor.tenant });
    try {
      expect(await refusal(`?contact_id=${id.get('asha')}`, 404)).toEqual(notFound);
    } finally {
      await q(`UPDATE feature_flag_overrides SET value = 'true'::jsonb WHERE flag_key = 'agency_contact_assignment_enabled' AND tenant_id = $1`, [floor.tenant]);
      await getFeatureFlagService().invalidate({ tenantId: floor.tenant });
    }
    expect((await refusal('?contact_id=not-an-id'))['details']).toEqual([{ param: 'contact_id', message: 'must be a customer id' }]);
    // Still no search by number (CL36).
    await refusal(`?phone=${encodeURIComponent(ASHA)}`);
  });

  it('a colleague gets their own customer\'s calls and never mine', async () => {
    expect(labels(await page(`?contact_id=${id.get('vikram')}`, B()))).toEqual(['d-vikram-b']);
    expect((await get(`/proxy/agency/my-calls?contact_id=${id.get('asha')}`, B(), 404)).json()).toMatchObject({ code: 'contact_not_found' });
  });
});

describe('the review\'s fixes (2026-12-19)', () => {
  it('To follow up names a callback\'s customer masked where the name looks like a number and the campaign hides numbers', async () => {
    const res = await get('/proxy/agency/my-calls?type=to_follow_up');
    const due = (res.json<Page>().callbacks_due ?? []) as Array<{ contact_id: string; customer_name: string | null }>;
    expect(due.find((c) => c.contact_id === id.get('numbered'))?.customer_name).toBe('97••• ••999');
    expect(due.find((c) => c.contact_id === id.get('asha'))?.customer_name).toBe('Asha Rao');
    expect(res.body.includes('97000 09999')).toBe(false);
    expect(res.body.includes('9700009999')).toBe(false);
  });

  it('an open Missed row filed under no campaign is judged by the campaign it matched: its note hidden where that campaign hides others\' outcomes', async () => {
    const row = async () => (await page('?type=to_follow_up')).rows.find((r) => r.id === id.get('m-unfiled-asha'))!;
    // A missed call never carries an outcome code (the table refuses one without a bridge); its note can.
    expect(await row()).toMatchObject({ campaign_id: null, notes: 'their note' });
    await setVisibility(ONE(), { ...ONE_VISIBILITY, past_outcomes: false });
    expect(await row()).toMatchObject({ campaign_id: null, notes: null });
    // Shown again once the campaign shows other agents' outcomes.
    await setVisibility(ONE(), ONE_VISIBILITY);
    expect(await row()).toMatchObject({ notes: 'their note' });
  });
});

describe('the final review\'s fixes (2026-12-19)', () => {
  it('a customer of another account in the same tenant is not one of mine here: one 404', async () => {
    expect(await refusal(`?contact_id=${id.get('second-account')}`, 404)).toMatchObject({ code: 'contact_not_found' });
  });

  it('a customer\'s due callback is found past the per-campaign cap of 20', async () => {
    // 21 callbacks of others due before Asha's on the same campaign: hers is the 22nd soonest.
    const { rows } = await q(
      `INSERT INTO agency_contacts (campaign_id, tenant_id, account_id, phone_e164, context, state, attempt_count, last_outcome,
              last_disposition, next_attempt_at, callback_booked_by_user_id, callback_booked_at, assigned_user_id, assigned_at)
       SELECT $1, $2, $3, '+9196200' || lpad(g::text, 5, '0'), '{"name":"Earlier"}'::jsonb, 'pending', 1, 'connected', 'callback',
              now() - interval '1 hour' - (g || ' minutes')::interval, $4, now() - interval '2 hours', $4, now()
         FROM generate_series(1, 21) g RETURNING id`,
      [ONE(), floor.tenant, floor.account, A().id]);
    try {
      const all = await page('?type=to_follow_up');
      expect(all.callbacks_due?.map((c) => c.contact_id)).not.toContain(id.get('asha'));
      const hers = await page(`?type=to_follow_up&contact_id=${id.get('asha')}&include_counts=1`);
      expect(hers.callbacks_due?.map((c) => label(c.contact_id))).toEqual(['asha']);
      // The counts stay whole.
      expect(hers['counts']).toMatchObject({ callbacks_due: 24 });
    } finally {
      await q('DELETE FROM agency_contacts WHERE id = ANY($1::uuid[])', [rows.map((r) => r.id)]);
    }
  });

  it('takes a campaign id in capitals as the same campaign: its callbacks and its outcome filter', async () => {
    const upper = ONE().toUpperCase();
    const p = await page(`?type=to_follow_up&campaign_id=${upper}`);
    expect(p.callbacks_due?.map((c) => label(c.contact_id)).sort()).toEqual(['asha', 'numbered']);
    expect((await page(`?campaign_id=${upper}`)).outcome_filter).toMatchObject({ campaign_id: ONE() });
    expect(labels(await page(`?campaign_id=${upper}&disposition_code=callback`))).toEqual(['d-asha-callback']);
  });
});
