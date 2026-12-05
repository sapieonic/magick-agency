import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import querystring from 'node:querystring';
import { MediaCluster } from '../../../src/cluster/media-cluster.js';
import { IPC_REQUEST_DECODERS } from '../../../src/cluster/ipc-protocol.js';
import { config } from '../../../src/config/index.js';
import { webhooksRoutes, setTwilioCallbackForwarder } from '../../../src/api/routes/webhooks.routes.js';
import { handleTwilioCallback } from '../../../src/api/routes/webhooks/twilio.js';
import { DEFAULT_TWILIO_SETTINGS, TwilioAdapter, TWILIO_HANGUP_TWIML } from '../../../src/telephony/twilio/twilio.adapter.js';
import { Secret } from '../../../src/telephony/credentials/secret.js';
import { signTwilioRequest } from '../../mocks/twilio/signature.js';
import { EMPTY_SNAPSHOT, FakeChildProcess } from '../../helpers/fake-child-process.js';

/*
 * Twilio's callbacks with media workers (docs/twilio.md §2.7, `docs/scaling.md` §3.2): the REAL
 * webhook route in the primary, the REAL MediaCluster forwarder, the IPC request through the real
 * decoders on both sides (the fake worker decodes the body as its channel would), and in the
 * "worker" the REAL `handleTwilioCallback` with a real `TwilioAdapter` checking
 * `X-Twilio-Signature` (signed here by the mock carrier's own signer). So what is under test is
 * that the signature still verifies after the hop: the public URL, the params and the one
 * signature header arrive exactly as Twilio sent them, and the replay key is claimed in the
 * worker. Each bridge is a stub (the worker's holds the call; the primary's holds none).
 */

const TWILIO_BASE = 'https://agency.example.com/api/v1/webhooks/twilio';
const ACCOUNT_SID = `AC${'a1'.repeat(16)}`;
const CALL_SID = `CA${'d4'.repeat(16)}`;
const TOKEN = '7f'.repeat(16);
const CALL_ID = '1b4e28ba-2fa1-41d2-883f-0016d3cca427';
const STREAM = `wss://agency.example.com/api/v1/webrtc-call/${CALL_ID}/pstn-stream/prov/1`;

const adapter = new TwilioAdapter({
  ...DEFAULT_TWILIO_SETTINGS,
  webhookBaseUrl: TWILIO_BASE,
  accountMode: 'tenant',
  accountSid: ACCOUNT_SID,
  authToken: new Secret(TOKEN),
  fetchImpl: async () => { throw new Error('no network in this test'); },
});

function makeBridge(live: boolean) {
  return {
    verifyWsToken: vi.fn().mockResolvedValue(true),
    seen: new Set<string>(),
    claimCallbackNonce: vi.fn(async function (this: { seen: Set<string> }, callId: string, key: string) {
      const k = `${callId}:${key}`;
      if (this.seen.has(k)) return false;
      this.seen.add(k);
      return true;
    }),
    releaseCallbackNonce: vi.fn(async function (this: { seen: Set<string> }, callId: string, key: string) {
      this.seen.delete(`${callId}:${key}`);
    }),
    carrierCallbackAdapter: vi.fn().mockResolvedValue(adapter),
    answerCarrierCall: vi.fn().mockResolvedValue(live ? { streamUrl: STREAM, enableRecording: false, maxDurationSeconds: 600 } : null),
    handleCarrierStatus: vi.fn().mockResolvedValue(undefined),
    handleCarrierRecording: vi.fn().mockResolvedValue(undefined),
  };
}

let workerBridge: ReturnType<typeof makeBridge>;
let primaryBridge: ReturnType<typeof makeBridge>;
let forks: FakeChildProcess[];
let cluster: MediaCluster | null = null;
let app: FastifyInstance | null = null;
const twilioConfig = config.telephony.twilio as { webhookBaseUrl: string };
const savedBase = twilioConfig.webhookBaseUrl;

/** The worker side of `carrier.twilio_callback`: decode as the child's channel does, then the real handler. */
function workerHandler(body: unknown): Promise<unknown> {
  const decoded = IPC_REQUEST_DECODERS['carrier.twilio_callback'].req(JSON.parse(JSON.stringify(body)));
  if (!decoded) throw new Error('malformed');
  const { token, ...input } = decoded;
  return handleTwilioCallback(workerBridge as never, { ...input, token: token ?? undefined });
}

beforeEach(async () => {
  twilioConfig.webhookBaseUrl = TWILIO_BASE;
  workerBridge = makeBridge(true);
  primaryBridge = makeBridge(false);
  forks = [];
  cluster = new MediaCluster({
    count: 2,
    fork: (slot) => {
      const child = new FakeChildProcess('media', slot);
      child.handlers.set('reaper.snapshot', () => EMPTY_SNAPSHOT);
      child.handlers.set('carrier.twilio_callback', workerHandler);
      forks.push(child);
      setImmediate(() => child.ready());
      return child.asChild();
    },
    readOwner: async () => null,
    setAgentOffline: async () => {},
    readyTimeoutMs: 2_000,
  });
  await cluster.start();
  setTwilioCallbackForwarder(cluster.twilioCallbackForwarder);
  app = Fastify({ logger: false });
  await app.register(async (i) => { await webhooksRoutes(i, { webrtcBridge: primaryBridge as never }); }, { prefix: '/api/v1/webhooks' });
  await app.ready();
});

afterEach(async () => {
  setTwilioCallbackForwarder(null);
  twilioConfig.webhookBaseUrl = savedBase;
  await app?.close();
  await cluster?.stop(1_000);
  app = null;
  cluster = null;
});

/** POST as Twilio does: form params, `X-Twilio-Signature` over the public URL with `signWith`. */
function post(path: string, params: Record<string, string>, signWith = TOKEN) {
  return app!.inject({
    method: 'POST',
    url: `/api/v1/webhooks/twilio${path}`,
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      host: 'internal-host:3021',
      cookie: 'not-forwarded=1',
      'i-twilio-idempotency-token': 'idem-1',
      'x-twilio-signature': signTwilioRequest(signWith, `${TWILIO_BASE}${path}`, params),
    },
    payload: querystring.stringify(params),
  });
}

const ANSWER = { AccountSid: ACCOUNT_SID, CallSid: CALL_SID, CallStatus: 'in-progress', From: '+14155550100', To: '+14155550199', Direction: 'outbound-api' };
const RINGING = { AccountSid: ACCOUNT_SID, CallSid: CALL_SID, CallStatus: 'ringing', SequenceNumber: '0' };

describe('Twilio callbacks forwarded to the media worker their `w` names', () => {
  it('the answer callback runs in that worker: its signature verifies there, and its TwiML is Twilio`s reply', async () => {
    const res = await post(`/webrtc-answer/${CALL_ID}?token=wh&w=1`, ANSWER);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/xml/);
    expect(res.body).toContain(`<Connect><Stream url="${STREAM}"/></Connect>`);
    expect(forks[1]!.requests('carrier.twilio_callback')).toHaveLength(1);
    expect(forks[0]!.requests('carrier.twilio_callback')).toHaveLength(0);
    // Only the signature header crossed, never the cookie, host or idempotency token.
    const sent = forks[1]!.requests('carrier.twilio_callback')[0]!.body as { headers: Record<string, string> };
    expect(Object.keys(sent.headers)).toEqual(['x-twilio-signature']);
    expect(workerBridge.answerCarrierCall).toHaveBeenCalledTimes(1);
    expect(primaryBridge.verifyWsToken).not.toHaveBeenCalled();
  });

  it('a forwarded callback with a bad signature is refused in the worker: the hangup TwiML, the call untouched', async () => {
    const res = await post(`/webrtc-answer/${CALL_ID}?token=wh&w=1`, ANSWER, '00'.repeat(16));
    expect(res.body).toBe(TWILIO_HANGUP_TWIML);
    expect(forks[1]!.requests('carrier.twilio_callback')).toHaveLength(1);
    expect(workerBridge.answerCarrierCall).not.toHaveBeenCalled();
  });

  it('a status callback runs in its worker, answers 200 JSON, and its replay is refused there', async () => {
    const res = await post(`/webrtc-status/${CALL_ID}?token=wh&w=0`, RINGING);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: true });
    expect(workerBridge.handleCarrierStatus).toHaveBeenCalledWith(CALL_ID, expect.objectContaining({ eventType: 'ringing' }), 'twilio');
    expect(workerBridge.claimCallbackNonce).toHaveBeenCalledWith(CALL_ID, expect.stringMatching(/^twilio-sig:/));
    const replay = await post(`/webrtc-status/${CALL_ID}?token=wh&w=0`, RINGING);
    expect(replay.statusCode).toBe(403);
    expect(workerBridge.handleCarrierStatus).toHaveBeenCalledTimes(1);
    expect(forks[0]!.requests('carrier.twilio_callback')).toHaveLength(2);
  });

  it('no hint: runs in the primary (its session-less bridge)', async () => {
    const res = await post(`/webrtc-status/${CALL_ID}?token=wh`, RINGING);
    expect(res.statusCode).toBe(200);
    expect(primaryBridge.handleCarrierStatus).toHaveBeenCalledTimes(1);
    expect(forks.every((f) => f.requests('carrier.twilio_callback').length === 0)).toBe(true);
  });

  it('the worker gone: the answer callback is hung up at once; a status runs in the primary (the late path)', async () => {
    forks[1]!.exit(1, null);
    await new Promise((r) => setImmediate(r));
    const answer = await post(`/webrtc-answer/${CALL_ID}?token=wh&w=1`, ANSWER);
    expect(answer.body).toBe(TWILIO_HANGUP_TWIML);
    expect(primaryBridge.answerCarrierCall).not.toHaveBeenCalled();
    const status = await post(`/webrtc-status/${CALL_ID}?token=wh&w=1`, RINGING);
    expect(status.statusCode).toBe(200);
    expect(primaryBridge.handleCarrierStatus).toHaveBeenCalledTimes(1);
  });

  it('a forwarded callback the worker fails: the answer is hung up, a status is 503 (never a 200 for a post not processed)', async () => {
    for (const f of forks) f.handlers.set('carrier.twilio_callback', () => Promise.reject(new Error('boom')));
    const answer = await post(`/webrtc-answer/${CALL_ID}?token=wh&w=1`, ANSWER);
    expect(answer.body).toBe(TWILIO_HANGUP_TWIML);
    const status = await post(`/webrtc-status/${CALL_ID}?token=wh&w=1`, RINGING);
    expect(status.statusCode).toBe(503);
    expect(primaryBridge.handleCarrierStatus).not.toHaveBeenCalled();
  });

  it('a hint that names no worker (out of range, not digits) runs in the primary', async () => {
    for (const w of ['7', 'x1']) {
      const res = await post(`/webrtc-status/${CALL_ID}?token=wh&w=${w}&n=${w}`, RINGING);
      expect(res.statusCode).toBe(200);
    }
    expect(primaryBridge.handleCarrierStatus).toHaveBeenCalledTimes(2);
    expect(forks.every((f) => f.requests('carrier.twilio_callback').length === 0)).toBe(true);
  });
});
