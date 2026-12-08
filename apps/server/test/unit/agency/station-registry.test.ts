import { EventEmitter } from 'node:events';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// Agent presence and replica ownership.
//
// The station socket is the anchor of ownership. The Redis key is written and
// read from day one even though the runtime is single-replica, so the invariant
// "dial only on the owning replica" is exercised continuously rather than being
// dead code that rots until someone needs it.
// ---------------------------------------------------------------------------

vi.mock('@magick-agency/observability', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
  createChildLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const metrics = vi.hoisted(() => ({ trackStationReconnect: vi.fn(), trackStationDisconnect: vi.fn() }));
vi.mock('@magick-agency/observability/metrics/agency', async (orig) => ({
  ...(await orig<typeof import('@magick-agency/observability/metrics/agency')>()),
  trackStationReconnect: metrics.trackStationReconnect,
  trackStationDisconnect: metrics.trackStationDisconnect,
}));

import { StationRegistry, STATION_DROP_LOST_AFTER_MS } from '../../../src/agency/station-registry.js';
import { AGENCY_FLOOR_DISCONNECTED_ALERT_AFTER_MS } from '@magick-agency/contracts/api/agency/floor';

function fakeRedis() {
  const store = new Map<string, string>();
  return {
    store,
    set: vi.fn(async (k: string, v: string) => { store.set(k, v); return 'OK'; }),
    get: vi.fn(async (k: string) => store.get(k) ?? null),
    del: vi.fn(async (k: string) => { store.delete(k); return 1; }),
    mget: vi.fn(async (...keys: string[]) => keys.map((k) => store.get(k) ?? null)),
  };
}

/** A station socket double: an emitter (the registry's probe listens for `pong` / `close`). */
function fakeWs() {
  return Object.assign(new EventEmitter(), {
    readyState: 1,
    OPEN: 1,
    sent: [] as any[],
    closed: false,
    pings: 0,
    /** What the registry asked to be sent on the wire, not just that it closed. */
    closeArgs: [] as [number | undefined, string | undefined][],
    send(s: string) { this.sent.push(JSON.parse(s)); },
    ping() { this.pings++; },
    close(code?: number, reason?: string) {
      this.closed = true;
      this.readyState = 3;
      this.closeArgs.push([code, reason]);
    },
  });
}

const ENTRY = { campaignId: 'camp-1', tenantId: 't1', accountId: 'a1', agentUserId: 'u1' };

beforeEach(() => vi.clearAllMocks());

describe('StationRegistry ownership', () => {
  it('claims ownership in Redis on attach and clears it on detach', async () => {
    const redis = fakeRedis();
    const reg = new StationRegistry(redis as any, '', 'r1');
    const ws = fakeWs();

    await reg.attach({ sessionId: 's1', ws: ws as any, ...ENTRY });
    expect(await reg.ownerOf('s1')).toBe('r1');
    expect(redis.set).toHaveBeenCalledWith('agency:station:s1', expect.any(String), 'PX', expect.any(Number));

    await reg.detach('s1');
    expect(await reg.ownerOf('s1')).toBeNull();
    expect(reg.isLocallyOwned('s1')).toBe(false);
  });

  it('renews ownership on every heartbeat', async () => {
    const redis = fakeRedis();
    const reg = new StationRegistry(redis as any, '', 'r1');
    await reg.attach({ sessionId: 's1', ws: fakeWs() as any, ...ENTRY });
    redis.set.mockClear();

    expect(await reg.heartbeat('s1')).toBe(true);
    // The socket's own heartbeat is what keeps the key alive; losing it is what
    // removes the agent from the available pool everywhere.
    expect(redis.set).toHaveBeenCalledTimes(1);
  });

  it('refuses a heartbeat from a socket that no longer holds the session', async () => {
    // The heartbeat was keyed on the session alone, so a SUPERSEDED socket's ping
    // renewed its replacement — `lastSeen` stopped meaning "this socket pinged" and
    // started meaning "any socket for this session pinged", which is the premise
    // `silentSince` and the sweep rest on. Downstream the route answers by
    // `send(sessionId, …)`, which resolves to the attached socket, so the
    // replacement's console got a pong echoing a `ts` it never sent.
    //
    // FALSIFICATION: drop the `ws` comparison in `heartbeat` and both assertions
    // below red.
    const redis = fakeRedis();
    const reg = new StationRegistry(redis as any, '', 'r1');
    const first = fakeWs();
    const second = fakeWs();
    await reg.attach({ sessionId: 's1', ws: first as any, ...ENTRY });
    await reg.attach({ sessionId: 's1', ws: second as any, ...ENTRY });

    const beforeStale = reg.get('s1')!.lastSeen;
    redis.set.mockClear();

    expect(await reg.heartbeat('s1', first as any)).toBe(false);
    // Not renewed, in either of the two places a heartbeat writes.
    expect(redis.set).not.toHaveBeenCalled();
    expect(reg.get('s1')!.lastSeen).toBe(beforeStale);

    // And the socket that does hold it is unaffected.
    expect(await reg.heartbeat('s1', second as any)).toBe(true);
    expect(redis.set).toHaveBeenCalledTimes(1);
  });

  it('reports no heartbeat for a session it does not hold', async () => {
    const reg = new StationRegistry(fakeRedis() as any, '', 'r1');
    expect(await reg.heartbeat('ghost')).toBe(false);
  });

  it('answers ownership from the local map when Redis is absent', async () => {
    const reg = new StationRegistry(null, '', 'r1');
    await reg.attach({ sessionId: 's1', ws: fakeWs() as any, ...ENTRY });
    expect(await reg.ownerOf('s1')).toBe('r1');
    expect(await reg.ownerOf('s2')).toBeNull();
  });

  it('treats an unreadable ownership key as unowned rather than guessing', async () => {
    const redis = fakeRedis();
    redis.get.mockRejectedValueOnce(new Error('redis down'));
    const reg = new StationRegistry(redis as any, '', 'r1');
    await reg.attach({ sessionId: 's1', ws: fakeWs() as any, ...ENTRY });
    // Dialing an agent we cannot prove we own would produce an abandoned call.
    expect(await reg.ownerOf('s1')).toBeNull();
  });
});

describe('StationRegistry socket lifecycle', () => {
  it('supersedes a prior socket for the same session and closes it', async () => {
    const reg = new StationRegistry(null, '', 'r1');
    const first = fakeWs();
    const second = fakeWs();

    await reg.attach({ sessionId: 's1', ws: first as any, ...ENTRY });
    await reg.attach({ sessionId: 's1', ws: second as any, ...ENTRY });

    // A reconnect that raced the old socket's close must not leave two sockets
    // relaying the same agent's audio.
    expect(first.closed).toBe(true);
    expect(reg.socketFor('s1')).toBe(second);
    expect(reg.size()).toBe(1);
  });

  it('closes the superseded socket with 4409, not bare', async () => {
    // A bare `close()` puts no code on the wire, so the peer reports RFC 6455's
    // 1005/1006 "no status received" — which is exactly what an ordinary network
    // drop looks like. The console cannot act on the difference, the public API layer's proxy
    // laundered it to 1000, and nothing distinguishes a supersede anywhere. `4409`
    // has been declared in `AgencyStationCloseCode` since the contract landed and
    // was sent by nothing.
    const reg = new StationRegistry(null, '', 'r1');
    const first = fakeWs();

    await reg.attach({ sessionId: 's1', ws: first as any, ...ENTRY });
    await reg.attach({ sessionId: 's1', ws: fakeWs() as any, ...ENTRY });

    expect(first.closeArgs).toEqual([[4409, 'superseded']]);
  });

  it('re-attaching the SAME socket is not a supersede', async () => {
    // 4409 is terminal at the console, so sending one to the socket that is still
    // the live one would be self-inflicted. `attach` is idempotent per socket and
    // must stay that way.
    const reg = new StationRegistry(null, '', 'r1');
    const only = fakeWs();

    await reg.attach({ sessionId: 's1', ws: only as any, ...ENTRY });
    await reg.attach({ sessionId: 's1', ws: only as any, ...ENTRY });

    expect(only.closeArgs).toEqual([]);
    expect(only.closed).toBe(false);
  });

  it('a superseded socket closing does NOT evict the one that replaced it', async () => {
    const reg = new StationRegistry(null, '', 'r1');
    const first = fakeWs();
    const second = fakeWs();
    await reg.attach({ sessionId: 's1', ws: first as any, ...ENTRY });
    await reg.attach({ sessionId: 's1', ws: second as any, ...ENTRY });

    await reg.detach('s1', first as any); // the old socket's close handler fires late

    expect(reg.isLocallyOwned('s1')).toBe(true);
    expect(reg.socketFor('s1')).toBe(second);
  });

  it('detach is idempotent', async () => {
    const reg = new StationRegistry(fakeRedis() as any, '', 'r1');
    await reg.attach({ sessionId: 's1', ws: fakeWs() as any, ...ENTRY });
    await reg.detach('s1');
    await expect(reg.detach('s1')).resolves.toBeUndefined();
    expect(reg.size()).toBe(0);
  });
});

describe('StationRegistry frame delivery', () => {
  it('sends synchronously and reports delivery', async () => {
    const reg = new StationRegistry(null, '', 'r1');
    const ws = fakeWs();
    await reg.attach({ sessionId: 's1', ws: ws as any, ...ENTRY });

    // Synchronous by design: `reserved` must reach the wire inside the dial tick.
    expect(reg.send('s1', { event: 'ready', session_id: 's1', state: 'break' })).toBe(true);
    expect(ws.sent[0]).toMatchObject({ event: 'ready' });
  });

  it('sends the inbound events (AGENCY_STATION_INBOUND_EVENTS) only to a station that can take inbound calls, whoever asks: a console, a phone with caps=inbound, never an older phone (SWE-m5, IQ46)', async () => {
    const reg = new StationRegistry(fakeRedis() as any, '', 'r1');
    // A phone's socket is probed (ping/pong) from attach: the fake takes the listeners and ignores them.
    const phoneWs = () => Object.assign(fakeWs(), { on() {}, off() {}, ping() {} });
    const old = phoneWs();
    const capable = phoneWs();
    const desk = fakeWs();
    // An older app build: `client=mobile` with no caps (the attach's default for a phone).
    await reg.attach({ sessionId: 'old', ws: old as any, ...ENTRY, clientKind: 'mobile' });
    await reg.attach({ sessionId: 'capable', ws: capable as any, ...ENTRY, agentUserId: 'u3', clientKind: 'mobile', caps: new Set(['inbound']) });
    await reg.attach({ sessionId: 'desk', ws: desk as any, ...ENTRY, agentUserId: 'u2' });
    try {
      expect(reg.get('old')!.caps.has('inbound')).toBe(false);
      expect(reg.get('capable')!.caps.has('inbound')).toBe(true);
      expect(reg.get('desk')!.caps.has('inbound')).toBe(true);
      // IQ56: the floor's column, from the stations held here; a session with none is absent.
      expect(reg.inboundCapabilityBySession(['old', 'capable', 'desk', 'elsewhere'])).toEqual(
        new Map([['old', false], ['capable', true], ['desk', true]]),
      );
      expect(reg.inboundCapabilityBySession([])).toEqual(new Map());
      const frames = [
        { event: 'inbound_call', call: { id: 'c1' } },
        { event: 'customer_waiting', inbound_call_id: 'c1', from_e164: '+447700900000', waiting_since: '2026-11-09T10:00:00.000Z' },
      ] as const;
      for (const frame of frames) {
        expect(reg.send('old', frame as any), frame.event).toBe(false);
        expect(reg.send('capable', frame as any), frame.event).toBe(true);
        expect(reg.send('desk', frame as any), frame.event).toBe(true);
      }
      expect(old.sent.filter((f) => f.event === 'inbound_call' || f.event === 'customer_waiting')).toEqual([]);
      expect(capable.sent.map((f) => f.event)).toEqual(['inbound_call', 'customer_waiting']);
      expect(desk.sent.map((f) => f.event)).toEqual(['inbound_call', 'customer_waiting']);
      // Everything else still reaches the older phone.
      expect(reg.send('old', { event: 'agent_state', state: 'available', since: '2026-11-09T10:00:00.000Z' } as any)).toBe(true);
      expect(old.sent.at(-1)).toMatchObject({ event: 'agent_state' });
    } finally {
      await reg.detach('old');
      await reg.detach('capable');
      await reg.detach('desk');
    }
  });

  it('sends the floor assist events (LF4, LF5) only to a station that can receive them: a console and a capable phone, never an older phone; canReceiveFloorAssist says which', async () => {
    const reg = new StationRegistry(fakeRedis() as any, '', 'r1');
    const phoneWs = () => Object.assign(fakeWs(), { on() {}, off() {}, ping() {} });
    const old = phoneWs();
    const capable = phoneWs();
    const desk = fakeWs();
    await reg.attach({ sessionId: 'old', ws: old as any, ...ENTRY, clientKind: 'mobile', caps: new Set(['inbound']) });
    await reg.attach({ sessionId: 'capable', ws: capable as any, ...ENTRY, agentUserId: 'u3', clientKind: 'mobile', caps: new Set(['floor_assist']) });
    await reg.attach({ sessionId: 'desk', ws: desk as any, ...ENTRY, agentUserId: 'u2' });
    try {
      expect(['old', 'capable', 'desk'].map((id) => reg.get(id)!.caps.has('floor_assist')))
        .toEqual([false, true, true]);
      expect(['old', 'capable', 'desk', 'elsewhere'].map((id) => reg.canReceiveFloorAssist(id))).toEqual([false, true, true, false]);
      const frames = [
        { event: 'supervisor_message', id: 'm1', text: 'Offer the 3-month plan', from_name: 'Anitha N', sent_at: '2026-11-19T10:00:00.000Z' },
        { event: 'help_answered', raised_at: '2026-11-19T09:59:00.000Z', by_name: 'Anitha N', how: 'message' },
        { event: 'help_cleared', raised_at: '2026-11-19T09:59:00.000Z', reason: 'answered' },
      ] as const;
      for (const frame of frames) {
        expect(reg.send('old', frame), frame.event).toBe(false);
        expect(reg.send('capable', frame), frame.event).toBe(true);
        expect(reg.send('desk', frame), frame.event).toBe(true);
      }
      expect(old.sent).toEqual([]);
      expect(desk.sent.map((f) => f.event)).toEqual(['supervisor_message', 'help_answered', 'help_cleared']);
      // Everything else still reaches the older phone, the inbound frames included (it declared them).
      expect(reg.send('old', { event: 'agent_state', state: 'available', since: '2026-11-19T10:00:00.000Z' })).toBe(true);
      // A closed socket can receive nothing.
      desk.readyState = 3;
      expect(reg.canReceiveFloorAssist('desk')).toBe(false);
    } finally {
      await reg.detach('old');
      await reg.detach('capable');
      await reg.detach('desk');
    }
  });

  it('the capability belongs to the socket: a reattach states its own, and the detach reports the one it had', async () => {
    const reg = new StationRegistry(fakeRedis() as any, '', 'r1');
    const phoneWs = () => Object.assign(fakeWs(), { on() {}, off() {}, ping() {}, close() {} });
    const detached: Array<{ sessionId: string; canTakeInbound: boolean }> = [];
    reg.onDetached((_id, st) => detached.push({ sessionId: st.sessionId, canTakeInbound: st.caps.has('inbound') }));
    const first = phoneWs();
    await reg.attach({ sessionId: 'p', ws: first as any, ...ENTRY, clientKind: 'mobile', caps: new Set(['inbound']) });
    expect(reg.send('p', { event: 'inbound_call', call: { id: 'c1' } } as any)).toBe(true);
    // An older build takes the session over (4409 to the first): no caps, so no inbound frames.
    const second = phoneWs();
    await reg.attach({ sessionId: 'p', ws: second as any, ...ENTRY, clientKind: 'mobile' });
    expect(reg.get('p')!.caps.has('inbound')).toBe(false);
    expect(reg.send('p', { event: 'inbound_call', call: { id: 'c1' } } as any)).toBe(false);
    expect(second.sent).toEqual([]);
    // A console on the same session: always can.
    const desk = fakeWs();
    await reg.attach({ sessionId: 'p', ws: desk as any, ...ENTRY, clientKind: 'web' });
    expect(reg.send('p', { event: 'customer_waiting', inbound_call_id: 'c1', from_e164: null, waiting_since: '2026-11-09T10:00:00.000Z' } as any)).toBe(true);
    await reg.detach('p');
    expect(detached).toEqual([{ sessionId: 'p', canTakeInbound: true }]);
    // And an older build's entry reports that it could not.
    await reg.attach({ sessionId: 'q', ws: phoneWs() as any, ...ENTRY, clientKind: 'mobile' });
    await reg.detach('q');
    expect(detached).toEqual([{ sessionId: 'p', canTakeInbound: true }, { sessionId: 'q', canTakeInbound: false }]);
  });

  it('reports failure for a missing or closed socket instead of throwing', async () => {
    const reg = new StationRegistry(null, '', 'r1');
    const ws = fakeWs();
    await reg.attach({ sessionId: 's1', ws: ws as any, ...ENTRY });
    ws.readyState = 3;

    // The caller must treat false as "this agent is not really there".
    expect(reg.send('s1', { event: 'pong', server_ts: 1 })).toBe(false);
    expect(reg.send('nobody', { event: 'pong', server_ts: 1 })).toBe(false);
  });

  it('survives a socket that throws on send', async () => {
    const reg = new StationRegistry(null, '', 'r1');
    const ws = Object.assign(fakeWs(), { send() { throw new Error('EPIPE'); } });
    await reg.attach({ sessionId: 's1', ws: ws as any, ...ENTRY });
    expect(reg.send('s1', { event: 'pong', server_ts: 1 })).toBe(false);
  });

  it('broadcasts to every agent on a campaign and only that campaign', async () => {
    const reg = new StationRegistry(null, '', 'r1');
    const a = fakeWs(); const b = fakeWs(); const other = fakeWs();
    await reg.attach({ sessionId: 's1', ws: a as any, ...ENTRY });
    await reg.attach({ sessionId: 's2', ws: b as any, ...ENTRY });
    await reg.attach({ sessionId: 's3', ws: other as any, ...ENTRY, campaignId: 'camp-2' });

    const sent = reg.broadcast('camp-1', {
      event: 'campaign_state', campaign_id: 'camp-1', status: 'completed',
      reason: 'list_exhausted', dialing: false, message: 'done',
    });

    // This is the only way an idle agent — unreachable by any per-attempt frame —
    // learns the list has drained.
    expect(sent).toBe(2);
    expect(a.sent).toHaveLength(1);
    expect(b.sent).toHaveLength(1);
    expect(other.sent).toHaveLength(0);
  });

  it('counts only agents that actually received the broadcast', async () => {
    const reg = new StationRegistry(null, '', 'r1');
    const live = fakeWs(); const dead = fakeWs();
    await reg.attach({ sessionId: 's1', ws: live as any, ...ENTRY });
    await reg.attach({ sessionId: 's2', ws: dead as any, ...ENTRY });
    dead.readyState = 3;

    expect(reg.broadcast('camp-1', { event: 'pong', server_ts: 1 })).toBe(1);
  });

  it('lists sessions per campaign for the tick', async () => {
    const reg = new StationRegistry(null, '', 'r1');
    await reg.attach({ sessionId: 's1', ws: fakeWs() as any, ...ENTRY });
    await reg.attach({ sessionId: 's2', ws: fakeWs() as any, ...ENTRY, campaignId: 'camp-2' });

    expect(reg.sessionIdsForCampaign('camp-1')).toEqual(['s1']);
    expect(reg.all()).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// `connectedBySession` — the supervisor floor's liveness column.
//
// The property that matters is not "does it return booleans", it is that a Redis
// FAULT is distinguishable from an absent key. `ownerOf` deliberately conflates
// them (`null` is the fail-safe answer for its dial-path callers), and reusing it
// here would render every agent "disconnected" during a blip — a confident wrong
// answer on the one screen a supervisor acts from. So this method throws instead,
// and the route maps that to `connected: null` = unknown.
// ---------------------------------------------------------------------------
describe('StationRegistry.disconnectedSince (agent station BE-11)', () => {
  it('records when a held station went; a reattach forgets it; a superseded socket closing records nothing', async () => {
    // FALSIFIED: with the record dropped from `detach`, or the forget dropped from `attach`, this reds.
    vi.useFakeTimers({ now: new Date('2026-11-20T10:00:00.000Z') });
    try {
      const reg = new StationRegistry(fakeRedis() as any, '', 'r1');
      const first = fakeWs();
      await reg.attach({ sessionId: 's1', ws: first as any, ...ENTRY });
      expect(reg.disconnectedSince(['s1'])).toEqual(new Map());
      vi.setSystemTime(new Date('2026-11-20T10:01:00.000Z'));
      await reg.detach('s1', first as any);
      expect(reg.disconnectedSince(['s1', 's2'])).toEqual(new Map([['s1', new Date('2026-11-20T10:01:00.000Z')]]));
      expect(reg.goneSessionIds()).toEqual(['s1']);
      const second = fakeWs();
      await reg.attach({ sessionId: 's1', ws: second as any, ...ENTRY });
      expect(reg.disconnectedSince(['s1'])).toEqual(new Map());
      // A third socket supersedes the second; the second's late close is not a detach.
      const third = fakeWs();
      await reg.attach({ sessionId: 's1', ws: third as any, ...ENTRY });
      await reg.detach('s1', second as any);
      expect(reg.disconnectedSince(['s1'])).toEqual(new Map());
      expect(reg.goneSessionIds()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('StationRegistry: the detach times\' scope, the session ending, and the time to reconnect (BE-11)', () => {
  it('a detach is recorded with the session\'s tenant and account; sessionEnded forgets it and tells the listeners', async () => {
    const reg = new StationRegistry(fakeRedis() as any, '', 'r1');
    const ws = fakeWs();
    await reg.attach({ sessionId: 's1', ws: ws as any, ...ENTRY });
    await reg.detach('s1', ws as any);
    expect(reg.goneSessionIds({ tenantId: ENTRY.tenantId, accountId: ENTRY.accountId })).toEqual(['s1']);
    expect(reg.goneSessionIds({ tenantId: ENTRY.tenantId, accountId: 'another-account' })).toEqual([]);
    const heard = vi.fn();
    reg.onSessionEnded(heard);
    // FALSIFIED: with the forget dropped from `sessionEnded`, the ended session stays gone and this reds.
    reg.sessionEnded('s1');
    expect(reg.goneSessionIds()).toEqual([]);
    expect(heard).toHaveBeenCalledWith('s1');
  });

  it('a station that comes back observes how long it was away, by app; a first attach observes nothing', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-20T10:00:00.000Z') });
    metrics.trackStationReconnect.mockClear();
    try {
      const reg = new StationRegistry(fakeRedis() as any, '', 'r1');
      const first = fakeWs();
      await reg.attach({ sessionId: 's1', ws: first as any, ...ENTRY, clientKind: 'web' });
      expect(metrics.trackStationReconnect).not.toHaveBeenCalled();
      await reg.detach('s1', first as any);
      vi.setSystemTime(new Date('2026-11-20T10:00:07.500Z'));
      await reg.attach({ sessionId: 's1', ws: fakeWs() as any, ...ENTRY, clientKind: 'web' });
      expect(metrics.trackStationReconnect).toHaveBeenCalledWith('web', 7.5);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('StationRegistry.connectedBySession', () => {
  it('reports a held station as connected and an expired one as not', async () => {
    const redis = fakeRedis();
    const reg = new StationRegistry(redis as any, '', 'r1');
    await reg.attach({ sessionId: 'live', ws: fakeWs() as any, ...ENTRY });

    // 'gone' never attached, so no key was ever written — the shape an agent's
    // session row takes after their browser dies and the 30s TTL lapses.
    const out = await reg.connectedBySession(['live', 'gone']);

    expect(out.get('live')).toBe(true);
    expect(out.get('gone')).toBe(false);
  });

  it('asks Redis once for the whole floor', async () => {
    const redis = fakeRedis();
    const reg = new StationRegistry(redis as any, 'pfx:', 'r1');
    await reg.attach({ sessionId: 's1', ws: fakeWs() as any, ...ENTRY });
    await reg.attach({ sessionId: 's2', ws: fakeWs() as any, ...ENTRY });
    redis.mget.mockClear();

    await reg.connectedBySession(['s1', 's2', 's3']);

    // One MGET, not three GETs. The route is polled and a full shift is tens of
    // agents, so a per-row lookup is an N+1 that only appears under load.
    expect(redis.mget).toHaveBeenCalledTimes(1);
    expect(redis.mget).toHaveBeenCalledWith(
      'pfx:agency:station:s1', 'pfx:agency:station:s2', 'pfx:agency:station:s3',
    );
  });

  it('THROWS on a Redis fault rather than reporting everyone disconnected', async () => {
    // The whole reason this method exists instead of a loop over `ownerOf`. A
    // swallowed error here becomes `false` for every agent on the floor, which is
    // indistinguishable from a genuinely empty shift and is acted on the same way.
    const redis = fakeRedis();
    redis.mget.mockRejectedValue(new Error('READONLY replica'));
    const reg = new StationRegistry(redis as any, '', 'r1');

    await expect(reg.connectedBySession(['s1'])).rejects.toThrow('READONLY');
  });

  it('short-circuits an empty floor without touching Redis', async () => {
    // `MGET` with no arguments is a Redis error, and a campaign between shifts is
    // the ordinary case — so this must never reach the client at all.
    const redis = fakeRedis();
    const reg = new StationRegistry(redis as any, '', 'r1');

    expect(await reg.connectedBySession([])).toEqual(new Map());
    expect(redis.mget).not.toHaveBeenCalled();
  });

  it('falls back to the in-process map when Redis is not configured', async () => {
    // Truthful for a single replica: with one replica, the sockets this process holds ARE the
    // live set. The fallback is the real answer here, not a degraded one.
    const reg = new StationRegistry(null, '', 'r1');
    await reg.attach({ sessionId: 's1', ws: fakeWs() as any, ...ENTRY });

    const out = await reg.connectedBySession(['s1', 's2']);

    expect(out.get('s1')).toBe(true);
    expect(out.get('s2')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// `stationPresence` — "is this agent's station held ANYWHERE".
//
// The method `POST /sessions/:id/available` should always have been asking. It
// was reading `isLocallyOwned`, an in-process `Map` lookup that answers "do *I*
// hold this socket" — the same question only while one replica is running.
// Behind a load balancer the station socket pins to whichever replica accepted
// the upgrade while the POST is routed independently, so an agent with a healthy,
// pinging console was told to open the station they already had.
//
// The three-valued return is the point, for a different reason than
// `connectedBySession`'s throw: an agent whose station is fine must not be told to
// open it, so a Redis fault reports `unknown` rather than folding into `absent`.
//
// NOTE: nothing in production calls this. `/available` deliberately still gates on
// `isLocallyOwned` — wiring this in removes the incidental protection that check
// gives the replica-local wrap-up/disposition guards below it on that route. So
// these are tests of a primitive, not of any route behaviour, and there is no
// route test to pair them with.
// ---------------------------------------------------------------------------
describe('StationRegistry.stationPresence', () => {
  it('reports a socket held by ANOTHER replica as connected', async () => {
    // The bug, stated directly. Two registries over one Redis: 'r2' holds the
    // socket, 'r1' is asked. `isLocallyOwned` says no; the agent is connected.
    const redis = fakeRedis();
    const holder = new StationRegistry(redis as any, '', 'r2');
    const asked = new StationRegistry(redis as any, '', 'r1');

    await holder.attach({ sessionId: 's1', ws: fakeWs() as any, ...ENTRY });

    expect(asked.isLocallyOwned('s1')).toBe(false);
    expect(await asked.stationPresence('s1')).toBe('connected');
  });

  it('still reports a genuinely absent station as absent', async () => {
    // The guard must not go vacuous in the course of being fixed: an agent with no
    // socket anywhere must still be refused, or the pacing engine dials customers
    // into nobody.
    const redis = fakeRedis();
    const reg = new StationRegistry(redis as any, '', 'r1');

    expect(await reg.stationPresence('never-attached')).toBe('absent');
  });

  it('stops reporting connected once the holder detaches', async () => {
    const redis = fakeRedis();
    const holder = new StationRegistry(redis as any, '', 'r2');
    const asked = new StationRegistry(redis as any, '', 'r1');
    const ws = fakeWs();

    await holder.attach({ sessionId: 's1', ws: ws as any, ...ENTRY });
    expect(await asked.stationPresence('s1')).toBe('connected');

    await holder.detach('s1');

    // Detach drops the ownership key, so the sibling sees the departure without
    // waiting out the 30s TTL.
    expect(await asked.stationPresence('s1')).toBe('absent');
  });

  it('answers from the local map without asking Redis when we hold the socket', async () => {
    // This pins the compatibility short-circuit, NOT an authority claim: an
    // orphaned socket can sit in the map after its heartbeat-backed key has
    // expired, so the map is not the more authoritative of the two. What the
    // ordering buys is that a Redis blip cannot start refusing the single-replica
    // deployment, which is every deployment today.
    const redis = fakeRedis();
    const reg = new StationRegistry(redis as any, '', 'r1');
    await reg.attach({ sessionId: 's1', ws: fakeWs() as any, ...ENTRY });
    redis.get.mockClear();
    redis.get.mockRejectedValue(new Error('READONLY replica'));

    expect(await reg.stationPresence('s1')).toBe('connected');
    expect(redis.get).not.toHaveBeenCalled();
  });

  it('reports UNKNOWN on a Redis fault, not absent', async () => {
    // `absent` would tell an agent whose console is healthy to open the station
    // they already have — the one instruction guaranteed not to help, since they
    // would reload a working console and hit the same refusal.
    const redis = fakeRedis();
    redis.get.mockRejectedValue(new Error('READONLY replica'));
    const reg = new StationRegistry(redis as any, '', 'r1');

    expect(await reg.stationPresence('s1')).toBe('unknown');
  });

  it('treats a miss as absent, never unknown, when no Redis is configured', async () => {
    // No Redis: the in-process map IS the authority, so a miss is a real
    // absence. Reporting `unknown` here would make every single-replica refusal
    // read as an infrastructure fault.
    const reg = new StationRegistry(null, '', 'r1');

    expect(await reg.stationPresence('s1')).toBe('absent');
    await reg.attach({ sessionId: 's1', ws: fakeWs() as any, ...ENTRY });
    expect(await reg.stationPresence('s1')).toBe('connected');
  });

  it('reads presence from key EXISTENCE, never from the replica id inside it', async () => {
    // Parsing the id would invite a `=== this.replicaId` comparison, which is
    // `isLocallyOwned` again wearing a Redis costume. The key's 30s TTL is renewed
    // by the station ping, so existence already means "a ping landed recently".
    const redis = fakeRedis();
    const reg = new StationRegistry(redis as any, '', 'r1');
    redis.store.set('agency:station:s1', 'not even json');

    expect(await reg.stationPresence('s1')).toBe('connected');
  });
});

// ---------------------------------------------------------------------------
// A working agent's station drop: a blip or lost (agency_station_disconnects_total's `outcome`).
//
// Counted once its verdict is in: `returned` when a station attached again to the same
// session within 20 s (the floor's own "gone", so the burst alert and the supervisors'
// `disconnected` alert agree), `lost` when none had. On the 5 Dec staging run 87% of the
// heartbeat cuts were back within 2 s and still fired the burst alert, once for 84 minutes.
// ---------------------------------------------------------------------------
describe('StationRegistry.noteWorkingDrop: a blip (`returned`) or `lost`, at the floor\'s 20 s', () => {
  const DROP = { tenantId: 't1', clientKind: 'web' as const, state: 'available' as const };

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-12-05T10:00:00.000Z') });
    metrics.trackStationDisconnect.mockClear();
  });
  afterEach(() => vi.useRealTimers());

  it('the window is the floor\'s own threshold for "gone"', () => {
    expect(STATION_DROP_LOST_AFTER_MS).toBe(AGENCY_FLOOR_DISCONNECTED_ALERT_AFTER_MS);
    expect(STATION_DROP_LOST_AFTER_MS).toBe(20_000);
  });

  it('a station back within 20 s is counted `returned` at its attach, never `lost`', async () => {
    // FALSIFIED: with the attach not settling the drop, it is counted `lost` at 20 s.
    const reg = new StationRegistry(fakeRedis() as any, '', 'r1');
    const first = fakeWs();
    await reg.attach({ sessionId: 's1', ws: first as any, ...ENTRY });
    await reg.detach('s1', first as any);
    reg.noteWorkingDrop('s1', DROP);
    expect(metrics.trackStationDisconnect).not.toHaveBeenCalled();

    vi.advanceTimersByTime(STATION_DROP_LOST_AFTER_MS - 1);
    await reg.attach({ sessionId: 's1', ws: fakeWs() as any, ...ENTRY });
    expect(metrics.trackStationDisconnect).toHaveBeenCalledTimes(1);
    expect(metrics.trackStationDisconnect).toHaveBeenCalledWith('t1', 'web', 'available', 'returned');

    vi.advanceTimersByTime(STATION_DROP_LOST_AFTER_MS * 2);
    expect(metrics.trackStationDisconnect).toHaveBeenCalledTimes(1);
    expect(reg.pendingDropCount()).toBe(0);
  });

  it('a station not back within 20 s is counted `lost`, once, when the 20 s run out; a later return counts nothing more', async () => {
    // FALSIFIED: counting at the drop (as before) counts it before the verdict, and with no outcome.
    const reg = new StationRegistry(fakeRedis() as any, '', 'r1');
    const first = fakeWs();
    await reg.attach({ sessionId: 's1', ws: first as any, ...ENTRY, clientKind: 'mobile' });
    await reg.detach('s1', first as any);
    reg.noteWorkingDrop('s1', { ...DROP, clientKind: 'mobile', state: 'on_call' });

    vi.advanceTimersByTime(STATION_DROP_LOST_AFTER_MS - 1);
    expect(metrics.trackStationDisconnect).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(metrics.trackStationDisconnect).toHaveBeenCalledTimes(1);
    expect(metrics.trackStationDisconnect).toHaveBeenCalledWith('t1', 'mobile', 'on_call', 'lost');

    await reg.attach({ sessionId: 's1', ws: fakeWs() as any, ...ENTRY, clientKind: 'mobile' });
    expect(metrics.trackStationDisconnect).toHaveBeenCalledTimes(1);
    expect(reg.pendingDropCount()).toBe(0);
  });

  it('a station already back when the drop is reported (the close handler\'s state read is awaited) is `returned` at once', async () => {
    const reg = new StationRegistry(fakeRedis() as any, '', 'r1');
    const first = fakeWs();
    await reg.attach({ sessionId: 's1', ws: first as any, ...ENTRY });
    await reg.detach('s1', first as any);
    await reg.attach({ sessionId: 's1', ws: fakeWs() as any, ...ENTRY });
    reg.noteWorkingDrop('s1', DROP);
    expect(metrics.trackStationDisconnect).toHaveBeenCalledWith('t1', 'web', 'available', 'returned');
    vi.advanceTimersByTime(STATION_DROP_LOST_AFTER_MS * 2);
    expect(metrics.trackStationDisconnect).toHaveBeenCalledTimes(1);
  });

  it('a session that ends inside the window (the agent\'s own Leave) is not counted at all', async () => {
    const reg = new StationRegistry(fakeRedis() as any, '', 'r1');
    const first = fakeWs();
    await reg.attach({ sessionId: 's1', ws: first as any, ...ENTRY });
    await reg.detach('s1', first as any);
    reg.noteWorkingDrop('s1', DROP);
    reg.sessionEnded('s1');
    vi.advanceTimersByTime(STATION_DROP_LOST_AFTER_MS * 2);
    expect(metrics.trackStationDisconnect).not.toHaveBeenCalled();
    expect(reg.pendingDropCount()).toBe(0);
  });

  it('two drops reported back to back (the first report\'s state read outlived a reattach and a second drop): the first is `returned`, the second gets its own full 20 s', async () => {
    // FALSIFIED by `noteWorkingDrop` not settling a drop still pending: the first is overwritten,
    // never counted, and its timer counts the second `lost` early.
    const reg = new StationRegistry(fakeRedis() as any, '', 'r1');
    const first = fakeWs();
    await reg.attach({ sessionId: 's1', ws: first as any, ...ENTRY });
    await reg.detach('s1', first as any);
    reg.noteWorkingDrop('s1', DROP);
    vi.advanceTimersByTime(5_000);
    reg.noteWorkingDrop('s1', { ...DROP, state: 'wrapup' });
    expect(metrics.trackStationDisconnect.mock.calls).toEqual([['t1', 'web', 'available', 'returned']]);

    vi.advanceTimersByTime(STATION_DROP_LOST_AFTER_MS - 1);
    expect(metrics.trackStationDisconnect).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(metrics.trackStationDisconnect.mock.calls).toEqual([
      ['t1', 'web', 'available', 'returned'],
      ['t1', 'web', 'wrapup', 'lost'],
    ]);
    expect(reg.pendingDropCount()).toBe(0);
  });

  it('each session has its own verdict', async () => {
    const reg = new StationRegistry(fakeRedis() as any, '', 'r1');
    for (const id of ['a', 'b']) {
      const ws = fakeWs();
      await reg.attach({ sessionId: id, ws: ws as any, ...ENTRY });
      await reg.detach(id, ws as any);
      reg.noteWorkingDrop(id, DROP);
    }
    await reg.attach({ sessionId: 'a', ws: fakeWs() as any, ...ENTRY });
    vi.advanceTimersByTime(STATION_DROP_LOST_AFTER_MS);
    expect(metrics.trackStationDisconnect.mock.calls.map((c) => c[3])).toEqual(['returned', 'lost']);
  });
});
