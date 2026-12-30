import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import Redis from 'ioredis';
import { TEST_REDIS_URL } from '../../helpers/test-redis.js';
import { SharedCallerIdHolds } from '../../../src/telephony/caller-id-hold.js';

/*
 * A held caller ID across processes, on real Redis (docs/gossip.md §5): a media worker dials and
 * holds, the primary paces and leaves the number out.
 */
const redis = new Redis(TEST_REDIS_URL);
const NUMBER = '+918035550100';
const key = 'caller_id_hold:gossip:918035550100';
beforeEach(async () => { await redis.del(key); });
afterAll(async () => { await redis.quit(); });

describe('SharedCallerIdHolds', () => {
  it('one process holds, another leaves the number out until the hold ends', async () => {
    const [dials, paces] = [new SharedCallerIdHolds(redis), new SharedCallerIdHolds(redis)];
    await dials.hold('gossip', NUMBER, 300);
    expect(await paces.withoutHeld('gossip', ['918035550100', '+918035550101'])).toEqual(['+918035550101']);
    expect(await paces.withoutHeld('voicelink', [NUMBER])).toEqual([NUMBER]);
    await new Promise((r) => { setTimeout(r, 400); });
    expect(await paces.withoutHeld('gossip', [NUMBER])).toEqual([NUMBER]);
    expect(await dials.withoutHeld('gossip', [NUMBER])).toEqual([NUMBER]);
  });

  it('a shorter hold never cuts a longer one', async () => {
    const holds = new SharedCallerIdHolds(redis);
    await holds.hold('gossip', NUMBER, 60_000);
    await holds.hold('gossip', NUMBER, 100);
    expect(await redis.pttl(key)).toBeGreaterThan(50_000);
    await new Promise((r) => { setTimeout(r, 150); });
    expect(await holds.withoutHeld('gossip', [NUMBER])).toEqual([]);
  });

  it('with Redis away it still holds in its own process', async () => {
    const down = { eval: () => Promise.reject(new Error('down')), mget: () => Promise.reject(new Error('down')) };
    const holds = new SharedCallerIdHolds(down as never);
    await holds.hold('gossip', NUMBER, 60_000);
    expect(await holds.withoutHeld('gossip', [NUMBER])).toEqual([]);
  });
});
