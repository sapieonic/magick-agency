// The Twilio adapter against the mock Twilio carrier (`test/mocks/twilio`), written from Twilio's
// public documentation rather than from the adapter: a dial the mock accepts field by field, a
// hangup of a ringing call that ends it `canceled`, a repeated hangup (21220, already gone), a
// live hangup, the on-demand recording and the URL we build for it (and the call's recording
// list naming it), the call status read, the injected faults, and the callbacks the mock signs, verified and read by the adapter.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

vi.mock('@magick-agency/observability/metrics/voice', () => ({ trackCarrierDialRefusal: vi.fn() }));

import {
  DEFAULT_TWILIO_SETTINGS,
  TwilioAdapter,
  TWILIO_HANGUP_TWIML,
  withTwilioCallbackRetries,
} from '../../../../src/telephony/twilio/twilio.adapter.js';
import { Secret } from '../../../../src/telephony/credentials/secret.js';
import { InMemoryDialRateLimiter } from '../../../../src/telephony/dial-rate.js';
import {
  CarrierAuthRejectedError,
  CarrierDialNotSentError,
  CarrierDialOutcomeUnknownError,
  CarrierDialRefusedError,
  CarrierRateLimitedError,
  carrierDialRefusalStatus,
} from '../../../../src/telephony/carrier-errors.js';
import { normalizeTwilioCallback, twilioCallEvent, type TwilioCallbackKind } from '../../../../src/telephony/twilio/twilio.webhook.js';
import { twilioLifecycle } from '../../../../src/telephony/twilio/twilio.media.js';
import { MockTwilioCarrier, type CallbackResult, type TwilioCall, type TwilioCallScript } from '../../../mocks/twilio/index.js';
import type { OutboundCallRequest } from '../../../../src/telephony/types.js';

const BASE = 'https://hooks.example.com/api/v1/webhooks/twilio';
const CALL_ID = 'c0ffee00-0000-4000-8000-0000000000aa';

// Our side of the callbacks: answers the answer URL with `answerTwiml`, anything else 200.
let answerTwiml = TWILIO_HANGUP_TWIML;
const receiver = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    if ((req.url ?? '').includes('/webrtc-answer/')) {
      res.writeHead(200, { 'content-type': 'application/xml' });
      res.end(answerTwiml);
      return;
    }
    res.writeHead(200);
    res.end();
  });
});
let receiverOrigin = '';

let scripts: Array<TwilioCallScript | null> = [];
const carrier = new MockTwilioCarrier({
  targetOrigin: () => receiverOrigin,
  scriptFor: () => scripts.shift() ?? null,
});

beforeAll(async () => {
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', () => resolve()));
  receiverOrigin = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;
  await carrier.start();
});
afterAll(async () => {
  await carrier.stop();
  await new Promise<void>((resolve) => receiver.close(() => resolve()));
});
afterEach(async () => {
  await carrier.settled();
  carrier.reset();
  scripts = [];
  answerTwiml = TWILIO_HANGUP_TWIML;
});

function adapter(over: Partial<ConstructorParameters<typeof TwilioAdapter>[0]> = {}): TwilioAdapter {
  return new TwilioAdapter({
    ...DEFAULT_TWILIO_SETTINGS,
    webhookBaseUrl: BASE,
    accountMode: 'tenant',
    accountSid: carrier.accountSid,
    authToken: new Secret(carrier.authToken),
    fetchImpl: carrier.fetch,
    rateLimiter: new InMemoryDialRateLimiter(),
    callsPerSecond: 100,
    ...over,
  });
}

const dial = (over: Partial<OutboundCallRequest> = {}): OutboundCallRequest => ({
  callId: CALL_ID,
  to: '+919812345678',
  from: '+14155550100',
  webhookUrl: `${BASE}/webrtc-answer/${CALL_ID}?token=answer-tok`,
  statusCallbackUrl: `${BASE}/webrtc-status/${CALL_ID}?token=status-tok`,
  maxDuration: 3600,
  ...over,
});

async function until(what: string, ok: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!ok()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** A callback the mock posted, verified with the adapter and read as the bridge would. */
function readCallback(a: TwilioAdapter, cb: CallbackResult, kind: TwilioCallbackKind) {
  expect(cb.error, cb.error).toBeUndefined();
  const verified = a.verifyCarrierRequest({
    // What the server is posted: the URL less its fragment (the connection overrides, never sent).
    method: 'POST', url: cb.signedUrl, params: cb.params,
    headers: cb.signature === null ? {} : { 'x-twilio-signature': cb.signature },
  });
  const n = normalizeTwilioCallback(kind, cb.params);
  return { verified, n, event: twilioCallEvent(n, CALL_ID) };
}

const callOf = (sid: string): TwilioCall => {
  const c = carrier.callBySid(sid);
  if (!c) throw new Error(`no call ${sid}`);
  return c;
};

describe('a dial against the mock carrier', () => {
  it('is accepted as Twilio reads it, and answers the Call SID', async () => {
    const res = await adapter().initiateCall(dial());
    const call = callOf(res.providerCallId);
    expect(call.accountSid).toBe(carrier.accountSid);
    expect(call.request).toMatchObject({
      To: '+919812345678', From: '+14155550100', Url: dial().webhookUrl, Method: 'POST',
      StatusCallback: withTwilioCallbackRetries(dial().statusCallbackUrl), StatusCallbackMethod: 'POST',
      StatusCallbackEvent: ['ringing', 'completed'], Timeout: DEFAULT_TWILIO_SETTINGS.ringTimeoutSeconds, TimeLimit: 3600,
    });
    expect(call.request.params).not.toHaveProperty('Twiml');
    expect(call.request.params).not.toHaveProperty('ApplicationSid');
    expect(call.request.params).not.toHaveProperty('MachineDetection');
    const [req] = carrier.requestsTo('create_call');
    expect(req).toMatchObject({ authorized: true, authUser: carrier.accountSid, status: 201 });
    expect(carrier.offHost).toEqual([]);
  });

  it.each([
    ['401', { kind: 'status', status: 401 } as const, CarrierAuthRejectedError],
    ['429', { kind: 'status', status: 429 } as const, CarrierRateLimitedError],
    ['500', { kind: 'status', status: 500 } as const, CarrierDialRefusedError],
    ['a malformed 201', { kind: 'malformed' } as const, CarrierDialOutcomeUnknownError],
  ])('a %s from the carrier', async (_name, fault, cls) => {
    carrier.injectFault('create_call', fault);
    const err = await adapter().initiateCall(dial()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(cls);
    expect(carrier.requestsTo('create_call')).toHaveLength(1);
  });

  it('a From the account does not own is refused (21210) with its status', async () => {
    const owned = new MockTwilioCarrier({ callerIds: 'owned' });
    await owned.start();
    try {
      const a = new TwilioAdapter({
        ...DEFAULT_TWILIO_SETTINGS, webhookBaseUrl: BASE, accountMode: 'tenant', accountSid: owned.accountSid,
        authToken: new Secret(owned.authToken), fetchImpl: owned.fetch, rateLimiter: new InMemoryDialRateLimiter(),
      });
      const err = await a.initiateCall(dial()).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CarrierDialRefusedError);
      expect(carrierDialRefusalStatus(err)).toBe(400);
      expect((err as Error).message).toContain('21210');
    } finally {
      await owned.stop();
    }
  });

  it('a wrong token is refused 401 by the carrier', async () => {
    const err = await adapter({ authToken: new Secret('e5'.repeat(16)) }).initiateCall(dial()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CarrierAuthRejectedError);
  });

  it('a connection reset after sending may be placed', async () => {
    carrier.injectFault('create_call', { kind: 'reset' });
    const err = await adapter().initiateCall(dial()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CarrierDialOutcomeUnknownError);
  });

  it('a request that is not for the fixed host never leaves (the transport refuses it)', async () => {
    const err = await adapter().initiateCall(dial({ to: 'sip:x@y' })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CarrierDialNotSentError);
    expect(carrier.requests).toHaveLength(0);
  });
});

describe('hanging up through the mock carrier', () => {
  it('a ringing call ends canceled; its signed callbacks verify and read as ringing then canceled', async () => {
    scripts = [{ name: 'ring', steps: [{ do: 'ring' }, { do: 'waitForEnd' }] }];
    const a = adapter();
    const { providerCallId } = await a.initiateCall(dial());
    const call = callOf(providerCallId);
    await until('ringing', () => call.status === 'ringing' && call.callbacks.length === 1);
    await a.endCall(providerCallId);
    await carrier.settled();
    expect(call.status).toBe('canceled');
    expect(call.canceledByApi).toBe(true);
    expect(call.apiUpdates).toEqual([expect.objectContaining({ asked: 'completed', was: 'ringing' })]);

    const [ringing, terminal] = call.callbacks;
    const r = readCallback(a, ringing!, 'status');
    expect(r.verified).toBe(true);
    expect(r.event?.eventType).toBe('ringing');
    const t = readCallback(a, terminal!, 'status');
    expect(t.verified).toBe(true);
    expect(t.n.callStatus).toBe('canceled');
    expect(t.event).toMatchObject({ eventType: 'hangup', providerCallId, metadata: { dispositionStatus: 'canceled' } });
    expect(twilioLifecycle.readEvent(t.event!).classify(false)).toMatchObject({ status: 'canceled', outcome: 'canceled' });
  });

  it('a second hangup of the ended call (21220) tries one cancel, then resolves as already gone', async () => {
    scripts = [{ name: 'ring', steps: [{ do: 'ring' }, { do: 'waitForEnd' }] }];
    const a = adapter();
    const { providerCallId } = await a.initiateCall(dial());
    const call = callOf(providerCallId);
    await until('ringing', () => call.status === 'ringing');
    await a.endCall(providerCallId);
    await carrier.settled();
    await expect(a.endCall(providerCallId)).resolves.toBeUndefined();
    const updates = carrier.requestsTo('update_call');
    expect(updates.map((u) => [u.body['Status'], u.status])).toEqual([['completed', 200], ['completed', 400], ['canceled', 400]]);
  });

  it('a call still in the queue ends at once; an unknown call (404) resolves', async () => {
    const a = adapter();
    const { providerCallId } = await a.initiateCall(dial());
    await a.endCall(providerCallId);
    expect(callOf(providerCallId).status).toBe('canceled');
    await expect(a.endCall(`CA${'77'.repeat(16)}`)).resolves.toBeUndefined();
    expect(carrier.requestsTo('update_call').map((u) => u.status)).toEqual([200, 404]);
  });

  it('another account cannot hang the call up: the carrier answers 404 for it', async () => {
    const other = carrier.addAccount({});
    const a = adapter();
    const { providerCallId } = await a.initiateCall(dial());
    const b = adapter({ accountSid: other.sid, authToken: new Secret(other.authToken) });
    await b.endCall(providerCallId);
    expect(callOf(providerCallId).ended).toBe(false);
    await a.endCall(providerCallId);
  });

  it('a 401 on hangup throws auth rejected; a 5xx throws', async () => {
    const a = adapter();
    const { providerCallId } = await a.initiateCall(dial());
    carrier.injectFault('update_call', { kind: 'status', status: 401 });
    await expect(a.endCall(providerCallId)).rejects.toBeInstanceOf(CarrierAuthRejectedError);
    carrier.injectFault('update_call', { kind: 'status', status: 503 });
    await expect(a.endCall(providerCallId)).rejects.toThrow(/HTTP 503/);
    await a.endCall(providerCallId);
  });
});

describe('a live call through the mock carrier', () => {
  it('answers, records on demand, hangs up live, and builds a recording URL the carrier serves', async () => {
    // A TwiML that keeps the call up (the stream is never connected in this test).
    answerTwiml = adapter().generateAnswerResponse(CALL_ID, 'wss://hooks.example.com/api/v1/webrtc-call/c/pstn-stream/tok');
    scripts = [{ name: 'live', steps: [{ do: 'ring' }, { do: 'answer' }, { do: 'waitForEnd' }] }];
    const a = adapter();
    const { providerCallId } = await a.initiateCall(dial());
    const call = callOf(providerCallId);
    await until('answered', () => call.status === 'in-progress' && call.verbs.includes('Connect/Stream'));
    expect(await a.getCallStatus(providerCallId)).toMatchObject({ status: 'in-progress' });

    const answerCb = call.callbacks.find((c) => c.to === 'answer')!;
    const ans = readCallback(a, answerCb, 'answer');
    expect(ans.verified).toBe(true);
    expect(ans.event?.eventType).toBe('answer');

    const { recordingId } = await a.startRecording(providerCallId, { callbackUrl: `${BASE}/recording-status/${CALL_ID}?token=r` } as never);
    expect(recordingId).toMatch(/^RE[0-9a-f]{32}$/);
    expect(carrier.recordings.get(recordingId!)?.asked).toMatchObject({ RecordingChannels: 'mono', RecordingStatusCallbackEvent: 'completed' });

    await a.endCall(providerCallId);
    await carrier.settled();
    expect(call.status).toBe('completed');
    expect(call.hungUpByApi).toBe(true);
    expect(await a.getCallStatus(providerCallId)).toMatchObject({ status: 'completed' });

    const terminal = readCallback(a, call.callbacks.find((c) => c.to === 'status' && c.what === 'completed')!, 'status');
    expect(terminal.verified).toBe(true);
    expect(twilioLifecycle.readEvent(terminal.event!).classify(true)).toMatchObject({ status: 'completed', outcome: 'remote_hangup' });

    const recCb = call.callbacks.find((c) => c.to === 'recording')!;
    const rec = readCallback(a, recCb, 'recording');
    expect(rec.verified).toBe(true);
    const url = a.recordingUrlFromCallback(rec.n);
    expect(url).toBe(carrier.apiUrl(`/Recordings/${recordingId}.mp3`));
    // The URL we built is one the carrier serves the recording at, with the account's Basic auth.
    const media = await carrier.fetch(url!, { headers: { Authorization: carrier.basicAuth() } });
    expect(media.status).toBe(200);
    expect(media.headers.get('content-type')).toBe('audio/mpeg');
    // The call's recording list (`GET …/Calls/{sid}/Recordings.json`) names the same recording,
    // and the lookup builds the same URL; a call with none, or another account's, lists nothing.
    expect(await a.getRecordingUrl(providerCallId)).toBe(url);
    expect(carrier.requests.at(-1)).toMatchObject({ route: 'list_call_recordings', status: 200 });
    expect(await a.getRecordingUrl(`CA${'0e'.repeat(16)}`)).toBeNull();
    expect(carrier.requests.at(-1)).toMatchObject({ route: 'list_call_recordings', status: 200 });
  });

  it('a busy callee: the signed busy callback reads busy', async () => {
    scripts = [{ name: 'busy', steps: [{ do: 'ring' }, { do: 'hangup', status: 'busy' }] }];
    const a = adapter();
    const { providerCallId } = await a.initiateCall(dial());
    const call = callOf(providerCallId);
    await call.done;
    await carrier.settled();
    const t = readCallback(a, call.callbacks.at(-1)!, 'status');
    expect(t.verified).toBe(true);
    expect(t.n).toMatchObject({ callStatus: 'busy', sipResponseCode: '486' });
    expect(t.event?.metadata).toMatchObject({ dispositionStatus: 'busy' });
  });

  it('a callback signed with another token, or with none, does not verify', async () => {
    scripts = [{ name: 'forged', steps: [{ do: 'ring', sign: { token: 'e5'.repeat(16) } }, { do: 'hangup', status: 'no-answer', sign: 'none' }] }];
    const a = adapter();
    const { providerCallId } = await a.initiateCall(dial());
    const call = callOf(providerCallId);
    await call.done;
    await carrier.settled();
    expect(call.callbacks).toHaveLength(2);
    for (const cb of call.callbacks) expect(readCallback(a, cb, 'status').verified).toBe(false);
  });
});
