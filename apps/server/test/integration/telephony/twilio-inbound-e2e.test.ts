import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Inbound calls on a tenant's own Twilio account (docs/twilio.md §2.10, TW19–TW22; docs/inbound.md
 * §3, §10), end to end through the real server against the mock Twilio carrier: inbound is enabled
 * and the number linked through the real inbound service (a TwiML App on the tenant's account,
 * the number pointed at it), a customer rings it, Twilio posts the signed answer callback to the
 * App's VoiceUrl, our TwiML streams the call to our pstn-stream (path token, TW8), the bridge plays
 * the route's clips and hangs up by REST, Twilio posts the status callback, and the spine ends.
 *
 * Real: Postgres, this lane's Redis, the app listening on loopback, the voice and agency
 * bootstraps, the bridge, the credential and inbound services, the Twilio adapter and inbound
 * client (the inbound rig, `twilio-inbound-rig.ts`). The P1 router answers (nobody is put
 * through); putting a caller through is `twilio-inbound-connect-bridge.test.ts`.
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

import { randomBytes } from 'node:crypto';
import { getTestPool } from '../../../../../packages/db/test/helpers/test-db.js';
import { TWILIO_HANGUP_TWIML } from '../../../src/telephony/twilio/twilio.adapter.js';
import { TWILIO_INBOUND_FALLBACK_TWIML, TWILIO_INBOUND_SPOKEN_TWIML } from '../../../src/telephony/twilio/twilio-inbound.webhook.js';
import { getTelephonyInboundService } from '../../../src/telephony/credentials/index.js';
import { writeTtsFile } from '../../../src/tts/tts-file-cache.js';
import { parseInboundRouteCreate } from '../../../src/agency/inbound/route-config.js';
import { startInboundCalls } from '../../../src/agency/inbound/start.js';
import { DncRegistry } from '../../../src/agency/dnc-registry.js';
import {
  agencyInboundCallRepository, agencyInboundRouteRepository, type AgencyInboundCallRecord,
} from '../../../src/db/repositories/agency.repository.js';
import { getInboundCallRouter, setInboundCallRouter } from '../../../src/seams/inbound-call-router.js';
import type { TwilioCall, TwilioCallStep } from '../../mocks/twilio/index.js';
import {
  ACCOUNT, ADMIN, TENANT, TWILIO_INBOUND_ENV, TWILIO_NUMBER,
  closeTwilioInboundDb, initTwilioInboundDb, startTwilioInboundRig, waitFor, type TwilioInboundRig,
} from './twilio-inbound-rig.js';

const pool = () => getTestPool();
const CALLER = '+919812345678';
const ACTOR = { adminId: ADMIN, adminEmail: 'twilio-inbound@example.com' };

let rig: TwilioInboundRig | null = null;
let p1: Awaited<ReturnType<typeof startInboundCalls>> | null = null;
let bootRouter: ReturnType<typeof getInboundCallRouter> | null = null;
let routeId = '';
let clips: { greeting: { id: string; bytes: number }; callback: { id: string; bytes: number }; closed: { id: string; bytes: number }; busy: { id: string; bytes: number } };

/** A clip on this replica's cache, as `ensurePcmClip` leaves an uploaded one, with its audio_files row. */
async function clip(ms: number): Promise<{ id: string; bytes: number }> {
  const hash = randomBytes(20).toString('hex');
  const samples = Math.round((8000 * ms) / 1000);
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) pcm.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 8000)), i * 2);
  writeTtsFile(hash, pcm, 8000, 1);
  const { rows } = await pool().query<{ id: string }>(
    `INSERT INTO audio_files (tenant_id, account_id, name, slug, original_filename, content_type, size_bytes, s3_key,
                              pcm_audio_hash, pcm_sample_rate, pcm_channels)
     VALUES ($1, $2, $3, $3, 'clip.wav', 'audio/wav', 1, $4, $5, 8000, 1) RETURNING id`,
    [TENANT, ACCOUNT, `clip-${hash.slice(0, 8)}`, `audio/${hash}.wav`, hash]);
  return { id: rows[0]!.id, bytes: samples };
}

const ALWAYS = [1, 2, 3, 4, 5, 6, 7].map((day) => ({ day, start: '00:00', end: '24:00' }));

/** Inbound enabled and the number linked through the real service; an open route with four clips on it. */
async function linkInbound(r: TwilioInboundRig): Promise<void> {
  const enabled = await getTelephonyInboundService().enable(r.credentialId, ACTOR);
  if (!enabled.ok) throw new Error(`enable refused: ${JSON.stringify(enabled)}`);
  const linked = await getTelephonyInboundService().link(r.numberId, ACTOR);
  if (!linked.ok) throw new Error(`link refused: ${JSON.stringify(linked)}`);
  clips = { greeting: await clip(300), callback: await clip(400), closed: await clip(350), busy: await clip(250) };
  const parsed = parseInboundRouteCreate({
    name: 'Main line', timezone: 'UTC', weekly_hours: ALWAYS,
    clips: { greeting: clips.greeting.id, callback: clips.callback.id, closed: clips.closed.id, busy: clips.busy.id },
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  const created = await agencyInboundRouteRepository.create({ tenantId: TENANT, accountId: ACCOUNT, createdBy: null, config: parsed.config });
  if (!created.ok) throw new Error('route create refused');
  routeId = created.route.id;
  const attached = await agencyInboundRouteRepository.attachNumber({ tenantId: TENANT, accountId: ACCOUNT, routeId, phoneNumberId: r.numberId, attachedBy: null });
  if (!attached.ok) throw new Error(`attach refused: ${attached.reason}`);
}

const STREAMED: TwilioCallStep[] = [
  { do: 'answer' },
  { do: 'connect' },
  { do: 'start' },
  { do: 'waitFor', until: (c) => c.hungUpByApi, what: 'our REST hangup', timeoutMs: 20_000 },
  { do: 'waitFor', until: (c) => c.callbacks.some((cb) => cb.to === 'status'), what: 'the status callback' },
];

function ring(r: TwilioInboundRig, o: { from?: string; to?: string; steps?: TwilioCallStep[] } = {}): TwilioCall {
  return r.carrier.ringInbound({
    from: o.from ?? CALLER, to: o.to ?? TWILIO_NUMBER, accountSid: r.tenantAccount.sid,
    script: { name: 'inbound', steps: o.steps ?? STREAMED },
  });
}

const spineOf = (call: TwilioCall): Promise<AgencyInboundCallRecord | null> => agencyInboundCallRepository.findByProviderCallId('twilio', call.sid);

async function ended(call: TwilioCall): Promise<AgencyInboundCallRecord> {
  return waitFor(`inbound call ${call.sid} ended`, async () => {
    const row = await spineOf(call);
    return row?.state === 'ended' ? row : null;
  }, 20_000, async () => JSON.stringify({ spine: await spineOf(call), callbacks: call.callbacks, errors: call.errors, twiml: call.twiml }));
}

const played = (call: TwilioCall): number => call.receivedMedia.reduce((n, b) => n + b.length, 0);

async function legOf(row: AgencyInboundCallRecord) {
  const { rows } = await pool().query<{ status: string; provider: string; provider_call_id: string | null; origin: string; ended_at: Date | null }>(
    'SELECT status, provider, provider_call_id, origin, ended_at FROM agency_calls WHERE id = $1', [row.webrtc_call_id]);
  return rows[0]!;
}

beforeAll(() => {
  expect(env).toEqual(TWILIO_INBOUND_ENV);
  initTwilioInboundDb();
});
beforeEach(async () => {
  rig = await startTwilioInboundRig();
  await pool().query(`INSERT INTO accounts (id, tenant_id, name, slug) VALUES ($1, $2, 'Main', 'main') ON CONFLICT (id) DO NOTHING`, [ACCOUNT, TENANT]);
  await linkInbound(rig);
  // P1's answer: the router without the P2 gate, so nobody is put through (as `plivo-inbound-e2e`).
  bootRouter = getInboundCallRouter();
  p1 = await startInboundCalls({ bridge: rig.bridge, dnc: new DncRegistry() });
});
afterEach(async () => {
  await rig?.carrier.settled();
  expect(rig?.carrier.offHost).toEqual([]);
  await p1?.stop();
  p1 = null;
  if (bootRouter) setInboundCallRouter(bootRouter);
  bootRouter = null;
  await rig?.stop();
  rig = null;
});
afterAll(closeTwilioInboundDb);

describe('an inbound call on a linked Twilio number (P1: nobody is connected)', () => {
  it('open: signed answer → our stream (path token, no recording) → greeting + "we will call you back" → our REST hangup → status callback ends the spine', async () => {
    const r = rig!;
    const call = ring(r);
    const row = await ended(call);
    await call.done;

    expect(call.twiml).toContain('<Connect><Stream');
    expect(call.verbs).not.toContain('Start/Recording');
    expect(call.streamUrl).toMatch(new RegExp(`^wss://agency\\.test/api/v1/webrtc-call/${row.webrtc_call_id}/pstn-stream/`));
    expect(call.streamQueryDropped).toBe(false);
    expect(call.statusesFor('answer')).toEqual([200]);
    expect(call.statusesFor('status')).toEqual([200]);
    expect(call.statusesFor('fallback')).toEqual([]);
    expect(call.hungUpByApi).toBe(true);
    expect(call.frameProblems).toEqual([]);
    expect(played(call)).toBe(clips.greeting.bytes + clips.callback.bytes);

    expect(row).toMatchObject({
      tenant_id: TENANT, account_id: ACCOUNT, route_id: routeId, phone_number_id: r.numberId, telephony_credential_id: r.credentialId,
      provider: 'twilio', provider_call_id: call.sid, from_e164: CALLER, to_e164: TWILIO_NUMBER, outcome: 'overflow', follow_up_status: 'open',
    });
    expect(row.answered_at).not.toBeNull();
    await waitFor('the leg ended', async () => (await legOf(row)).ended_at !== null);
    expect(await legOf(row)).toMatchObject({ status: 'completed', provider: 'twilio', origin: 'inbound' });
  });

  it('the caller hangs up mid-message: abandoned_in_queue, no REST hangup of ours; the status callback settles the leg', async () => {
    const r = rig!;
    const long = await clip(4000);
    const res = await agencyInboundRouteRepository.update(TENANT, ACCOUNT, routeId, { clips: { callback: long.id } }, null);
    if (!res.ok) throw new Error('route update refused');
    const call = ring(r, {
      steps: [
        { do: 'answer' }, { do: 'connect' }, { do: 'start' },
        { do: 'waitFor', until: (c) => c.receivedMedia.length > 20, what: 'the messages playing' },
        { do: 'hangup', status: 'completed' },
      ],
    });
    const row = await ended(call);
    await call.done;
    expect(row).toMatchObject({ outcome: 'abandoned_in_queue', follow_up_status: 'open' });
    expect(call.hungUpByApi).toBe(false);
    expect(call.statusesFor('status')).toEqual([200]);
    await waitFor('the leg ended', async () => (await legOf(row)).ended_at !== null);
  });

  it('a withheld caller (Twilio`s anonymous number) is a Missed row with no number', async () => {
    const row = await ended(ring(rig!, { from: '+266696687' }));
    expect(row).toMatchObject({ from_e164: null, matched_contact_id: null, follow_up_status: 'open' });
  });

  it('closed hours (the tenant default, no route): the closed message spoken by Twilio (`<Say>`), nothing streamed; a Missed row', async () => {
    await agencyInboundRouteRepository.setNumbers({ tenantId: TENANT, accountId: ACCOUNT, routeId, phoneNumberIds: [], userId: null });
    const call = ring(rig!, { steps: [{ do: 'answer' }] });
    await call.done;
    expect(call.twiml).toBe(TWILIO_INBOUND_SPOKEN_TWIML.closed);
    expect(call.said).toEqual([{ text: expect.stringMatching(/closed/i), attrs: { language: 'en-GB' } }]);
    expect(call.streamUrl).toBeNull();
    expect(await spineOf(call)).toMatchObject({ state: 'ended', outcome: 'closed', account_id: null, webrtc_call_id: null, follow_up_status: 'open' });
  });

  it('a disabled credential that still verifies: answered closed, a Missed row', async () => {
    const r = rig!;
    await pool().query(`UPDATE telephony_credentials SET status = 'disabled' WHERE id = $1`, [r.credentialId]);
    const call = ring(r);
    const row = await ended(call);
    await call.done;
    expect(played(call)).toBe(clips.greeting.bytes + clips.closed.bytes);
    expect(row).toMatchObject({ outcome: 'closed', follow_up_reason: 'closed' });
  });

  it('a number not linked (unlinked on our side) is hung up: a `rejected` row, nothing streamed', async () => {
    await pool().query('UPDATE phone_numbers SET inbound_linked_at = NULL WHERE id = $1', [rig!.numberId]);
    const call = ring(rig!, { steps: [{ do: 'answer' }] });
    await call.done;
    expect(call.twiml).toBe(TWILIO_HANGUP_TWIML);
    expect(await spineOf(call)).toMatchObject({ state: 'ended', outcome: 'rejected', account_id: null, webrtc_call_id: null, follow_up_status: null });
  });

  it('a number never synced, pointed at our App by hand in Twilio`s console, is hung up and taken in by no account', async () => {
    const r = rig!;
    const unsynced = '+14155550277';
    r.carrier.addNumber(r.tenantAccount.sid, { phoneNumber: unsynced, voiceApplicationSid: r.carrier.number(TWILIO_NUMBER, r.tenantAccount.sid)!.voiceApplicationSid });
    const call = ring(r, { to: unsynced, steps: [{ do: 'answer' }] });
    await call.done;
    expect(call.twiml).toBe(TWILIO_HANGUP_TWIML);
    const row = await spineOf(call);
    expect(row?.account_id ?? null).toBeNull();
    expect(row?.webrtc_call_id ?? null).toBeNull();
  });

  it('a wrong signature (another account`s token, or over another URL) is hung up and writes nothing', async () => {
    const forged = ring(rig!, { steps: [{ do: 'answer', sign: { token: 'ab'.repeat(16) } }] });
    await forged.done;
    expect(forged.twiml).toBe(TWILIO_HANGUP_TWIML);
    expect(await spineOf(forged)).toBeNull();
    const elsewhere = ring(rig!, { steps: [{ do: 'answer', sign: { url: `https://elsewhere.test/api/v1/webhooks/twilio/inbound-answer/${rig!.credentialId}` } }] });
    await elsewhere.done;
    expect(elsewhere.twiml).toBe(TWILIO_HANGUP_TWIML);
    expect(await spineOf(elsewhere)).toBeNull();
  });

  it('a replayed status callback is refused 403; the call ends once', async () => {
    const call = ring(rig!, { steps: [...STREAMED, { do: 'replay' }] });
    await ended(call);
    await call.done;
    expect(call.statusesFor('status')).toEqual([200, 403]);
  });

  it('the answer URL failing (not 2xx): Twilio fetches the App`s fallback, our fixed TwiML that promises nothing (TW22)', async () => {
    const r = rig!;
    // A refusal is a 200 with a hangup, so the answer is made to fail by pointing the App's
    // VoiceUrl at a path that is not ours (as an outage or a deploy would answer).
    const app = [...r.tenantAccount.applications.values()].find((a) => a.friendlyName === `inbound-${r.credentialId}`)!;
    app.voiceUrl = app.voiceUrl.replace('/inbound-answer/', '/inbound-answer-gone/');
    const call = ring(r, { steps: [{ do: 'answer' }] });
    await call.done;
    expect(call.statusesFor('answer')).toEqual([404]);
    expect(call.statusesFor('fallback')).toEqual([200]);
    expect(call.twiml).toBe(TWILIO_INBOUND_FALLBACK_TWIML);
  });

  it('a revoked credential: inbound disabled and the credential revoked, a callback with the old token is hung up', async () => {
    const r = rig!;
    const app = [...r.tenantAccount.applications.values()].find((a) => a.friendlyName === `inbound-${r.credentialId}`)!;
    const oldVoiceUrl = app.voiceUrl;
    await agencyInboundRouteRepository.setNumbers({ tenantId: TENANT, accountId: ACCOUNT, routeId, phoneNumberIds: [], userId: null });
    expect((await getTelephonyInboundService().unlink(r.numberId, ACTOR)).ok).toBe(true);
    expect((await getTelephonyInboundService().disable(r.credentialId, ACTOR)).ok).toBe(true);
    expect((await r.credentials.revoke(r.credentialId, ADMIN)).ok).toBe(true);
    // The tenant points the number back at an App with our old URL (a copy left in their console).
    const copy = r.carrier.addApplication(r.tenantAccount.sid, { friendlyName: 'copy', voiceUrl: oldVoiceUrl });
    r.carrier.number(TWILIO_NUMBER, r.tenantAccount.sid)!.voiceApplicationSid = copy.sid;
    const call = ring(r, { steps: [{ do: 'answer' }] });
    await call.done;
    expect(call.twiml).toBe(TWILIO_HANGUP_TWIML);
    expect(await spineOf(call)).toBeNull();
  });
});
