import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// ---------------------------------------------------------------------------
// The heartbeat grace, enforced across a whole floor.
//
// `station-heartbeat-grace.test.ts` pins the sweep's rules one socket at a time
// by calling `sweepSilentStations` with a hand-picked `now`. What it cannot show is
// the sweep doing its job on a FLOOR, on its own timer, against real `ws` clients
// that answer the server's protocol pings as a browser does: that a seeded subset
// of consoles whose transport goes is closed 4408 inside the 30s grace, exactly
// those; that a seeded subset whose heartbeat timer dies but whose connection still
// answers pongs (a hidden tab, or a page whose script died) is kept, its presence
// renewed by the pongs, until the app-silence backstop closes it 4408 at 3 minutes;
// that every console that kept pinging is left alone with every ping answered; that
// the agents it reaped can come straight back; and that once the floor empties the
// sweep's interval disarms itself.
//
// ── The clock ──────────────────────────────────────────────────────────────
//
// `Date`, `setInterval` and `clearInterval` are faked, and nothing else. That is
// exactly the set the heartbeat path reads: the sweep and the server's probe are
// `setInterval`s, the grace is measured with `Date.now()`, and the consoles'
// heartbeats are `setInterval`s too — so advancing the clock IS the floor pinging,
// the server probing and the sweep running, in the production order, with the
// production numbers (`STATION_INTERVALS.heartbeat_ms`, `STATION_HEARTBEAT_GRACE_MS`,
// `WEB_STATION_PROBE_MS`, `WEB_STATION_APP_SILENCE_MS`, `STATION_HEARTBEAT_SWEEP_MS`).
// `setTimeout` / `setImmediate` stay real, because the sockets, the close handshake
// and this file's polling run on them.
//
// The clock is advanced in steps, and after each step the file waits — by
// polling state — for every ping that step fired to be answered and every probe
// to have been answered back to the server, so each sign of life is stamped at the
// fake instant it was sent at. No assertion depends on how fast the box is.
// ---------------------------------------------------------------------------

vi.mock('@magick-agency/observability', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
  createChildLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../../src/config/index.js', () => ({
  config: {
    redis: { keyPrefix: '' },
    masterService: { url: 'https://directory.test', s2sToken: 'tok' },
    telephony: { vobiz: { webhookBaseUrl: 'https://server.test/api/v1/webhooks/vobiz' } },
  },
}));
vi.mock('../../../src/feature-flags/index.js', () => ({
  getFeatureFlagService: () => ({
    isEnabled: vi.fn().mockResolvedValue(true),
    getValue: vi.fn().mockResolvedValue(1800),
  }),
  FLAGS: {
    agency_dialer_enabled: { key: 'agency_dialer_enabled', default: false },
    webrtc_max_duration_seconds: { default: 1800 },
  },
}));
const { sessions } = vi.hoisted(() => ({ sessions: new Map<string, Record<string, unknown>>() }));
vi.mock('../../../src/db/repositories/agency.repository.js', () => ({
  agencyAttemptRepository: { findById: vi.fn(), setState: vi.fn().mockResolvedValue(null), reapNonTerminal: vi.fn() },
  agencyCampaignRepository: { findById: vi.fn() },
  agencyContactRepository: { findById: vi.fn(), markState: vi.fn(), unclaim: vi.fn() },
  agencyAgentSessionRepository: {
    findById: vi.fn(async (id: string) => sessions.get(id) ?? null),
    // The station attach's session read (it also records `client_kind`).
    readForStationAttach: vi.fn(async (id: string) => sessions.get(id) ?? null),
    setState: vi.fn(async (id: string, state: string) => {
      const row = sessions.get(id);
      if (row) row['state'] = state;
    }),
    leave: vi.fn(),
  },
}));
vi.mock('@magick-agency/db/repositories/account-settings.repository', () => ({
  accountSettingsRepository: { getAllowRecording: vi.fn().mockResolvedValue(null) },
}));
vi.mock('@magick-agency/db/repositories/agency-call.repository', () => ({
  webrtcCallRepository: { create: vi.fn(), findById: vi.fn(), update: vi.fn() },
}));
vi.mock('../../../src/telephony/factory.js', () => ({
  TelephonyProviderRegistry: class { get() { return {}; } },
}));
vi.mock('../../../src/audit/audit-logger.js', () => ({ auditLogger: { log: vi.fn() } }));
vi.mock('../../../src/analytics/posthog.js', () => ({
  trackWebrtcCallInitiated: vi.fn(),
  trackWebrtcCallRejected: vi.fn(),
  trackWebrtcCallCompleted: vi.fn(),
}));

const { createStationWorld, leakReport, NO_LEAKS } = await import('./station-load-harness.js');
const { STATION_INTERVALS } = await import('../../../src/api/routes/agency/helpers.js');
const {
  STATION_HEARTBEAT_GRACE_MS, STATION_HEARTBEAT_SWEEP_MS, STATION_SWEEP_IDLE_PASSES_BEFORE_DORMANT,
  WEB_STATION_APP_SILENCE_MS, WEB_STATION_PROBE_MS,
} = await import('@magick-agency/domain/timers');
const { AGENCY_STATION_CLOSE } = await import('@magick-agency/contracts/agency');
const { scaled, createRng, LOAD_SEED, LOAD_SCALE } = await import('../../helpers/load-scale.js');

/** Per-test deadlock bound. Generous on purpose: a healthy run takes a few seconds. */
const DEADLOCK_BOUND_MS = 60_000 * Math.max(1, LOAD_SCALE);

type World = Awaited<ReturnType<typeof createStationWorld>>;
type Agent = World['fleet']['agents'][number];

const FLOOR = scaled(150);
/** Clock step. Divides the ping, probe and sweep cadences, so no tick is skipped. */
const STEP_MS = 5_000;

let world: World | null = null;

/** The fake clock's start: the floor connects at this instant (nothing advances it but `advance`). */
const START = new Date('2026-10-23T09:00:00Z');

beforeAll(() => {
  console.log(`[station-heartbeat-scale] seed=${LOAD_SEED} floor=${FLOOR}`);
});

afterEach(async () => {
  vi.useRealTimers();
  await world?.teardown();
  world = null;
});

/**
 * Advance the fake clock by `ms` in {@link STEP_MS} steps, and after each step
 * wait until every live leg's pings have all been answered, and every station
 * whose console answers probes has had its latest pong land (its `lastSeen` is
 * inside the last probe interval) — so the next step's sweep reads signs of life
 * stamped at the fake instant they were sent.
 */
async function advance(w: World, ms: number): Promise<void> {
  for (let done = 0; done < ms; done += STEP_MS) {
    vi.advanceTimersByTime(STEP_MS);
    await w.fleet.waitFor(
      () => w.fleet.agents.every((a) => a.legs.every((l) => !l.isOpen || !l.heartbeating || l.pongs() === l.pingsSent)),
      'every ping fired by this step to be answered',
    );
    await w.fleet.waitFor(
      () => w.fleet.agents.every((a) => {
        const leg = a.leg;
        const entry = w.runtime.stations.get(a.sessionId);
        if (!leg || !leg.isOpen || !leg.answersProbes || !entry) return true;
        return entry.lastSeen > Date.now() - WEB_STATION_PROBE_MS;
      }),
      'every probe fired by this step to be answered back to the server',
    );
  }
}

describe('the heartbeat grace on a full floor (load)', () => {
  it('reaps exactly the consoles whose transport went (30s) and those whose app went quiet (the 3 minute backstop), keeps a quiet console present on its pongs, and goes dormant once the floor empties', { timeout: DEADLOCK_BOUND_MS }, async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: START });
    world = await createStationWorld({
      sessions: sessions as never, agents: FLOOR, tenants: 2, campaignsPerTenant: 2,
      heartbeatMs: STATION_INTERVALS.heartbeat_ms, rng: createRng(),
    });
    const w = world;
    const agents = w.fleet.agents;

    await w.fleet.connectAll();
    expect(w.runtime.stations.size()).toBe(FLOOR);
    expect(w.runtime.isStationSweepArmed()).toBe(true);
    expect(w.runtime.stations.probeCount()).toBe(FLOOR);

    // ── A seeded third's connection goes; another third's heartbeat timer dies ─
    // `gone`: neither pings nor pongs — to the server, a connection gone without a
    // close frame. `quiet`: the console's own `ping` stops but the browser still answers
    // the server's protocol pings — a hidden tab whose timers are throttled to nothing,
    // or a page whose script died while the connection lives.
    const shuffled = w.rng.shuffle(agents);
    const third = Math.max(1, Math.round(FLOOR / 3));
    const gone = new Set<Agent>(shuffled.slice(0, third));
    const quiet = new Set<Agent>(shuffled.slice(third, third * 2));
    const pinging = agents.filter((a) => !gone.has(a) && !quiet.has(a));
    for (const a of gone) a.leg!.stopAnsweringProbes();
    for (const a of pinging) a.leg!.startHeartbeat(STATION_INTERVALS.heartbeat_ms);

    // ── Inside the grace: nobody is touched ───────────────────────────────
    // The sweep has now run at exactly +grace, where a gone console's silence
    // EQUALS the grace — not past it. Asked of the server's own sockets, because
    // the sweep's `close()` marks them CLOSING synchronously, while the client
    // would only hear of it a round trip later.
    await advance(w, STATION_HEARTBEAT_GRACE_MS);
    for (const e of w.runtime.stations.all()) {
      expect(e.ws.readyState, `session ${e.sessionId} closed at exactly the grace`).toBe(1 /* OPEN */);
    }
    for (const a of agents) expect(a.leg!.closed, `${a.label} closed inside the grace`).toBeNull();
    expect(w.runtime.stations.size()).toBe(FLOOR);

    // A gone console's ownership key (30s TTL) has lapsed while its socket is still
    // attached until the sweep acts: the floor view reads it as disconnected,
    // truthfully, before the socket is closed. A quiet console's pongs renewed it.
    const floor = await w.runtime.stations.connectedBySession(agents.map((a) => a.sessionId));
    for (const a of agents) expect(floor.get(a.sessionId), a.label).toBe(!gone.has(a));

    // ── Past the grace: the sweep closes exactly the gone ones, with 4408 ─
    await advance(w, STATION_HEARTBEAT_SWEEP_MS + STEP_MS);
    await w.fleet.waitForAll((a) => a.leg!.closed !== null, 'every gone console to be closed', { agents: [...gone] });
    await w.fleet.waitFor(() => w.runtime.stations.size() === FLOOR - gone.size,
      () => `registry to hold only the answering consoles (${w.runtime.stations.size()})`);
    for (const a of gone) {
      expect(a.leg!.closed!.code, a.label).toBe(AGENCY_STATION_CLOSE.HEARTBEAT_TIMEOUT);
      expect(w.runtime.stations.isLocallyOwned(a.sessionId)).toBe(false);
      expect(w.redis.rawGet(w.ownershipKey(a.sessionId))).toBeUndefined();
      // The close handler's release: an idle agent whose station is gone is
      // written offline, not left to look dialable until the lease lapses.
      await w.fleet.waitFor(() => w.redis.agentState(a.sessionId) === 'offline', `${a.label} offline`);
    }

    // ── A quiet console is kept on its pongs, presence and all, until the backstop ─
    // Two and a half minutes with no app ping: never closed, its ownership key and its
    // lease (the `break` the rehydrate wrote) renewed from its pongs — the hidden tab's
    // case, which the 30s grace on app pings alone used to cut every couple of minutes.
    // FALSIFIED: with the web unprobed, every quiet console is closed at 30–35s above.
    await advance(w, WEB_STATION_APP_SILENCE_MS - STATION_HEARTBEAT_GRACE_MS - STATION_HEARTBEAT_SWEEP_MS - STEP_MS);
    expect(Date.now() - START.getTime()).toBe(WEB_STATION_APP_SILENCE_MS);
    for (const a of quiet) {
      expect(a.leg!.closed, `${a.label} closed before the backstop`).toBeNull();
      expect(a.leg!.probesAnswered, a.label).toBeGreaterThanOrEqual(WEB_STATION_APP_SILENCE_MS / WEB_STATION_PROBE_MS - 1);
      expect(w.runtime.stations.isLocallyOwned(a.sessionId)).toBe(true);
      expect(w.redis.rawGet(w.ownershipKey(a.sessionId)), `${a.label}: ownership key`).toBeDefined();
      expect(w.redis.agentState(a.sessionId), `${a.label}: lease`).toBe('break');
    }

    // ── Past the backstop: the sweep closes exactly the quiet ones, with 4408 ─
    await advance(w, STATION_HEARTBEAT_SWEEP_MS);
    await w.fleet.waitForAll((a) => a.leg!.closed !== null, 'every quiet console to be closed', { agents: [...quiet] });
    await w.fleet.waitFor(() => w.runtime.stations.size() === pinging.length,
      () => `registry to hold only the pinging consoles (${w.runtime.stations.size()})`);
    for (const a of quiet) {
      expect(a.leg!.closed!.code, a.label).toBe(AGENCY_STATION_CLOSE.HEARTBEAT_TIMEOUT);
      expect(w.runtime.stations.isLocallyOwned(a.sessionId)).toBe(false);
      await w.fleet.waitFor(() => w.redis.agentState(a.sessionId) === 'offline', `${a.label} offline`);
    }
    for (const a of pinging) {
      const leg = a.leg!;
      expect(leg.closed, `${a.label} was reaped while pinging`).toBeNull();
      expect(leg.pingsSent).toBeGreaterThanOrEqual(18);
      expect(leg.pongs(), `${a.label}: every ping answered`).toBe(leg.pingsSent);
      expect(w.runtime.stations.isLocallyOwned(a.sessionId)).toBe(true);
      expect(w.redis.rawGet(w.ownershipKey(a.sessionId))).toBeDefined();
      // The heartbeat renews the `break` lease the rehydrate wrote, and only that.
      expect(w.redis.agentState(a.sessionId)).toBe('break');
    }

    // ── The reaped consoles come straight back, and stay ──────────────────
    // 4408 means "re-mint and retry", exactly as 4401 does. They come back to `break`,
    // not to the `offline` the close wrote (the start-of-day screen).
    const reaped = [...gone, ...quiet];
    const back = await w.fleet.connectAll({ agents: reaped });
    for (const [i, leg] of back.entries()) {
      const a = reaped[i]!;
      expect(leg.closed).toBeNull();
      // Whatever the console is told, Redis must agree with it — and it must not
      // be `available`: a reaped agent re-enters the pool by choosing to.
      expect(leg.ready?.['state'], a.label).toBe(w.redis.agentState(a.sessionId));
      expect(leg.ready?.['state'], a.label).toBe('break');
      leg.startHeartbeat(STATION_INTERVALS.heartbeat_ms);
    }
    await advance(w, STATION_HEARTBEAT_GRACE_MS * 2);
    for (const a of agents) expect(a.leg!.closed, `${a.label} reaped while pinging`).toBeNull();
    expect(w.runtime.stations.size()).toBe(FLOOR);
    expect(w.redis.keys('agency:station:')).toHaveLength(FLOOR);

    // ── The floor empties: no entry, no key, no probe, and the sweep timer disarms ──
    // Real timers for the close handshakes; the sweep is advanced explicitly.
    for (const leg of w.fleet.legs()) leg.stopHeartbeat();
    await w.fleet.closeAll();
    await w.fleet.waitFor(() => w.runtime.stations.size() === 0, 'registry to drain');
    expect(w.runtime.stations.probeCount(), 'a probe outlived its station').toBe(0);
    expect(w.runtime.isStationSweepArmed(), 'the sweep disarmed while stations were still attached').toBe(true);
    await advance(w, STATION_HEARTBEAT_SWEEP_MS * STATION_SWEEP_IDLE_PASSES_BEFORE_DORMANT);
    expect(w.runtime.isStationSweepArmed(), 'the sweep interval outlived the floor').toBe(false);
    expect(await leakReport(w)).toEqual(NO_LEAKS);
  });
});
