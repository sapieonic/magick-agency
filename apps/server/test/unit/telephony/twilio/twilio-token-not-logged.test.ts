// The Auth Token never leaves the Authorization header and the HMAC (docs/twilio.md TW15): every
// line the Twilio adapter logs, every error it throws (its cause chain included) and every
// verdict the credential spec returns, across a dial, refusals, a timeout, a network failure, a
// hangup, a recording, a status read, a credential check (whose answer carries the account's
// `auth_token`) and a number sync, are searched for the token, in clear and inside Basic auth.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const logs = vi.hoisted(() => ({ lines: [] as unknown[] }));
vi.mock('@magick-agency/observability', () => {
  const record = (...args: unknown[]) => { logs.lines.push(args); };
  const logger = { info: record, warn: record, error: record, debug: record, trace: record, fatal: record };
  return { createChildLogger: () => logger, logger };
});
vi.mock('@magick-agency/observability/metrics/voice', () => ({ trackCarrierDialRefusal: vi.fn() }));

import { DEFAULT_TWILIO_SETTINGS, TwilioAdapter, type TwilioFetch } from '../../../../src/telephony/twilio/twilio.adapter.js';
import { twilioSpec } from '../../../../src/telephony/twilio/twilio.credential-spec.js';
import { Secret } from '../../../../src/telephony/credentials/secret.js';
import { InMemoryDialRateLimiter } from '../../../../src/telephony/dial-rate.js';
import { CarrierAuthRejectedError } from '../../../../src/telephony/carrier-errors.js';
import type { FetchLike } from '../../../../src/telephony/credentials/credential-specs.js';
import { MockTwilioCarrier } from '../../../mocks/twilio/index.js';

const BASE = 'https://srv.example.com/api/v1/webhooks/twilio';
const CALL_ID = 'c0ffee00-0000-4000-8000-000000000001';
const carrier = new MockTwilioCarrier();
let SID = '';
let TOKEN = '';
/** A token that is not the account's: Twilio answers it 401. */
const WRONG_TOKEN = '0a'.repeat(16);

/** Everything reachable from a value, errors' message, stack and cause included, as text. */
function dump(v: unknown, seen = new Set<unknown>()): string {
  if (v === null || v === undefined) return String(v);
  if (typeof v !== 'object') return String(v);
  if (seen.has(v)) return '';
  seen.add(v);
  const parts: string[] = [];
  if (v instanceof Error) parts.push(v.name, v.message, v.stack ?? '', dump((v as { cause?: unknown }).cause, seen));
  if (v instanceof Secret) return '[Secret]';
  for (const k of Object.getOwnPropertyNames(v)) {
    parts.push(k, dump((v as Record<string, unknown>)[k], seen));
  }
  try {
    parts.push(JSON.stringify(v) ?? '');
  } catch {
    // circular: covered field by field above
  }
  return parts.join(' ');
}

const captured: unknown[] = [];
const keep = async <T>(p: Promise<T>): Promise<void> => {
  try {
    captured.push(await p);
  } catch (err) {
    captured.push(err);
  }
};

function forbidden(): string[] {
  return [TOKEN, Buffer.from(`${SID}:${TOKEN}`).toString('base64'), WRONG_TOKEN, Buffer.from(`${SID}:${WRONG_TOKEN}`).toString('base64')];
}

function adapter(fetchImpl: TwilioFetch, token: string = TOKEN): TwilioAdapter {
  return new TwilioAdapter({
    ...DEFAULT_TWILIO_SETTINGS,
    webhookBaseUrl: BASE,
    accountMode: 'tenant',
    accountSid: SID,
    authToken: new Secret(token),
    fetchImpl,
    rateLimiter: new InMemoryDialRateLimiter(),
    callsPerSecond: 100,
  });
}

const dial = () => ({
  callId: CALL_ID,
  to: '+919812345678',
  from: '+14155550100',
  webhookUrl: `${BASE}/webrtc-answer/${CALL_ID}?token=a`,
  statusCallbackUrl: `${BASE}/webrtc-status/${CALL_ID}?token=s`,
  maxDuration: 600,
});

beforeAll(async () => {
  await carrier.start();
  SID = carrier.accountSid;
  TOKEN = carrier.authToken;
  carrier.addNumber(SID, { phoneNumber: '+14155550100' });
});
afterAll(async () => { await carrier.stop(); });
beforeEach(() => { logs.lines.length = 0; captured.length = 0; });

describe('the Auth Token is in no log line, error or verdict', () => {
  it('across dials, refusals, a timeout, a network failure, a hangup, a recording and a status read', async () => {
    const a = adapter(carrier.fetch);
    const placed = await a.initiateCall(dial());
    captured.push(placed);
    for (const fault of [
      { kind: 'status', status: 401 },
      { kind: 'status', status: 429 },
      { kind: 'status', status: 400, code: 21211 },
      { kind: 'malformed' },
      { kind: 'reset' },
    ] as const) {
      carrier.injectFault('create_call', fault);
      await keep(a.initiateCall(dial()));
    }
    // A timeout and a connect failure, from a transport that throws.
    const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    const refused = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
    await keep(adapter(async () => { throw timeout; }).initiateCall(dial()));
    await keep(adapter(async () => { throw refused; }).initiateCall(dial()));
    await keep(adapter(async () => { throw refused; }).getCallStatus(placed.providerCallId));
    await keep(adapter(async () => { throw refused; }).getRecordingUrl(placed.providerCallId));
    await keep(adapter(async () => { throw refused; }).startRecording(placed.providerCallId, { callbackUrl: `${BASE}/r` } as never));
    // A refusal before sending.
    await keep(a.initiateCall({ ...dial(), to: 'sip:x@y' }));
    // Status, recording on a queued call (refused), hangups (live, repeated, refused).
    await keep(a.getCallStatus(placed.providerCallId));
    await keep(a.startRecording(placed.providerCallId, { callbackUrl: `${BASE}/r` } as never));
    await keep(a.endCall(placed.providerCallId));
    await keep(a.endCall(placed.providerCallId));
    carrier.injectFault('update_call', { kind: 'status', status: 401 });
    await keep(a.endCall(placed.providerCallId));
    carrier.injectFault('update_call', { kind: 'status', status: 500 });
    await keep(a.endCall(placed.providerCallId));
    await keep(a.endCall('not-a-sid'));
    // A wrong token: Twilio itself refuses it (a real 401, no injected fault), on a dial, a status
    // read and a recording; neither token is ever written.
    const wrong = adapter(carrier.fetch, WRONG_TOKEN);
    const probe = await wrong.request('GET', `Calls/${placed.providerCallId}.json`, 'probe');
    expect(probe.status).toBe(401);
    captured.push(probe);
    const refusedDial = await wrong.initiateCall(dial()).catch((e: unknown) => e);
    expect(refusedDial).toBeInstanceOf(CarrierAuthRejectedError);
    captured.push(refusedDial);
    await keep(wrong.getCallStatus(placed.providerCallId));
    await keep(wrong.startRecording(placed.providerCallId, { callbackUrl: `${BASE}/r` } as never));
    expect(captured.at(-1)).toMatchObject({ kind: 'auth_rejected', httpStatus: 401 });

    expect(logs.lines.length).toBeGreaterThan(5);
    expect(captured.length).toBeGreaterThan(15);
    const text = `${dump(logs.lines)}\n${dump(captured)}`;
    for (const secret of forbidden()) expect(text).not.toContain(secret);
    // The adapter itself prints no token.
    expect(dump(a)).not.toContain(TOKEN);
    expect(JSON.stringify(a)).not.toContain(TOKEN);
  });

  it('across a credential check (the answer carries auth_token) and a number sync, ok and refused', async () => {
    const f = carrier.fetch as unknown as FetchLike;
    const pub = { account_sid: SID };
    const sec = { auth_token: TOKEN };
    // The account body really does hold the token (the mock answers as Twilio does).
    const body = await (await carrier.fetch(carrier.apiUrl('.json'), { headers: { Authorization: carrier.basicAuth() } })).json() as Record<string, unknown>;
    expect(body['auth_token']).toBe(TOKEN);

    await keep(twilioSpec.check!(pub, sec, { fetch: f }));
    carrier.account().status = 'suspended';
    await keep(twilioSpec.check!(pub, sec, { fetch: f }));
    carrier.account().status = 'active';
    carrier.injectFault('account', { kind: 'status', status: 500 });
    await keep(twilioSpec.check!(pub, sec, { fetch: f }));
    carrier.injectFault('account', { kind: 'malformed' });
    await keep(twilioSpec.check!(pub, sec, { fetch: f }));
    await keep(twilioSpec.listNumbers!(pub, sec, { fetch: f }));
    carrier.injectFault('list_numbers', { kind: 'status', status: 401 });
    await keep(twilioSpec.listNumbers!(pub, sec, { fetch: f }));
    carrier.injectFault('list_numbers', { kind: 'reset' });
    await keep(twilioSpec.listNumbers!(pub, sec, { fetch: f }));

    expect(captured).toHaveLength(7);
    const text = `${dump(logs.lines)}\n${dump(captured)}`;
    for (const secret of forbidden()) expect(text).not.toContain(secret);
  });
});
