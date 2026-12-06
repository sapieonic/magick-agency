import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Two things about Twilio's callbacks that only the whole server shows (docs/twilio.md TW9), on a
 * tenant's own Twilio account, through the real routes, bridge, credential service and adapter
 * registry against the mock carrier (`twilio-rig.ts` says what is real):
 *
 *  - A status or recording callback we answer 503 (the database failing for a moment) comes again.
 *    Twilio retries a callback only as its URL's connection overrides say, and by default never on
 *    an HTTP answer; the adapter hands it the status and recording callback URLs with overrides that
 *    retry a 5xx (`withTwilioCallbackRetries`). The overrides are the URL's fragment, which Twilio
 *    leaves out of the signature and never sends, so the retry verifies. The failed attempt gives
 *    its replay key back, so the retry (the same signature) is processed, once.
 *  - The operator rotates the tenant's Auth Token while a call is up: the callbacks Twilio signed
 *    with the old token still verify inside the rotation grace (the credential service's retired
 *    version reaches the Twilio adapter as a previous token), one signed with the new token
 *    verifies, and one signed with a token whose version is past the grace is refused.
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

import { webrtcCallRepository } from '@magick-agency/db/repositories/agency-call.repository';
import { getTestPool } from '../../../../../packages/db/test/helpers/test-db.js';
import { ROTATION_GRACE_SECONDS } from '../../../src/telephony/credentials/credential-service.js';
import type { CallEvent } from '../../../src/telephony/types.js';
import type { TwilioCall } from '../../mocks/twilio/index.js';
import {
  ADMIN, TWILIO_E2E_ENV, attemptOf, callRow, closeTwilioDb, initTwilioDb, joinAgent, startTwilioRig, twilioCampaign, waitFor,
  type Station, type TwilioRig,
} from './twilio-rig.js';

const TERMINAL = new Set(['completed', 'no_answer', 'busy', 'canceled', 'failed']);
/** The overrides every status and recording callback URL carries. */
const OVERRIDES = '#rc=2&rp=ct,5xx';

let rig: TwilioRig | null = null;
let station: Station | null = null;

beforeAll(() => {
  expect(env).toEqual(TWILIO_E2E_ENV);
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
});
afterAll(closeTwilioDb);

async function placed(r: TwilioRig, campaignId: string): Promise<{ call: TwilioCall; callId: string }> {
  const call = await waitFor('the dial reached the carrier', () => r.carrier.callOrder[0]);
  const attempt = await waitFor('the attempt', async () => {
    const a = await attemptOf(campaignId);
    return a?.webrtc_call_id ? a : null;
  });
  expect(attempt.webrtc_call_id).toBe(call.callId);
  return { call, callId: call.callId };
}

async function terminalRow(callId: string, extra: (row: NonNullable<Awaited<ReturnType<typeof callRow>>>) => boolean = () => true) {
  return waitFor(`call ${callId} terminal`, async () => {
    const row = await callRow(callId);
    return row && TERMINAL.has(row.status) && row.ended_at && extra(row) ? row : null;
  }, 20_000, async () => JSON.stringify(await callRow(callId)));
}

const builtRecordingUrl = (accountSid: string, recordingSid: string) =>
  `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Recordings/${recordingSid}.mp3`;

/** Each attempt of the callbacks to `to`: [what, attempt, HTTP status]. */
const attempts = (call: TwilioCall, to: 'status' | 'recording') =>
  call.callbacks.filter((c) => c.to === to).map((c) => [c.what, c.attempt, c.status]);

describe('a Twilio callback answered 503 is retried by Twilio and processed once (TW9)', () => {
  it('the terminal of an unanswered call: 503, then Twilio`s retry settles the row `busy`', async () => {
    const r = rig!;
    // The bridge fails the terminal once, as a database blip would; everything else is real.
    const real = r.bridge.handleCarrierStatus.bind(r.bridge);
    let failed = 0;
    const handled = vi.spyOn(r.bridge, 'handleCarrierStatus').mockImplementation(async (id: string, event: CallEvent, provider: string) => {
      if (event.eventType === 'hangup' && failed++ === 0) throw new Error('database blip');
      return real(id, event, provider);
    });
    r.carrier.setScript(() => ({ name: 'busy, its terminal failed once', steps: [{ do: 'ring' }, { do: 'hangup', status: 'busy' }] }));
    const { campaignId } = await twilioCampaign(r);
    station = await joinAgent(r, campaignId);
    const { call, callId } = await placed(r, campaignId);
    await r.carrier.settled();

    expect(call.errors).toEqual([]);
    // The dial asked for the retry; the server never saw the fragment, and verified each attempt.
    expect(call.request.StatusCallback).toMatch(new RegExp(`/webrtc-status/${callId}\\?token=[0-9a-f-]{36}${OVERRIDES}$`));
    expect(call.callbacks.every((c) => c.signedUrl === call.request.StatusCallback!.replace(OVERRIDES, ''))).toBe(true);
    expect(attempts(call, 'status')).toEqual([['ringing', 0, 200], ['busy', 0, 503], ['busy', 1, 200]]);
    const [, first, retry] = call.callbacks;
    expect([retry!.signature, retry!.idempotencyToken]).toEqual([first!.signature, first!.idempotencyToken]);
    expect(handled.mock.calls.filter(([, e]) => e.eventType === 'hangup')).toHaveLength(2);

    const row = await terminalRow(callId);
    expect(row).toMatchObject({ status: 'busy', answered_at: null, provider_call_id: call.sid });
    expect(r.carrier.requestsTo('update_call')).toEqual([]);
    expect(r.bridge.getActiveCount()).toBe(0);
  }, 60_000);

  it('a recording callback: 503, then Twilio`s retry stores the recording once; a replay of it is refused', async () => {
    const r = rig!;
    const real = r.bridge.handleCarrierRecording.bind(r.bridge);
    let failed = 0;
    const handled = vi.spyOn(r.bridge, 'handleCarrierRecording').mockImplementation(async (...args: Parameters<typeof real>) => {
      if (failed++ === 0) throw new Error('database blip');
      return real(...args);
    });
    const pattern = Array.from({ length: 10 }, (_, i) => i % 2 === 0);
    r.carrier.setScript(() => ({
      name: 'answered, its recording callback failed once',
      steps: [
        { do: 'ring' }, { do: 'answer' }, { do: 'connect' }, { do: 'start' }, { do: 'media', pattern }, { do: 'hangup' },
        // The same recording callback again, after the retry was taken: a replay.
        { do: 'replay' },
      ],
    }));
    const { campaignId } = await twilioCampaign(r);
    station = await joinAgent(r, campaignId);
    const { call, callId } = await placed(r, campaignId);
    await r.carrier.settled();

    expect(call.errors).toEqual([]);
    const [recording] = call.recordings;
    // `<Start><Recording recordingStatusCallback>` carried the overrides as well.
    expect(recording!.callbackUrl).toMatch(new RegExp(`/webrtc-recording/${callId}\\?token=[0-9a-f-]{36}${OVERRIDES}$`));
    expect(attempts(call, 'recording')).toEqual([['completed', 0, 503], ['completed', 1, 200], ['completed', 0, 403]]);
    expect(handled).toHaveBeenCalledTimes(2);
    const row = await terminalRow(callId, (x) => x.recording_url !== null);
    expect(row.recording_url).toBe(builtRecordingUrl(r.tenant.sid, recording!.sid));
    expect(attempts(call, 'status')).toEqual([['ringing', 0, 200], ['completed', 0, 200]]);
  }, 60_000);

  it('the call`s credential could not be READ for the terminal (the credential store failing): 503, not a 403, and Twilio`s retry settles the row', async () => {
    const r = rig!;
    // The real credential service fails one `call_control` read, armed just before the terminal is
    // sent: the registry rethrows it as it is (not a credential that cannot serve).
    const realPeek = r.credentials.peek.bind(r.credentials);
    let armed = false;
    let failed = 0;
    vi.spyOn(r.credentials, 'peek').mockImplementation(async (...args: Parameters<typeof realPeek>) => {
      if (armed && args[1] === 'call_control' && failed === 0) {
        failed += 1;
        throw new Error('connection terminated unexpectedly');
      }
      return realPeek(...args);
    });
    r.carrier.setScript(() => ({
      name: 'busy, the credential unreadable for its terminal once',
      steps: [
        { do: 'ring' },
        { do: 'waitFor', until: () => { armed = true; return true; }, what: 'the credential store to fail' },
        { do: 'hangup', status: 'busy' },
      ],
    }));
    const { campaignId } = await twilioCampaign(r);
    station = await joinAgent(r, campaignId);
    const { call, callId } = await placed(r, campaignId);
    await r.carrier.settled();

    expect(call.errors).toEqual([]);
    expect(failed).toBe(1);
    expect(attempts(call, 'status')).toEqual([['ringing', 0, 200], ['busy', 0, 503], ['busy', 1, 200]]);
    const row = await terminalRow(callId);
    expect(row).toMatchObject({ status: 'busy', provider_call_id: call.sid, telephony_credential_id: r.credentialId });
  }, 60_000);

  it('a recording URL the bridge could not write (`failed`): 503 with the key given back, and Twilio`s retry stores it once', async () => {
    const r = rig!;
    // The row's late write of the recording URL fails once, as a database blip would.
    const realUpdate = webrtcCallRepository.update.bind(webrtcCallRepository);
    let failed = 0;
    vi.spyOn(webrtcCallRepository, 'update').mockImplementation(async (...args: Parameters<typeof realUpdate>) => {
      if ((args[1] as { recording_url?: unknown }).recording_url && failed++ === 0) throw new Error('database blip');
      return realUpdate(...args);
    });
    const pattern = Array.from({ length: 10 }, (_, i) => i % 2 === 0);
    r.carrier.setScript(() => ({
      name: 'answered, its recording URL not written once',
      steps: [{ do: 'ring' }, { do: 'answer' }, { do: 'connect' }, { do: 'start' }, { do: 'media', pattern }, { do: 'hangup' }],
    }));
    const { campaignId } = await twilioCampaign(r);
    station = await joinAgent(r, campaignId);
    const { call, callId } = await placed(r, campaignId);
    await r.carrier.settled();

    expect(call.errors).toEqual([]);
    expect(failed).toBe(2);
    expect(attempts(call, 'recording')).toEqual([['completed', 0, 503], ['completed', 1, 200]]);
    const row = await terminalRow(callId, (x) => x.recording_url !== null);
    expect(row.recording_url).toBe(builtRecordingUrl(r.tenant.sid, call.recordings[0]!.sid));
  }, 60_000);
});

describe('the tenant`s Auth Token rotated while a call is up (TW9: the rotation grace)', () => {
  it('callbacks signed with the old token verify inside the grace; one with a version past the grace is refused; the new token verifies', async () => {
    const r = rig!;
    const oldToken = r.tenant.authToken;
    const newToken = 'ab'.repeat(16);
    let rotated = false;
    let aged = false;
    // The recording callback is posted when the test says, so it can come after the old version ages out.
    r.carrier.setAutoRecordingCallbacks(false);
    const pattern = Array.from({ length: 10 }, (_, i) => i % 2 === 0);
    r.carrier.setScript(() => ({
      name: 'rotated mid-call',
      steps: [
        { do: 'ring' },
        // Signed with the token the operator has not given us yet: refused.
        { do: 'post', to: 'status', params: { CallStatus: 'ringing', SequenceNumber: '7' }, sign: { token: newToken } },
        { do: 'answer' }, { do: 'connect' }, { do: 'start' }, { do: 'media', pattern },
        { do: 'waitFor', until: () => rotated, what: 'the rotation', timeoutMs: 20_000 },
        // Twilio still signs this call's terminal with the token it had: inside the grace, it verifies.
        { do: 'hangup', sign: { token: oldToken } },
        { do: 'waitFor', until: () => aged, what: 'the old version to age out', timeoutMs: 20_000 },
        // The old token once its version is past the grace: refused. The new one: stored.
        { do: 'post', to: 'recording', sign: { token: oldToken } },
        { do: 'post', to: 'recording' },
      ],
    }));
    const { campaignId } = await twilioCampaign(r);
    station = await joinAgent(r, campaignId);
    const { call, callId } = await placed(r, campaignId);
    await waitFor('the customer heard by the agent', () => station!.media.length >= pattern.length);
    expect(call.callbacks.filter((c) => c.to === 'status').map((c) => [c.what, c.status])).toEqual([['ringing', 200], ['ringing', 403]]);

    // The operator rotates the token in Twilio's console, then in ours: the real credential service
    // checks the new one against Twilio and keeps the old version for the grace.
    r.carrier.rotateAuthToken(newToken, r.tenant.sid);
    const before = await r.credentials.get(r.credentialId);
    const result = await r.credentials.rotate(r.credentialId, { fields: { auth_token: newToken }, expectedVersion: before!.secret_version, adminId: ADMIN });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    const resolved = await r.credentials.resolve(r.credentialId, 'call_control');
    expect([resolved.version, resolved.previous.map((p) => p.version)]).toEqual([before!.secret_version + 1, [before!.secret_version]]);
    rotated = true;

    const row = await terminalRow(callId);
    expect(row).toMatchObject({ status: 'completed', provider_call_id: call.sid, telephony_credential_id: r.credentialId });
    // The row can read terminal before the carrier has the terminal callback's answer: the mock
    // records a callback once its answer is read, after the server wrote the row (or ended the call
    // on the stream's close). The script is held on `aged`, so `settled()` cannot be awaited here.
    await waitFor('the terminal status callback answered', () => call.callbacks.some((c) => c.to === 'status' && c.what === 'completed'));
    expect(call.callbacks.filter((c) => c.to === 'status').map((c) => [c.what, c.status])).toEqual([['ringing', 200], ['ringing', 403], ['completed', 200]]);

    // The old version retired longer ago than the grace (as the clock would have it a day on).
    const aging = await getTestPool().query(
      `UPDATE telephony_credential_secrets SET retired_at = NOW() - make_interval(secs => $3::int)
        WHERE credential_id = $1 AND secret_version = $2 AND retired_at IS NOT NULL`,
      [r.credentialId, before!.secret_version, ROTATION_GRACE_SECONDS + 60],
    );
    expect(aging.rowCount).toBe(1);
    aged = true;
    await r.carrier.settled();

    expect(call.errors).toEqual([]);
    const recordingPosts = call.callbacks.filter((c) => c.to === 'recording');
    expect(recordingPosts.map((c) => c.status)).toEqual([403, 200]);
    expect(recordingPosts[0]!.signedUrl).toBe(recordingPosts[1]!.signedUrl);
    const stored = await terminalRow(callId, (x) => x.recording_url !== null);
    expect(stored.recording_url).toBe(builtRecordingUrl(r.tenant.sid, call.recordings[0]!.sid));
    expect(r.carrier.offHost).toEqual([]);
  }, 60_000);
});
