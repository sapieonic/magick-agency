import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The bridge half of connecting an inbound caller on a tenant's own Twilio account (docs/inbound.md
 * §5, docs/twilio.md §2.10, TW13), end to end through the real server against the mock Twilio
 * carrier: inbound enabled and the number linked through the real inbound service, the signed
 * answer callback, our TwiML (its stream bounded by the parked budget), the carrier's real media
 * socket, the agent's real station socket, Twilio's Recordings API started at the bind, and the
 * recording's status callback through our verified webhook to playback through the proxy.
 *
 * What decides WHEN to hold, bind or hang up is the agency's connector; a test router stands in
 * for it behind the inbound router seam (as `plivo-inbound-connect-bridge.test.ts`), so the
 * bridge members are driven directly: `acceptInboundCall` (connectable), `playInboundHold`,
 * `bindBorrowedBrowserLeg`, `forceEndWithOutcome`.
 *
 * The recording's status callback goes to the bridge's recording route (`webrtc-recording/<leg>`,
 * the outbound one, docs/twilio.md §2.7, §2.8): proven here for an inbound leg as Plivo's is in
 * `plivo-inbound-connect-bridge.test.ts`. It is accepted on the leg's webhook token and a signature
 * from the tenant's own account (the credential the inbound call is on), once (its replay and a
 * signature from the service's account are refused); the URL stored on the leg is the one we build
 * (TW14); it plays through the proxy on the tenant's account and stops when the credential is
 * revoked (B21). A recording callback that never comes is fetched from Twilio by the bridge's
 * recovery pass (TW31) for an inbound leg as for an outbound call; a call that ended on hold
 * recorded nothing and is never asked about.
 */

const { env } = vi.hoisted(() => {
  const e = {
    FF_AGENCY_DIALER: 'true',
    TWILIO_WEBHOOK_BASE_URL: 'https://agency.test/api/v1/webhooks/twilio',
    VOICELINK_WEBHOOK_BASE_URL: 'https://agency.test/api/v1/webhooks/voicelink',
    TWILIO_REQUEST_TIMEOUT_MS: '3000',
    MAX_CONCURRENT_CALLS: '100000',
    RATE_LIMIT_WEBHOOK_MAX: '1000000',
    RATE_LIMIT_CARRIER_MEDIA_MAX: '1000000',
    LOG_LEVEL: 'warn',
  };
  Object.assign(process.env, e);
  return { env: e };
});

import { randomBytes, randomUUID } from 'node:crypto';
import { getTestPool } from '../../../../../packages/db/test/helpers/test-db.js';
import { getTelephonyInboundService } from '../../../src/telephony/credentials/index.js';
import { writeTtsFile } from '../../../src/tts/tts-file-cache.js';
import { setInboundCallRouter, type InboundCallRouter } from '../../../src/seams/inbound-call-router.js';
import { getAgencyRuntime } from '../../../src/bootstrap/agency.js';
import type { InboundHoldResult } from '../../../src/core/webrtc-bridge-manager.js';
import type { TwilioCall, TwilioCallStep } from '../../mocks/twilio/index.js';
import {
  ACCOUNT, ADMIN, NO_RETRY, TENANT, TWILIO_INBOUND_ENV, TWILIO_NUMBER,
  closeTwilioInboundDb, initTwilioInboundDb, joinAgent, startTwilioInboundRig, waitFor, type TwilioInboundRig,
} from './twilio-inbound-rig.js';
import { insertAgencyCampaign } from '../agency/agency-factories.js';
import { routeTwilioFetch } from './twilio-rig.js';
import { signRecordingUrl } from '../../../src/utils/recording-url.js';
import { RECORDING_RECOVERY_MIN_AGE_MS } from '../../../src/core/bridge/recording-recovery.js';

const pool = () => getTestPool();
const CALLER = '+919812345678';
const PARKED = 120;
const ACTOR = { adminId: ADMIN, adminEmail: 'twilio-inbound@example.com' };

let rig: TwilioInboundRig | null = null;

function clip(ms: number): { hash: string; bytes: number } {
  const hash = randomBytes(20).toString('hex');
  const samples = Math.round((8000 * ms) / 1000);
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) pcm.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 8000)), i * 2);
  writeTtsFile(hash, pcm, 8000, 1);
  return { hash, bytes: samples };
}

interface Plan { record: boolean; preamble: string[]; hold: string | null }

interface LiveCall {
  inboundId: string;
  legId: string;
  carrierCallId: string;
  /** The answer's budget: the parked seconds plus the max duration once bound. */
  maxDurationSeconds: number;
  hold: Promise<InboundHoldResult> | null;
}

/** The stand-in for the connector: writes the media leg, takes the call in as connectable, holds it. */
function testRouter(r: TwilioInboundRig, plan: () => Plan, calls: LiveCall[]): InboundCallRouter {
  return {
    async answer(arrival) {
      const inboundId = randomUUID();
      const p = plan();
      const { rows } = await pool().query<{ id: string }>(
        `INSERT INTO agency_calls (tenant_id, account_id, caller_id, destination_phone, provider, provider_call_id,
                                   telephony_credential_id, status, answered_at, recording_requested, origin, inbound_call_id)
         VALUES ($1, $2, $3, $4, 'twilio', $5, $6, 'in_progress', now(), $7, 'inbound', $8) RETURNING id`,
        [arrival.tenantId, ACCOUNT, arrival.toE164, arrival.fromE164 ?? '', arrival.carrierCallId, arrival.credentialId, p.record, inboundId],
      );
      const legId = rows[0]!.id;
      const accepted = await r.bridge.acceptInboundCall({
        callId: legId, correlationId: inboundId, tenantId: arrival.tenantId, accountId: ACCOUNT, provider: 'twilio',
        telephonyCredentialId: arrival.credentialId, callerId: arrival.toE164, destinationPhone: arrival.fromE164 ?? '',
        carrierCallId: arrival.carrierCallId, takeSlots: true,
        connectable: true, browserCloseGraceMs: 8000, parkedSeconds: PARKED, record: p.record,
      });
      if (!accepted.accepted) return { kind: 'fallback' };
      const live: LiveCall = { inboundId, legId, carrierCallId: arrival.carrierCallId, maxDurationSeconds: accepted.maxDurationSeconds, hold: null };
      calls.push(live);
      live.hold = r.bridge.playInboundHold(inboundId, { preambleClipHashes: p.preamble, holdClipHash: p.hold });
      return { kind: 'stream', callId: legId, streamUrl: accepted.streamUrl, maxDurationSeconds: accepted.maxDurationSeconds };
    },
    async ended(hangup) {
      return { legId: calls.find((c) => c.carrierCallId === hangup.carrierCallId)?.legId ?? null };
    },
  };
}

function ring(r: TwilioInboundRig, steps: TwilioCallStep[]): TwilioCall {
  return r.carrier.ringInbound({ from: CALLER, to: TWILIO_NUMBER, accountSid: r.tenantAccount.sid, script: { name: 'inbound-connect', steps } });
}

const SPEECH = [...Array(50).fill(true), ...Array(50).fill(false)] as boolean[];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The URL we build for a recording on an account (§2.8, TW14). */
const builtRecordingUrl = (accountSid: string, recordingSid: string) =>
  `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Recordings/${recordingSid}.mp3`;

async function legRow(id: string) {
  const { rows } = await pool().query<{ status: string; outcome: string | null; talk_time_seconds: number | null; recording_url: string | null }>(
    'SELECT status, outcome, talk_time_seconds, recording_url FROM agency_calls WHERE id = $1', [id]);
  return rows[0]!;
}

let calls: LiveCall[] = [];
let plan: Plan;

beforeAll(() => {
  expect(env).toEqual(TWILIO_INBOUND_ENV);
  initTwilioInboundDb();
});
beforeEach(async () => {
  rig = await startTwilioInboundRig();
  await pool().query(`INSERT INTO accounts (id, tenant_id, name, slug) VALUES ($1, $2, 'Main', 'main') ON CONFLICT (id) DO NOTHING`, [ACCOUNT, TENANT]);
  const enabled = await getTelephonyInboundService().enable(rig.credentialId, ACTOR);
  if (!enabled.ok) throw new Error(`enable refused: ${JSON.stringify(enabled)}`);
  const linked = await getTelephonyInboundService().link(rig.numberId, ACTOR);
  if (!linked.ok) throw new Error(`link refused: ${JSON.stringify(linked)}`);
  calls = [];
  setInboundCallRouter(testRouter(rig, () => plan, calls));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  setInboundCallRouter(null);
  await rig?.carrier.settled();
  expect(rig?.carrier.offHost).toEqual([]);
  await rig?.stop();
  rig = null;
});
afterAll(closeTwilioInboundDb);

describe('a connectable inbound Twilio call through the bridge', () => {
  it('held (preamble, then the hold), the agent bound: audio both ways, recorded from the bind with the Recordings API, hung up by us; the recording stored and played', async () => {
    const r = rig!;
    const greeting = clip(300);
    const hold = clip(200);
    // Another recording of the account, named by the forged callbacks below (built from pieces).
    const forgedSid = `RE${'7c'.repeat(16)}`;
    plan = { record: true, preamble: [greeting.hash], hold: hold.hash };
    const campaign = await insertAgencyCampaign({
      tenant_id: TENANT, account_id: ACCOUNT, status: 'running', wrapup_seconds: 0,
      disposition_catalog: JSON.stringify([]), retry_policy: JSON.stringify(NO_RETRY),
      telephony_provider: 'twilio', telephony_credential_id: r.credentialId, caller_ids: [TWILIO_NUMBER],
    });
    const station = await joinAgent(r, campaign.id as string);

    const call = ring(r, [
      { do: 'answer' },
      { do: 'connect' },
      { do: 'start' },
      { do: 'mediaBackground', pattern: SPEECH },
      { do: 'waitFor', until: (c) => c.hungUpByApi, what: 'our REST hangup', timeoutMs: 30_000 },
      // Twilio posts the recording's status callback once the call has ended (the mock's
      // `finish`); then a captured copy of it is replayed, and two forged ones are posted.
      { do: 'waitFor', until: (c) => c.recordings[0]?.posted != null, what: 'the recording callback posted' },
      { do: 'replay' },
      { do: 'post', to: 'recording', params: { RecordingSid: forgedSid }, sign: { token: r.serviceAccount.authToken } },
      { do: 'post', to: 'recording', params: { RecordingSid: forgedSid }, token: randomUUID() },
    ]);
    const live = await waitFor('the call taken in', () => calls[0] ?? null);
    await waitFor('the stream open', () => call.opened);
    // Our TwiML streams; nothing is recorded from the TwiML (a connectable call is recorded from its bind, TW13).
    expect(call.verbs).toEqual(['Connect/Stream']);

    await waitFor('two passes of the hold', () => call.receivedMedia.reduce((n, b) => n + b.length, 0) >= greeting.bytes + 2 * hold.bytes, 10_000);
    expect(r.carrier.requestsTo('start_recording')).toHaveLength(0); // nothing recorded on hold
    expect(r.carrier.requestsTo('update_call')).toHaveLength(0); // nor limited on hold
    expect(station.media).toHaveLength(0);

    const ws = getAgencyRuntime()!.stations.socketFor(station.sessionId)!;
    expect(r.bridge.bindBorrowedBrowserLeg(live.inboundId, ws)).toBe(true);
    expect(await live.hold).toBe('released');
    const framesAtBind = call.receivedFrameCount;

    await waitFor('the agent hears the caller', () => station.media.length >= 10);
    station.talk(5);
    await waitFor('the caller hears the agent', () => call.receivedFrameCount >= framesAtBind + 5);
    expect(call.frameProblems).toEqual([]);

    // Limited on Twilio's side from the bind (the inbound TwiML carries no limit): one update with
    // `TimeLimit` alone, on the tenant's own account, past our own max duration from the bind.
    const limit = await waitFor('the time limit', () => r.carrier.requestsTo('update_call').find((q) => q.body['TimeLimit'] !== undefined) ?? null);
    expect(limit).toMatchObject({ status: 200, authorized: true, accountSid: r.tenantAccount.sid, id: call.sid });
    expect(limit.body['Status']).toBeUndefined();
    expect(Number(limit.body['TimeLimit'])).toBeGreaterThanOrEqual(live.maxDurationSeconds - PARKED + 60);
    expect(call.timeLimitUpdates).toEqual([Number(limit.body['TimeLimit'])]);

    // Recorded from the bind: Twilio's Recordings API on the call, on the tenant's own account.
    await waitFor('the start-recording request', () => r.carrier.requestsTo('start_recording').length === 1 || null);
    const rec = r.carrier.requestsTo('start_recording')[0]!;
    expect(rec).toMatchObject({ status: 201, authorized: true, accountSid: r.tenantAccount.sid, id: call.sid });
    expect(rec.body['RecordingStatusCallback']).toMatch(new RegExp(`^https://agency\\.test/api/v1/webhooks/twilio/webrtc-recording/${live.legId}\\?token=`));
    expect(call.recordings).toHaveLength(1);
    expect(call.recordings[0]!.source).toBe('StartCallRecordingAPI');

    await sleep(500);
    expect(await r.bridge.forceEndWithOutcome(live.inboundId, 'agent_hangup')).toBe(true);
    await call.done;
    expect(call.hungUpByApi).toBe(true);
    const leg = await waitFor('the leg ended', async () => {
      const row = await legRow(live.legId);
      return row.status === 'completed' ? row : null;
    });
    expect(leg.outcome).toBe('agent_hangup');

    // The recording callback for the inbound leg: accepted on the leg's webhook token and the
    // tenant account's signature, once. Its replay (the same signature: the replay key), one
    // signed by the service's account, and one with a token that is not the leg's are refused.
    await call.done;
    await r.carrier.settled();
    const [recording] = call.recordings;
    expect(recording!.posted).toMatchObject({ status: 200, signature: expect.any(String) });
    expect(recording!.posted!.url).toBe(rec.body['RecordingStatusCallback']);
    const recordingPosts = call.callbacks.filter((c) => c.to === 'recording');
    expect(recordingPosts.map((c) => c.status)).toEqual([200, 403, 403, 403]);
    expect(recordingPosts[1]!.signature).toBe(recording!.posted!.signature);
    expect(recordingPosts.slice(2).map((c) => c.params['RecordingSid'])).toEqual([forgedSid, forgedSid]);

    // The URL stored on the leg is ours, built from the validated Recording SID on the tenant's
    // own account (TW14), never the callback's `RecordingUrl`.
    const stored = await waitFor('the recording on the leg', async () => {
      const row = await legRow(live.legId);
      return row.recording_url ? row : null;
    });
    expect(stored.recording_url).toBe(builtRecordingUrl(r.tenantAccount.sid, recording!.sid));

    // Played through the proxy: fetched from Twilio with the tenant's account, the bytes streamed back.
    const upstream = routeTwilioFetch(r.carrier);
    const playPath = signRecordingUrl({ callId: live.legId, tenantId: TENANT, accountId: ACCOUNT }).path;
    const played = await r.app.inject({ method: 'GET', url: playPath });
    expect(played.statusCode).toBe(200);
    expect(played.headers['content-type']).toBe('audio/mpeg');
    expect(played.rawPayload.length).toBeGreaterThan(100);
    expect(r.carrier.mediaFetches).toEqual([{ recordingSid: recording!.sid, accountSid: r.tenantAccount.sid, status: 200 }]);
    expect(upstream.twilioUrls).toEqual([builtRecordingUrl(r.tenantAccount.sid, recording!.sid)]);

    // Revoking the credential the call is on (its number unlinked and inbound disabled first, as
    // a revoke requires) ends playback (B21): refused before anything is fetched.
    await station.close();
    await pool().query(`UPDATE agency_campaigns SET status = 'stopped' WHERE id = $1`, [campaign.id]);
    expect((await getTelephonyInboundService().unlink(r.numberId, ACTOR)).ok).toBe(true);
    expect((await getTelephonyInboundService().disable(r.credentialId, ACTOR)).ok).toBe(true);
    const revoked = await r.credentials.revoke(r.credentialId, ADMIN);
    expect(revoked).toMatchObject({ ok: true });
    const gone = await r.app.inject({ method: 'GET', url: playPath });
    expect(gone.statusCode).toBe(404);
    expect(gone.json()).toMatchObject({ code: 'recording_unavailable' });
    expect(gone.body).not.toContain(recording!.sid);
    expect(upstream.twilioUrls).toHaveLength(1);
    expect(r.carrier.mediaFetches).toHaveLength(1);
  }, 60_000);

  it('a caller who hangs up on hold: aborted, the leg ended by Twilio`s status callback, nothing hung up or recorded by us', async () => {
    const r = rig!;
    plan = { record: true, preamble: [], hold: null };
    const call = ring(r, [
      { do: 'answer' },
      { do: 'connect' },
      { do: 'start' },
      { do: 'waitFor', until: (c) => c.receivedFrameCount >= 20, what: 'the built-in hold tone' },
      { do: 'hangup', status: 'completed' },
    ]);
    const live = await waitFor('the call taken in', () => calls[0] ?? null);
    expect(await live.hold).toBe('aborted');
    await call.done;
    const leg = await waitFor('the leg ended', async () => {
      const row = await legRow(live.legId);
      return row.status === 'completed' ? row : null;
    });
    expect(leg.talk_time_seconds).toBe(0);
    expect(call.hungUpByApi).toBe(false);
    expect(call.statusesFor('status')).toEqual([200]);
    expect(r.carrier.requestsTo('update_call')).toHaveLength(0);
    expect(r.carrier.requestsTo('start_recording')).toHaveLength(0);
    // Nothing recorded, so nothing to fetch (TW31).
    expect(await r.bridge.recoverMissingRecordings({ now: Date.now() + RECORDING_RECOVERY_MIN_AGE_MS + 1_000 })).toBe(0);
    expect(r.carrier.requestsTo('list_call_recordings')).toHaveLength(0);
  });

  it('the recording callback never comes: the recovery pass fetches it on the tenant`s account and stores our URL on the leg, once (TW31)', async () => {
    const r = rig!;
    r.carrier.setAutoRecordingCallbacks(false);
    plan = { record: true, preamble: [], hold: null };
    const campaign = await insertAgencyCampaign({
      tenant_id: TENANT, account_id: ACCOUNT, status: 'running', wrapup_seconds: 0,
      disposition_catalog: JSON.stringify([]), retry_policy: JSON.stringify(NO_RETRY),
      telephony_provider: 'twilio', telephony_credential_id: r.credentialId, caller_ids: [TWILIO_NUMBER],
    });
    const station = await joinAgent(r, campaign.id as string);
    const call = ring(r, [
      { do: 'answer' },
      { do: 'connect' },
      { do: 'start' },
      { do: 'mediaBackground', pattern: SPEECH },
      { do: 'waitFor', until: (c) => c.hungUpByApi, what: 'our REST hangup', timeoutMs: 30_000 },
    ]);
    const live = await waitFor('the call taken in', () => calls[0] ?? null);
    await waitFor('the stream open', () => call.opened);
    const ws = getAgencyRuntime()!.stations.socketFor(station.sessionId)!;
    expect(r.bridge.bindBorrowedBrowserLeg(live.inboundId, ws)).toBe(true);
    expect(await live.hold).toBe('released');
    await waitFor('the start-recording request', () => r.carrier.requestsTo('start_recording').length === 1 || null);
    expect(await r.bridge.forceEndWithOutcome(live.inboundId, 'agent_hangup')).toBe(true);
    await call.done;
    await r.carrier.settled();
    await waitFor('the leg ended', async () => ((await legRow(live.legId)).status === 'completed' || null));
    const [recording] = call.recordings;
    expect(recording).toMatchObject({ status: 'completed', posted: null });
    expect((await legRow(live.legId)).recording_url).toBeNull();

    const due = Date.now() + RECORDING_RECOVERY_MIN_AGE_MS + 1_000;
    expect(await r.bridge.recoverMissingRecordings({ now: due })).toBe(1);
    expect(r.carrier.requestsTo('list_call_recordings').map((q) => [q.accountSid, q.id, q.status]))
      .toEqual([[r.tenantAccount.sid, call.sid, 200]]);
    expect((await legRow(live.legId)).recording_url).toBe(builtRecordingUrl(r.tenantAccount.sid, recording!.sid));
    expect(await r.bridge.recoverMissingRecordings({ now: due })).toBe(0);
    expect(r.carrier.requestsTo('list_call_recordings')).toHaveLength(1);
    await station.close();
  }, 60_000);
});
