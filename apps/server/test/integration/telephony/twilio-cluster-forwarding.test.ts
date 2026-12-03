import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A Twilio call placed by a media worker, its callbacks forwarded to it (docs/twilio.md §2.7,
 * `docs/scaling.md` §3.2), end to end in one process: the voice engine is built as media worker
 * slot `owner` builds it (`carrierRouteHint`, so every callback URL Twilio gets carries `&w=<slot>`
 * and the stream URL carries the slot as its last path segment, TW8), and the app's Twilio routes
 * forward through the REAL `MediaCluster` forwarder to a worker whose IPC handler decodes the
 * request with the real decoder and runs the real `handleTwilioCallback` on that engine's bridge.
 * Everything else is `twilio-rig.ts`: real Postgres and Redis, pacing, the bridge, the adapter, the
 * credential service, the mock Twilio carrier. With two workers, each callback reaches the worker
 * its `w` names and never the other.
 *
 * What it shows: the TwiML a worker renders crosses back to Twilio (its `<Stream>` keeps the slot),
 * every callback's `X-Twilio-Signature` still verifies in the worker over the public URL the
 * primary received, a forged one is refused there, and a replay is refused there too.
 *
 * Not the real process tree: a forked worker builds its adapters with `fetch` to Twilio's fixed
 * host, which no test may move (`media-workers.test.ts` covers the tree with VoiceLink).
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

import { MediaCluster } from '../../../src/cluster/media-cluster.js';
import { IPC_REQUEST_DECODERS } from '../../../src/cluster/ipc-protocol.js';
import { setTwilioCallbackForwarder } from '../../../src/api/routes/webhooks.routes.js';
import { handleTwilioCallback } from '../../../src/api/routes/webhooks/twilio.js';
import { getAgencyRuntime } from '../../../src/bootstrap/agency.js';
import { TWILIO_HANGUP_TWIML } from '../../../src/telephony/twilio/twilio.adapter.js';
import { EMPTY_SNAPSHOT, FakeChildProcess } from '../../helpers/fake-child-process.js';
import {
  TWILIO_E2E_ENV, attemptOf, callRow, closeTwilioDb, initTwilioDb, joinAgent, startTwilioRig, twilioCampaign, waitFor,
  type Station, type TwilioRig,
} from './twilio-rig.js';

let rig: TwilioRig | null = null;
let station: Station | null = null;
let cluster: MediaCluster | null = null;
/** The fake media workers, by slot. */
let workers: FakeChildProcess[] = [];
/** The worker that holds the call (the rig's route hint). */
let worker: FakeChildProcess | null = null;

/**
 * The rig's voice engine is built as media worker `owner` builds it, behind a cluster of `count`
 * fake workers. Only the owner serves `carrier.twilio_callback` (the real decoder and handler on
 * that engine's bridge): it is the one holding the call.
 */
async function startCluster(count: number, owner: number): Promise<void> {
  rig = await startTwilioRig({ carrierRouteHint: String(owner) });
  const bridge = rig.bridge;
  workers = [];
  cluster = new MediaCluster({
    count,
    fork: (slot) => {
      const child = new FakeChildProcess('media', slot);
      child.handlers.set('reaper.snapshot', () => EMPTY_SNAPSHOT);
      if (slot === owner) {
        child.handlers.set('carrier.twilio_callback', (raw) => {
          const body = IPC_REQUEST_DECODERS['carrier.twilio_callback'].req(JSON.parse(JSON.stringify(raw)));
          if (!body) return Promise.reject(new Error('malformed'));
          const { token, ...input } = body;
          return handleTwilioCallback(bridge, { ...input, token: token ?? undefined });
        });
      }
      workers[slot] = child;
      setImmediate(() => child.ready());
      return child.asChild();
    },
    readOwner: async () => null,
    setAgentOffline: async () => {},
    readyTimeoutMs: 2_000,
  });
  await cluster.start();
  worker = workers[owner] ?? null;
  setTwilioCallbackForwarder(cluster.twilioCallbackForwarder);
}

const kinds = (w: FakeChildProcess) => w.requests('carrier.twilio_callback').map((q) => (q.body as { kind: string }).kind);

beforeAll(() => {
  expect(env).toEqual(TWILIO_E2E_ENV);
  initTwilioDb();
});
afterEach(async () => {
  setTwilioCallbackForwarder(null);
  await station?.close();
  station = null;
  await rig?.carrier.settled();
  await cluster?.stop(1_000);
  cluster = null;
  workers = [];
  worker = null;
  await rig?.stop();
  rig = null;
});
afterAll(closeTwilioDb);

describe('media workers: Twilio`s callbacks reach the worker that placed the call', () => {
  beforeEach(() => startCluster(1, 0));

  it('ring, answer (the worker`s TwiML), stream, REST hangup, terminal and recording callbacks: all forwarded, all verified there', async () => {
    const r = rig!;
    const pattern = Array.from({ length: 10 }, (_, i) => i % 2 === 0);
    r.carrier.setScript(() => ({
      name: 'answered via a worker',
      steps: [
        { do: 'ring' },
        { do: 'answer' },
        { do: 'connect' },
        { do: 'start' },
        { do: 'media', pattern },
        { do: 'waitFor', until: (c) => c.hungUpByApi, what: 'our REST hangup', timeoutMs: 20_000 },
      ],
    }));
    const { campaignId } = await twilioCampaign(r);
    station = await joinAgent(r, campaignId);
    const call = await waitFor('the dial', () => r.carrier.callOrder[0]);
    // The worker's slot is in every callback URL Twilio was given (the status and recording ones
    // then carry the connection overrides that retry a 5xx, TW9: a fragment, never signed or sent).
    expect(call.request.Url).toMatch(/\?token=[0-9a-f-]{36}&w=0$/);
    expect(call.request.StatusCallback).toMatch(/\?token=[0-9a-f-]{36}&w=0#rc=2&rp=ct,5xx$/);
    await waitFor('the customer heard', () => station!.media.length >= pattern.length);
    const attempt = await attemptOf(campaignId);
    expect(await getAgencyRuntime()!.dialer.hangupAttempt(attempt!.id)).toBe(true);
    await r.carrier.settled();

    expect(call.errors).toEqual([]);
    expect(call.callbacks.map((c) => [c.to, c.status])).toEqual([['status', 200], ['answer', 200], ['status', 200], ['recording', 200]]);
    // The TwiML came from the worker, over IPC, with the worker's slot in its stream URL's path.
    expect(call.verbs).toEqual(['Start/Recording', 'Connect/Stream']);
    expect(call.streamUrl).toMatch(/\/pstn-stream\/[0-9a-f-]{36}\/0$/);
    expect(call.streamQueryDropped).toBe(false);
    expect(call.recordings[0]!.callbackUrl).toMatch(/\/webrtc-recording\/.+&w=0#rc=2&rp=ct,5xx$/);
    expect(kinds(worker!)).toEqual(['status', 'answer', 'status', 'recording']);
    const row = await waitFor('terminal with recording', async () => {
      const x = await callRow(call.callId);
      return x?.status === 'completed' && x.recording_url ? x : null;
    });
    expect(row).toMatchObject({ provider_call_id: call.sid, telephony_credential_id: r.credentialId });
  }, 60_000);

  it('a forwarded answer signed by another account is refused in the worker (the hangup TwiML); a replayed status is refused there', async () => {
    const r = rig!;
    let done = false;
    r.carrier.setScript(() => ({
      name: 'forged answer and a replay via a worker',
      steps: [
        { do: 'post', to: 'answer', params: { CallStatus: 'in-progress' }, sign: { token: r.other.authToken } },
        { do: 'ring' },
        { do: 'replay' },
        { do: 'waitFor', until: () => done, what: 'the check' },
        { do: 'hangup', status: 'no-answer' },
      ],
    }));
    const { campaignId } = await twilioCampaign(r);
    station = await joinAgent(r, campaignId);
    const call = await waitFor('the dial', () => r.carrier.callOrder[0]);
    await waitFor('the forged answer, the ring and its replay', () => call.callbacks.length === 3);
    expect(call.callbacks.map((c) => [c.to, c.status])).toEqual([['answer', 200], ['status', 200], ['status', 403]]);
    expect(call.callbacks[0]!.body).toBe(TWILIO_HANGUP_TWIML);
    expect(kinds(worker!)).toEqual(['answer', 'status', 'status']);
    expect(await callRow(call.callId)).toMatchObject({ status: 'ringing', answered_at: null });
    done = true;
    await r.carrier.settled();
    expect(call.statusesFor('status')).toEqual([200, 403, 200]);
  }, 60_000);
});

describe('several media workers: a callback reaches the worker its route hint names, and no other', () => {
  beforeEach(() => startCluster(2, 1));

  it('a call placed by worker 1: ring, answer and terminal forwarded to worker 1, none to worker 0', async () => {
    const r = rig!;
    r.carrier.setScript(() => ({
      name: 'answered via worker 1',
      steps: [{ do: 'ring' }, { do: 'answer' }, { do: 'connect' }, { do: 'start' }, { do: 'hangup' }],
    }));
    const { campaignId } = await twilioCampaign(r, { over: { record_calls: false } });
    station = await joinAgent(r, campaignId);
    const call = await waitFor('the dial', () => r.carrier.callOrder[0]);
    expect(call.request.Url).toMatch(/&w=1$/);
    expect(call.request.StatusCallback).toMatch(/&w=1#rc=2&rp=ct,5xx$/);
    await r.carrier.settled();

    expect(call.errors).toEqual([]);
    expect(call.callbacks.map((c) => [c.to, c.status])).toEqual([['status', 200], ['answer', 200], ['status', 200]]);
    expect(call.streamUrl).toMatch(/\/pstn-stream\/[0-9a-f-]{36}\/1$/);
    expect(kinds(workers[1]!)).toEqual(['status', 'answer', 'status']);
    expect(kinds(workers[0]!)).toEqual([]);
    const row = await waitFor('terminal', async () => {
      const x = await callRow(call.callId);
      return x?.ended_at ? x : null;
    });
    expect(row).toMatchObject({ provider_call_id: call.sid, telephony_credential_id: r.credentialId });
  }, 60_000);
});
