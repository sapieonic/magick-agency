import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * The soft phone's runtime end to end (docs/softphone.md §4, §5): the real app on
 * loopback (real station WebSocket upgrades), the real bridge and guard host over
 * real Redis and Postgres, the real `AgencyRuntime` with its `ManualDialer`,
 * `SoftphoneService`, reaper and pacing engine. Only the carrier is faked, as in
 * `runtime-e2e.test.ts`: a stub VoiceLink adapter, with the PSTN leg and the
 * carrier webhook driven through the bridge's own entry points.
 *
 * The HTTP routes are the API layer's (not built here): each step calls the
 * `runtime.softphone` method the route will call.
 *
 * Every test uses its own agent (one live session per agent) and its
 * own campaign; campaigns that only tag manual calls stay `draft`, so the pacing
 * engine never dials their rosters.
 */

vi.hoisted(() => {
  process.env['FF_AGENCY_DIALER'] = 'true';
  process.env['MAX_CONCURRENT_CALLS'] = '20';
  process.env['VOICELINK_WEBHOOK_BASE_URL'] = 'https://agency.test/api/v1/webhooks/voicelink';
  process.env['PLIVO_WEBHOOK_BASE_URL'] = 'https://agency.test/api/v1/webhooks/plivo';
});

const { fakeAdapter, fakePlivo } = vi.hoisted(() => ({
  fakeAdapter: {
    name: 'voicelink',
    capabilities: { cancelRinging: false, queuesOutboundDials: true },
    initiateCall: vi.fn(async (req: { callId: string }) => ({ providerCallId: `carrier-${req.callId}` })),
    endCall: vi.fn(async () => undefined),
  },
  // The tenant's own Plivo account, served only for a pinned credential.
  fakePlivo: {
    name: 'plivo',
    capabilities: { cancelRinging: true, queuesOutboundDials: false },
    initiateCall: vi.fn(async (req: { callId: string }) => ({ providerCallId: '', providerRequestId: `req-${req.callId}` })),
    endCall: vi.fn(async () => undefined),
    cancelDialRequest: vi.fn(async () => 'canceled' as const),
    resolved: [] as Array<[string, string | null, string, string]>,
  },
}));
vi.mock('../../../src/telephony/factory.js', () => ({
  TelephonyProviderRegistry: class {
    get() { return fakeAdapter; }
    async getForCredentialId(provider: string, id: string | null, purpose: string, tenantId: string) {
      fakePlivo.resolved.push([provider, id, purpose, tenantId]);
      return id ? fakePlivo : fakeAdapter;
    }
  },
}));

import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { SOFTPHONE_DNC_OVERRIDE_DAILY_MAX, SOFTPHONE_DNC_OVERRIDE_WINDOW_HOURS } from '@magick-agency/contracts/agency';
import WebSocket from 'ws';
import type { FastifyInstance } from 'fastify';
import { closePool, getPool, initDbPool } from '@magick-agency/db';
import { TEST_DB_URL, closeTestPool, getTestPool, truncateAll } from '../../../../../packages/db/test/helpers/test-db.js';
import { insertTenant, insertUser, uuidFor } from '../../../../../packages/db/test/integration/setup/factories.js';
import { closeTestRedis, flushTestRedis, getTestRedis } from '../../helpers/test-redis.js';
import { insertAgencyCampaign, insertAgencyContact } from './agency-factories.js';
import { config } from '../../../src/config/index.js';
import { buildApp } from '../../../src/app.js';
import type { AppContext } from '../../../src/app-context.js';
import { getAgencyRuntime, resetAgencyRuntimeForTests, startAgency } from '../../../src/bootstrap/agency.js';
import { getVoiceEngine, resetVoiceEngineForTests, startVoice } from '../../../src/bootstrap/voice.js';
import { agencyAgentSessionRepository, agencyCampaignRepository, agencyContactRepository, agencyManualCallRepository } from '../../../src/db/repositories/agency.repository.js';
import type { AgencyRuntime } from '../../../src/agency/runtime.js';
import type { SoftphoneActor } from '../../../src/agency/softphone/types.js';
import { setAvailableGuarded } from '../../../src/agency/softphone/session-guard.js';
import { AGENT_LEASE_MS } from '../../../src/agency/agent-state-machine.js';
import { WebRtcCallError } from '../../../src/core/webrtc-bridge-manager.js';

const TENANT = uuidFor('softphone-e2e-tenant');
const ACCOUNT = uuidFor('softphone-e2e-account');
/** A second account whose ceiling is ONE call, for the headroom test. */
const NARROW_ACCOUNT = uuidFor('softphone-e2e-narrow-account');

const CATALOG = JSON.stringify([
  { code: 'interested', label: 'Interested', is_success: true, terminal: true },
  { code: 'call_back', label: 'Call back', requires_datetime: true },
  { code: 'do_not_call', label: 'Do not call', suppress: true },
]);

/** The carrier's media socket: records what the bridge sends it, emits what VoiceLink would. */
class FakePstnSocket extends EventEmitter {
  readyState = 1;
  OPEN = 1;
  readonly sent: Array<Record<string, unknown>> = [];
  send(raw: string): void { this.sent.push(JSON.parse(raw) as Record<string, unknown>); }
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Station {
  ws: WebSocket;
  frames: Array<Record<string, any>>;
  close: () => Promise<void>;
}

describe('soft phone runtime end to end — real app, real bridge, fake carrier (integration)', () => {
  let app: FastifyInstance;
  let port = 0;
  let stopAgency: (() => Promise<void>) | null = null;
  let stopVoice: (() => Promise<void>) | null = null;
  let runtime: AgencyRuntime;
  const stations: Station[] = [];

  const actor = (userId: string, opts: { supervise?: boolean; accountId?: string } = {}): SoftphoneActor => ({
    tenantId: TENANT, accountId: opts.accountId ?? ACCOUNT, userId, supervise: opts.supervise ?? true,
  });

  async function openStation(sessionId: string): Promise<Station> {
    const { token } = await runtime.tokens.mint(sessionId);
    const frames: Array<Record<string, any>> = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/proxy/agency/station/${sessionId}?token=${token}`);
    ws.on('message', (raw) => { try { frames.push(JSON.parse(raw.toString())); } catch { /* media */ } });
    await waitFor('ready', () => frames.find((f) => f['event'] === 'ready'));
    const station: Station = {
      ws, frames,
      close: async () => {
        if (ws.readyState === WebSocket.CLOSED) return;
        const closed = new Promise<void>((resolve) => ws.once('close', () => resolve()));
        ws.close();
        await closed;
      },
    };
    stations.push(station);
    return station;
  }

  async function softphoneSession(agentUserId: string, accountId = ACCOUNT) {
    const join = await agencyAgentSessionRepository.joinSoftphone({
      tenantId: TENANT, accountId, agentUserId, replicaId: runtime.replicaId,
    });
    if (!join.ok) throw new Error('soft-phone join refused');
    return join.session;
  }

  /** A campaign session, joined and switched to the soft phone. */
  async function campaignSession(campaignId: string, agentUserId: string, accountId = ACCOUNT) {
    const join = await agencyAgentSessionRepository.joinOrRehydrate({
      tenantId: TENANT, accountId, campaignId, agentUserId, replicaId: runtime.replicaId,
    });
    if (!join.ok) throw new Error('join refused');
    return join.session;
  }

  const lastCall = (s: Station) => [...s.frames].reverse().find((f) => f['event'] === 'manual_call')?.['call'];

  /**
   * Count the pacing engine's idle decisions of `reason` for one campaign from now on
   * (`PacingEngine.recordIdle`, which a tick reaches only while it holds the campaign's
   * lease and has planned): the positive control a "nothing was reserved" assertion
   * needs, so it cannot pass because pacing was not running at all.
   */
  function idleTicks(campaignId: string, reason: string) {
    const spy = vi.spyOn(runtime.pacing as unknown as { recordIdle: (id: string, tenantId: string, r: string) => void }, 'recordIdle');
    const count = () => spy.mock.calls.filter(([id, , r]) => id === campaignId && r === reason).length;
    return {
      atLeast: (n: number) => waitFor(`${n} '${reason}' ticks on ${campaignId}`, () => count() >= n, 15_000),
      restore: () => spy.mockRestore(),
    };
  }

  async function webrtcCallIdOf(manualCallId: string): Promise<string> {
    return waitFor('media leg', async () => {
      const { rows } = await getTestPool().query<{ webrtc_call_id: string | null }>(
        'SELECT webrtc_call_id FROM agency_manual_calls WHERE id = $1', [manualCallId]);
      return rows[0]?.webrtc_call_id ?? null;
    });
  }

  function answer(callId: string): FakePstnSocket {
    const pstn = new FakePstnSocket();
    expect(getVoiceEngine()!.bridge.attachPstnLeg(callId, pstn as never)).toBe(true);
    pstn.emit('message', JSON.stringify({
      event: 'start',
      start: { call_sid: `carrier-${callId}`, stream_sid: 's1', media_format: { encoding: 'audio/alaw', sample_rate: '8000' } },
    }));
    return pstn;
  }

  async function carrierEnded(callId: string): Promise<void> {
    await getVoiceEngine()!.bridge.handleVoicelinkStatus(callId, {
      providerCallId: `carrier-${callId}`, callId, eventType: 'hangup', timestamp: new Date(),
      metadata: { event: 'call.ended', call: { id: `carrier-${callId}`, status: 'ended' } },
    } as never);
  }

  /** VoiceLink's `stop` before any `start`: the customer never answered. */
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
  async function contactRow(id: string) {
    const { rows } = await getTestPool().query('SELECT * FROM agency_contacts WHERE id = $1', [id]);
    return rows[0];
  }

  beforeAll(async () => {
    initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 8 });
    await truncateAll();
    await flushTestRedis();
    resetVoiceEngineForTests();
    await resetAgencyRuntimeForTests();
    // `dnc_entries` keys on a real tenant.
    await insertTenant({ id: TENANT });
    await getTestPool().query(
      `INSERT INTO account_settings (tenant_id, account_id, allow_recording, max_concurrent_calls)
       VALUES ($1, $2, true, 20), ($1, $3, true, 1)`,
      [TENANT, ACCOUNT, NARROW_ACCOUNT],
    );
    const ctx: AppContext = { config, pool: getPool(), redis: getTestRedis() };
    app = await buildApp({ ctx });
    await app.listen({ port: 0, host: '127.0.0.1' });
    port = (app.server.address() as { port: number }).port;
    stopVoice = await startVoice(ctx);
    stopAgency = await startAgency(ctx);
    runtime = getAgencyRuntime()!;
  });

  afterAll(async () => {
    for (const s of stations) await s.close().catch(() => undefined);
    await sleep(200);
    if (stopAgency) await stopAgency();
    if (stopVoice) await stopVoice();
    await app?.close();
    await resetAgencyRuntimeForTests();
    resetVoiceEngineForTests();
    await closePool();
    await closeTestPool();
    await closeTestRedis();
  });

  it('a tagged call: ring → answer → bridge → hang up → outcome → contact settled, Redis released', async () => {
    const agent = randomUUID();
    const campaign = await insertAgencyCampaign({
      status: 'paused',
      tenant_id: TENANT, account_id: ACCOUNT, record_calls: true, disposition_catalog: CATALOG,
      caller_ids: ['+919000000001', '+919000000002'],
    });
    const contact = await insertAgencyContact(campaign.id, {
      tenant_id: TENANT, account_id: ACCOUNT, phone_e164: '+919811100001',
    });
    const session = await softphoneSession(agent);
    const station = await openStation(session.id);
    expect(station.frames.find((f) => f['event'] === 'ready')!['state']).toBe('break');

    const placed = await runtime.softphone.placeCall(actor(agent), {
      sessionId: session.id, to: '9811100001', campaignId: campaign.id, callerId: '+919000000002',
    });
    if (!placed.ok) throw new Error(`refused: ${placed.refusal.code}`);
    const callId = placed.call.id;
    expect(placed.call.destination_e164).toBe('+919811100001');
    expect(placed.call.caller_id).toBe('+919000000002');
    expect(placed.call.tag?.campaign_id).toBe(campaign.id);
    expect(placed.call.contact).toMatchObject({ contact_id: contact.id, claimed: true, state: 'in_flight' });
    expect(placed.call.recording_requested).toBe(true);
    expect(await runtime.agents.manualCallOf(session.id)).toBe(callId);
    expect(fakeAdapter.initiateCall).toHaveBeenCalled();

    const webrtcCallId = await webrtcCallIdOf(callId);
    const { rows: [leg] } = await getTestPool().query(
      'SELECT origin, manual_call_id, campaign_id, agency_attempt_id FROM agency_calls WHERE id = $1', [webrtcCallId]);
    expect(leg).toEqual({ origin: 'manual', manual_call_id: callId, campaign_id: null, agency_attempt_id: null });
    await waitFor('ringing frame', () => lastCall(station)?.state === 'ringing');
    // VoiceLink cannot stop a ringing call: the console warns before a hang-up (SP3).
    expect(lastCall(station)?.can_cancel_ringing).toBe(false);
    expect(placed.call.can_cancel_ringing).toBe(false);

    answer(webrtcCallId);
    await waitFor('bridged frame', () => lastCall(station)?.state === 'bridged' && lastCall(station)?.bridged_at);
    // While a call is live the session cannot go available.
    expect(await runtime.agents.set(session.id, 'available')).toBe('manual_call_live');

    const hung = await runtime.softphone.hangup(actor(agent), callId);
    expect(hung.ok).toBe(true);
    await carrierEnded(webrtcCallId); // VoiceLink confirms an answered call's hangup
    const awaiting = await waitFor('awaiting outcome', () => {
      const c = lastCall(station);
      return c?.state === 'ended' && c.requires_disposition ? c : null;
    });
    expect(awaiting.outcome).toBe('connected');
    expect(awaiting.end_reason).toBe('agent_hangup');
    expect(awaiting.outcome_due_at).not.toBeNull();
    expect(await runtime.agents.manualCallOf(session.id)).toBe(callId); // kept until the outcome

    // A second dial is refused while the outcome is owed.
    const again = await runtime.softphone.placeCall(actor(agent), { sessionId: session.id, to: '9811100099' });
    expect(again.ok ? null : again.refusal.code).toBe('outcome_pending');

    const outcome = await runtime.softphone.submitDisposition(actor(agent), callId, { code: 'interested', notes: 'Keen' });
    if (!outcome.ok) throw new Error(`disposition refused: ${outcome.refusal.code}`);
    expect(outcome.replay).toBe(false);
    expect(outcome.response.contact_state).toBe('completed');
    expect(outcome.response.call.settled_at).not.toBeNull();
    expect(outcome.response.call.disposition_source).toBe('campaign');
    const settledContact = await contactRow(contact.id);
    expect(settledContact.state).toBe('completed');
    expect(settledContact.attempt_count).toBe(1);
    expect(settledContact.last_disposition).toBe('interested');
    expect(await runtime.agents.manualCallOf(session.id)).toBeNull();
    await waitFor('settled frame', () => lastCall(station)?.settled_at);

    // The same code again is a replay; a different code is refused.
    const replay = await runtime.softphone.submitDisposition(actor(agent), callId, { code: 'interested', notes: 'Very keen' });
    expect(replay.ok && replay.replay).toBe(true);
    const different = await runtime.softphone.submitDisposition(actor(agent), callId, { code: 'do_not_call' });
    expect(different.ok ? null : different.refusal.code).toBe('call_settled');
  });

  it('BE-3: a call-later the agent books on the soft phone records them as its booker, so My day lists it', async () => {
    const agent = randomUUID();
    const campaign = await insertAgencyCampaign({
      status: 'paused', tenant_id: TENANT, account_id: ACCOUNT, disposition_catalog: CATALOG, caller_ids: ['+919000000001'],
    });
    const contact = await insertAgencyContact(campaign.id, { tenant_id: TENANT, account_id: ACCOUNT, phone_e164: '+919811100071' });
    const session = await softphoneSession(agent);
    const station = await openStation(session.id);
    const placed = await runtime.softphone.placeCall(actor(agent), { sessionId: session.id, to: '9811100071', campaignId: campaign.id });
    if (!placed.ok) throw new Error(`refused: ${placed.refusal.code}`);
    const webrtcCallId = await webrtcCallIdOf(placed.call.id);
    answer(webrtcCallId);
    await waitFor('bridged frame', () => lastCall(station)?.state === 'bridged' && lastCall(station)?.bridged_at);
    expect((await runtime.softphone.hangup(actor(agent), placed.call.id)).ok).toBe(true);
    await carrierEnded(webrtcCallId);
    await waitFor('awaiting outcome', () => lastCall(station)?.requires_disposition);

    const due = new Date(Date.now() + 2 * 24 * 3_600_000);
    const outcome = await runtime.softphone.submitDisposition(actor(agent), placed.call.id, { code: 'call_back', callbackAt: due.toISOString() });
    if (!outcome.ok) throw new Error(`disposition refused: ${outcome.refusal.code}`);
    const row = await contactRow(contact.id);
    expect(row).toMatchObject({ state: 'pending', last_disposition: 'call_back', callback_booked_by_user_id: agent });
    expect(row.callback_booked_at).not.toBeNull();
  });

  it('an unanswered call settles at once: one attempt charged, the retry policy\'s delay before pacing redials, claim released', async () => {
    const agent = randomUUID();
    const campaign = await insertAgencyCampaign({ status: 'paused', tenant_id: TENANT, account_id: ACCOUNT, disposition_catalog: CATALOG });
    const contact = await insertAgencyContact(campaign.id, { tenant_id: TENANT, account_id: ACCOUNT, phone_e164: '+919811100002' });
    const session = await softphoneSession(agent);
    const station = await openStation(session.id);

    const placed = await runtime.softphone.placeCall(actor(agent), { sessionId: session.id, to: '+919811100002', campaignId: campaign.id });
    if (!placed.ok) throw new Error(placed.refusal.code);
    ringOut(await webrtcCallIdOf(placed.call.id));

    const settled = await waitFor('settled frame', () => (lastCall(station)?.settled_at ? lastCall(station) : null));
    expect(settled.outcome).toBe('no_answer');
    expect(settled.end_reason).toBe('no_answer');
    expect(settled.requires_disposition).toBe(false);
    const c = await contactRow(contact.id);
    expect(c.state).toBe('pending');
    expect(c.attempt_count).toBe(1);
    // The default policy's `no_answer` delay (60 min), not "dialable now": pacing must
    // not ring the customer the agent just rang.
    expect(Math.abs(c.next_attempt_at.getTime() - (Date.now() + 60 * 60_000))).toBeLessThan(60_000);
    expect(await runtime.agents.manualCallOf(session.id)).toBeNull();
    // An unanswered call owes nothing: no outcome can be saved for it.
    const refused = await runtime.softphone.submitDisposition(actor(agent), placed.call.id, { code: 'interested' });
    expect(refused.ok ? null : refused.refusal.code).toBe('call_settled');
    // And the session can dial again.
    const next = await runtime.softphone.placeCall(actor(agent), { sessionId: session.id, to: '+919811100003', campaignId: campaign.id });
    expect(next.ok).toBe(true);
    if (next.ok) {
      await runtime.softphone.hangup(actor(agent), next.call.id);
      await waitFor('second call settled', async () => (await manualRow(next.call.id)).settled_at);
    }
  });

  it('a database fault before the bridge ends the call failed, releases the contact and the claim, and the session dials again', async () => {
    const agent = randomUUID();
    const campaign = await insertAgencyCampaign({ status: 'paused', tenant_id: TENANT, account_id: ACCOUNT, disposition_catalog: CATALOG });
    const contact = await insertAgencyContact(campaign.id, { tenant_id: TENANT, account_id: ACCOUNT, phone_e164: '+919811100090' });
    const session = await softphoneSession(agent);
    await openStation(session.id);
    const dials = fakeAdapter.initiateCall.mock.calls.length;

    // The `dialing` write fails once (a DB fault after the row committed and Redis was claimed).
    const real = agencyManualCallRepository.advanceState.bind(agencyManualCallRepository);
    const fault = vi.spyOn(agencyManualCallRepository, 'advanceState').mockImplementation(async (id, state, ...rest) => {
      if (state === 'dialing') throw new Error('connection terminated unexpectedly');
      return real(id, state, ...rest);
    });
    let thrown: unknown = null;
    try {
      await runtime.softphone.placeCall(actor(agent), { sessionId: session.id, to: '+919811100090', campaignId: campaign.id });
    } catch (err) {
      thrown = err;
    } finally {
      fault.mockRestore();
    }
    expect((thrown as Error | null)?.message).toBe('connection terminated unexpectedly');
    expect(fakeAdapter.initiateCall.mock.calls.length).toBe(dials); // the carrier never saw it

    const { rows: [row] } = await getTestPool().query('SELECT * FROM agency_manual_calls WHERE session_id = $1', [session.id]);
    expect(row).toMatchObject({ state: 'ended', outcome: 'failed', end_reason: 'failed' });
    expect(row.settled_at).not.toBeNull();
    const c = await contactRow(contact.id);
    expect(c.state).toBe('pending');
    expect(c.attempt_count).toBe(0);
    expect(await runtime.agents.manualCallOf(session.id)).toBeNull();
    expect(runtime.manualDialer.activeManualCallIds()).not.toContain(row.id);

    // Nothing is stranded: the session dials again.
    const next = await runtime.softphone.placeCall(actor(agent), { sessionId: session.id, to: '+919811100090', campaignId: campaign.id });
    if (!next.ok) throw new Error(next.refusal.code);
    await runtime.softphone.hangup(actor(agent), next.call.id);
    await waitFor('second call settled', async () => (await manualRow(next.call.id)).settled_at);
  });

  it('refusals before a line is up answer what happened: the carrier refusal ended, Redis down and an unknown bridge refusal dial_failed', async () => {
    const agent = randomUUID();
    const campaign = await insertAgencyCampaign({ status: 'paused', tenant_id: TENANT, account_id: ACCOUNT, disposition_catalog: CATALOG });
    const contact = await insertAgencyContact(campaign.id, { tenant_id: TENANT, account_id: ACCOUNT, phone_e164: '+919811100095' });
    const session = await softphoneSession(agent);
    await openStation(session.id);

    // The carrier refuses the dial outright: placed (201), and the body is the row as it
    // ended — never `dialing` for a call that is already over.
    fakeAdapter.initiateCall.mockRejectedValueOnce(new Error('carrier said no'));
    const refusedByCarrier = await runtime.softphone.placeCall(actor(agent), {
      sessionId: session.id, to: '+919811100095', campaignId: campaign.id,
    });
    if (!refusedByCarrier.ok) throw new Error(refusedByCarrier.refusal.code);
    expect(refusedByCarrier.call).toMatchObject({ state: 'ended', outcome: 'failed', requires_disposition: false });
    expect(refusedByCarrier.call.settled_at).not.toBeNull();
    expect(await runtime.agents.manualCallOf(session.id)).toBeNull();
    // Not a placed dial: no attempt charged, and no dial in the usage counts (SP5).
    expect(await contactRow(contact.id)).toMatchObject({ state: 'pending', attempt_count: 0 });
    expect((await manualRow(refusedByCarrier.call.id)).dialed_at).toBeNull();

    // Redis cannot answer the session claim: dial_failed (retry), not "not on the soft phone".
    const claim = vi.spyOn(runtime.agents, 'claimManual').mockResolvedValueOnce({ ok: false, reason: 'unavailable' });
    const redisDown = await runtime.softphone.placeCall(actor(agent), { sessionId: session.id, to: '+919811100096', campaignId: campaign.id });
    claim.mockRestore();
    expect(redisDown.ok ? null : redisDown.refusal.code).toBe('dial_failed');

    // A bridge refusal this code does not know is dial_failed too, not station_unavailable.
    const bridge = getVoiceEngine()!.bridge;
    const unknown = vi.spyOn(bridge, 'createBridgedCall').mockRejectedValueOnce(
      new WebRtcCallError('something new', 'some_new_reason' as never, 500));
    const unknownRefusal = await runtime.softphone.placeCall(actor(agent), { sessionId: session.id, to: '+919811100097', campaignId: campaign.id });
    unknown.mockRestore();
    expect(unknownRefusal.ok ? null : unknownRefusal.refusal.code).toBe('dial_failed');

    // Each closed its row: nothing holds the session.
    const { rows } = await getTestPool().query(
      'SELECT count(*)::int AS n FROM agency_manual_calls WHERE session_id = $1 AND settled_at IS NULL', [session.id]);
    expect(rows[0].n).toBe(0);
    expect(await runtime.agents.manualCallOf(session.id)).toBeNull();
  });

  it('call fields: omitted keeps them, {} keeps them once the account has no call fields, {} clears while it has', async () => {
    const agent = randomUUID();
    const campaign = await insertAgencyCampaign({ status: 'paused', tenant_id: TENANT, account_id: ACCOUNT, disposition_catalog: CATALOG });
    const setFields = (fields: unknown[]) => getTestPool().query(
      `INSERT INTO agency_softphone_settings (tenant_id, account_id, call_fields) VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (tenant_id, account_id) DO UPDATE SET call_fields = EXCLUDED.call_fields`,
      [TENANT, ACCOUNT, JSON.stringify(fields)]);
    await setFields([{ key: 'policy_no', label: 'Policy number', type: 'text' }]);
    const session = await softphoneSession(agent);
    const station = await openStation(session.id);
    try {
      const placed = await runtime.softphone.placeCall(actor(agent), {
        sessionId: session.id, to: '+919811100098', campaignId: campaign.id, fields: { policy_no: 'P-1' },
      });
      if (!placed.ok) throw new Error(placed.refusal.code);
      const callId = placed.call.id;
      const leg = await webrtcCallIdOf(callId);
      answer(leg);
      await waitFor('bridged', () => lastCall(station)?.state === 'bridged');

      // Notes only: the fields are untouched.
      const notesOnly = await runtime.softphone.updateDetails(actor(agent), callId, { notes: 'Asked about renewal' });
      expect(notesOnly.ok && notesOnly.call.fields).toEqual({ policy_no: 'P-1' });

      // The admin removes every call field mid-call. A client with no field set sends {}:
      // not a clear — nothing it could have entered — so the stored value stays.
      await setFields([]);
      const emptyPatch = await runtime.softphone.updateDetails(actor(agent), callId, { fields: {} });
      expect(emptyPatch.ok && emptyPatch.call.fields).toEqual({ policy_no: 'P-1' });

      await runtime.softphone.hangup(actor(agent), callId);
      await carrierEnded(leg);
      await waitFor('awaiting outcome', () => lastCall(station)?.requires_disposition);
      // The outcome with fields omitted: the stored value (of a field no longer in force)
      // neither refuses it nor is wiped.
      const outcome = await runtime.softphone.submitDisposition(actor(agent), callId, { code: 'interested' });
      if (!outcome.ok) throw new Error(outcome.refusal.code);
      expect((await manualRow(callId)).fields).toEqual({ policy_no: 'P-1' });

      // With call fields in force, {} is the agent clearing them.
      await setFields([{ key: 'policy_no', label: 'Policy number', type: 'text' }]);
      const second = await runtime.softphone.placeCall(actor(agent), {
        sessionId: session.id, to: '+919811100099', campaignId: campaign.id, fields: { policy_no: 'P-2' },
      });
      if (!second.ok) throw new Error(second.refusal.code);
      const cleared = await runtime.softphone.updateDetails(actor(agent), second.call.id, { fields: {} });
      expect(cleared.ok && cleared.call.fields).toEqual({});
      expect((await manualRow(second.call.id)).fields).toEqual({});
      await runtime.softphone.hangup(actor(agent), second.call.id);
      await waitFor('second call settled', async () => (await manualRow(second.call.id)).settled_at);
    } finally {
      await getTestPool().query('DELETE FROM agency_softphone_settings WHERE tenant_id = $1 AND account_id = $2', [TENANT, ACCOUNT]);
    }
  });

  it('DNC: refused with the entry, overridable with a note (stored); a bad note and a failed lookup are not', async () => {
    const agent = randomUUID();
    const campaign = await insertAgencyCampaign({ status: 'paused', tenant_id: TENANT, account_id: ACCOUNT, disposition_catalog: CATALOG });
    const { rows: [entry] } = await getTestPool().query(
      `INSERT INTO dnc_entries (tenant_id, account_id, campaign_id, phone_e164, source, reason)
       VALUES ($1, NULL, NULL, '+919811100010', 'import', 'asked twice') RETURNING id`, [TENANT]);
    const session = await softphoneSession(agent);
    await openStation(session.id);

    const refused = await runtime.softphone.placeCall(actor(agent), { sessionId: session.id, to: '+919811100010', campaignId: campaign.id });
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.refusal).toMatchObject({ code: 'dnc_listed', entry: { id: entry.id, scope: 'tenant', reason: 'asked twice' } });

    const shortNote = await runtime.softphone.placeCall(actor(agent), {
      sessionId: session.id, to: '+919811100010', campaignId: campaign.id, overrides: { dnc_note: 'ok' },
    });
    expect(shortNote.ok ? null : shortNote.refusal.code).toBe('override_note_invalid');

    const overridden = await runtime.softphone.placeCall(actor(agent), {
      sessionId: session.id, to: '+919811100010', campaignId: campaign.id,
      overrides: { dnc_note: '  Customer called in and asked us to ring back today.  ' },
    });
    if (!overridden.ok) throw new Error(overridden.refusal.code);
    expect(overridden.call.dnc_overridden).toBe(true);
    // The test's actor supervises by default (SEC1: a supervisor may override).
    expect(overridden.dncOverride).toEqual({ note: 'Customer called in and asked us to ring back today.', entryId: entry.id, by: 'supervisor' });
    const row = await manualRow(overridden.call.id);
    expect(row.dnc_override_entry_id).toBe(entry.id);
    expect(row.dnc_override_note).toBe('Customer called in and asked us to ring back today.');
    await runtime.softphone.hangup(actor(agent), overridden.call.id);
    await waitFor('settled', async () => (await manualRow(overridden.call.id)).settled_at);

    // A lookup that fails is refused and cannot be overridden (SP1).
    const failing = vi.spyOn(runtime.dnc, 'checkEntry').mockResolvedValueOnce({ result: 'unavailable' });
    const unavailable = await runtime.softphone.placeCall(actor(agent), {
      sessionId: session.id, to: '+919811100011', campaignId: campaign.id,
      overrides: { dnc_note: 'A perfectly long enough override note.' },
    });
    failing.mockRestore();
    expect(unavailable.ok ? null : unavailable.refusal.code).toBe('dnc_unavailable');
  });

  it('SEC1: an agent is refused dnc_override_not_allowed (note or none, nothing written); with the account setting on the agent overrides', async () => {
    const agent = (await insertUser()).id as string;
    const campaign = await insertAgencyCampaign({ status: 'paused', tenant_id: TENANT, account_id: ACCOUNT, disposition_catalog: CATALOG });
    // An agent tags only a campaign they are staffed on (its row keys on a real account).
    await getTestPool().query(
      `INSERT INTO accounts (id, tenant_id, name, slug, settings, status)
       VALUES ($1, $2, 'Soft phone', 'soft-phone-sec1', '{}', 'active') ON CONFLICT (id) DO NOTHING`, [ACCOUNT, TENANT]);
    await getTestPool().query(
      `INSERT INTO agency_campaign_agents (tenant_id, account_id, campaign_id, user_id) VALUES ($1, $2, $3, $4)`,
      [TENANT, ACCOUNT, campaign.id, agent]);
    await getTestPool().query(
      `INSERT INTO dnc_entries (tenant_id, account_id, campaign_id, phone_e164, source, reason)
       VALUES ($1, NULL, NULL, '+919811100012', 'import', 'asked') RETURNING id`, [TENANT]);
    const session = await softphoneSession(agent);
    await openStation(session.id);
    const note = 'Customer called in and asked us to ring back today.';
    const bare = await runtime.softphone.placeCall(actor(agent, { supervise: false }), { sessionId: session.id, to: '+919811100012', campaignId: campaign.id });
    expect(bare.ok ? null : bare.refusal.code).toBe('dnc_override_not_allowed');
    const noted = await runtime.softphone.placeCall(actor(agent, { supervise: false }), {
      sessionId: session.id, to: '+919811100012', campaignId: campaign.id, overrides: { dnc_note: note },
    });
    expect(noted.ok ? null : noted.refusal.code).toBe('dnc_override_not_allowed');
    const { rows: none } = await getTestPool().query('SELECT id FROM agency_manual_calls WHERE session_id = $1', [session.id]);
    expect(none).toHaveLength(0);

    await getTestPool().query(
      `INSERT INTO agency_softphone_settings (tenant_id, account_id, agents_may_override_dnc) VALUES ($1, $2, true)`, [TENANT, ACCOUNT]);
    try {
      const listed = await runtime.softphone.placeCall(actor(agent, { supervise: false }), { sessionId: session.id, to: '+919811100012', campaignId: campaign.id });
      expect(listed.ok ? null : listed.refusal.code).toBe('dnc_listed');
      const placed = await runtime.softphone.placeCall(actor(agent, { supervise: false }), {
        sessionId: session.id, to: '+919811100012', campaignId: campaign.id, overrides: { dnc_note: note },
      });
      if (!placed.ok) throw new Error(placed.refusal.code);
      expect(placed.dncOverride).toMatchObject({ note, by: 'agent' });
      await runtime.softphone.hangup(actor(agent, { supervise: false }), placed.call.id);
      await waitFor('settled', async () => (await manualRow(placed.call.id)).settled_at);
    } finally {
      await getTestPool().query('DELETE FROM agency_softphone_settings WHERE tenant_id = $1 AND account_id = $2', [TENANT, ACCOUNT]);
    }
  });

  it('SEC3: the override cap per person per day: overrides older than the window do not count; at the cap the dial is refused, nothing written', async () => {
    const boss = randomUUID();
    const campaign = await insertAgencyCampaign({ status: 'paused', tenant_id: TENANT, account_id: ACCOUNT, disposition_catalog: CATALOG });
    const { rows: [entry] } = await getTestPool().query(
      `INSERT INTO dnc_entries (tenant_id, account_id, campaign_id, phone_e164, source, reason)
       VALUES ($1, NULL, NULL, '+919811100013', 'import', 'asked') RETURNING id`, [TENANT]);
    const session = await softphoneSession(boss);
    await openStation(session.id);
    // Earlier overrides as `placeCall` leaves them: the call row and its `dnc_overridden` audit row,
    // which is what the cap counts (SEC3).
    const seed = async (count: number, createdAt: Date) => {
      for (let i = 0; i < count; i++) {
        const { rows: [call] } = await getTestPool().query<{ id: string }>(
          `INSERT INTO agency_manual_calls (tenant_id, account_id, session_id, agent_user_id, destination_e164, caller_id,
             state, ended_at, settled_at, dnc_override_entry_id, dnc_override_note, created_at)
           VALUES ($1, $2, $3, $4, '+919811100013', '+919000000001', 'ended', now(), now(), $5, 'An earlier override.', $6)
           RETURNING id`,
          [TENANT, ACCOUNT, session.id, boss, entry.id, createdAt]);
        await getTestPool().query(
          `INSERT INTO platform_audit_log (tenant_id, account_id, user_id, actor_type, action, resource_type, resource_id, details, created_at)
           VALUES ($1, $2, $3, 'human', 'agency_manual_call.dnc_overridden', 'agency_manual_call', $4, '{}', $5)`,
          [TENANT, ACCOUNT, boss, call!.id, createdAt]);
      }
    };
    await seed(SOFTPHONE_DNC_OVERRIDE_DAILY_MAX, new Date(Date.now() - (SOFTPHONE_DNC_OVERRIDE_WINDOW_HOURS * 3_600_000 + 60_000)));
    await seed(SOFTPHONE_DNC_OVERRIDE_DAILY_MAX - 1, new Date(Date.now() - 3_600_000));
    const note = 'Customer called in and asked us to ring back today.';

    const last = await runtime.softphone.placeCall(actor(boss), { sessionId: session.id, to: '+919811100013', campaignId: campaign.id, overrides: { dnc_note: note } });
    if (!last.ok) throw new Error(last.refusal.code);
    await runtime.softphone.hangup(actor(boss), last.call.id);
    await waitFor('settled', async () => (await manualRow(last.call.id)).settled_at);

    const capped = await runtime.softphone.placeCall(actor(boss), { sessionId: session.id, to: '+919811100013', campaignId: campaign.id, overrides: { dnc_note: note } });
    expect(capped.ok ? null : capped.refusal).toEqual({
      code: 'dnc_override_limit_reached', limit: SOFTPHONE_DNC_OVERRIDE_DAILY_MAX, window_hours: SOFTPHONE_DNC_OVERRIDE_WINDOW_HOURS,
    });
    const { rows } = await getTestPool().query(
      'SELECT count(*)::int AS n FROM agency_manual_calls WHERE session_id = $1 AND settled_at IS NULL', [session.id]);
    expect(rows[0].n).toBe(0);
    // The cap is on overrides only: a number that is not listed still dials.
    const plain = await runtime.softphone.placeCall(actor(boss), { sessionId: session.id, to: '+919811100014', campaignId: campaign.id });
    if (!plain.ok) throw new Error(plain.refusal.code);
    await runtime.softphone.hangup(actor(boss), plain.call.id);
    await waitFor('settled', async () => (await manualRow(plain.call.id)).settled_at);
  });

  it('outside calling hours: refused with the window, placed with a supervisor\'s hours note (SEC13)', async () => {
    const agent = randomUUID();
    // A window that is never open (start = end).
    const campaign = await insertAgencyCampaign({
      status: 'paused',
      tenant_id: TENANT, account_id: ACCOUNT, disposition_catalog: CATALOG,
      calling_window_start: '09:00:00', calling_window_end: '09:00:00', default_timezone: 'Asia/Kolkata',
    });
    const session = await softphoneSession(agent);
    await openStation(session.id);

    const refused = await runtime.softphone.placeCall(actor(agent), { sessionId: session.id, to: '+919811100020', campaignId: campaign.id });
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.refusal).toMatchObject({
      code: 'outside_calling_hours', timezone_source: 'campaign_default', next_open_at: null,
      window: { timezone: 'Asia/Kolkata' },
    });

    // A supervisor (the default actor here) may call outside the window with a note (SEC13);
    // an agent's note is refused (the untagged test below: an agent cannot tag this campaign).
    const placed = await runtime.softphone.placeCall(actor(agent), {
      sessionId: session.id, to: '+919811100020', campaignId: campaign.id,
      overrides: { hours_note: 'Customer asked for an evening call.' },
    });
    if (!placed.ok) throw new Error(placed.refusal.code);
    expect(placed.call.hours_overridden).toBe(true);
    expect(placed.hoursOverrideNote).toBe('Customer asked for an evening call.');
    await runtime.softphone.hangup(actor(agent), placed.call.id);
    await waitFor('settled', async () => (await manualRow(placed.call.id)).settled_at);
  });

  it('the calling ceiling (SEC10, SEC11): refused when it is closed, whatever the window, and no note places the call', async () => {
    const agent = randomUUID();
    const campaign = await insertAgencyCampaign({ status: 'paused', tenant_id: TENANT, account_id: ACCOUNT, disposition_catalog: CATALOG });
    const session = await softphoneSession(agent);
    await openStation(session.id);
    // A one-hour ceiling twelve hours from now in India: closed for the whole test.
    const istHour = (new Date().getUTCHours() + 5) % 24;
    const start = (istHour + 12) % 23;
    const ceiling = { start: `${String(start).padStart(2, '0')}:00`, end: `${String(start + 1).padStart(2, '0')}:00` };
    const seam = await import('../../../src/seams/dialling-policy.js');
    const unwired = seam.getDiallingPolicyReader();
    seam.setDiallingPolicyReader({
      forTenant: async () => ({ callingCeiling: ceiling, allowedCallingCodes: '*', maxAbandonmentCeilingPct: 10, dialledCallingCodes: [] }),
      noteDialledCode: async () => false,
    });
    try {
      const refused = await runtime.softphone.placeCall(actor(agent), {
        sessionId: session.id, to: '+919811100021', campaignId: campaign.id,
        overrides: { hours_note: 'Customer asked for a call at this time.' },
      });
      expect(refused.ok).toBe(false);
      if (refused.ok) return;
      expect(refused.refusal).toMatchObject({ code: 'outside_calling_hours', limit: 'ceiling', overridable: false, ceiling });
      expect(await getTestPool().query('SELECT 1 FROM agency_manual_calls WHERE destination_e164 = $1', ['+919811100021']))
        .toMatchObject({ rowCount: 0 });
    } finally {
      seam.setDiallingPolicyReader(unwired);
    }
  });

  it("an untagged call keeps to the account's calling window, and an agent's hours note is refused (SEC13)", async () => {
    // A number the account may dial from, so the call reaches the hours step.
    const pool = getTestPool();
    await pool.query(
      `INSERT INTO telephony_providers (name, display_name, status) VALUES ('voicelink', 'VoiceLink', 'active'), ('plivo', 'Plivo', 'active')
       ON CONFLICT (name) DO UPDATE SET status = 'active'`);
    const { rows: [cred] } = await pool.query<{ id: string }>(
      `INSERT INTO telephony_credentials (tenant_id, provider, label, account_ref) VALUES ($1, 'plivo', 'Own (hours test)', $2) RETURNING id`,
      [TENANT, `MA${randomUUID().replace(/-/g, '').slice(0, 18).toUpperCase()}`]);
    const CALLER = '+14155550112';
    const { phoneNumberRepository } = await import('@magick-agency/db/repositories/phone-number.repository');
    expect(await phoneNumberRepository.syncForCredential(cred!.id, [{ phone_number: CALLER, label: null }], null)).not.toBeNull();
    const agent = randomUUID();
    const session = await softphoneSession(agent);
    await openStation(session.id);
    // A window that is never open: no day of the week.
    await getTestPool().query(
      `INSERT INTO agency_call_settings (tenant_id, account_id, calling_window_start, calling_window_end, calling_days, default_timezone)
       VALUES ($1, $2, '09:00', '18:00', '{}', 'Asia/Kolkata')
       ON CONFLICT (tenant_id, account_id) DO UPDATE SET calling_days = '{}'`,
      [TENANT, ACCOUNT],
    );
    try {
      const refused = await runtime.softphone.placeCall(actor(agent, { supervise: false }), {
        sessionId: session.id, to: '+919811100022', callerId: CALLER,
      });
      expect(refused.ok).toBe(false);
      if (refused.ok) return;
      expect(refused.refusal).toMatchObject({
        code: 'outside_calling_hours', timezone_source: 'account_default', limit: 'window', overridable: false,
        window: { start: '09:00:00', end: '18:00:00', days: [], timezone: 'Asia/Kolkata' }, // as a campaign's: the column's TIME
      });
      // Only a supervisor may call outside the window: an agent's note is refused, and no row is written.
      const agentNote = await runtime.softphone.placeCall(actor(agent, { supervise: false }), {
        sessionId: session.id, to: '+919811100022', callerId: CALLER,
        overrides: { hours_note: 'Customer asked for an evening call.' },
      });
      expect(agentNote.ok ? null : agentNote.refusal.code).toBe('hours_override_not_allowed');
      // A supervisor is told the window may be overridden.
      const asSupervisor = await runtime.softphone.placeCall(actor(agent), { sessionId: session.id, to: '+919811100022', callerId: CALLER });
      expect(asSupervisor.ok ? null : asSupervisor.refusal).toMatchObject({ code: 'outside_calling_hours', limit: 'window', overridable: true });
      expect(await pool.query('SELECT 1 FROM agency_manual_calls WHERE destination_e164 = $1', ['+919811100022']))
        .toMatchObject({ rowCount: 0 });
    } finally {
      await getTestPool().query('DELETE FROM agency_call_settings WHERE tenant_id = $1 AND account_id = $2', [TENANT, ACCOUNT]);
    }
  });

  it('a destination the organisation may not call is refused before any row is written (SEC14, SEC15)', async () => {
    const agent = randomUUID();
    const session = await softphoneSession(agent);
    await openStation(session.id);
    const seam = await import('../../../src/seams/dialling-policy.js');
    const unwired = seam.getDiallingPolicyReader();
    seam.setDiallingPolicyReader({
      forTenant: async () => ({ callingCeiling: { start: '00:00', end: '24:00' }, allowedCallingCodes: ['91'], maxAbandonmentCeilingPct: 10, dialledCallingCodes: [] }),
      noteDialledCode: async () => false,
    });
    try {
      const uk = await runtime.softphone.placeCall(actor(agent), { sessionId: session.id, to: '+447911123456' });
      expect(uk.ok ? null : uk.refusal).toEqual({ code: 'destination_not_allowed', reason: 'country_not_allowed', calling_code: '44' });
      const premium = await runtime.softphone.placeCall(actor(agent), { sessionId: session.id, to: '+881612345678' });
      expect(premium.ok ? null : premium.refusal).toMatchObject({ code: 'destination_not_allowed', reason: 'blocked_range' });
      expect(await getTestPool().query(
        `SELECT 1 FROM agency_manual_calls WHERE destination_e164 IN ('+447911123456', '+881612345678')`,
      )).toMatchObject({ rowCount: 0 });
    } finally {
      seam.setDiallingPolicyReader(unwired);
    }
  });

  it('contact_in_flight: a live campaign attempt on the roster contact refuses the dial, no override', async () => {
    const agent = randomUUID();
    const campaign = await insertAgencyCampaign({ status: 'paused', tenant_id: TENANT, account_id: ACCOUNT, disposition_catalog: CATALOG });
    const contact = await insertAgencyContact(campaign.id, {
      tenant_id: TENANT, account_id: ACCOUNT, phone_e164: '+919811100030', state: 'in_flight',
    });
    const session = await softphoneSession(agent);
    await openStation(session.id);
    const refused = await runtime.softphone.placeCall(actor(agent), {
      sessionId: session.id, to: '+919811100030', campaignId: campaign.id,
      overrides: { dnc_note: 'This note cannot override an in-flight contact.' },
    });
    expect(refused.ok ? null : refused.refusal).toEqual({ code: 'contact_in_flight', campaign_id: campaign.id, contact_id: contact.id });
    expect(await runtime.agents.manualCallOf(session.id)).toBeNull();
    const { rows } = await getTestPool().query('SELECT count(*)::int AS n FROM agency_manual_calls WHERE session_id = $1', [session.id]);
    expect(rows[0].n).toBe(0);
  });

  it('a campaign the agent is not staffed on is not taggable', async () => {
    const agent = randomUUID();
    const campaign = await insertAgencyCampaign({ status: 'paused', tenant_id: TENANT, account_id: ACCOUNT });
    const session = await softphoneSession(agent);
    await openStation(session.id);
    const refused = await runtime.softphone.placeCall(actor(agent, { supervise: false }), {
      sessionId: session.id, to: '+919811100040', campaignId: campaign.id,
    });
    expect(refused.ok ? null : refused.refusal.code).toBe('campaign_not_taggable');
  });

  it('concurrent placeCall on one session: exactly one wins, the other sees its call', async () => {
    const agent = randomUUID();
    const campaign = await insertAgencyCampaign({ status: 'paused', tenant_id: TENANT, account_id: ACCOUNT, disposition_catalog: CATALOG });
    await insertAgencyContact(campaign.id, { tenant_id: TENANT, account_id: ACCOUNT, phone_e164: '+919811100050' });
    const session = await softphoneSession(agent);
    await openStation(session.id);
    const results = await Promise.all(Array.from({ length: 5 }, () => runtime.softphone.placeCall(actor(agent), {
      sessionId: session.id, to: '+919811100050', campaignId: campaign.id,
    })));
    const won = results.filter((r) => r.ok);
    expect(won).toHaveLength(1);
    const winner = won[0]!;
    for (const r of results) {
      if (r.ok) continue;
      expect(r.refusal.code).toBe('manual_call_live');
      expect((r.refusal as { call: { id: string } }).call.id).toBe(winner.ok ? winner.call.id : '');
    }
    const { rows } = await getTestPool().query('SELECT count(*)::int AS n FROM agency_manual_calls WHERE session_id = $1', [session.id]);
    expect(rows[0].n).toBe(1);
    if (winner.ok) {
      await runtime.softphone.hangup(actor(agent), winner.call.id);
      await waitFor('settled', async () => (await manualRow(winner.call.id)).settled_at);
    }
  });

  it('a dial whose roster match runs after its own session\'s other dial committed sees that call, not contact_in_flight', async () => {
    // The interleaving the concurrent case above hits only by chance, forced: B passes
    // the session's unsettled-call check before A commits, and reads the roster after
    // A claimed the contact. The contact is `in_flight` because of B's OWN session.
    const agent = randomUUID();
    const campaign = await insertAgencyCampaign({ status: 'paused', tenant_id: TENANT, account_id: ACCOUNT, disposition_catalog: CATALOG });
    await insertAgencyContact(campaign.id, { tenant_id: TENANT, account_id: ACCOUNT, phone_e164: '+919811100055' });
    const session = await softphoneSession(agent);
    await openStation(session.id);

    const real = agencyContactRepository.findForManualMatch.bind(agencyContactRepository);
    let releaseA!: () => void;
    let releaseB!: () => void;
    const gateA = new Promise<void>((r) => { releaseA = r; });
    const gateB = new Promise<void>((r) => { releaseB = r; });
    let calls = 0;
    const match = vi.spyOn(agencyContactRepository, 'findForManualMatch').mockImplementation(async (...args) => {
      const nth = ++calls;
      // A holds at its roster read until B is past the session check; B holds at its
      // own until A has committed its row and claimed the contact.
      await (nth === 1 ? gateA : gateB);
      return real(...args);
    });
    try {
      const a = runtime.softphone.placeCall(actor(agent), { sessionId: session.id, to: '+919811100055', campaignId: campaign.id });
      await waitFor('A at the roster read', () => calls >= 1);
      const b = runtime.softphone.placeCall(actor(agent), { sessionId: session.id, to: '+919811100055', campaignId: campaign.id });
      await waitFor('B at the roster read', () => calls >= 2);
      releaseA();
      const won = await a;
      if (!won.ok) throw new Error(won.refusal.code);
      releaseB();
      const lost = await b;
      expect(lost.ok ? null : lost.refusal.code).toBe('manual_call_live');
      expect((lost.ok ? null : (lost.refusal as { call: { id: string } }).call.id)).toBe(won.call.id);
      await runtime.softphone.hangup(actor(agent), won.call.id);
      await waitFor('settled', async () => (await manualRow(won.call.id)).settled_at);
    } finally {
      releaseA();
      releaseB();
      match.mockRestore();
    }
  });

  it('a reconnect mid-call re-attaches the media leg and restores the call after ready', async () => {
    const agent = randomUUID();
    const session = await softphoneSession(agent);
    const first = await openStation(session.id);
    const placed = await runtime.softphone.placeCall(actor(agent), {
      sessionId: session.id, to: '+919811100060', campaignId: (await insertAgencyCampaign({ status: 'paused', tenant_id: TENANT, account_id: ACCOUNT })).id,
    });
    if (!placed.ok) throw new Error(placed.refusal.code);
    const webrtcCallId = await webrtcCallIdOf(placed.call.id);
    answer(webrtcCallId);
    await waitFor('bridged', () => lastCall(first)?.state === 'bridged');

    // The wifi drops: the bridge holds the answered call for a re-attach.
    await first.close();
    await waitFor('grace armed', () => getVoiceEngine()!.bridge.getSession(webrtcCallId)?.browserLegGraceArmed);
    expect((await runtime.agents.get(session.id))?.state).toBe('break');

    const second = await openStation(session.id);
    const restored = await waitFor('manual_call after ready', () => lastCall(second));
    const readyAt = second.frames.findIndex((f) => f['event'] === 'ready');
    const callAt = second.frames.findIndex((f) => f['event'] === 'manual_call');
    expect(callAt).toBeGreaterThan(readyAt);
    expect(restored.id).toBe(placed.call.id);
    expect(restored.state).toBe('bridged');
    expect(getVoiceEngine()!.bridge.getSession(webrtcCallId)?.browserLegGraceArmed).toBe(false);

    await runtime.softphone.hangup(actor(agent), placed.call.id);
    await carrierEnded(webrtcCallId);
    await waitFor('awaiting outcome', () => lastCall(second)?.requires_disposition);
    // A reload while the outcome is owed restores it too.
    await second.close();
    await sleep(100);
    const third = await openStation(session.id);
    const owed = await waitFor('owed call after ready', () => lastCall(third));
    expect(owed.requires_disposition).toBe(true);
    expect(await runtime.agents.manualCallOf(session.id)).toBe(placed.call.id);
    const done = await runtime.softphone.submitDisposition(actor(agent), placed.call.id, { code: 'voicemail' });
    expect(done.ok).toBe(true);
  });

  it('switch from a live campaign call is queued, applied at its end; return refused while a call is unsettled', async () => {
    const agent = randomUUID();
    const campaign = await insertAgencyCampaign({
      tenant_id: TENANT, account_id: ACCOUNT, status: 'running', wrapup_seconds: 0,
      disposition_catalog: JSON.stringify([]),
    });
    await insertAgencyContact(campaign.id, { tenant_id: TENANT, account_id: ACCOUNT, phone_e164: '+919811100070' });
    // Keeps the campaign open: once the call to the contact above ends, the roster
    // owes nothing, and a pacing tick before the second contact goes in below would
    // complete the campaign (`maybeFinalize`), which then never ticks `no_agents` (seen
    // on CI). Due tomorrow, so no claim takes it before then.
    await insertAgencyContact(campaign.id, {
      tenant_id: TENANT, account_id: ACCOUNT, phone_e164: '+919811100079',
      next_attempt_at: new Date(Date.now() + 86_400_000),
    });
    const session = await campaignSession(campaign.id, agent);
    const station = await openStation(session.id);
    await runtime.agents.set(session.id, 'available', { leaseMs: AGENT_LEASE_MS.available });
    await agencyAgentSessionRepository.setState(session.id, 'available');

    const reserved = await waitFor('campaign reservation', () => station.frames.find((f) => f['event'] === 'reserved'), 15_000);
    const attemptId = reserved['attempt'].attempt_id as string;
    const campaignLeg = await waitFor('campaign leg', async () => {
      const { rows } = await getTestPool().query('SELECT webrtc_call_id FROM agency_call_attempts WHERE id = $1', [attemptId]);
      return rows[0]?.webrtc_call_id ?? null;
    });
    answer(campaignLeg);
    await waitFor('on_call', async () => (await runtime.agents.get(session.id))?.state === 'on_call');

    // Mid-call: the switch is queued, not applied.
    const switched = await runtime.softphone.switchToSoftphone(session.id, actor(agent));
    if (!switched.ok) throw new Error(switched.refusal.code);
    expect(switched.queued).toBe(true);
    expect(switched.response).toMatchObject({ state: 'on_call', pending_state: 'break', break_reason: 'soft_phone' });
    expect(switched.fromState).toBe('on_call');
    expect(switched.unchanged).toBe(false);
    // Pressed again while queued: an idempotent repeat, not a second switch to audit.
    const again = await runtime.softphone.switchToSoftphone(session.id, actor(agent));
    expect(again.ok && again.unchanged).toBe(true);

    await carrierEnded(campaignLeg);
    await waitFor('soft_phone break applied', () => station.frames.some((f) =>
      f['event'] === 'agent_state' && f['state'] === 'break' && f['break_reason'] === 'soft_phone'));
    expect((await runtime.agents.get(session.id))?.state).toBe('break');

    // On the soft phone now: pacing must never reserve this agent. Not "nothing
    // happened for a while": the engine is shown leading and ticking this campaign
    // with a dialable contact on the roster, and deciding each time that it has no
    // agent — and only then is the absence of a reservation evidence.
    const ticks = idleTicks(campaign.id, 'no_agents');
    await insertAgencyContact(campaign.id, { tenant_id: TENANT, account_id: ACCOUNT, phone_e164: '+919811100071' });
    await ticks.atLeast(3);
    ticks.restore();
    expect(station.frames.filter((f) => f['event'] === 'reserved')).toHaveLength(1);
    expect((await runtime.agents.get(session.id))?.state).toBe('break');

    const placed = await runtime.softphone.placeCall(actor(agent), { sessionId: session.id, to: '+919811100072', campaignId: campaign.id });
    if (!placed.ok) throw new Error(placed.refusal.code);
    const leg = await webrtcCallIdOf(placed.call.id);
    answer(leg);
    await waitFor('bridged', () => lastCall(station)?.state === 'bridged');

    const whileLive = await runtime.softphone.returnFromSoftphone(session.id, actor(agent));
    expect(whileLive.ok ? null : whileLive.refusal.code).toBe('manual_call_live');
    await runtime.softphone.hangup(actor(agent), placed.call.id);
    await carrierEnded(leg);
    await waitFor('awaiting outcome', () => lastCall(station)?.requires_disposition);
    const whileOwed = await runtime.softphone.returnFromSoftphone(session.id, actor(agent));
    expect(whileOwed.ok ? null : whileOwed.refusal.code).toBe('manual_call_live');
    // The available route's write is refused too (the Lua guard).
    const avail = await setAvailableGuarded(runtime.agents, session.id);
    expect(avail.ok ? null : avail.refusal.code).toBe('manual_call_live');
    expect((await runtime.agents.get(session.id))?.state).toBe('break');

    const outcome = await runtime.softphone.submitDisposition(actor(agent), placed.call.id, { code: 'voicemail' });
    expect(outcome.ok).toBe(true);
    // Back in the pool, the agent is pacing's to reserve on its next tick: the roster
    // still holds the contact added above, so the state read after the return raced
    // a reservation. Pause the campaign first, and wait for the tick that announces
    // the pause: ticks for one campaign never overlap, so no later tick reserves.
    await agencyCampaignRepository.transitionStatus(campaign.id, ['running'], 'paused');
    await waitFor('pause announced', () => station.frames.some((f) =>
      f['event'] === 'campaign_state' && f['status'] === 'paused'));
    const back = await runtime.softphone.returnFromSoftphone(session.id, actor(agent));
    if (!back.ok) throw new Error(back.refusal.code);
    expect(back.response.state).toBe('available');
    expect((await runtime.agents.get(session.id))?.state).toBe('available');
    // Off the pool again before the next test.
    await runtime.agents.set(session.id, 'break');
  }, 40_000);

  it('pacing headroom shrinks by a live manual call on the account', async () => {
    const campaignAgent = randomUUID();
    const phoneAgent = randomUUID();
    const campaign = await insertAgencyCampaign({
      tenant_id: TENANT, account_id: NARROW_ACCOUNT, status: 'running', wrapup_seconds: 0,
      disposition_catalog: JSON.stringify([]),
    });
    const tag = await insertAgencyCampaign({ status: 'paused', tenant_id: TENANT, account_id: NARROW_ACCOUNT });
    await insertAgencyContact(campaign.id, { tenant_id: TENANT, account_id: NARROW_ACCOUNT, phone_e164: '+919811100080' });

    // The soft-phone call takes the account's only slot first.
    const phoneSession = await softphoneSession(phoneAgent, NARROW_ACCOUNT);
    const phoneStation = await openStation(phoneSession.id);
    const placed = await runtime.softphone.placeCall(actor(phoneAgent, { accountId: NARROW_ACCOUNT }), {
      sessionId: phoneSession.id, to: '+919811100081', campaignId: tag.id,
    });
    if (!placed.ok) throw new Error(placed.refusal.code);
    const leg = await webrtcCallIdOf(placed.call.id);

    const session = await campaignSession(campaign.id, campaignAgent, NARROW_ACCOUNT);
    const station = await openStation(session.id);
    // The engine leads and ticks this campaign with an available agent and a dialable
    // contact, and decides each time that the account has no slot: the manual call took
    // it. That, not a quiet interval, is what makes "no reservation" mean something.
    const ticks = idleTicks(campaign.id, 'no_slots');
    await runtime.agents.set(session.id, 'available', { leaseMs: AGENT_LEASE_MS.available });
    await agencyAgentSessionRepository.setState(session.id, 'available');
    await ticks.atLeast(3);
    ticks.restore();
    expect(station.frames.some((f) => f['event'] === 'reserved')).toBe(false);

    // The manual call ends unanswered: the slot frees and pacing dials.
    ringOut(leg);
    await waitFor('manual call settled', () => lastCall(phoneStation)?.settled_at);
    const reserved = await waitFor('reservation after the slot frees', () =>
      station.frames.find((f) => f['event'] === 'reserved'), 15_000);
    const attemptId = reserved['attempt'].attempt_id as string;
    const campaignLeg = await waitFor('campaign leg', async () => {
      const { rows } = await getTestPool().query('SELECT webrtc_call_id FROM agency_call_attempts WHERE id = $1', [attemptId]);
      return rows[0]?.webrtc_call_id ?? null;
    });
    ringOut(campaignLeg);
    await waitFor('attempt ended', async () => {
      const { rows } = await getTestPool().query('SELECT state FROM agency_call_attempts WHERE id = $1', [attemptId]);
      return rows[0]?.state === 'ended';
    });
    await runtime.agents.set(session.id, 'break');
  }, 40_000);

  it('an untagged call from a number synced off a tenant\'s own carrier account dials that carrier on that credential', async () => {
    const pool = getTestPool();
    await pool.query(
      `INSERT INTO telephony_providers (name, display_name, status) VALUES ('voicelink', 'VoiceLink', 'active'), ('plivo', 'Plivo', 'active')
       ON CONFLICT (name) DO UPDATE SET status = 'active'`);
    const { rows: [cred] } = await pool.query<{ id: string }>(
      `INSERT INTO telephony_credentials (tenant_id, provider, label, account_ref) VALUES ($1, 'plivo', 'Own', $2) RETURNING id`,
      [TENANT, `MA${randomUUID().replace(/-/g, '').slice(0, 18).toUpperCase()}`]);
    const PLIVO_NUMBER = '+14155550111';
    const { phoneNumberRepository } = await import('@magick-agency/db/repositories/phone-number.repository');
    expect(await phoneNumberRepository.syncForCredential(cred!.id, [{ phone_number: PLIVO_NUMBER, label: null }], null)).not.toBeNull();

    const agent = randomUUID();
    const session = await softphoneSession(agent);
    await openStation(session.id);
    fakePlivo.resolved.length = 0;
    const placed = await runtime.softphone.placeCall(actor(agent), { sessionId: session.id, to: '9811100077', callerId: PLIVO_NUMBER });
    if (!placed.ok) throw new Error(`refused: ${placed.refusal.code}`);
    expect(placed.call.caller_id).toBe(PLIVO_NUMBER);

    const webrtcCallId = await webrtcCallIdOf(placed.call.id);
    const { rows: [leg] } = await pool.query(
      'SELECT provider, telephony_credential_id, provider_request_id FROM agency_calls WHERE id = $1', [webrtcCallId]);
    expect(leg).toEqual({ provider: 'plivo', telephony_credential_id: cred!.id, provider_request_id: `req-${webrtcCallId}` });
    expect(fakePlivo.initiateCall).toHaveBeenCalledWith(expect.objectContaining({ callId: webrtcCallId, from: PLIVO_NUMBER }));
    expect(fakePlivo.resolved).toContainEqual(['plivo', cred!.id, 'dial', TENANT]);
    expect(fakeAdapter.initiateCall).not.toHaveBeenCalledWith(expect.objectContaining({ callId: webrtcCallId }));
    // The ringing frame says a hang-up stops it ringing, so the console does not warn.
    const ringing = await waitFor('ringing frame', () => {
      const c = lastCall(stations.at(-1)!);
      return c?.state === 'ringing' ? c : null;
    });
    expect(ringing.can_cancel_ringing).toBe(true);

    // Hung up while ringing: cancelled at the carrier by the dial's request id.
    expect((await runtime.softphone.hangup(actor(agent), placed.call.id)).ok).toBe(true);
    await waitFor('carrier cancel', () => fakePlivo.cancelDialRequest.mock.calls.length > 0);
    expect(fakePlivo.cancelDialRequest).toHaveBeenCalledWith(`req-${webrtcCallId}`);
    expect(fakePlivo.endCall).not.toHaveBeenCalled();
    await waitFor('manual call ended', () => lastCall(stations.at(-1)!)?.state === 'ended');
  });
});
