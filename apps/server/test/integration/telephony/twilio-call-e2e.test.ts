import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Twilio calls end to end (docs/twilio.md §2.3–2.8, §4 TW-D), on a tenant's OWN Twilio account
 * and on the service's own (TW3): the pacing loop (or the soft phone) dials through the real
 * bridge and `TwilioAdapter`; the mock Twilio carrier rings, answers (fetching our answer TwiML,
 * starting the recording it names and streaming to the `<Stream>` it names, its query dropped),
 * posts its signed callbacks to the real routes, and takes our REST hangups. `twilio-rig.ts` says
 * what is real (everything in the call path).
 *
 * On the tenant's account: a full call with audio both ways and the agent's hangup (the recording
 * stored as the URL we build, played through the proxy, and refused once the credential is
 * revoked); the customer's hangup; a hangup while it rings (Twilio stops the ring) and a late
 * answer; busy, no answer, failed; forged and replayed callbacks; a repeated answer; 401 (PL2),
 * 429 (PL7), five 4xx in a row (PL11) and 5xx; a credential disabled while its campaign runs; the
 * credential's own cap (CR13); a stored recording URL that is not a recording of the call's
 * account, refused before any request. On the service's own account: a number added by hand
 * dialled from, with its recording played on the service's account; a pinned number never dialled
 * (CR9). And the soft phone, on each account. The ring deadline, which waits on real time, is
 * `twilio-ring-deadline-wall-clock.test.ts`.
 */

const { env } = vi.hoisted(() => {
  const e = {
    FF_AGENCY_DIALER: 'true',
    TWILIO_WEBHOOK_BASE_URL: 'https://agency.test/api/v1/webhooks/twilio',
    TWILIO_ACCOUNT_SID: `AC${'5a'.repeat(16)}`,
    TWILIO_AUTH_TOKEN: '5e'.repeat(16),
    TWILIO_CALLS_PER_SECOND: '100',
    TWILIO_REQUEST_TIMEOUT_MS: '3000',
    VOICELINK_WEBHOOK_BASE_URL: 'https://agency.test/api/v1/webhooks/voicelink',
    MAX_CONCURRENT_CALLS: '100000',
    RATE_LIMIT_WEBHOOK_MAX: '1000000',
    RATE_LIMIT_CARRIER_MEDIA_MAX: '1000000',
    SUPER_ADMIN_JWT_SECRET: 'twilio-e2e-super-admin-secret-01',
    LOG_LEVEL: 'warn',
  };
  Object.assign(process.env, e);
  return { env: e };
});

import { getTestPool } from '../../../../../packages/db/test/helpers/test-db.js';
import { getAgencyRuntime } from '../../../src/bootstrap/agency.js';
import { auditLogger } from '../../../src/audit/audit-logger.js';
import { campaignCredentialStartRefusal } from '../../../src/agency/campaign-carrier.js';
import { signRecordingUrl } from '../../../src/utils/recording-url.js';
import { TWILIO_HANGUP_TWIML } from '../../../src/telephony/twilio/twilio.adapter.js';
import { bits, isLoudMulaw, isLoudPcm16 } from '../../mocks/voicelink/audio-pattern.js';
import type { TwilioCall, TwilioCallScript } from '../../mocks/twilio/index.js';
import { insertAgencyContact } from '../agency/agency-factories.js';
import {
  ACCOUNT, ADMIN, SERVICE_NUMBER, SERVICE_SID, TENANT, TENANT_NUMBER, TWILIO_E2E_ENV, attemptOf, callRow, campaignRow, closeTwilioDb,
  initTwilioDb, joinAgent, joinSoftphone, routeTwilioFetch, softphoneLegOf, startTwilioRig, twilioCampaign, waitFor,
  type Station, type TwilioRig,
} from './twilio-rig.js';

const TERMINAL = new Set(['completed', 'no_answer', 'busy', 'canceled', 'failed']);

let rig: TwilioRig | null = null;
let station: Station | null = null;

beforeAll(() => {
  expect(env).toEqual(TWILIO_E2E_ENV); // one source of truth for the env the rig expects
  initTwilioDb();
});
beforeEach(async () => { rig = await startTwilioRig(); });
afterEach(async () => {
  await station?.close();
  station = null;
  await rig?.carrier.settled();
  await rig?.stop();
  rig = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
afterAll(closeTwilioDb);

/** The one call the mock placed, and the attempt and row behind it. */
async function placed(r: TwilioRig, campaignId: string): Promise<{ call: TwilioCall; attemptId: string; callId: string }> {
  const call = await waitFor('the dial reached the carrier', () => r.carrier.callOrder[0]);
  const attempt = await waitFor('the attempt', async () => {
    const a = await attemptOf(campaignId);
    return a?.webrtc_call_id ? a : null;
  });
  expect(attempt.webrtc_call_id).toBe(call.callId);
  return { call, attemptId: attempt.id, callId: call.callId };
}

async function terminalRow(callId: string, extra: (row: NonNullable<Awaited<ReturnType<typeof callRow>>>) => boolean = () => true) {
  return waitFor(`call ${callId} terminal`, async () => {
    const row = await callRow(callId);
    return row && TERMINAL.has(row.status) && row.ended_at && extra(row) ? row : null;
  }, 20_000, async () => JSON.stringify(await callRow(callId)));
}

/** The URL we build for a recording on an account (§2.8). */
const builtRecordingUrl = (accountSid: string, recordingSid: string) =>
  `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Recordings/${recordingSid}.mp3`;

/** An answered call the agent hangs up: ring, answer, stream, the customer's audio, then wait for our REST hangup. */
function answeredScript(pattern: boolean[]): TwilioCallScript {
  return {
    name: 'answered, the agent hangs up',
    steps: [
      { do: 'ring' },
      { do: 'answer' },
      { do: 'connect' },
      { do: 'start' },
      { do: 'media', pattern },
      { do: 'waitFor', until: (c) => c.hungUpByApi, what: 'our REST hangup', timeoutMs: 20_000 },
    ],
  };
}

/** The agent hears the customer's pattern in order, and the customer hears the agent. */
async function audioBothWays(call: TwilioCall, s: Station, pattern: boolean[]): Promise<void> {
  await waitFor('the customer heard by the agent', () => s.media.length >= pattern.length, 20_000,
    () => `${s.media.length} frames, carrier errors ${JSON.stringify(call.errors)}`);
  expect(bits(s.media.slice(0, pattern.length).map(isLoudPcm16))).toBe(bits(pattern));
  s.talk(25, true);
  await waitFor('the agent heard by the customer', () => call.receivedMedia.length >= 20);
  expect(call.receivedMedia.filter(isLoudMulaw).length).toBeGreaterThan(10);
  // Every frame Twilio got carried its stream's `streamSid`.
  expect(call.frameProblems).toEqual([]);
}

describe('a campaign call on the tenant`s own Twilio account, through the real server', () => {
  it('(a) dial → ring → answer TwiML → stream → agent hangup → REST hangup by the SID → completed; the recording is our URL and plays through the proxy', async () => {
    const r = rig!;
    const pattern = Array.from({ length: 25 }, (_, i) => i % 3 !== 1);
    r.carrier.setScript(() => answeredScript(pattern));
    const { campaignId } = await twilioCampaign(r);
    station = await joinAgent(r, campaignId);
    const { call, attemptId, callId } = await placed(r, campaignId);

    // The dial: on the tenant's account, from its synced number, no stream URL in it, the answer
    // callback's token in the URL's query.
    const [dial] = r.carrier.requestsTo('create_call');
    expect(dial).toMatchObject({ status: 201, authorized: true, accountSid: r.tenant.sid });
    expect(dial!.body).toMatchObject({ From: TENANT_NUMBER, To: '+919812345678', Method: 'POST', StatusCallbackMethod: 'POST' });
    expect(call.request.Url).toMatch(new RegExp(`^https://agency\\.test/api/v1/webhooks/twilio/webrtc-answer/${callId}\\?token=[0-9a-f-]{36}$`));
    expect(JSON.stringify(dial!.body)).not.toContain('pstn-stream');

    await audioBothWays(call, station, pattern);
    expect(await getAgencyRuntime()!.dialer.hangupAttempt(attemptId)).toBe(true);
    await r.carrier.settled();

    expect(call.errors).toEqual([]);
    expect(call.statusesFor('status')).toEqual([200, 200]);
    expect(call.statusCallbackSequence).toEqual(['ringing', 'completed']);
    expect(call.statusesFor('answer')).toEqual([200]);
    expect(call.callbacks.find((c) => c.to === 'answer')!.contentType).toMatch(/^text\/xml/);
    expect(call.verbs).toEqual(['Start/Recording', 'Connect/Stream']);
    // TW8: the token is in the stream URL's path; Twilio had no query to drop.
    expect(call.streamUrl).toMatch(new RegExp(`^wss://agency\\.test/api/v1/webrtc-call/${callId}/pstn-stream/[0-9a-f-]{36}$`));
    expect(call.streamQueryDropped).toBe(false);
    expect(call.statusesFor('recording')).toEqual([200]);
    // Hung up by Twilio's Call SID (`Status=completed`), once.
    expect(r.carrier.requestsTo('update_call').map((q) => [q.id, q.body['Status'], q.status])).toEqual([[call.sid, 'completed', 200]]);

    const [recording] = call.recordings;
    const row = await terminalRow(callId, (x) => x.recording_url !== null);
    expect(row).toMatchObject({
      status: 'completed',
      provider: 'twilio',
      provider_call_id: call.sid,
      provider_request_id: null,
      telephony_credential_id: r.credentialId,
      caller_id: TENANT_NUMBER,
      recording_url: builtRecordingUrl(r.tenant.sid, recording!.sid),
    });
    expect(row.answered_at).not.toBeNull();
    await waitFor('attempt ended connected', async () => (await attemptOf(campaignId))?.outcome === 'connected');
    expect(r.carrier.offHost).toEqual([]);
    expect(r.bridge.getActiveCount()).toBe(0);

    // Played through the proxy: fetched from Twilio with the tenant's account, the bytes streamed back.
    const upstream = routeTwilioFetch(r.carrier);
    const played = await r.app.inject({ method: 'GET', url: signRecordingUrl({ callId, tenantId: TENANT, accountId: ACCOUNT }).path });
    expect(played.statusCode).toBe(200);
    expect(played.headers['content-type']).toBe('audio/mpeg');
    expect(played.rawPayload.length).toBeGreaterThan(100);
    expect(r.carrier.mediaFetches).toEqual([{ recordingSid: recording!.sid, accountSid: r.tenant.sid, status: 200 }]);
    expect(upstream.twilioUrls).toEqual([builtRecordingUrl(r.tenant.sid, recording!.sid)]);

    // Revoking the credential ends playback (B21): refused before anything is fetched.
    await getTestPool().query(`UPDATE agency_campaigns SET status = 'stopped' WHERE id = $1`, [campaignId]);
    const revoked = await r.credentials.revoke(r.credentialId, ADMIN);
    expect(revoked.ok).toBe(true);
    const gone = await r.app.inject({ method: 'GET', url: signRecordingUrl({ callId, tenantId: TENANT, accountId: ACCOUNT }).path });
    expect(gone.statusCode).toBe(404);
    expect(gone.json()).toMatchObject({ code: 'recording_unavailable' });
    expect(gone.body).not.toContain(recording!.sid);
    expect(upstream.twilioUrls).toHaveLength(1);
    expect(r.carrier.mediaFetches).toHaveLength(1);
  }, 60_000);
});

describe('the tenant`s own Twilio account: how a call ends', () => {
  it('(b) the customer hangs up: completed (the stream`s stop), no REST hangup, the recording stored', async () => {
    const r = rig!;
    const pattern = Array.from({ length: 10 }, (_, i) => i % 2 === 0);
    r.carrier.setScript(() => ({
      name: 'customer hangs up',
      steps: [{ do: 'ring' }, { do: 'answer' }, { do: 'connect' }, { do: 'start' }, { do: 'media', pattern }, { do: 'hangup' }],
    }));
    const { campaignId } = await twilioCampaign(r);
    station = await joinAgent(r, campaignId);
    const { call, callId } = await placed(r, campaignId);
    await r.carrier.settled();

    expect(call.errors).toEqual([]);
    expect(call.statusCallbackSequence).toEqual(['ringing', 'completed']);
    expect(call.statusesFor('status')).toEqual([200, 200]);
    expect(r.carrier.requestsTo('update_call')).toEqual([]);
    const row = await terminalRow(callId, (x) => x.recording_url !== null);
    // Twilio sends the stream's `stop` before the terminal callback: the stop ends the call (§2.4).
    expect(row).toMatchObject({ status: 'completed', outcome: 'pstn_stream_stopped', provider_call_id: call.sid });
    expect(row.recording_url).toBe(builtRecordingUrl(r.tenant.sid, call.recordings[0]!.sid));
    await waitFor('attempt ended connected', async () => (await attemptOf(campaignId))?.outcome === 'connected');
    expect(r.bridge.getActiveCount()).toBe(0);
  }, 60_000);

  // Twilio does not promise the order of its callbacks (§2.5): a `ringing` delivered after the
  // call it belongs to was answered and ended is stale, and nothing is sent to Twilio for it. In
  // the first case the mock posts its terminal as soon as our side closes the stream, racing the
  // late `ringing`; either order must send nothing. The order stop, `ringing`, terminal is pinned
  // at bridge level (`webrtc-bridge-twilio.test.ts`, "Twilio callbacks out of order").
  it.each([
    ['after the stream`s stop and our close (racing Twilio`s terminal)', [{ do: 'stop' }, { do: 'waitForServerClose' }, { do: 'post', to: 'status', params: { CallStatus: 'ringing', SequenceNumber: '0' } }]],
    ['after the terminal', [{ do: 'hangup' }, { do: 'post', to: 'status', params: { CallStatus: 'ringing', SequenceNumber: '0' } }]],
  ] as const)('(b2) a late `ringing` %s: answered 200, the call stays completed, nothing sent to Twilio', async (_when, tail) => {
    const r = rig!;
    const pattern = Array.from({ length: 10 }, (_, i) => i % 2 === 0);
    r.carrier.setScript(() => ({
      name: 'customer hangs up, a ringing delivered late',
      steps: [{ do: 'ring' }, { do: 'answer' }, { do: 'connect' }, { do: 'start' }, { do: 'media', pattern }, ...tail],
    }) as TwilioCallScript);
    // The stray-leg path runs in the background: its work is awaited before anything is counted.
    const strays: Promise<unknown>[] = [];
    const bridge = r.bridge as unknown as { hangupStrayCarrierLeg: (...a: unknown[]) => Promise<unknown> };
    const original = bridge.hangupStrayCarrierLeg.bind(r.bridge);
    vi.spyOn(bridge, 'hangupStrayCarrierLeg').mockImplementation((...a: unknown[]) => {
      const p = original(...a);
      strays.push(p);
      return p;
    });
    const { campaignId } = await twilioCampaign(r);
    station = await joinAgent(r, campaignId);
    const { call, callId } = await placed(r, campaignId);
    await r.carrier.settled();

    expect(call.errors).toEqual([]);
    const late = call.callbacks.filter((c) => c.to === 'status' && c.what === 'ringing');
    expect(late.map((c) => c.status)).toEqual([200, 200]);
    expect(strays).toHaveLength(1);
    await Promise.all(strays);
    expect(r.carrier.requestsTo('update_call')).toEqual([]);
    const row = await terminalRow(callId, (x) => x.recording_url !== null);
    expect(row).toMatchObject({ status: 'completed', outcome: 'pstn_stream_stopped', provider_call_id: call.sid });
    expect(row.answered_at).not.toBeNull();
    await waitFor('attempt ended connected', async () => (await attemptOf(campaignId))?.outcome === 'connected');
    expect(r.bridge.getActiveCount()).toBe(0);
  }, 60_000);

  it('(c) the agent dismisses while it rings: hung up by the SID (Twilio ends it `canceled`), once; a late answer gets the hangup TwiML', async () => {
    const r = rig!;
    r.carrier.setScript(() => ({
      name: 'dismissed while ringing',
      steps: [
        { do: 'ring' },
        { do: 'waitFor', until: (c) => c.canceledByApi, what: 'our REST hangup', timeoutMs: 20_000 },
        // The callee picked up a moment after: Twilio's answer fetch reaches us late.
        { do: 'post', to: 'answer', params: { CallStatus: 'in-progress' } },
      ],
    }));
    const { campaignId } = await twilioCampaign(r);
    station = await joinAgent(r, campaignId);
    const { call, attemptId, callId } = await placed(r, campaignId);
    await waitFor('ringing', async () => (await callRow(callId))?.status === 'ringing');

    expect(await getAgencyRuntime()!.dialer.hangupAttempt(attemptId)).toBe(true);
    await r.carrier.settled();

    expect(call.errors).toEqual([]);
    expect(call.status).toBe('canceled');
    expect(call.apiUpdates.map((u) => [u.asked, u.was])).toEqual([['completed', 'ringing']]);
    expect(r.carrier.requestsTo('update_call').map((q) => [q.id, q.status])).toEqual([[call.sid, 200]]);
    expect(call.statusCallbackSequence).toEqual(['ringing', 'canceled']);
    expect(call.statusesFor('status')).toEqual([200, 200]);
    const late = call.callbacks.find((c) => c.to === 'answer')!;
    expect([late.status, late.body]).toEqual([200, TWILIO_HANGUP_TWIML]);
    const row = await terminalRow(callId);
    expect(row).toMatchObject({ provider_call_id: call.sid, telephony_credential_id: r.credentialId, answered_at: null });
    expect(row.status).not.toBe('completed');
    expect(r.bridge.getActiveCount()).toBe(0);
  }, 60_000);

  it.each([
    ['busy', 'busy'],
    ['no-answer', 'no_answer'],
    ['failed', 'failed'],
  ] as const)('(d) the callee`s line is %s: the row settles %s, nothing is sent to Twilio', async (status, want) => {
    const r = rig!;
    r.carrier.setScript(() => ({ name: status, steps: [{ do: 'ring' }, { do: 'hangup', status }] }));
    const { campaignId } = await twilioCampaign(r);
    station = await joinAgent(r, campaignId);
    const { call, callId } = await placed(r, campaignId);
    await r.carrier.settled();
    expect(call.statusesFor('status')).toEqual([200, 200]);
    const row = await terminalRow(callId);
    expect(row).toMatchObject({ status: want, answered_at: null, provider_call_id: call.sid });
    expect(r.carrier.requestsTo('update_call')).toEqual([]);
    expect(r.bridge.getActiveCount()).toBe(0);
  }, 60_000);
});

describe('the tenant`s own Twilio account: callbacks that must not count', () => {
  it('(e) a callback unsigned, signed by ANOTHER account, over another URL or with another token is refused and changes nothing', async () => {
    const r = rig!;
    let checked = false;
    r.carrier.setScript((): TwilioCallScript => ({
      name: 'forged callbacks, then a real no-answer',
      steps: [
        { do: 'post', to: 'status', params: { CallStatus: 'ringing' }, sign: 'none' },
        { do: 'post', to: 'status', params: { CallStatus: 'ringing' }, sign: { token: r.other.authToken } },
        { do: 'post', to: 'answer', params: { CallStatus: 'in-progress' }, sign: { token: r.other.authToken } },
        { do: 'post', to: 'status', params: { CallStatus: 'completed', CallDuration: '30' }, sign: { token: r.other.authToken } },
        // Signed by this account, but over another URL.
        { do: 'post', to: 'status', params: { CallStatus: 'ringing' }, sign: { url: 'https://agency.test/api/v1/webhooks/twilio/webrtc-status/x?token=y' } },
        // Signed correctly over a URL whose webhook token is not the call's.
        { do: 'post', to: 'status', params: { CallStatus: 'ringing' }, token: 'not-the-call-token' },
        { do: 'waitFor', until: () => checked, what: 'the test to check nothing changed' },
        { do: 'hangup', status: 'no-answer' },
      ],
    }));
    const { campaignId } = await twilioCampaign(r);
    station = await joinAgent(r, campaignId);
    const { call, callId } = await placed(r, campaignId);
    await waitFor('the forged callbacks posted', () => call.callbacks.length === 6);

    expect(call.callbacks.map((c) => [c.to, c.status])).toEqual([
      ['status', 403], ['status', 403], ['answer', 200], ['status', 403], ['status', 403], ['status', 403],
    ]);
    expect(call.callbacks[2]!.body).toBe(TWILIO_HANGUP_TWIML);
    const row = await callRow(callId);
    expect(row).toMatchObject({ status: 'initiating', answered_at: null, ended_at: null });
    expect(r.bridge.getSession(callId)?.answeredAt ?? null).toBeNull();
    expect(r.carrier.requestsTo('update_call')).toEqual([]);
    checked = true;

    await r.carrier.settled();
    expect(call.statusesFor('status').at(-1)).toBe(200);
    expect((await terminalRow(callId)).status).toBe('no_answer');
  }, 60_000);

  it('(f) a replayed status is refused; Twilio fetching the answer URL again gets the same TwiML; a replayed terminal is refused', async () => {
    const r = rig!;
    let checked = false;
    r.carrier.setScript((): TwilioCallScript => ({
      name: 'a replayed ring, a repeated answer fetch, a replayed terminal',
      steps: [
        { do: 'ring' },
        { do: 'replay' },
        { do: 'waitFor', until: () => checked, what: 'the test to check the replay' },
        { do: 'answer' },
        // The same answer fetched again (Twilio did not get our first reply).
        { do: 'post', to: 'answer', params: { CallStatus: 'in-progress' } },
        { do: 'connect' },
        { do: 'start' },
        { do: 'hangup' },
        { do: 'replay' },
      ],
    }));
    const { campaignId } = await twilioCampaign(r, { over: { record_calls: false } });
    station = await joinAgent(r, campaignId);
    const { call, callId } = await placed(r, campaignId);
    await waitFor('the ring and its replay posted', () => call.callbacks.length === 2);
    expect(call.callbacks.map((c) => [c.to, c.status])).toEqual([['status', 200], ['status', 403]]);
    checked = true;
    await r.carrier.settled();

    expect(call.errors).toEqual([]);
    const answers = call.callbacks.filter((c) => c.to === 'answer');
    expect(answers.map((a) => a.status)).toEqual([200, 200]);
    expect(answers[1]!.body).toBe(answers[0]!.body);
    expect(answers[0]!.body).toContain('<Connect><Stream');
    // The terminal was processed once; its replay (the same signature) was refused.
    expect(call.callbacks.slice(-2).map((c) => [c.to, c.what, c.status])).toEqual([['status', 'completed', 200], ['status', 'completed', 403]]);
    const row = await terminalRow(callId);
    expect(row).toMatchObject({ status: 'completed', outcome: 'pstn_stream_stopped', recording_url: null });
  }, 60_000);
});

describe('the tenant`s own Twilio account: refusals', () => {
  // The audit calls below follow a row the test has waited for, and are waited for too (see
  // plivo-call-e2e.test.ts): the writer audits once its own connection has read Postgres's reply.
  it('(g) a dial Twilio refuses 401 pauses the campaign `carrier_auth`, audited, and marks the credential invalid (PL2)', async () => {
    const r = rig!;
    const audit = vi.spyOn(auditLogger, 'log');
    r.carrier.injectFault('create_call', { kind: 'status', status: 401 }, { times: Infinity });
    const { campaignId, contactId } = await twilioCampaign(r);
    station = await joinAgent(r, campaignId);
    await waitFor('campaign paused', async () => (await campaignRow(campaignId)).status === 'paused');
    expect(await campaignRow(campaignId)).toEqual({ status: 'paused', pause_reason: 'carrier_auth' });
    expect(r.carrier.requestsTo('create_call')).toHaveLength(1);
    await vi.waitFor(() => expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'agency_campaign.auto_paused',
      eventData: expect.objectContaining({ campaign_id: campaignId, reason: 'carrier_auth', telephony_credential_id: r.credentialId }),
    })));
    const contact = await waitFor('the contact returned', async () => {
      const { rows } = await getTestPool().query<{ state: string; our_fault_attempts: number }>(
        'SELECT state, our_fault_attempts FROM agency_contacts WHERE id = $1', [contactId]);
      return rows[0]!.state === 'pending' ? rows[0] : null;
    });
    expect(contact).toEqual({ state: 'pending', our_fault_attempts: 0 });
    expect(r.carrier.callOrder).toHaveLength(0);
    const credential = await waitFor('the credential marked invalid', async () => {
      const row = await r.credentials.get(r.credentialId);
      return row?.status === 'invalid' ? row : null;
    });
    expect(credential).toMatchObject({ secret_version: 1 });
    expect(JSON.stringify(audit.mock.calls)).not.toContain(r.tenant.authToken);
    expect(await campaignCredentialStartRefusal({ telephony_credential_id: r.credentialId }))
      .toMatchObject({ code: 'telephony_credential_not_active' });
  }, 60_000);

  it('(h) a dial Twilio answers 429 is back-pressure (PL7): the campaign runs on, the contact is dialled again uncharged', async () => {
    const r = rig!;
    r.carrier.injectFault('create_call', { kind: 'status', status: 429 }, { times: 1 });
    r.carrier.setScript(() => ({ name: 'no answer', steps: [{ do: 'ring' }, { do: 'hangup', status: 'no-answer' }] }));
    const { campaignId, contactId } = await twilioCampaign(r);
    station = await joinAgent(r, campaignId);
    await waitFor('the dial placed after the 429', () => r.carrier.requestsTo('create_call').some((q) => q.status === 201), 30_000);
    expect(r.carrier.requestsTo('create_call').map((q) => q.status)).toEqual([429, 201]);
    expect(await campaignRow(campaignId)).toEqual({ status: 'running', pause_reason: null });
    expect((await r.credentials.get(r.credentialId))?.status).toBe('active');
    const { rows } = await getTestPool().query<{ our_fault_attempts: number }>('SELECT our_fault_attempts FROM agency_contacts WHERE id = $1', [contactId]);
    expect(rows[0]!.our_fault_attempts).toBe(0);
    await r.carrier.settled();
  }, 60_000);

  it('(i) Twilio refusing dial after dial (403) pauses the campaign `carrier_refusing_calls` on the fifth in a row (PL11)', async () => {
    const r = rig!;
    const audit = vi.spyOn(auditLogger, 'log');
    r.carrier.injectFault('create_call', { kind: 'status', status: 403 }, { times: Infinity });
    const { campaignId } = await twilioCampaign(r);
    for (let i = 2; i <= 7; i++) {
      await insertAgencyContact(campaignId, { tenant_id: TENANT, account_id: ACCOUNT, phone_e164: `+91981234567${i}`, source_row_number: i });
    }
    station = await joinAgent(r, campaignId);
    await waitFor('campaign paused', async () => (await campaignRow(campaignId)).status === 'paused', 30_000);
    expect(await campaignRow(campaignId)).toEqual({ status: 'paused', pause_reason: 'carrier_refusing_calls' });
    expect(r.carrier.requestsTo('create_call')).toHaveLength(5);
    await vi.waitFor(() => expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'agency_campaign.auto_paused',
      eventData: expect.objectContaining({ campaign_id: campaignId, reason: 'carrier_refusing_calls', telephony_credential_id: r.credentialId }),
    })));
    expect((await r.credentials.get(r.credentialId))?.status).toBe('active');
  }, 60_000);

  it('(i2) Twilio answering 500 dial after dial never pauses the campaign (PL11 counts 4xx only)', async () => {
    const r = rig!;
    r.carrier.injectFault('create_call', { kind: 'status', status: 500 }, { times: Infinity });
    const { campaignId } = await twilioCampaign(r);
    for (let i = 2; i <= 7; i++) {
      await insertAgencyContact(campaignId, { tenant_id: TENANT, account_id: ACCOUNT, phone_e164: `+91981234567${i}`, source_row_number: i });
    }
    station = await joinAgent(r, campaignId);
    await waitFor('six refused dials', async () => r.carrier.requestsTo('create_call').length >= 6, 30_000);
    expect(await campaignRow(campaignId)).toEqual({ status: 'running', pause_reason: null });
  }, 60_000);

  it('(k) a credential disabled while its campaign runs pauses it `carrier_account_unavailable`; nothing reaches Twilio', async () => {
    const r = rig!;
    const { campaignId } = await twilioCampaign(r);
    expect((await r.credentials.disable(r.credentialId, ADMIN)).ok).toBe(true);
    station = await joinAgent(r, campaignId);
    await waitFor('campaign paused', async () => (await campaignRow(campaignId)).status === 'paused');
    expect(await campaignRow(campaignId)).toEqual({ status: 'paused', pause_reason: 'carrier_account_unavailable' });
    expect(r.carrier.requestsTo('create_call')).toEqual([]);
  }, 60_000);

  it('(l) a stored recording URL that is not a recording of the call`s own account is refused before any request (TW14)', async () => {
    const r = rig!;
    r.carrier.setScript(() => ({
      name: 'customer hangs up',
      steps: [{ do: 'ring' }, { do: 'answer' }, { do: 'connect' }, { do: 'start' }, { do: 'hangup' }],
    }));
    const { campaignId } = await twilioCampaign(r);
    station = await joinAgent(r, campaignId);
    const { call, callId } = await placed(r, campaignId);
    await r.carrier.settled();
    await terminalRow(callId, (x) => x.recording_url !== null);
    const upstream = routeTwilioFetch(r.carrier);
    const requestsBefore = r.carrier.requests.length;
    const rec = call.recordings[0]!.sid;
    for (const forged of [
      // The account's own API, which answers the same credential with account data.
      `https://api.twilio.com/2010-04-01/Accounts/${r.tenant.sid}/IncomingPhoneNumbers.json`,
      `https://api.twilio.com/2010-04-01/Accounts/${r.tenant.sid}/Recordings/${rec}.json`,
      `https://api.twilio.com/2010-04-01/Accounts/${r.tenant.sid}/Recordings/${rec}.mp3?Download=true`,
      // Another account's recording path.
      `https://api.twilio.com/2010-04-01/Accounts/${r.other.sid}/Recordings/${rec}.mp3`,
    ]) {
      await getTestPool().query('UPDATE agency_calls SET recording_url = $2 WHERE id = $1', [callId, forged]);
      const res = await r.app.inject({ method: 'GET', url: signRecordingUrl({ callId, tenantId: TENANT, accountId: ACCOUNT }).path });
      expect([forged, res.statusCode]).toEqual([forged, 502]);
      expect(res.body).not.toContain(r.tenant.sid);
    }
    expect(upstream.twilioUrls).toEqual([]);
    expect(r.carrier.requests.length).toBe(requestsBefore);
    expect(r.carrier.mediaFetches).toEqual([]);
  }, 60_000);
});

describe('the service`s own Twilio account (TW3)', () => {
  it('(s1) a number added by hand on the service account is dialled from; the recording plays on the service`s account', async () => {
    const r = rig!;
    const { rows: [provider] } = await getTestPool().query<{ id: string }>(`SELECT id FROM telephony_providers WHERE name = 'twilio'`);
    const added = await r.app.inject({
      method: 'POST', url: '/super-admin/phone-numbers', headers: r.superAdmin,
      payload: { phone_number: SERVICE_NUMBER, provider_id: provider!.id, max_concurrent_calls: 10, label: 'Service line' },
    });
    expect(added.statusCode, added.body).toBe(201);
    const { rows: [number] } = await getTestPool().query<{ telephony_credential_id: string | null }>(
      'SELECT telephony_credential_id FROM phone_numbers WHERE phone_number = $1', [SERVICE_NUMBER]);
    expect(number).toEqual({ telephony_credential_id: null });

    const pattern = Array.from({ length: 10 }, (_, i) => i % 2 === 1);
    r.carrier.setScript(() => answeredScript(pattern));
    const { campaignId } = await twilioCampaign(r, { account: 'service' });
    station = await joinAgent(r, campaignId);
    const { call, attemptId, callId } = await placed(r, campaignId);
    const [dial] = r.carrier.requestsTo('create_call');
    expect(dial).toMatchObject({ status: 201, accountSid: SERVICE_SID, authUser: SERVICE_SID });
    expect(dial!.body).toMatchObject({ From: SERVICE_NUMBER, To: '+919812345678' });
    await audioBothWays(call, station, pattern);
    expect(await getAgencyRuntime()!.dialer.hangupAttempt(attemptId)).toBe(true);
    await r.carrier.settled();

    expect(call.errors).toEqual([]);
    expect(r.carrier.requestsTo('update_call').map((q) => [q.accountSid, q.id, q.status])).toEqual([[SERVICE_SID, call.sid, 200]]);
    const row = await terminalRow(callId, (x) => x.recording_url !== null);
    expect(row).toMatchObject({
      status: 'completed', provider: 'twilio', telephony_credential_id: null, caller_id: SERVICE_NUMBER, provider_call_id: call.sid,
      recording_url: builtRecordingUrl(SERVICE_SID, call.recordings[0]!.sid),
    });
    // Nothing touched the tenant's account but the credential's own check and sync.
    expect(r.carrier.requests.filter((q) => q.accountSid === r.tenant.sid && q.route !== 'account' && q.route !== 'list_numbers')).toEqual([]);

    const upstream = routeTwilioFetch(r.carrier);
    const played = await r.app.inject({ method: 'GET', url: signRecordingUrl({ callId, tenantId: TENANT, accountId: ACCOUNT }).path });
    expect(played.statusCode).toBe(200);
    expect(played.headers['content-type']).toBe('audio/mpeg');
    expect(upstream.twilioUrls).toEqual([builtRecordingUrl(SERVICE_SID, call.recordings[0]!.sid)]);
    expect(r.carrier.mediaFetches).toEqual([{ recordingSid: call.recordings[0]!.sid, accountSid: SERVICE_SID, status: 200 }]);
  }, 60_000);

  it('(s2) a service campaign holding a number pinned to a tenant credential never dials from it (CR9)', async () => {
    const r = rig!;
    r.carrier.setScript(() => ({ name: 'no answer', steps: [{ do: 'ring' }, { do: 'hangup', status: 'no-answer' }] }));
    // Written before CR9 (the write refuses it now): the tenant's synced number and the service's own.
    const { campaignId } = await twilioCampaign(r, { account: 'service', callerIds: [TENANT_NUMBER, SERVICE_NUMBER] });
    for (let i = 2; i <= 3; i++) {
      await insertAgencyContact(campaignId, { tenant_id: TENANT, account_id: ACCOUNT, phone_e164: `+91981234567${i}`, source_row_number: i });
    }
    station = await joinAgent(r, campaignId);
    await waitFor('three dials', () => r.carrier.requestsTo('create_call').length >= 3, 30_000);
    await r.carrier.settled();
    const dials = r.carrier.requestsTo('create_call');
    expect(dials.map((q) => [q.accountSid, q.body['From'], q.status])).toEqual(
      dials.map(() => [SERVICE_SID, SERVICE_NUMBER, 201]),
    );
  }, 60_000);
});

describe('the soft phone on Twilio', () => {
  const actor = (userId: string) => ({ tenantId: TENANT, accountId: ACCOUNT, userId, supervise: true });

  it.each(['tenant', 'service'] as const)('(p) a soft-phone call tagged with a campaign on the %s account: ring, answer, audio, hang up', async (account) => {
    const r = rig!;
    const pattern = Array.from({ length: 10 }, (_, i) => i % 3 === 0);
    r.carrier.setScript(() => answeredScript(pattern));
    const callerId = account === 'service' ? SERVICE_NUMBER : TENANT_NUMBER;
    const accountSid = account === 'service' ? SERVICE_SID : r.tenant.sid;
    const { campaignId } = await twilioCampaign(r, { account, over: { status: 'paused' } });
    const agent = await joinSoftphone(r);
    station = agent.station;
    const runtime = getAgencyRuntime()!;
    const placedCall = await runtime.softphone.placeCall(actor(agent.userId), {
      sessionId: station.sessionId, to: '+919811100001', campaignId, callerId,
    });
    if (!placedCall.ok) throw new Error(`refused: ${placedCall.refusal.code}`);
    // Twilio ends a ringing call: the console need not warn before a hang-up (SP3).
    expect(placedCall.call.can_cancel_ringing).toBe(true);
    const call = await waitFor('the dial', () => r.carrier.callOrder[0]);
    expect(r.carrier.requestsTo('create_call')[0]).toMatchObject({ status: 201, accountSid });
    expect(call.request).toMatchObject({ From: callerId, To: '+919811100001' });
    const legId = (await softphoneLegOf(placedCall.call.id))!;
    expect(call.callId).toBe(legId);

    await audioBothWays(call, station, pattern);
    expect((await runtime.softphone.hangup(actor(agent.userId), placedCall.call.id)).ok).toBe(true);
    await r.carrier.settled();
    expect(call.errors).toEqual([]);
    expect(r.carrier.requestsTo('update_call').map((q) => [q.accountSid, q.id, q.status])).toEqual([[accountSid, call.sid, 200]]);
    const row = await terminalRow(legId, (x) => x.recording_url !== null);
    expect(row).toMatchObject({
      status: 'completed', provider: 'twilio', provider_call_id: call.sid, caller_id: callerId,
      telephony_credential_id: account === 'service' ? null : r.credentialId,
      recording_url: builtRecordingUrl(accountSid, call.recordings[0]!.sid),
    });
  }, 60_000);

  it('(j) the credential`s own cap (CR13): a second call while one is live is refused `concurrency_limit` before Twilio; after it ends, one goes', async () => {
    const r = rig!;
    await getTestPool().query('UPDATE telephony_credentials SET max_concurrent_calls = 1 WHERE id = $1', [r.credentialId]);
    let release = false;
    r.carrier.setScript(() => ({
      name: 'held live',
      steps: [
        { do: 'ring' }, { do: 'answer' }, { do: 'connect' }, { do: 'start' },
        { do: 'waitFor', until: (c) => release || c.ended, what: 'the test', timeoutMs: 30_000 },
        { do: 'hangup' },
      ],
    }));
    const { campaignId } = await twilioCampaign(r, { over: { status: 'paused' } });
    const runtime = getAgencyRuntime()!;
    const a = await joinSoftphone(r);
    const b = await joinSoftphone(r);
    try {
      const first = await runtime.softphone.placeCall(actor(a.userId), { sessionId: a.station.sessionId, to: '+919811100011', campaignId, callerId: TENANT_NUMBER });
      if (!first.ok) throw new Error(`refused: ${first.refusal.code}`);
      const live = await waitFor('the first call answered', () => r.carrier.callOrder[0]?.status === 'in-progress' && r.carrier.callOrder[0]);
      const second = await runtime.softphone.placeCall(actor(b.userId), { sessionId: b.station.sessionId, to: '+919811100012', campaignId, callerId: TENANT_NUMBER });
      expect(second.ok ? null : second.refusal.code).toBe('concurrency_limit');
      expect(r.carrier.requestsTo('create_call')).toHaveLength(1);

      release = true;
      await waitFor('the first call settled', async () => (await callRow(live.callId))?.ended_at);
      await r.carrier.settled();
      const third = await waitFor('a call admitted once the first ended', async () => {
        const next = await runtime.softphone.placeCall(actor(b.userId), { sessionId: b.station.sessionId, to: '+919811100013', campaignId, callerId: TENANT_NUMBER });
        return next.ok ? next : null;
      });
      expect(third.ok).toBe(true);
      await waitFor('the second dial', () => r.carrier.requestsTo('create_call').length === 2);
    } finally {
      release = true;
      await a.station.close();
      await b.station.close();
    }
  }, 60_000);
});
