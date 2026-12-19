import { describe, it, expect, vi, beforeEach } from 'vitest';

// Twilio's inbound callbacks (`src/api/routes/webhooks/twilio-inbound.ts`, docs/twilio.md §2.10,
// TW9, TW19–TW22), through the real webhooks plugin (its form parser) and a REAL `TwilioAdapter`
// for the signature: each request is signed here with Twilio's construction over the URL STORED on
// the credential (+ the request's query), never env's base nor the path the request arrived on,
// which is what is under test. The credential store, the router seam and the bridge are stubs.
// Ids are built from pieces: no literal Twilio-shaped id is committed.

const { log } = vi.hoisted(() => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), isLevelEnabled: () => false },
}));
vi.mock('@magick-agency/observability', () => ({
  createChildLogger: () => log,
  logger: log,
}));
vi.mock('@magick-agency/observability/metrics/agency', () => ({ trackInboundAnswer: vi.fn() }));
vi.mock('../../../../src/config/index.js', () => ({
  // Env's base is deliberately NOT the stored URL's host: a check rebuilt from env would fail.
  config: {
    telephony: {
      plivo: { webhookBaseUrl: '' },
      twilio: { webhookBaseUrl: 'https://env-host.example.com/api/v1/webhooks/twilio' },
      voicelink: { webhookBaseUrl: '' },
    },
  },
}));

const { credentials } = vi.hoisted(() => ({
  credentials: {
    findInboundForCallback: vi.fn(),
  },
}));
vi.mock('@magick-agency/db/repositories/telephony-credential.repository', () => ({ telephonyCredentialRepository: credentials }));

import Fastify, { type FastifyInstance } from 'fastify';
import querystring from 'node:querystring';
import { webhooksRoutes } from '../../../../src/api/routes/webhooks.routes.js';
import { DEFAULT_TWILIO_SETTINGS, TwilioAdapter, TWILIO_HANGUP_TWIML } from '../../../../src/telephony/twilio/twilio.adapter.js';
import { computeTwilioSignature } from '../../../../src/telephony/twilio/twilio-signature.js';
import { Secret } from '../../../../src/telephony/credentials/secret.js';
import { hashInboundToken } from '../../../../src/telephony/inbound/inbound-token.js';
import { TWILIO_INBOUND_FALLBACK_TWIML, TWILIO_INBOUND_SPOKEN_TWIML } from '../../../../src/telephony/twilio/twilio-inbound.webhook.js';
import { twilioInboundReplayKey } from '../../../../src/api/routes/webhooks/twilio-inbound.js';
import { trackInboundAnswer } from '@magick-agency/observability/metrics/agency';
import { resetInboundCallRouter, setInboundCallRouter, type InboundCallRouter } from '../../../../src/seams/inbound-call-router.js';

const ACCOUNT = `AC${'3d'.repeat(16)}`;
const OTHER_ACCOUNT = `AC${'4e'.repeat(16)}`;
const CALL = `CA${'5f'.repeat(16)}`;
const AUTH = 'c4'.repeat(16);
const CRED = '6f1c2d3e-4a5b-4c6d-8e7f-90a1b2c3d4e5';
const TENANT = '11111111-1111-4111-8111-111111111111';
const TOKEN = 'purpose-token-abc';
const STORED_ANSWER = `https://stored-host.example.com/prefix/api/v1/webhooks/twilio/inbound-answer/${CRED}`;
const STORED_HANGUP = `https://stored-host.example.com/prefix/api/v1/webhooks/twilio/inbound-status/${CRED}`;
const STREAM = 'wss://stored-host.example.com/api/v1/webrtc-call/leg-1/pstn-stream/prov';

const adapter = new TwilioAdapter({
  ...DEFAULT_TWILIO_SETTINGS,
  accountMode: 'tenant',
  accountSid: ACCOUNT,
  authToken: new Secret(AUTH),
  fetchImpl: async () => { throw new Error('no network in this test'); },
});

function makeBridge() {
  const seen = new Set<string>();
  return {
    inboundCallbackAdapter: vi.fn().mockResolvedValue(adapter),
    claimInboundCallbackNonce: vi.fn(async (credentialId: string, nonce: string): Promise<'claimed' | 'replay' | 'unavailable'> => {
      const key = `${credentialId}:${nonce}`;
      if (seen.has(key)) return 'replay';
      seen.add(key);
      return 'claimed';
    }),
    releaseInboundCallbackNonce: vi.fn(async (credentialId: string, nonce: string) => { seen.delete(`${credentialId}:${nonce}`); }),
    handleCarrierStatus: vi.fn().mockResolvedValue(undefined),
  };
}

const ARRIVAL = { CallSid: CALL, AccountSid: ACCOUNT, From: '+919812345678', To: '+14155550101', Direction: 'inbound', CallStatus: 'ringing' };
const HANGUP = { CallSid: CALL, AccountSid: ACCOUNT, CallStatus: 'completed', CallDuration: '7' };

async function post(
  app: FastifyInstance,
  kind: 'answer' | 'status',
  params: Record<string, string>,
  o: { token?: string; rawQuery?: string; signedUrl?: string; authToken?: string; credentialId?: string; signature?: string } = {},
) {
  const credentialId = o.credentialId ?? CRED;
  const query = o.rawQuery ?? (o.token === undefined ? `?token=${TOKEN}` : o.token === '' ? '' : `?token=${o.token}`);
  const subject = o.signedUrl ?? `${kind === 'answer' ? STORED_ANSWER : STORED_HANGUP}${query}`;
  return app.inject({
    method: 'POST',
    url: `/api/v1/webhooks/twilio/inbound-${kind}/${credentialId}${query}`,
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'x-twilio-signature': o.signature ?? computeTwilioSignature(o.authToken ?? AUTH, subject, params),
    },
    payload: querystring.stringify(params),
  });
}

describe('Twilio inbound webhooks', () => {
  let bridge: ReturnType<typeof makeBridge>;
  let app: FastifyInstance;
  let router: { answer: ReturnType<typeof vi.fn>; ended: ReturnType<typeof vi.fn> };

  beforeEach(async () => {
    vi.clearAllMocks();
    resetInboundCallRouter();
    credentials.findInboundForCallback.mockImplementation(async (_id: string, hash: string) => ({
      credential_id: CRED, tenant_id: TENANT, provider: 'twilio', status: 'active', app_id: `AP${'6a'.repeat(16)}`,
      answer_url: STORED_ANSWER, hangup_url: STORED_HANGUP, fallback_answer_url: 'https://x/f',
      enabled_at: new Date(), previous_token_expires_at: null, linked_numbers: 1,
      token_matches: hash === hashInboundToken(TOKEN),
    }));
    router = {
      answer: vi.fn().mockResolvedValue({ kind: 'stream', callId: 'leg-1', streamUrl: STREAM, maxDurationSeconds: 1800 }),
      ended: vi.fn().mockResolvedValue({ legId: 'leg-1' }),
    };
    setInboundCallRouter(router as unknown as InboundCallRouter);
    bridge = makeBridge();
    app = Fastify();
    await app.register(webhooksRoutes, { prefix: '/api/v1/webhooks', webrtcBridge: bridge as never });
    await app.ready();
  });

  describe('answer', () => {
    it('a verified arriving call is handed to the router and answered with our stream (no recording in the TwiML)', async () => {
      const res = await post(app, 'answer', ARRIVAL);
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toMatch(/text\/xml/);
      expect(res.body).toContain('<Connect><Stream');
      expect(res.body).toContain(STREAM);
      expect(res.body).not.toContain('<Recording');
      expect(router.answer).toHaveBeenCalledWith({
        credentialId: CRED, tenantId: TENANT, provider: 'twilio', credentialStatus: 'active',
        carrierCallId: CALL, fromE164: '+919812345678', toE164: '+14155550101', callerIdVerification: 'unknown',
      }, { signal: expect.any(AbortSignal) });
      expect(bridge.inboundCallbackAdapter).toHaveBeenCalledWith(CRED, TENANT, 'twilio');
      // The answer is not replay-keyed (TW9): a repeat is answered again.
      expect(bridge.claimInboundCallbackNonce).not.toHaveBeenCalled();
    });

    it('hands the router Twilio\'s word on the caller\'s number (StirVerstat, SEC94)', async () => {
      await post(app, 'answer', { ...ARRIVAL, StirVerstat: 'TN-Validation-Passed-A' });
      await post(app, 'answer', { ...ARRIVAL, StirVerstat: 'TN-Validation-Failed-B' });
      expect(router.answer.mock.calls.map((c) => (c[0] as { callerIdVerification: string }).callerIdVerification))
        .toEqual(['verified', 'unverified']);
    });

    it('a repeated answer callback (same signature) is answered again: refusing it would hang up a live caller', async () => {
      expect((await post(app, 'answer', ARRIVAL)).body).toContain('<Stream');
      expect((await post(app, 'answer', ARRIVAL)).body).toContain('<Stream');
      expect(router.answer).toHaveBeenCalledTimes(2);
    });

    it('verifies over the STORED url (+ the query), never env\'s base or the path it arrived on', async () => {
      const envSigned = `https://env-host.example.com/api/v1/webhooks/twilio/inbound-answer/${CRED}?token=${TOKEN}`;
      expect((await post(app, 'answer', ARRIVAL, { signedUrl: envSigned })).body).toBe(TWILIO_HANGUP_TWIML);
      // The stored URL WITHOUT the query is not the subject either.
      expect((await post(app, 'answer', ARRIVAL, { signedUrl: STORED_ANSWER })).body).toBe(TWILIO_HANGUP_TWIML);
      expect(router.answer).not.toHaveBeenCalled();
    });

    it('a signature by another account\'s token, none, a wrong or missing purpose token, an unknown credential: hangup, nothing routed', async () => {
      expect((await post(app, 'answer', ARRIVAL, { authToken: 'e7'.repeat(16) })).body).toBe(TWILIO_HANGUP_TWIML);
      expect((await post(app, 'answer', ARRIVAL, { signature: '' })).body).toBe(TWILIO_HANGUP_TWIML);
      expect((await post(app, 'answer', ARRIVAL, { token: 'wrong' })).body).toBe(TWILIO_HANGUP_TWIML);
      expect((await post(app, 'answer', ARRIVAL, { token: '' })).body).toBe(TWILIO_HANGUP_TWIML);
      expect((await post(app, 'answer', ARRIVAL, { credentialId: 'not-a-uuid' })).body).toBe(TWILIO_HANGUP_TWIML);
      credentials.findInboundForCallback.mockResolvedValueOnce(null);
      expect((await post(app, 'answer', ARRIVAL)).body).toBe(TWILIO_HANGUP_TWIML);
      credentials.findInboundForCallback.mockResolvedValueOnce({ credential_id: CRED, tenant_id: TENANT, provider: 'twilio', status: 'active', answer_url: null, hangup_url: null, token_matches: true });
      expect((await post(app, 'answer', ARRIVAL)).body).toBe(TWILIO_HANGUP_TWIML);
      credentials.findInboundForCallback.mockResolvedValueOnce({ credential_id: CRED, tenant_id: TENANT, provider: 'twilio', status: 'active', answer_url: STORED_ANSWER, hangup_url: STORED_HANGUP, token_matches: false });
      expect((await post(app, 'answer', ARRIVAL)).body).toBe(TWILIO_HANGUP_TWIML);
      bridge.inboundCallbackAdapter.mockResolvedValueOnce(null);
      expect((await post(app, 'answer', ARRIVAL)).body).toBe(TWILIO_HANGUP_TWIML);
      expect(router.answer).not.toHaveBeenCalled();
    });

    it('a repeated purpose token (?token=a&token=b, an array) is refused like a missing one: no read, no fault, no fallback', async () => {
      // Each value alone is the right token and the request is signed over its own query: only the repeat is wrong.
      const rawQuery = `?token=${TOKEN}&token=${TOKEN}`;
      const res = await post(app, 'answer', ARRIVAL, { rawQuery, signedUrl: `${STORED_ANSWER}${rawQuery}` });
      expect(res.body).toBe(TWILIO_HANGUP_TWIML);
      expect(credentials.findInboundForCallback).not.toHaveBeenCalled();
      expect(router.answer).not.toHaveBeenCalled();
      expect(vi.mocked(trackInboundAnswer).mock.calls.map((c) => c[0])).toEqual(['refused']);
      expect(log.error).not.toHaveBeenCalled();
    });

    it('a credential of another carrier is not Twilio\'s to answer for (its token and stored URL notwithstanding)', async () => {
      credentials.findInboundForCallback.mockResolvedValueOnce({
        credential_id: CRED, tenant_id: TENANT, provider: 'plivo', status: 'active', answer_url: STORED_ANSWER, hangup_url: STORED_HANGUP, token_matches: true,
      });
      expect((await post(app, 'answer', ARRIVAL)).body).toBe(TWILIO_HANGUP_TWIML);
      expect(bridge.inboundCallbackAdapter).not.toHaveBeenCalled();
      expect(router.answer).not.toHaveBeenCalled();
    });

    it('a callback naming another account is refused, though signed with this one\'s token', async () => {
      expect((await post(app, 'answer', { ...ARRIVAL, AccountSid: OTHER_ACCOUNT })).body).toBe(TWILIO_HANGUP_TWIML);
      expect(router.answer).not.toHaveBeenCalled();
    });

    it('an answer that is not an arriving call (an outbound one, no To, no CallSid) is hung up', async () => {
      expect((await post(app, 'answer', { ...ARRIVAL, Direction: 'outbound-api' })).body).toBe(TWILIO_HANGUP_TWIML);
      expect((await post(app, 'answer', { ...ARRIVAL, To: 'client:alice' })).body).toBe(TWILIO_HANGUP_TWIML);
      expect((await post(app, 'answer', { ...ARRIVAL, CallSid: 'not-a-call' })).body).toBe(TWILIO_HANGUP_TWIML);
      expect(router.answer).not.toHaveBeenCalled();
    });

    it('a withheld caller is routed with no number', async () => {
      await post(app, 'answer', { ...ARRIVAL, From: 'anonymous' });
      expect(router.answer).toHaveBeenCalledWith(expect.objectContaining({ fromE164: null }), expect.anything());
    });

    it('renders each decision: the three spoken messages, hangup, fallback', async () => {
      router.answer.mockResolvedValueOnce({ kind: 'spoken', message: 'closed' });
      expect((await post(app, 'answer', ARRIVAL)).body).toBe(TWILIO_INBOUND_SPOKEN_TWIML.closed);
      router.answer.mockResolvedValueOnce({ kind: 'spoken', message: 'callback' });
      expect((await post(app, 'answer', ARRIVAL)).body).toBe(TWILIO_INBOUND_SPOKEN_TWIML.callback);
      router.answer.mockResolvedValueOnce({ kind: 'spoken', message: 'busy' });
      expect((await post(app, 'answer', ARRIVAL)).body).toBe(TWILIO_INBOUND_SPOKEN_TWIML.busy);
      router.answer.mockResolvedValueOnce({ kind: 'hangup' });
      expect((await post(app, 'answer', ARRIVAL)).body).toBe(TWILIO_HANGUP_TWIML);
      router.answer.mockResolvedValueOnce({ kind: 'fallback' });
      expect((await post(app, 'answer', ARRIVAL)).body).toBe(TWILIO_INBOUND_FALLBACK_TWIML);
    });

    it('passes a disabled credential\'s status on (it still verifies)', async () => {
      credentials.findInboundForCallback.mockResolvedValueOnce({
        credential_id: CRED, tenant_id: TENANT, provider: 'twilio', status: 'disabled', answer_url: STORED_ANSWER, hangup_url: STORED_HANGUP, token_matches: true,
      });
      await post(app, 'answer', ARRIVAL);
      expect(router.answer).toHaveBeenCalledWith(expect.objectContaining({ credentialStatus: 'disabled' }), expect.anything());
    });

    it('a credential that could not be READ (the lookup throws) is a fault: the fallback message, not a refusal`s hangup', async () => {
      bridge.inboundCallbackAdapter.mockRejectedValueOnce(new Error('connection terminated'));
      const res = await post(app, 'answer', ARRIVAL);
      expect(res.statusCode).toBe(200);
      expect(res.body).toBe(TWILIO_INBOUND_FALLBACK_TWIML);
      expect(router.answer).not.toHaveBeenCalled();
      expect(vi.mocked(trackInboundAnswer).mock.calls.map((c) => c[0])).toEqual(['fallback']);
    });

    it('a router fault is the fallback message', async () => {
      router.answer.mockRejectedValueOnce(new Error('pool gone'));
      expect((await post(app, 'answer', ARRIVAL)).body).toBe(TWILIO_INBOUND_FALLBACK_TWIML);
      expect((await post(app, 'answer', ARRIVAL)).body).toContain('<Stream');
    });

    it('past its budget the caller hears the fallback message, and the router is told (its signal aborts)', async () => {
      const slow = Fastify();
      const { registerTwilioInboundWebhookRoutes } = await import('../../../../src/api/routes/webhooks/twilio-inbound.js');
      await slow.register(async (scope) => {
        scope.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_r, body, done) => done(null, querystring.parse(body as string)));
        registerTwilioInboundWebhookRoutes(scope, { webrtcBridge: bridge as never, budgetMs: 20 });
      }, { prefix: '/api/v1/webhooks' });
      let signal: AbortSignal | undefined;
      router.answer.mockImplementationOnce((_arrival, opts) => {
        signal = opts?.signal;
        return new Promise((resolve) => setTimeout(() => resolve({ kind: 'hangup' }), 200));
      });
      expect((await post(slow, 'answer', ARRIVAL)).body).toBe(TWILIO_INBOUND_FALLBACK_TWIML);
      expect(signal?.aborted).toBe(true);
      await slow.close();
    });

    it('with no router registered (agency not started), the fallback message', async () => {
      resetInboundCallRouter();
      expect((await post(app, 'answer', ARRIVAL)).body).toBe(TWILIO_INBOUND_FALLBACK_TWIML);
    });

    it('with no bridge (voice not started), the fallback message', async () => {
      const bare = Fastify();
      await bare.register(webhooksRoutes, { prefix: '/api/v1/webhooks', webrtcBridge: null as never });
      expect((await post(bare, 'answer', ARRIVAL)).body).toBe(TWILIO_INBOUND_FALLBACK_TWIML);
      await bare.close();
    });
  });

  describe('status', () => {
    it('a verified terminal status goes to the router first, then the bridge is told the carrier ended the leg', async () => {
      const res = await post(app, 'status', HANGUP);
      expect(res.statusCode).toBe(200);
      expect(router.ended).toHaveBeenCalledWith({
        credentialId: CRED, tenantId: TENANT, provider: 'twilio', carrierCallId: CALL, callStatus: 'completed', hangupSource: '',
        durationSeconds: 7,
      });
      expect(bridge.handleCarrierStatus).toHaveBeenCalledWith('leg-1', expect.objectContaining({
        eventType: 'hangup', callId: 'leg-1', providerCallId: CALL, provider: 'twilio', direction: 'inbound',
      }), 'twilio');
      expect(router.ended.mock.invocationCallOrder[0]!).toBeLessThan(bridge.handleCarrierStatus.mock.invocationCallOrder[0]!);
    });

    it('signed over the stored STATUS url; the answer url does not verify it', async () => {
      const res = await post(app, 'status', HANGUP, { signedUrl: `${STORED_ANSWER}?token=${TOKEN}` });
      expect(res.statusCode).toBe(403);
      expect(router.ended).not.toHaveBeenCalled();
    });

    it('a wrong signature or purpose token is 403', async () => {
      expect((await post(app, 'status', HANGUP, { authToken: 'e7'.repeat(16) })).statusCode).toBe(403);
      expect((await post(app, 'status', HANGUP, { token: 'wrong' })).statusCode).toBe(403);
      expect(router.ended).not.toHaveBeenCalled();
    });

    it('a repeated purpose token (an array) is a 403 like a missing one: no read, no fault logged', async () => {
      const rawQuery = `?token=${TOKEN}&token=${TOKEN}`;
      expect((await post(app, 'status', HANGUP, { rawQuery, signedUrl: `${STORED_HANGUP}${rawQuery}` })).statusCode).toBe(403);
      expect(credentials.findInboundForCallback).not.toHaveBeenCalled();
      expect(router.ended).not.toHaveBeenCalled();
      expect(log.error).not.toHaveBeenCalled();
    });

    it('a status callback naming another account is refused 403, though signed with this one\'s token', async () => {
      expect((await post(app, 'status', { ...HANGUP, AccountSid: OTHER_ACCOUNT })).statusCode).toBe(403);
      expect(router.ended).not.toHaveBeenCalled();
      expect(bridge.claimInboundCallbackNonce).not.toHaveBeenCalled();
      expect(bridge.handleCarrierStatus).not.toHaveBeenCalled();
      // The same callback naming this account is taken.
      expect((await post(app, 'status', HANGUP)).statusCode).toBe(200);
    });

    it('a status replayed (the same signature) is refused 403: the signature\'s SHA-256 is its key (TW9)', async () => {
      expect((await post(app, 'status', HANGUP)).statusCode).toBe(200);
      expect((await post(app, 'status', HANGUP)).statusCode).toBe(403);
      expect(router.ended).toHaveBeenCalledTimes(1);
      const signature = computeTwilioSignature(AUTH, `${STORED_HANGUP}?token=${TOKEN}`, HANGUP);
      expect(bridge.claimInboundCallbackNonce).toHaveBeenCalledWith(CRED, twilioInboundReplayKey(signature));
      // A different status of the same call is a different signature: taken.
      expect((await post(app, 'status', { ...HANGUP, CallDuration: '8' })).statusCode).toBe(200);
    });

    it('a call with no leg tells the bridge nothing; a non-terminal status is acknowledged and ignored', async () => {
      router.ended.mockResolvedValueOnce({ legId: null });
      expect((await post(app, 'status', HANGUP)).statusCode).toBe(200);
      expect(bridge.handleCarrierStatus).not.toHaveBeenCalled();
      expect((await post(app, 'status', { ...HANGUP, CallStatus: 'in-progress' })).statusCode).toBe(200);
      expect(router.ended).toHaveBeenCalledTimes(1);
    });

    it('a fault is 503 with the key given back, so Twilio\'s retry passes', async () => {
      router.ended.mockRejectedValueOnce(new Error('db down'));
      expect((await post(app, 'status', HANGUP)).statusCode).toBe(503);
      expect(bridge.releaseInboundCallbackNonce).toHaveBeenCalledTimes(1);
      expect((await post(app, 'status', HANGUP)).statusCode).toBe(200);
    });

    it('a credential that could not be READ (the lookup throws) is a 503, nothing claimed: Twilio`s retry is processed', async () => {
      bridge.inboundCallbackAdapter.mockRejectedValueOnce(new Error('connection terminated'));
      expect((await post(app, 'status', HANGUP)).statusCode).toBe(503);
      expect(bridge.claimInboundCallbackNonce).not.toHaveBeenCalled();
      expect(router.ended).not.toHaveBeenCalled();
      expect((await post(app, 'status', HANGUP)).statusCode).toBe(200);
      expect(router.ended).toHaveBeenCalledTimes(1);
    });

    it('a credential that cannot serve (the lookup answers null) is a 403, never retried', async () => {
      bridge.inboundCallbackAdapter.mockResolvedValueOnce(null);
      expect((await post(app, 'status', HANGUP)).statusCode).toBe(403);
      expect(bridge.claimInboundCallbackNonce).not.toHaveBeenCalled();
      expect(router.ended).not.toHaveBeenCalled();
    });

    it('the replay guard cannot be asked (Redis down): fails OPEN, the hangup and its duration processed once (TW32)', async () => {
      bridge.claimInboundCallbackNonce.mockResolvedValueOnce('unavailable');
      expect((await post(app, 'status', HANGUP)).statusCode).toBe(200);
      expect(router.ended).toHaveBeenCalledTimes(1);
      expect(router.ended).toHaveBeenCalledWith(expect.objectContaining({ carrierCallId: HANGUP.CallSid, durationSeconds: Number(HANGUP.CallDuration) }));
      expect(bridge.handleCarrierStatus).toHaveBeenCalledTimes(1);
      expect(bridge.releaseInboundCallbackNonce).not.toHaveBeenCalled();
    });

    it('fails open still refuses a bad signature, and a fault with nothing claimed gives nothing back', async () => {
      bridge.claimInboundCallbackNonce.mockResolvedValue('unavailable');
      expect((await post(app, 'status', HANGUP, { authToken: 'e7'.repeat(16) })).statusCode).toBe(403);
      expect(router.ended).not.toHaveBeenCalled();
      router.ended.mockRejectedValueOnce(new Error('db down'));
      expect((await post(app, 'status', HANGUP)).statusCode).toBe(503);
      expect(bridge.releaseInboundCallbackNonce).not.toHaveBeenCalled();
    });

    it('the answer callback is untouched by the replay guard either way', async () => {
      bridge.claimInboundCallbackNonce.mockResolvedValue('unavailable');
      await post(app, 'answer', ARRIVAL);
      expect(bridge.claimInboundCallbackNonce).not.toHaveBeenCalled();
    });
  });

  it('the fallback URL is fixed TwiML for anyone: no token, no signature, no read', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/webhooks/twilio/inbound-fallback', payload: '' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/xml/);
    expect(res.body).toBe(TWILIO_INBOUND_FALLBACK_TWIML);
    expect(credentials.findInboundForCallback).not.toHaveBeenCalled();
    expect(router.answer).not.toHaveBeenCalled();
  });
});
