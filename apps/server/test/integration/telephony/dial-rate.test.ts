import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeTestRedis, flushTestRedis, getTestRedis } from '../../helpers/test-redis.js';
import { RedisDialRateLimiter, acquireDialSlot, dialRateKey } from '../../../src/telephony/dial-rate.js';
import { RedisPlivoDialRateLimiter } from '../../../src/telephony/plivo/plivo-dial-rate.js';

/**
 * The carrier-neutral calls-per-second gate (`telephony/dial-rate.ts`) on REAL Redis (6383, a
 * non-zero db): each carrier account its own key, `<prefix><carrier>:dial_rate:<account>`, and
 * Plivo's key through the neutral limiter the same as through its own names, so the two count
 * one window. The clocks are injected; nothing here waits on wall time.
 */

const PREFIX = 'ma-test:neutral-dial-rate:';
const TWILIO_ACCOUNT = `AC${'0123456789abcdef'.repeat(2)}`;

describe('RedisDialRateLimiter on real Redis', () => {
  beforeEach(async () => {
    await flushTestRedis();
  });

  afterAll(async () => {
    await closeTestRedis();
  });

  it('keys a carrier account as <prefix><carrier>:dial_rate:<account>, one window per account', async () => {
    const t = 70_000;
    const rate = new RedisDialRateLimiter(getTestRedis(), PREFIX, () => t);
    expect((await rate.tryAcquire(dialRateKey('twilio', TWILIO_ACCOUNT), 1)).admitted).toBe(true);
    expect(await rate.tryAcquire(dialRateKey('twilio', TWILIO_ACCOUNT), 1)).toEqual({ admitted: false, retryAfterMs: 1000 });
    expect(await getTestRedis().zcard(`${PREFIX}twilio:dial_rate:${TWILIO_ACCOUNT}`)).toBe(1);
    // Another carrier with the same account ref is another window.
    expect((await rate.tryAcquire(dialRateKey('plivo', TWILIO_ACCOUNT), 1)).admitted).toBe(true);
  });

  it('Plivo`s key is the same through the neutral limiter and through its own names: one window', async () => {
    const t = 80_000;
    const neutral = new RedisDialRateLimiter(getTestRedis(), PREFIX, () => t);
    const plivo = new RedisPlivoDialRateLimiter(getTestRedis(), PREFIX, () => t);
    expect((await plivo.tryAcquire('MA1', 2)).admitted).toBe(true);
    expect((await neutral.tryAcquire(dialRateKey('plivo', 'MA1'), 2)).admitted).toBe(true);
    expect((await plivo.tryAcquire('MA1', 2)).admitted).toBe(false);
    expect(await getTestRedis().zcard(`${PREFIX}plivo:dial_rate:MA1`)).toBe(2);
  });

  it('acquireDialSlot waits exactly until the slot frees, within the budget', async () => {
    let t = 90_000;
    const rate = new RedisDialRateLimiter(getTestRedis(), PREFIX, () => t);
    const sleeps: number[] = [];
    const opts = { perSecond: 1, maxWaitMs: 2000, now: () => t, sleep: async (ms: number) => { sleeps.push(ms); t += ms; } };
    expect(await acquireDialSlot(rate, dialRateKey('twilio', TWILIO_ACCOUNT), opts)).toEqual({ admitted: true, waitedMs: 0 });
    t += 400;
    expect(await acquireDialSlot(rate, dialRateKey('twilio', TWILIO_ACCOUNT), opts)).toEqual({ admitted: true, waitedMs: 600 });
    expect(sleeps).toEqual([600]);
  });
});
