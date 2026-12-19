import { describe, it, expect, vi } from 'vitest';

// Twilio inbound, its pure parts and its REST client (docs/twilio.md §2.10, TW19–TW22): the wire
// shapes (`twilio-inbound.wire.ts`), the client against an injected transport through a real
// `TwilioAdapter` (`twilio-inbound.api.ts`), the callback readers and the TwiML of each spoken
// answer (`twilio-inbound.webhook.ts`). Ids are built from pieces: no literal Twilio-shaped id is
// committed.

vi.mock('@magick-agency/observability', () => ({
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), isLevelEnabled: () => false }),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), isLevelEnabled: () => false },
}));

import { AGENCY_INBOUND_ON_HOLD_WORDS, AGENCY_INBOUND_STANDARD_WORDS } from '@magick-agency/contracts/api/agency/inbound';
import { DEFAULT_TWILIO_SETTINGS, TwilioAdapter, TwilioApiError, type TwilioFetch } from '../../../../src/telephony/twilio/twilio.adapter.js';
import { Secret } from '../../../../src/telephony/credentials/secret.js';
import { PLIVO_INBOUND_FALLBACK_XML } from '../../../../src/telephony/plivo/plivo-inbound.webhook.js';
import {
  readTwilioApplication, readTwilioApplicationPage, readTwilioNumberLookup, twilioApplicationsByNamePath,
  TWILIO_INBOUND_STATUS_OVERRIDES, twilioCreateApplicationForm, twilioNextListPath, twilioNumberAppForm, twilioNumberLookupPath, twilioUpdateApplicationForm,
} from '../../../../src/telephony/twilio/twilio-inbound.wire.js';
import { TwilioInboundApi, twilioInboundStatusFailure } from '../../../../src/telephony/twilio/twilio-inbound.api.js';
import {
  readTwilioInboundArrival, readTwilioInboundHangup, twilioCallerIdVerification, twilioInboundHangupEvent,
  TWILIO_INBOUND_FALLBACK_TWIML, TWILIO_INBOUND_SPOKEN_TWIML,
} from '../../../../src/telephony/twilio/twilio-inbound.webhook.js';
import { inboundSignedUrl, splitInboundToken, type InboundUrls } from '../../../../src/telephony/inbound/inbound-urls.js';

const sid = (prefix: string, pair: string): string => `${prefix}${pair.repeat(16)}`;
const ACCOUNT = sid('AC', '3d');
const OTHER = sid('AC', '4e');
const APP = sid('AP', '6a');
const APP_2 = sid('AP', '7b');
const NUMBER = sid('PN', '8c');
const CALL = sid('CA', '5f');
const NUMBER_E164 = '+14155550101';

const URLS: InboundUrls = {
  answerUrl: 'https://h.example.com/api/v1/webhooks/twilio/inbound-answer/cred-1',
  hangupUrl: 'https://h.example.com/api/v1/webhooks/twilio/inbound-status/cred-1',
  fallbackAnswerUrl: 'https://h.example.com/api/v1/webhooks/twilio/inbound-fallback',
  fallbackMethod: 'POST',
};

const appJson = (o: Record<string, unknown> = {}) => ({
  sid: APP, account_sid: ACCOUNT, friendly_name: 'inbound-cred-1',
  voice_url: `${URLS.answerUrl}?token=t`, voice_method: 'POST',
  status_callback: `${URLS.hangupUrl}?token=t`, status_callback_method: 'POST',
  voice_fallback_url: URLS.fallbackAnswerUrl, voice_fallback_method: 'POST', ...o,
});

describe('Twilio inbound wire', () => {
  it('an App is created with our three URLs, the token on the answer and status ones only, POST each', () => {
    const form = Object.fromEntries(twilioCreateApplicationForm('inbound-cred-1', URLS, 'tok'));
    expect(form).toEqual({
      FriendlyName: 'inbound-cred-1',
      VoiceUrl: `${URLS.answerUrl}?token=tok`, VoiceMethod: 'POST',
      // Connection overrides (TW31): Twilio retries a status callback we answer 5xx.
      StatusCallback: `${URLS.hangupUrl}?token=tok#rc=2&rp=ct,5xx`, StatusCallbackMethod: 'POST',
      VoiceFallbackUrl: URLS.fallbackAnswerUrl, VoiceFallbackMethod: 'POST',
    });
    const update = Object.fromEntries(twilioUpdateApplicationForm(URLS, 'tok2'));
    expect(update).not.toHaveProperty('FriendlyName');
    expect(update['VoiceUrl']).toBe(`${URLS.answerUrl}?token=tok2`);
    expect(update['StatusCallback']).toBe(`${URLS.hangupUrl}?token=tok2${TWILIO_INBOUND_STATUS_OVERRIDES}`);
  });

  it('the status callback`s fragment is neither stored nor signed: the App`s URL splits to the stored one with or without it', () => {
    const given = Object.fromEntries(twilioCreateApplicationForm('inbound-cred-1', URLS, 'tok'))['StatusCallback']!;
    expect(splitInboundToken(given)).toEqual({ stored: URLS.hangupUrl, token: 'tok' });
    // An App made before the overrides (no fragment) splits the same: the health check does not flag it.
    expect(splitInboundToken(`${URLS.hangupUrl}?token=tok`)).toEqual({ stored: URLS.hangupUrl, token: 'tok' });
    // Twilio requests (and signs) the URL without its fragment: what the route verifies over.
    expect(inboundSignedUrl(URLS.hangupUrl, `/api/v1/webhooks/twilio/inbound-status/cred-1?token=tok`)).toBe(`${URLS.hangupUrl}?token=tok`);
    expect(URLS.hangupUrl).not.toContain('#');
  });

  it('a number is pointed at an App, or cleared with an empty value (its own VoiceUrl back in force)', () => {
    expect(twilioNumberAppForm(APP).toString()).toBe(`VoiceApplicationSid=${APP}`);
    expect(twilioNumberAppForm(null).toString()).toBe('VoiceApplicationSid=');
  });

  it('lookup paths are encoded queries', () => {
    expect(twilioNumberLookupPath(NUMBER_E164)).toBe('IncomingPhoneNumbers.json?PhoneNumber=%2B14155550101&PageSize=20');
    expect(twilioApplicationsByNamePath('inbound-x y')).toBe('Applications.json?FriendlyName=inbound-x+y&PageSize=50');
  });

  it('reads an App of this account; refuses one of another account, a malformed sid, a body that is not JSON', () => {
    expect(readTwilioApplication(JSON.stringify(appJson()), ACCOUNT)).toEqual({
      appId: APP, appName: 'inbound-cred-1',
      answerUrl: `${URLS.answerUrl}?token=t`, answerMethod: 'POST',
      hangupUrl: `${URLS.hangupUrl}?token=t`, hangupMethod: 'POST',
      fallbackAnswerUrl: URLS.fallbackAnswerUrl, fallbackMethod: 'POST',
    });
    expect(readTwilioApplication(JSON.stringify(appJson({ account_sid: OTHER })), ACCOUNT)).toBeNull();
    expect(readTwilioApplication(JSON.stringify(appJson({ sid: 'AP123' })), ACCOUNT)).toBeNull();
    expect(readTwilioApplication('<html>', ACCOUNT)).toBeNull();
    expect(readTwilioApplication('[]', ACCOUNT)).toBeNull();
  });

  it('follows next_page_uri only on this account\'s own list path', () => {
    const own = `/2010-04-01/Accounts/${ACCOUNT}/Applications.json?FriendlyName=x&Page=1&PageSize=50&PageToken=PA1`;
    expect(twilioNextListPath(own, ACCOUNT, 'Applications.json')).toBe('Applications.json?FriendlyName=x&Page=1&PageSize=50&PageToken=PA1');
    expect(twilioNextListPath(null, ACCOUNT, 'Applications.json')).toBeNull();
    expect(twilioNextListPath('', ACCOUNT, 'Applications.json')).toBeNull();
    expect(twilioNextListPath(own.replace(ACCOUNT, OTHER), ACCOUNT, 'Applications.json')).toBeNull();
    expect(twilioNextListPath(`https://evil.example.com${own}`, ACCOUNT, 'Applications.json')).toBeNull();
    expect(twilioNextListPath(own.replace('Applications.json', 'Calls.json'), ACCOUNT, 'Applications.json')).toBeNull();
    expect(twilioNextListPath(`${own}/../../x`, ACCOUNT, 'Applications.json')).toBeNull();
    expect(twilioNextListPath(`${own}#frag`, ACCOUNT, 'Applications.json')).toBeNull();
  });

  it('reads a page of Apps (skipping another account\'s) and its next page', () => {
    const page = readTwilioApplicationPage(JSON.stringify({
      applications: [appJson(), appJson({ sid: APP_2, account_sid: OTHER }), 'junk'],
      next_page_uri: `/2010-04-01/Accounts/${ACCOUNT}/Applications.json?Page=1`,
    }), ACCOUNT);
    expect(page?.apps.map((a) => a.appId)).toEqual([APP]);
    expect(page?.next).toBe('Applications.json?Page=1');
    expect(readTwilioApplicationPage('{}', ACCOUNT)).toBeNull();
  });

  it('reads a number lookup: its id and App, none as null; another account\'s or none listed is null; unreadable is undefined', () => {
    const list = (items: unknown[]) => JSON.stringify({ incoming_phone_numbers: items });
    const n = (o: Record<string, unknown> = {}) => ({ sid: NUMBER, account_sid: ACCOUNT, phone_number: NUMBER_E164, voice_application_sid: APP, ...o });
    expect(readTwilioNumberLookup(list([n()]), NUMBER_E164, ACCOUNT)).toEqual({ numberSid: NUMBER, appId: APP, onTrunk: false });
    expect(readTwilioNumberLookup(list([n({ voice_application_sid: '' })]), NUMBER_E164, ACCOUNT)).toEqual({ numberSid: NUMBER, appId: null, onTrunk: false });
    expect(readTwilioNumberLookup(list([n({ voice_application_sid: null, trunk_sid: null })]), NUMBER_E164, ACCOUNT)).toEqual({ numberSid: NUMBER, appId: null, onTrunk: false });
    // A number attached to a SIP trunk (TW33): any trunk named, whatever its shape, and with or without an App.
    expect(readTwilioNumberLookup(list([n({ trunk_sid: sid('TK', '4b') })]), NUMBER_E164, ACCOUNT)).toEqual({ numberSid: NUMBER, appId: APP, onTrunk: true });
    expect(readTwilioNumberLookup(list([n({ voice_application_sid: '', trunk_sid: 'TK-odd' })]), NUMBER_E164, ACCOUNT)).toEqual({ numberSid: NUMBER, appId: null, onTrunk: true });
    expect(readTwilioNumberLookup(list([n({ trunk_sid: '' })]), NUMBER_E164, ACCOUNT)).toEqual({ numberSid: NUMBER, appId: APP, onTrunk: false });
    expect(readTwilioNumberLookup(list([]), NUMBER_E164, ACCOUNT)).toBeNull();
    expect(readTwilioNumberLookup(list([n({ phone_number: '+14155550102' })]), NUMBER_E164, ACCOUNT)).toBeNull();
    expect(readTwilioNumberLookup(list([n({ account_sid: OTHER })]), NUMBER_E164, ACCOUNT)).toBeNull();
    // An App id not of Twilio's shape is never read as none (Unlink would clear it).
    expect(readTwilioNumberLookup(list([n({ voice_application_sid: 'AP-weird' })]), NUMBER_E164, ACCOUNT)).toBeUndefined();
    expect(readTwilioNumberLookup(list([n({ sid: 'PN1' })]), NUMBER_E164, ACCOUNT)).toBeUndefined();
    expect(readTwilioNumberLookup('{}', NUMBER_E164, ACCOUNT)).toBeUndefined();
  });
});

type Seen = { method: string; url: string; body: string };

/** A client on a real adapter whose transport answers from `route` and records each request. */
function client(route: (req: Seen) => { status: number; body?: unknown } | Error) {
  const seen: Seen[] = [];
  const fetchImpl: TwilioFetch = async (url, init) => {
    const req = { method: String(init.method), url, body: typeof init.body === 'string' ? init.body : '' };
    seen.push(req);
    const r = route(req);
    if (r instanceof Error) throw r;
    const text = r.body === undefined ? '' : typeof r.body === 'string' ? r.body : JSON.stringify(r.body);
    return { status: r.status, text: async () => text };
  };
  const adapter = new TwilioAdapter({
    ...DEFAULT_TWILIO_SETTINGS, accountMode: 'tenant', accountSid: ACCOUNT, authToken: new Secret('c4'.repeat(16)), fetchImpl,
  });
  return { api: new TwilioInboundApi(adapter), seen };
}

const base = `https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT}`;

describe('Twilio inbound client', () => {
  it('creates an App and returns its id; the request goes to this account on the fixed host', async () => {
    const { api, seen } = client(() => ({ status: 201, body: appJson() }));
    expect(await api.createInboundApplication('inbound-cred-1', URLS, 'tok')).toBe(APP);
    expect(seen[0]).toMatchObject({ method: 'POST', url: `${base}/Applications.json` });
    expect(new URLSearchParams(seen[0]!.body).get('VoiceUrl')).toBe(`${URLS.answerUrl}?token=tok`);
  });

  it('a 2xx create with no readable sid is refused', async () => {
    const { api } = client(() => ({ status: 201, body: { sid: 'nope' } }));
    await expect(api.createInboundApplication('n', URLS, 't')).rejects.toMatchObject({ kind: 'refused' });
  });

  it('gets, updates, deletes an App; a 404 is gone', async () => {
    let status = 200;
    const { api, seen } = client(() => ({ status, body: appJson() }));
    expect((await api.getInboundApplication(APP))?.appId).toBe(APP);
    expect(await api.updateInboundApplication(APP, URLS, 't')).toBe('updated');
    expect(await api.deleteInboundApplication(APP)).toBe('deleted');
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      `GET ${base}/Applications/${APP}.json`, `POST ${base}/Applications/${APP}.json`, `DELETE ${base}/Applications/${APP}.json`,
    ]);
    status = 404;
    expect(await api.getInboundApplication(APP)).toBeNull();
    expect(await api.updateInboundApplication(APP, URLS, 't')).toBe('not_found');
    expect(await api.deleteInboundApplication(APP)).toBe('not_found');
  });

  it('a malformed App id is refused before anything is sent (no path built from it)', async () => {
    const { api, seen } = client(() => ({ status: 200, body: appJson() }));
    await expect(api.getInboundApplication('../Calls')).rejects.toMatchObject({ kind: 'refused' });
    await expect(api.deleteInboundApplication('')).rejects.toMatchObject({ kind: 'refused' });
    await expect(api.setNumberApp(NUMBER_E164, 'AP1')).rejects.toMatchObject({ kind: 'refused' });
    await expect(api.getNumberApp('14155550101')).rejects.toMatchObject({ kind: 'refused' });
    expect(seen).toEqual([]);
  });

  it('each failure is a TwilioApiError of its kind: 401/403 auth, 429/5xx and no answer unreachable, other refused', async () => {
    for (const [status, kind] of [[401, 'auth_rejected'], [403, 'auth_rejected'], [429, 'unreachable'], [503, 'unreachable'], [400, 'refused']] as const) {
      const { api } = client(() => ({ status, body: { code: 20003, message: 'nope' } }));
      await expect(api.getInboundApplication(APP), String(status)).rejects.toMatchObject({ kind, httpStatus: status });
    }
    const { api } = client(() => new TypeError('fetch failed'));
    const err = await api.findInboundApplications('x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TwilioApiError);
    expect(err).toMatchObject({ kind: 'unreachable', httpStatus: null });
    expect(twilioInboundStatusFailure('op', 400, '{"code":21402,"message":"bad"}').message).toContain('21402');
  });

  it('finds Apps by exact name across pages, following only this account\'s next page, bounded', async () => {
    const { api, seen } = client((req) => {
      if (req.url.includes('Page=1')) return { status: 200, body: { applications: [appJson({ sid: APP_2 })], next_page_uri: null } };
      return {
        status: 200,
        body: {
          applications: [appJson(), appJson({ sid: sid('AP', '9d'), friendly_name: 'inbound-cred-10' })],
          next_page_uri: `/2010-04-01/Accounts/${ACCOUNT}/Applications.json?FriendlyName=inbound-cred-1&Page=1`,
        },
      };
    });
    expect(await api.findInboundApplications('inbound-cred-1')).toEqual([APP, APP_2]);
    expect(seen).toHaveLength(2);
    const looping = client(() => ({
      status: 200,
      body: { applications: [], next_page_uri: `/2010-04-01/Accounts/${ACCOUNT}/Applications.json?Page=again` },
    }));
    expect(await looping.api.findInboundApplications('x')).toEqual([]);
    expect(looping.seen).toHaveLength(5);
    const offAccount = client(() => ({
      status: 200,
      body: { applications: [], next_page_uri: `/2010-04-01/Accounts/${OTHER}/Applications.json?Page=1` },
    }));
    await offAccount.api.findInboundApplications('x');
    expect(offAccount.seen).toHaveLength(1);
  });

  it('reads a number\'s App by its E.164, and points it (by its own id) at an App or at none', async () => {
    const { api, seen } = client((req) => (req.method === 'GET'
      ? { status: 200, body: { incoming_phone_numbers: [{ sid: NUMBER, account_sid: ACCOUNT, phone_number: NUMBER_E164, voice_application_sid: '' }] } }
      : { status: 200, body: {} }));
    expect(await api.getNumberApp(NUMBER_E164)).toEqual({ appId: null, onTrunk: false });
    expect(await api.setNumberApp(NUMBER_E164, APP)).toBe('updated');
    expect(await api.setNumberApp(NUMBER_E164, null)).toBe('updated');
    expect(seen.filter((s) => s.method === 'POST').map((s) => [s.url, s.body])).toEqual([
      [`${base}/IncomingPhoneNumbers/${NUMBER}.json`, `VoiceApplicationSid=${APP}`],
      [`${base}/IncomingPhoneNumbers/${NUMBER}.json`, 'VoiceApplicationSid='],
    ]);
  });

  it('never sets the App of a number on a SIP trunk (Twilio would clear its trunk): on_trunk, nothing posted', async () => {
    const { api, seen } = client((req) => (req.method === 'GET'
      ? { status: 200, body: { incoming_phone_numbers: [{ sid: NUMBER, account_sid: ACCOUNT, phone_number: NUMBER_E164, voice_application_sid: '', trunk_sid: sid('TK', '4b') }] } }
      : { status: 200, body: {} }));
    expect(await api.setNumberApp(NUMBER_E164, APP)).toBe('on_trunk');
    expect(await api.setNumberApp(NUMBER_E164, null)).toBe('on_trunk');
    expect(seen.map((s) => s.method)).toEqual(['GET', 'GET']);
  });

  it('reads a number on a SIP trunk as on the trunk with no App (one lookup, the health check`s), and one on another App as that App', async () => {
    const other = sid('AP', '7c');
    const { api, seen } = client((req) => {
      const e164 = new URL(req.url).searchParams.get('PhoneNumber')!;
      const onTrunk = e164 === '+14155550102';
      return { status: 200, body: { incoming_phone_numbers: [{ sid: NUMBER, account_sid: ACCOUNT, phone_number: e164, voice_application_sid: onTrunk ? '' : other, trunk_sid: onTrunk ? sid('TK', '4b') : null }] } };
    });
    expect(await api.getNumberApp('+14155550102')).toEqual({ appId: null, onTrunk: true });
    expect(await api.getNumberApp('+14155550101')).toEqual({ appId: other, onTrunk: false });
    expect(seen.map((s) => s.method)).toEqual(['GET', 'GET']);
  });

  it('a number the account does not hold is not found, and nothing is posted', async () => {
    const { api, seen } = client(() => ({ status: 200, body: { incoming_phone_numbers: [] } }));
    expect(await api.getNumberApp(NUMBER_E164)).toBeNull();
    expect(await api.setNumberApp(NUMBER_E164, APP)).toBe('not_found');
    expect(seen.every((s) => s.method === 'GET')).toBe(true);
  });
});

describe('Twilio inbound callbacks', () => {
  const ARRIVAL = { CallSid: CALL, AccountSid: ACCOUNT, From: '+919812345678', To: '+14155550101', Direction: 'inbound', CallStatus: 'ringing' };

  it('reads an arriving call', () => {
    expect(readTwilioInboundArrival(ARRIVAL)).toEqual({
      ok: true,
      arrival: {
        callSid: CALL, accountSid: ACCOUNT, fromE164: '+919812345678', toE164: '+14155550101', callStatus: 'ringing',
        // No StirVerstat on the call (an Indian caller, say): nothing to go on.
        callerIdVerification: 'unknown',
      },
    });
    // No Direction is read as arriving (the App's VoiceUrl is only ever an arrival's).
    const { Direction: _d, ...noDirection } = ARRIVAL;
    expect(readTwilioInboundArrival(noDirection).ok).toBe(true);
  });

  it('refuses no CallSid, an outbound call, a To that is not a number; a withheld caller is null', () => {
    expect(readTwilioInboundArrival({ ...ARRIVAL, CallSid: '' })).toEqual({ ok: false, reason: 'no_call_sid' });
    expect(readTwilioInboundArrival({ ...ARRIVAL, CallSid: sid('CA', 'zz') })).toEqual({ ok: false, reason: 'no_call_sid' });
    expect(readTwilioInboundArrival({ ...ARRIVAL, Direction: 'outbound-dial' })).toEqual({ ok: false, reason: 'not_inbound' });
    expect(readTwilioInboundArrival({ ...ARRIVAL, To: 'sip:x@y' })).toEqual({ ok: false, reason: 'no_to' });
    for (const From of ['anonymous', 'client:alice', '']) {
      const read = readTwilioInboundArrival({ ...ARRIVAL, From });
      expect(read.ok && read.arrival.fromE164, From).toBeNull();
    }
    const badAccount = readTwilioInboundArrival({ ...ARRIVAL, AccountSid: 'AC1' });
    expect(badAccount.ok && badAccount.arrival.accountSid).toBe('');
  });

  it('each of Twilio\'s keypad spellings of a withheld caller is a withheld caller (null), not a number to call back', () => {
    // RESTRICTED, BLOCKED, UNKNOWN, ANONYMOUS, UNAVAILABLE on a keypad, each written here, not read from the set.
    for (const From of ['+7378742833', '+2562533', '+8656696', '+266696687', '+86282452253']) {
      const read = readTwilioInboundArrival({ ...ARRIVAL, From });
      expect(read.ok, From).toBe(true);
      expect(read.ok && read.arrival.fromE164, From).toBeNull();
    }
    // A real number that merely starts like one of them is a caller.
    for (const From of ['+73787428330', '+25625331']) {
      const read = readTwilioInboundArrival({ ...ARRIVAL, From });
      expect(read.ok && read.arrival.fromE164, From).toBe(From);
    }
  });

  it('reads StirVerstat: only full attestation is verified, a failure or partial one unverified, nothing unknown (SEC94)', () => {
    const cases: Array<[string | undefined, string]> = [
      ['TN-Validation-Passed-A', 'verified'],
      ['tn-validation-passed-a', 'verified'],
      [' TN-Validation-Passed-A ', 'verified'],
      ['TN-Validation-Passed-B', 'unverified'],
      ['TN-Validation-Passed-C', 'unverified'],
      ['TN-Validation-Failed-A', 'unverified'],
      ['TN-Validation-Failed-B', 'unverified'],
      ['TN-Validation-Failed-C', 'unverified'],
      ['TN-Validation-Failed', 'unverified'],
      ['No-TN-Validation', 'unknown'],
      ['TN-Validation-Passed-A-and-then-some', 'unknown'],
      ['Passed', 'unknown'],
      ['', 'unknown'],
      [undefined, 'unknown'],
    ];
    for (const [StirVerstat, want] of cases) {
      const params = StirVerstat === undefined ? ARRIVAL : { ...ARRIVAL, StirVerstat };
      const read = readTwilioInboundArrival(params);
      expect(read.ok && read.arrival.callerIdVerification, String(StirVerstat)).toBe(want);
    }
    // A withheld caller has no number to vouch for, whatever Twilio says.
    const withheld = readTwilioInboundArrival({ ...ARRIVAL, From: 'anonymous', StirVerstat: 'TN-Validation-Passed-A' });
    expect(withheld.ok && withheld.arrival.callerIdVerification).toBe('unknown');
    expect(twilioCallerIdVerification('TN-Validation-Passed-A', null)).toBe('unknown');
  });

  it('reads a status: terminal or not, its duration in whole seconds only', () => {
    expect(readTwilioInboundHangup({ CallSid: CALL, AccountSid: ACCOUNT, CallStatus: 'Completed', CallDuration: '42', SipResponseCode: '200' }))
      .toEqual({ callSid: CALL, accountSid: ACCOUNT, callStatus: 'completed', terminal: true, durationSec: 42, sipResponseCode: '200' });
    for (const s of ['busy', 'no-answer', 'canceled', 'failed']) expect(readTwilioInboundHangup({ CallSid: CALL, CallStatus: s }).terminal, s).toBe(true);
    for (const s of ['ringing', 'in-progress', '']) expect(readTwilioInboundHangup({ CallSid: CALL, CallStatus: s }).terminal, s).toBe(false);
    expect(readTwilioInboundHangup({ CallSid: CALL, CallStatus: 'completed', CallDuration: '7.5' })).not.toHaveProperty('durationSec');
    expect(readTwilioInboundHangup({ CallSid: 'x', CallStatus: 'completed' }).callSid).toBe('');
  });

  it('the bridge is told the leg ended as answered and completed, with nothing sent back', () => {
    const event = twilioInboundHangupEvent(readTwilioInboundHangup({ CallSid: CALL, AccountSid: ACCOUNT, CallStatus: 'completed', CallDuration: '9' }), 'leg-1');
    expect(event).toMatchObject({
      providerCallId: CALL, callId: 'leg-1', provider: 'twilio', eventType: 'hangup', direction: 'inbound',
      metadata: { rawEvent: 'status', rawCallStatus: 'completed', accountSid: ACCOUNT, callDurationSec: 9, wasAnswered: true, dispositionStatus: 'completed' },
    });
  });

  it('each spoken answer is our standard words in British English, then a hangup; the fallback promises no callback', () => {
    for (const k of ['closed', 'callback', 'busy'] as const) {
      const twiml = TWILIO_INBOUND_SPOKEN_TWIML[k];
      expect(twiml.startsWith('<?xml version="1.0" encoding="UTF-8"?><Response><Say language="en-GB">'), k).toBe(true);
      expect(twiml.endsWith('</Say><Hangup/></Response>'), k).toBe(true);
      const said = /<Say[^>]*>(.*)<\/Say>/.exec(twiml)![1]!;
      expect(said.replace(/&apos;|&#39;/g, "'"), k).toBe(AGENCY_INBOUND_STANDARD_WORDS[k].replace(/’/g, "'"));
    }
    // The account on hold (docs/tenant-access.md TA9): its own words, then a hangup.
    expect(TWILIO_INBOUND_SPOKEN_TWIML.on_hold).toBe(
      `<?xml version="1.0" encoding="UTF-8"?><Response><Say language="en-GB">${AGENCY_INBOUND_ON_HOLD_WORDS}</Say><Hangup/></Response>`,
    );
    expect(TWILIO_INBOUND_FALLBACK_TWIML).toContain('<Hangup/>');
    expect(TWILIO_INBOUND_FALLBACK_TWIML).not.toMatch(/call you back/i);
    expect(TWILIO_INBOUND_FALLBACK_TWIML.toLowerCase()).not.toContain('twilio');
  });

  it('the fallback says the words Plivo`s fallback says: a caller hears the same on either carrier', () => {
    const spoken = (xml: string, verb: 'Say' | 'Speak') => new RegExp(`<${verb}[^>]*>(.*)</${verb}>`).exec(xml)![1]!.replace(/&apos;|&#39;/g, "'");
    expect(spoken(TWILIO_INBOUND_FALLBACK_TWIML, 'Say')).toBe(spoken(PLIVO_INBOUND_FALLBACK_XML, 'Speak'));
  });
});
