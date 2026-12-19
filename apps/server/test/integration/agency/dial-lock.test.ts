/**
 * `DialLocks` on a REAL Redis (SEC7, docs/security.md §1.1): many dials to one number at once,
 * exactly one goes out; the release is compare-and-delete by token, so a holder whose lock lapsed
 * cannot free the next holder's; the key's TTL. The dialler's and the soft phone's use of it are
 * `pooled-dialing.test.ts` and `api/softphone-routes.test.ts`; the in-process lock and the
 * fail-open are `test/unit/agency/dial-lock.test.ts`.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import Redis from 'ioredis';
import { TEST_REDIS_URL } from '../../helpers/test-redis.js';
import { DIAL_LOCK_TTL_MS, DialLocks } from '../../../src/agency/dial-lock.js';

const redis = new Redis(TEST_REDIS_URL, { maxRetriesPerRequest: 3 });
const SCOPE = { tenantId: 't-1', accountId: 'a-1', phone: '+919820041772' };

beforeEach(async () => { await redis.flushdb(); });
afterAll(async () => { await redis.flushdb(); redis.disconnect(); });

describe('DialLocks over Redis', () => {
  it('twenty dials to one number at once: exactly one takes it, every other is told who holds it', async () => {
    const locks = new DialLocks(redis, 'it:');
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) =>
      locks.acquire(SCOPE, i % 2 === 0 ? `attempt:a${i}` : `manual:s${i}`)));
    const won = results.filter((r) => r.ok);
    expect(won).toHaveLength(1);
    const holder = (await redis.get(locks.key(SCOPE)))!.split(':').slice(0, 2).join(':');
    for (const r of results) if (!r.ok) expect(r.heldBy).toBe(holder);
    const ttl = await redis.pttl(locks.key(SCOPE));
    expect(ttl).toBeGreaterThan(DIAL_LOCK_TTL_MS - 5_000);
    expect(ttl).toBeLessThanOrEqual(DIAL_LOCK_TTL_MS);
    if (won[0]!.ok) await won[0]!.handle.release();
    expect(await redis.exists(locks.key(SCOPE))).toBe(0);
  });

  it('two processes sharing Redis exclude each other (one lock per number, not per process)', async () => {
    const one = new DialLocks(redis, 'it:');
    const two = new DialLocks(redis, 'it:');
    const first = await one.acquire(SCOPE, 'attempt:a1');
    expect(first.ok).toBe(true);
    expect((await two.acquire(SCOPE, 'manual:s2')).ok).toBe(false);
    if (first.ok) await first.handle.release();
    expect((await two.acquire(SCOPE, 'manual:s2')).ok).toBe(true);
  });

  it('a holder whose lock lapsed cannot free the lock the next dial took', async () => {
    const locks = new DialLocks(redis, 'it:');
    const first = await locks.acquire(SCOPE, 'attempt:a1');
    expect(first.ok).toBe(true);
    // The lapse, without waiting for it: the key goes, and another dial takes the number.
    await redis.del(locks.key(SCOPE));
    const second = await locks.acquire(SCOPE, 'manual:s2');
    expect(second.ok).toBe(true);
    if (first.ok) await first.handle.release();
    expect(await redis.exists(locks.key(SCOPE))).toBe(1);
    expect(await locks.acquire(SCOPE, 'attempt:a3')).toEqual({ ok: false, heldBy: 'manual:s2' });
    if (second.ok) await second.handle.release();
  });
});
