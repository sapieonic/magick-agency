import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { closeTestRedis, flushTestRedis, getTestRedis } from '../setup/test-utils.js';
import { TEST_REDIS_URL } from '../../helpers/test-redis.js';

/*
 * The pooled pick (ring first, pick the agent at the answer; docs/predictive.md §6 stage 4),
 * against REAL Redis running the REAL script (`RESERVE_POOLED_SCRIPT`, `reservePooled`): the
 * longest-waiting `available` candidate, none with a guard field, reserved in the same step.
 * Independent connections for the races, as `agency-agent-cas.test.ts` explains.
 */

const { AgentStateMachine, AGENT_LEASE_MS } = await import('../../../src/agency/agent-state-machine.js');
const { holdBackForInbound, pooledPickCandidates } = await import('../../../src/agency/pacing/inbound-hold-back.js');

function makeClients(n: number): Redis[] {
  return Array.from({ length: n }, () => new Redis(TEST_REDIS_URL));
}

const key = (sessionId: string): string => `agency:agent:${sessionId}:state`;

/** An `available` agent whose `since` is `since` (epoch ms): the idle clock the pick orders on. */
async function availableSince(sessionId: string, since: number): Promise<void> {
  const base = new AgentStateMachine(getTestRedis(), '');
  await base.set(sessionId, 'available', { leaseMs: AGENT_LEASE_MS.available, sinceMs: since });
}

describe('pooled reservation at the answer (integration, real Lua)', () => {
  beforeEach(flushTestRedis);
  afterAll(closeTestRedis);

  it('reserves the longest-waiting available candidate, in one step, with the dialling lease', async () => {
    const sm = new AgentStateMachine(getTestRedis(), '');
    const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
    const now = Date.now();
    await availableSince(a, now - 1_000);
    await availableSince(b, now - 5_000); // waited longest
    await availableSince(c, now - 3_000);
    await getTestRedis().hset(key(b), 'reason', 'stale', 'ring', '1', 'push', '1');

    const res = await sm.reservePooled([a, b, c], 'attempt-1');
    expect(res).toEqual({ picked: b });
    const live = await sm.get(b);
    expect(live?.state).toBe('reserved');
    expect(live?.attemptId).toBe('attempt-1');
    // A fresh `since`, and the CAS-to-reserved field rules: ring, push and reason cleared.
    expect(live!.since!).toBeGreaterThanOrEqual(now);
    const raw = await getTestRedis().hgetall(key(b));
    expect(raw['ring']).toBeUndefined();
    expect(raw['push']).toBeUndefined();
    expect(raw['reason']).toBeUndefined();
    const ttl = await getTestRedis().pttl(key(b));
    expect(ttl).toBeGreaterThan(AGENT_LEASE_MS.reserved_dialing - 1_000);
    expect(ttl).toBeLessThanOrEqual(AGENT_LEASE_MS.reserved_dialing);
    // The others untouched.
    expect((await sm.get(a))?.state).toBe('available');
    expect((await sm.get(c))?.state).toBe('available');
  });

  it('ties on since go to the smaller session id', async () => {
    const sm = new AgentStateMachine(getTestRedis(), '');
    const since = Date.now() - 2_000;
    const ids = ['bbbbbbbb-0000-4000-8000-000000000000', 'aaaaaaaa-0000-4000-8000-000000000000'];
    for (const id of ids) await availableSince(id, since);
    expect(await sm.reservePooled(ids, 'att')).toEqual({ picked: 'aaaaaaaa-0000-4000-8000-000000000000' });
  });

  it('never picks a candidate that is not available, or holds a guard field', async () => {
    const sm = new AgentStateMachine(getTestRedis(), '');
    const redis = getTestRedis();
    const now = Date.now();
    // Each of these waited longer than the one clean candidate, so a missing guard picks it.
    const onBreak = randomUUID();
    await sm.set(onBreak, 'break', { leaseMs: 30_000, breakReason: 'lunch', sinceMs: now - 60_000 });
    const reserved = randomUUID();
    await sm.set(reserved, 'reserved', { attemptId: 'other', leaseMs: 30_000, sinceMs: now - 50_000 });
    const onCall = randomUUID();
    await sm.set(onCall, 'on_call', { attemptId: 'other2', leaseMs: 30_000, sinceMs: now - 45_000 });
    const manual = randomUUID();
    await availableSince(manual, now - 40_000);
    await redis.hset(key(manual), 'manual', 'manual-call-1');
    const softphone = randomUUID();
    await availableSince(softphone, now - 30_000);
    await redis.hset(key(softphone), 'softphone', '1');
    const inbound = randomUUID();
    await availableSince(inbound, now - 20_000);
    await redis.hset(key(inbound), 'inbound', 'inbound-call-1');
    const lapsed = randomUUID(); // no key at all
    const clean = randomUUID();
    await availableSince(clean, now - 1_000);

    const all = [onBreak, reserved, onCall, manual, softphone, inbound, lapsed, clean];
    expect(await sm.reservePooled(all, 'att-x')).toEqual({ picked: clean });
    // Nothing else moved.
    expect((await sm.get(onBreak))?.state).toBe('break');
    expect((await sm.get(reserved))?.attemptId).toBe('other');
    expect((await sm.get(manual))?.state).toBe('available');
    expect((await sm.get(softphone))?.state).toBe('available');
    expect((await sm.get(inbound))?.state).toBe('available');
    expect(await sm.get(lapsed)).toBeNull();
    // With the clean one taken, nobody qualifies.
    expect(await sm.reservePooled(all, 'att-y')).toEqual({ picked: null, reason: 'none_free' });
  });

  it('no candidates is none free, without asking Redis; a Redis failure is unavailable', async () => {
    expect(await new AgentStateMachine(getTestRedis(), '').reservePooled([], 'a')).toEqual({ picked: null, reason: 'none_free' });
    const broken = new Redis(TEST_REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 0 });
    broken.disconnect();
    expect(await new AgentStateMachine(broken, '').reservePooled([randomUUID()], 'a'))
      .toEqual({ picked: null, reason: 'unavailable' });
  });

  describe('the inbound hold-back, on the state the script reads (IQ2)', () => {
    /** Four agents, a longest idle; every station can take inbound calls unless `holdable` says. */
    async function four(): Promise<string[]> {
      const now = Date.now();
      const ids = ['aaaaaaaa', 'bbbbbbbb', 'cccccccc', 'dddddddd'].map((p) => `${p}-0000-4000-8000-000000000000`);
      for (const [i, id] of ids.entries()) await availableSince(id, now - (4 - i) * 1_000);
      return ids;
    }

    it('passes over the n longest idle available now, then picks: an agent who left available is not held in place of one free now', async () => {
      const sm = new AgentStateMachine(getTestRedis(), '');
      const [a, b, c, d] = await four();
      // a was the longest idle when pacing last looked; it has since taken a call. Its `since` is
      // kept the oldest, so only its state (never its place in an order) keeps it out of the hold.
      await sm.set(a!, 'on_call', { attemptId: 'other', leaseMs: 30_000, sinceMs: Date.now() - 60_000 });
      const all = [d!, b!, a!, c!]; // the registry's order: none in particular
      expect(await sm.reservePooled(all, 'att-1', { n: 1, holdable: [true, true, true, true] })).toEqual({ picked: c });
      // b, kept for the waiting caller, is still available.
      expect((await sm.get(b!))?.state).toBe('available');
      // With no hold-back, the same candidates go to b.
      expect(await sm.reservePooled(all, 'att-2')).toEqual({ picked: b });
    });

    it('a station that cannot take inbound calls is never held nor counted toward n (IQ46)', async () => {
      const sm = new AgentStateMachine(getTestRedis(), '');
      const [a, b, c] = await four();
      // a cannot take a caller: picked first; n = 1 falls on b.
      expect(await sm.reservePooled([a!, b!, c!], 'att-1', { n: 1, holdable: [false, true, true] })).toEqual({ picked: a });
      expect(await sm.reservePooled([a!, b!, c!], 'att-2', { n: 1, holdable: [false, true, true] })).toEqual({ picked: c });
    });

    it('n at or above the holdable agents free: none free, nobody moved', async () => {
      const sm = new AgentStateMachine(getTestRedis(), '');
      const ids = await four();
      expect(await sm.reservePooled(ids, 'att-1', { n: 4, holdable: [true, true, true, true] }))
        .toEqual({ picked: null, reason: 'none_free' });
      for (const id of ids) expect((await sm.get(id))?.state).toBe('available');
    });

    it('n of 0 is no hold-back', async () => {
      const sm = new AgentStateMachine(getTestRedis(), '');
      const [a, b] = await four();
      expect(await sm.reservePooled([b!, a!], 'att-1', { n: 0, holdable: [true, true] })).toEqual({ picked: a });
    });

    it('pooledPickCandidates then the script equal holdBackForInbound over the agents available now (preferred and n), then the first with no guard field', async () => {
      const sm = new AgentStateMachine(getTestRedis(), '');
      const redis = getTestRedis();
      // A seeded generator (mulberry32), so a failure replays.
      let seed = 20261207;
      const rnd = (k: number): number => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * k);
      };
      // Rounds where the hold-back changed who was picked: the property must have been exercised.
      let holdMattered = 0;
      const STATES = ['available', 'available', 'available', 'break', 'on_call', 'reserved', 'wrapup', 'gone'] as const;
      const now = Date.now();
      for (let round = 0; round < 150; round++) {
        await redis.flushdb();
        const size = 1 + rnd(8);
        const ids: string[] = Array.from({ length: size }, () => randomUUID());
        const since = new Map<string, number>();
        const state = new Map<string, string>();
        const guarded = new Set<string>();
        for (const id of ids) {
          const st = STATES[rnd(STATES.length)]!;
          // Few distinct clocks, so ties on since (broken on the session id) are common.
          const at = now - (1 + rnd(4)) * 1_000;
          state.set(id, st);
          since.set(id, at);
          if (st === 'gone') continue;
          if (st === 'available') await availableSince(id, at);
          else await sm.set(id, st as never, { attemptId: 'x', leaseMs: 30_000, breakReason: 'lunch', sinceMs: at } as never);
          if (st === 'available' && rnd(5) === 0) {
            const field = ['manual', 'softphone', 'inbound'][rnd(3)]!;
            await redis.hset(key(id), field, field === 'softphone' ? '1' : `held-${round}`);
            guarded.add(id);
          }
        }
        const holdable = ids.map(() => rnd(4) !== 0);
        const n = rnd(4);
        const canTake = new Map(ids.map((id, i) => [id, holdable[i]!]));
        // Sticky callers' agents too, whatever their state, so both halves of the rule are compared.
        const hold = {
          n, preferredSessionIds: new Set(ids.filter(() => rnd(4) === 0)),
          poolCampaignIds: null, expiresAt: Number.MAX_SAFE_INTEGER,
        };
        // The tick's own rule: the agents `available` now, longest idle first (ties on the session
        // id), less holdBackForInbound's hold; the pick is the first of the rest with no guard field.
        const free = ids.filter((id) => state.get(id) === 'available')
          .map((sessionId) => ({ sessionId, since: since.get(sessionId)! }))
          .sort((x, y) => x.since - y.since || x.sessionId.localeCompare(y.sessionId));
        const kept = holdBackForInbound(free, hold, 'c', now, (id) => canTake.get(id)!);
        const expected = kept.find((c) => !guarded.has(c.sessionId))?.sessionId ?? null;
        const withoutHold = free.find((c) => !guarded.has(c.sessionId))?.sessionId ?? null;
        if (expected !== withoutHold) holdMattered++;

        // The answer's path: the candidate source's rule, then the script.
        const pick = pooledPickCandidates(ids, hold, 'c', now, (id) => canTake.get(id)!);
        const got = await sm.reservePooled(pick.sessionIds, `att-${round}`, pick.hold);
        expect(got.picked, `round ${round}: ${JSON.stringify({ n, ids, state: [...state], guarded: [...guarded], holdable, preferred: [...hold.preferredSessionIds] })}`)
          .toBe(expected);
      }
      expect(holdMattered).toBeGreaterThan(30);
    }, 60_000);
  });

  it('64 concurrent answers racing for one free agent: exactly one gets them', async () => {
    const clients = makeClients(64);
    try {
      for (let round = 0; round < 30; round++) {
        const free = randomUUID();
        const busy = Array.from({ length: 4 }, () => randomUUID());
        for (const s of busy) await new AgentStateMachine(getTestRedis(), '').set(s, 'on_call', { attemptId: 'x', leaseMs: 30_000 });
        await availableSince(free, Date.now() - 1_000);
        const candidates = [...busy, free];
        const results = await Promise.all(
          clients.map((c, i) => new AgentStateMachine(c, '').reservePooled(candidates, `att-${round}-${i}`)),
        );
        const winners = results.filter((r) => r.picked !== null);
        expect(winners, `round ${round}: the agent was reserved twice`).toHaveLength(1);
        expect(winners[0]!.picked).toBe(free);
        expect(results.filter((r) => r.picked === null && r.reason === 'unavailable')).toHaveLength(0);
        const won = results.findIndex((r) => r.picked !== null);
        expect((await new AgentStateMachine(getTestRedis(), '').get(free))?.attemptId).toBe(`att-${round}-${won}`);
      }
    } finally {
      for (const c of clients) c.disconnect();
    }
  }, 90_000);

  it('40 answers over 10 free agents: every winner a distinct agent', async () => {
    const clients = makeClients(40);
    try {
      for (let round = 0; round < 20; round++) {
        const now = Date.now();
        const sessions = Array.from({ length: 10 }, () => randomUUID());
        for (const [i, s] of sessions.entries()) await availableSince(s, now - (i + 1) * 1_000);
        const results = await Promise.all(
          clients.map((c, i) => new AgentStateMachine(c, '').reservePooled(sessions, `att-${round}-${i}`)),
        );
        const picked = results.flatMap((r) => (r.picked ? [r.picked] : []));
        expect(picked).toHaveLength(10);
        expect(new Set(picked).size, 'two answers shared one agent').toBe(10);
        expect(results.filter((r) => r.picked === null && r.reason === 'none_free')).toHaveLength(30);
      }
    } finally {
      for (const c of clients) c.disconnect();
    }
  }, 90_000);
});
