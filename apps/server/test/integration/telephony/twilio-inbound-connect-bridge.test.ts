import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The bridge half of connecting an inbound caller on a tenant's own Twilio account (docs/inbound.md
 * §5, docs/twilio.md §2.10, TW13), end to end through the real server against the mock Twilio
 * carrier: inbound enabled and the number linked through the real inbound service, the signed
 * answer callback, our TwiML (its stream bounded by the parked budget), the carrier's real media
 * socket, the agent's real station socket, and Twilio's Recordings API started at the bind.
 *
 * What decides WHEN to hold, bind or hang up is the agency's connector; a test router stands in
 * for it behind the inbound router seam (as `plivo-inbound-connect-bridge.test.ts`), so the
 * bridge members are driven directly: `acceptInboundCall` (connectable), `playInboundHold`,
 * `bindBorrowedBrowserLeg`, `forceEndWithOutcome`.
 *
 * The recording's own status callback goes to the outbound recording route (`webrtc-recording`),
 * which is TW-D's: here only the start is asserted (the request, its callback URL and token).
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
      const live: LiveCall = { inboundId, legId, carrierCallId: arrival.carrierCallId, hold: null };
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

async function legRow(id: string) {
  const { rows } = await pool().query<{ status: string; outcome: string | null; talk_time_seconds: number | null }>(
    'SELECT status, outcome, talk_time_seconds FROM agency_calls WHERE id = $1', [id]);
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
  setInboundCallRouter(null);
  await rig?.carrier.settled();
  expect(rig?.carrier.offHost).toEqual([]);
  await rig?.stop();
  rig = null;
});
afterAll(closeTwilioInboundDb);

describe('a connectable inbound Twilio call through the bridge', () => {
  it('held (preamble, then the hold), the agent bound: audio both ways, recorded from the bind with the Recordings API, hung up by us', async () => {
    const r = rig!;
    const greeting = clip(300);
    const hold = clip(200);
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
    ]);
    const live = await waitFor('the call taken in', () => calls[0] ?? null);
    await waitFor('the stream open', () => call.opened);
    // Our TwiML streams; nothing is recorded from the TwiML (a connectable call is recorded from its bind, TW13).
    expect(call.verbs).toEqual(['Connect/Stream']);

    await waitFor('two passes of the hold', () => call.receivedMedia.reduce((n, b) => n + b.length, 0) >= greeting.bytes + 2 * hold.bytes, 10_000);
    expect(r.carrier.requestsTo('start_recording')).toHaveLength(0); // nothing recorded on hold
    expect(station.media).toHaveLength(0);

    const ws = getAgencyRuntime()!.stations.socketFor(station.sessionId)!;
    expect(r.bridge.bindBorrowedBrowserLeg(live.inboundId, ws)).toBe(true);
    expect(await live.hold).toBe('released');
    const framesAtBind = call.receivedFrameCount;

    await waitFor('the agent hears the caller', () => station.media.length >= 10);
    station.talk(5);
    await waitFor('the caller hears the agent', () => call.receivedFrameCount >= framesAtBind + 5);
    expect(call.frameProblems).toEqual([]);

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
    await station.close();
  });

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
  });
});
