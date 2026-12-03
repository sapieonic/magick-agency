import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@magick-agency/observability/metrics/voice', () => ({ trackCarrierDialRefusal: vi.fn() }));

import { closeTestRedis, flushTestRedis, getTestRedis } from '../../helpers/test-redis.js';
import { RedisDialRateLimiter } from '../../../src/telephony/dial-rate.js';
import { DEFAULT_TWILIO_SETTINGS, TwilioAdapter } from '../../../src/telephony/twilio/twilio.adapter.js';
import { Secret } from '../../../src/telephony/credentials/secret.js';
import { CarrierRateLimitedError, isDialOutcomeUnknown } from '../../../src/telephony/carrier-errors.js';
import { MockTwilioCarrier } from '../../mocks/twilio/index.js';
import type { OutboundCallRequest } from '../../../src/telephony/types.js';

/**
 * Twilio's calls-per-second gate (docs/twilio.md §2.6, TW7) on REAL Redis (6383, a non-zero db),
 * in front of the REAL `TwilioAdapter` dialling the mock Twilio carrier: every process that dials
 * on one Twilio account (the primary and each media worker, here two adapters on their own
 * limiters) counts one window, `<prefix>twilio:dial_rate:<AccountSid>`; another account has its
 * own. A dial that gets no slot within `TWILIO_DIAL_RATE_MAX_WAIT_MS` is refused before anything
 * reaches Twilio (`local_gate`); one that gets a slot within it waits and is placed.
 */

const PREFIX = 'ma-test:twilio-dial-rate:';
const BASE = 'https://agency.test/api/v1/webhooks/twilio';
const CALL_ID = 'c0ffee00-0000-4000-8000-0000000000d1';

const carrier = new MockTwilioCarrier({ accounts: [{}, {}] });
const [first, second] = [...carrier.accounts.values()];

/** One process's adapter on `account`, on its own Redis limiter (the window is shared in Redis). */
function adapter(account: { sid: string; authToken: string }, maxWaitMs: number): TwilioAdapter {
  return new TwilioAdapter({
    ...DEFAULT_TWILIO_SETTINGS,
    webhookBaseUrl: BASE,
    accountMode: 'tenant',
    accountSid: account.sid,
    authToken: new Secret(account.authToken),
    fetchImpl: carrier.fetch,
    rateLimiter: new RedisDialRateLimiter(getTestRedis(), PREFIX),
    callsPerSecond: 1,
    dialRateMaxWaitMs: maxWaitMs,
  });
}

const dial = (n: number): OutboundCallRequest => ({
  callId: CALL_ID,
  to: `+91981234560${n}`,
  from: '+14155550100',
  webhookUrl: `${BASE}/webrtc-answer/${CALL_ID}?token=answer-tok`,
  statusCallbackUrl: `${BASE}/webrtc-status/${CALL_ID}?token=status-tok`,
  maxDuration: 600,
});

beforeAll(async () => { await carrier.start(); });
beforeEach(async () => { await flushTestRedis(); });
afterEach(async () => {
  await carrier.settled();
  carrier.reset();
});
afterAll(async () => {
  await carrier.stop();
  await closeTestRedis();
});

describe('Twilio`s calls-per-second gate across processes, on real Redis', () => {
  it('two processes on one account share one window: the second dial in the second is refused unsent (`local_gate`); another account dials', async () => {
    const primary = adapter(first!, 0);
    const workerProcess = adapter(first!, 0);
    expect((await primary.initiateCall(dial(1))).providerCallId).toMatch(/^CA[0-9a-f]{32}$/);
    const err = await workerProcess.initiateCall(dial(2)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CarrierRateLimitedError);
    expect((err as CarrierRateLimitedError).source).toBe('local_gate');
    expect(isDialOutcomeUnknown(err)).toBe(false);
    // Nothing reached Twilio for it.
    expect(carrier.requestsTo('create_call', first!.sid)).toHaveLength(1);
    // The other account's window is its own.
    expect((await adapter(second!, 0).initiateCall(dial(3))).providerCallId).toMatch(/^CA[0-9a-f]{32}$/);
    expect(carrier.requestsTo('create_call', second!.sid)).toHaveLength(1);
    // The window is keyed by the Account SID.
    expect(await getTestRedis().zcard(`${PREFIX}twilio:dial_rate:${first!.sid}`)).toBe(1);
    expect(await getTestRedis().zcard(`${PREFIX}twilio:dial_rate:${second!.sid}`)).toBe(1);
  });

  it('a dial given time to wait for the slot is placed once the window frees, a second after the first', async () => {
    const a = adapter(first!, 3_000);
    const b = adapter(first!, 3_000);
    const t0 = Date.now();
    await a.initiateCall(dial(1));
    await b.initiateCall(dial(2));
    const waited = Date.now() - t0;
    expect(waited).toBeGreaterThanOrEqual(900);
    const dials = carrier.requestsTo('create_call', first!.sid);
    expect(dials.map((q) => q.status)).toEqual([201, 201]);
  });
});
