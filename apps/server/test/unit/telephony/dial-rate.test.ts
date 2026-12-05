// The carrier-neutral calls-per-second gate (`telephony/dial-rate.ts`): the sliding window and the
// bounded wait are Plivo's, pinned by `plivo/plivo-dial-rate.test.ts` through its names; this pins
// what is new: the key per carrier account, the Redis key it maps to, the process-wide limiter,
// and that Plivo's names are the neutral code with Plivo's Redis key unchanged. The script runs
// against real Redis in test/integration/telephony/dial-rate.test.ts.
import { describe, it, expect, vi } from 'vitest';

vi.mock('@magick-agency/observability', () => ({
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import {
  InMemoryDialRateLimiter,
  RedisDialRateLimiter,
  acquireDialSlot,
  dialRateKey,
  getDialRateLimiter,
  setDialRateLimiter,
} from '../../../src/telephony/dial-rate.js';
import {
  InMemoryPlivoDialRateLimiter,
  RedisPlivoDialRateLimiter,
  acquirePlivoDialSlot,
  getPlivoDialRateLimiter,
} from '../../../src/telephony/plivo/plivo-dial-rate.js';

const TWILIO_ACCOUNT = `AC${'0123456789abcdef'.repeat(2)}`;

function fakeRedis() {
  const store = new InMemoryDialRateLimiter(() => 0);
  const evalFn = vi.fn(async (_s: string, _n: number, key: string, _t: number, limit: number) => {
    const s = await store.tryAcquire(key, limit);
    return s.admitted ? [1, 0] : [0, s.retryAfterMs];
  });
  return { redis: { eval: evalFn } as never, eval: evalFn };
}

describe('the dial-rate key', () => {
  it('is <carrier>:<account>', () => {
    expect(dialRateKey('twilio', TWILIO_ACCOUNT)).toBe(`twilio:${TWILIO_ACCOUNT}`);
    expect(dialRateKey('plivo', 'MA1')).toBe('plivo:MA1');
  });

  it('maps in Redis to <prefix><carrier>:dial_rate:<account>; a key with no carrier to <prefix>dial_rate:<key>', async () => {
    const r = fakeRedis();
    const l = new RedisDialRateLimiter(r.redis, 'pfx:', () => 1);
    await l.tryAcquire(dialRateKey('twilio', TWILIO_ACCOUNT), 1);
    await l.tryAcquire(dialRateKey('plivo', 'MA1'), 1);
    await l.tryAcquire('bare', 1);
    expect(r.eval.mock.calls.map((c) => c[2])).toEqual([
      `pfx:twilio:dial_rate:${TWILIO_ACCOUNT}`, 'pfx:plivo:dial_rate:MA1', 'pfx:dial_rate:bare',
    ]);
  });
});

describe('Plivo`s names over the neutral gate', () => {
  it('the Redis key is unchanged: <prefix>plivo:dial_rate:<auth_id>', async () => {
    const r = fakeRedis();
    await new RedisPlivoDialRateLimiter(r.redis, 'pfx:', () => 1).tryAcquire('MA1', 2);
    expect(r.eval.mock.calls[0]![2]).toBe('pfx:plivo:dial_rate:MA1');
  });

  it('the in-memory limiter and the wait are the neutral ones', () => {
    expect(InMemoryPlivoDialRateLimiter).toBe(InMemoryDialRateLimiter);
    expect(acquirePlivoDialSlot).toBe(acquireDialSlot);
  });
});

describe('the process-wide limiter', () => {
  it('is in-memory by default, replaceable, and null restores the default; apart from Plivo`s', () => {
    expect(getDialRateLimiter()).toBeInstanceOf(InMemoryDialRateLimiter);
    const custom = { tryAcquire: vi.fn() };
    setDialRateLimiter(custom);
    expect(getDialRateLimiter()).toBe(custom);
    expect(getPlivoDialRateLimiter()).not.toBe(custom);
    setDialRateLimiter(null);
    expect(getDialRateLimiter()).toBeInstanceOf(InMemoryDialRateLimiter);
  });
});
