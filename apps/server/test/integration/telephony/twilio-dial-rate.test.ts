import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@magick-agency/observability/metrics/voice', () => ({ trackCarrierDialRefusal: vi.fn() }));

import { closeTestRedis, flushTestRedis, getTestRedis } from '../../helpers/test-redis.js';
import { RedisDialRateLimiter } from '../../../src/telephony/dial-rate.js';
import { DEFAULT_TWILIO_SETTINGS, TwilioAdapter } from '../../../src/telephony/twilio/twilio.adapter.js';
import { Secret } from '../../../src/telephony/credentials/secret.js';
import { CarrierRateLimitedError, isDialOutcomeUnknown } from '../../../src/telephony/carrier-errors.js';
import { clearTwilioAccountOwnersForTests } from '../../../src/telephony/twilio/twilio-account-owner.js';
import { MockTwilioCarrier } from '../../mocks/twilio/index.js';
import type { OutboundCallRequest } from '../../../src/telephony/types.js';

/**
 * Twilio's calls-per-second gate (docs/twilio.md §2.6, TW7) on REAL Redis (6383, a non-zero db),
 * in front of the REAL `TwilioAdapter` dialling the mock Twilio carrier: every process that dials
 * on one Twilio account (the primary and each media worker, here two adapters on their own
 * limiters) counts one window, `<prefix>twilio:dial_rate:<AccountSid>`; another account has its
 * own, and a subaccount counts in its parent's (TW12: the window is the owner's, read from the
 * account's `owner_account_sid` at its first dial). A dial that gets no slot within `TWILIO_DIAL_RATE_MAX_WAIT_MS` is refused before anything
 * reaches Twilio (`local_gate`); one that gets a slot within it waits and is placed.
 */

const PREFIX = 'ma-test:twilio-dial-rate:';
const BASE = 'https://agency.test/api/v1/webhooks/twilio';
const CALL_ID = 'c0ffee00-0000-4000-8000-0000000000d1';

const carrier = new MockTwilioCarrier({ accounts: [{}, {}] });
const [first, second] = [...carrier.accounts.values()];
// Two subaccounts of `first`, as two tenants' credentials would name them.
const subA = carrier.addAccount({ ownerSid: first!.sid });
const subB = carrier.addAccount({ ownerSid: first!.sid });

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
beforeEach(async () => {
  await flushTestRedis();
  clearTwilioAccountOwnersForTests();
});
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

  it('two subaccounts of one parent, in two processes, share the parent`s window: the second is refused unsent; the parent`s own dial waits on it too', async () => {
    const tenantA = adapter(subA, 0);
    const tenantB = adapter(subB, 0);
    expect((await tenantA.initiateCall(dial(1))).providerCallId).toMatch(/^CA[0-9a-f]{32}$/);
    const err = await tenantB.initiateCall(dial(2)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CarrierRateLimitedError);
    expect((err as CarrierRateLimitedError).source).toBe('local_gate');
    expect(carrier.requestsTo('create_call', subB.sid)).toHaveLength(0);
    // Each asked Twilio for its owner once, before its gate.
    expect(carrier.requestsTo('account', subA.sid)).toHaveLength(1);
    expect(carrier.requestsTo('account', subB.sid)).toHaveLength(1);
    // The parent itself (the service's account, say) counts in the same window.
    expect(await adapter(first!, 0).initiateCall(dial(3)).catch((e: unknown) => e)).toBeInstanceOf(CarrierRateLimitedError);
    expect(await getTestRedis().zcard(`${PREFIX}twilio:dial_rate:${first!.sid}`)).toBe(1);
    expect(await getTestRedis().exists(`${PREFIX}twilio:dial_rate:${subA.sid}`)).toBe(0);
    // An account under another parent dials.
    expect((await adapter(second!, 0).initiateCall(dial(4))).providerCallId).toMatch(/^CA[0-9a-f]{32}$/);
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
