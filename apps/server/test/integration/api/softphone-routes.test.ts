import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * The soft phone's HTTP API end to end (docs/softphone.md §6): the REAL app on loopback
 * (`buildApp` with a real context, real station WebSocket upgrades), the real session →
 * tenant-context → RBAC chain (Firebase's token check is the one stub), the public
 * `proxy-agency-softphone` routes, `callCore`, the internal handlers, `runtime.softphone`,
 * the bridge and guard host over real Redis 6383 and Postgres 5436. Only the carrier is
 * faked, as in `softphone-runtime-e2e.test.ts`.
 *
 * What it pins, each through HTTP:
 *  1. a tagged call: open the soft-phone session → station token → place → answer → hang
 *     up → outcome → list / detail (with names) → the audit rows, actor and campaign;
 *  2. an agent cannot read another agent's call; a supervisor can (on behalf);
 *  3. DNC (SEC1): an agent is refused 403 `dnc_override_not_allowed`; with the account's setting
 *     on, 409 `dnc_listed` with the entry, then placed with an override note, audited with the
 *     note, the entry id and who allowed it; a supervisor overrides with the setting off, and the
 *     floor alerts show it (SEC4);
 *  4. the switch from a campaign session: queued behind wrap-up, applied, return refused
 *     while a call is unsettled, return; the audit rows and the campaign's activity trail;
 *  5. cancel of a queued switch through `break/cancel`;
 *  6. `PUT /settings`: RBAC, `settings_invalid` paths, a valid write audited;
 *  7. tenant and account isolation: another tenant's / account's call id is a 404;
 *  8. the recording route's gates; the flag (`softphone_disabled`);
 *  9. on hold (docs/tenant-access.md TA51): the return withdraws a queued switch but refuses 423
 *     to end a started soft-phone break.
 */

const mocks = vi.hoisted(() => {
  process.env['SUPER_ADMIN_JWT_SECRET'] = 'softphone-routes-secret-0123456789';
  process.env['FF_AGENCY_DIALER'] = 'true';
  process.env['FF_AGENCY_SOFTPHONE'] = 'true';
  process.env['MAX_CONCURRENT_CALLS'] = '20';
  process.env['VOICELINK_WEBHOOK_BASE_URL'] = 'https://agency.test/api/v1/webhooks/voicelink';
  return {
    verifyIdToken: vi.fn(),
    fakeAdapter: {
      name: 'voicelink',
      capabilities: { cancelRinging: false, queuesOutboundDials: true },
      initiateCall: vi.fn(async (req: { callId: string }) => ({ providerCallId: `carrier-${req.callId}` })),
      endCall: vi.fn(async () => undefined),
    },
  };
});

vi.mock('../../../src/auth/firebase.js', () => ({
  initFirebase: vi.fn(),
  verifyIdToken: mocks.verifyIdToken,
}));
vi.mock('../../../src/telephony/factory.js', () => ({
  TelephonyProviderRegistry: class {
    get() { return mocks.fakeAdapter; }
  },
}));

import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import type { FastifyInstance } from 'fastify';
import { closePool, getPool, initDbPool } from '@magick-agency/db';
import { TEST_DB_URL, closeTestPool, getTestPool, truncateAll } from '../../../../../packages/db/test/helpers/test-db.js';
import {
  insertAccount,
  insertMembership,
  insertPhoneAssignment,
  insertPhoneNumber,
  insertTelephonyProvider,
  insertTenant,
  insertUser,
} from '../../../../../packages/db/test/integration/setup/platform-factories.js';
import { closeTestRedis, flushTestRedis, getTestRedis } from '../../helpers/test-redis.js';
import { insertAgencyCampaign, insertAgencyContact } from '../agency/agency-factories.js';
import { config } from '../../../src/config/index.js';
import { buildApp } from '../../../src/app.js';
import type { AppContext } from '../../../src/app-context.js';
import { getAgencyRuntime, resetAgencyRuntimeForTests, startAgency } from '../../../src/bootstrap/agency.js';
import { getVoiceEngine, resetVoiceEngineForTests, startVoice } from '../../../src/bootstrap/voice.js';
import { platformAuditLogger } from '../../../src/audit/platform/audit-logger.js';
import { AGENT_LEASE_MS } from '../../../src/agency/agent-state-machine.js';
import { StationTokenUnavailableError } from '../../../src/agency/station-token.js';
import type { AgencyRuntime } from '../../../src/agency/runtime.js';
import { agencyAgentSessionRepository, agencyInboundCallRepository, agencySoftphoneSettingsRepository } from '../../../src/db/repositories/agency.repository.js';
import { accountSettingsRepository } from '@magick-agency/db/repositories/account-settings.repository';
import { resetTenantAccessGate } from '../../../src/seams/tenant-access-gate.js';
import { TENANT_ACCESS_REFUSAL_BODY } from '../../../src/tenant-access/request-gate.js';
import { holdTenants } from '../../helpers/tenant-access.js';

const CATALOG = JSON.stringify([
  { code: 'interested', label: 'Interested', is_success: true, terminal: true },
  { code: 'call_back', label: 'Call back', requires_datetime: true },
]);

class FakePstnSocket extends EventEmitter {
  readyState = 1;
  OPEN = 1;
  send(): void { /* media */ }
  close(): void { this.readyState = 3; this.emit('close'); }
}

async function waitFor<T>(what: string, probe: () => Promise<T | null | undefined | false> | T | null | undefined | false, timeoutMs = 10_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const v = await probe();
    if (v) return v as T;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

interface Who { id: string; tok: string }
interface Station { ws: WebSocket; frames: Array<Record<string, any>> }

describe('soft-phone HTTP routes — real app, real runtime, fake carrier (integration)', () => {
  let app: FastifyInstance;
  let port = 0;
  let stopAgency: (() => Promise<void>) | null = null;
  let stopVoice: (() => Promise<void>) | null = null;
  let runtime: AgencyRuntime;
  let ctx: AppContext;
  const sockets: WebSocket[] = [];

  let tenant: string;
  let account: string;
  let sibling: string;
  let dark: string;
  let otherTenant: string;
  let otherAccount: string;
  let supervisor: Who;
  let darkAgent: Who;
  let siblingSupervisor: Who;
  let foreignSupervisor: Who;
  let accountNumber: string;

  async function user(t: string, a: string, role: string): Promise<Who> {
    const u = await insertUser();
    await insertMembership({ user_id: u.id, tenant_id: t, account_id: a, role });
    return { id: u.id as string, tok: `tok:${u.firebase_uid as string}` };
  }

  function headers(who: Who, acct = account, t = tenant): Record<string, string> {
    return { authorization: `Bearer ${who.tok}`, 'x-tenant-id': t, 'x-account-id': acct, 'content-type': 'application/json' };
  }
  const post = (url: string, who: Who, body: unknown = {}, acct?: string, t?: string) =>
    app.inject({ method: 'POST', url, headers: headers(who, acct, t), payload: JSON.stringify(body) });

  /**
   * Join a campaign as `who`, staffed on it first: a join needs an active staffing row
   * unless the role supervises (`not_staffed`). Idempotent, so a rejoin re-staffs nothing.
   */
  async function joinStaffed(who: Who, campaignId: string, acct?: string) {
    await getTestPool().query(
      `INSERT INTO agency_campaign_agents (tenant_id, account_id, campaign_id, user_id)
       VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
      [tenant, acct ?? account, campaignId, who.id],
    );
    return post('/proxy/agency/sessions', who, { campaign_id: campaignId }, acct);
  }
  const patch = (url: string, who: Who, body: unknown) =>
    app.inject({ method: 'PATCH', url, headers: headers(who), payload: JSON.stringify(body) });
  const put = (url: string, who: Who, body: unknown) =>
    app.inject({ method: 'PUT', url, headers: headers(who), payload: JSON.stringify(body) });
  const get = (url: string, who: Who, acct?: string, t?: string) => {
    const { 'content-type': _ct, ...h } = headers(who, acct, t);
    return app.inject({ method: 'GET', url, headers: h });
  };

  async function staff(campaignId: string, userId: string) {
    await getTestPool().query(
      `INSERT INTO agency_campaign_agents (id, tenant_id, account_id, campaign_id, user_id, assigned_by, assigned_at)
       VALUES ($1, $2, $3, $4, $5, $5, now())`,
      [randomUUID(), tenant, account, campaignId, userId],
    );
  }

  async function connect(stationWsUrl: string): Promise<Station> {
    const frames: Array<Record<string, any>> = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}${stationWsUrl}`);
    sockets.push(ws);
    ws.on('message', (raw) => { try { frames.push(JSON.parse(raw.toString())); } catch { /* media */ } });
    await waitFor('ready', () => frames.find((f) => f['event'] === 'ready'));
    return { ws, frames };
  }

  /** Open the agent's soft-phone session over HTTP and connect its station. */
  async function openSoftphone(who: Who): Promise<{ sessionId: string; station: Station }> {
    const res = await post('/proxy/agency/softphone/sessions', who);
    expect(res.statusCode, res.body).toBe(201);
    const body = res.json();
    expect(body.station_ws_url).toMatch(new RegExp(`^/proxy/agency/station/${body.session_id}\\?token=`));
    return { sessionId: body.session_id, station: await connect(body.station_ws_url) };
  }

  const lastCall = (s: Station) => [...s.frames].reverse().find((f) => f['event'] === 'manual_call')?.['call'];

  async function legOf(manualCallId: string): Promise<string> {
    return waitFor('media leg', async () => {
      const { rows } = await getTestPool().query<{ webrtc_call_id: string | null }>(
        'SELECT webrtc_call_id FROM agency_manual_calls WHERE id = $1', [manualCallId]);
      return rows[0]?.webrtc_call_id ?? null;
    });
  }
  function answer(callId: string): void {
    const pstn = new FakePstnSocket();
    expect(getVoiceEngine()!.bridge.attachPstnLeg(callId, pstn as never)).toBe(true);
    pstn.emit('message', JSON.stringify({
      event: 'start',
      start: { call_sid: `carrier-${callId}`, stream_sid: 's1', media_format: { encoding: 'audio/alaw', sample_rate: '8000' } },
    }));
  }
  async function carrierEnded(callId: string): Promise<void> {
    await getVoiceEngine()!.bridge.handleVoicelinkStatus(callId, {
      providerCallId: `carrier-${callId}`, callId, eventType: 'hangup', timestamp: new Date(),
      metadata: { event: 'call.ended', call: { id: `carrier-${callId}`, status: 'ended' } },
    } as never);
  }
  function ringOut(callId: string): void {
    const pstn = new FakePstnSocket();
    getVoiceEngine()!.bridge.attachPstnLeg(callId, pstn as never);
    pstn.emit('message', JSON.stringify({
      event: 'stop', sequenceNumber: '2', streamSid: 's1',
      stop: { accountSid: '1', call_sid: `carrier-${callId}`, outboundQueueId: 1 },
    }));
  }
  async function manualRow(id: string) {
    const { rows } = await getTestPool().query('SELECT * FROM agency_manual_calls WHERE id = $1', [id]);
    return rows[0];
  }

  /** The station socket's own close, awaited. */
  async function drop(station: Station): Promise<void> {
    if (station.ws.readyState === WebSocket.CLOSED) return;
    const closed = new Promise<void>((resolve) => station.ws.once('close', () => resolve()));
    station.ws.close();
    await closed;
  }

  /** The agent's Redis lease, as `AgentStateMachine` keys it. */
  const leaseKey = (sessionId: string) => `${config.redis.keyPrefix}agency:agent:${sessionId}:state`;

  async function sessionRow(id: string) {
    const { rows } = await getTestPool().query('SELECT state, break_reason FROM agency_agent_sessions WHERE id = $1', [id]);
    return rows[0];
  }

  /**
   * A dropped station's session `offline` in Redis AND in its row. The close writes Redis
   * first and mirrors the row after (`AgencyRuntime.releaseStationOnClose`), so waiting on
   * Redis alone leaves the row write in flight: read straight away it could still say `break`
   * (it did, on a busy CI runner), or land after whatever the test writes next.
   */
  async function offlineEverywhere(id: string): Promise<void> {
    await waitFor('offline', async () => (await runtime.agents.get(id))?.state === 'offline');
    await waitFor('the row mirrored offline', async () => (await sessionRow(id))?.state === 'offline');
  }

  /**
   * A campaign session switched to the soft phone, holding a bridged-then-hung-up call that
   * owes its outcome (docs/softphone.md §4.1 steps 6–7): the state finding 1 is about.
   */
  async function campaignSessionOwingAnOutcome(agent: Who, campaignId: string, to: string) {
    const joined = await joinStaffed(agent, campaignId);
    expect(joined.statusCode, joined.body).toBe(201);
    const sessionId = joined.json().session_id as string;
    const station = await connect(joined.json().station_ws_url);
    const switched = await post(`/proxy/agency/sessions/${sessionId}/softphone`, agent);
    expect(switched.statusCode, switched.body).toBe(200);
    expect(switched.json()).toMatchObject({ state: 'break', break_reason: 'soft_phone' });

    const placed = await post('/proxy/agency/softphone/calls', agent, { session_id: sessionId, to });
    expect(placed.statusCode, placed.body).toBe(201);
    const callId = placed.json().id as string;
    const leg = await legOf(callId);
    answer(leg);
    await waitFor('bridged frame', () => lastCall(station)?.state === 'bridged');
    expect((await post(`/proxy/agency/softphone/calls/${callId}/hangup`, agent)).statusCode).toBe(200);
    await carrierEnded(leg);
    await waitFor('awaiting outcome', () => lastCall(station)?.requires_disposition);
    expect(await runtime.agents.manualCallOf(sessionId)).toBe(callId);
    return { sessionId, station, callId };
  }

  /** The buffered audit logger writes on flush. */
  async function auditRows(action: string, resourceId?: string) {
    await platformAuditLogger.shutdown();
    const { rows } = await getTestPool().query(
      `SELECT * FROM platform_audit_log WHERE action = $1 AND ($2::text IS NULL OR resource_id::text = $2)
        ORDER BY created_at ASC`,
      [action, resourceId ?? null],
    );
    return rows;
  }

  beforeAll(async () => {
    initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 8 });
    mocks.verifyIdToken.mockImplementation(async (token: string) => {
      if (!token.startsWith('tok:')) throw new Error('bad token');
      return { uid: token.slice(4), email: 'sp@example.com', email_verified: true };
    });
    await truncateAll();
    await flushTestRedis();
    resetVoiceEngineForTests();
    await resetAgencyRuntimeForTests();

    tenant = (await insertTenant()).id as string;
    account = (await insertAccount({ tenant_id: tenant })).id as string;
    sibling = (await insertAccount({ tenant_id: tenant })).id as string;
    dark = (await insertAccount({ tenant_id: tenant })).id as string;
    otherTenant = (await insertTenant()).id as string;
    otherAccount = (await insertAccount({ tenant_id: otherTenant })).id as string;
    await getTestPool().query(
      `INSERT INTO account_settings (tenant_id, account_id, allow_recording, analyze_calls, max_concurrent_calls)
       VALUES ($1, $2, true, true, 20), ($1, $3, false, false, 20), ($1, $4, true, true, 20)`,
      [tenant, account, sibling, dark],
    );
    // The soft phone is on everywhere (FF_AGENCY_SOFTPHONE) except this one account.
    await getTestPool().query(
      `INSERT INTO feature_flag_overrides (flag_key, scope_type, tenant_id, account_id, value)
       VALUES ('agency_softphone_enabled', 'account', $1, $2, 'false'::jsonb)`,
      [tenant, dark],
    );
    // The service's own carrier: an untagged dial is placed on its caller ID's number's carrier.
    const provider = await insertTelephonyProvider({ name: 'voicelink' });
    const number = await insertPhoneNumber({ provider_id: provider.id, phone_number: '+919000000099' });
    await insertPhoneAssignment({ tenant_id: tenant, phone_number_id: number.id, is_default: true });
    accountNumber = '+919000000099';

    supervisor = await user(tenant, account, 'account_admin');
    darkAgent = await user(tenant, dark, 'agent');
    siblingSupervisor = await user(tenant, sibling, 'account_admin');
    foreignSupervisor = await user(otherTenant, otherAccount, 'account_admin');

    ctx = { config, pool: getPool(), redis: getTestRedis() };
    app = await buildApp({ ctx });
    await app.listen({ port: 0, host: '127.0.0.1' });
    port = (app.server.address() as { port: number }).port;
    stopVoice = await startVoice(ctx);
    stopAgency = await startAgency(ctx);
    runtime = getAgencyRuntime()!;
  });

  afterAll(async () => {
    for (const ws of sockets) if (ws.readyState === WebSocket.OPEN) ws.close();
    await new Promise((r) => setTimeout(r, 200));
    if (stopAgency) await stopAgency();
    if (stopVoice) await stopVoice();
    await app?.close();
    await platformAuditLogger.shutdown();
    await resetAgencyRuntimeForTests();
    resetVoiceEngineForTests();
    await closePool();
    await closeTestPool();
    await closeTestRedis();
  });

  it('D9: a station token that cannot be stored makes the session open a 503 station_token_unavailable; the retry opens it', async () => {
    const agent = await user(tenant, account, 'agent');
    const mint = vi.spyOn(runtime.tokens, 'mint').mockRejectedValueOnce(new StationTokenUnavailableError('any'));
    try {
      const refused = await post('/proxy/agency/softphone/sessions', agent);
      expect(refused.statusCode, refused.body).toBe(503);
      expect(refused.json()).toMatchObject({ code: 'station_token_unavailable' });
      expect(refused.body).not.toContain('token=');
    } finally {
      mint.mockRestore();
    }
    // Nothing half-open: the retry is served as an ordinary open or rehydrate.
    const retried = await post('/proxy/agency/softphone/sessions', agent);
    expect([200, 201], retried.body).toContain(retried.statusCode);
    expect(retried.json().station_ws_url).toMatch(/\?token=/);
    const left = await post(`/proxy/agency/sessions/${retried.json().session_id}/leave`, agent);
    expect(left.statusCode, left.body).toBeLessThan(300);
  });

  it('promise to pay on a tagged call (PT1, PT2, PT6): refused without a date, saved with one onto the call and the contact, its follow-up booked', async () => {
    const agent = await user(tenant, account, 'agent');
    const campaign = await insertAgencyCampaign({
      status: 'paused', tenant_id: tenant, account_id: account, name: 'Collections',
      disposition_catalog: JSON.stringify([
        { code: 'ptp', label: 'Promised to pay', requires_promise: true, promise_follow_up_days: 2 },
        { code: 'interested', label: 'Interested', terminal: true },
      ]),
      caller_ids: ['+919000000001'],
    });
    const contact = await insertAgencyContact(campaign.id, { tenant_id: tenant, account_id: account, phone_e164: '+919811200777' });
    await staff(campaign.id, agent.id);
    const { sessionId, station } = await openSoftphone(agent);
    const placed = await post('/proxy/agency/softphone/calls', agent, { session_id: sessionId, to: '9811200777', campaign_id: campaign.id });
    expect(placed.statusCode, placed.body).toBe(201);
    const call = placed.json();
    const leg = await legOf(call.id);
    answer(leg);
    await waitFor('bridged', () => lastCall(station)?.state === 'bridged');
    await post(`/proxy/agency/softphone/calls/${call.id}/hangup`, agent);
    await carrierEnded(leg);
    await waitFor('awaiting outcome', () => lastCall(station)?.requires_disposition);

    const missing = await post(`/proxy/agency/softphone/calls/${call.id}/disposition`, agent, { code: 'ptp', fields: {} });
    expect(missing.statusCode).toBe(400);
    expect(missing.json()).toMatchObject({ code: 'disposition_invalid', reason: 'promise_required' });
    expect(missing.json().message).toMatch(/promised to pay/);
    const wrong = await post(`/proxy/agency/softphone/calls/${call.id}/disposition`, agent, {
      code: 'interested', promise_date: '2099-01-01', fields: {},
    });
    expect(wrong.json()).toMatchObject({ code: 'disposition_invalid', reason: 'promise_not_expected' });

    const date = new Date(Date.now() + 4 * 86_400_000).toISOString().slice(0, 10);
    const saved = await post(`/proxy/agency/softphone/calls/${call.id}/disposition`, agent, {
      code: 'ptp', promise_date: date, promise_amount: '2500.5', fields: {},
    });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json()).toMatchObject({
      contact_state: 'pending', call: { disposition_code: 'ptp', promise_date: date, promise_amount: '2500.50' },
    });
    const [y, m, d] = date.split('-').map(Number);
    expect(saved.json().next_attempt_at).toBe(new Date(Date.UTC(y!, m! - 1, d! + 2)).toISOString());
    const { rows: [row] } = await getTestPool().query(
      'SELECT state, promise_date::text AS d, promise_amount FROM agency_contacts WHERE id = $1', [contact.id]);
    expect(row).toEqual({ state: 'pending', d: date, promise_amount: '2500.50' });

    // A same-code replay correcting the date moves the follow-up with it (the soft phone's
    // `rescheduleFromManualReplay`).
    const later = new Date(Date.now() + 6 * 86_400_000).toISOString().slice(0, 10);
    const moved = await post(`/proxy/agency/softphone/calls/${call.id}/disposition`, agent, { code: 'ptp', promise_date: later, fields: {} });
    expect(moved.statusCode, moved.body).toBe(200);
    const [ly, lm, ld] = later.split('-').map(Number);
    expect(moved.json().next_attempt_at).toBe(new Date(Date.UTC(ly!, lm! - 1, ld! + 2)).toISOString());

    // The promised day has passed (the call's stored date set back to yesterday): a replay that
    // sends that date again is not refused for it; a new past date still is.
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const twoAgo = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
    await getTestPool().query('UPDATE agency_manual_calls SET promise_date = $2::date WHERE id = $1', [call.id, yesterday]);
    const kept = await post(`/proxy/agency/softphone/calls/${call.id}/disposition`, agent, {
      code: 'ptp', promise_date: yesterday, promise_amount: '99', fields: {},
    });
    expect(kept.statusCode, kept.body).toBe(200);
    expect(kept.json().call).toMatchObject({ promise_date: yesterday, promise_amount: '99.00' });
    const moved2 = await post(`/proxy/agency/softphone/calls/${call.id}/disposition`, agent, { code: 'ptp', promise_date: twoAgo, fields: {} });
    expect(moved2.statusCode, moved2.body).toBe(400);
    expect(moved2.json()).toMatchObject({ code: 'disposition_invalid', reason: 'invalid_promise_date' });
  });

  it('PT13: a promise outcome on a tagged call with no claimed contact (none on the roster, or one only linked) is refused `promise_needs_contact`, nothing written', async () => {
    const agent = await user(tenant, account, 'agent');
    const campaign = await insertAgencyCampaign({
      status: 'paused', tenant_id: tenant, account_id: account, name: 'Collections, no roster',
      disposition_catalog: JSON.stringify([
        { code: 'ptp', label: 'Promised to pay', requires_promise: true, promise_follow_up_days: 2 },
        { code: 'interested', label: 'Interested', terminal: true },
      ]),
      caller_ids: ['+919000000001'],
    });
    // A closed contact: the call links it and does not claim it.
    const closed = await insertAgencyContact(campaign.id, {
      tenant_id: tenant, account_id: account, phone_e164: '+919811200779', state: 'completed',
    });
    await staff(campaign.id, agent.id);
    const { sessionId, station } = await openSoftphone(agent);
    const date = new Date(Date.now() + 4 * 86_400_000).toISOString().slice(0, 10);
    for (const [to, contact] of [['9811200778', null], ['9811200779', { contact_id: closed.id, claimed: false }]] as const) {
      const placed = await post('/proxy/agency/softphone/calls', agent, { session_id: sessionId, to, campaign_id: campaign.id });
      expect(placed.statusCode, placed.body).toBe(201);
      const call = placed.json();
      if (contact) expect(call.contact).toMatchObject(contact);
      else expect(call.contact).toBeNull();
      const leg = await legOf(call.id);
      answer(leg);
      await waitFor('bridged', () => lastCall(station)?.id === call.id && lastCall(station)?.state === 'bridged');
      await post(`/proxy/agency/softphone/calls/${call.id}/hangup`, agent);
      await carrierEnded(leg);
      await waitFor('awaiting outcome', () => lastCall(station)?.id === call.id && lastCall(station)?.requires_disposition);

      for (const body of [{ code: 'ptp', promise_date: date, fields: {} }, { code: 'ptp', fields: {} }]) {
        const refused = await post(`/proxy/agency/softphone/calls/${call.id}/disposition`, agent, body);
        expect(refused.statusCode, refused.body).toBe(400);
        expect(refused.json()).toMatchObject({ code: 'disposition_invalid', reason: 'promise_needs_contact' });
        expect(refused.json().message).toMatch(/not an open contact/);
      }
      const { rows: [row] } = await getTestPool().query(
        'SELECT disposition_code, promise_date FROM agency_manual_calls WHERE id = $1', [call.id]);
      expect(row).toEqual({ disposition_code: null, promise_date: null });
      const other = await post(`/proxy/agency/softphone/calls/${call.id}/disposition`, agent, { code: 'interested', fields: {} });
      expect(other.statusCode, other.body).toBe(200);
    }
    const { rows: [kept] } = await getTestPool().query('SELECT state, promise_date FROM agency_contacts WHERE id = $1', [closed.id]);
    expect(kept).toEqual({ state: 'completed', promise_date: null });
  });

  it('a tagged call over HTTP: session → place → answer → hang up → outcome → list/detail → audit', async () => {
    const agent = await user(tenant, account, 'agent');
    const colleague = await user(tenant, account, 'agent');
    const campaign = await insertAgencyCampaign({
      status: 'paused',
      tenant_id: tenant, account_id: account, name: 'Renewals', disposition_catalog: CATALOG,
      caller_ids: ['+919000000001'], record_calls: true,
    });
    const contact = await insertAgencyContact(campaign.id, { tenant_id: tenant, account_id: account, phone_e164: '+919811200001' });
    await staff(campaign.id, agent.id);

    const { sessionId, station } = await openSoftphone(agent);
    // A second open rehydrates the same session (200), never a second one.
    const again = await post('/proxy/agency/softphone/sessions', agent);
    expect(again.statusCode).toBe(200);
    expect(again.json().session_id).toBe(sessionId);
    // The station token route works for a soft-phone session too.
    const token = await post(`/proxy/agency/sessions/${sessionId}/station-token`, agent);
    expect(token.statusCode).toBe(200);
    expect(token.json().station_ws_url).toMatch(/^\/proxy\/agency\/station\//);

    const boot = await get('/proxy/agency/softphone/bootstrap', agent);
    expect(boot.statusCode).toBe(200);
    expect(boot.json()).toMatchObject({
      session: { session_id: sessionId, account_id: account, kind: 'softphone', state: 'break', on_softphone: true, campaign_id: null },
      call: null,
      default_country_code: '+91',
      untagged: { caller_ids: [accountNumber], default_caller_id: accountNumber },
    });
    expect(boot.json().taggable_campaigns.map((c: { campaign_id: string }) => c.campaign_id)).toEqual([campaign.id]);

    const placed = await post('/proxy/agency/softphone/calls', agent, {
      session_id: sessionId, to: '9811200001', campaign_id: campaign.id,
      // A client cannot assert supervision or another agent.
      on_behalf: true, agent_user_id: colleague.id,
    });
    expect(placed.statusCode, placed.body).toBe(201);
    const call = placed.json();
    expect(call).toMatchObject({
      agent_user_id: agent.id, destination_e164: '+919811200001', tag: { campaign_id: campaign.id, campaign_name: 'Renewals' },
      contact: { contact_id: contact.id, claimed: true },
    });
    expect(call.audit).toBeUndefined(); // the internal envelope never reaches the browser
    const leg = await legOf(call.id);
    answer(leg);
    await waitFor('bridged', () => lastCall(station)?.state === 'bridged');

    // A colleague cannot see, hang up or write up the call.
    expect((await get(`/proxy/agency/softphone/calls/${call.id}`, colleague)).statusCode).toBe(404);
    const foreignHangup = await post(`/proxy/agency/softphone/calls/${call.id}/hangup`, colleague);
    expect(foreignHangup.statusCode).toBe(404);
    expect(foreignHangup.json().code).toBe('call_not_found');
    expect((await get(`/proxy/agency/softphone/calls?agent_user_id=${agent.id}`, colleague)).statusCode).toBe(403);

    const details = await patch(`/proxy/agency/softphone/calls/${call.id}`, agent, { notes: 'Wants the annual plan', fields: {} });
    expect(details.statusCode, details.body).toBe(200);
    expect(details.json().notes).toBe('Wants the annual plan');

    const hung = await post(`/proxy/agency/softphone/calls/${call.id}/hangup`, agent);
    expect(hung.statusCode, hung.body).toBe(200);
    await carrierEnded(leg);
    await waitFor('awaiting outcome', () => lastCall(station)?.requires_disposition);

    // While the outcome is owed the session cannot dial again.
    const second = await post('/proxy/agency/softphone/calls', agent, { session_id: sessionId, to: '9811200099' });
    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({ code: 'outcome_pending', call: { id: call.id } });

    const bad = await post(`/proxy/agency/softphone/calls/${call.id}/disposition`, agent, { code: 'nope', fields: {} });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ code: 'disposition_invalid', allowed_codes: ['interested', 'call_back'] });

    const outcome = await post(`/proxy/agency/softphone/calls/${call.id}/disposition`, agent, { code: 'interested', fields: {} });
    expect(outcome.statusCode, outcome.body).toBe(200);
    expect(outcome.json()).toMatchObject({ contact_state: 'completed', call: { disposition_code: 'interested' } });

    const list = await get(`/proxy/agency/softphone/calls?limit=8&agent_user_id=${agent.id}`, agent);
    expect(list.statusCode, list.body).toBe(200);
    const rows = list.json().rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: call.id, agent_name: expect.any(String) });
    expect(rows[0]).toHaveProperty('analysis_status');
    expect(rows[0].contact).not.toHaveProperty('context');
    // Filters: the console's own query shapes.
    expect((await get(`/proxy/agency/softphone/calls?campaign_id=untagged`, agent)).json().rows).toHaveLength(0);
    expect((await get(`/proxy/agency/softphone/calls?campaign_id=${campaign.id}&phone=200001`, agent)).json().rows).toHaveLength(1);
    expect((await get(`/proxy/agency/softphone/calls?phone=12ab`, agent)).statusCode).toBe(400);
    expect((await get(`/proxy/agency/softphone/calls?campaign_id=not-a-uuid`, agent)).statusCode).toBe(400);

    // The agent reads their own call's record; its media leg (recording, transcript,
    // analysis) is supervise-only, as a campaign call's is.
    const detail = await get(`/proxy/agency/softphone/calls/${call.id}`, agent);
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json()).toMatchObject({
      call: { id: call.id, agent_name: expect.any(String), contact: { contact_id: contact.id } },
      dispositioned_by_name: expect.any(String),
      overrides: { dnc_note: null, dnc_entry_id: null, dnc_entry: null, hours_note: null },
      call_availability: 'available',
      media: null,
    });

    // A supervisor reads every call in the account, with its media leg.
    const supList = await get(`/proxy/agency/softphone/calls?agent_user_id=${agent.id}`, supervisor);
    expect(supList.json().rows.map((r: { id: string }) => r.id)).toEqual([call.id]);
    const supDetail = await get(`/proxy/agency/softphone/calls/${call.id}`, supervisor);
    expect(supDetail.statusCode).toBe(200);
    expect(supDetail.json().media).toMatchObject({ id: leg, recording_url: null });

    const [placedRow] = await auditRows('agency_manual_call.placed', call.id);
    expect(placedRow).toMatchObject({
      tenant_id: tenant, account_id: account, actor_type: 'human', user_id: agent.id,
      resource_type: 'agency_manual_call', campaign_id: campaign.id,
    });
    expect(placedRow.details).toEqual({ session_id: sessionId, campaign_id: campaign.id });
    const [hungRow] = await auditRows('agency_manual_call.hung_up', call.id);
    expect(hungRow).toMatchObject({ user_id: agent.id, campaign_id: campaign.id });
    const [disposed] = await auditRows('agency_manual_call.dispositioned', call.id);
    expect(disposed).toMatchObject({ user_id: agent.id, campaign_id: campaign.id });
    expect(disposed.details).toEqual({ disposition_code: 'interested', campaign_id: campaign.id });
    const joined = (await auditRows('agency_session.joined', sessionId));
    expect(joined[0]).toMatchObject({ user_id: agent.id });
    expect(joined[0].details).toMatchObject({ kind: 'softphone' });

    // Close the soft phone ("leave") — it works on a soft-phone session.
    const left = await post(`/proxy/agency/sessions/${sessionId}/leave`, agent);
    expect(left.statusCode, left.body).toBe(200);
    expect(left.json()).toMatchObject({ kind: 'softphone', campaign_id: null, state: 'offline' });
  }, 40_000);

  it('a supervisor saves an agent\'s outcome on behalf; the audit row says so', async () => {
    const agent = await user(tenant, account, 'agent');
    const { sessionId, station } = await openSoftphone(agent);
    const placed = await post('/proxy/agency/softphone/calls', agent, { session_id: sessionId, to: '+919811200010', campaign_id: null });
    expect(placed.statusCode, placed.body).toBe(201);
    const call = placed.json();
    expect(call.caller_id).toBe(accountNumber);
    const leg = await legOf(call.id);
    answer(leg);
    await waitFor('bridged', () => lastCall(station)?.state === 'bridged');
    const hung = await post(`/proxy/agency/softphone/calls/${call.id}/hangup`, supervisor);
    expect(hung.statusCode).toBe(200);
    await carrierEnded(leg);
    await waitFor('awaiting outcome', () => lastCall(station)?.requires_disposition);
    const outcome = await post(`/proxy/agency/softphone/calls/${call.id}/disposition`, supervisor, { code: 'voicemail', fields: {} });
    expect(outcome.statusCode, outcome.body).toBe(200);
    expect(outcome.json().call).toMatchObject({ dispositioned_on_behalf: true, dispositioned_by_user_id: supervisor.id, disposition_source: 'softphone' });
    const [row] = await auditRows('agency_manual_call.dispositioned', call.id);
    expect(row).toMatchObject({ user_id: supervisor.id, campaign_id: null });
    expect(row.details).toEqual({ disposition_code: 'voicemail', on_behalf: true });
    const [hungRow] = await auditRows('agency_manual_call.hung_up', call.id);
    expect(hungRow.details).toEqual({ on_behalf: true });
    expect((await post(`/proxy/agency/sessions/${sessionId}/leave`, agent)).statusCode).toBe(200);
  }, 30_000);

  it('one number, one dial at a time (SEC7): a second agent dialling a customer already being called is refused 409 customer_being_called, nothing written; free once the first call ends', async () => {
    const first = await user(tenant, account, 'agent');
    const second = await user(tenant, account, 'agent');
    const a = await openSoftphone(first);
    const b = await openSoftphone(second);
    const to = '+919811300401';

    const placed = await post('/proxy/agency/softphone/calls', first, { session_id: a.sessionId, to });
    expect(placed.statusCode, placed.body).toBe(201);
    const leg = await legOf(placed.json().id as string);

    // The same customer, written another way, from another agent while it rings.
    const refused = await post('/proxy/agency/softphone/calls', second, { session_id: b.sessionId, to: '+91 98113 00401' });
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json()).toMatchObject({ code: 'customer_being_called' });
    const { rows: none } = await getTestPool().query('SELECT id FROM agency_manual_calls WHERE session_id = $1', [b.sessionId]);
    expect(none).toEqual([]);

    // The first call rings out: the number is free, and the second agent's dial is placed.
    await carrierEnded(leg);
    await waitFor('first call ended', async () => (await manualRow(placed.json().id as string))?.ended_at);
    const again = await waitFor('second dial placed', async () => {
      const res = await post('/proxy/agency/softphone/calls', second, { session_id: b.sessionId, to });
      return res.statusCode === 201 ? res : null;
    });
    await carrierEnded(await legOf(again.json().id as string));
    await waitFor('second call ended', async () => (await manualRow(again.json().id as string))?.ended_at);
  });

  it('DNC over HTTP (SEC1): an agent is refused 403 dnc_override_not_allowed; with the account setting on, 409 dnc_listed, then placed with an override note, audited with note, entry and who allowed it', async () => {
    const agent = await user(tenant, account, 'agent');
    const campaign = await insertAgencyCampaign({ status: 'paused', tenant_id: tenant, account_id: account, disposition_catalog: CATALOG });
    await staff(campaign.id, agent.id);
    const { rows: [entry] } = await getTestPool().query(
      `INSERT INTO dnc_entries (tenant_id, account_id, campaign_id, phone_e164, source, reason)
       VALUES ($1, NULL, NULL, '+919811200020', 'import', 'asked twice') RETURNING id`, [tenant]);
    const { sessionId, station } = await openSoftphone(agent);

    // SEC1: by default only a supervisor may override, so the agent is not offered the note.
    const notAllowed = await post('/proxy/agency/softphone/calls', agent, { session_id: sessionId, to: '+919811200020', campaign_id: campaign.id });
    expect(notAllowed.statusCode).toBe(403);
    expect(notAllowed.json()).toMatchObject({
      code: 'dnc_override_not_allowed', message: expect.stringMatching(/supervisor/),
      entry: { id: entry.id, scope: 'tenant', reason: 'asked twice' },
    });
    const noteAnyway = await post('/proxy/agency/softphone/calls', agent, {
      session_id: sessionId, to: '+919811200020', campaign_id: campaign.id,
      overrides: { dnc_note: 'Customer called in and asked for a callback today.' },
    });
    expect(noteAnyway.statusCode).toBe(403);
    expect(noteAnyway.json().code).toBe('dnc_override_not_allowed');
    expect((await getTestPool().query(
      `SELECT count(*)::int AS n FROM agency_manual_calls WHERE session_id = $1`, [sessionId])).rows[0].n).toBe(0);

    // The account admin lets agents override (absent from a PUT, the setting keeps its value).
    const defaults = { disposition_catalog: [], call_fields: [], analysis_profile_id: null, record_calls: false, default_caller_id: null };
    const allowed = await put('/proxy/agency/softphone/settings', supervisor, { ...defaults, agents_may_override_dnc: true });
    expect(allowed.statusCode, allowed.body).toBe(200);
    expect(allowed.json().settings.agents_may_override_dnc).toBe(true);
    expect((await put('/proxy/agency/softphone/settings', supervisor, defaults)).json().settings.agents_may_override_dnc).toBe(true);

    const refused = await post('/proxy/agency/softphone/calls', agent, { session_id: sessionId, to: '+919811200020', campaign_id: campaign.id });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({
      error: 'Conflict', code: 'dnc_listed', message: expect.any(String),
      entry: { id: entry.id, scope: 'tenant', reason: 'asked twice' },
    });
    const short = await post('/proxy/agency/softphone/calls', agent, {
      session_id: sessionId, to: '+919811200020', campaign_id: campaign.id, overrides: { dnc_note: 'ok' },
    });
    expect(short.statusCode).toBe(400);
    expect(short.json().code).toBe('override_note_invalid');

    const note = 'Customer called in and asked for a callback today.';
    const placed = await post('/proxy/agency/softphone/calls', agent, {
      session_id: sessionId, to: '+919811200020', campaign_id: campaign.id, overrides: { dnc_note: note },
    });
    expect(placed.statusCode, placed.body).toBe(201);
    expect(placed.json().dnc_overridden).toBe(true);
    const callId = placed.json().id as string;
    const detail = await get(`/proxy/agency/softphone/calls/${callId}`, supervisor);
    // The entry as the refusal showed it, not just its id (A12).
    expect(detail.json().overrides).toEqual({
      dnc_note: note, dnc_entry_id: entry.id, hours_note: null,
      dnc_entry: { id: entry.id, scope: 'tenant', reason: 'asked twice', created_at: expect.any(String), campaign_id: null },
    });

    const [override] = await auditRows('agency_manual_call.dnc_overridden', callId);
    expect(override).toMatchObject({ user_id: agent.id, campaign_id: campaign.id, resource_type: 'agency_manual_call' });
    expect(override.details).toEqual({ note, dnc_entry_id: entry.id, allowed_by: 'agent', campaign_id: campaign.id });
    const [placedRow] = await auditRows('agency_manual_call.placed', callId);
    expect(placedRow.details).toMatchObject({ dnc_overridden: true });

    // Mark DNC on the call: the campaign is only where the call is logged (the number is on none
    // of its lists), so the mark covers the account (CL6). Audited without the number.
    const marked = await post(`/proxy/agency/softphone/calls/${callId}/dnc`, agent, { reason: 'asked again' });
    expect(marked.statusCode, marked.body).toBe(200);
    expect(marked.json()).toMatchObject({ call_id: callId, scope: 'account', dnc_recorded: true });
    const [dncRow] = await auditRows('agency_manual_call.dnc_marked', callId);
    expect(dncRow.details).toEqual({ scope: 'account', dnc_recorded: true, campaign_id: campaign.id });

    ringOut(await legOf(callId));
    await waitFor('settled', async () => (await manualRow(callId)).settled_at);
    await waitFor('settled frame', () => lastCall(station)?.settled_at);
    expect((await post(`/proxy/agency/sessions/${sessionId}/leave`, agent)).statusCode).toBe(200);
    // Back to the default for the other tests.
    const off = await put('/proxy/agency/softphone/settings', supervisor, { ...defaults, agents_may_override_dnc: false });
    expect(off.json().settings.agents_may_override_dnc).toBe(false);
  }, 30_000);

  it('DNC over HTTP (SEC1): a supervisor overrides with a note while the account setting is off; audited as allowed by a supervisor', async () => {
    const boss = await user(tenant, account, 'account_admin');
    await getTestPool().query(
      `INSERT INTO dnc_entries (tenant_id, account_id, campaign_id, phone_e164, source, reason)
       VALUES ($1, $2, NULL, '+919811200021', 'import', 'asked') RETURNING id`, [tenant, account]);
    const { sessionId, station } = await openSoftphone(boss);
    const refused = await post('/proxy/agency/softphone/calls', boss, { session_id: sessionId, to: '+919811200021' });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().code).toBe('dnc_listed');
    const note = 'The customer wrote in asking us to call back today.';
    const placed = await post('/proxy/agency/softphone/calls', boss, { session_id: sessionId, to: '+919811200021', overrides: { dnc_note: note } });
    expect(placed.statusCode, placed.body).toBe(201);
    const callId = placed.json().id as string;
    const [override] = await auditRows('agency_manual_call.dnc_overridden', callId);
    expect(override).toMatchObject({ user_id: boss.id });
    expect(override.details).toMatchObject({ note, allowed_by: 'supervisor' });
    // SEC4: the floor sees it.
    const alerts = await get('/proxy/agency/floor/alerts', supervisor);
    expect(alerts.statusCode, alerts.body).toBe(200);
    expect(alerts.json().alerts).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: `dnc_override:${callId}`, kind: 'dnc_override', agent_user_id: boss.id, call_id: callId }),
    ]));
    ringOut(await legOf(callId));
    await waitFor('settled', async () => (await manualRow(callId)).settled_at);
    await waitFor('settled frame', () => lastCall(station)?.settled_at);
    expect((await post(`/proxy/agency/sessions/${sessionId}/leave`, boss)).statusCode).toBe(200);
  }, 30_000);

  it('an override whose audit row cannot be written is not placed: the call rolls back with it (SEC104)', async () => {
    const boss = await user(tenant, account, 'account_admin');
    await getTestPool().query(
      `INSERT INTO dnc_entries (tenant_id, account_id, campaign_id, phone_e164, source, reason)
       VALUES ($1, $2, NULL, '+919811200022', 'import', 'asked') RETURNING id`, [tenant, account]);
    const { sessionId, station } = await openSoftphone(boss);
    const note = 'The customer wrote in asking us to call back today.';
    // The audit insert refused by the database, for this action only (this worker's own copy).
    await getTestPool().query(`
      CREATE FUNCTION refuse_override_audit() RETURNS trigger LANGUAGE plpgsql AS $f$
      BEGIN
        IF NEW.action = 'agency_manual_call.dnc_overridden' THEN RAISE EXCEPTION 'audit refused'; END IF;
        RETURN NEW;
      END $f$;
      CREATE TRIGGER refuse_override_audit BEFORE INSERT ON platform_audit_log
        FOR EACH ROW EXECUTE FUNCTION refuse_override_audit();`);
    try {
      const failed = await post('/proxy/agency/softphone/calls', boss, { session_id: sessionId, to: '+919811200022', overrides: { dnc_note: note } });
      expect(failed.statusCode).toBe(500);
      // No call row: it rolled back with the audit row it could not write.
      expect((await getTestPool().query(
        `SELECT count(*)::int AS n FROM agency_manual_calls WHERE session_id = $1`, [sessionId])).rows[0].n).toBe(0);
    } finally {
      await getTestPool().query(`DROP TRIGGER refuse_override_audit ON platform_audit_log; DROP FUNCTION refuse_override_audit();`);
    }

    // Nothing was left behind (not the call, not the number's lock): the same dial now goes through.
    const placed = await post('/proxy/agency/softphone/calls', boss, { session_id: sessionId, to: '+919811200022', overrides: { dnc_note: note } });
    expect(placed.statusCode, placed.body).toBe(201);
    const callId = placed.json().id as string;
    const [override] = await auditRows('agency_manual_call.dnc_overridden', callId);
    expect(override).toMatchObject({ user_id: boss.id, resource_type: 'agency_manual_call' });
    ringOut(await legOf(callId));
    await waitFor('settled', async () => (await manualRow(callId)).settled_at);
    await waitFor('settled frame', () => lastCall(station)?.settled_at);
    expect((await post(`/proxy/agency/sessions/${sessionId}/leave`, boss)).statusCode).toBe(200);
  }, 30_000);

  it('the switch from a campaign session: queued, applied, return refused while unsettled, return — audited and on the campaign trail', async () => {
    const agent = await user(tenant, account, 'agent');
    const campaign = await insertAgencyCampaign({ status: 'paused', tenant_id: tenant, account_id: account, disposition_catalog: CATALOG });
    const joined = await joinStaffed(agent, campaign.id);
    expect(joined.statusCode, joined.body).toBe(201);
    const sessionId = joined.json().session_id as string;
    const station = await connect(joined.json().station_ws_url);

    // A soft-phone session cannot be opened while live on the campaign.
    const conflict = await post('/proxy/agency/softphone/sessions', agent);
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toMatchObject({
      code: 'session_on_campaign', session_id: sessionId, campaign_id: campaign.id,
      campaign_name: campaign.name, state: 'break',
    });

    // In wrap-up: the switch is queued, not applied.
    await runtime.agents.set(sessionId, 'wrapup', { leaseMs: AGENT_LEASE_MS.wrapup });
    const queued = await post(`/proxy/agency/sessions/${sessionId}/softphone`, agent);
    expect(queued.statusCode, queued.body).toBe(200);
    expect(queued.json()).toMatchObject({ state: 'wrapup', pending_state: 'break', break_reason: 'soft_phone', kind: 'campaign' });
    const boot = await get('/proxy/agency/softphone/bootstrap', agent);
    expect(boot.json().session).toMatchObject({
      session_id: sessionId, kind: 'campaign', on_softphone: false, pending_state: 'break', pending_break_reason: 'soft_phone',
      campaign_name: campaign.name,
    });

    // Wrap-up ends: the queued break lands on the soft phone.
    await runtime.dialer.releaseAgent(sessionId);
    await waitFor('soft_phone break', () => station.frames.some((f) =>
      f['event'] === 'agent_state' && f['state'] === 'break' && f['break_reason'] === 'soft_phone'));

    // Unassigned mid-shift: the live session stands (a join needed the staffing; a closed
    // row ends nothing live), but tagging follows staffing.
    await getTestPool().query(
      `UPDATE agency_campaign_agents SET unassigned_at = now() WHERE campaign_id = $1 AND user_id = $2`,
      [campaign.id, agent.id],
    );
    const placed = await post('/proxy/agency/softphone/calls', agent, { session_id: sessionId, to: '+919811200030', campaign_id: campaign.id });
    expect(placed.statusCode).toBe(403);
    expect(placed.json().code).toBe('campaign_not_taggable');
    const untagged = await post('/proxy/agency/softphone/calls', agent, { session_id: sessionId, to: '+919811200030' });
    expect(untagged.statusCode, untagged.body).toBe(201);
    const callId = untagged.json().id as string;
    const leg = await legOf(callId);

    const whileLive = await post(`/proxy/agency/sessions/${sessionId}/softphone/return`, agent);
    expect(whileLive.statusCode).toBe(409);
    expect(whileLive.json()).toMatchObject({ code: 'manual_call_live', call: { id: callId } });
    // `leave` is refused while the call is live.
    expect((await post(`/proxy/agency/sessions/${sessionId}/leave`, agent)).statusCode).toBe(409);

    ringOut(leg);
    await waitFor('settled', async () => (await manualRow(callId)).settled_at);
    const back = await post(`/proxy/agency/sessions/${sessionId}/softphone/return`, agent);
    expect(back.statusCode, back.body).toBe(200);
    expect(back.json()).toMatchObject({ state: 'available', campaign_id: campaign.id });
    await runtime.agents.set(sessionId, 'break');

    // Two rows for the one switch: the agent queueing it, and the instant it applied
    // (the end of wrap-up), which nobody pressed.
    const [started, applied, ...more] = await auditRows('agency_session.softphone_started', sessionId);
    expect(more).toEqual([]);
    expect(started).toMatchObject({ user_id: agent.id, actor_type: 'human', campaign_id: campaign.id, resource_type: 'agency_session' });
    expect(started.details).toEqual({ campaign_id: campaign.id, from_state: 'wrapup', queued: true });
    expect(applied).toMatchObject({ user_id: null, actor_type: 'system', campaign_id: campaign.id, resource_type: 'agency_session' });
    expect(applied.details).toEqual({ campaign_id: campaign.id, from_state: 'wrapup', queued: true, applied: true });
    const [ended] = await auditRows('agency_session.softphone_ended', sessionId);
    expect(ended.details).toEqual({ campaign_id: campaign.id, from_state: 'break', withdrawn: false, via: 'return' });

    // The supervisor sees the switch and the return on the campaign's activity trail.
    const trail = await get(`/proxy/agency/campaigns/${campaign.id}/activity?limit=50`, supervisor);
    expect(trail.statusCode, trail.body).toBe(200);
    const actions = trail.json().rows.map((r: { action: string }) => r.action);
    expect(actions).toEqual(expect.arrayContaining(['agency_session.softphone_started', 'agency_session.softphone_ended']));
    const offered = trail.json().available_actions.map((a: { value: string }) => a.value);
    expect(offered).toEqual(expect.arrayContaining(['agency_session.softphone_started', 'agency_manual_call.lapsed']));

    expect((await post(`/proxy/agency/sessions/${sessionId}/leave`, agent)).statusCode).toBe(200);
  }, 40_000);

  // ── Finding 1: an agent owing a soft-phone outcome never becomes available ──────────
  //
  // A campaign session on the soft phone, a call that bridged and ended, its outcome owed.
  // Each step below is a way the guard on `available` (the Redis `manual` field) could be
  // lost — the station dropping (presence written `offline`), the lease lapsing (the hash
  // and its `manual` field gone), the reconnect rehydrating it — and the route must still
  // answer 409 `manual_call_live` until the outcome is saved.
  it('a station drop, a lapsed lease and a reconnect keep an agent owing a soft-phone outcome out of the pool', async () => {
    const agent = await user(tenant, account, 'agent');
    const campaign = await insertAgencyCampaign({ status: 'paused', tenant_id: tenant, account_id: account, disposition_catalog: CATALOG });
    const { sessionId, station, callId } = await campaignSessionOwingAnOutcome(agent, campaign.id, '+919811200060');

    // The lid closes: presence goes `offline`, and the row keeps the soft-phone break reason.
    await drop(station);
    await offlineEverywhere(sessionId);
    expect(await sessionRow(sessionId)).toEqual({ state: 'offline', break_reason: 'soft_phone' });
    // …and the 45 s lease lapses, taking the `manual` field with it.
    await getTestRedis().del(leaseKey(sessionId));

    // The agent reloads: the campaign join rehydrates the session onto the soft phone.
    const rejoined = await joinStaffed(agent, campaign.id);
    expect(rejoined.statusCode, rejoined.body).toBe(201); // the campaign join is always 201
    expect(rejoined.json()).toMatchObject({ session_id: sessionId, state: 'break' });
    expect(await runtime.agents.manualCallOf(sessionId)).toBe(callId);
    expect(await sessionRow(sessionId)).toEqual({ state: 'break', break_reason: 'soft_phone' });
    const back = await connect(rejoined.json().station_ws_url);
    const owed = await waitFor('the owed call after ready', () => lastCall(back));
    expect(owed).toMatchObject({ id: callId, requires_disposition: true });

    const available = await post(`/proxy/agency/sessions/${sessionId}/available`, agent);
    expect(available.statusCode, available.body).toBe(409);
    expect(available.json()).toMatchObject({ code: 'manual_call_live', call: { id: callId } });
    expect((await runtime.agents.get(sessionId))?.state).toBe('break');
    // Another break would leave the soft phone with the call still on it: refused too.
    const lunch = await post(`/proxy/agency/sessions/${sessionId}/break`, agent, { reason: 'lunch' });
    expect(lunch.statusCode, lunch.body).toBe(409);
    expect(lunch.json()).toMatchObject({ code: 'manual_call_live', call: { id: callId } });
    expect(await sessionRow(sessionId)).toEqual({ state: 'break', break_reason: 'soft_phone' });
    const boot = await get('/proxy/agency/softphone/bootstrap', agent);
    expect(boot.json().session).toMatchObject({ session_id: sessionId, on_softphone: true });
    expect(boot.json().call).toMatchObject({ id: callId });
    // The soft phone still dials from it (it is still on the soft phone): refused only
    // because the outcome is owed.
    const again = await post('/proxy/agency/softphone/calls', agent, { session_id: sessionId, to: '+919811200061' });
    expect(again.json().code).toBe('outcome_pending');

    // (a) A row whose break reason was nulled (an older build's offline write) still
    // rehydrates onto the soft phone: the unsettled call alone makes it soft-phone flavoured.
    await drop(back);
    await offlineEverywhere(sessionId);
    await getTestPool().query('UPDATE agency_agent_sessions SET break_reason = NULL WHERE id = $1', [sessionId]);
    await getTestRedis().del(leaseKey(sessionId));
    const minted = await post(`/proxy/agency/sessions/${sessionId}/station-token`, agent);
    expect(minted.statusCode, minted.body).toBe(200);
    const third = await connect(minted.json().station_ws_url);
    expect(third.frames.find((f) => f['event'] === 'ready')!['state']).toBe('break');
    expect(await runtime.agents.manualCallOf(sessionId)).toBe(callId);
    expect(await sessionRow(sessionId)).toEqual({ state: 'break', break_reason: 'soft_phone' });

    // (c) Redis holding `break` with no `manual` field at all (any write that lost it):
    // the route reads the database first, refuses, and re-claims the field.
    await getTestRedis().hdel(leaseKey(sessionId), 'manual');
    const stillOwed = await post(`/proxy/agency/sessions/${sessionId}/available`, agent);
    expect(stillOwed.statusCode, stillOwed.body).toBe(409);
    expect(stillOwed.json()).toMatchObject({ code: 'manual_call_live', call: { id: callId } });
    expect(await runtime.agents.manualCallOf(sessionId)).toBe(callId);
    expect((await runtime.agents.get(sessionId))?.state).toBe('break');

    // The outcome lifts the guard.
    const outcome = await post(`/proxy/agency/softphone/calls/${callId}/disposition`, agent, { code: 'voicemail' });
    expect(outcome.statusCode, outcome.body).toBe(200);
    const nowAvailable = await post(`/proxy/agency/sessions/${sessionId}/available`, agent);
    expect(nowAvailable.statusCode, nowAvailable.body).toBe(200);
    await runtime.agents.set(sessionId, 'break');
    await waitFor('third station sees it', () => third.frames.some((f) => f['event'] === 'agent_state' && f['state'] === 'available'));
    expect((await post(`/proxy/agency/sessions/${sessionId}/leave`, agent)).statusCode).toBe(200);
  }, 40_000);

  it('break/cancel withdraws a queued switch; a soft-phone session refuses break/cancel and force-available', async () => {
    const agent = await user(tenant, account, 'agent');
    const campaign = await insertAgencyCampaign({ status: 'paused', tenant_id: tenant, account_id: account });
    const joined = await joinStaffed(agent, campaign.id);
    const sessionId = joined.json().session_id as string;
    const station = await connect(joined.json().station_ws_url);
    await runtime.agents.set(sessionId, 'wrapup', { leaseMs: AGENT_LEASE_MS.wrapup });
    expect((await post(`/proxy/agency/sessions/${sessionId}/softphone`, agent)).json().pending_state).toBe('break');

    const cancelled = await post(`/proxy/agency/sessions/${sessionId}/break/cancel`, agent);
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    expect(cancelled.json().pending_state).toBeUndefined();
    expect(cancelled.json()).not.toHaveProperty('softphone_audit');
    expect(runtime.breaks.peek(sessionId)).toBeNull();
    // Audited as a withdrawn switch (SP7), not as a plain break cancel.
    const [withdrawn] = await auditRows('agency_session.softphone_ended', sessionId);
    expect(withdrawn).toMatchObject({ user_id: agent.id, campaign_id: campaign.id });
    expect(withdrawn.details).toEqual({ campaign_id: campaign.id, from_state: 'wrapup', withdrawn: true, via: 'break_cancel' });
    expect(await auditRows('agency_session.break_cancelled', sessionId)).toEqual([]);
    await runtime.dialer.releaseAgent(sessionId);
    expect((await runtime.agents.get(sessionId))?.state).toBe('available');
    expect(station.frames.some((f) => f['event'] === 'agent_state' && f['break_reason'] === 'soft_phone')).toBe(false);
    await runtime.agents.set(sessionId, 'break');
    expect((await post(`/proxy/agency/sessions/${sessionId}/leave`, agent)).statusCode).toBe(200);

    const { sessionId: spSession } = await openSoftphone(agent);
    const spCancel = await post(`/proxy/agency/sessions/${spSession}/break/cancel`, agent);
    expect(spCancel.statusCode).toBe(409);
    expect(spCancel.json().code).toBe('wrong_session_kind');
    const forced = await post(`/proxy/agency/sessions/${spSession}/force-available`, supervisor);
    expect(forced.statusCode).toBe(409);
    expect(forced.json().code).toBe('wrong_session_kind');
    const switched = await post(`/proxy/agency/sessions/${spSession}/softphone`, agent);
    expect(switched.statusCode).toBe(409);
    expect(switched.json().code).toBe('wrong_session_kind');
    // The campaign join names the soft-phone session.
    const join = await joinStaffed(agent, campaign.id);
    expect(join.statusCode).toBe(409);
    expect(join.json()).toMatchObject({ code: 'session_on_softphone', session_id: spSession });
    expect((await post(`/proxy/agency/sessions/${spSession}/leave`, agent)).statusCode).toBe(200);
  }, 30_000);

  // TA51 (docs/tenant-access.md): on hold the return is allowed by the request gate, but only a
  // switch still queued is withdrawn; ending a started break would make the agent `available`.
  // The gate is stubbed through its seam (`holdTenants`) after the join, which it would refuse.
  // Mutation-checked: without the hold check in `returnFromSoftphone` the second return answers
  // 200 `available`.
  it('on hold (TA51): a queued switch is withdrawn; a started soft-phone break is refused 423, nothing written; active, it returns', async () => {
    const agent = await user(tenant, account, 'agent');
    const campaign = await insertAgencyCampaign({ status: 'paused', tenant_id: tenant, account_id: account });
    const joined = await joinStaffed(agent, campaign.id);
    expect(joined.statusCode, joined.body).toBe(201);
    const sessionId = joined.json().session_id as string;
    const station = await connect(joined.json().station_ws_url);
    const returnUrl = `/proxy/agency/sessions/${sessionId}/softphone/return`;
    try {
      // A switch queued behind wrap-up, then the hold: Return withdraws it, the state untouched.
      await runtime.agents.set(sessionId, 'wrapup', { leaseMs: AGENT_LEASE_MS.wrapup });
      expect((await post(`/proxy/agency/sessions/${sessionId}/softphone`, agent)).json().pending_state).toBe('break');
      holdTenants(tenant);
      const withdrawn = await post(returnUrl, agent);
      expect(withdrawn.statusCode, withdrawn.body).toBe(200);
      expect(withdrawn.json()).toMatchObject({ state: 'wrapup', campaign_id: campaign.id });
      expect(withdrawn.json().pending_state).toBeUndefined();
      expect(runtime.breaks.peek(sessionId)).toBeNull();
      expect((await runtime.agents.get(sessionId))?.state).toBe('wrapup');

      // The break started (switched while active), then the hold: Return is refused with the
      // hold's body, and the agent stays on the soft-phone break in Redis and in the row.
      resetTenantAccessGate();
      await runtime.agents.set(sessionId, 'break');
      const switched = await post(`/proxy/agency/sessions/${sessionId}/softphone`, agent);
      expect(switched.json()).toMatchObject({ state: 'break', break_reason: 'soft_phone' });
      const endedBefore = (await auditRows('agency_session.softphone_ended', sessionId)).length;
      const framesBefore = station.frames.length;
      holdTenants(tenant);
      const refused = await post(returnUrl, agent);
      expect(refused.statusCode, refused.body).toBe(423);
      expect(refused.json()).toEqual(TENANT_ACCESS_REFUSAL_BODY);
      expect((await runtime.agents.get(sessionId))?.state).toBe('break');
      expect(await sessionRow(sessionId)).toEqual({ state: 'break', break_reason: 'soft_phone' });
      expect(await auditRows('agency_session.softphone_ended', sessionId)).toHaveLength(endedBefore);
      expect(station.frames.slice(framesBefore).filter((f) => f['event'] === 'agent_state')).toEqual([]);

      // Active again: the same Return ends the break, as ever.
      resetTenantAccessGate();
      const back = await post(returnUrl, agent);
      expect(back.statusCode, back.body).toBe(200);
      expect(back.json()).toMatchObject({ state: 'available', campaign_id: campaign.id });
      expect((await runtime.agents.get(sessionId))?.state).toBe('available');
    } finally {
      resetTenantAccessGate();
    }
    await runtime.agents.set(sessionId, 'break');
    expect((await post(`/proxy/agency/sessions/${sessionId}/leave`, agent)).statusCode).toBe(200);
  }, 30_000);

  it('every way off the soft phone is audited once, with how; a repeated switch is not audited again', async () => {
    const agent = await user(tenant, account, 'agent');
    const campaign = await insertAgencyCampaign({ tenant_id: tenant, account_id: account });
    const joined = await joinStaffed(agent, campaign.id);
    const sessionId = joined.json().session_id as string;
    await connect(joined.json().station_ws_url);
    const switchNow = async () => {
      const r = await post(`/proxy/agency/sessions/${sessionId}/softphone`, agent);
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json()).toMatchObject({ state: 'break', break_reason: 'soft_phone' });
    };
    const noAuditKey = (body: Record<string, unknown>) => expect(body).not.toHaveProperty('softphone_audit');

    // Switched (applied at once), then pressed again: one row.
    await switchNow();
    await switchNow();
    expect(await auditRows('agency_session.softphone_started', sessionId)).toHaveLength(1);

    // 1. Available.
    const available = await post(`/proxy/agency/sessions/${sessionId}/available`, agent);
    expect(available.statusCode, available.body).toBe(200);
    noAuditKey(available.json());
    // 2. A break with another reason.
    await switchNow();
    const lunch = await post(`/proxy/agency/sessions/${sessionId}/break`, agent, { reason: 'lunch' });
    expect(lunch.statusCode, lunch.body).toBe(200);
    noAuditKey(lunch.json());
    // Available from lunch is not a soft-phone exit.
    expect((await post(`/proxy/agency/sessions/${sessionId}/available`, agent)).statusCode).toBe(200);
    // 3. The supervisor's force-available.
    await switchNow();
    const forced = await post(`/proxy/agency/sessions/${sessionId}/force-available`, supervisor);
    expect(forced.statusCode, forced.body).toBe(200);
    expect(forced.json().state).toBe('available');
    noAuditKey(forced.json());

    const ended = await auditRows('agency_session.softphone_ended', sessionId);
    expect(ended.map((r) => [r.user_id, r.details])).toEqual([
      [agent.id, { campaign_id: campaign.id, from_state: 'break', withdrawn: false, via: 'available' }],
      [agent.id, { campaign_id: campaign.id, from_state: 'break', withdrawn: false, via: 'break', break_reason: 'lunch' }],
      [supervisor.id, { campaign_id: campaign.id, from_state: 'break', withdrawn: false, via: 'force_available' }],
    ]);
    expect(await auditRows('agency_session.softphone_started', sessionId)).toHaveLength(3);

    await runtime.agents.set(sessionId, 'break');
    expect((await post(`/proxy/agency/sessions/${sessionId}/leave`, agent)).statusCode).toBe(200);
  }, 30_000);

  it('a break with another reason queued over a queued switch withdraws the switch, audited with its reason', async () => {
    const agent = await user(tenant, account, 'agent');
    const campaign = await insertAgencyCampaign({ status: 'paused', tenant_id: tenant, account_id: account });
    const joined = await joinStaffed(agent, campaign.id);
    const sessionId = joined.json().session_id as string;
    await connect(joined.json().station_ws_url);
    await runtime.agents.set(sessionId, 'wrapup', { leaseMs: AGENT_LEASE_MS.wrapup });
    expect((await post(`/proxy/agency/sessions/${sessionId}/softphone`, agent)).json().pending_state).toBe('break');
    expect(await auditRows('agency_session.softphone_started', sessionId)).toHaveLength(1);

    const lunch = await post(`/proxy/agency/sessions/${sessionId}/break`, agent, { reason: 'lunch' });
    expect(lunch.statusCode, lunch.body).toBe(200);
    expect(lunch.json()).toMatchObject({ state: 'wrapup', pending_state: 'break', break_reason: 'lunch' });
    expect(lunch.json()).not.toHaveProperty('softphone_audit');
    expect(runtime.breaks.peek(sessionId)?.code).toBe('lunch');
    const [withdrawn, ...more] = await auditRows('agency_session.softphone_ended', sessionId);
    expect(more).toEqual([]);
    expect(withdrawn).toMatchObject({ user_id: agent.id, campaign_id: campaign.id });
    expect(withdrawn.details).toEqual({
      campaign_id: campaign.id, from_state: 'wrapup', withdrawn: true, via: 'break', break_reason: 'lunch',
    });
    // The same reason again, and a break queued over a break that is not a switch,
    // are not soft-phone exits.
    expect((await post(`/proxy/agency/sessions/${sessionId}/break`, agent, { reason: 'lunch' })).statusCode).toBe(200);
    expect((await post(`/proxy/agency/sessions/${sessionId}/break`, agent, { reason: 'meeting' })).statusCode).toBe(200);
    expect(await auditRows('agency_session.softphone_ended', sessionId)).toHaveLength(1);

    runtime.breaks.cancel(sessionId);
    await runtime.agents.set(sessionId, 'break');
    expect((await post(`/proxy/agency/sessions/${sessionId}/leave`, agent)).statusCode).toBe(200);
  }, 30_000);

  it('a soft-phone session in a sibling account: named with its account where the flag is off, never rehydrated there, left only in its own', async () => {
    const agent = await user(tenant, account, 'agent');
    await insertMembership({ user_id: agent.id, tenant_id: tenant, account_id: dark, role: 'agent' });
    const { sessionId } = await openSoftphone(agent);

    // `dark` has the soft phone off. Its bootstrap names the agent's one live session in
    // the tenant, with the account it is in, and reads no call for it.
    const boot = await get('/proxy/agency/softphone/bootstrap', agent, dark);
    expect(boot.statusCode, boot.body).toBe(200);
    expect(boot.json()).toMatchObject({
      softphone_enabled: false,
      session: { session_id: sessionId, account_id: account, kind: 'softphone' },
      call: null,
    });
    // Rehydrate-only serves this account's session only: the console's `off_stranded`.
    const reopen = await post('/proxy/agency/softphone/sessions', agent, {}, dark);
    expect(reopen.statusCode).toBe(403);
    expect(reopen.json().code).toBe('softphone_disabled');
    // `leave` is scoped to the session's account: from `dark` it does not exist.
    expect((await post(`/proxy/agency/sessions/${sessionId}/leave`, agent, {}, dark)).statusCode).toBe(404);
    expect((await post(`/proxy/agency/sessions/${sessionId}/leave`, agent)).statusCode).toBe(200);
  }, 30_000);

  it('the soft phone on in two accounts: a soft-phone session in the sibling is refused by name, never rehydrated here, and left with its own account', async () => {
    const agent = await user(tenant, account, 'agent');
    await insertMembership({ user_id: agent.id, tenant_id: tenant, account_id: sibling, role: 'agent' });
    const { sessionId } = await openSoftphone(agent);
    const { rows: [owner] } = await getTestPool().query('SELECT name FROM accounts WHERE id = $1', [account]);

    // The flag is on in `sibling` too, so this is the open path, not `rehydrate_only`:
    // the session is the agent's one live one in the tenant, and it is `account`'s.
    const here = await post('/proxy/agency/softphone/sessions', agent, {}, sibling);
    expect(here.statusCode, here.body).toBe(409);
    expect(here.json()).toEqual({
      error: 'Conflict',
      code: 'session_on_softphone',
      message: expect.stringMatching(/another account/i),
      session_id: sessionId,
      account_id: account,
      account_name: owner.name,
    });
    // Nothing was stamped on it, and nothing was opened beside it.
    const { rows } = await getTestPool().query(
      'SELECT id, account_id FROM agency_agent_sessions WHERE agent_user_id = $1 AND left_at IS NULL', [agent.id],
    );
    expect(rows).toEqual([{ id: sessionId, account_id: account }]);
    const joined = await auditRows('agency_session.joined', sessionId);
    expect(joined).toHaveLength(1);

    // The campaign join in the sibling names the same session and account.
    const campaign = await insertAgencyCampaign({ status: 'paused', tenant_id: tenant, account_id: sibling });
    const join = await joinStaffed(agent, campaign.id, sibling);
    expect(join.statusCode, join.body).toBe(409);
    expect(join.json()).toMatchObject({
      code: 'session_on_softphone', session_id: sessionId, account_id: account, account_name: owner.name,
    });

    // In its own account it rehydrates (200), and it is left there: the console's
    // "Close it and open the soft phone here", then the open in the sibling succeeds.
    expect((await post('/proxy/agency/softphone/sessions', agent)).statusCode).toBe(200);
    expect((await post(`/proxy/agency/sessions/${sessionId}/leave`, agent)).statusCode).toBe(200);
    const reopened = await post('/proxy/agency/softphone/sessions', agent, {}, sibling);
    expect(reopened.statusCode, reopened.body).toBe(201);
    const reopenedId = reopened.json().session_id as string;
    expect(reopenedId).not.toBe(sessionId);
    expect((await post(`/proxy/agency/sessions/${reopenedId}/leave`, agent, {}, sibling)).statusCode).toBe(200);
  }, 30_000);

  it('a campaign session in a sibling account: session_on_campaign names its account, and the switch works only with it', async () => {
    const agent = await user(tenant, account, 'agent');
    await insertMembership({ user_id: agent.id, tenant_id: tenant, account_id: sibling, role: 'agent' });
    const campaign = await insertAgencyCampaign({ status: 'paused', tenant_id: tenant, account_id: sibling });
    const joined = await joinStaffed(agent, campaign.id, sibling);
    expect(joined.statusCode, joined.body).toBe(201);
    const sessionId = joined.json().session_id as string;
    const { rows: [siblingAccount] } = await getTestPool().query('SELECT name FROM accounts WHERE id = $1', [sibling]);

    const conflict = await post('/proxy/agency/softphone/sessions', agent);
    expect(conflict.statusCode, conflict.body).toBe(409);
    expect(conflict.json()).toEqual({
      error: 'Conflict',
      code: 'session_on_campaign',
      message: expect.any(String),
      session_id: sessionId,
      campaign_id: campaign.id,
      campaign_name: campaign.name,
      state: 'break',
      account_id: sibling,
      account_name: siblingAccount.name,
    });
    // The same campaign session from its own account names that account too.
    const there = await post('/proxy/agency/softphone/sessions', agent, {}, sibling);
    expect(there.statusCode).toBe(409);
    expect(there.json()).toMatchObject({ code: 'session_on_campaign', session_id: sessionId, account_id: sibling });

    // The switch is scoped to the session's account: from this one the session does
    // not exist, which is why the console switches with the refusal's `account_id`.
    expect((await post(`/proxy/agency/sessions/${sessionId}/softphone`, agent)).statusCode).toBe(404);
    const switched = await post(`/proxy/agency/sessions/${sessionId}/softphone`, agent, {}, sibling);
    expect(switched.statusCode, switched.body).toBe(200);
    expect(switched.json()).toMatchObject({ state: 'break', break_reason: 'soft_phone' });
    expect((await post(`/proxy/agency/sessions/${sessionId}/leave`, agent, {}, sibling)).statusCode).toBe(200);
  }, 30_000);

  it('PUT /settings: manage only, settings_invalid with the console\'s paths, a valid write audited', async () => {
    const agent = await user(tenant, account, 'agent');
    const valid = {
      disposition_catalog: [{ code: 'sold', label: 'Sold', is_success: true, terminal: true }],
      call_fields: [{ key: 'policy_no', label: 'Policy number', type: 'text', required: true }],
      analysis_profile_id: null,
      record_calls: true,
      default_caller_id: accountNumber,
    };
    const byAgent = await put('/proxy/agency/softphone/settings', agent, valid);
    expect(byAgent.statusCode).toBe(403);
    expect(byAgent.json().message).toMatch(/Insufficient permissions/);
    expect((await get('/proxy/agency/softphone/settings', agent)).statusCode).toBe(200);

    const badCaller = await put('/proxy/agency/softphone/settings', supervisor, { ...valid, default_caller_id: '+919999999999' });
    expect(badCaller.statusCode).toBe(400);
    expect(badCaller.json()).toMatchObject({ code: 'settings_invalid', details: [{ path: 'default_caller_id' }] });
    const badProfile = await put('/proxy/agency/softphone/settings', supervisor, { ...valid, analysis_profile_id: randomUUID() });
    expect(badProfile.json()).toMatchObject({ code: 'settings_invalid', details: [{ path: 'analysis_profile_id' }] });
    const badField = await put('/proxy/agency/softphone/settings', supervisor, {
      ...valid, call_fields: [{ key: 'Bad Key', label: 'x', type: 'text' }],
    });
    expect(badField.json().details.map((d: { path: string }) => d.path)).toContain('call_fields[0].key');
    const badCatalog = await put('/proxy/agency/softphone/settings', supervisor, { ...valid, disposition_catalog: [{ label: 'no code' }] });
    expect(badCatalog.json().details.map((d: { path: string }) => d.path).some((p: string) => p.startsWith('disposition_catalog[0]'))).toBe(true);

    const saved = await put('/proxy/agency/softphone/settings', supervisor, { ...valid, updated_at: 'ignored' });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json().settings).toMatchObject({ ...valid, updated_at: expect.any(String) });
    const read = await get('/proxy/agency/softphone/settings', agent);
    expect(read.json().settings.call_fields).toEqual(valid.call_fields);
    // The latest write's row (the DNC test above toggled agents_may_override_dnc, SEC1).
    const row = (await auditRows('agency_softphone_settings.updated')).at(-1);
    expect(row).toMatchObject({ user_id: supervisor.id, resource_type: 'agency_softphone_settings', campaign_id: null });
    expect(row.details.changed).toEqual(['disposition_catalog', 'call_fields', 'record_calls', 'default_caller_id']);

    // The field set is now in force on a dial: an unknown key is refused, through HTTP.
    const sp = await openSoftphone(agent);
    const placed = await post('/proxy/agency/softphone/calls', agent, { session_id: sp.sessionId, to: '+919811200040', fields: { nope: 1 } });
    expect(placed.statusCode).toBe(400);
    expect(placed.json()).toMatchObject({ code: 'fields_invalid', details: [{ path: expect.stringContaining('nope') }] });
    // Back to defaults for the other tests.
    await put('/proxy/agency/softphone/settings', supervisor, {
      disposition_catalog: [], call_fields: [], analysis_profile_id: null, record_calls: false, default_caller_id: null,
    });
    expect((await post(`/proxy/agency/sessions/${sp.sessionId}/leave`, agent)).statusCode).toBe(200);
  }, 30_000);

  it('isolation, the recording route\'s gates and the flag', async () => {
    const agent = await user(tenant, account, 'agent');
    const colleague = await user(tenant, account, 'agent');
    const { sessionId, station } = await openSoftphone(agent);
    const placed = await post('/proxy/agency/softphone/calls', agent, { session_id: sessionId, to: '+919811200050' });
    expect(placed.statusCode, placed.body).toBe(201);
    const callId = placed.json().id as string;
    const leg = await legOf(callId);

    // Another tenant's supervisor, and a sibling account's: the call does not exist for them.
    const foreign = await get(`/proxy/agency/softphone/calls/${callId}`, foreignSupervisor, otherAccount, otherTenant);
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json().code).toBe('call_not_found');
    expect((await get(`/proxy/agency/softphone/calls/${callId}`, siblingSupervisor, sibling)).statusCode).toBe(404);
    expect((await post(`/proxy/agency/softphone/calls/${callId}/hangup`, foreignSupervisor, {}, otherAccount, otherTenant)).statusCode).toBe(404);
    // A malformed id is the same not-found, never a 22P02.
    const malformed = await get('/proxy/agency/softphone/calls/not-a-uuid', agent);
    expect(malformed.statusCode).toBe(404);
    expect(malformed.json().code).toBe('call_not_found');

    // Recording: supervise-only, the agent's own call included (RBAC 403); a supervisor →
    // past the gates (no recording on a fake carrier: 404 without a code); an account
    // without allow_recording → 403.
    const own = await get(`/proxy/agency/softphone/calls/${callId}/recording`, agent);
    expect(own.statusCode).toBe(403);
    expect(own.json().message).toMatch(/Insufficient permissions/);
    expect((await get(`/proxy/agency/softphone/calls/${callId}/recording`, colleague)).statusCode).toBe(403);
    const sup = await get(`/proxy/agency/softphone/calls/${callId}/recording`, supervisor);
    expect(sup.statusCode).toBe(404);
    expect(sup.headers['content-type']).toMatch(/json/);
    expect(sup.json().code).toBeUndefined();
    const noRecording = await get(`/proxy/agency/softphone/calls/${callId}/recording`, siblingSupervisor, sibling);
    expect(noRecording.statusCode).toBe(403);
    expect(noRecording.json()).toEqual({ error: 'capability_disabled', capability: 'agency.recording' });

    // The flag, off for one account: starting work answers softphone_disabled; bootstrap
    // answers, saying so (the routes that finish a call are not gated, §6).
    const off = await get('/proxy/agency/softphone/bootstrap', darkAgent, dark);
    expect(off.statusCode).toBe(200);
    expect(off.json()).toMatchObject({ softphone_enabled: false, session: null, call: null });
    const dial = await post('/proxy/agency/softphone/sessions', darkAgent, {}, dark);
    expect(dial.statusCode).toBe(403);
    expect(dial.json().code).toBe('softphone_disabled');
    expect((await get('/proxy/agency/softphone/bootstrap', agent)).json().softphone_enabled).toBe(true);

    ringOut(leg);
    await waitFor('settled frame', () => lastCall(station)?.settled_at);
    expect((await post(`/proxy/agency/sessions/${sessionId}/leave`, agent)).statusCode).toBe(200);
  }, 30_000);

  it('an account whose recording is off: the call does not ask for one, though the soft-phone settings record', async () => {
    // Settings saved while the account could record, then the account's recording turned off:
    // the call's own `recording_requested` (the badge, customer history's "Recording expired")
    // takes the account ceiling, as the media leg does.
    const pool = getTestPool();
    const before = (await pool.query<{ record_calls: boolean }>(
      'SELECT record_calls FROM agency_softphone_settings WHERE tenant_id = $1 AND account_id = $2', [tenant, account])).rows[0];
    await pool.query(
      `INSERT INTO agency_softphone_settings (tenant_id, account_id, record_calls) VALUES ($1, $2, true)
       ON CONFLICT (tenant_id, account_id) DO UPDATE SET record_calls = true`, [tenant, account]);
    await pool.query('UPDATE account_settings SET allow_recording = false WHERE tenant_id = $1 AND account_id = $2', [tenant, account]);
    accountSettingsRepository.invalidate(tenant, account);
    try {
      const agent = await user(tenant, account, 'agent');
      const { sessionId, station } = await openSoftphone(agent);
      const placed = await post('/proxy/agency/softphone/calls', agent, { session_id: sessionId, to: '+919811200051' });
      expect(placed.statusCode, placed.body).toBe(201);
      expect(placed.json().recording_requested).toBe(false);
      const callId = placed.json().id as string;
      const leg = await legOf(callId);
      expect((await manualRow(callId)).recording_requested).toBe(false);
      const { rows: [media] } = await pool.query('SELECT recording_requested FROM agency_calls WHERE id = $1', [leg]);
      expect(media).toEqual({ recording_requested: false });

      ringOut(leg);
      await waitFor('settled frame', () => lastCall(station)?.settled_at);
      expect((await post(`/proxy/agency/sessions/${sessionId}/leave`, agent)).statusCode).toBe(200);
    } finally {
      await pool.query('UPDATE account_settings SET allow_recording = true WHERE tenant_id = $1 AND account_id = $2', [tenant, account]);
      accountSettingsRepository.invalidate(tenant, account);
      if (before) {
        await pool.query('UPDATE agency_softphone_settings SET record_calls = $3 WHERE tenant_id = $1 AND account_id = $2',
          [tenant, account, before.record_calls]);
      } else {
        await pool.query('DELETE FROM agency_softphone_settings WHERE tenant_id = $1 AND account_id = $2', [tenant, account]);
      }
    }
  }, 30_000);

  // ── Review round 3 (PR review): leaving the soft phone, the reserved break ──────────

  /** A campaign session switched to the soft phone, with no call on it. */
  async function campaignSessionOnSoftphone(agent: Who, campaignId: string) {
    const joined = await joinStaffed(agent, campaignId);
    expect(joined.statusCode, joined.body).toBe(201);
    const sessionId = joined.json().session_id as string;
    const station = await connect(joined.json().station_ws_url);
    const switched = await post(`/proxy/agency/sessions/${sessionId}/softphone`, agent);
    expect(switched.statusCode, switched.body).toBe(200);
    expect(switched.json()).toMatchObject({ state: 'break', break_reason: 'soft_phone' });
    return { sessionId, station };
  }

  it('available from the soft phone: a refused Redis write or a claim that will not clear is 503, nothing written or audited', async () => {
    const agent = await user(tenant, account, 'agent');
    const campaign = await insertAgencyCampaign({ status: 'paused', tenant_id: tenant, account_id: account });
    const { sessionId } = await campaignSessionOnSoftphone(agent, campaign.id);
    const exits = async () => (await auditRows('agency_session.softphone_ended', sessionId)).length;

    // (a) Redis does not take the write.
    const set = vi.spyOn(runtime.agents, 'set').mockResolvedValueOnce('unavailable');
    const down = await post(`/proxy/agency/sessions/${sessionId}/available`, agent);
    set.mockRestore();
    expect(down.statusCode, down.body).toBe(503);
    expect(down.json()).toMatchObject({ code: 'dial_failed' });
    expect(down.json()).not.toHaveProperty('softphone_audit');
    expect(await sessionRow(sessionId)).toEqual({ state: 'break', break_reason: 'soft_phone' });
    expect(await exits()).toBe(0);

    // (b) A stale `manual` claim the release cannot clear: the Lua guard keeps refusing
    // with no call owed. It is not "Redis was down": Redis still says `break`.
    await getTestRedis().hset(leaseKey(sessionId), 'manual', randomUUID());
    const release = vi.spyOn(runtime.agents, 'releaseManual').mockResolvedValue(false);
    const stuck = await post(`/proxy/agency/sessions/${sessionId}/available`, agent);
    release.mockRestore();
    expect(stuck.statusCode, stuck.body).toBe(503);
    expect(stuck.json()).toMatchObject({ code: 'dial_failed' });
    expect((await runtime.agents.get(sessionId))?.state).toBe('break');
    expect(await sessionRow(sessionId)).toEqual({ state: 'break', break_reason: 'soft_phone' });
    expect(await exits()).toBe(0);

    // With the release working again, the stale claim clears and the agent goes available.
    const ok = await post(`/proxy/agency/sessions/${sessionId}/available`, agent);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(await exits()).toBe(1);

    // (c) The same stuck claim on an ordinary break (not the soft phone): still refused,
    // because Redis keeps the agent on `break` — it is not "Redis was down".
    expect((await post(`/proxy/agency/sessions/${sessionId}/break`, agent, { reason: 'lunch' })).statusCode).toBe(200);
    await getTestRedis().hset(leaseKey(sessionId), 'manual', randomUUID());
    const stuckRelease = vi.spyOn(runtime.agents, 'releaseManual').mockResolvedValue(false);
    const onLunch = await post(`/proxy/agency/sessions/${sessionId}/available`, agent);
    stuckRelease.mockRestore();
    expect(onLunch.statusCode, onLunch.body).toBe(503);
    expect(onLunch.json()).toMatchObject({ code: 'dial_failed' });
    expect(await sessionRow(sessionId)).toEqual({ state: 'break', break_reason: 'lunch' });
    expect((await post(`/proxy/agency/sessions/${sessionId}/available`, agent)).statusCode).toBe(200);
    expect((await post(`/proxy/agency/sessions/${sessionId}/leave`, agent)).statusCode).toBe(200);
  }, 30_000);

  it('a break taken from the soft phone while a dial holds the session row waits for it, then refuses manual_call_live', async () => {
    const agent = await user(tenant, account, 'agent');
    const campaign = await insertAgencyCampaign({ status: 'paused', tenant_id: tenant, account_id: account });
    const { sessionId } = await campaignSessionOnSoftphone(agent, campaign.id);

    // The dial's transaction (`placeCall` step 3): the session row locked, the call not
    // yet inserted. The break is pressed now, so it reads no owed call before it waits.
    const dial = await getTestPool().connect();
    let callId: string;
    try {
      await dial.query('BEGIN');
      await dial.query('SELECT id FROM agency_agent_sessions WHERE id = $1 FOR UPDATE', [sessionId]);
      const lunch = post(`/proxy/agency/sessions/${sessionId}/break`, agent, { reason: 'lunch' });
      await waitFor('the break waiting on the session row', async () => {
        const { rows } = await getTestPool().query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`);
        return rows[0]!.n > 0;
      });
      const { rows } = await dial.query<{ id: string }>(
        `INSERT INTO agency_manual_calls (tenant_id, account_id, session_id, agent_user_id, destination_e164, caller_id)
         VALUES ($1, $2, $3, $4, '+919811200090', $5) RETURNING id`,
        [tenant, account, sessionId, agent.id, accountNumber],
      );
      callId = rows[0]!.id;
      await dial.query('COMMIT');
      const refused = await lunch;
      expect(refused.statusCode, refused.body).toBe(409);
      expect(refused.json()).toMatchObject({ code: 'manual_call_live', call: { id: callId } });
    } finally {
      dial.release();
    }
    expect(await sessionRow(sessionId)).toEqual({ state: 'break', break_reason: 'soft_phone' });
    expect((await runtime.agents.get(sessionId))?.state).toBe('break');

    await getTestPool().query(
      `UPDATE agency_manual_calls SET state = 'ended', ended_at = now(), settled_at = now() WHERE id = $1`, [callId]);
    await runtime.agents.releaseManual(sessionId, callId);
    expect((await post(`/proxy/agency/sessions/${sessionId}/leave`, agent)).statusCode).toBe(200);
  }, 30_000);

  it('a dial whose session left the soft phone after its first read refuses not_on_softphone under the row lock', async () => {
    const agent = await user(tenant, account, 'agent');
    const campaign = await insertAgencyCampaign({ status: 'paused', tenant_id: tenant, account_id: account });
    const { sessionId } = await campaignSessionOnSoftphone(agent, campaign.id);

    // A `/break` to lunch commits between the dial's read of the session and its lock
    // (Redis says `break` either way).
    const original = agencySoftphoneSettingsRepository.get.bind(agencySoftphoneSettingsRepository);
    const spy = vi.spyOn(agencySoftphoneSettingsRepository, 'get').mockImplementationOnce(async (t, a) => {
      expect((await agencyAgentSessionRepository.setBreakLeavingSoftphone(sessionId, 'lunch')).ok).toBe(true);
      return original(t, a);
    });
    const placed = await post('/proxy/agency/softphone/calls', agent, { session_id: sessionId, to: '+919811200091' });
    spy.mockRestore();
    expect(placed.statusCode, placed.body).toBe(409);
    expect(placed.json()).toMatchObject({ code: 'not_on_softphone' });
    const { rows } = await getTestPool().query('SELECT id FROM agency_manual_calls WHERE session_id = $1', [sessionId]);
    expect(rows).toEqual([]);
    expect(await runtime.agents.manualCallOf(sessionId)).toBeNull();
    expect((await post(`/proxy/agency/sessions/${sessionId}/leave`, agent)).statusCode).toBe(200);
  }, 30_000);

  it('CL1: a Missed row\'s Call back is linked to it; a link that does not hold is dropped, and the call is placed all the same', async () => {
    const agent = await user(tenant, account, 'agent');
    const { sessionId, station } = await openSoftphone(agent);
    /** A Missed row: an ended inbound call that reached nobody. */
    const missed = async (t: string, a: string, from: string | null): Promise<string> => (await getTestPool().query(
      `INSERT INTO agency_inbound_calls (tenant_id, account_id, provider, provider_call_id, from_e164, to_e164, state, outcome,
              arrived_at, ended_at, settled_at, follow_up_status, follow_up_reason)
       VALUES ($1, $2, 'plivo', $3, $4, '+14155550100', 'ended', 'closed', now() - interval '1 hour', now() - interval '1 hour',
               now() - interval '1 hour', 'open', 'closed') RETURNING id`, [t, a, `CA-${randomUUID()}`, from])).rows[0].id as string;
    const caller = '+919811200070';
    const theirs = await missed(tenant, account, caller);
    const siblings = await missed(tenant, sibling, caller);
    const foreign = await missed(otherTenant, otherAccount, caller);

    /** Place a call with a link, let it ring out, and answer what the row kept. */
    const place = async (to: string, link: unknown): Promise<string | null> => {
      const placed = await post('/proxy/agency/softphone/calls', agent, { session_id: sessionId, to, callback_of_inbound_call_id: link });
      expect(placed.statusCode, placed.body).toBe(201);
      const callId = placed.json().id as string;
      ringOut(await legOf(callId));
      await waitFor('ended', () => lastCall(station)?.id === callId && lastCall(station)?.state === 'ended');
      await waitFor('settled', async () => (await manualRow(callId)).settled_at !== null);
      return (await manualRow(callId)).callback_of_inbound_call_id as string | null;
    };

    // The account's Missed row, from the number dialled: kept.
    expect(await place(caller, theirs)).toBe(theirs);
    // The agent changed the number on the pad: the call is not that row's call back.
    expect(await place('+919811200071', theirs)).toBeNull();
    // Another account's row, another tenant's, and an id that names nothing.
    expect(await place(caller, siblings)).toBeNull();
    expect(await place(caller, foreign)).toBeNull();
    expect(await place(caller, randomUUID())).toBeNull();
    // No link asked for.
    expect(await place(caller, undefined)).toBeNull();
    // Not an id at all: dropped like any link that does not hold, never a refusal (CL15), and
    // dropped before the database is asked (a non-UUID at a `uuid` cast is an error, not an answer).
    const probe = vi.spyOn(agencyInboundCallRepository, 'isMissedCallFrom');
    try {
      expect(await place(caller, 'nope')).toBeNull();
      expect(await place(caller, '')).toBeNull();
      expect(await place(caller, null)).toBeNull();
      expect(probe).not.toHaveBeenCalled();
      // An id is asked about.
      expect(await place(caller, theirs)).toBe(theirs);
      expect(probe).toHaveBeenCalledTimes(1);
    } finally {
      probe.mockRestore();
    }
    expect((await post(`/proxy/agency/sessions/${sessionId}/leave`, agent)).statusCode).toBe(200);
  }, 60_000);

  it('every call must belong to a campaign (docs/call-log.md §5): an untagged dial is refused for agent and supervisor alike, before the fields; a call already owing its outcome finishes; every Do Not Call is the account\'s (SEC5)', async () => {
    const agent = await user(tenant, account, 'agent');
    const boss = await user(tenant, account, 'account_admin');
    // `[]` is the built-in catalog, whose `do_not_call` suppresses.
    const campaign = await insertAgencyCampaign({ status: 'paused', tenant_id: tenant, account_id: account, disposition_catalog: '[]' });
    await staff(campaign.id, agent.id);
    const onList = '+919811200301';
    await insertAgencyContact(campaign.id, { tenant_id: tenant, account_id: account, phone_e164: onList });
    const { sessionId, station } = await openSoftphone(agent);
    const calls = async () => Number((await getTestPool().query(
      'SELECT count(*) AS n FROM agency_manual_calls WHERE session_id = $1', [sessionId])).rows[0].n);
    const dncRows = async (phone: string) => (await getTestPool().query(
      'SELECT campaign_id, account_id, origin_campaign_id FROM dnc_entries WHERE tenant_id = $1 AND phone_e164 = $2', [tenant, phone])).rows;
    /** Place, answer, hang up: the call owes its outcome. */
    const talk = async (body: Record<string, unknown>): Promise<string> => {
      const placed = await post('/proxy/agency/softphone/calls', agent, { session_id: sessionId, ...body });
      expect(placed.statusCode, placed.body).toBe(201);
      const callId = placed.json().id as string;
      const leg = await legOf(callId);
      answer(leg);
      await waitFor('bridged', () => lastCall(station)?.id === callId && lastCall(station)?.state === 'bridged');
      expect((await post(`/proxy/agency/softphone/calls/${callId}/hangup`, agent)).statusCode).toBe(200);
      await carrierEnded(leg);
      await waitFor('awaiting outcome', () => lastCall(station)?.id === callId && lastCall(station)?.requires_disposition);
      return callId;
    };

    try {
      expect((await get('/proxy/agency/softphone/bootstrap', agent)).json().campaign_required).toBe(false);
      expect((await get('/proxy/agency/softphone/settings', agent)).json().campaign_required).toBe(false);
      // A call logged to no campaign, placed while that is still allowed, owing its outcome...
      const before = await talk({ to: '+919811200300' });

      // ...when the account admin switches the rule on.
      const on = await put('/proxy/agency/call-settings', supervisor, { require_campaign: true });
      expect(on.statusCode, on.body).toBe(200);
      expect((await get('/proxy/agency/softphone/bootstrap', agent)).json().campaign_required).toBe(true);
      expect((await get('/proxy/agency/softphone/settings', agent)).json().campaign_required).toBe(true);

      // CL19: it finishes as it is.
      const finished = await post(`/proxy/agency/softphone/calls/${before}/disposition`, agent, { code: 'voicemail' });
      expect(finished.statusCode, finished.body).toBe(200);
      expect(await manualRow(before)).toMatchObject({ campaign_id: null, disposition_code: 'voicemail' });

      // A dial with no campaign: refused, nothing written, the message an older app shows.
      const placedBefore = await calls();
      for (const body of [{ to: '+919811200302' }, { to: '+919811200302', campaign_id: null }]) {
        const refused = await post('/proxy/agency/softphone/calls', agent, { session_id: sessionId, ...body });
        expect(refused.statusCode, refused.body).toBe(409);
        expect(refused.json()).toMatchObject({
          error: 'Conflict', code: 'campaign_required',
          message: 'Choose a campaign before you dial. Every call in this account must belong to a campaign.',
        });
      }
      // Before the fields are judged: a field no setting declares is `fields_invalid` only once a campaign is named.
      const bothWrong = await post('/proxy/agency/softphone/calls', agent, { session_id: sessionId, to: '+919811200302', fields: { nope: 'x' } });
      expect(bothWrong.json()).toMatchObject({ code: 'campaign_required' });
      const fieldsOnly = await post('/proxy/agency/softphone/calls', agent,
        { session_id: sessionId, to: '+919811200302', campaign_id: campaign.id, fields: { nope: 'x' } });
      expect(fieldsOnly.json()).toMatchObject({ code: 'fields_invalid' });
      expect(await calls()).toBe(placedBefore);

      // CL5: a supervisor is not exempt.
      const theirs = await openSoftphone(boss);
      const supRefused = await post('/proxy/agency/softphone/calls', boss, { session_id: theirs.sessionId, to: '+919811200302' });
      expect(supRefused.statusCode, supRefused.body).toBe(409);
      expect(supRefused.json()).toMatchObject({ code: 'campaign_required' });
      expect((await post(`/proxy/agency/sessions/${theirs.sessionId}/leave`, boss)).statusCode).toBe(200);

      // CL6: logged to the campaign, the number on no list. The campaign is only where the call is
      // filed, so its "Do not call" covers the account, and the audit says so.
      const offList = '+919811200303';
      const filed = await talk({ to: offList, campaign_id: campaign.id });
      expect(await manualRow(filed)).toMatchObject({ campaign_id: campaign.id, contact_id: null });
      const suppressed = await post(`/proxy/agency/softphone/calls/${filed}/disposition`, agent, { code: 'do_not_call' });
      expect(suppressed.statusCode, suppressed.body).toBe(200);
      expect(await dncRows(offList)).toEqual([{ campaign_id: null, account_id: account, origin_campaign_id: null }]);
      const created = (await auditRows('dnc_entry.created')).filter((r) => r.details?.manual_call_id === filed);
      expect(created).toHaveLength(1);
      expect(created[0].details).toMatchObject({ scope: 'account' });
      // Mark DNC on the same kind of call says and writes the same.
      const marked = await post(`/proxy/agency/softphone/calls/${filed}/dnc`, agent, {});
      expect(marked.json()).toMatchObject({ scope: 'account', dnc_recorded: true });

      // A number on the campaign's own list is now the account's too (SEC5 supersedes B8).
      const matched = await talk({ to: onList, campaign_id: campaign.id });
      expect((await manualRow(matched)).contact_id).not.toBeNull();
      const own = await post(`/proxy/agency/softphone/calls/${matched}/disposition`, agent, { code: 'do_not_call' });
      expect(own.statusCode, own.body).toBe(200);
      // The tag whose list holds the number is the mark's origin: Insights still counts it there (0106).
      expect(await dncRows(onList)).toEqual([{ campaign_id: null, account_id: account, origin_campaign_id: campaign.id }]);

      // Switched off again, a dial with no campaign is placed as before.
      expect((await put('/proxy/agency/call-settings', supervisor, { require_campaign: false })).statusCode).toBe(200);
      const free = await post('/proxy/agency/softphone/calls', agent, { session_id: sessionId, to: '+919811200304' });
      expect(free.statusCode, free.body).toBe(201);
      ringOut(await legOf(free.json().id));
      await waitFor('settled', async () => (await manualRow(free.json().id)).settled_at !== null);
    } finally {
      await getTestPool().query('DELETE FROM agency_call_settings WHERE tenant_id = $1', [tenant]);
    }
    expect((await post(`/proxy/agency/sessions/${sessionId}/leave`, agent)).statusCode).toBe(200);
  }, 60_000);

  it('the soft phone\'s reserved break is refused on /break and in a campaign\'s break catalog', async () => {
    const agent = await user(tenant, account, 'agent');
    const campaign = await insertAgencyCampaign({
      status: 'paused', tenant_id: tenant, account_id: account,
      break_reasons: JSON.stringify([{ code: 'lunch', label: 'Lunch' }, { code: 'soft_phone', label: 'Sneaky' }]),
    });
    const joined = await joinStaffed(agent, campaign.id);
    expect(joined.statusCode, joined.body).toBe(201);
    const sessionId = joined.json().session_id as string;
    expect(joined.json().break_reasons).toEqual([{ code: 'lunch', label: 'Lunch' }]);
    await connect(joined.json().station_ws_url);
    expect((await post(`/proxy/agency/sessions/${sessionId}/available`, agent)).statusCode).toBe(200);

    const sneaky = await post(`/proxy/agency/sessions/${sessionId}/break`, agent, { reason: 'soft_phone' });
    expect(sneaky.statusCode, sneaky.body).toBe(400);
    expect(sneaky.json()).toMatchObject({ code: 'unknown_break_reason', allowed_codes: ['lunch'] });
    expect((await runtime.agents.get(sessionId))?.state).toBe('available');
    expect(await auditRows('agency_session.softphone_started', sessionId)).toEqual([]);

    const write = await patch(`/proxy/agency/campaigns/${campaign.id}`, supervisor, {
      break_reasons: [{ code: 'soft_phone', label: 'Soft phone' }],
    });
    expect(write.statusCode, write.body).toBe(400);
    expect(write.body).toContain('break_reasons');
    await runtime.agents.set(sessionId, 'break');
    expect((await post(`/proxy/agency/sessions/${sessionId}/leave`, agent)).statusCode).toBe(200);
  }, 30_000);

  it('a suppress outcome on a tagged call takes every roster row with the number off the tag, as Mark DNC does', async () => {
    const agent = await user(tenant, account, 'agent');
    // `[]` is the built-in catalog, whose `do_not_call` suppresses.
    const campaign = await insertAgencyCampaign({ status: 'paused', tenant_id: tenant, account_id: account, disposition_catalog: '[]' });
    await staff(campaign.id, agent.id);
    const phone = '+919811200092';
    const first = await insertAgencyContact(campaign.id, { tenant_id: tenant, account_id: account, phone_e164: phone });
    const twin = await insertAgencyContact(campaign.id, { tenant_id: tenant, account_id: account, phone_e164: phone });
    const other = await insertAgencyContact(campaign.id, { tenant_id: tenant, account_id: account, phone_e164: '+919811200093' });
    const { sessionId, station } = await openSoftphone(agent);

    const placed = await post('/proxy/agency/softphone/calls', agent, { session_id: sessionId, to: phone, campaign_id: campaign.id });
    expect(placed.statusCode, placed.body).toBe(201);
    const callId = placed.json().id as string;
    const leg = await legOf(callId);
    answer(leg);
    await waitFor('bridged', () => lastCall(station)?.state === 'bridged');
    expect((await post(`/proxy/agency/softphone/calls/${callId}/hangup`, agent)).statusCode).toBe(200);
    await carrierEnded(leg);
    await waitFor('awaiting outcome', () => lastCall(station)?.requires_disposition);

    const outcome = await post(`/proxy/agency/softphone/calls/${callId}/disposition`, agent, { code: 'do_not_call' });
    expect(outcome.statusCode, outcome.body).toBe(200);
    expect(outcome.json()).toMatchObject({ contact_state: 'suppressed' });
    const { rows } = await getTestPool().query<{ id: string; state: string }>(
      'SELECT id, state FROM agency_contacts WHERE campaign_id = $1', [campaign.id]);
    const states = Object.fromEntries(rows.map((r) => [r.id, r.state]));
    expect(states).toEqual({ [first.id as string]: 'suppressed', [twin.id as string]: 'suppressed', [other.id as string]: 'pending' });
    expect((await post(`/proxy/agency/sessions/${sessionId}/leave`, agent)).statusCode).toBe(200);
  }, 30_000);

  it('the bootstrap shows a tagged campaign\'s profile by the dial\'s rule: the campaign\'s, else the soft-phone settings\'', async () => {
    const agent = await user(tenant, account, 'agent');
    const { rows: [profile] } = await getTestPool().query<{ id: string }>(
      `INSERT INTO call_analysis_profiles (tenant_id, account_id, name, is_active) VALUES ($1, $2, $3, true) RETURNING id`,
      [tenant, account, `Soft-phone profile ${randomUUID().slice(0, 6)}`]);
    const plain = await insertAgencyCampaign({ status: 'paused', tenant_id: tenant, account_id: account });
    await staff(plain.id, agent.id);
    const before = await agencySoftphoneSettingsRepository.get(tenant, account);
    await agencySoftphoneSettingsRepository.upsert(tenant, account, {
      disposition_catalog: before.disposition_catalog, call_fields: before.call_fields,
      analysis_profile_id: profile!.id, record_calls: before.record_calls, default_caller_id: before.default_caller_id,
    });
    try {
      const boot = await get('/proxy/agency/softphone/bootstrap', agent);
      expect(boot.statusCode, boot.body).toBe(200);
      const tagged = boot.json().taggable_campaigns.find((c: { campaign_id: string }) => c.campaign_id === plain.id);
      expect(tagged.analysis_profile).toMatchObject({ id: profile!.id });
      expect(boot.json().untagged.analysis_profile).toMatchObject({ id: profile!.id });
    } finally {
      await agencySoftphoneSettingsRepository.upsert(tenant, account, {
        disposition_catalog: before.disposition_catalog, call_fields: before.call_fields,
        analysis_profile_id: before.analysis_profile_id, record_calls: before.record_calls, default_caller_id: before.default_caller_id,
      });
    }
  }, 30_000);

  it('DN4: a tagged call goes out from the contact owner\'s dedicated number; another agent\'s number is never used for a contact not theirs', async () => {
    const owner = await user(tenant, account, 'agent');
    const holder = await user(tenant, account, 'agent');
    const dialler = await user(tenant, account, 'agent');
    const ROTATION = '+919000000011';
    const OWNERS = '+919000000012';
    const HOLDERS = '+919000000013';
    const campaign = await insertAgencyCampaign({
      status: 'paused', tenant_id: tenant, account_id: account, disposition_catalog: CATALOG,
      caller_ids: [ROTATION, OWNERS, HOLDERS], assignment_mode: 'pool',
    });
    for (const who of [owner, holder, dialler]) await staff(campaign.id, who.id);
    // Set after the staffing began, so both dedications are effective (DN1).
    await getTestPool().query(
      `INSERT INTO agency_campaign_agent_caller_ids (tenant_id, account_id, campaign_id, user_id, caller_id, set_at)
       VALUES ($1, $2, $3, $4, $5, clock_timestamp()), ($1, $2, $3, $6, $7, clock_timestamp())`,
      [tenant, account, campaign.id, owner.id, OWNERS, holder.id, HOLDERS],
    );
    const owned = await insertAgencyContact(campaign.id, {
      tenant_id: tenant, account_id: account, phone_e164: '+919811209101', assigned_user_id: owner.id, assigned_at: new Date(),
    });
    const unowned = await insertAgencyContact(campaign.id, { tenant_id: tenant, account_id: account, phone_e164: '+919811209102' });
    const { sessionId, station } = await openSoftphone(dialler);

    /** Place, check what was dialled (response, call row, carrier), then settle the call. */
    async function dialAndSettle(to: string, requested: string, expected: string, contactId: string) {
      const placed = await post('/proxy/agency/softphone/calls', dialler, {
        session_id: sessionId, to, campaign_id: campaign.id, caller_id: requested,
      });
      expect(placed.statusCode, placed.body).toBe(201);
      const call = placed.json();
      expect(call).toMatchObject({ caller_id: expected, contact: { contact_id: contactId } });
      expect((await manualRow(call.id)).caller_id).toBe(expected);
      const leg = await legOf(call.id);
      expect(mocks.fakeAdapter.initiateCall).toHaveBeenCalledWith(expect.objectContaining({ callId: leg, from: expected }));
      answer(leg);
      await waitFor('bridged', () => lastCall(station)?.state === 'bridged');
      expect((await post(`/proxy/agency/softphone/calls/${call.id}/hangup`, dialler)).statusCode).toBe(200);
      await carrierEnded(leg);
      await waitFor('awaiting outcome', () => lastCall(station)?.requires_disposition);
      const outcome = await post(`/proxy/agency/softphone/calls/${call.id}/disposition`, dialler, { code: 'interested' });
      expect(outcome.statusCode, outcome.body).toBe(200);
    }

    // The owner's contact, a rotation number requested: the owner's number wins.
    await dialAndSettle('+919811209101', ROTATION, OWNERS, owned.id as string);
    // An unowned contact, another agent's dedicated number requested: the rotation instead.
    await dialAndSettle('+919811209102', HOLDERS, ROTATION, unowned.id as string);

    // Outside the campaign's caller IDs: still refused, with the set.
    const outside = await post('/proxy/agency/softphone/calls', dialler, {
      session_id: sessionId, to: '+919811209102', campaign_id: campaign.id, caller_id: accountNumber,
    });
    expect(outside.statusCode, outside.body).toBe(400);
    expect(outside.json()).toMatchObject({ code: 'caller_id_not_allowed', allowed_codes: [ROTATION, OWNERS, HOLDERS] });
    expect((await post(`/proxy/agency/sessions/${sessionId}/leave`, dialler)).statusCode).toBe(200);
  }, 40_000);

  // ── Finding 1, the restart variant: last in the file, because it restarts the runtime ──
  //
  // The same owed outcome across a server restart: the old process's station closes, the
  // runtime stops, the lease lapses while it is down, and the new runtime's startup reaper
  // writes every session `offline` (`markAllOffline`). The voice engine is kept: an ended
  // call holds nothing in the bridge. The reconnect must land on the soft phone with the
  // claim re-taken, and `available` must refuse.
  it('a server restart with the lease lapsed keeps an agent owing a soft-phone outcome out of the pool', async () => {
    const agent = await user(tenant, account, 'agent');
    const campaign = await insertAgencyCampaign({ status: 'paused', tenant_id: tenant, account_id: account, disposition_catalog: CATALOG });
    const { sessionId, station, callId } = await campaignSessionOwingAnOutcome(agent, campaign.id, '+919811200070');

    await drop(station);
    await offlineEverywhere(sessionId);
    if (stopAgency) await stopAgency();
    stopAgency = null;
    await resetAgencyRuntimeForTests();
    await getTestRedis().del(leaseKey(sessionId));
    stopAgency = await startAgency(ctx);
    runtime = getAgencyRuntime()!;
    expect((await sessionRow(sessionId)).state).toBe('offline');
    expect(await runtime.agents.get(sessionId)).toBeNull();

    const rejoined = await joinStaffed(agent, campaign.id);
    expect(rejoined.statusCode, rejoined.body).toBe(201); // the campaign join is always 201
    expect(rejoined.json()).toMatchObject({ session_id: sessionId, state: 'break' });
    const back = await connect(rejoined.json().station_ws_url);
    expect(await waitFor('the owed call after ready', () => lastCall(back))).toMatchObject({ id: callId, requires_disposition: true });
    expect(await runtime.agents.manualCallOf(sessionId)).toBe(callId);

    const available = await post(`/proxy/agency/sessions/${sessionId}/available`, agent);
    expect(available.statusCode, available.body).toBe(409);
    expect(available.json()).toMatchObject({ code: 'manual_call_live', call: { id: callId } });
    const forced = await post(`/proxy/agency/sessions/${sessionId}/force-available`, supervisor);
    expect(forced.statusCode, forced.body).toBe(409);
    expect(forced.json()).toMatchObject({ code: 'manual_call_live', call: { id: callId } });
    expect((await runtime.agents.get(sessionId))?.state).toBe('break');
    expect((await get('/proxy/agency/softphone/bootstrap', agent)).json().session).toMatchObject({ on_softphone: true });

    expect((await post(`/proxy/agency/softphone/calls/${callId}/disposition`, agent, { code: 'voicemail' })).statusCode).toBe(200);
    const nowAvailable = await post(`/proxy/agency/sessions/${sessionId}/available`, agent);
    expect(nowAvailable.statusCode, nowAvailable.body).toBe(200);
    await runtime.agents.set(sessionId, 'break');
    expect((await post(`/proxy/agency/sessions/${sessionId}/leave`, agent)).statusCode).toBe(200);
  }, 40_000);
});
