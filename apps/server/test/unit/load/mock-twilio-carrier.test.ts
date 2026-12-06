import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The mock Twilio carrier's own contract (`test/mocks/twilio`, docs/twilio.md TW-C). The Twilio
 * end-to-end suites (TW-D, TW-E) will trust it to sign callbacks the way Twilio does, to speak the
 * REST shapes the adapter reads, to apply faults exactly as injected and to dial only the URLs it
 * was given; a mock that silently did less would make each of them vacuous. It is written from
 * the plan and Twilio's documents, not from `src/telephony/twilio/`, so nothing here imports the
 * adapter: these tests hold the mock to Twilio's documented behaviour by themselves.
 *  - its signature matches Twilio's published example and a vector worked out by hand;
 *  - its REST: auth, accounts kept apart, create-call checks, update semantics, paging, numbers,
 *    Applications, recordings and their media, every fault kind, the fixed-host transport;
 *  - scripted calls against a bare answer server: TwiML followed, the path-token stream (query
 *    dropped), `connected` / `start` / paced μ-law `media` / `stop`, `mark` echo and `clear`, signed
 *    status and recording callbacks, the terminal outcomes, our REST hangup and cancel, callback
 *    faults, inbound calls through a TwiML App, and the calls-per-second queue;
 *  - a callback URL's connection overrides (its fragment: never signed, never sent; `rc` and `rp`
 *    honoured, Twilio's defaults without them), media payloads that are not base64 μ-law, and
 *    recordings whose callback comes late or not at all (`absent`).
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHmac, randomUUID } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  MockTwilioCarrier, parseTwiml, readConnectionOverrides, signTwilioRequest, SID_PATTERN, twilioSignedString, twilioSigningUrl, TWILIO_API_BASE,
  type TwilioCall, type TwilioCallScript,
} from '../../mocks/twilio/index.js';
import { isLoudMulaw, mulawFrame } from '../../mocks/voicelink/audio-pattern.js';

const PUBLIC = 'https://agency.test';
const HOOKS = `${PUBLIC}/api/v1/webhooks/twilio`;

type Form = Record<string, string | string[] | null>;

function encode(form: Form): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(form)) {
    if (v === null) continue;
    for (const x of Array.isArray(v) ? v : [v]) p.append(k, x);
  }
  return p.toString();
}

async function api(
  carrier: MockTwilioCarrier, method: string, rest: string, form?: Form,
  opts: { sid?: string; pathSid?: string; token?: string; auth?: false; signal?: AbortSignal } = {},
): Promise<{ status: number; json: Record<string, unknown>; text: string; headers: Headers }> {
  const headers: Record<string, string> = {};
  if (opts.auth !== false) headers['authorization'] = carrier.basicAuth(opts.sid, opts.token);
  if (form) headers['content-type'] = 'application/x-www-form-urlencoded';
  const res = await carrier.fetch(carrier.apiUrl(rest, opts.pathSid ?? opts.sid), {
    method, headers, ...(form ? { body: encode(form) } : {}), redirect: 'manual', ...(opts.signal ? { signal: opts.signal } : {}),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try { json = JSON.parse(text) as Record<string, unknown>; } catch { /* not JSON */ }
  return { status: res.status, json, text, headers: res.headers };
}

function dialForm(callId: string, over: Form = {}): Form {
  return {
    To: '+919812345678',
    From: '+14155550001',
    Url: `${HOOKS}/webrtc-answer/${callId}?token=t&w=1`,
    Method: 'POST',
    StatusCallback: `${HOOKS}/webrtc-status/${callId}?token=t&w=1`,
    StatusCallbackMethod: 'POST',
    StatusCallbackEvent: ['ringing', 'completed'],
    Timeout: '45',
    TimeLimit: '600',
    ...over,
  };
}

describe('the mock`s X-Twilio-Signature', () => {
  it('matches Twilio`s own published example', () => {
    // From Twilio's "Webhooks security" page: token 12345, this URL and these five params give
    // L/OH5YylLD5NRKLltdqwSvS0BnU=. Re-derived by hand with
    //   printf '%s' '<the string below>' | openssl dgst -sha1 -hmac 12345 -binary | base64
    const params = { CallSid: 'CA1234567890ABCDE', Caller: '+14158675310', Digits: '1234', From: '+14158675310', To: '+18005551212' };
    const url = 'https://example.com/myapp.php?foo=1&bar=2';
    expect(twilioSignedString(url, params)).toBe(
      'https://example.com/myapp.php?foo=1&bar=2CallSidCA1234567890ABCDECaller+14158675310Digits1234From+14158675310To+18005551212',
    );
    expect(signTwilioRequest('12345', url, params)).toBe('L/OH5YylLD5NRKLltdqwSvS0BnU=');
  });

  // Ids are built from pieces, never written whole: a literal Twilio-shaped id in the repo trips
  // the host's secret scanning on push. These equal AC0123456789abcdef… and CAfedcba98765432….
  const VECTOR_ACCOUNT_SID = `AC${'0123456789abcdef'.repeat(2)}`;
  const VECTOR_CALL_SID = `CA${'fedcba9876543210'.repeat(2)}`;

  it('matches a vector worked out by hand for our own callback shape (query kept, params sorted, an empty value)', () => {
    // Worked by hand: the URL exactly as the dial wrote it (query included), then the params in
    // code-unit order of their names (AccountSid < CallSid < CallStatus < Empty < SequenceNumber),
    // each name immediately followed by its value; `Empty` contributes only its name. Then
    //   printf '%s' '<the string below>' | openssl dgst -sha1 -hmac 0123456789abcdef0123456789abcdef -binary | base64
    // printed MYGjy2Yi3P/A3cjc4x5fa5Gahy4=.
    const url = `${HOOKS}/webrtc-status/1b4e28ba-2fa1-41d2-883f-0016d3cca427?token=tok_abc&w=2`;
    const params = {
      SequenceNumber: '3', CallStatus: 'completed', Empty: '',
      CallSid: VECTOR_CALL_SID, AccountSid: VECTOR_ACCOUNT_SID,
    };
    expect(twilioSignedString(url, params)).toBe(
      `${url}AccountSid${VECTOR_ACCOUNT_SID}CallSid${VECTOR_CALL_SID}CallStatuscompletedEmptySequenceNumber3`,
    );
    expect(signTwilioRequest('0123456789abcdef0123456789abcdef', url, params)).toBe('MYGjy2Yi3P/A3cjc4x5fa5Gahy4=');
    // The WebSocket handshake: the stream URL alone (same command, the URL as the string).
    expect(signTwilioRequest('0123456789abcdef0123456789abcdef', 'wss://agency.test/api/v1/webrtc-call/1b4e28ba-2fa1-41d2-883f-0016d3cca427/pstn-stream/ptok/1', {}))
      .toBe('5/e83YLRzUmXLtP6OHN51O04hGU=');
  });

  it('applies Twilio`s URL rules: an https port and credentials are dropped, nothing else is touched', () => {
    expect(twilioSigningUrl('https://agency.test:8443/a?b=1')).toBe('https://agency.test/a?b=1');
    expect(twilioSigningUrl('http://agency.test:8080/a')).toBe('http://agency.test:8080/a');
    expect(twilioSigningUrl('https://user:pw@Agency.Test/A%2f?x=1')).toBe('https://Agency.Test/A%2f?x=1');
    expect(signTwilioRequest('k', 'https://agency.test:8443/a', { A: '1' })).toBe(signTwilioRequest('k', 'https://agency.test/a', { A: '1' }));
  });

  it('a repeated param contributes each value, sorted', () => {
    expect(twilioSignedString('https://x.test/', { B: ['2', '1'], A: 'z' })).toBe('https://x.test/AzB1B2');
  });
});

describe('the mock`s TwiML reader', () => {
  it('reads the answer document of docs/twilio.md §2.4', () => {
    const r = parseTwiml(`<?xml version="1.0" encoding="UTF-8"?>
      <Response>
        <Start><Recording recordingStatusCallback="https://agency.test/r?token=t&amp;w=1" recordingStatusCallbackEvent="completed" channels="mono" trim="do-not-trim"/></Start>
        <!-- the stream -->
        <Connect><Stream url="wss://agency.test/api/v1/webrtc-call/x/pstn-stream/tok/1"><Parameter name="a" value="b"/></Stream></Connect>
      </Response>`);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.root.children.map((c) => c.name)).toEqual(['Start', 'Connect']);
    expect(r.root.children[0]!.children[0]!.attrs['recordingStatusCallback']).toBe('https://agency.test/r?token=t&w=1');
    expect(r.root.children[1]!.children[0]!.children[0]!.attrs).toEqual({ name: 'a', value: 'b' });
  });

  it.each([
    ['not a Response', '<Reply><Hangup/></Reply>'],
    ['unclosed', '<Response><Say>hi</Response>'],
    ['not XML', '{"plan":"stream"}'],
    ['empty', ''],
  ])('refuses a document that is %s', (_n, xml) => {
    expect(parseTwiml(xml).ok).toBe(false);
  });
});

describe('the mock`s REST', () => {
  let carrier: MockTwilioCarrier;
  let tenantSid: string;
  beforeAll(async () => {
    carrier = new MockTwilioCarrier({
      accounts: [
        { friendlyName: 'service', numbers: [{ phoneNumber: '+14155550001' }] },
        {
          friendlyName: 'tenant',
          numbers: [1, 2, 3, 4, 5].map((i) => ({ phoneNumber: `+1415555010${i}`, ...(i === 4 ? { voice: false } : {}) })),
        },
      ],
    });
    tenantSid = [...carrier.accounts.keys()][1]!;
    await carrier.start();
  });
  afterAll(async () => { await carrier.stop(); });
  beforeEach(() => { carrier.reset(); carrier.setScript(undefined); });

  it('each account has its own SID and token, in Twilio`s shapes', () => {
    const [a, b] = [...carrier.accounts.values()];
    expect(a!.sid).toMatch(SID_PATTERN.AC);
    expect(b!.sid).toMatch(SID_PATTERN.AC);
    expect(a!.sid).not.toBe(b!.sid);
    expect(a!.authToken).toMatch(/^[0-9a-f]{32}$/);
    expect(a!.authToken).not.toBe(b!.authToken);
  });

  it('the account fetch: 200 with its status (and the token, as Twilio returns it); auth refusals are 401 20003', async () => {
    const ok = await api(carrier, 'GET', '.json');
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ sid: carrier.accountSid, status: 'active', type: 'Full', auth_token: carrier.authToken });

    const wrong = await api(carrier, 'GET', '.json', undefined, { token: 'f'.repeat(32) });
    expect(wrong.status).toBe(401);
    expect(wrong.json).toMatchObject({ code: 20003, status: 401, more_info: 'https://www.twilio.com/docs/errors/20003' });
    expect((await api(carrier, 'GET', '.json', undefined, { auth: false })).status).toBe(401);
    // The tenant's token on the service's SID is not the service's pair.
    expect((await api(carrier, 'GET', '.json', undefined, { token: carrier.account(tenantSid).authToken })).status).toBe(401);
    expect(carrier.requestsTo('account').map((r) => r.authorized)).toEqual([true, false, false, false]);
  });

  it('the account fetch names its owner: a main account itself, a subaccount its parent (`ownerSid`)', async () => {
    expect((await api(carrier, 'GET', '.json')).json['owner_account_sid']).toBe(carrier.accountSid);
    const sub = carrier.addAccount({ ownerSid: carrier.accountSid });
    const r = await api(carrier, 'GET', '.json', undefined, { sid: sub.sid });
    expect(r.json).toMatchObject({ sid: sub.sid, owner_account_sid: carrier.accountSid });
  });

  it('a valid pair for one account cannot read another account`s path (404 20404)', async () => {
    const r = await api(carrier, 'GET', '/IncomingPhoneNumbers.json', undefined, { pathSid: tenantSid });
    expect(r.status).toBe(404);
    expect(r.json['code']).toBe(20404);
  });

  it('a suspended account: the fetch says so (200); a dial is refused 401 20005', async () => {
    const acct = carrier.account(tenantSid);
    acct.status = 'suspended';
    try {
      expect((await api(carrier, 'GET', '.json', undefined, { sid: tenantSid })).json['status']).toBe('suspended');
      const dial = await api(carrier, 'POST', '/Calls.json', dialForm(randomUUID(), { From: '+14155550101' }), { sid: tenantSid });
      expect(dial.status).toBe(401);
      expect(dial.json['code']).toBe(20005);
    } finally {
      acct.status = 'active';
    }
  });

  it('a create-call: 201 queued with a CA sid, the form read as Twilio reads it (StatusCallbackEvent repeated)', async () => {
    const callId = randomUUID();
    const r = await api(carrier, 'POST', '/Calls.json', dialForm(callId));
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ account_sid: carrier.accountSid, status: 'queued', direction: 'outbound-api', to: '+919812345678', from: '+14155550001' });
    expect(r.json['sid']).toMatch(SID_PATTERN.CA);
    const call = carrier.calls.get(callId)!;
    expect(call.sid).toBe(r.json['sid']);
    expect(call.request).toMatchObject({ StatusCallbackEvent: ['ringing', 'completed'], Timeout: 45, TimeLimit: 600, Method: 'POST' });
    const [req] = carrier.requestsTo('create_call');
    expect(req).toMatchObject({ method: 'POST', status: 201, authorized: true, accountSid: carrier.accountSid });
    expect(req!.body['StatusCallbackEvent']).toEqual(['ringing', 'completed']);
    // Space-separated in one value is read the same.
    const r2 = await api(carrier, 'POST', '/Calls.json', dialForm(randomUUID(), { StatusCallbackEvent: 'ringing completed' }));
    expect(carrier.callBySid(r2.json['sid'] as string)!.request.StatusCallbackEvent).toEqual(['ringing', 'completed']);
  });

  it.each<[string, Form, number]>([
    ['no To', { To: null }, 21201],
    ['no From', { From: null }, 21213],
    ['a To that is not E.164', { To: '919812345678' }, 21211],
    ['a sip: To', { To: 'sip:x@evil.test' }, 21211],
    ['a client: To', { To: 'client:alice' }, 21211],
    ['a From that is not E.164', { From: '14155550001' }, 21212],
    ['no Url', { Url: null }, 21205],
    ['a Url that is not a URL', { Url: '/relative' }, 21205],
    ['inline Twiml (TW7)', { Twiml: '<Response/>' }, 21205],
    ['a StatusCallback that is not a URL', { StatusCallback: 'nope' }, 21609],
    ['an unknown StatusCallbackEvent', { StatusCallbackEvent: ['ringing', 'hangup'] }, 21626],
    ['Timeout 0', { Timeout: '0' }, 21216],
    ['Timeout 601', { Timeout: '601' }, 21216],
    ['Timeout 4.5', { Timeout: '4.5' }, 21216],
    ['TimeLimit 0', { TimeLimit: '0' }, 21217],
    ['TimeLimit over a day', { TimeLimit: '86401' }, 21217],
  ])('a create-call with %s is 400 with Twilio`s code', async (_n, over, code) => {
    const r = await api(carrier, 'POST', '/Calls.json', dialForm(randomUUID(), over));
    expect(r.status).toBe(400);
    expect(r.json).toMatchObject({ code, status: 400 });
    expect(carrier.callOrder).toHaveLength(0);
  });

  it('with callerIds `owned`, a From not on the account is 400 21210', async () => {
    const strict = new MockTwilioCarrier({ callerIds: 'owned', accounts: [{ numbers: [{ phoneNumber: '+14155550001' }] }] });
    await strict.start();
    try {
      expect((await api(strict, 'POST', '/Calls.json', dialForm(randomUUID()))).status).toBe(201);
      const r = await api(strict, 'POST', '/Calls.json', dialForm(randomUUID(), { From: '+14155559999' }));
      expect(r.json).toMatchObject({ status: 400, code: 21210 });
    } finally {
      await strict.stop();
    }
  });

  it('the transport refuses any host but api.twilio.com', async () => {
    await expect(carrier.fetch('https://api.twilio.com.evil.test/2010-04-01/Accounts.json', { method: 'GET' })).rejects.toThrow(/not for Twilio/);
    await expect(carrier.fetch('http://api.twilio.com/2010-04-01/Accounts.json', { method: 'GET' })).rejects.toThrow(/not for Twilio/);
    await expect(carrier.fetch(new URL('http://127.0.0.1:1/'), { method: 'GET' })).rejects.toThrow(/not for Twilio/);
    expect(carrier.offHost).toHaveLength(3);
    expect(TWILIO_API_BASE).toBe('https://api.twilio.com');
  });

  it.each([
    ['401', { kind: 'status', status: 401 } as const, 401, 20003],
    ['429', { kind: 'status', status: 429 } as const, 429, 20429],
    ['500', { kind: 'status', status: 500 } as const, 500, 20500],
    ['503', { kind: 'status', status: 503 } as const, 503, 20503],
    ['403 with its own code', { kind: 'status', status: 403, code: 21215 } as const, 403, 21215],
  ])('an injected %s answers with Twilio`s error body, once, and places no call', async (_n, fault, status, code) => {
    carrier.injectFault('create_call', fault);
    const r = await api(carrier, 'POST', '/Calls.json', dialForm(randomUUID()));
    expect(r.status).toBe(status);
    expect(r.json).toMatchObject({ code, status });
    expect(carrier.callOrder).toHaveLength(0);
    expect(carrier.requestsTo('create_call')[0]!.fault).toBe('status');
    expect((await api(carrier, 'POST', '/Calls.json', dialForm(randomUUID()))).status).toBe(201);
  });

  it('a fault for one account leaves the other alone', async () => {
    carrier.injectFault('create_call', { kind: 'status', status: 429 }, { accountSid: tenantSid });
    expect((await api(carrier, 'POST', '/Calls.json', dialForm(randomUUID()))).status).toBe(201);
    expect((await api(carrier, 'POST', '/Calls.json', dialForm(randomUUID(), { From: '+14155550101' }), { sid: tenantSid })).status).toBe(429);
  });

  it('hang (the client`s timeout fires), malformed, reset, latency and rewrite', async () => {
    carrier.injectFault('create_call', { kind: 'hang' });
    await expect(api(carrier, 'POST', '/Calls.json', dialForm(randomUUID()), { signal: AbortSignal.timeout(200) })).rejects.toThrow();

    carrier.injectFault('create_call', { kind: 'malformed' });
    const bad = await api(carrier, 'POST', '/Calls.json', dialForm(randomUUID()));
    expect(bad.status).toBe(201);
    expect(() => JSON.parse(bad.text) as unknown).toThrow();

    carrier.injectFault('account', { kind: 'reset' });
    await expect(api(carrier, 'GET', '.json')).rejects.toThrow();

    carrier.injectFault('account', { kind: 'latency', ms: 120 });
    const t0 = Date.now();
    expect((await api(carrier, 'GET', '.json')).status).toBe(200);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(100);

    carrier.injectFault('account', { kind: 'rewrite', edit: (b) => ({ ...b, status: 'closed' }) });
    expect((await api(carrier, 'GET', '.json')).json['status']).toBe('closed');
    expect(carrier.requestsTo('create_call').map((r) => r.fault)).toEqual(['hang', 'malformed']);
  });

  it('fetch and update a call; an ended call is 400 21220; an unknown one 404 20404', async () => {
    const r = await api(carrier, 'POST', '/Calls.json', dialForm(randomUUID()));
    const sid = r.json['sid'] as string;
    expect((await api(carrier, 'GET', `/Calls/${sid}.json`)).json).toMatchObject({ sid, status: 'queued', duration: null });
    // Cancelled while still queued: canceled, and no status callback (checked on Twilio).
    const upd = await api(carrier, 'POST', `/Calls/${sid}.json`, { Status: 'completed' });
    expect(upd.status).toBe(200);
    expect(upd.json).toMatchObject({ sid, status: 'canceled', duration: '0' });
    await carrier.settled();
    expect(carrier.callBySid(sid)!.callbacks).toEqual([]);
    expect(carrier.callBySid(sid)!.canceledByApi).toBe(true);
    const again = await api(carrier, 'POST', `/Calls/${sid}.json`, { Status: 'completed' });
    expect(again.json).toMatchObject({ status: 400, code: 21220 });
    expect((await api(carrier, 'POST', `/Calls/${sid}.json`, { Status: 'ringing' })).json['code']).toBe(21218);
    const unknown = await api(carrier, 'GET', `/Calls/CA${'0'.repeat(32)}.json`);
    expect(unknown.json).toMatchObject({ status: 404, code: 20404 });
    // Another account's call is not found under this one.
    expect((await api(carrier, 'GET', `/Calls/${sid}.json`, undefined, { sid: tenantSid })).status).toBe(404);
  });

  it('a recording is started only on a live call (400 21220)', async () => {
    const sid = (await api(carrier, 'POST', '/Calls.json', dialForm(randomUUID()))).json['sid'] as string;
    const r = await api(carrier, 'POST', `/Calls/${sid}/Recordings.json`, { RecordingStatusCallback: `${HOOKS}/r`, RecordingChannels: 'mono' });
    expect(r.json).toMatchObject({ status: 400, code: 21220 });
  });

  it('the number list pages by next_page_uri, which a client follows as given', async () => {
    const pages: Array<Record<string, unknown>> = [];
    let next: string | null = `/IncomingPhoneNumbers.json?PageSize=2`;
    let path = carrier.apiUrl(next, tenantSid);
    for (;;) {
      const res = await carrier.fetch(path, { method: 'GET', headers: { authorization: carrier.basicAuth(tenantSid) } });
      expect(res.status).toBe(200);
      const body = await res.json() as Record<string, unknown>;
      pages.push(body);
      next = body['next_page_uri'] as string | null;
      if (!next) break;
      expect(next).toMatch(new RegExp(`^/2010-04-01/Accounts/${tenantSid}/IncomingPhoneNumbers\\.json\\?`));
      path = `${TWILIO_API_BASE}${next}`;
    }
    expect(pages.map((p) => p['page'])).toEqual([0, 1, 2]);
    expect(pages.map((p) => (p['incoming_phone_numbers'] as unknown[]).length)).toEqual([2, 2, 1]);
    const all = pages.flatMap((p) => p['incoming_phone_numbers'] as Array<Record<string, unknown>>);
    expect(all.map((n) => n['phone_number'])).toEqual(['+14155550101', '+14155550102', '+14155550103', '+14155550104', '+14155550105']);
    expect(all[3]).toMatchObject({ account_sid: tenantSid, capabilities: { voice: false } });
    expect(all[0]!['sid']).toMatch(SID_PATTERN.PN);
    expect(pages[2]!['next_page_uri']).toBeNull();

    const one = await api(carrier, 'GET', '/IncomingPhoneNumbers.json?PhoneNumber=%2B14155550103', undefined, { sid: tenantSid });
    expect((one.json['incoming_phone_numbers'] as unknown[])).toHaveLength(1);
    expect((await api(carrier, 'GET', '/IncomingPhoneNumbers.json?PageSize=0', undefined, { sid: tenantSid })).status).toBe(400);
    expect((await api(carrier, 'GET', '/IncomingPhoneNumbers.json?PageSize=2&Page=1&PageToken=PAnope', undefined, { sid: tenantSid })).status).toBe(400);
  });

  it('Applications: create, list by FriendlyName, fetch, update, link a number, delete (the number is left with none)', async () => {
    const created = await api(carrier, 'POST', '/Applications.json', {
      FriendlyName: 'inbound-cred-1', VoiceUrl: `${HOOKS}/inbound-answer/cred-1?token=x`, VoiceMethod: 'POST',
      StatusCallback: `${HOOKS}/inbound-status/cred-1?token=x`, StatusCallbackMethod: 'POST', VoiceFallbackUrl: `${HOOKS}/inbound-fallback`,
    }, { sid: tenantSid });
    expect(created.status).toBe(201);
    const ap = created.json['sid'] as string;
    expect(ap).toMatch(SID_PATTERN.AP);
    expect(created.json).toMatchObject({ friendly_name: 'inbound-cred-1', voice_url: `${HOOKS}/inbound-answer/cred-1?token=x`, account_sid: tenantSid });
    await api(carrier, 'POST', '/Applications.json', { FriendlyName: 'something-else' }, { sid: tenantSid });

    const byName = await api(carrier, 'GET', '/Applications.json?FriendlyName=inbound-cred-1', undefined, { sid: tenantSid });
    expect((byName.json['applications'] as Array<{ sid: string }>).map((a) => a.sid)).toEqual([ap]);
    // The service account has none of the tenant's apps.
    expect((await api(carrier, 'GET', '/Applications.json')).json['applications']).toEqual([]);
    expect((await api(carrier, 'GET', `/Applications/${ap}.json`)).status).toBe(404);

    const upd = await api(carrier, 'POST', `/Applications/${ap}.json`, { VoiceUrl: `${HOOKS}/inbound-answer/cred-1?token=y` }, { sid: tenantSid });
    expect(upd.json['voice_url']).toBe(`${HOOKS}/inbound-answer/cred-1?token=y`);
    expect((await api(carrier, 'POST', `/Applications/${ap}.json`, { VoiceUrl: 'nope' }, { sid: tenantSid })).status).toBe(400);

    const pn = carrier.number('+14155550101', tenantSid)!.sid;
    expect((await api(carrier, 'POST', `/IncomingPhoneNumbers/${pn}.json`, { VoiceApplicationSid: `AP${'1'.repeat(32)}` }, { sid: tenantSid })).status).toBe(400);
    const linked = await api(carrier, 'POST', `/IncomingPhoneNumbers/${pn}.json`, { VoiceApplicationSid: ap }, { sid: tenantSid });
    expect(linked.json).toMatchObject({ sid: pn, voice_application_sid: ap });
    expect((await api(carrier, 'GET', `/IncomingPhoneNumbers/${pn}.json`, undefined, { sid: tenantSid })).json['voice_application_sid']).toBe(ap);

    expect((await api(carrier, 'DELETE', `/Applications/${ap}.json`, undefined, { sid: tenantSid })).status).toBe(204);
    expect((await api(carrier, 'GET', `/Applications/${ap}.json`, undefined, { sid: tenantSid })).status).toBe(404);
    expect((await api(carrier, 'GET', `/IncomingPhoneNumbers/${pn}.json`, undefined, { sid: tenantSid })).json['voice_application_sid']).toBe('');
  });

  it('clearing VoiceApplicationSid with an empty value', async () => {
    const app = carrier.addApplication(tenantSid, { friendlyName: 'x', voiceUrl: `${HOOKS}/a` });
    const n = carrier.number('+14155550102', tenantSid)!;
    n.voiceApplicationSid = app.sid;
    const r = await api(carrier, 'POST', `/IncomingPhoneNumbers/${n.sid}.json`, { VoiceApplicationSid: '' }, { sid: tenantSid });
    expect(r.json['voice_application_sid']).toBe('');
    expect(n.voiceApplicationSid).toBeNull();
  });

  it('a SIP trunk and an App exclude each other, as at Twilio: setting the App clears the trunk, attaching the trunk clears the App', async () => {
    const app = carrier.addApplication(tenantSid, { friendlyName: 'y', voiceUrl: `${HOOKS}/a` });
    const trunk = `TK${'5e'.repeat(16)}`;
    const n = carrier.number('+14155550102', tenantSid)!;
    n.voiceApplicationSid = app.sid;
    carrier.attachNumberToTrunk('+14155550102', trunk, tenantSid);
    expect(n).toMatchObject({ trunkSid: trunk, voiceApplicationSid: null });
    // Clearing the App (empty) leaves the trunk.
    await api(carrier, 'POST', `/IncomingPhoneNumbers/${n.sid}.json`, { VoiceApplicationSid: '' }, { sid: tenantSid });
    expect(n.trunkSid).toBe(trunk);
    const r = await api(carrier, 'POST', `/IncomingPhoneNumbers/${n.sid}.json`, { VoiceApplicationSid: app.sid }, { sid: tenantSid });
    expect(r.json).toMatchObject({ voice_application_sid: app.sid, trunk_sid: null });
    expect(n.trunkSid).toBeNull();
  });

  it('a number taken off its trunk is on no App; one pointed at another App in the console is on it (and off any trunk)', async () => {
    const ours = carrier.addApplication(tenantSid, { friendlyName: 'ours', voiceUrl: `${HOOKS}/a` });
    const theirs = carrier.addApplication(tenantSid, { friendlyName: 'theirs', voiceUrl: 'https://ivr.example.net/a' });
    const trunk = `TK${'5e'.repeat(16)}`;
    const n = carrier.number('+14155550102', tenantSid)!;
    n.voiceApplicationSid = ours.sid;
    carrier.attachNumberToTrunk('+14155550102', trunk, tenantSid);
    carrier.detachNumberFromTrunk('+14155550102', tenantSid);
    expect(n).toMatchObject({ trunkSid: null, voiceApplicationSid: null });
    const read = await api(carrier, 'GET', `/IncomingPhoneNumbers/${n.sid}.json`, undefined, { sid: tenantSid });
    expect(read.json).toMatchObject({ voice_application_sid: '', trunk_sid: null });

    carrier.attachNumberToTrunk('+14155550102', trunk, tenantSid);
    carrier.pointNumberAt('+14155550102', theirs.sid, tenantSid);
    expect(n).toMatchObject({ trunkSid: null, voiceApplicationSid: theirs.sid });
    expect(() => carrier.pointNumberAt('+14155550102', `AP${'00'.repeat(16)}`, tenantSid)).toThrow(/no App/);
    expect(carrier.requests.filter((r) => r.route === 'update_number')).toEqual([]);
  });
});

// ── Scripted calls against a bare answer server ──────────────────────────────

interface Post { path: string; params: Record<string, string>; headers: http.IncomingHttpHeaders; signatureOk: boolean; status: number }

describe('scripted calls against a bare server', () => {
  let server: http.Server;
  let wss: WebSocketServer;
  let origin: string;
  let carrier: MockTwilioCarrier;
  let tenantSid: string;
  const posts: Post[] = [];
  const sockets: Array<{ path: string; signatureOk: boolean; frames: Array<Record<string, unknown>>; ws: WebSocket }> = [];
  /** How the bare server answers `…/webrtc-answer/:id` and the inbound answer: TwiML, or a status. */
  let answer: (callId: string) => { status: number; body: string } = (id) => ({ status: 200, body: twimlFor(id) });
  /** What the bare server does with each frame from the carrier. */
  let onFrame: (ws: WebSocket, f: Record<string, unknown>, s: { streamSid: string | null }) => void = echo;
  /** The HTTP status the bare server answers a status or recording callback with. */
  let callbackStatus: (p: Post) => number = () => 204;

  function twimlFor(callId: string, opts: { record?: boolean; streamUrl?: string } = {}): string {
    const stream = opts.streamUrl ?? `wss://agency.test/api/v1/webrtc-call/${callId}/pstn-stream/ptok-${callId.slice(0, 4)}/1`;
    const rec = opts.record === false ? '' : `<Start><Recording recordingStatusCallback="${HOOKS}/webrtc-recording/${callId}?token=t&amp;w=1" recordingStatusCallbackEvent="completed" channels="mono" trim="do-not-trim"/></Start>`;
    return `<?xml version="1.0" encoding="UTF-8"?><Response>${rec}<Connect><Stream url="${stream}"/></Connect></Response>`;
  }

  function echo(ws: WebSocket, f: Record<string, unknown>, s: { streamSid: string | null }): void {
    if (f['event'] === 'start') s.streamSid = f['streamSid'] as string;
    if (f['event'] === 'media') ws.send(JSON.stringify({ event: 'media', streamSid: s.streamSid, media: { payload: (f['media'] as { payload: string }).payload } }));
  }

  /**
   * An independent check, Twilio's algorithm written again inline: against the token of the
   * account the callback names (`AccountSid`), or any account's for the handshake (no params).
   */
  function signatureOk(url: string, params: Record<string, string>, header: string | string[] | undefined): boolean {
    const accountSid = params['AccountSid'];
    const tokens = [...carrier.accounts.values()].filter((a) => accountSid === undefined || a.sid === accountSid).map((a) => a.authToken);
    const data = url + Object.keys(params).sort().map((k) => k + params[k]).join('');
    return tokens.some((t) => createHmac('sha1', t).update(data).digest('base64') === header);
  }

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const params = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString()));
        const path = req.url ?? '';
        const post: Post = { path, params, headers: req.headers, signatureOk: signatureOk(`${PUBLIC}${path}`, params, req.headers['x-twilio-signature']), status: 0 };
        posts.push(post);
        if (path.includes('/webrtc-answer/') || path.includes('/inbound-answer/') || path.includes('/inbound-fallback')) {
          const a = answer(path.split('?')[0]!.split('/').at(-1)!);
          post.status = a.status;
          res.writeHead(a.status, { 'content-type': 'text/xml' });
          res.end(a.body);
          return;
        }
        post.status = callbackStatus(post);
        res.writeHead(post.status);
        res.end();
      });
    });
    wss = new WebSocketServer({ server });
    wss.on('connection', (ws: WebSocket, req) => {
      const entry = {
        path: req.url ?? '', ws, frames: [] as Array<Record<string, unknown>>,
        signatureOk: signatureOk(`wss://agency.test${req.url ?? ''}`, {}, req.headers['x-twilio-signature']),
      };
      sockets.push(entry);
      const state = { streamSid: null as string | null };
      ws.on('message', (raw) => {
        const f = JSON.parse(raw.toString()) as Record<string, unknown>;
        entry.frames.push(f);
        onFrame(ws, f, state);
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    carrier = new MockTwilioCarrier({
      targetOrigin: () => origin,
      accounts: [{ numbers: [{ phoneNumber: '+14155550001' }] }, { numbers: [{ phoneNumber: '+14155550101' }], callsPerSecond: 5 }],
    });
    tenantSid = [...carrier.accounts.keys()][1]!;
    await carrier.start();
  });
  afterAll(async () => {
    await carrier.stop();
    for (const c of wss.clients) c.terminate();
    await new Promise<void>((r) => wss.close(() => r()));
    await new Promise<void>((r) => server.close(() => r()));
  });
  beforeEach(() => {
    carrier.reset();
    posts.length = 0;
    sockets.length = 0;
    answer = (id) => ({ status: 200, body: twimlFor(id) });
    onFrame = echo;
    callbackStatus = () => 204;
    carrier.setAutoRecordingCallbacks(true);
  });

  async function place(script: TwilioCallScript | ((callId: string) => TwilioCallScript), opts: { sid?: string; form?: Form } = {}): Promise<TwilioCall> {
    const callId = randomUUID();
    carrier.setScript((_d, ctx) => (typeof script === 'function' ? script(ctx.callId) : script));
    const from = opts.sid === tenantSid ? '+14155550101' : '+14155550001';
    const r = await api(carrier, 'POST', '/Calls.json', dialForm(callId, { From: from, ...opts.form }), opts.sid ? { sid: opts.sid } : {});
    expect(r.status).toBe(201);
    return carrier.calls.get(callId)!;
  }

  const route = (p: Post): string => `${p.path.split('?')[0]!.split('/').at(-2)}:${p.params['CallStatus'] ?? p.params['RecordingStatus']}`;

  it('ring, answer (TwiML followed), path-token stream, media both ways, customer hangs up: each callback signed', async () => {
    const pattern = [true, false, true, true, false, true];
    const call = await place({
      name: 'answered',
      steps: [
        { do: 'ring' },
        { do: 'answer' },
        { do: 'connect' },
        { do: 'start' },
        { do: 'media', pattern, frameMs: 5 },
        { do: 'waitFor', until: (c) => c.receivedMedia.length === pattern.length, what: 'echoes' },
        { do: 'hangup' },
      ],
    });
    await carrier.settled();
    expect(call.errors).toEqual([]);
    expect(posts.map(route)).toEqual(['webrtc-status:ringing', 'webrtc-answer:in-progress', 'webrtc-status:completed', 'webrtc-recording:completed']);
    expect(posts.every((p) => p.signatureOk), JSON.stringify(posts.map((p) => p.path))).toBe(true);
    expect(posts.map((p) => p.headers['x-twilio-signature'])).toEqual(call.callbacks.map((c) => c.signature));
    expect(new Set(posts.map((p) => p.headers['i-twilio-idempotency-token'])).size).toBe(4);
    expect(posts[1]!.params).toMatchObject({
      AccountSid: carrier.accountSid, ApiVersion: '2010-04-01', CallSid: call.sid, Direction: 'outbound-api', From: '+14155550001', To: '+919812345678',
    });
    expect(posts[0]!.params).toMatchObject({ CallbackSource: 'call-progress-events', SequenceNumber: '0' });
    expect(posts[2]!.params).toMatchObject({ SequenceNumber: '1', SipResponseCode: '200' });
    expect(Number(posts[2]!.params['CallDuration'])).toBeGreaterThanOrEqual(0);
    expect(posts[2]!.params['Timestamp']).toMatch(/^\w{3}, \d{2} \w{3} \d{4} \d{2}:\d{2}:\d{2} \+0000$/);

    // The recording: started by <Start><Recording> (its URL XML-unescaped), posted after the terminal, media behind Basic auth.
    const rec = call.recordings[0]!;
    expect(rec).toMatchObject({ source: 'StartCallRecordingTwiML', status: 'completed', callbackUrl: `${HOOKS}/webrtc-recording/${call.callId}?token=t&w=1` });
    expect(posts[3]!.params).toMatchObject({
      AccountSid: carrier.accountSid, CallSid: call.sid, RecordingSid: rec.sid, RecordingStatus: 'completed', RecordingChannels: '1',
      RecordingUrl: `https://api.twilio.com/2010-04-01/Accounts/${carrier.accountSid}/Recordings/${rec.sid}`,
    });
    expect(rec.sid).toMatch(SID_PATTERN.RE);
    const media = await carrier.fetch(`${TWILIO_API_BASE}/2010-04-01/Accounts/${carrier.accountSid}/Recordings/${rec.sid}.mp3`, {
      headers: { authorization: carrier.basicAuth() },
    });
    expect(media.status).toBe(200);
    expect(media.headers.get('content-type')).toBe('audio/mpeg');
    expect((await media.arrayBuffer()).byteLength).toBeGreaterThan(100);
    expect((await carrier.fetch(`${TWILIO_API_BASE}/2010-04-01/Accounts/${carrier.accountSid}/Recordings/${rec.sid}.mp3`, {})).status).toBe(401);
    const other = await carrier.fetch(`${TWILIO_API_BASE}/2010-04-01/Accounts/${tenantSid}/Recordings/${rec.sid}.mp3`, { headers: { authorization: carrier.basicAuth(tenantSid) } });
    expect(other.status).toBe(404);
    expect(carrier.mediaFetches.map((f) => f.status)).toEqual([200, 404]);

    // The stream: the path-token URL, the handshake signed, connected → start → media → stop.
    expect(call.streamUrl).toBe(`wss://agency.test/api/v1/webrtc-call/${call.callId}/pstn-stream/ptok-${call.callId.slice(0, 4)}/1`);
    expect(call.streamQueryDropped).toBe(false);
    const [sock] = sockets;
    expect(sock!.path).toBe(`/api/v1/webrtc-call/${call.callId}/pstn-stream/ptok-${call.callId.slice(0, 4)}/1`);
    expect(sock!.signatureOk).toBe(true);
    const events = sock!.frames.map((f) => f['event']);
    expect(events).toEqual(['connected', 'start', ...pattern.map(() => 'media'), 'stop']);
    expect(sock!.frames[0]).toEqual({ event: 'connected', protocol: 'Call', version: '1.0.0' });
    expect(sock!.frames[1]).toEqual({
      event: 'start', sequenceNumber: '1', streamSid: call.streamSid,
      start: {
        accountSid: carrier.accountSid, streamSid: call.streamSid, callSid: call.sid, tracks: ['inbound'],
        mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 }, customParameters: {},
      },
    });
    expect(call.streamSid).toMatch(SID_PATTERN.MZ);
    expect(sock!.frames[2]).toMatchObject({ event: 'media', sequenceNumber: '2', streamSid: call.streamSid, media: { track: 'inbound', chunk: '1', timestamp: '0' } });
    expect(sock!.frames.at(-1)).toEqual({ event: 'stop', sequenceNumber: String(pattern.length + 2), streamSid: call.streamSid, stop: { accountSid: carrier.accountSid, callSid: call.sid } });
    expect(call.receivedMedia.map(isLoudMulaw)).toEqual(pattern);
    expect(Buffer.compare(call.receivedMedia[0]!, mulawFrame(0, true))).toBe(0);
    expect(call.frameProblems).toEqual([]);
    expect(call.closedBy).toBe('carrier');
    expect(call.verbs).toEqual(['Start/Recording', 'Connect/Stream']);
    expect((await api(carrier, 'GET', `/Calls/${call.sid}.json`)).json).toMatchObject({ status: 'completed' });
  });

  it('media frames are paced at 20 ms', async () => {
    const call = await place({ name: 'paced', steps: [{ do: 'answer' }, { do: 'connect' }, { do: 'start' }, { do: 'media', pattern: Array(10).fill(true) as boolean[] }, { do: 'hangup' }] });
    const t0 = Date.now();
    await carrier.settled();
    expect(call.mediaSentPattern).toHaveLength(10);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(170);
  });

  it('a stream URL with a query: Twilio drops it, so the token never reaches the server', async () => {
    answer = (id) => ({ status: 200, body: twimlFor(id, { record: false, streamUrl: `wss://agency.test/api/v1/webrtc-call/${id}/pstn-stream?token=p&amp;w=1` }) });
    const call = await place({ name: 'query', steps: [{ do: 'answer' }, { do: 'connect' }, { do: 'close' }] });
    await carrier.settled();
    expect(call.streamUrl).toBe(`wss://agency.test/api/v1/webrtc-call/${call.callId}/pstn-stream?token=p&w=1`);
    expect(call.streamQueryDropped).toBe(true);
    expect(sockets[0]!.path).toBe(`/api/v1/webrtc-call/${call.callId}/pstn-stream`);
  });

  it.each([
    ['busy', 'busy', '486'],
    ['no-answer', 'no-answer', '487'],
    ['failed', 'failed', '503'],
  ] as const)('%s: the terminal status after a ring, no answer fetched', async (_n, status, sip) => {
    const call = await place({ name: status, steps: [{ do: 'ring' }, { do: 'hangup', status }] });
    await carrier.settled();
    expect(posts.map(route)).toEqual(['webrtc-status:ringing', `webrtc-status:${status}`]);
    expect(posts[1]!.params).toMatchObject({ SipResponseCode: sip, CallDuration: '0' });
    expect(call.answered).toBe(false);
    expect((await api(carrier, 'GET', `/Calls/${call.sid}.json`)).json).toMatchObject({ status, duration: '0' });
  });

  it('our REST hangup of a live call: stop, the socket closed, then completed and the recording', async () => {
    const call = await place({ name: 'live', steps: [{ do: 'ring' }, { do: 'answer' }, { do: 'connect' }, { do: 'start' }, { do: 'mediaBackground', pattern: [true, false] }, { do: 'waitForEnd' }, { do: 'answer' }] });
    await vi.waitFor(() => expect(call.mediaSentPattern.length).toBeGreaterThan(3));
    const r = await api(carrier, 'POST', `/Calls/${call.sid}.json`, { Status: 'completed' });
    expect(r.json).toMatchObject({ status: 'completed' });
    await carrier.settled();
    expect(call.hungUpByApi).toBe(true);
    expect(sockets[0]!.frames.at(-1)!['event']).toBe('stop');
    expect(posts.map(route)).toEqual(['webrtc-status:ringing', 'webrtc-answer:in-progress', 'webrtc-status:completed', 'webrtc-recording:completed']);
    // A step that needs a live call is skipped once it has ended.
    expect(call.skippedSteps).toEqual(['answer']);
    expect(call.apiUpdates).toMatchObject([{ asked: 'completed', was: 'in-progress' }]);
  });

  it('Status=canceled leaves a live call alone; Status=completed while ringing cancels it', async () => {
    let go = false;
    const live = await place({ name: 'live', steps: [{ do: 'answer' }, { do: 'waitFor', until: () => go }, { do: 'hangup' }] });
    await vi.waitFor(() => expect(live.status).toBe('in-progress'));
    expect((await api(carrier, 'POST', `/Calls/${live.sid}.json`, { Status: 'canceled' })).json['status']).toBe('in-progress');
    go = true;
    await carrier.settled();

    posts.length = 0;
    const ringing = await place({ name: 'ringing', steps: [{ do: 'ring' }, { do: 'waitForEnd' }] });
    await vi.waitFor(() => expect(ringing.status).toBe('ringing'));
    expect((await api(carrier, 'POST', `/Calls/${ringing.sid}.json`, { Status: 'completed' })).json['status']).toBe('canceled');
    await carrier.settled();
    expect(ringing.canceledByApi).toBe(true);
    expect(posts.map(route)).toEqual(['webrtc-status:ringing', 'webrtc-status:canceled']);
  });

  it('the server closes the socket: the TwiML after <Connect> runs and the call ends completed', async () => {
    answer = (id) => ({ status: 200, body: `<Response><Connect><Stream url="wss://agency.test/api/v1/webrtc-call/${id}/pstn-stream/t"/></Connect><Say language="en-GB">Goodbye</Say></Response>` });
    onFrame = (ws, f) => { if (f['event'] === 'start') ws.close(1000); };
    const call = await place({ name: 'server closes', steps: [{ do: 'answer' }, { do: 'connect' }, { do: 'start' }, { do: 'waitForEnd' }] });
    await carrier.settled();
    expect(call.closedBy).toBe('server');
    expect(call.said).toEqual([{ text: 'Goodbye', attrs: { language: 'en-GB' } }]);
    expect(call.status).toBe('completed');
    expect(posts.map(route)).toEqual(['webrtc-answer:in-progress', 'webrtc-status:completed']);
  });

  it('a refused answer (<Hangup/>), an answer that fails, and TwiML that does not parse each end the call', async () => {
    answer = () => ({ status: 200, body: '<Response><Hangup/></Response>' });
    const hung = await place({ name: 'hangup twiml', steps: [{ do: 'answer' }, { do: 'connect' }] });
    await carrier.settled();
    expect(hung).toMatchObject({ status: 'completed', twimlError: null, streamUrl: null });
    expect(hung.verbs).toEqual(['Hangup']);
    expect(hung.skippedSteps).toEqual(['connect']);

    answer = () => ({ status: 500, body: 'oops' });
    const failed = await place({ name: '500', steps: [{ do: 'answer' }] });
    await carrier.settled();
    expect(failed.twimlError).toBe('answer HTTP 500');
    expect(failed.status).toBe('completed');

    answer = () => ({ status: 200, body: '<Response><Say>never closed</Response>' });
    const junk = await place({ name: 'junk', steps: [{ do: 'answer' }] });
    await carrier.settled();
    expect(junk.twimlError).toMatch(/^parse:/);
  });

  it('marks come back after the audio before them has played; a clear returns pending marks at once', async () => {
    onFrame = (ws, f, s) => {
      if (f['event'] !== 'start') return;
      s.streamSid = f['streamSid'] as string;
      const frame = mulawFrame(0, true).toString('base64');
      for (let i = 0; i < 10; i++) ws.send(JSON.stringify({ event: 'media', streamSid: s.streamSid, media: { payload: frame } }));
      ws.send(JSON.stringify({ event: 'mark', streamSid: s.streamSid, mark: { name: 'after-200ms' } }));
      for (let i = 0; i < 100; i++) ws.send(JSON.stringify({ event: 'media', streamSid: s.streamSid, media: { payload: frame } }));
      ws.send(JSON.stringify({ event: 'mark', streamSid: s.streamSid, mark: { name: 'after-2.2s' } }));
    };
    const call = await place({ name: 'marks', steps: [{ do: 'answer' }, { do: 'connect' }, { do: 'start' }, { do: 'waitFor', until: (c) => c.marksReceived.length === 2 }] });
    await carrier.settled();
    const t0 = Date.now();
    expect(call.marksEchoed).toEqual([]);
    await vi.waitFor(() => expect(call.marksEchoed).toEqual(['after-200ms']), { timeout: 1000 });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(100);
    sockets[0]!.ws.send(JSON.stringify({ event: 'clear', streamSid: call.streamSid }));
    await vi.waitFor(() => expect(call.marksEchoed).toEqual(['after-200ms', 'after-2.2s']), { timeout: 500 });
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(call.clears).toBe(1);
    const echoed = sockets[0]!.frames.filter((f) => f['event'] === 'mark');
    expect(echoed.map((f) => (f['mark'] as { name: string }).name)).toEqual(['after-200ms', 'after-2.2s']);
    expect(call.frameProblems).toEqual([]);
    await api(carrier, 'POST', `/Calls/${call.sid}.json`, { Status: 'completed' });
    await carrier.settled();
  });

  it('frames Twilio would not take are recorded: no streamSid, another one, an unknown event, a payload that is not base64 μ-law', async () => {
    onFrame = (ws, f) => {
      if (f['event'] !== 'start') return;
      const sid = f['streamSid'];
      ws.send(JSON.stringify({ event: 'media', media: { payload: 'AA==' } }));
      ws.send(JSON.stringify({ event: 'media', streamSid: 'MZother', media: { payload: 'AA==' } }));
      ws.send(JSON.stringify({ event: 'playAudio', streamSid: sid, media: { payload: 'AA==' } }));
      // `Buffer.from(x, 'base64')` decodes each of these to something; Twilio takes none.
      for (const payload of ['', 'not base64!', 'AAA', 'AA=A', ' AAAA', '{"pcm":1}']) {
        ws.send(JSON.stringify({ event: 'media', streamSid: sid, media: { payload } }));
      }
      // Base64 μ-law, any whole number of bytes: taken.
      ws.send(JSON.stringify({ event: 'media', streamSid: sid, media: { payload: mulawFrame(0, true).toString('base64') } }));
      ws.send(JSON.stringify({ event: 'media', streamSid: sid, media: { payload: Buffer.from([0xff, 0x7f, 0x00]).toString('base64') } }));
    };
    const call = await place({ name: 'bad frames', steps: [{ do: 'answer' }, { do: 'connect' }, { do: 'start' }, { do: 'waitFor', until: (c) => c.received.length === 11 }, { do: 'hangup' }] });
    await carrier.settled();
    expect(call.frameProblems).toHaveLength(9);
    expect(call.frameProblems.slice(3).every((p) => p.startsWith('media whose payload is not base64'))).toBe(true);
    expect(call.receivedMedia.map((m) => m.length)).toEqual([160, 3]);
  });

  describe('connection overrides in a callback URL`s fragment', () => {
    const withOverrides = (callId: string, fragment: string): Form => ({ StatusCallback: `${HOOKS}/webrtc-status/${callId}?token=t&w=1${fragment}` });

    it('are read as Twilio documents them, with its defaults (one retry, on a failed connection only)', () => {
      expect(readConnectionOverrides(`${HOOKS}/s?token=t`)).toEqual({ url: `${HOOKS}/s?token=t`, overrides: { retries: 1, policy: new Set(['ct']) }, problems: [] });
      expect(readConnectionOverrides(`${HOOKS}/s?token=t#rc=3&rp=ct,5xx&ct=500&tt=15000`))
        .toEqual({ url: `${HOOKS}/s?token=t`, overrides: { retries: 3, policy: new Set(['ct', '5xx']) }, problems: [] });
      const bad = readConnectionOverrides(`${HOOKS}/s#rc=6&rp=ct,500&xx=1`);
      expect(bad.overrides).toEqual({ retries: 1, policy: new Set(['ct']) });
      expect(bad.problems).toHaveLength(3);
    });

    /** Answer each status callback (by `CallStatus`) with these statuses in turn, then 204. */
    function answerStatusWith(byStatus: Record<string, number[]>): void {
      const left = new Map(Object.entries(byStatus).map(([k, v]) => [k, [...v]]));
      callbackStatus = (p) => left.get(p.params['CallStatus'] ?? '')?.shift() ?? 204;
    }

    it('are never signed and never sent; a 5xx is retried as `rp` says, `rc` times at most, the same bytes each time', async () => {
      answerStatusWith({ ringing: [503, 503], busy: [500, 502, 503] });
      const call = await place({ name: 'retried', steps: [{ do: 'ring' }, { do: 'hangup', status: 'busy' }] },
        { form: withOverrides(randomUUID(), '#rc=2&rp=ct,5xx') });
      await carrier.settled();
      expect(call.errors).toEqual([]);
      // The ring: 503, 503, then taken on the second retry. The terminal: 500, 502, 503: retries spent.
      expect(posts.map((p) => [p.params['CallStatus'], p.status])).toEqual([
        ['ringing', 503], ['ringing', 503], ['ringing', 204], ['busy', 500], ['busy', 502], ['busy', 503],
      ]);
      expect(call.callbacks.map((c) => [c.what, c.attempt, c.status])).toEqual([
        ['ringing', 0, 503], ['ringing', 1, 503], ['ringing', 2, 204], ['busy', 0, 500], ['busy', 1, 502], ['busy', 2, 503],
      ]);
      // No fragment reached the server, and every post verifies over the URL without it.
      expect(posts.every((p) => !p.path.includes('#') && !p.path.includes('rc=') && p.signatureOk)).toBe(true);
      expect(call.callbacks.every((c) => c.url.endsWith('#rc=2&rp=ct,5xx') && c.signedUrl === c.url.slice(0, c.url.indexOf('#')))).toBe(true);
      // A retry is the same callback: its signature and idempotency token unchanged.
      for (const [a, b] of [[0, 1], [1, 2], [3, 4], [4, 5]] as const) {
        expect(posts[b]!.headers['x-twilio-signature']).toBe(posts[a]!.headers['x-twilio-signature']);
        expect(posts[b]!.headers['i-twilio-idempotency-token']).toBe(posts[a]!.headers['i-twilio-idempotency-token']);
      }
      expect(posts[3]!.headers['i-twilio-idempotency-token']).not.toBe(posts[0]!.headers['i-twilio-idempotency-token']);
    });

    it('a 4xx is not retried unless `rp` names it; without overrides nothing we answer is', async () => {
      answerStatusWith({ ringing: [403], busy: [403] });
      await place({ name: '4xx', steps: [{ do: 'ring' }, { do: 'hangup', status: 'busy' }] }, { form: withOverrides(randomUUID(), '#rc=3&rp=ct,5xx') });
      await carrier.settled();
      expect(posts.map((p) => [p.params['CallStatus'], p.status])).toEqual([['ringing', 403], ['busy', 403]]);

      posts.length = 0;
      answerStatusWith({ ringing: [403, 403], busy: [503] });
      await place({ name: '4xx asked', steps: [{ do: 'ring' }, { do: 'hangup', status: 'busy' }] }, { form: withOverrides(randomUUID(), '#rc=1&rp=4xx') });
      await carrier.settled();
      expect(posts.map((p) => [p.params['CallStatus'], p.status])).toEqual([['ringing', 403], ['ringing', 403], ['busy', 503]]);

      posts.length = 0;
      answerStatusWith({ ringing: [503], busy: [500] });
      await place({ name: 'defaults', steps: [{ do: 'ring' }, { do: 'hangup', status: 'busy' }] });
      await carrier.settled();
      expect(posts.map((p) => [p.params['CallStatus'], p.status])).toEqual([['ringing', 503], ['busy', 500]]);
    });

    it('a failed connection is retried once by default (`rc=1`, `rp=ct`), not at all with `rc=0`', async () => {
      const dead = http.createServer();
      await new Promise<void>((r) => dead.listen(0, '127.0.0.1', () => r()));
      const deadOrigin = `http://127.0.0.1:${(dead.address() as AddressInfo).port}`;
      await new Promise<void>((r) => dead.close(() => r()));
      const live = origin;
      origin = deadOrigin;
      try {
        const a = await place({ name: 'unreachable', steps: [{ do: 'ring' }] });
        const b = await place({ name: 'unreachable, rc=0', steps: [{ do: 'ring' }] }, { form: withOverrides(randomUUID(), '#rc=0') });
        await carrier.settled();
        expect(a.callbacks.map((c) => [c.attempt, c.status, c.error !== undefined])).toEqual([[0, 0, true], [1, 0, true]]);
        expect(b.callbacks.map((c) => [c.attempt, c.status, c.error !== undefined])).toEqual([[0, 0, true]]);
      } finally {
        origin = live;
      }
    });

    it('an override Twilio does not document is noted on the call`s errors', async () => {
      const call = await place({ name: 'bad overrides', steps: [{ do: 'ring' }] }, { form: withOverrides(randomUUID(), '#rc=9&rp=sometimes') });
      await carrier.settled();
      expect(call.errors).toEqual([
        'status callback URL: rc must be 0 to 5, was "9"',
        'status callback URL: rp must be some of ct, rt, 4xx, 5xx, all, was "sometimes"',
      ]);
    });
  });

  describe('recording callbacks that come late, or not at all', () => {
    it('late: the recording is finished when the call ends (listed, its media served), its callback posted when the script says', async () => {
      carrier.setAutoRecordingCallbacks(false);
      let checked = false;
      // Set when the script reaches the step after `hangup`: the call has ended and its terminal
      // callback has been posted and answered (the call reads as ended before that callback is sent).
      let hungUp = false;
      const call = await place({
        name: 'late recording callback',
        steps: [
          { do: 'answer' }, { do: 'connect' }, { do: 'hangup' },
          { do: 'waitFor', until: () => { hungUp = true; return checked; }, what: 'the test' },
          { do: 'recording' },
        ],
      });
      await vi.waitFor(() => expect(hungUp).toBe(true), { timeout: 5_000 });
      expect(call.ended).toBe(true);
      const rec = call.recordings[0]!;
      expect(rec.status).toBe('completed');
      expect(posts.map(route)).toEqual(['webrtc-answer:in-progress', 'webrtc-status:completed']);
      expect((await api(carrier, 'GET', `/Calls/${call.sid}/Recordings.json`)).json['recordings']).toMatchObject([{ sid: rec.sid, status: 'completed' }]);
      checked = true;
      await carrier.settled();
      expect(posts.map(route)).toEqual(['webrtc-answer:in-progress', 'webrtc-status:completed', 'webrtc-recording:completed']);
    });

    it('absent: no audio, so no `completed` callback, nothing served, and `absent` posted only where it was asked for', async () => {
      const script: TwilioCallScript = { name: 'absent', recordings: 'absent', steps: [{ do: 'answer' }, { do: 'connect' }, { do: 'hangup' }] };
      const call = await place(script);
      await carrier.settled();
      const rec = call.recordings[0]!;
      expect(rec).toMatchObject({ status: 'absent', durationSeconds: 0, posted: null });
      expect(posts.map(route)).toEqual(['webrtc-answer:in-progress', 'webrtc-status:completed']);
      expect((await api(carrier, 'GET', `/Recordings/${rec.sid}.json`)).json).toMatchObject({ status: 'absent' });
      expect((await api(carrier, 'GET', `/Recordings/${rec.sid}.mp3`)).status).toBe(404);

      posts.length = 0;
      answer = (id) => ({ status: 200, body: twimlFor(id).replace('recordingStatusCallbackEvent="completed"', 'recordingStatusCallbackEvent="completed absent"') });
      await place(script);
      await carrier.settled();
      expect(posts.map(route)).toEqual(['webrtc-answer:in-progress', 'webrtc-status:completed', 'webrtc-recording:absent']);
    });
  });

  it('callback faults: a wrong signature, a repeated callback, one out of order, a lost terminal, a token swapped', async () => {
    const other = carrier.account(tenantSid).authToken;
    const call = await place({
      name: 'faults',
      steps: [
        { do: 'ring', sign: { token: other } },
        { do: 'replay' },
        { do: 'answer', sign: 'none' },
        { do: 'connect' },
        { do: 'hangup', callback: false },
        { do: 'post', to: 'status', params: { CallStatus: 'ringing', SequenceNumber: '0' } },
        { do: 'post', to: 'status', params: { CallStatus: 'completed' }, token: 'forged' },
        { do: 'recording' },
      ],
    });
    await carrier.settled();
    expect(call.errors).toEqual([]);
    expect(posts.map((p) => [route(p), p.signatureOk])).toEqual([
      ['webrtc-status:ringing', false],
      ['webrtc-status:ringing', false],
      ['webrtc-answer:in-progress', false],
      // The terminal was lost; the recording's callback still follows the end of the call.
      ['webrtc-recording:completed', true],
      ['webrtc-status:ringing', true],
      ['webrtc-status:completed', true],
    ]);
    // The replay is byte for byte: same signature and idempotency token.
    expect(posts[1]!.headers['x-twilio-signature']).toBe(posts[0]!.headers['x-twilio-signature']);
    expect(posts[1]!.headers['i-twilio-idempotency-token']).toBe(posts[0]!.headers['i-twilio-idempotency-token']);
    expect(posts[2]!.headers['x-twilio-signature']).toBeUndefined();
    expect(posts[4]!.params['SequenceNumber']).toBe('0');
    expect(posts[5]!.path).toContain('token=forged');
    // The recording step finds nothing left to post.
    expect(call.callbacks.filter((c) => c.to === 'recording')).toHaveLength(1);
  });

  it('two accounts at once: each call signed with its own account`s token', async () => {
    const a = await place({ name: 'service', steps: [{ do: 'ring' }, { do: 'hangup', status: 'busy' }] });
    const b = await place({ name: 'tenant', steps: [{ do: 'ring' }, { do: 'hangup', status: 'busy' }] }, { sid: tenantSid });
    await carrier.settled();
    expect(a.accountSid).toBe(carrier.accountSid);
    expect(b.accountSid).toBe(tenantSid);
    for (const call of [a, b]) {
      const token = carrier.account(call.accountSid).authToken;
      for (const cb of call.callbacks) {
        expect(cb.params['AccountSid']).toBe(call.accountSid);
        expect(cb.signature).toBe(signTwilioRequest(token, cb.url, cb.params));
      }
    }
    expect(a.callbacks[0]!.signature).not.toBe(signTwilioRequest(carrier.account(tenantSid).authToken, a.callbacks[0]!.url, a.callbacks[0]!.params));
  });

  it('the calls-per-second queue: calls start a slot apart; one cancelled in the queue posts nothing', async () => {
    const calls: TwilioCall[] = [];
    for (let i = 0; i < 3; i++) calls.push(await place({ name: `q${i}`, steps: [{ do: 'ring' }, { do: 'hangup', status: 'busy' }] }, { sid: tenantSid }));
    const last = await place({ name: 'cancelled in queue', steps: [{ do: 'ring' }] }, { sid: tenantSid });
    expect(last.queued).toBe(true);
    expect((await api(carrier, 'POST', `/Calls/${last.sid}.json`, { Status: 'canceled' }, { sid: tenantSid })).json['status']).toBe('canceled');
    await carrier.settled();
    await last.done;
    const starts = calls.map((c) => c.ringingAt!);
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(180);
    expect(starts[2]! - starts[1]!).toBeGreaterThanOrEqual(180);
    expect(last.callbacks).toEqual([]);
    expect(last.ringingAt).toBeNull();
  });

  it('an inbound call to a number linked to a TwiML App: signed with that account`s token, Say and Hangup followed', async () => {
    const created = await api(carrier, 'POST', '/Applications.json', {
      FriendlyName: 'inbound-cred-1',
      VoiceUrl: `${HOOKS}/inbound-answer/cred-1?token=in`,
      StatusCallback: `${HOOKS}/inbound-status/cred-1?token=in`,
      VoiceFallbackUrl: `${HOOKS}/inbound-fallback`,
    }, { sid: tenantSid });
    const pn = carrier.number('+14155550101', tenantSid)!;
    await api(carrier, 'POST', `/IncomingPhoneNumbers/${pn.sid}.json`, { VoiceApplicationSid: created.json['sid'] as string }, { sid: tenantSid });
    answer = () => ({ status: 200, body: '<Response><Say language="en-GB">We are closed now.</Say><Hangup/></Response>' });
    const call = carrier.ringInbound({ to: '+14155550101', from: '+919812345678', script: { name: 'closed', steps: [{ do: 'answer' }] } });
    await carrier.settled();
    expect(call.errors).toEqual([]);
    expect(call.sid).toMatch(SID_PATTERN.CA);
    expect(posts.map((p) => [p.path, p.params['CallStatus'], p.signatureOk])).toEqual([
      ['/api/v1/webhooks/twilio/inbound-answer/cred-1?token=in', 'ringing', true],
      ['/api/v1/webhooks/twilio/inbound-status/cred-1?token=in', 'completed', true],
    ]);
    expect(posts[0]!.params).toMatchObject({ AccountSid: tenantSid, Direction: 'inbound', From: '+919812345678', To: '+14155550101', CallSid: call.sid });
    expect(call.callbacks[0]!.signature).toBe(signTwilioRequest(carrier.account(tenantSid).authToken, `${HOOKS}/inbound-answer/cred-1?token=in`, call.callbacks[0]!.params));
    expect(call.said).toEqual([{ text: 'We are closed now.', attrs: { language: 'en-GB' } }]);

    // The answer fails: Twilio tries the App's fallback, with the error named.
    posts.length = 0;
    answer = (id) => (id === 'inbound-fallback' ? { status: 200, body: '<Response><Hangup/></Response>' } : { status: 502, body: '' });
    const fb = carrier.ringInbound({ to: '+14155550101', from: '+919812345678', script: { name: 'fallback', steps: [{ do: 'answer' }] } });
    await carrier.settled();
    expect(posts.map((p) => p.path.split('?')[0]!.split('/').at(-1))).toEqual(['cred-1', 'inbound-fallback', 'cred-1']);
    expect(posts[1]!.params).toMatchObject({ ErrorCode: '11200', ErrorUrl: `${HOOKS}/inbound-answer/cred-1?token=in` });
    expect(fb.twimlError).toBeNull();
  });

  it('an inbound call put through and recorded on demand (REST), its callback posted when it ends', async () => {
    const app = carrier.addApplication(tenantSid, { friendlyName: 'inbound-cred-2', voiceUrl: `${HOOKS}/inbound-answer/cred-2?token=in`, statusCallback: `${HOOKS}/inbound-status/cred-2?token=in` });
    carrier.number('+14155550101', tenantSid)!.voiceApplicationSid = app.sid;
    answer = (id) => ({ status: 200, body: twimlFor(id, { record: false }) });
    const call = carrier.ringInbound({ to: '+14155550101', from: '+919812345678', script: { name: 'bind', steps: [{ do: 'answer' }, { do: 'connect' }, { do: 'start' }, { do: 'waitForEnd' }] } });
    await vi.waitFor(() => expect(call.opened).toBe(true));
    const rec = await api(carrier, 'POST', `/Calls/${call.sid}/Recordings.json`, {
      RecordingStatusCallback: `${HOOKS}/inbound-recording/cred-2?token=r`, RecordingStatusCallbackEvent: 'completed', RecordingChannels: 'mono',
    }, { sid: tenantSid });
    expect(rec.status).toBe(201);
    expect(rec.json).toMatchObject({ call_sid: call.sid, status: 'in-progress', source: 'StartCallRecordingAPI', channels: 1 });
    expect(rec.json['sid']).toMatch(SID_PATTERN.RE);
    expect((await api(carrier, 'POST', `/Calls/${call.sid}/Recordings.json`, { RecordingChannels: 'stereo' }, { sid: tenantSid })).status).toBe(400);
    // In progress: its media is not there yet.
    expect((await api(carrier, 'GET', `/Recordings/${rec.json['sid'] as string}.mp3`, undefined, { sid: tenantSid })).status).toBe(404);
    await api(carrier, 'POST', `/Calls/${call.sid}.json`, { Status: 'completed' }, { sid: tenantSid });
    await carrier.settled();
    expect(posts.map((p) => p.path.split('?')[0])).toEqual([
      '/api/v1/webhooks/twilio/inbound-answer/cred-2', '/api/v1/webhooks/twilio/inbound-status/cred-2', '/api/v1/webhooks/twilio/inbound-recording/cred-2',
    ]);
    expect(posts[2]!.params).toMatchObject({ RecordingSid: rec.json['sid'], RecordingStatus: 'completed', RecordingSource: 'StartCallRecordingAPI' });
    expect(posts.every((p) => p.signatureOk)).toBe(true);
    expect((await api(carrier, 'GET', `/Recordings/${rec.json['sid'] as string}.json`, undefined, { sid: tenantSid })).json).toMatchObject({ status: 'completed' });
  });

  it('recording media through a redirect, when Twilio answers with one', async () => {
    const redirecting = new MockTwilioCarrier({ targetOrigin: () => origin, recordingMediaRedirect: 'https://media.example.test' });
    await redirecting.start();
    try {
      redirecting.setScript(() => ({ name: 'r', steps: [{ do: 'answer' }, { do: 'connect' }, { do: 'hangup' }] }));
      const callId = randomUUID();
      await api(redirecting, 'POST', '/Calls.json', dialForm(callId));
      await redirecting.settled();
      const rec = redirecting.calls.get(callId)!.recordings[0]!;
      const r = await api(redirecting, 'GET', `/Recordings/${rec.sid}.mp3`);
      expect(r.status).toBe(302);
      expect(r.headers.get('location')).toBe(`https://media.example.test/recordings/${rec.sid}.mp3`);
    } finally {
      await redirecting.stop();
    }
  });
});
