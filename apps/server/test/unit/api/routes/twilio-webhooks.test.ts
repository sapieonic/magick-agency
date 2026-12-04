import { describe, it, expect, vi, beforeEach } from 'vitest';

// Twilio's answer, status and recording callbacks (`src/api/routes/webhooks/twilio.ts`,
// docs/twilio.md §2.7, TW9), through the real webhooks plugin (its form parser) and a REAL
// `TwilioAdapter` for the signature. Each request is signed here by the MOCK carrier's own
// signer (`test/mocks/twilio/signature.ts`, written from Twilio's description, not from the
// server's code) over the public URL Twilio was given, so the route's URL reconstruction (the env
// base + the route, the call id and the request's query; never the Host header, never the path
// the request arrived on) is what is under test. The bridge is a stub whose replay set behaves
// as the bridge's Redis set does.

vi.mock('@magick-agency/observability', () => ({
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), isLevelEnabled: () => false }),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), isLevelEnabled: () => false },
}));

const { TWILIO_BASE } = vi.hoisted(() => ({ TWILIO_BASE: 'https://agency.example.com/api/v1/webhooks/twilio' }));
vi.mock('../../../../src/config/index.js', () => ({
  config: {
    telephony: {
      twilio: { webhookBaseUrl: TWILIO_BASE },
      plivo: { webhookBaseUrl: '' },
      voicelink: { webhookBaseUrl: '' },
    },
  },
}));

import Fastify, { type FastifyInstance, type RouteOptions } from 'fastify';
import querystring from 'node:querystring';
import { createHash } from 'node:crypto';
import {
  webhooksRoutes, setPlivoCallbackForwarder, setTwilioCallbackForwarder, setVoicelinkWebhookForwarder,
} from '../../../../src/api/routes/webhooks.routes.js';
import {
  handleTwilioCallback, twilioCallbackPublicUrl, twilioCallbackUnavailable, twilioReplayKey, TWILIO_HANGUP_ANSWER,
} from '../../../../src/api/routes/webhooks/twilio.js';
import { DEFAULT_TWILIO_SETTINGS, TwilioAdapter, TWILIO_HANGUP_TWIML } from '../../../../src/telephony/twilio/twilio.adapter.js';
import { Secret } from '../../../../src/telephony/credentials/secret.js';
import { budgetFor } from '../../../../src/api/middleware/rate-limit.middleware.js';
import { config } from '../../../../src/config/index.js';
import { buildCarrierUrls } from '../../../../src/core/bridge/carrier-urls.js';
import { normalizeWebhookBase } from '../../../../src/utils/webhook-base.js';
import { signTwilioRequest } from '../../../mocks/twilio/signature.js';

// Ids and tokens built from pieces: no literal Twilio-shaped id in a committed file.
const ACCOUNT_SID = `AC${'a1'.repeat(16)}`;
const OTHER_ACCOUNT_SID = `AC${'c3'.repeat(16)}`;
const TOKEN = '7f'.repeat(16);
const PREVIOUS_TOKEN = '6e'.repeat(16);
const CALL_SID = `CA${'d4'.repeat(16)}`;
const RECORDING_SID = `RE${'b2'.repeat(16)}`;
const CALL_ID = '1b4e28ba-2fa1-41d2-883f-0016d3cca427';
const STREAM = `wss://agency.example.com/api/v1/webrtc-call/${CALL_ID}/pstn-stream/prov-tok/3`;

const adapter = new TwilioAdapter({
  ...DEFAULT_TWILIO_SETTINGS,
  webhookBaseUrl: TWILIO_BASE,
  accountMode: 'tenant',
  accountSid: ACCOUNT_SID,
  authToken: new Secret(TOKEN),
  previousAuthTokens: [new Secret(PREVIOUS_TOKEN)],
  fetchImpl: async () => { throw new Error('no network in this test'); },
});

function makeBridge() {
  return {
    verifyWsToken: vi.fn().mockResolvedValue(true),
    // As the bridge's Redis set: true the first time a (call, key) is seen.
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
    carrierCallbackAdapter: vi.fn().mockResolvedValue(adapter as unknown),
    answerCarrierCall: vi.fn().mockResolvedValue({
      streamUrl: STREAM, enableRecording: true,
      recordingCallbackUrl: `${TWILIO_BASE}/webrtc-recording/${CALL_ID}?token=wh&w=3`, maxDurationSeconds: 900,
    }),
    handleCarrierStatus: vi.fn().mockResolvedValue(undefined),
    handleCarrierRecording: vi.fn().mockResolvedValue(undefined),
  };
}

async function buildApp(bridge: unknown): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(async (i) => { await webhooksRoutes(i, { webrtcBridge: bridge as any }); }, { prefix: '/api/v1/webhooks' });
  await app.ready();
  return app;
}

/** POST a form body to `path` (under the Twilio base), signed for the public URL unless told otherwise. */
function post(app: FastifyInstance, path: string, params: Record<string, string>, opts: {
  signWith?: string; signUrl?: string; host?: string; unsigned?: boolean; signature?: string;
} = {}) {
  const publicUrl = opts.signUrl ?? `${TWILIO_BASE}${path}`;
  const sig = opts.signature ?? signTwilioRequest(opts.signWith ?? TOKEN, publicUrl, params);
  return app.inject({
    method: 'POST',
    url: `/api/v1/webhooks/twilio${path}`,
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      host: opts.host ?? 'internal-host:3021',
      ...(opts.unsigned ? {} : { 'x-twilio-signature': sig }),
    },
    payload: querystring.stringify(params),
  });
}

const ANSWER = {
  AccountSid: ACCOUNT_SID, CallSid: CALL_SID, CallStatus: 'in-progress', Direction: 'outbound-api',
  From: '+14155550100', To: '+14155550199', ApiVersion: '2010-04-01',
};
const answerPath = `/webrtc-answer/${CALL_ID}?token=wh&w=3`;
const statusPath = `/webrtc-status/${CALL_ID}?token=wh&w=3`;
const recPath = `/webrtc-recording/${CALL_ID}?token=wh&w=3`;
const ringing = (seq = '0') => ({ AccountSid: ACCOUNT_SID, CallSid: CALL_SID, CallStatus: 'ringing', SequenceNumber: seq });

/** The answer's true signature with its first character changed: the right length, one character off. */
const ANSWER_SIGNATURE = signTwilioRequest(TOKEN, `${TWILIO_BASE}${answerPath}`, ANSWER);
const ONE_CHARACTER_OFF = `${ANSWER_SIGNATURE[0] === 'A' ? 'B' : 'A'}${ANSWER_SIGNATURE.slice(1)}`;

let bridge: ReturnType<typeof makeBridge>;
beforeEach(() => {
  setVoicelinkWebhookForwarder(null);
  setPlivoCallbackForwarder(null);
  setTwilioCallbackForwarder(null);
  bridge = makeBridge();
});

describe('the routes', () => {
  it('registers exactly the three outbound callbacks under /twilio', async () => {
    const routes: string[] = [];
    const app = Fastify({ logger: false });
    app.addHook('onRoute', (r: RouteOptions) => { if (r.url.includes('/twilio/webrtc-')) routes.push(`${String(r.method)} ${r.url}`); });
    await app.register(async (i) => { await webhooksRoutes(i, { webrtcBridge: null }); }, { prefix: '/api/v1/webhooks' });
    await app.ready();
    await app.close();
    expect(routes.sort()).toEqual([
      'POST /api/v1/webhooks/twilio/webrtc-answer/:callId',
      'POST /api/v1/webhooks/twilio/webrtc-recording/:callId',
      'POST /api/v1/webhooks/twilio/webrtc-status/:callId',
    ]);
  });

  it('with no bridge: the answer is hung up, the others 403', async () => {
    const app = await buildApp(null);
    expect((await post(app, answerPath, ANSWER)).body).toBe(TWILIO_HANGUP_TWIML);
    expect((await post(app, statusPath, ringing())).statusCode).toBe(403);
  });

  it.each(['webrtc-answer', 'webrtc-status', 'webrtc-recording'])('%s shares the carrier webhook rate-limit bucket', (route) => {
    expect(budgetFor({ url: `/api/v1/webhooks/twilio/${route}/${CALL_ID}?token=x`, headers: {} })).toBe('webhook');
  });
});

describe('POST /twilio/webrtc-answer/:callId', () => {
  it('a live call: TwiML with the path-token stream and the recording, as text/xml', async () => {
    const app = await buildApp(bridge);
    const res = await post(app, answerPath, ANSWER);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/xml/);
    expect(res.body).toContain(`<Connect><Stream url="${STREAM}"/></Connect>`);
    expect(res.body).toContain('<Start><Recording recordingStatusCallback=');
    // The recording callback carries Twilio's connection overrides (retry a 5xx, TW9); the stream none.
    expect(res.body).toContain(`/webrtc-recording/${CALL_ID}?token=wh&amp;w=3#rc=2&amp;rp=ct,5xx"`);
    expect(bridge.verifyWsToken).toHaveBeenCalledWith(CALL_ID, 'wh', 'webhook');
    expect(bridge.carrierCallbackAdapter).toHaveBeenCalledWith(CALL_ID, 'twilio');
    const [id, event, provider] = bridge.answerCarrierCall.mock.calls[0]!;
    expect([id, provider]).toEqual([CALL_ID, 'twilio']);
    expect(event).toMatchObject({ eventType: 'answer', providerCallId: CALL_SID, provider: 'twilio' });
    // The answer is not replay-keyed (TW9).
    expect(bridge.claimCallbackNonce).not.toHaveBeenCalled();
  });

  it('a repeated answer (the same signature) is answered with the same plan, never hung up (TW9)', async () => {
    const app = await buildApp(bridge);
    const first = await post(app, answerPath, ANSWER);
    const second = await post(app, answerPath, ANSWER);
    expect(second.body).toBe(first.body);
    expect(second.body).toContain('<Stream');
    expect(bridge.answerCarrierCall).toHaveBeenCalledTimes(2);
    expect(bridge.claimCallbackNonce).not.toHaveBeenCalled();
  });

  it('a call the bridge will not bridge (unknown or tearing down): the hangup TwiML', async () => {
    bridge.answerCarrierCall.mockResolvedValueOnce(null);
    const app = await buildApp(bridge);
    const res = await post(app, answerPath, ANSWER);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/xml/);
    expect(res.body).toBe(TWILIO_HANGUP_TWIML);
  });

  it('a bad webhook token: the hangup TwiML, and the bridge is asked nothing else', async () => {
    bridge.verifyWsToken.mockResolvedValueOnce(false);
    const app = await buildApp(bridge);
    expect((await post(app, answerPath, ANSWER)).body).toBe(TWILIO_HANGUP_TWIML);
    expect(bridge.carrierCallbackAdapter).not.toHaveBeenCalled();
    expect(bridge.answerCarrierCall).not.toHaveBeenCalled();
  });

  it.each([
    ['signed with another token', { signWith: '00'.repeat(16) }],
    ['unsigned', { unsigned: true }],
    ['signed for another URL (the token swapped)', { signUrl: `${TWILIO_BASE}/webrtc-answer/${CALL_ID}?token=other&w=3` }],
    ['signed for the Host header`s origin', { signUrl: `http://internal-host:3021/api/v1/webhooks/twilio${answerPath}` }],
    ['a signature of the right length that is one character off', { signature: ONE_CHARACTER_OFF }],
  ])('a bad signature (%s): the hangup TwiML, the call untouched', async (_n, opts) => {
    const app = await buildApp(bridge);
    expect((await post(app, answerPath, ANSWER, opts)).body).toBe(TWILIO_HANGUP_TWIML);
    expect(bridge.answerCarrierCall).not.toHaveBeenCalled();
  });

  it('the true signature verifies (so the cases above fail on what they change, and only that)', async () => {
    const app = await buildApp(bridge);
    expect(ONE_CHARACTER_OFF).toHaveLength(ANSWER_SIGNATURE.length);
    expect(ONE_CHARACTER_OFF).not.toBe(ANSWER_SIGNATURE);
    expect((await post(app, answerPath, ANSWER, { signature: ANSWER_SIGNATURE })).body).toContain('<Stream');
  });

  it('a param added after signing (a forged Digits) fails the signature', async () => {
    const app = await buildApp(bridge);
    const res = await post(app, answerPath, { ...ANSWER, Digits: '1' }, { signature: ANSWER_SIGNATURE });
    expect(res.body).toBe(TWILIO_HANGUP_TWIML);
    expect(bridge.answerCarrierCall).not.toHaveBeenCalled();
  });

  it('a param changed after signing (a forged CallStatus) fails the signature', async () => {
    const app = await buildApp(bridge);
    const res = await post(app, answerPath, { ...ANSWER, CallStatus: 'completed' }, { signature: ANSWER_SIGNATURE });
    expect(res.body).toBe(TWILIO_HANGUP_TWIML);
    expect(bridge.answerCarrierCall).not.toHaveBeenCalled();
  });

  it('a token still inside the rotation grace verifies', async () => {
    const app = await buildApp(bridge);
    expect((await post(app, answerPath, ANSWER, { signWith: PREVIOUS_TOKEN })).body).toContain('<Stream');
  });

  it('the signature is checked over the env origin, whatever Host the request came in on', async () => {
    const app = await buildApp(bridge);
    expect((await post(app, answerPath, ANSWER, { host: 'attacker.example' })).body).toContain('<Stream');
  });

  it('no Twilio account to check it against (unknown call, another carrier`s, credential gone): the hangup TwiML', async () => {
    bridge.carrierCallbackAdapter.mockResolvedValueOnce(null);
    const app = await buildApp(bridge);
    expect((await post(app, answerPath, ANSWER)).body).toBe(TWILIO_HANGUP_TWIML);
    expect(bridge.answerCarrierCall).not.toHaveBeenCalled();
  });

  it('an adapter that is not Twilio`s (another carrier`s, even one that verifies everything): refused', async () => {
    bridge.carrierCallbackAdapter.mockResolvedValueOnce({ name: 'plivo', verifyCarrierRequest: () => true } as never);
    const app = await buildApp(bridge);
    expect((await post(app, answerPath, ANSWER)).body).toBe(TWILIO_HANGUP_TWIML);
    expect(bridge.answerCarrierCall).not.toHaveBeenCalled();
  });

  it('the service account unconfigured (no token to check with): refused', async () => {
    bridge.carrierCallbackAdapter.mockResolvedValueOnce(new TwilioAdapter({
      ...DEFAULT_TWILIO_SETTINGS, webhookBaseUrl: TWILIO_BASE, accountMode: 'service', accountSid: '', authToken: new Secret(''),
    }));
    const app = await buildApp(bridge);
    expect((await post(app, answerPath, ANSWER)).body).toBe(TWILIO_HANGUP_TWIML);
  });

  it.each(['not-a-uuid', `${CALL_ID}x`, CALL_SID])('a malformed call id (%s): the hangup TwiML, before any lookup', async (id) => {
    const app = await buildApp(bridge);
    const path = `/webrtc-answer/${id}?token=wh`;
    expect((await post(app, path, ANSWER)).body).toBe(TWILIO_HANGUP_TWIML);
    expect((await post(app, path.replace('answer', 'status'), ringing())).statusCode).toBe(403);
    expect(bridge.verifyWsToken).not.toHaveBeenCalled();
  });

  it('a bridge fault answers with the hangup TwiML (never a 5xx Twilio would retry into the call)', async () => {
    bridge.answerCarrierCall.mockRejectedValueOnce(new Error('db down'));
    const app = await buildApp(bridge);
    const res = await post(app, answerPath, ANSWER);
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe(TWILIO_HANGUP_TWIML);
  });

  it('a plan whose stream URL carries a query (never for a path-token carrier): refused with the hangup, not rendered', async () => {
    bridge.answerCarrierCall.mockResolvedValueOnce({ streamUrl: `${STREAM}?token=leak`, enableRecording: false });
    const app = await buildApp(bridge);
    expect((await post(app, answerPath, ANSWER)).body).toBe(TWILIO_HANGUP_TWIML);
  });

  it('with media workers: the forwarder gets the public URL, its params, the token, the hint and ONLY the signature header; its answer is Twilio`s reply', async () => {
    const forwarder = vi.fn().mockResolvedValue({ statusCode: 200, contentType: 'text/xml', body: '<Response><Connect/></Response>' });
    setTwilioCallbackForwarder(forwarder);
    const app = await buildApp(bridge);
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/webhooks/twilio${answerPath}`,
      headers: {
        'content-type': 'application/x-www-form-urlencoded', host: 'internal-host:3021',
        'x-twilio-signature': signTwilioRequest(TOKEN, `${TWILIO_BASE}${answerPath}`, ANSWER),
        'i-twilio-idempotency-token': 'idem-1', cookie: 'a=b',
      },
      payload: querystring.stringify(ANSWER),
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/xml/);
    expect(res.body).toBe('<Response><Connect/></Response>');
    const input = forwarder.mock.calls[0]![0];
    expect(input).toMatchObject({ kind: 'answer', callId: CALL_ID, token: 'wh', hint: '3', url: `${TWILIO_BASE}${answerPath}`, params: ANSWER });
    expect(Object.keys(input.headers)).toEqual(['x-twilio-signature']);
    expect(bridge.verifyWsToken).not.toHaveBeenCalled();
  });

  it('with media workers: a callback the forwarder hands back (no hint) runs here', async () => {
    const forwarder = vi.fn().mockResolvedValue(null);
    setTwilioCallbackForwarder(forwarder);
    const app = await buildApp(bridge);
    const res = await post(app, `/webrtc-answer/${CALL_ID}?token=wh`, ANSWER);
    expect(forwarder.mock.calls[0]![0].hint).toBeUndefined();
    expect(res.body).toContain('<Stream');
  });
});

describe('POST /twilio/webrtc-status/:callId', () => {
  it('ringing reaches the bridge as a ringing event', async () => {
    const app = await buildApp(bridge);
    const res = await post(app, statusPath, ringing());
    expect(res.statusCode).toBe(200);
    expect(bridge.handleCarrierStatus).toHaveBeenCalledWith(CALL_ID, expect.objectContaining({ eventType: 'ringing', providerCallId: CALL_SID }), 'twilio');
  });

  it.each([
    ['busy', 'busy'], ['no-answer', 'no_answer'], ['failed', 'failed'], ['canceled', 'canceled'], ['completed', 'failed'],
  ])('a terminal %s reaches the bridge as a hangup classified %s', async (callStatus, disposition) => {
    const app = await buildApp(bridge);
    await post(app, statusPath, { AccountSid: ACCOUNT_SID, CallSid: CALL_SID, CallStatus: callStatus, SequenceNumber: '1', CallDuration: '0' });
    expect(bridge.handleCarrierStatus.mock.calls[0]![1]).toMatchObject({
      eventType: 'hangup', metadata: expect.objectContaining({ dispositionStatus: disposition }),
    });
  });

  it.each(['queued', 'initiated', 'in-progress', 'something-new'])('status %s drives nothing, and is answered 200', async (callStatus) => {
    const app = await buildApp(bridge);
    const res = await post(app, statusPath, { AccountSid: ACCOUNT_SID, CallSid: CALL_SID, CallStatus: callStatus });
    expect(res.statusCode).toBe(200);
    expect(bridge.handleCarrierStatus).not.toHaveBeenCalled();
  });

  it('a bad token or a bad signature is a 403, the call untouched, no replay key spent', async () => {
    const app = await buildApp(bridge);
    bridge.verifyWsToken.mockResolvedValueOnce(false);
    expect((await post(app, statusPath, ringing())).statusCode).toBe(403);
    expect((await post(app, statusPath, ringing(), { signWith: '00'.repeat(16) })).statusCode).toBe(403);
    expect((await post(app, statusPath, ringing(), { unsigned: true })).statusCode).toBe(403);
    expect(bridge.handleCarrierStatus).not.toHaveBeenCalled();
    expect(bridge.claimCallbackNonce).not.toHaveBeenCalled();
  });

  it('a bridge fault is a 503, so Twilio does not take it as processed', async () => {
    bridge.handleCarrierStatus.mockRejectedValueOnce(new Error('db down'));
    const app = await buildApp(bridge);
    expect((await post(app, statusPath, ringing())).statusCode).toBe(503);
  });
});

describe('the connection overrides in a callback URL`s fragment (TW9)', () => {
  const overrides = '#rc=2&rp=ct,5xx';

  it('Twilio signs the URL without its fragment: that signature verifies', async () => {
    const app = await buildApp(bridge);
    expect((await post(app, statusPath, ringing(), { signUrl: `${TWILIO_BASE}${statusPath}` })).statusCode).toBe(200);
  });

  it('a signature over the URL WITH the fragment does not: the fragment is never part of what is verified', async () => {
    const app = await buildApp(bridge);
    expect((await post(app, statusPath, ringing(), { signUrl: `${TWILIO_BASE}${statusPath}${overrides}` })).statusCode).toBe(403);
    expect((await post(app, recPath, { AccountSid: ACCOUNT_SID, CallSid: CALL_SID, RecordingSid: RECORDING_SID, RecordingStatus: 'completed' },
      { signUrl: `${TWILIO_BASE}${recPath}${overrides}` })).statusCode).toBe(403);
    expect(bridge.handleCarrierStatus).not.toHaveBeenCalled();
    expect(bridge.handleCarrierRecording).not.toHaveBeenCalled();
  });

  it('the URL rebuilt for the check drops a fragment, should a request line ever carry one', () => {
    expect(twilioCallbackPublicUrl(TWILIO_BASE, 'status', CALL_ID, `/api/v1/webhooks/twilio${statusPath}${overrides}`))
      .toBe(`${TWILIO_BASE}${statusPath}`);
    expect(twilioCallbackPublicUrl(TWILIO_BASE, 'recording', CALL_ID, `/api/v1/webhooks/twilio/webrtc-recording/${CALL_ID}${overrides}`))
      .toBe(`${TWILIO_BASE}/webrtc-recording/${CALL_ID}`);
    expect(twilioCallbackPublicUrl(TWILIO_BASE, 'status', CALL_ID, `/x?a=1#b?c=2`)).toBe(`${TWILIO_BASE}/webrtc-status/${CALL_ID}?a=1`);
  });
});

describe('a replayed callback (the same signature for the call) is refused (TW9)', () => {
  it('a status replayed is 403 and reaches the bridge once; another one (a new SequenceNumber) is accepted', async () => {
    const app = await buildApp(bridge);
    expect((await post(app, statusPath, ringing('0'))).statusCode).toBe(200);
    expect((await post(app, statusPath, ringing('0'))).statusCode).toBe(403);
    expect(bridge.handleCarrierStatus).toHaveBeenCalledTimes(1);
    expect((await post(app, statusPath, ringing('1'))).statusCode).toBe(200);
    expect(bridge.handleCarrierStatus).toHaveBeenCalledTimes(2);
  });

  it('the key is the SHA-256 of the signature, claimed for the call', async () => {
    const app = await buildApp(bridge);
    const params = ringing('7');
    const signature = signTwilioRequest(TOKEN, `${TWILIO_BASE}${statusPath}`, params);
    await post(app, statusPath, params);
    const key = twilioReplayKey(signature);
    expect(key).toBe(`twilio-sig:${createHash('sha256').update(signature).digest('hex')}`);
    expect(bridge.claimCallbackNonce).toHaveBeenCalledWith(CALL_ID, key);
  });

  it('a recording replayed is 403 and persisted once', async () => {
    const app = await buildApp(bridge);
    const rec = { AccountSid: ACCOUNT_SID, CallSid: CALL_SID, RecordingSid: RECORDING_SID, RecordingStatus: 'completed', RecordingDuration: '4' };
    expect((await post(app, recPath, rec)).statusCode).toBe(200);
    expect((await post(app, recPath, rec)).statusCode).toBe(403);
    expect(bridge.handleCarrierRecording).toHaveBeenCalledTimes(1);
  });

  it('a key is claimed only after the token and signature verify (a forgery cannot burn a real callback)', async () => {
    const app = await buildApp(bridge);
    const signature = signTwilioRequest(TOKEN, `${TWILIO_BASE}${statusPath}`, ringing());
    // The real signature, but a token that does not verify: nothing claimed.
    bridge.verifyWsToken.mockResolvedValueOnce(false);
    expect((await post(app, statusPath, ringing(), { signature })).statusCode).toBe(403);
    expect(bridge.claimCallbackNonce).not.toHaveBeenCalled();
    expect((await post(app, statusPath, ringing(), { signature })).statusCode).toBe(200);
  });

  it('a callback that failed to process gives its key back: Twilio`s retry of it is processed', async () => {
    bridge.handleCarrierStatus.mockRejectedValueOnce(new Error('db down'));
    const app = await buildApp(bridge);
    expect((await post(app, statusPath, ringing())).statusCode).toBe(503);
    expect(bridge.releaseCallbackNonce).toHaveBeenCalledWith(CALL_ID, expect.stringMatching(/^twilio-sig:[0-9a-f]{64}$/));
    expect((await post(app, statusPath, ringing())).statusCode).toBe(200);
    expect(bridge.handleCarrierStatus).toHaveBeenCalledTimes(2);
  });

  it('a refusal before the claim gives nothing back', async () => {
    bridge.verifyWsToken.mockResolvedValueOnce(false);
    const app = await buildApp(bridge);
    await post(app, statusPath, ringing());
    expect(bridge.releaseCallbackNonce).not.toHaveBeenCalled();
  });
});

describe('POST /twilio/webrtc-recording/:callId', () => {
  const REC = {
    AccountSid: ACCOUNT_SID, CallSid: CALL_SID, RecordingSid: RECORDING_SID, RecordingStatus: 'completed',
    RecordingDuration: '42', RecordingChannels: '1',
    // Never read: the URL we store is built from the ids (TW14).
    RecordingUrl: 'https://evil.example/steal',
  };
  const built = `https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT_SID}/Recordings/${RECORDING_SID}.mp3`;

  it('hands the URL WE build, never the callback`s RecordingUrl, and Twilio`s call id to the bridge', async () => {
    const app = await buildApp(bridge);
    expect((await post(app, recPath, REC)).statusCode).toBe(200);
    expect(bridge.handleCarrierRecording).toHaveBeenCalledWith(CALL_ID, 'twilio', { recordingUrl: built, carrierCallId: CALL_SID });
  });

  it.each([
    ['another account`s recording (AccountSid not the call`s account)', { AccountSid: OTHER_ACCOUNT_SID }],
    ['a recording not completed', { RecordingStatus: 'absent' }],
    ['a malformed Recording SID', { RecordingSid: 'RE../../Calls' }],
  ])('%s: answered 200, nothing stored', async (_n, over) => {
    const app = await buildApp(bridge);
    expect((await post(app, recPath, { ...REC, ...over })).statusCode).toBe(200);
    expect(bridge.handleCarrierRecording).not.toHaveBeenCalled();
  });

  it('a bad signature is a 403 and nothing is persisted', async () => {
    const app = await buildApp(bridge);
    expect((await post(app, recPath, REC, { unsigned: true })).statusCode).toBe(403);
    expect(bridge.handleCarrierRecording).not.toHaveBeenCalled();
  });

  it('a URL the bridge could not write (`failed`) is a 503 with the key given back: Twilio`s retry stores it, once', async () => {
    bridge.handleCarrierRecording.mockResolvedValueOnce('failed').mockResolvedValueOnce('written');
    const app = await buildApp(bridge);
    expect((await post(app, recPath, REC)).statusCode).toBe(503);
    expect(bridge.releaseCallbackNonce).toHaveBeenCalledWith(CALL_ID, expect.stringMatching(/^twilio-sig:[0-9a-f]{64}$/));
    // Twilio's retry (the same bytes, the same signature) is processed and stored.
    expect((await post(app, recPath, REC)).statusCode).toBe(200);
    expect(bridge.handleCarrierRecording).toHaveBeenCalledTimes(2);
    // Stored now: a further repeat is a replay.
    expect((await post(app, recPath, REC)).statusCode).toBe(403);
    expect(bridge.handleCarrierRecording).toHaveBeenCalledTimes(2);
  });

  it.each(['live', 'written', 'unchanged'] as const)('a recording the bridge took as `%s`: 200, its key kept (a repeat is a replay)', async (result) => {
    bridge.handleCarrierRecording.mockResolvedValueOnce(result);
    const app = await buildApp(bridge);
    expect((await post(app, recPath, REC)).statusCode).toBe(200);
    expect(bridge.releaseCallbackNonce).not.toHaveBeenCalled();
    expect((await post(app, recPath, REC)).statusCode).toBe(403);
  });
});

// A refusal (403, never retried) is for a callback that is wrong; a fault (503, retried through
// the URL's `rp=ct,5xx`) for one we could not check because a read failed (TW9).
describe('the call or its account could not be READ: a fault, not a refusal', () => {
  const REC = { AccountSid: ACCOUNT_SID, CallSid: CALL_SID, RecordingSid: RECORDING_SID, RecordingStatus: 'completed', RecordingDuration: '4' };

  it.each([
    ['status', statusPath, ringing()],
    ['recording', recPath, REC],
  ] as const)('%s: a lookup that throws (database or credential store) is a 503, nothing claimed; Twilio`s retry is processed', async (_n, path, params) => {
    bridge.carrierCallbackAdapter.mockRejectedValueOnce(new Error('connection terminated'));
    const app = await buildApp(bridge);
    const res = await post(app, path, params);
    expect(res.statusCode).toBe(503);
    expect(bridge.claimCallbackNonce).not.toHaveBeenCalled();
    expect(bridge.handleCarrierStatus).not.toHaveBeenCalled();
    expect(bridge.handleCarrierRecording).not.toHaveBeenCalled();
    // The retry, once the read works again.
    expect((await post(app, path, params)).statusCode).toBe(200);
    expect(bridge.handleCarrierStatus.mock.calls.length + bridge.handleCarrierRecording.mock.calls.length).toBe(1);
  });

  it.each([
    ['status', statusPath, ringing()],
    ['recording', recPath, REC],
  ] as const)('%s: no such call, another carrier`s, a credential that cannot serve (the lookup answers null) is a 403', async (_n, path, params) => {
    bridge.carrierCallbackAdapter.mockResolvedValueOnce(null);
    const app = await buildApp(bridge);
    expect((await post(app, path, params)).statusCode).toBe(403);
    expect(bridge.claimCallbackNonce).not.toHaveBeenCalled();
  });

  it('the answer: a lookup that throws is still the hangup TwiML (Twilio never retries an answer; a non-2xx would play its error message)', async () => {
    bridge.carrierCallbackAdapter.mockRejectedValueOnce(new Error('connection terminated'));
    const app = await buildApp(bridge);
    const res = await post(app, answerPath, ANSWER);
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe(TWILIO_HANGUP_TWIML);
    expect(bridge.answerCarrierCall).not.toHaveBeenCalled();
  });
});

// The signature covers the URL the dial handed Twilio, as Twilio signs it. Bases an operator may
// write: capitals and an explicit :443 (Twilio drops the port before signing), a trailing slash,
// and a path prefix a reverse proxy strips.
describe('the signed URL is the one the dial handed Twilio', () => {
  const cases: Array<{ name: string; base: string; arrivesAt: (path: string) => string }> = [
    { name: 'a host in capitals with an explicit :443', base: 'https://Dialer.example.com:443/api/v1/webhooks/twilio', arrivesAt: (p) => p },
    { name: 'a trailing slash on the base', base: 'https://dialer.example.com/api/v1/webhooks/twilio/', arrivesAt: (p) => p },
    {
      name: 'a path prefix the reverse proxy strips (`/dialer`)',
      base: 'https://dialer.example.com/dialer/api/v1/webhooks/twilio',
      arrivesAt: (p) => p.replace(/^\/dialer/, ''),
    },
  ];

  it.each(cases)('$name: answer, status and recording callbacks all verify', async ({ base, arrivesAt }) => {
    const twilio = config.telephony.twilio as { webhookBaseUrl: string };
    twilio.webhookBaseUrl = base;
    try {
      const urls = buildCarrierUrls({
        base: normalizeWebhookBase(base), callId: CALL_ID, mediaUrlInDialRequest: false, streamTokenIn: 'path',
        providerToken: 'prov', webhookToken: 'wh', routeHint: '3',
      });
      const app = await buildApp(bridge);
      const send = (handed: string, params: Record<string, string>) => app.inject({
        method: 'POST',
        url: arrivesAt(handed.slice(handed.indexOf('/', 'https://'.length))),
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          host: 'internal-host:3021',
          'x-twilio-signature': signTwilioRequest(TOKEN, handed, params),
        },
        payload: querystring.stringify(params),
      });
      expect((await send(urls.answerUrl, ANSWER)).body).toContain('<Stream');
      expect((await send(urls.statusCallbackUrl, ringing())).statusCode).toBe(200);
      expect((await send(urls.recordingCallbackUrl, {
        AccountSid: ACCOUNT_SID, CallSid: CALL_SID, RecordingSid: RECORDING_SID, RecordingStatus: 'completed',
      })).statusCode).toBe(200);
      expect(bridge.handleCarrierStatus).toHaveBeenCalledTimes(1);
      expect(bridge.handleCarrierRecording).toHaveBeenCalledTimes(1);
    } finally {
      twilio.webhookBaseUrl = TWILIO_BASE;
    }
  });

  it('no base configured: refused, the bridge not asked', async () => {
    const twilio = config.telephony.twilio as { webhookBaseUrl: string };
    twilio.webhookBaseUrl = '';
    try {
      const app = await buildApp(bridge);
      expect((await post(app, statusPath, ringing())).statusCode).toBe(403);
      expect((await post(app, answerPath, ANSWER)).body).toBe(TWILIO_HANGUP_TWIML);
      expect(bridge.verifyWsToken).not.toHaveBeenCalled();
    } finally {
      twilio.webhookBaseUrl = TWILIO_BASE;
    }
  });
});

describe('handleTwilioCallback as a worker runs it (plain data, no route)', () => {
  it('runs the same checks: a forged status is refused, a signed one goes through', async () => {
    const url = `${TWILIO_BASE}${statusPath}`;
    const params = ringing();
    const input = { kind: 'status' as const, callId: CALL_ID, token: 'wh', url, params };
    expect(await handleTwilioCallback(bridge as never, { ...input, headers: { 'x-twilio-signature': 'forged' } }))
      .toMatchObject({ statusCode: 403 });
    expect(await handleTwilioCallback(bridge as never, { ...input, headers: { 'x-twilio-signature': signTwilioRequest(TOKEN, url, params) } }))
      .toMatchObject({ statusCode: 200 });
  });

  it('unavailable: the answer is hung up, the others 503', () => {
    expect(twilioCallbackUnavailable('answer')).toEqual(TWILIO_HANGUP_ANSWER);
    expect(twilioCallbackUnavailable('status').statusCode).toBe(503);
    expect(twilioCallbackUnavailable('recording').statusCode).toBe(503);
  });
});
