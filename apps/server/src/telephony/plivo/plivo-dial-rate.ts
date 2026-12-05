// Plivo's per-account calls-per-second gate: the carrier-neutral gate (`telephony/dial-rate.ts`)
// under the names the Plivo adapter has always used. A Plivo account admits only a few new
// calls a second (2 by default), keyed here by its auth_id alone; the Redis key is unchanged,
// `<prefix>plivo:dial_rate:<auth_id>` ({@link RedisPlivoDialRateLimiter}).
//
// The limiter is process-wide and set at voice bootstrap (`setPlivoDialRateLimiter`,
// `bootstrap/voice.ts`); until then, and in unit tests, an in-memory one counts per process.
import type Redis from 'ioredis';
import {
  acquireDialSlot,
  dialRateKey,
  InMemoryDialRateLimiter,
  RedisDialRateLimiter,
  type DialRateLimiter,
  type DialSlot,
} from '../dial-rate.js';

export type { DialSlot, AcquireOptions } from '../dial-rate.js';

/** A limiter keyed by a Plivo auth_id: the neutral limiter's shape. */
export type PlivoDialRateLimiter = DialRateLimiter;

/** Counts per process, keyed by auth_id. Tests, and the fallback while Redis errors. */
export const InMemoryPlivoDialRateLimiter = InMemoryDialRateLimiter;
export type InMemoryPlivoDialRateLimiter = InMemoryDialRateLimiter;

/**
 * Counts in Redis, keyed by auth_id: the neutral Redis limiter on the key
 * `dialRateKey('plivo', auth_id)`, so the Redis key stays `<prefix>plivo:dial_rate:<auth_id>`.
 */
export class RedisPlivoDialRateLimiter implements PlivoDialRateLimiter {
  private readonly inner: RedisDialRateLimiter;

  constructor(
    redis: Pick<Redis, 'eval'> & Partial<Pick<Redis, 'evalsha'>>,
    keyPrefix: string,
    now: () => number = Date.now,
  ) {
    this.inner = new RedisDialRateLimiter(redis, keyPrefix, now);
  }

  tryAcquire(accountRef: string, perSecond: number): Promise<DialSlot> {
    return this.inner.tryAcquire(dialRateKey('plivo', accountRef), perSecond);
  }
}

let limiter: PlivoDialRateLimiter = new InMemoryPlivoDialRateLimiter();

/** Install the process-wide Plivo limiter (voice bootstrap). Null restores the in-memory one. */
export function setPlivoDialRateLimiter(next: PlivoDialRateLimiter | null): void {
  limiter = next ?? new InMemoryPlivoDialRateLimiter();
}

export function getPlivoDialRateLimiter(): PlivoDialRateLimiter {
  return limiter;
}

/** Wait for a dial slot on a Plivo auth_id (`acquireDialSlot`). */
export const acquirePlivoDialSlot = acquireDialSlot;
