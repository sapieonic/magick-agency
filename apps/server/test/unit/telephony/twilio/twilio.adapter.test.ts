// The Twilio adapter against a fake `fetch` (docs/twilio.md §2.3–§2.8): what each REST call sends
// (the fixed host, Basic auth, no redirects, a timeout, the form field by field), how each
// answer is read (every row of §2.6), the refusals made before anything is sent, the hangup's
// id guard and its "already gone" answers, the call status read, the on-demand recording, the
// answer TwiML, the unconfigured service account, and the two account modes.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const logs = vi.hoisted(() => ({ lines: [] as unknown[] }));
vi.mock('@magick-agency/observability', () => {
  const record = (...args: unknown[]) => { logs.lines.push(args); };
  return {
    createChildLogger: () => ({ info: record, warn: record, error: record, debug: record }),
    logger: { info: record, warn: record, error: record, debug: record },
  };
});
const refusals = vi.hoisted(() => ({ track: vi.fn() }));
vi.mock('@magick-agency/observability/metrics/voice', () => ({ trackCarrierDialRefusal: refusals.track }));

import {
  createTwilioAdapter,
  createTwilioServiceAdapter,
  DEFAULT_TWILIO_SETTINGS,
  readTwilioError,
  renderTwilioAnswerTwiml,
  setTwilioTransportForTests,
  TwilioAdapter,
  TwilioApiError,
  TWILIO_CALLBACK_RETRY_OVERRIDES,
  TWILIO_HANGUP_TWIML,
  twilioNumber,
  twilioStatusFailure,
  withTwilioCallbackRetries,
  xmlEscape,
  type TwilioFetch,
} from '../../../../src/telephony/twilio/twilio.adapter.js';
import { computeTwilioSignature } from '../../../../src/telephony/twilio/twilio-signature.js';
import { normalizeTwilioCallback } from '../../../../src/telephony/twilio/twilio.webhook.js';
import { Secret } from '../../../../src/telephony/credentials/secret.js';
import { InMemoryDialRateLimiter, type DialRateLimiter } from '../../../../src/telephony/dial-rate.js';
import {
  clearTwilioAccountOwnersForTests,
  knownTwilioAccountOwner,
  rememberTwilioAccountOwner,
} from '../../../../src/telephony/twilio/twilio-account-owner.js';
import {
  CarrierAuthRejectedError,
  CarrierDialAbortedError,
  CarrierDialNotSentError,
  CarrierDialOutcomeUnknownError,
  CarrierDialRefusedError,
  CarrierRateLimitedError,
  CarrierRequestTimeoutError,
  carrierDialNotSentReason,
  carrierDialRefusalStatus,
  isDialOutcomeUnknown,
} from '../../../../src/telephony/carrier-errors.js';
import type { OutboundCallRequest } from '../../../../src/telephony/types.js';
import type { AppConfig } from '../../../../src/config/index.js';
import type { ResolvedCredential } from '../../../../src/telephony/credentials/credential-service.js';

const ACCOUNT_SID = `AC${'0f'.repeat(16)}`;
const OTHER_SID = `AC${'9a'.repeat(16)}`;
const TOKEN = 'c3'.repeat(16);
const OLD_TOKEN = 'd4'.repeat(16);
const CALL_SID = `CA${'1e'.repeat(16)}`;
const RECORDING_SID = `RE${'2d'.repeat(16)}`;
const BASE = 'https://srv.example.com/api/v1/webhooks/twilio';
const CALL_ID = 'c0ffee00-0000-4000-8000-000000000001';
const ROOT = `https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT_SID}`;

interface Sent { url: string; init: RequestInit }

function fakeFetch(responses: Array<{ status: number; body?: string } | Error>) {
  const sent: Sent[] = [];
  const impl: TwilioFetch = vi.fn(async (url: string, init: RequestInit) => {
    sent.push({ url, init });
    const r = responses.shift();
    if (!r) throw new Error('no scripted response');
    if (r instanceof Error) throw r;
    return { status: r.status, text: async () => r.body ?? '' };
  });
  return { impl, sent };
}

function adapter(fetchImpl: TwilioFetch, over: Partial<ConstructorParameters<typeof TwilioAdapter>[0]> = {}) {
  return new TwilioAdapter({
    ...DEFAULT_TWILIO_SETTINGS,
    webhookBaseUrl: BASE,
    accountMode: 'tenant',
    accountSid: ACCOUNT_SID,
    authToken: new Secret(TOKEN),
    fetchImpl,
    rateLimiter: new InMemoryDialRateLimiter(),
    sleep: async () => undefined,
    ...over,
  });
}

const dial = (over: Partial<OutboundCallRequest> = {}): OutboundCallRequest => ({
  callId: CALL_ID,
  to: '+91 98123-45678',
  from: '+14155550100',
  webhookUrl: `${BASE}/webrtc-answer/${CALL_ID}/answer-tok`,
  statusCallbackUrl: `${BASE}/webrtc-status/${CALL_ID}/status-tok`,
  maxDuration: 3600,
  ...over,
});

const created = { status: 201, body: JSON.stringify({ sid: CALL_SID, status: 'queued', account_sid: ACCOUNT_SID }) };
const twilioErr = (status: number, code: number, message = 'nope') => ({ status, body: JSON.stringify({ code, message, status }) });
const timeout = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
const connectRefused = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
const socketReset = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });

const formOf = (s: Sent) => new URLSearchParams(String(s.init.body));
const authOf = (s: Sent) => (s.init.headers as Record<string, string>)['Authorization'];
const basic = (sid: string, token: string) => `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`;

beforeEach(() => {
  logs.lines.length = 0;
  refusals.track.mockReset();
  // Both test accounts are main accounts, known: a dial asks Twilio nothing but the create-call.
  // The gate's tests below forget them to drive the owner lookup.
  clearTwilioAccountOwnersForTests();
  rememberTwilioAccountOwner(ACCOUNT_SID, ACCOUNT_SID);
  rememberTwilioAccountOwner(OTHER_SID, OTHER_SID);
});

describe('twilioNumber', () => {
  it.each([
    ['+919812345678', '+919812345678'],
    ['+91 98123-45678', '+919812345678'],
    ['(+1) 415.555.0100', '+14155550100'],
    ['14155550100', '+14155550100'],
  ])('%s → %s', (raw, want) => {
    expect(twilioNumber(raw, 'To')).toBe(want);
  });

  it.each(['sip:alice@example.com', 'client:alice', '+0919812345678', '12345', '+9198123456781234567', '', 'abc'])('refuses %j before sending', (raw) => {
    const err = (() => { try { twilioNumber(raw, 'To'); return null; } catch (e) { return e; } })();
    expect(err).toBeInstanceOf(CarrierDialNotSentError);
    expect(carrierDialNotSentReason(err)).toBe('destination');
  });

  it('a bad From is the campaign configuration, not the destination', () => {
    const err = (() => { try { twilioNumber('abc', 'From'); return null; } catch (e) { return e; } })();
    expect(carrierDialNotSentReason(err)).toBe('configuration');
  });
});

describe('TwilioAdapter.initiateCall', () => {
  it('POSTs the create-call to the fixed host with Basic auth, no redirects and a timeout, and returns the Call SID', async () => {
    const f = fakeFetch([created]);
    const res = await adapter(f.impl).initiateCall(dial());
    expect(res).toEqual({ providerCallId: CALL_SID });
    expect(f.sent).toHaveLength(1);
    const s = f.sent[0]!;
    expect(s.url).toBe(`${ROOT}/Calls.json`);
    expect(s.init.method).toBe('POST');
    expect(s.init.redirect).toBe('error');
    expect(s.init.signal).toBeInstanceOf(AbortSignal);
    expect(authOf(s)).toBe(basic(ACCOUNT_SID, TOKEN));
    expect((s.init.headers as Record<string, string>)['Content-Type']).toBe('application/x-www-form-urlencoded');
    expect(refusals.track).not.toHaveBeenCalled();
  });

  it('sends the body field by field (TW7): no Twiml, no ApplicationSid, no AMD', async () => {
    const f = fakeFetch([created]);
    await adapter(f.impl, { ringTimeoutSeconds: 40 }).initiateCall(dial({ maxDuration: 1800.7 }));
    const form = formOf(f.sent[0]!);
    expect([...form.entries()]).toEqual([
      ['To', '+919812345678'],
      ['From', '+14155550100'],
      ['Url', `${BASE}/webrtc-answer/${CALL_ID}/answer-tok`],
      ['Method', 'POST'],
      // Retried by Twilio on a 5xx: the connection overrides in the fragment (TW9).
      ['StatusCallback', `${BASE}/webrtc-status/${CALL_ID}/status-tok#rc=2&rp=ct,5xx`],
      ['StatusCallbackMethod', 'POST'],
      ['StatusCallbackEvent', 'ringing'],
      ['StatusCallbackEvent', 'completed'],
      ['Timeout', '40'],
      ['TimeLimit', '1800'],
    ]);
  });

  it('asks for synchronous answering-machine detection only on a dial that asks (TW11 amended)', async () => {
    const f = fakeFetch([created, created]);
    const a = adapter(f.impl);
    await a.initiateCall(dial({ machineDetection: true }));
    await a.initiateCall(dial({ machineDetection: false }));
    const asked = formOf(f.sent[0]!);
    // `Enable` (a verdict at once), four seconds at most; `AsyncAmd` left out (false), so Twilio
    // holds the answer callback until its verdict.
    expect(asked.get('MachineDetection')).toBe('Enable');
    expect(asked.get('MachineDetectionTimeout')).toBe('4');
    expect(asked.has('AsyncAmd')).toBe(false);
    expect(asked.has('AsyncAmdStatusCallback')).toBe(false);
    const plain = formOf(f.sent[1]!);
    expect([...plain.keys()].filter((k) => k.startsWith('MachineDetection') || k.startsWith('AsyncAmd'))).toEqual([]);
  });

  describe('refused before anything is sent (counted not_sent)', () => {
    it.each([
      ['a bad To', { to: 'sip:x@y' }, 'destination'],
      ['a bad From', { from: 'nope' }, 'configuration'],
      ['an answer URL off our base', { webhookUrl: 'https://evil.example/api/v1/webhooks/twilio/a' }, 'configuration'],
      ['an http answer URL', { webhookUrl: 'http://srv.example.com/api/v1/webhooks/twilio/a' }, 'configuration'],
      ['a status URL outside the base path', { statusCallbackUrl: 'https://srv.example.com/api/v1/other/x' }, 'configuration'],
      ['a status URL with user info', { statusCallbackUrl: 'https://u:p@srv.example.com/api/v1/webhooks/twilio/x' }, 'configuration'],
      ['a status URL that is not a URL', { statusCallbackUrl: 'not a url' }, 'configuration'],
      ['a status URL with a fragment of its own', { statusCallbackUrl: `${BASE}/webrtc-status/${CALL_ID}?token=s#rc=0` }, 'configuration'],
      ['an answer URL with a fragment', { webhookUrl: `${BASE}/webrtc-answer/${CALL_ID}?token=a#rc=2&rp=5xx` }, 'configuration'],
      ['no max duration', { maxDuration: undefined }, 'configuration'],
      ['a zero max duration', { maxDuration: 0 }, 'configuration'],
    ] as const)('%s', async (_name, over, reason) => {
      const f = fakeFetch([created]);
      const err = await adapter(f.impl).initiateCall(dial(over as Partial<OutboundCallRequest>)).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CarrierDialNotSentError);
      expect(carrierDialNotSentReason(err)).toBe(reason);
      expect(f.sent).toHaveLength(0);
      expect(refusals.track).toHaveBeenCalledWith('twilio', 'not_sent');
    });

    it('no webhook base configured', async () => {
      const f = fakeFetch([created]);
      const err = await adapter(f.impl, { webhookBaseUrl: '' }).initiateCall(dial()).catch((e: unknown) => e);
      expect(carrierDialNotSentReason(err)).toBe('configuration');
      expect(f.sent).toHaveLength(0);
    });
  });

  describe('every outcome of §2.6', () => {
    it.each([
      ['401', [twilioErr(401, 20003)], CarrierAuthRejectedError, 'auth_rejected'],
      ['429', [twilioErr(429, 20429)], CarrierRateLimitedError, 'rate_limited'],
      ['400 (21211, an invalid To)', [twilioErr(400, 21211)], CarrierDialRefusedError, 'refused'],
      ['403', [twilioErr(403, 20403)], CarrierDialRefusedError, 'refused'],
      ['500', [{ status: 500, body: '<html>oops</html>' }], CarrierDialRefusedError, 'refused'],
      ['a timeout', [timeout()], CarrierRequestTimeoutError, 'outcome_unknown'],
      ['2xx without a sid', [{ status: 201, body: JSON.stringify({ status: 'queued' }) }], CarrierDialOutcomeUnknownError, 'outcome_unknown'],
      ['2xx with a sid that is not a Call SID', [{ status: 201, body: JSON.stringify({ sid: OTHER_SID }) }], CarrierDialOutcomeUnknownError, 'outcome_unknown'],
      ['2xx that is not JSON', [{ status: 201, body: '<html>' }], CarrierDialOutcomeUnknownError, 'outcome_unknown'],
      ['a reset after sending', [socketReset()], CarrierDialOutcomeUnknownError, 'outcome_unknown'],
      ['a connection refused', [connectRefused()], CarrierDialNotSentError, 'not_sent'],
    ] as const)('%s', async (_name, responses, cls, kind) => {
      const f = fakeFetch([...responses, created]);
      const err = await adapter(f.impl).initiateCall(dial()).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(cls);
      // Never retried here.
      expect(f.sent).toHaveLength(1);
      expect(refusals.track).toHaveBeenCalledTimes(1);
      expect(refusals.track).toHaveBeenCalledWith('twilio', kind);
      expect(isDialOutcomeUnknown(err)).toBe(kind === 'outcome_unknown');
    });

    it('a refusal carries its HTTP status and Twilio code', async () => {
      const err = await adapter(fakeFetch([twilioErr(400, 21211, "Invalid 'To' Phone Number")]).impl).initiateCall(dial()).catch((e: unknown) => e);
      expect(carrierDialRefusalStatus(err)).toBe(400);
      expect((err as Error).message).toContain('code 21211');
    });

    it('a 429 is the carrier, not our gate', async () => {
      const err = await adapter(fakeFetch([twilioErr(429, 20429)]).impl).initiateCall(dial()).catch((e: unknown) => e);
      expect((err as CarrierRateLimitedError).source).toBe('carrier');
    });

    it('a body that times out after a refusal is the refusal, not an unknown outcome', async () => {
      const impl: TwilioFetch = async () => ({ status: 400, text: async () => { throw timeout(); } });
      const err = await adapter(impl).initiateCall(dial()).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CarrierDialRefusedError);
      expect(isDialOutcomeUnknown(err)).toBe(false);
    });

    it('a body that times out after a 2xx may be placed', async () => {
      const impl: TwilioFetch = async () => ({ status: 201, text: async () => { throw timeout(); } });
      const err = await adapter(impl).initiateCall(dial()).catch((e: unknown) => e);
      expect(isDialOutcomeUnknown(err)).toBe(true);
    });
  });

  describe('the calls-per-second gate (TW12)', () => {
    it('keys the gate on the account and its rate', async () => {
      const limiter: DialRateLimiter = { tryAcquire: vi.fn(async () => ({ admitted: true as const })) };
      await adapter(fakeFetch([created]).impl, { rateLimiter: limiter, callsPerSecond: 3 }).initiateCall(dial());
      expect(limiter.tryAcquire).toHaveBeenCalledWith(`twilio:${ACCOUNT_SID}`, 3);
    });

    describe('a subaccount counts in its owner`s window', () => {
      const PARENT_SID = `AC${'7b'.repeat(16)}`;
      const account = (sid: string, owner: unknown) => ({
        status: 200,
        // As Twilio answers it, the Auth Token included.
        body: JSON.stringify({ sid, owner_account_sid: owner, status: 'active', auth_token: TOKEN }),
      });
      const gateKeys = (limiter: DialRateLimiter) =>
        (limiter.tryAcquire as ReturnType<typeof vi.fn>).mock.calls.map((c: unknown[]) => c[0]);
      const admitAll = (): DialRateLimiter => ({ tryAcquire: vi.fn(async () => ({ admitted: true as const })) });

      beforeEach(() => { clearTwilioAccountOwnersForTests(); });

      it('the first dial reads the account`s owner (fixed host, Basic auth, no redirects, a timeout), then keys the gate on it; later dials ask nothing', async () => {
        const f = fakeFetch([account(ACCOUNT_SID, PARENT_SID), created, created]);
        const limiter = admitAll();
        const a = adapter(f.impl, { rateLimiter: limiter });
        await a.initiateCall(dial());
        await a.initiateCall(dial());
        expect(f.sent.map((s) => `${s.init.method} ${s.url}`)).toEqual([
          `GET ${ROOT}.json`, `POST ${ROOT}/Calls.json`, `POST ${ROOT}/Calls.json`,
        ]);
        expect(authOf(f.sent[0]!)).toBe(basic(ACCOUNT_SID, TOKEN));
        expect(f.sent[0]!.init.redirect).toBe('error');
        expect(f.sent[0]!.init.signal).toBeInstanceOf(AbortSignal);
        expect(gateKeys(limiter)).toEqual([`twilio:${PARENT_SID}`, `twilio:${PARENT_SID}`]);
        expect(knownTwilioAccountOwner(ACCOUNT_SID)).toBe(PARENT_SID);
        // The account's body (its Auth Token) is never logged.
        expect(JSON.stringify(logs.lines)).not.toContain(TOKEN);
      });

      it('two accounts under one parent (two tenants, or the service`s account and its subaccount) share one window', async () => {
        const limiter = new InMemoryDialRateLimiter();
        const one = adapter(fakeFetch([account(ACCOUNT_SID, PARENT_SID), created]).impl, { rateLimiter: limiter, dialRateMaxWaitMs: 0 });
        const f = fakeFetch([account(OTHER_SID, PARENT_SID), created]);
        const two = adapter(f.impl, {
          accountMode: 'service', accountSid: OTHER_SID, authToken: new Secret('e5'.repeat(16)), rateLimiter: limiter, dialRateMaxWaitMs: 0,
        });
        await one.initiateCall(dial());
        const err = await two.initiateCall(dial()).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(CarrierRateLimitedError);
        expect((err as CarrierRateLimitedError).source).toBe('local_gate');
        // Only the owner lookup reached Twilio for the second.
        expect(f.sent.map((s) => s.init.method)).toEqual(['GET']);
      });

      it('a main account (its own owner) keeps its own window, and so does a sibling under another parent', async () => {
        const limiter = new InMemoryDialRateLimiter();
        await adapter(fakeFetch([account(ACCOUNT_SID, ACCOUNT_SID), created]).impl, { rateLimiter: limiter, dialRateMaxWaitMs: 0 }).initiateCall(dial());
        const other = adapter(fakeFetch([account(OTHER_SID, PARENT_SID), created]).impl, {
          accountSid: OTHER_SID, rateLimiter: limiter, dialRateMaxWaitMs: 0,
        });
        expect((await other.initiateCall(dial())).providerCallId).toBe(CALL_SID);
      });

      it.each([
        ['a 401', { status: 401, body: JSON.stringify({ code: 20003, message: 'Authenticate' }) }],
        ['a 500', { status: 500, body: '' }],
        ['no owner in the body', { status: 200, body: JSON.stringify({ sid: ACCOUNT_SID, status: 'active' }) }],
        ['an owner that is not an Account SID', { status: 200, body: JSON.stringify({ sid: ACCOUNT_SID, owner_account_sid: 'nope' }) }],
        ['an unreadable body', { status: 200, body: '<html>' }],
        ['no answer', timeout()],
      ] as const)('owner unknown after %s: the account keeps its own window and the dial goes ahead', async (_what, answer) => {
        const f = fakeFetch([answer, created]);
        const limiter = admitAll();
        expect((await adapter(f.impl, { rateLimiter: limiter }).initiateCall(dial())).providerCallId).toBe(CALL_SID);
        expect(gateKeys(limiter)).toEqual([`twilio:${ACCOUNT_SID}`]);
        expect(knownTwilioAccountOwner(ACCOUNT_SID)).toBeUndefined();
        expect(JSON.stringify(logs.lines)).not.toContain(TOKEN);
      });

      it('after a failed lookup, Twilio is not asked again for a minute; then it is', async () => {
        let t = 1_000_000;
        const now = vi.spyOn(Date, 'now').mockImplementation(() => t);
        try {
          const f = fakeFetch([{ status: 500, body: '' }, created, created, account(ACCOUNT_SID, PARENT_SID), created]);
          const limiter = admitAll();
          const a = adapter(f.impl, { rateLimiter: limiter });
          await a.initiateCall(dial());
          t += 59_000;
          await a.initiateCall(dial());
          t += 2_000;
          await a.initiateCall(dial());
          expect(f.sent.map((s) => s.init.method)).toEqual(['GET', 'POST', 'POST', 'GET', 'POST']);
          expect(gateKeys(limiter)).toEqual([`twilio:${ACCOUNT_SID}`, `twilio:${ACCOUNT_SID}`, `twilio:${PARENT_SID}`]);
        } finally {
          now.mockRestore();
        }
      });

      it('dials that start together share one lookup', async () => {
        const f = fakeFetch([account(ACCOUNT_SID, PARENT_SID), created, created]);
        const limiter = admitAll();
        const a = adapter(f.impl, { rateLimiter: limiter });
        await Promise.all([a.initiateCall(dial()), a.initiateCall(dial())]);
        expect(f.sent.filter((s) => s.init.method === 'GET')).toHaveLength(1);
        expect(gateKeys(limiter)).toEqual([`twilio:${PARENT_SID}`, `twilio:${PARENT_SID}`]);
      });
    });

    it('no slot in time: refused at our gate, nothing sent', async () => {
      const limiter: DialRateLimiter = { tryAcquire: vi.fn(async () => ({ admitted: false as const, retryAfterMs: 400 })) };
      const f = fakeFetch([created]);
      const err = await adapter(f.impl, { rateLimiter: limiter, dialRateMaxWaitMs: 1000 }).initiateCall(dial()).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CarrierRateLimitedError);
      expect((err as CarrierRateLimitedError).source).toBe('local_gate');
      expect(f.sent).toHaveLength(0);
      expect(refusals.track).toHaveBeenCalledWith('twilio', 'rate_limited');
    });

    it('aborted before the gate: not sent, not counted, the gate not touched', async () => {
      const limiter: DialRateLimiter = { tryAcquire: vi.fn(async () => ({ admitted: true as const })) };
      const ac = new AbortController();
      ac.abort();
      const f = fakeFetch([created]);
      const err = await adapter(f.impl, { rateLimiter: limiter }).initiateCall(dial({ signal: ac.signal })).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CarrierDialAbortedError);
      expect(limiter.tryAcquire).not.toHaveBeenCalled();
      expect(f.sent).toHaveLength(0);
      expect(refusals.track).not.toHaveBeenCalled();
    });

    it('aborted while it waited at the gate: not sent, not counted', async () => {
      const ac = new AbortController();
      const limiter: DialRateLimiter = { tryAcquire: vi.fn(async () => { ac.abort(); return { admitted: true as const }; }) };
      const f = fakeFetch([created]);
      const err = await adapter(f.impl, { rateLimiter: limiter }).initiateCall(dial({ signal: ac.signal })).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CarrierDialAbortedError);
      expect(f.sent).toHaveLength(0);
      expect(refusals.track).not.toHaveBeenCalled();
    });
  });
});

describe('TwilioAdapter.endCall', () => {
  it('POSTs Status=completed to the call, ringing or live (TW10)', async () => {
    const f = fakeFetch([{ status: 200, body: JSON.stringify({ sid: CALL_SID, status: 'canceled' }) }]);
    await adapter(f.impl).endCall(CALL_SID);
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]!.url).toBe(`${ROOT}/Calls/${CALL_SID}.json`);
    expect(f.sent[0]!.init.method).toBe('POST');
    expect(f.sent[0]!.init.redirect).toBe('error');
    expect([...formOf(f.sent[0]!).entries()]).toEqual([['Status', 'completed']]);
  });

  it.each([
    ['an empty id', ''],
    ['a VoiceLink or Plivo id', 'c0ffee00-0000-4000-8000-000000000001'],
    ['a path', `${CALL_SID}/../../../Accounts/${OTHER_SID}`],
    ['a Recording SID', RECORDING_SID],
    ['an upper-case Call SID', `CA${'1E'.repeat(16)}`],
  ])('refuses %s before any request', async (_name, id) => {
    const f = fakeFetch([{ status: 200 }]);
    await expect(adapter(f.impl).endCall(id)).rejects.toThrow(/Twilio hangup refused/);
    expect(f.sent).toHaveLength(0);
  });

  it('already gone resolves: 404, and 400 with 21220 (the call has ended)', async () => {
    await expect(adapter(fakeFetch([twilioErr(404, 20404)]).impl).endCall(CALL_SID)).resolves.toBeUndefined();
    await expect(adapter(fakeFetch([
      twilioErr(400, 21220, 'Call is not in-progress. Cannot update.'),
      twilioErr(400, 21220, 'Call is not in-progress. Cannot update.'),
    ]).impl).endCall(CALL_SID)).resolves.toBeUndefined();
  });

  it('a 21220 sends one Status=canceled before the call is taken as gone (a call still queued or ringing)', async () => {
    const f = fakeFetch([
      twilioErr(400, 21220, 'Call is not in-progress. Cannot update.'),
      { status: 200, body: JSON.stringify({ sid: CALL_SID, status: 'canceled' }) },
    ]);
    await expect(adapter(f.impl).endCall(CALL_SID)).resolves.toBeUndefined();
    expect(f.sent).toHaveLength(2);
    expect(f.sent.map((s) => s.url)).toEqual([`${ROOT}/Calls/${CALL_SID}.json`, `${ROOT}/Calls/${CALL_SID}.json`]);
    expect([...formOf(f.sent[0]!).entries()]).toEqual([['Status', 'completed']]);
    expect([...formOf(f.sent[1]!).entries()]).toEqual([['Status', 'canceled']]);
  });

  it.each([
    ['refused again (the call has ended)', twilioErr(400, 21220)],
    ['a 5xx', twilioErr(503, 20503)],
    ['a network failure', new TypeError('fetch failed')],
  ])('the cancel after a 21220 is best effort: %s still resolves, and nothing more is sent', async (_name, second) => {
    const f = fakeFetch([twilioErr(400, 21220), second]);
    await expect(adapter(f.impl).endCall(CALL_SID)).resolves.toBeUndefined();
    expect(f.sent).toHaveLength(2);
  });

  it('no cancel follows a 404 or a hangup that succeeded', async () => {
    for (const first of [twilioErr(404, 20404), { status: 200, body: '{}' }]) {
      const f = fakeFetch([first]);
      await adapter(f.impl).endCall(CALL_SID);
      expect(f.sent).toHaveLength(1);
    }
  });

  it('any other 400, a 401 and a 5xx throw', async () => {
    await expect(adapter(fakeFetch([twilioErr(400, 21218)]).impl).endCall(CALL_SID)).rejects.toThrow(/code 21218/);
    await expect(adapter(fakeFetch([{ status: 400, body: 'not json' }]).impl).endCall(CALL_SID)).rejects.toThrow(/HTTP 400/);
    await expect(adapter(fakeFetch([twilioErr(401, 20003)]).impl).endCall(CALL_SID)).rejects.toBeInstanceOf(CarrierAuthRejectedError);
    await expect(adapter(fakeFetch([twilioErr(503, 20503)]).impl).endCall(CALL_SID)).rejects.toThrow(/HTTP 503/);
  });

  it('a hangup timeout is not an unknown dial outcome', async () => {
    const err = await adapter(fakeFetch([timeout()]).impl).endCall(CALL_SID).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CarrierRequestTimeoutError);
    expect(isDialOutcomeUnknown(err)).toBe(false);
  });
});

describe('TwilioAdapter.getCallStatus', () => {
  it.each(['queued', 'ringing', 'in-progress', 'busy', 'failed', 'no-answer', 'canceled', 'completed'])('reads %s as Twilio names it', async (status) => {
    const f = fakeFetch([{ status: 200, body: JSON.stringify({ sid: CALL_SID, status, duration: '12' }) }]);
    expect(await adapter(f.impl).getCallStatus(CALL_SID)).toEqual({ status, duration: 12 });
    expect(f.sent[0]!.url).toBe(`${ROOT}/Calls/${CALL_SID}.json`);
    expect(f.sent[0]!.init.method).toBe('GET');
  });

  it('is unknown on a malformed id (no request), a non-2xx, a bad body, an odd status or a network error', async () => {
    const f = fakeFetch([]);
    expect(await adapter(f.impl).getCallStatus('nope')).toEqual({ status: 'unknown' });
    expect(f.sent).toHaveLength(0);
    expect(await adapter(fakeFetch([twilioErr(404, 20404)]).impl).getCallStatus(CALL_SID)).toEqual({ status: 'unknown' });
    expect(await adapter(fakeFetch([{ status: 200, body: '<x>' }]).impl).getCallStatus(CALL_SID)).toEqual({ status: 'unknown' });
    expect(await adapter(fakeFetch([{ status: 200, body: JSON.stringify({ status: 'in progress; drop' }) }]).impl).getCallStatus(CALL_SID)).toEqual({ status: 'unknown' });
    expect(await adapter(fakeFetch([socketReset()]).impl).getCallStatus(CALL_SID)).toEqual({ status: 'unknown' });
    // No duration while it rings (Twilio sends null).
    expect(await adapter(fakeFetch([{ status: 200, body: JSON.stringify({ status: 'ringing', duration: null }) }]).impl).getCallStatus(CALL_SID))
      .toEqual({ status: 'ringing' });
  });
});

describe('TwilioAdapter.getRecordingUrl', () => {
  it('builds our URL from the first well-formed Recording SID; never reads a URL off the answer', async () => {
    const f = fakeFetch([{ status: 200, body: JSON.stringify({ recordings: [
      { sid: 'bogus', status: 'completed', account_sid: ACCOUNT_SID, media_url: 'https://evil.example/x' },
      { sid: RECORDING_SID, status: 'completed', account_sid: ACCOUNT_SID, media_url: 'https://evil.example/y' },
    ] }) }]);
    expect(await adapter(f.impl).getRecordingUrl(CALL_SID)).toBe(`${ROOT}/Recordings/${RECORDING_SID}.mp3`);
    expect(f.sent[0]!.url).toBe(`${ROOT}/Calls/${CALL_SID}/Recordings.json`);
  });

  it('takes only a completed recording on this account, as a recording callback must be (TW31)', async () => {
    const other = `RE${'3c'.repeat(16)}`;
    const list = (recordings: unknown[]) => fakeFetch([{ status: 200, body: JSON.stringify({ recordings }) }]).impl;
    // Still being written, or failed: not yet (or never) a recording to store.
    expect(await adapter(list([{ sid: RECORDING_SID, status: 'processing', account_sid: ACCOUNT_SID }])).getRecordingUrl(CALL_SID)).toBeNull();
    expect(await adapter(list([{ sid: RECORDING_SID, status: 'absent', account_sid: ACCOUNT_SID }])).getRecordingUrl(CALL_SID)).toBeNull();
    // Another account's (or one naming none): never ours to store.
    expect(await adapter(list([{ sid: RECORDING_SID, status: 'completed', account_sid: `AC${'4b'.repeat(16)}` }])).getRecordingUrl(CALL_SID)).toBeNull();
    expect(await adapter(list([{ sid: RECORDING_SID, status: 'completed' }])).getRecordingUrl(CALL_SID)).toBeNull();
    // The first that qualifies wins.
    expect(await adapter(list([
      { sid: RECORDING_SID, status: 'in-progress', account_sid: ACCOUNT_SID },
      { sid: other, status: 'completed', account_sid: ACCOUNT_SID },
    ])).getRecordingUrl(CALL_SID)).toBe(`${ROOT}/Recordings/${other}.mp3`);
  });

  it('is null with none, on a non-2xx, and on a malformed id (no request)', async () => {
    expect(await adapter(fakeFetch([{ status: 200, body: JSON.stringify({ recordings: [] }) }]).impl).getRecordingUrl(CALL_SID)).toBeNull();
    expect(await adapter(fakeFetch([twilioErr(500, 20500)]).impl).getRecordingUrl(CALL_SID)).toBeNull();
    const f = fakeFetch([]);
    expect(await adapter(f.impl).getRecordingUrl('')).toBeNull();
    expect(f.sent).toHaveLength(0);
  });
});

describe('TwilioAdapter.limitCallDuration', () => {
  it('POSTs TimeLimit alone to the call', async () => {
    const f = fakeFetch([{ status: 200, body: JSON.stringify({ sid: CALL_SID }) }]);
    await adapter(f.impl).limitCallDuration(CALL_SID, 1925);
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]!.url).toBe(`${ROOT}/Calls/${CALL_SID}.json`);
    expect(f.sent[0]!.init.method).toBe('POST');
    expect([...formOf(f.sent[0]!).entries()]).toEqual([['TimeLimit', '1925']]);
  });

  it('caps the limit at Twilio\'s 24 hours and rounds a fraction down', async () => {
    const f = fakeFetch([{ status: 200 }, { status: 200 }]);
    await adapter(f.impl).limitCallDuration(CALL_SID, 200_000);
    await adapter(f.impl).limitCallDuration(CALL_SID, 90.7);
    expect(f.sent.map((s) => formOf(s).get('TimeLimit'))).toEqual(['86400', '90']);
  });

  it.each([
    ['a malformed id', 'nope', 60],
    ['no limit', CALL_SID, 0],
    ['a limit that is not a number', CALL_SID, Number.NaN],
  ])('refuses %s before any request', async (_name, id, seconds) => {
    const f = fakeFetch([{ status: 200 }]);
    await expect(adapter(f.impl).limitCallDuration(id, seconds)).rejects.toMatchObject({ kind: 'refused', httpStatus: null });
    expect(f.sent).toHaveLength(0);
  });

  it.each([
    [400, 21220, 'refused'],
    [403, 20003, 'auth_rejected'],
    [429, 20429, 'unreachable'],
    [502, 20500, 'unreachable'],
    [503, 20503, 'unreachable'],
  ] as const)('an answer %i is %s', async (status, code, kind) => {
    await expect(adapter(fakeFetch([twilioErr(status, code)]).impl).limitCallDuration(CALL_SID, 60))
      .rejects.toMatchObject({ kind, httpStatus: status, twilioCode: code });
  });

  it('a refusal, a 401 and no answer throw', async () => {
    await expect(adapter(fakeFetch([twilioErr(400, 21220)]).impl).limitCallDuration(CALL_SID, 60)).rejects.toMatchObject({ kind: 'refused', twilioCode: 21220 });
    await expect(adapter(fakeFetch([twilioErr(401, 20003)]).impl).limitCallDuration(CALL_SID, 60)).rejects.toMatchObject({ kind: 'auth_rejected' });
    await expect(adapter(fakeFetch([new TypeError('fetch failed')]).impl).limitCallDuration(CALL_SID, 60)).rejects.toMatchObject({ kind: 'unreachable' });
  });
});

describe('TwilioAdapter.startRecording', () => {
  const callbackUrl = `${BASE}/recording-status/${CALL_ID}/rec-tok`;

  it('POSTs a mono recording with its status callback on completed, and returns the Recording SID', async () => {
    const f = fakeFetch([{ status: 201, body: JSON.stringify({ sid: RECORDING_SID, status: 'in-progress' }) }]);
    expect(await adapter(f.impl).startRecording(CALL_SID, { callbackUrl } as never)).toEqual({ recordingId: RECORDING_SID });
    expect(f.sent[0]!.url).toBe(`${ROOT}/Calls/${CALL_SID}/Recordings.json`);
    expect(Object.fromEntries(formOf(f.sent[0]!))).toEqual({
      RecordingStatusCallback: `${callbackUrl}#rc=2&rp=ct,5xx`,
      RecordingStatusCallbackMethod: 'POST',
      RecordingStatusCallbackEvent: 'completed',
      RecordingChannels: 'mono',
      Trim: 'do-not-trim',
    });
  });

  it('a 2xx naming no Recording SID resolves null', async () => {
    expect(await adapter(fakeFetch([{ status: 201, body: '{}' }]).impl).startRecording(CALL_SID, { callbackUrl } as never)).toEqual({ recordingId: null });
  });

  it('refuses a malformed id or a callback off our base before sending', async () => {
    const f = fakeFetch([]);
    await expect(adapter(f.impl).startRecording('x', { callbackUrl } as never)).rejects.toMatchObject({ kind: 'refused' });
    await expect(adapter(f.impl).startRecording(CALL_SID, { callbackUrl: 'https://evil.example/r' } as never)).rejects.toMatchObject({ kind: 'refused' });
    expect(f.sent).toHaveLength(0);
  });

  it.each([
    [400, 21220, 'refused'],
    [404, 20404, 'refused'],
    [401, 20003, 'auth_rejected'],
    [403, 20003, 'auth_rejected'],
    [429, 20429, 'unreachable'],
    [500, 20500, 'unreachable'],
    [503, 20503, 'unreachable'],
  ] as const)('an answer %i is %s, as the folder`s other requests read it', async (status, code, kind) => {
    const err = await adapter(fakeFetch([twilioErr(status, code)]).impl).startRecording(CALL_SID, { callbackUrl } as never).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TwilioApiError);
    expect(err).toMatchObject({ kind, httpStatus: status, twilioCode: code });
  });

  it('a refusal, a 401 and no answer are TwilioApiErrors with their kind and code', async () => {
    const refused = await adapter(fakeFetch([twilioErr(400, 21220)]).impl).startRecording(CALL_SID, { callbackUrl } as never).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(TwilioApiError);
    expect(refused).toMatchObject({ kind: 'refused', httpStatus: 400, twilioCode: 21220 });
    await expect(adapter(fakeFetch([twilioErr(401, 20003)]).impl).startRecording(CALL_SID, { callbackUrl } as never)).rejects.toMatchObject({ kind: 'auth_rejected' });
    await expect(adapter(fakeFetch([socketReset()]).impl).startRecording(CALL_SID, { callbackUrl } as never)).rejects.toMatchObject({ kind: 'unreachable' });
  });
});

describe('answer TwiML', () => {
  const stream = 'wss://srv.example.com/api/v1/webrtc-call/c1/pstn-stream/tok-abc/w2';

  it('connects the stream, recording nothing unless asked', () => {
    expect(renderTwilioAnswerTwiml(stream)).toBe(
      `<?xml version="1.0" encoding="UTF-8"?><Response><Connect><Stream url="${stream}"/></Connect></Response>`,
    );
  });

  it('starts a mono recording first when asked, its callback escaped', () => {
    const xml = renderTwilioAnswerTwiml(stream, { enableRecording: true, recordingCallbackUrl: `${BASE}/rec/a?x=1&y="2"` } as never);
    expect(xml).toBe(
      '<?xml version="1.0" encoding="UTF-8"?><Response>'
      + `<Start><Recording recordingStatusCallback="${BASE}/rec/a?x=1&amp;y=&quot;2&quot;#rc=2&amp;rp=ct,5xx" recordingStatusCallbackMethod="POST"`
      + ' recordingStatusCallbackEvent="completed" channels="mono" trim="do-not-trim"/></Start>'
      + `<Connect><Stream url="${stream}"/></Connect></Response>`,
    );
  });

  it('refuses a stream URL that is not wss://, or carries a query or fragment (Twilio drops it, TW8)', () => {
    expect(() => renderTwilioAnswerTwiml('ws://srv.example.com/x')).toThrow(/wss/);
    expect(() => renderTwilioAnswerTwiml('https://srv.example.com/x')).toThrow(/wss/);
    expect(() => renderTwilioAnswerTwiml('wss://srv.example.com')).toThrow(/wss/);
    expect(() => renderTwilioAnswerTwiml(`${stream}?token=x`)).toThrow(/query/);
    expect(() => renderTwilioAnswerTwiml(`${stream}#f`)).toThrow(/query/);
  });

  it('escapes every XML special', () => {
    expect(xmlEscape(`<a href="x">'&'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&apos;&amp;&apos;&lt;/a&gt;');
    expect(renderTwilioAnswerTwiml('wss://h.example/p/<x>&"')).toContain('url="wss://h.example/p/&lt;x&gt;&amp;&quot;"');
  });

  it('the adapter renders the same; the hangup TwiML hangs up', () => {
    expect(adapter(fakeFetch([]).impl).generateAnswerResponse('c1', stream)).toBe(renderTwilioAnswerTwiml(stream));
    expect(TWILIO_HANGUP_TWIML).toBe('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
  });
});

describe('the callbacks` connection overrides (TW9)', () => {
  it('retry a connect failure and a 5xx, twice, in the fragment; never a 4xx or a read timeout', () => {
    expect(TWILIO_CALLBACK_RETRY_OVERRIDES).toBe('rc=2&rp=ct,5xx');
    expect(withTwilioCallbackRetries(`${BASE}/webrtc-status/c1?token=t&w=0`)).toBe(`${BASE}/webrtc-status/c1?token=t&w=0#rc=2&rp=ct,5xx`);
  });

  it('replace any fragment the URL had', () => {
    expect(withTwilioCallbackRetries(`${BASE}/r?token=t#rc=0`)).toBe(`${BASE}/r?token=t#rc=2&rp=ct,5xx`);
    expect(withTwilioCallbackRetries(`${BASE}/r#`)).toBe(`${BASE}/r#rc=2&rp=ct,5xx`);
  });

  it('are on the status and recording callbacks, never on the answer URL', async () => {
    const f = fakeFetch([created]);
    await adapter(f.impl).initiateCall(dial());
    const form = formOf(f.sent[0]!);
    expect(form.get('Url')).not.toContain('#');
    expect(form.get('StatusCallback')).toMatch(/#rc=2&rp=ct,5xx$/);
  });
});

describe('twilioStatusFailure', () => {
  it.each([
    [400, 'refused'], [404, 'refused'], [409, 'refused'], [401, 'auth_rejected'], [403, 'auth_rejected'],
    [429, 'unreachable'], [500, 'unreachable'], [503, 'unreachable'], [504, 'unreachable'],
  ] as const)('%i is %s', (status, kind) => {
    expect(twilioStatusFailure('Twilio op', status, JSON.stringify({ code: 20001, message: 'm' })))
      .toMatchObject({ kind, operation: 'Twilio op', httpStatus: status, twilioCode: 20001 });
  });
});

describe('readTwilioError', () => {
  it('reads the code and a bounded message; anything else is empty', () => {
    expect(readTwilioError(JSON.stringify({ code: 21220, message: 'x'.repeat(500) }))).toEqual({ code: 21220, message: 'x'.repeat(200) });
    expect(readTwilioError('<html>')).toEqual({ code: null, message: '' });
    expect(readTwilioError(JSON.stringify({ code: '21220' }))).toEqual({ code: null, message: '' });
    expect(readTwilioError('null')).toEqual({ code: null, message: '' });
  });
});

describe('callbacks on the adapter', () => {
  const url = `${BASE}/webrtc-status/${CALL_ID}/status-tok`;
  const params = { AccountSid: ACCOUNT_SID, CallSid: CALL_SID, CallStatus: 'ringing' };
  const signed = (token: string) => ({
    method: 'POST' as const, url, params, headers: { 'x-twilio-signature': computeTwilioSignature(token, url, params) },
  });

  it('verifies against the current token and the previous ones, never the rotation grace of another', () => {
    const a = adapter(fakeFetch([]).impl, { previousAuthTokens: [new Secret(OLD_TOKEN)] });
    expect(a.verifyCarrierRequest(signed(TOKEN))).toBe(true);
    expect(a.verifyCarrierRequest(signed(OLD_TOKEN))).toBe(true);
    expect(a.verifyCarrierRequest(signed('e5'.repeat(16)))).toBe(false);
    expect(adapter(fakeFetch([]).impl).verifyCarrierRequest(signed(OLD_TOKEN))).toBe(false);
    expect(a.validateWebhookSignature('', '')).toBe(false);
  });

  it('parses a status callback into its event; a status that drives none is informational', () => {
    const a = adapter(fakeFetch([]).impl);
    expect(a.parseWebhookEvent(params, {})).toMatchObject({ eventType: 'ringing', providerCallId: CALL_SID, provider: 'twilio' });
    expect(a.parseWebhookEvent({ ...params, CallStatus: 'busy', SipResponseCode: '486' }, {}))
      .toMatchObject({ eventType: 'hangup', metadata: { dispositionStatus: 'busy' } });
    expect(a.parseWebhookEvent({ ...params, CallStatus: 'queued' }, {}))
      .toMatchObject({ eventType: 'error', metadata: { informational: true, rawCallStatus: 'queued' } });
  });

  it('builds a recording URL only for its own account', () => {
    const rec = (accountSid: string) => normalizeTwilioCallback('recording', {
      AccountSid: accountSid, CallSid: CALL_SID, RecordingSid: RECORDING_SID, RecordingStatus: 'completed',
      RecordingUrl: 'https://evil.example/r',
    });
    const a = adapter(fakeFetch([]).impl);
    expect(a.recordingUrlFromCallback(rec(ACCOUNT_SID))).toBe(`${ROOT}/Recordings/${RECORDING_SID}.mp3`);
    expect(a.recordingUrlFromCallback(rec(OTHER_SID))).toBeNull();
    expect(a.recordingUrlFromCallback({ ...rec(ACCOUNT_SID), recordingStatus: 'absent' })).toBeNull();
  });
});

describe('construction and the two account modes', () => {
  const config = (twilio: Record<string, unknown> | undefined) => ({
    telephony: { twilio: twilio === undefined ? undefined : { ...DEFAULT_TWILIO_SETTINGS, webhookBaseUrl: BASE, ...twilio } },
  }) as unknown as AppConfig;
  const credential = (over: Partial<ResolvedCredential> = {}): ResolvedCredential => ({
    id: 'cred-1', tenantId: 'ten-1', provider: 'twilio', accountRef: ACCOUNT_SID, publicConfig: { account_sid: ACCOUNT_SID },
    version: 2, secret: new Secret({ auth_token: TOKEN }), previous: [{ version: 1, secret: new Secret({ auth_token: OLD_TOKEN }) }] as never,
    ...over,
  });

  it('refuses a malformed Account SID or an empty token (no secret in the message)', () => {
    expect(() => adapter(fakeFetch([]).impl, { accountSid: 'AC123' })).toThrow(/Account SID is malformed/);
    expect(() => adapter(fakeFetch([]).impl, { authToken: new Secret('') })).toThrow(/no Auth Token/);
    expect(() => adapter(fakeFetch([]).impl, { accountMode: 'tenant', accountSid: '', authToken: new Secret('') })).toThrow();
  });

  it('the unconfigured service account is built, refuses every dial unsent and verifies nothing', async () => {
    const f = fakeFetch([created]);
    setTwilioTransportForTests(f.impl);
    try {
      const a = createTwilioServiceAdapter(config(undefined));
      expect(a.accountMode).toBe('service');
      expect(a.configured).toBe(false);
      expect(a.accountSid).toBe('');
      const err = await a.initiateCall(dial()).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CarrierDialNotSentError);
      expect(carrierDialNotSentReason(err)).toBe('configuration');
      await expect(a.request('GET', 'Calls.json', 'x')).rejects.toBeInstanceOf(TwilioApiError);
      expect(await a.getCallStatus(CALL_SID)).toEqual({ status: 'unknown' });
      expect(await a.getRecordingUrl(CALL_SID)).toBeNull();
      expect(a.verifyCarrierRequest({ method: 'POST', url: BASE, params: {}, headers: { 'x-twilio-signature': 'x' } })).toBe(false);
      expect(a.recordingUrlFromCallback(normalizeTwilioCallback('recording', { AccountSid: '', RecordingSid: RECORDING_SID, RecordingStatus: 'completed' }))).toBeNull();
      expect(f.sent).toHaveLength(0);
    } finally {
      setTwilioTransportForTests(null);
    }
  });

  it('the service account dials on the env pair; the tenant account on the credential, with its previous tokens for signatures only', async () => {
    const f = fakeFetch([created, created]);
    setTwilioTransportForTests(f.impl);
    try {
      const service = createTwilioServiceAdapter(config({ accountSid: OTHER_SID, authToken: 'e5'.repeat(16), callsPerSecond: 50 }));
      expect(service.accountMode).toBe('service');
      expect(service.accountSid).toBe(OTHER_SID);
      await service.initiateCall(dial());
      expect(f.sent[0]!.url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${OTHER_SID}/Calls.json`);
      expect(authOf(f.sent[0]!)).toBe(basic(OTHER_SID, 'e5'.repeat(16)));

      const tenant = createTwilioAdapter(credential(), config({ callsPerSecond: 50 }));
      expect(tenant.accountMode).toBe('tenant');
      expect(tenant.accountSid).toBe(ACCOUNT_SID);
      await tenant.initiateCall(dial());
      expect(f.sent[1]!.url).toBe(`${ROOT}/Calls.json`);
      expect(authOf(f.sent[1]!)).toBe(basic(ACCOUNT_SID, TOKEN));
      const url = `${BASE}/s`;
      const params = { CallSid: CALL_SID };
      expect(tenant.verifyCarrierRequest({ method: 'POST', url, params, headers: { 'x-twilio-signature': computeTwilioSignature(OLD_TOKEN, url, params) } })).toBe(true);
    } finally {
      setTwilioTransportForTests(null);
    }
  });

  it('a tenant credential without an auth_token is refused', () => {
    expect(() => createTwilioAdapter(credential({ secret: new Secret({}) as never }), config({}))).toThrow(/no auth_token/);
  });
});
