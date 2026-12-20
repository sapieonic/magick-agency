import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';

/*
 * The station WebSocket (`GET /station/:sessionId`, `registerStationSocket` in
 * `src/agency/station-socket.ts`) is mounted on the same instance and prefix beside
 * `agencyRoutes`; the socket path the ping cases open is `/api/v1/agency/station/:sessionId`.
 *
 * Q8: `requireOwnedSession` requires the actor the public API layer sends (the
 * session's agent, or a supervisor on `force-available`). `post` therefore sends the owning
 * agent's `agent_user_id`, so every case still exercises the route body it was written for.
 * The cases at the end pin the identity check itself.
 */

// ---------------------------------------------------------------------------
// A session that has LEFT must not be operable — and must stop renewing.
//
// ── The hole, which the one-live-session unique index makes routine ───────────
//
// `left_at` was checked in exactly two places: at the WebSocket upgrade, and in
// `/station-token`. Every other session route operated on a left session happily,
// and nothing rechecked the socket once it was open. Two consequences, neither of
// which shows up as an error anywhere:
//
//   * A SILENTLY DEAD AGENT. `POST /sessions/:id/available` set the Redis lease
//     and mirrored `available` onto a row with `left_at` set. The console renders
//     a ready agent and gets a 200 — while the pacing tick reads
//     `findLiveForCampaign`, which excludes left rows, and never dials them. A
//     station that looks live and can never ring.
//   * A LEAKED OWNERSHIP KEY. The station ping renews both the ownership key and
//     the agent lease, and neither renewal consults the row. A left session whose
//     console tab is still open renews forever, so
//     `AgencyReaper.isAgentHeldSomewhere` keeps skipping attempts that point at
//     it and their contacts sit `in_flight` past the leak threshold — the exact
//     harm the reaper exists to repair.
//
// Sessions are closed out from under whoever is holding them (one live
// session per agent), so the state is ordinary, not a deliberate leave with the
// tab left open. Hence guards rather than comments.
//
// ── And the other direction: leaving must not be free ─────────────────────
//
// `/leave` clears the lease, sets `left_at` and detaches — with no live-attempt
// check, while `releaseStationOnClose` has had exactly that check for the socket
// path since the socket path got it. An `on_call` agent could therefore leave, join campaign
// B (the row is left, so the upsert INSERTS rather than conflicting) and be
// bridged a second customer with the first call still up. That is the double
// bridge that index exists to prevent, one click away, and the unique index cannot see it
// because both rows satisfy it once the first has left.
//
// FALSIFICATION: remove the `left_at` branch from `requireOwnedSession` and the
// first group reds; remove the `hasLiveAttempt` guard and the third group reds;
// remove the ping recheck and the fourth.
// ---------------------------------------------------------------------------

vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/observability')>()),
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
  createChildLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

vi.mock('../../../src/config/index.js', () => ({
  config: {
    redis: { keyPrefix: '' },
    telephony: { vobiz: { webhookBaseUrl: 'https://server.test/api/v1/webhooks/vobiz' } },
  },
}));

vi.mock('../../../src/api/middleware/auth.middleware.js', () => ({
  authMiddleware: vi.fn(async () => { /* authenticated */ }),
  getTenantId: () => 't1',
  getAccountId: () => 'a1',
}));

const { flags } = vi.hoisted(() => ({ flags: { isEnabled: vi.fn().mockResolvedValue(true) } }));
vi.mock('../../../src/feature-flags/index.js', () => ({
  getFeatureFlagService: () => flags,
  FLAGS: { agency_dialer_enabled: { key: 'agency_dialer_enabled', default: false } },
}));

const { repos } = vi.hoisted(() => ({
  repos: {
    attempt: { findById: vi.fn(), setState: vi.fn().mockResolvedValue(null) },
    campaign: { findById: vi.fn() },
    contact: { findById: vi.fn(), markState: vi.fn(), unclaim: vi.fn() },
    session: {
      findById: vi.fn(),
      // The station attach's session read (it also records `client_kind`): the row `findById` gives.
      readForStationAttach: vi.fn((id: string) => repos.session.findById(id)),
      // SEC29: the renewal's read where the seat guard runs (the row with `seat_active`).
      findByIdWithSeat: vi.fn(),
      setState: vi.fn().mockResolvedValue(undefined),
      leave: vi.fn().mockResolvedValue(undefined),
      joinOrRehydrate: vi.fn(),
      claimStationDevice: vi.fn(async (): Promise<Record<string, unknown>> => ({ ok: true })),
    },
    manualCall: { findUnsettledForSession: vi.fn().mockResolvedValue(null), findWireById: vi.fn() },
    // The inbound call's twin of the soft phone's owed-call read (docs/inbound.md §6).
    inboundCall: { findUnsettledForSession: vi.fn().mockResolvedValue(null) },
  },
}));
vi.mock('../../../src/db/repositories/agency.repository.js', () => ({
  agencyAttemptRepository: repos.attempt,
  agencyCampaignRepository: repos.campaign,
  agencyContactRepository: repos.contact,
  agencyAgentSessionRepository: repos.session,
  agencyManualCallRepository: repos.manualCall,
  agencyInboundCallRepository: repos.inboundCall,
}));

import { agencyRoutes } from '../../../src/api/routes/agency.routes.js';
// The station socket lives in `agency/station-socket.ts` and is mounted beside the routes on the same instance (below).
import { registerStationSocket } from '../../../src/agency/station-socket.js';
import { CampaignStatsReads } from '../../../src/agency/campaign-stats-reads.js';

const LIVE = {
  id: 'sess-1', agent_user_id: 'u-agent', campaign_id: 'camp-1',
  tenant_id: 't1', account_id: 'a1', state: 'available', left_at: null,
};
/** The same session after the dedupe (or a Leave) closed it. */
const LEFT = { ...LIVE, state: 'offline', left_at: new Date('2026-08-16T10:00:00Z') };

const HEADERS = { 'x-mgkvc-tenant': 't1', 'x-mgkvc-account': 'a1' };

interface Harness {
  app: FastifyInstance;
  runtime: any;
  sent: any[];
  /** Every POST route the plugin registered under `/sessions/:id`, from the router itself. */
  sessionRoutes: string[];
}

async function harness(): Promise<Harness> {
  const sent: any[] = [];
  const sessionRoutes: string[] = [];
  /** What `attach` last registered — see the `stations` double below. */
  const holder: { ws: unknown } = { ws: undefined };
  const runtime = {
    replicaId: 'r1',
    agents: {
      get: vi.fn().mockResolvedValue({ state: 'available', attemptId: null, since: 1 }),
      set: vi.fn().mockResolvedValue('ok'), clear: vi.fn(), renew: vi.fn(),
      // The soft phone's claim (docs/softphone.md §4.1): re-taken when a route finds an owed call.
      claimManual: vi.fn().mockResolvedValue({ ok: true }),
      manualCallOf: vi.fn().mockResolvedValue(null),
      releaseManual: vi.fn().mockResolvedValue(true),
      rehydrateInbound: vi.fn().mockResolvedValue({ state: 'break', changed: false }),
      inboundCallOf: vi.fn().mockResolvedValue(null),
      releaseInbound: vi.fn().mockResolvedValue(true),
    },
    wrapup: { stateFor: vi.fn(() => null), noteDisposition: vi.fn(), cancel: vi.fn(), force: vi.fn() },
    /**
     * STATEFUL, because `socketFor` answers an identity question and a constant
     * cannot answer one.
     *
     * This was `socketFor: () => undefined`, commented as "nothing else holds this
     * session". That reading is the CLOSE handler's — it asks whether someone else
     * has taken over — and it is the wrong reading for every other caller. The
     * route's `stillOurs` fence asks the opposite question, "am *I* still the
     * holder", and a constant `undefined` answers no to it forever, so the double
     * silently withheld `ready` from every test in this file the moment that fence
     * landed. A double that cannot distinguish "nobody" from "somebody else" cannot
     * be used to test a guard whose whole job is that distinction.
     *
     * Tracking what `attach` was handed is three lines and makes both readings
     * true at once, so a test that wants a supersede can stage one by reassigning
     * `holder.ws` rather than by defeating the guard.
     */
    stations: {
      attach: vi.fn(async (entry: any) => { holder.ws = entry.ws; }),
      detach: vi.fn(async (_id: string, ws?: unknown) => {
        // Identity-scoped exactly as the real one is: a superseded socket's detach
        // must not evict the socket that replaced it.
        if (ws === undefined || holder.ws === ws) holder.ws = undefined;
      }),
      heartbeat: vi.fn().mockResolvedValue(true),
      isLocallyOwned: vi.fn(() => true),
      // Agent station (BE-11): the leave forgets when the session's station went.
      sessionEnded: vi.fn(),
      socketFor: vi.fn(() => holder.ws),
      silentSince: vi.fn(() => []),
      // Honours `expectedWs` like the real one, so a mis-scoped send shows up here
      // as a missing frame rather than passing quietly.
      send: vi.fn((_id: string, frame: any, expectedWs?: unknown) => {
        if (expectedWs !== undefined && holder.ws !== expectedWs) return false;
        sent.push(frame);
        return true;
      }),
    },
    // The soft phone's runtime surface (docs/softphone.md): nothing live in these tests.
    softphone: { hasLiveCall: vi.fn(() => false), reattachStation: vi.fn(async () => null) },
    // A supervisor's force-available closes an owed inbound outcome (`closeOwedForSupervisor`).
    inboundCalls: { closeOwedForSupervisor: vi.fn().mockResolvedValue({ kind: 'none' }) },
    dialer: {
      reattachStation: vi.fn(() => null),
      takeMissedRelease: vi.fn(() => null),
      dialActivityFor: vi.fn(() => null),
      hasLiveAttempt: vi.fn(() => false),
      // Reached SYNCHRONOUSLY from the station close handler, before it awaits —
      // a double without it throws there, and vitest then exits non-zero while
      // still reporting every assertion as passed.
      noteStationClosed: vi.fn(),
      // Early binding by default, so every pre-existing case keeps asserting the
      // "finish or hang up your current call" wording it was written for.
      hasUnannouncedAttempt: vi.fn(() => false),
      // A wrap-up redial being set up or live: refuses `/available`, force-available, `/leave`.
      hasRedialInFlight: vi.fn(() => false),
      hangupAttempt: vi.fn(),
      releaseAgent: vi.fn().mockResolvedValue({ state: 'available', result: 'ok' }),
    },
    breaks: { queue: vi.fn(), peek: vi.fn(() => null), take: vi.fn(() => null), cancel: vi.fn(() => false) },
    tokens: {
      mint: vi.fn().mockResolvedValue({ token: 'tok', expiresAt: new Date('2026-08-16T12:00:00Z') }),
      verifyAndConsume: vi.fn().mockResolvedValue(true),
    },
    wakeStationSweep: vi.fn(),
    rehydrateAgent: vi.fn().mockResolvedValue('break'),
    releaseStationOnClose: vi.fn().mockResolvedValue(true),
  };

  const app = Fastify();
  // The ROUTER's own list, not a list somebody maintained by hand. `onRoute` fires
  // for every route registered in this instance and every child registered after
  // it, so a session route added tomorrow appears here without anyone remembering
  // to add it — which is the entire argument for moving the `left_at` check onto
  // the shared path in the first place.
  app.addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    if (!methods.includes('POST')) return;
    const suffix = route.url.split('/sessions/:id')[1];
    if (route.url.includes('/sessions/:id') && suffix !== undefined) sessionRoutes.push(suffix);
  });
  await app.register(websocket);
  await app.register((a) => agencyRoutes(a as never, runtime as never), { prefix: '/api/v1/agency' });
  // The station socket, mounted on the same
  // instance under the same prefix (`/api/v1/agency/station/:sessionId`). GET-only, so the
  // `onRoute` POST list above is unchanged by it.
  await app.register(async (a) => registerStationSocket(a as never, runtime as never), { prefix: '/api/v1/agency' });
  await app.ready();
  return { app, runtime, sent, sessionRoutes };
}

let h: Harness;

beforeEach(async () => {
  vi.clearAllMocks();
  flags.isEnabled.mockResolvedValue(true);
  repos.session.findById.mockResolvedValue(LIVE);
  repos.campaign.findById.mockResolvedValue({ id: 'camp-1', break_reasons: null });
  // `clearAllMocks` keeps implementations: a case that stages an owed soft-phone call must
  // not leak it into the next one.
  repos.manualCall.findUnsettledForSession.mockReset().mockResolvedValue(null);
  repos.inboundCall.findUnsettledForSession.mockReset().mockResolvedValue(null);
  h = await harness();
});

afterEach(async () => { await h.app.close(); });

// Q8: the actor the public API layer's handler sends for the session's own agent (`resolveAgencyActor`).
const post = (path: string, payload: Record<string, unknown> = {}) =>
  h.app.inject({
    method: 'POST', url: `/api/v1/agency/sessions/sess-1${path}`, headers: HEADERS,
    payload: { agent_user_id: LIVE.agent_user_id, ...payload },
  });

// ─── requireOwnedSession ────────────────────────────────────────────────────

describe('a left session is not operable', () => {
  // Table-driven over every route behind `requireOwnedSession`, because the point
  // of moving the check onto the shared path is that no route can be missed —
  // asserting one route would prove the one route.
  for (const path of ['/available', '/break', '/force-available', '/leave', '/station-token']) {
    it(`refuses POST ${path} with 409 session_ended`, async () => {
      repos.session.findById.mockResolvedValue(LEFT);

      const res = await post(path, { reason: 'lunch' });

      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('session_ended');
    });
  }

  it('refuses EVERY POST route the router has under /sessions/:id', async () => {
    // ── Why this is derived from the router rather than written out above ────
    //
    // The hand-written table proves the routes somebody thought of. That is exactly
    // the failure this change was fixing: `left_at` was checked on ONE route, and
    // every route added afterwards inherited nothing. `/break/cancel` is already a
    // route the list above does not name.
    //
    // So the list comes from Fastify's `onRoute`, and a session route added
    // tomorrow is covered on the day it is registered — or turns this red, which is
    // the only two outcomes worth having.
    expect(h.sessionRoutes.length, 'no session routes were discovered — the onRoute collector is broken, not the guard').toBeGreaterThanOrEqual(6);
    expect(h.sessionRoutes).toContain('/break/cancel');

    for (const suffix of h.sessionRoutes) {
      repos.session.findById.mockResolvedValue(LEFT);
      const res = await post(suffix, { reason: 'lunch' });
      expect(res.statusCode, `POST /sessions/:id${suffix} did not refuse a left session`).toBe(409);
      expect(res.json().code, `POST /sessions/:id${suffix}`).toBe('session_ended');
    }
  });

  it('writes nothing on the refusal — no lease, no mirror, no token', async () => {
    // The silently-dead-agent case, asserted on the writes rather than the status:
    // a 409 that had already set the lease would still leave a console rendering a
    // ready agent that the tick will never dial.
    repos.session.findById.mockResolvedValue(LEFT);

    await post('/available');

    expect(h.runtime.agents.set).not.toHaveBeenCalled();
    expect(repos.session.setState).not.toHaveBeenCalled();
    expect(h.runtime.tokens.mint).not.toHaveBeenCalled();
  });

  it('still 404s a session belonging to someone else, ahead of the left check', async () => {
    // Ordering matters: a left session of ANOTHER tenant must not be distinguished
    // from one that does not exist, or the 409 becomes an existence oracle.
    repos.session.findById.mockResolvedValue({ ...LEFT, tenant_id: 'other-tenant' });

    const res = await post('/available');

    expect(res.statusCode).toBe(404);
  });

  it('still 404s a session in another ACCOUNT of this tenant, ahead of the left check', async () => {
    // The account half of the same ordering. It matters because
    // the constraint deliberately spans accounts, so a tenant's agents now routinely
    // hold sessions in an account other than the one on the request — and "this
    // session has ended" for a session in an account the caller cannot see would
    // confirm the id exists.
    repos.session.findById.mockResolvedValue({ ...LEFT, account_id: 'other-account' });

    const res = await post('/available');

    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBeUndefined();
  });

  it('lets a live session through unchanged', async () => {
    // The control. Without it every assertion above is satisfied by a guard that
    // refuses everything.
    const res = await post('/available');

    expect(res.statusCode).toBe(200);
    expect(h.runtime.agents.set).toHaveBeenCalled();
  });
});

// ─── /leave ─────────────────────────────────────────────────────────────────

describe('leaving a station mid-attempt', () => {
  it('is refused with 409 agent_on_live_call', async () => {
    h.runtime.dialer.hasLiveAttempt.mockReturnValue(true);

    const res = await post('/leave');

    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('agent_on_live_call');
    expect(res.json().message).toMatch(/call/i);
  });

  // ── Late binding (pilot 2026-09-08) ───────────────────────────────────────
  //
  // The refusal is right and the OLD MESSAGE IS A LIE. Under late binding an
  // agent with a dial in flight sees an idle console: no panel, no ringing call,
  // and no hangup affordance. "Finish or hang up your current call" describes a
  // screen they are not looking at and asks for an action they cannot take.
  //
  // FALSIFICATION: make the message unconditional again and this reds while the
  // three cases above stay green — which is the split that matters, because the
  // refusal itself must not move.
  it('refuses an UNBOUND dial with wording about a call being placed, not one to finish', async () => {
    h.runtime.dialer.hasLiveAttempt.mockReturnValue(true);
    h.runtime.dialer.hasUnannouncedAttempt.mockReturnValue(true);

    const res = await post('/leave');

    // Still refused, still the same code — allowing the leave would manufacture
    // an abandoned call the moment the carrier answered, and a new error code
    // would be rewritten by the public API layer's error mask into "contact support".
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('agent_on_live_call');
    expect(res.json().message).toMatch(/being placed/i);
    expect(res.json().message).not.toMatch(/hang up/i);
    // And it says HOW LONG. The wait is bounded by the carrier's terminal-state
    // report (45-75s on VoiceLink), not by any campaign setting — an earlier
    // draft of both this message and the comment above it claimed a "campaign
    // ring timeout" that does not exist. A refusal that says "wait" without
    // saying how long is what turns an end-of-shift leave into a support ticket.
    expect(res.json().message).toMatch(/up to a minute/i);
  });

  it('leaves the session and the lease alone for an unbound dial too', async () => {
    // The wording branch must be inert on everything else: a message-only change
    // that also started clearing the lease would produce exactly the abandoned
    // call the refusal exists to prevent, while still reading as a refusal.
    h.runtime.dialer.hasLiveAttempt.mockReturnValue(true);
    h.runtime.dialer.hasUnannouncedAttempt.mockReturnValue(true);

    await post('/leave');

    expect(repos.session.leave).not.toHaveBeenCalled();
    expect(h.runtime.agents.clear).not.toHaveBeenCalled();
    expect(h.runtime.stations.detach).not.toHaveBeenCalled();
  });

  it('leaves the session, the lease and the station exactly as they were', async () => {
    // The refusal has to be inert. A `/leave` that cleared the lease and THEN
    // reported a conflict would produce the double-bridge it is refusing to allow,
    // and would look like a working guard in the response body.
    h.runtime.dialer.hasLiveAttempt.mockReturnValue(true);

    await post('/leave');

    expect(repos.session.leave).not.toHaveBeenCalled();
    expect(h.runtime.agents.clear).not.toHaveBeenCalled();
    expect(h.runtime.stations.detach).not.toHaveBeenCalled();
  });

  it('is allowed when nothing is in flight', async () => {
    // `hasLiveAttempt` covers `dialing` through `bridged` AND the deferred-hangup
    // window, so "no live attempt" really does mean the agent can walk away.
    const res = await post('/leave');

    expect(res.statusCode).toBe(200);
    expect(repos.session.leave).toHaveBeenCalledWith('sess-1');
    expect(h.runtime.agents.clear).toHaveBeenCalledWith('sess-1');
    // The station is detached too — a leave that cleared the lease but left the
    // socket attached would keep the ownership key alive and blind the reaper.
    expect(h.runtime.stations.detach).toHaveBeenCalledWith('sess-1');
  });

  it('asks about THIS session’s attempts, not about the replica in general', async () => {
    // `hasLiveAttempt()` with no argument, or with the wrong id, would refuse every
    // leave on a busy replica and allow every leave on a quiet one — and both
    // failures look exactly like a working guard from the response body.
    await post('/leave');

    expect(h.runtime.dialer.hasLiveAttempt).toHaveBeenCalledWith('sess-1');
  });

  it('reports the session as ENDED, not as busy, when it has already left', async () => {
    // Guard ordering. A left session cannot be leaving again, and `agent_on_live_call`
    // tells the console to wait for a call to finish — on a session that no longer
    // exists to finish one. `session_ended` is the code the console re-bootstraps on.
    repos.session.findById.mockResolvedValue(LEFT);
    h.runtime.dialer.hasLiveAttempt.mockReturnValue(true);

    const res = await post('/leave');

    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('session_ended');
  });
});

// ─── the station socket's ping ──────────────────────────────────────────────

/**
 * Open the station socket, send one `ping`, and report what happened.
 *
 * The upgrade itself reads the session, so the first `findById` must return a live
 * row whatever the ping is meant to find — otherwise the socket closes at 4404
 * before a ping is ever sent and the test proves the upgrade guard instead.
 */
async function pingOnce(onPing: () => unknown): Promise<{ closedWith: number | null }> {
  repos.session.findById.mockReset();
  repos.session.findById.mockResolvedValueOnce(LIVE).mockImplementation(async () => onPing());

  const ws = await h.app.injectWS('/api/v1/agency/station/sess-1?token=tok');
  await vi.waitFor(() => expect(h.sent.some((f) => f.event === 'ready')).toBe(true));

  let closedWith: number | null = null;
  ws.on('close', (code: number) => { closedWith = code; });

  ws.send(JSON.stringify({ event: 'ping', ts: 1 }));
  await vi.waitFor(() => expect(repos.session.findById.mock.calls.length).toBeGreaterThan(1));
  // Let the close frame or the pong land before anything is asserted.
  await vi.waitFor(() => expect(closedWith !== null || h.sent.some((f) => f.event === 'pong')).toBe(true));
  ws.terminate();
  return { closedWith };
}

describe('a station socket outliving its session', () => {
  it('closes on the next ping when the session has left', async () => {
    // The renewal leak. The tab is still open — that is the whole premise — so
    // nothing else will ever notice.
    const { closedWith } = await pingOnce(() => LEFT);

    expect(closedWith).toBe(4404);
  });

  it('renews nothing on that ping', async () => {
    // The assertion that matters more than the close code: a renewed ownership key
    // blinds `AgencyReaper.isAgentHeldSomewhere`, and a renewed agent lease
    // advertises an agent the pacing tick will never dial.
    await pingOnce(() => LEFT);

    expect(h.runtime.agents.renew).not.toHaveBeenCalled();
    expect(h.sent.some((f) => f.event === 'pong')).toBe(false);
  });

  it('renews the ownership key at most once more, and the agent lease not at all', async () => {
    // The honest boundary, stated rather than glossed. `stations.heartbeat` runs
    // BEFORE the liveness recheck — it is the `then` the recheck lives inside — so
    // the ownership key does get one more TTL out of this ping. What it does not
    // get is another: the socket is closed on this same ping, and the close path
    // detaches. The agent lease gets nothing at all, which is the half that
    // advertises a dialable agent.
    //
    // Worth pinning because "a left session stops renewing" is the claim, and the
    // truthful version of it is "stops after this one".
    await pingOnce(() => LEFT);

    expect(h.runtime.stations.heartbeat).toHaveBeenCalledTimes(1);
    expect(h.runtime.agents.renew).not.toHaveBeenCalled();
  });

  it('renews as before while the session is live', async () => {
    // The control, and the reason the recheck is on the ping rather than on a
    // timer: presence IS the heartbeat, and it must go on working.
    const { closedWith } = await pingOnce(() => LIVE);

    expect(closedWith).toBeNull();
    expect(h.runtime.agents.renew).toHaveBeenCalledWith('sess-1', 'available', expect.any(Number));
    expect(h.sent.some((f) => f.event === 'pong')).toBe(true);
  });

  it('does not evict a live agent when the liveness read fails', async () => {
    // A database blip is not an absence. Closing here would drop a working station
    // — and every console in the account at once, if the blip is general.
    const { closedWith } = await pingOnce(() => { throw new Error('pg down'); });

    expect(closedWith).toBeNull();
    expect(h.sent.some((f) => f.event === 'pong')).toBe(true);
  });
});

// ─── SEC29: the renewal is the backstop for a removed seat ───────────────────

describe('a station whose agent lost their seat (SEC29)', () => {
  async function pingWithSeat(seatActive: boolean, outcome: 'ended' | 'deferred' | 'kept', signedOut = false) {
    const seatGone = vi.fn(async () => outcome);
    h.runtime.seats = { seatGone };
    repos.session.findByIdWithSeat.mockReset().mockResolvedValue({ ...LIVE, seat_active: seatActive, signed_out: signedOut });

    const ws = await h.app.injectWS('/api/v1/agency/station/sess-1?token=tok');
    await vi.waitFor(() => expect(h.sent.some((f) => f.event === 'ready')).toBe(true));
    ws.send(JSON.stringify({ event: 'ping', ts: 1 }));
    await vi.waitFor(() => expect(repos.session.findByIdWithSeat).toHaveBeenCalledWith('sess-1'));
    await vi.waitFor(() => expect(seatActive && !signedOut ? h.sent.some((f) => f.event === 'pong') : seatGone.mock.calls.length > 0).toBe(true));
    // Let a pong (or its absence) land.
    await new Promise((r) => setTimeout(r, 20));
    ws.terminate();
    return { seatGone };
  }

  it('reads the seat with the row, and renews as before while a seat reaches the session', async () => {
    const { seatGone } = await pingWithSeat(true, 'kept');

    expect(seatGone).not.toHaveBeenCalled();
    expect(h.runtime.agents.renew).toHaveBeenCalledWith('sess-1', 'available', expect.any(Number));
  });

  it('hands a seatless session to the guard, and renews nothing once it is ended', async () => {
    const { seatGone } = await pingWithSeat(false, 'ended');

    expect(seatGone).toHaveBeenCalledWith(expect.objectContaining({ id: 'sess-1', seat_active: false }), 'access_removed');
    expect(h.runtime.agents.renew).not.toHaveBeenCalled();
    expect(h.sent.some((f) => f.event === 'pong')).toBe(false);
  });

  it('hands a session whose agent was signed out everywhere to the guard, `signed_out`, though the seat stands (SEC34)', async () => {
    const { seatGone } = await pingWithSeat(true, 'ended', true);

    expect(seatGone).toHaveBeenCalledWith(expect.objectContaining({ id: 'sess-1', signed_out: true }), 'signed_out');
    expect(h.runtime.agents.renew).not.toHaveBeenCalled();
    expect(h.sent.some((f) => f.event === 'pong')).toBe(false);
  });

  it('keeps renewing while the end is deferred for a live call (the call must not lose its agent)', async () => {
    const { seatGone } = await pingWithSeat(false, 'deferred');

    expect(seatGone).toHaveBeenCalled();
    await vi.waitFor(() => expect(h.runtime.agents.renew).toHaveBeenCalled());
  });
});

// ─── the `reserved` leak on a deferred break (late binding) ─────────────────
//
// `breakMustWait` defers on `reserved`, and under late binding an unbound dial
// holds the agent at `reserved` for the WHOLE ring. So the frame that tells a
// reconnecting agent "a break is pending" was also telling them `state:
// 'reserved'` for a call they had never been shown — which `StateRail` renders
// as the warning-toned "Ringing — get ready". An agent who obeys it waits for a
// call that usually never arrives, and it is reachable by pressing Break: the
// exact frame `FF_AGENCY_LATE_BINDING` exists to remove, re-entered through a
// control the agent pressed themselves.
//
// Suppressed rather than softened — `state` is authoritative by contract, so a
// state we know to be false is worse than no frame at all. Nothing is lost: the
// HTTP response still carries the pending break (the only fields the console reads),
// `ready.pending_state` covers a mid-ring reconnect, and `releaseAgent` sends
// the authoritative frame when the dial resolves.
//
// FALSIFICATION: drop the `hasUnannouncedAttempt` condition around the send and
// the first test here reds on a leaked `state: 'reserved'`.
describe('/available while an unannounced dial is ringing', () => {
  // `agents.set` is an unconditional Redis write. Under late binding the console
  // shows an idle station for the whole ring, so Available is a control the agent
  // is entitled to press — and pressing it overwrote the `reserved` lease
  // `executeDial` renews, freed them for a SECOND reservation, and left the first
  // customer to answer into `abandonAnsweredCall` against the 3% ceiling.
  //
  // FALSIFICATION: drop the `hasUnannouncedAttempt` refusal and the first case
  // here reds on `agents.set` having been called with 'available'.
  it('refuses, and does not touch the lease', async () => {
    h.runtime.agents.get.mockResolvedValue({ state: 'reserved', attemptId: 'att-1', since: 1 });
    h.runtime.dialer.hasUnannouncedAttempt.mockReturnValue(true);

    const res = await post('/available');

    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('agent_on_live_call');
    // The lease is the thing being protected — not just the status code.
    expect(h.runtime.agents.set).not.toHaveBeenCalled();
    expect(h.sent.filter((f) => f.event === 'agent_state')).toHaveLength(0);
  });

  it('still lets an agent with nothing in flight go available', async () => {
    // The guard must be narrow: this route is how the pool opens at all, so a
    // refusal that fired on an idle agent would stop every campaign.
    h.runtime.dialer.hasUnannouncedAttempt.mockReturnValue(false);

    const res = await post('/available');

    expect(res.statusCode).toBe(200);
    expect(h.runtime.agents.set).toHaveBeenCalledWith('sess-1', 'available', expect.anything());
  });

  it('leaves an ANNOUNCED live attempt alone — that agent can see their call', async () => {
    // Scoped deliberately. An agent looking at a panel is making an informed
    // choice, and widening this to `hasLiveAttempt` would change behaviour on a
    // path late binding does not touch.
    h.runtime.dialer.hasLiveAttempt.mockReturnValue(true);
    h.runtime.dialer.hasUnannouncedAttempt.mockReturnValue(false);

    const res = await post('/available');

    expect(res.statusCode).toBe(200);
  });
});

describe('a break queued behind an UNANNOUNCED dial', () => {
  beforeEach(() => {
    h.runtime.agents.get.mockResolvedValue({ state: 'reserved', attemptId: 'att-1', since: 1 });
    h.runtime.dialer.hasUnannouncedAttempt.mockReturnValue(true);
  });

  it('queues the break and sends NO agent_state frame, so `reserved` never reaches the console', async () => {
    const res = await post('/break', { reason: 'lunch' });

    expect(res.statusCode).toBe(200);
    // Queued server-side — the break is not lost, only unannounced on the socket.
    expect(h.runtime.breaks.queue).toHaveBeenCalledTimes(1);
    // Nothing on the wire at all…
    expect(h.sent.filter((f) => f.event === 'agent_state')).toHaveLength(0);
    // …and specifically not the state that renders "Ringing — get ready".
    expect(h.sent.some((f) => f.state === 'reserved')).toBe(false);

    // The response still tells the console everything it actually reads.
    const body = res.json();
    expect(body.pending_state).toBe('break');
    expect(body.break_reason).toBe('lunch');
  });

  it('still frames the break when the agent HAS seen the call (early binding, or already bridged)', async () => {
    // The suppression must be narrow: an `on_call` agent mid-conversation has a
    // panel on screen, so the frame is correct and load-bearing for a reconnect.
    h.runtime.agents.get.mockResolvedValue({ state: 'on_call', attemptId: 'att-1', since: 1 });
    h.runtime.dialer.hasUnannouncedAttempt.mockReturnValue(false);

    const res = await post('/break', { reason: 'lunch' });

    expect(res.statusCode).toBe(200);
    const frames = h.sent.filter((f) => f.event === 'agent_state');
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ state: 'on_call', pending_state: 'break', pending_break_reason: 'lunch' });
  });

  it('also stays silent on break/cancel — the two routes are symmetric', async () => {
    // The first version of this fix guarded the queue route and left `break/cancel`
    // fifty lines below it unguarded, so the agent who queued a break in silence
    // got the `reserved` frame handed straight back the moment they cancelled it.
    h.runtime.breaks.cancel.mockReturnValue(true);

    const res = await post('/break/cancel');

    expect(res.statusCode).toBe(200);
    expect(h.sent.filter((f) => f.event === 'agent_state')).toHaveLength(0);
    // The response body still confirms the cancel — it is what clears the pill for
    // the window that clicked.
    expect(res.json().state).toBe('reserved');
  });

  it('still frames break/cancel when the agent HAS seen the call', async () => {
    // The clearing signal this frame carries (pending fields OMITTED) must keep
    // reaching every other case, or a cancelled break's pill strands on screen.
    h.runtime.agents.get.mockResolvedValue({ state: 'on_call', attemptId: 'att-1', since: 1 });
    h.runtime.dialer.hasUnannouncedAttempt.mockReturnValue(false);
    h.runtime.breaks.cancel.mockReturnValue(true);

    await post('/break/cancel');

    const frames = h.sent.filter((f) => f.event === 'agent_state');
    expect(frames).toHaveLength(1);
    expect(frames[0]!.state).toBe('on_call');
    // Absence is the statement: these must be omitted, not null.
    expect(frames[0]).not.toHaveProperty('pending_state');
  });

  it('applies the break immediately from `available`, untouched by the guard', async () => {
    // A guard on the DEFERRING branch must not alter the non-deferring one: an
    // available agent's break still applies now, and `hasUnannouncedAttempt` is
    // never consulted because `breakMustWait` short-circuits first.
    h.runtime.agents.get.mockResolvedValue({ state: 'available', attemptId: null, since: 1 });
    h.runtime.dialer.hasUnannouncedAttempt.mockReturnValue(true);

    const res = await post('/break', { reason: 'lunch' });

    expect(res.statusCode).toBe(200);
    expect(h.runtime.breaks.queue).not.toHaveBeenCalled();
    expect(h.runtime.agents.set).toHaveBeenCalledWith('sess-1', 'break', expect.anything());
  });
});

// ─── a soft-phone session on the campaign break route ───────────────────────
//
// A soft-phone session (docs/softphone.md) has no campaign, so no break catalog to
// validate against; it is always on the reserved `soft_phone` break. The route refuses
// it before the campaign lookup, which would otherwise be handed a NULL campaign id.

describe('POST /sessions/:id/break on a soft-phone session', () => {
  it('409s wrong_session_kind and touches nothing', async () => {
    repos.session.findById.mockResolvedValue({
      ...LIVE, kind: 'softphone', campaign_id: null, state: 'break', break_reason: 'soft_phone',
    });

    const res = await post('/break', { reason: 'lunch' });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'wrong_session_kind' });
    expect(repos.campaign.findById).not.toHaveBeenCalled();
    expect(h.runtime.agents.set).not.toHaveBeenCalled();
    expect(h.runtime.breaks.queue).not.toHaveBeenCalled();
    expect(h.sent).toHaveLength(0);
  });
});

// ─── decision Q8: the session must be the caller's ──────────────────
//
// `requireOwnedSession` checks the actor as well as tenant + account + `left_at`;
// without that check an agent holding a colleague's session id could mint its station token, set it
// available or on break, or make it leave. Table-driven over the ROUTER's list, for the
// same reason as the `left_at` case above: a session route added later inherits the rule
// or turns this red.
describe('Q8: a session route acts only for the session\'s own agent', () => {
  const as = (path: string, actor: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    h.app.inject({
      method: 'POST', url: `/api/v1/agency/sessions/sess-1${path}`, headers: HEADERS,
      payload: { reason: 'lunch', ...extra, ...actor },
    });

  it('refuses another agent on EVERY session route with the not-found 404, and writes nothing', async () => {
    expect(h.sessionRoutes.length).toBeGreaterThanOrEqual(6);
    for (const suffix of h.sessionRoutes) {
      const res = await as(suffix, { agent_user_id: 'u-colleague' });
      expect(res.statusCode, `POST /sessions/:id${suffix} let a non-owner act`).toBe(404);
      expect(res.json(), `POST /sessions/:id${suffix}`).toEqual({ error: 'Not Found', message: 'Session not found' });
    }
    expect(h.runtime.tokens.mint).not.toHaveBeenCalled();
    expect(h.runtime.agents.set).not.toHaveBeenCalled();
    expect(repos.session.setState).not.toHaveBeenCalled();
    expect(h.runtime.wrapup.force).not.toHaveBeenCalled();
  });

  it("a non-owner's 404 is byte-identical to a missing session's (no existence oracle)", async () => {
    const foreign = await as('/station-token', { agent_user_id: 'u-colleague' });
    repos.session.findById.mockResolvedValue(null);
    const missing = await as('/station-token', { agent_user_id: 'u-colleague' });
    expect(foreign.statusCode).toBe(missing.statusCode);
    expect(foreign.body).toBe(missing.body);
  });

  it('a non-owner of a LEFT session still gets the 404, not the 409 that would confirm it exists', async () => {
    repos.session.findById.mockResolvedValue(LEFT);
    const res = await as('/available', { agent_user_id: 'u-colleague' });
    expect(res.statusCode).toBe(404);
  });

  it('a request with no actor is 400 missing_actor, before the session is even looked up', async () => {
    const res = await h.app.inject({
      method: 'POST', url: '/api/v1/agency/sessions/sess-1/station-token', headers: HEADERS, payload: {},
    });
    expect(res.statusCode).toBe(400);
    // The attempt routes' shape (`sendActionError`), with a session-specific sentence.
    expect(res.json()).toEqual({
      error: 'Validation failed', code: 'missing_actor',
      message: 'The request did not identify which agent is acting on this session.',
    });
    expect(repos.session.findById).not.toHaveBeenCalled();
  });

  it('the owning agent may (station-token mints for their own session)', async () => {
    const res = await as('/station-token', { agent_user_id: LIVE.agent_user_id });
    expect(res.statusCode).toBe(200);
    expect(h.runtime.tokens.mint).toHaveBeenCalledWith('sess-1');
  });

  it('OS3: the mint claims the station for the device it names, take_over passed through', async () => {
    const res = await as('/station-token', { agent_user_id: LIVE.agent_user_id, device_id: 'tab-0123456789abcdef', take_over: true });
    expect(res.statusCode).toBe(200);
    expect(repos.session.claimStationDevice).toHaveBeenCalledWith('sess-1', { deviceId: 'tab-0123456789abcdef', takeOver: true }, { reconnect: true });
  });

  it('OS3: a reconnect from the device the row already names mints with no claim statement', async () => {
    repos.session.findById.mockResolvedValue({ ...LIVE, station_device_id: 'tab-0123456789abcdef' });
    const res = await as('/station-token', { agent_user_id: LIVE.agent_user_id, device_id: 'tab-0123456789abcdef' });
    expect(res.statusCode).toBe(200);
    expect(repos.session.claimStationDevice).not.toHaveBeenCalled();
    expect(h.runtime.tokens.mint).toHaveBeenCalledWith('sess-1');
  });

  it('OS3: a reconnect from a device that no longer holds the station is 409 and mints nothing', async () => {
    repos.session.claimStationDevice.mockResolvedValueOnce({ ok: false, reason: 'held_elsewhere', client_kind: 'mobile' });
    const res = await as('/station-token', { agent_user_id: LIVE.agent_user_id, device_id: 'tab-0123456789abcdef' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({
      error: 'Conflict', code: 'station_on_other_device', message: expect.stringMatching(/phone/),
      session_id: 'sess-1', client_kind: 'mobile',
    });
    expect(repos.session.claimStationDevice).toHaveBeenCalledWith('sess-1', { deviceId: 'tab-0123456789abcdef', takeOver: false }, { reconnect: true });
    expect(h.runtime.tokens.mint).not.toHaveBeenCalled();
  });

  it('OS6: an older client (no device id) mints through a claim that refuses it while a device holds the station', async () => {
    const res = await as('/station-token', { agent_user_id: LIVE.agent_user_id });
    expect(res.statusCode).toBe(200);
    expect(repos.session.claimStationDevice).toHaveBeenCalledWith('sess-1', { deviceId: null, takeOver: false }, { reconnect: true });
  });

  it("a supervisor (on_behalf) may NOT drive an agent's own presence routes", async () => {
    // `/redial` too: it puts a customer's voice in the agent's headset, which no one but
    // the agent wearing it may decide.
    for (const suffix of ['/station-token', '/available', '/break', '/break/cancel', '/leave', '/redial']) {
      const res = await as(suffix, { agent_user_id: 'u-supervisor', on_behalf: true });
      expect(res.statusCode, `POST /sessions/:id${suffix} let a supervisor act for the agent`).toBe(404);
    }
    expect(h.runtime.tokens.mint).not.toHaveBeenCalled();
  });

  it("a colleague may not redial another agent's customer: the same 404 as a missing session", async () => {
    const res = await as('/redial', { agent_user_id: 'u-colleague', attempt_id: '00000000-0000-4000-8000-000000000001' });
    expect(res.statusCode).toBe(404);
  });

  it('a supervisor (on_behalf) MAY force-available another agent; without on_behalf they may not', async () => {
    const without = await as('/force-available', { agent_user_id: 'u-supervisor' });
    expect(without.statusCode).toBe(404);
    const withIt = await as('/force-available', { agent_user_id: 'u-supervisor', on_behalf: true });
    expect(withIt.statusCode).toBe(200);
    expect(h.runtime.wrapup.force).toHaveBeenCalledWith('sess-1');
  });
});

// ─── A wrap-up redial in flight owes the conversation's outcome ───────────────

describe('a wrap-up redial in flight keeps the agent out of the pool', () => {
  const as = (path: string, actor: Record<string, unknown>) =>
    h.app.inject({ method: 'POST', url: `/api/v1/agency/sessions/sess-1${path}`, headers: HEADERS, payload: actor });

  it('refuses /available with agent_on_live_call, writing nothing', async () => {
    h.runtime.dialer.hasRedialInFlight.mockReturnValue(true);
    const res = await as('/available', { agent_user_id: LIVE.agent_user_id });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('agent_on_live_call');
    expect(h.runtime.agents.set).not.toHaveBeenCalled();
    expect(repos.session.setState).not.toHaveBeenCalled();
  });

  it("refuses a supervisor's force-available, releasing nobody", async () => {
    h.runtime.dialer.hasRedialInFlight.mockReturnValue(true);
    const res = await as('/force-available', { agent_user_id: 'u-supervisor', on_behalf: true });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('agent_on_live_call');
    expect(h.runtime.wrapup.force).not.toHaveBeenCalled();
    expect(h.runtime.dialer.releaseAgent).not.toHaveBeenCalled();
  });

  it('refuses /leave while the redial is being set up (no live attempt yet), detaching nothing', async () => {
    h.runtime.dialer.hasRedialInFlight.mockReturnValue(true);
    const res = await as('/leave', { agent_user_id: LIVE.agent_user_id });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('agent_on_live_call');
    expect(h.runtime.agents.clear).not.toHaveBeenCalled();
    expect(h.runtime.stations.detach).not.toHaveBeenCalled();
  });

  it('lets all three through once the redial is over', async () => {
    h.runtime.dialer.hasRedialInFlight.mockReturnValue(false);
    expect((await as('/available', { agent_user_id: LIVE.agent_user_id })).statusCode).toBe(200);
  });
});

// ─── The soft phone's guard on /available (docs/softphone.md §4.1, §6) ────────

describe('/available and the soft phone', () => {
  it('refuses a soft-phone session with 409 wrong_session_kind, writing nothing', async () => {
    repos.session.findById.mockResolvedValue({ ...LIVE, kind: 'softphone', campaign_id: null, state: 'break' });

    const res = await post('/available');

    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('wrong_session_kind');
    expect(h.runtime.agents.set).not.toHaveBeenCalled();
    expect(repos.session.setState).not.toHaveBeenCalled();
  });

  it('answers 409 manual_call_live from the database BEFORE any write, re-claiming the session', async () => {
    // A lease that lapsed took the `manual` field: Redis alone would let this through.
    const call = { id: 'mc-1', session_id: 'sess-1', state: 'ended', requires_disposition: true };
    repos.manualCall.findUnsettledForSession.mockResolvedValue({ id: 'mc-1', tenant_id: 't1', account_id: 'a1' });
    repos.manualCall.findWireById.mockResolvedValue(call);

    const res = await post('/available');

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'manual_call_live', call });
    expect(h.runtime.agents.claimManual).toHaveBeenCalledWith('sess-1', 'mc-1');
    expect(h.runtime.agents.set).not.toHaveBeenCalledWith('sess-1', 'available', expect.anything());
    expect(repos.session.setState).not.toHaveBeenCalled();
    expect(h.sent.some((f: { event?: string; state?: string }) => f.event === 'agent_state' && f.state === 'available')).toBe(false);
  });

  it('answers 409 manual_call_live when the Lua write refuses (a dial committed after the read), and mirrors nothing', async () => {
    const call = { id: 'mc-1', session_id: 'sess-1', state: 'ended', requires_disposition: true };
    h.runtime.agents.set.mockResolvedValue('manual_call_live');
    repos.manualCall.findUnsettledForSession
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ id: 'mc-1', tenant_id: 't1', account_id: 'a1' });
    repos.manualCall.findWireById.mockResolvedValue(call);

    const res = await post('/available');

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'manual_call_live', call });
    expect(repos.session.setState).not.toHaveBeenCalled();
    expect(h.sent.some((f: { event?: string; state?: string }) => f.event === 'agent_state' && f.state === 'available')).toBe(false);
  });
});

describe('/available and an inbound call (docs/inbound.md §6)', () => {
  it('answers 409 inbound_call_live from the database BEFORE any write, re-claiming an owed outcome', async () => {
    // A lease that lapsed took the `inbound` field: Redis alone would let this through.
    repos.inboundCall.findUnsettledForSession.mockResolvedValue({ id: 'ib-1', state: 'ended', bridged_at: new Date() });

    const res = await post('/available');

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'inbound_call_live', inbound_call_id: 'ib-1' });
    expect(h.runtime.agents.rehydrateInbound).toHaveBeenCalledWith('sess-1', 'ib-1');
    expect(h.runtime.agents.set).not.toHaveBeenCalledWith('sess-1', 'available', expect.anything());
    expect(repos.session.setState).not.toHaveBeenCalled();
    expect(h.sent.some((f: { event?: string; state?: string }) => f.event === 'agent_state' && f.state === 'available')).toBe(false);
  });

  it('a live (offered or connected) call is refused without touching its field: the connector owns it', async () => {
    repos.inboundCall.findUnsettledForSession.mockResolvedValue({ id: 'ib-1', state: 'connected', bridged_at: new Date() });
    const res = await post('/available');
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'inbound_call_live', inbound_call_id: 'ib-1' });
    expect(h.runtime.agents.rehydrateInbound).not.toHaveBeenCalled();
  });

  it('answers 409 inbound_call_live when the Lua write refuses (a reservation landed after the read)', async () => {
    h.runtime.agents.set.mockResolvedValue('inbound_call_owed');
    repos.inboundCall.findUnsettledForSession
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ id: 'ib-2', state: 'offered', bridged_at: null });

    const res = await post('/available');

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'inbound_call_live', inbound_call_id: 'ib-2' });
    expect(repos.session.setState).not.toHaveBeenCalled();
  });

  it('a stale field with nothing owed is cleared by the id it holds, and the agent goes available', async () => {
    h.runtime.agents.set.mockResolvedValueOnce('inbound_call_owed').mockResolvedValue('ok');
    h.runtime.agents.inboundCallOf.mockResolvedValue('ib-stale');

    const res = await post('/available');

    expect(res.statusCode).toBe(200);
    expect(h.runtime.agents.releaseInbound).toHaveBeenCalledWith('sess-1', 'ib-stale');
    expect(repos.session.setState).toHaveBeenCalledWith('sess-1', 'available');
  });
});

describe('/force-available answers what it did', () => {
  const asSupervisor = () => post('/force-available', { agent_user_id: 'u-supervisor', on_behalf: true });

  it('409 manual_call_live with the call while the agent owes a soft-phone outcome; nothing released', async () => {
    const call = { id: 'mc-1', session_id: 'sess-1', state: 'ended', requires_disposition: true };
    repos.manualCall.findUnsettledForSession.mockResolvedValue({ id: 'mc-1', tenant_id: 't1', account_id: 'a1' });
    repos.manualCall.findWireById.mockResolvedValue(call);
    const res = await asSupervisor();
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'manual_call_live', call });
    expect(h.runtime.dialer.releaseAgent).not.toHaveBeenCalled();
  });

  it('409 when the release\'s own guard refused, never a claimed `available`', async () => {
    const call = { id: 'mc-1', session_id: 'sess-1', state: 'bridged' };
    h.runtime.dialer.releaseAgent.mockResolvedValue({ state: 'available', result: 'manual_call_live' });
    repos.manualCall.findUnsettledForSession
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ id: 'mc-1', tenant_id: 't1', account_id: 'a1' });
    repos.manualCall.findWireById.mockResolvedValue(call);
    const res = await asSupervisor();
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'manual_call_live', call });
  });

  it('409 inbound_call_live while the agent is on an inbound call (offered or connected); nothing released', async () => {
    h.runtime.inboundCalls.closeOwedForSupervisor.mockResolvedValue({ kind: 'live', inboundCallId: 'ib-1' });
    const res = await asSupervisor();
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'inbound_call_live', inbound_call_id: 'ib-1' });
    expect(res.json()).not.toHaveProperty('inbound_closed');
    expect(h.runtime.dialer.releaseAgent).not.toHaveBeenCalled();
  });

  it('the close names the campaign the call is FILED under (an unknown caller filed by its route), not only a matched one', async () => {
    h.runtime.dialer.releaseAgent.mockResolvedValue({ state: 'available', result: 'ok' });
    // Filed by the route: no match.
    h.runtime.inboundCalls.closeOwedForSupervisor.mockResolvedValue({ kind: 'closed', call: { id: 'ib-4', campaign_id: 'c-filed', matched_campaign_id: null } });
    expect((await asSupervisor()).json()).toMatchObject({ inbound_closed: { inbound_call_id: 'ib-4', campaign_id: 'c-filed' } });
    // Filed under none: none.
    h.runtime.inboundCalls.closeOwedForSupervisor.mockResolvedValue({ kind: 'closed', call: { id: 'ib-5', campaign_id: null, matched_campaign_id: null } });
    expect((await asSupervisor()).json()).toMatchObject({ inbound_closed: { inbound_call_id: 'ib-5', campaign_id: null } });
  });

  it('an owed inbound outcome is closed and the agent released; the answer carries the close for the audit', async () => {
    h.runtime.inboundCalls.closeOwedForSupervisor.mockResolvedValue({ kind: 'closed', call: { id: 'ib-2', matched_campaign_id: 'c-9' } });
    h.runtime.dialer.releaseAgent.mockResolvedValue({ state: 'available', result: 'ok' });
    const res = await asSupervisor();
    expect(res.statusCode).toBe(200);
    expect(h.runtime.inboundCalls.closeOwedForSupervisor).toHaveBeenCalledWith('sess-1');
    expect(h.runtime.dialer.releaseAgent).toHaveBeenCalledWith('sess-1');
    expect(res.json()).toMatchObject({ state: 'available', inbound_closed: { inbound_call_id: 'ib-2', campaign_id: 'c-9' } });
  });

  it('409 inbound_call_live when the release\'s own guard refused (a new offer landed after the close), the close still reported', async () => {
    h.runtime.inboundCalls.closeOwedForSupervisor.mockResolvedValue({ kind: 'closed', call: { id: 'ib-2', matched_campaign_id: null } });
    h.runtime.dialer.releaseAgent.mockResolvedValue({ state: 'available', result: 'inbound_call_owed' });
    repos.inboundCall.findUnsettledForSession.mockResolvedValue({ id: 'ib-3', state: 'offered', bridged_at: null });
    const res = await asSupervisor();
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'inbound_call_live', inbound_call_id: 'ib-3', inbound_closed: { inbound_call_id: 'ib-2' } });
  });

  it("drops the campaign's shared stats read once it has acted, so the floor's re-read is fresh; a refusal leaves it", async () => {
    // The console re-reads `/stats` the moment this answers (`AgentFloor`'s `onForced`). The read
    // listens on the process's cache-invalidation channel, as the route's does: the route publishes
    // the stats cache's name there, which is also how it reaches the primary from a media worker
    // (`cache.invalidate`). Not on the pacing bus, which carries only what pacing reads.
    Object.assign(repos.campaign, { stats: vi.fn(async () => ({})), healthInputs: vi.fn(async () => ({})) });
    const reads = new CampaignStatsReads({ ttlMs: 60_000 });
    try {
      await reads.read('camp-1');
      await reads.read('camp-1');
      expect((repos.campaign as any).stats).toHaveBeenCalledTimes(1);

      // Refused, nothing released: the read stands.
      h.runtime.inboundCalls.closeOwedForSupervisor.mockResolvedValueOnce({ kind: 'live', inboundCallId: 'ib-1' });
      expect((await asSupervisor()).statusCode).toBe(409);
      await reads.read('camp-1');
      expect((repos.campaign as any).stats).toHaveBeenCalledTimes(1);

      h.runtime.dialer.releaseAgent.mockResolvedValueOnce({ state: 'available', result: 'ok' });
      expect((await asSupervisor()).statusCode).toBe(200);
      await reads.read('camp-1');
      expect((repos.campaign as any).stats).toHaveBeenCalledTimes(2);
    } finally {
      reads.close();
    }
  });

  it('the state actually written: a queued break, or offline for a station that is gone', async () => {
    h.runtime.dialer.releaseAgent.mockResolvedValueOnce({ state: 'break', result: 'ok' });
    expect((await asSupervisor()).json().state).toBe('break');
    h.runtime.dialer.releaseAgent.mockResolvedValueOnce({ state: 'offline', result: 'ok' });
    expect((await asSupervisor()).json().state).toBe('offline');
    h.runtime.dialer.releaseAgent.mockResolvedValueOnce({ state: 'available', result: 'ok' });
    expect((await asSupervisor()).json().state).toBe('available');
  });
});

describe('/leave and the soft phone', () => {
  it('refuses while a soft-phone call is live — the station socket is its media leg', async () => {
    h.runtime.softphone.hasLiveCall.mockReturnValue(true);

    const res = await post('/leave');

    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('agent_on_live_call');
    expect(h.runtime.agents.clear).not.toHaveBeenCalled();
    expect(h.runtime.stations.detach).not.toHaveBeenCalled();
  });
});

// The stuck "What happened?" screen: a required outcome holds the wrap-up with no time
// limit, and if the system closed that call as `no_disposition` meanwhile, nothing can
// be saved on it. Refusing `/available` then held the agent on it for good.
//
// FALSIFICATION: drop the `closedBySystem` read and the first case reds on a 409.
describe('/available with an outcome owed on a call the system closed', () => {
  const heldWrapup = {
    attempt_id: 'att-1', requires_disposition: true, disposition_submitted: false,
  };
  // `clearAllMocks` keeps implementations: a staged row or failure must not leak.
  afterEach(() => { repos.attempt.findById.mockReset(); });

  it('lets the agent go, and ends the wrap-up as forced, not agent_returned', async () => {
    h.runtime.wrapup.stateFor.mockReturnValue(heldWrapup);
    repos.attempt.findById.mockResolvedValue({ id: 'att-1', disposition_code: 'no_disposition' });

    const res = await post('/available');

    expect(res.statusCode).toBe(200);
    expect(repos.attempt.findById).toHaveBeenCalledWith('att-1');
    // Not the agent's early finish: that would put a call nobody wrote up into the
    // average of how long write-up work takes.
    expect(h.runtime.wrapup.cancel).toHaveBeenCalledWith('sess-1', 'forced');
    expect(h.runtime.agents.set).toHaveBeenCalledWith('sess-1', 'available', expect.anything());
  });

  it('still refuses while the outcome can be saved', async () => {
    h.runtime.wrapup.stateFor.mockReturnValue(heldWrapup);
    repos.attempt.findById.mockResolvedValue({ id: 'att-1', disposition_code: null });

    const res = await post('/available');

    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('attempt_not_dispositionable');
    expect(h.runtime.wrapup.cancel).not.toHaveBeenCalled();
    expect(h.runtime.agents.set).not.toHaveBeenCalled();
  });

  it('a read that fails keeps the refusal', async () => {
    h.runtime.wrapup.stateFor.mockReturnValue(heldWrapup);
    repos.attempt.findById.mockRejectedValue(new Error('connection terminated'));

    const res = await post('/available');

    expect([res.statusCode, res.json().code]).toEqual([409, 'attempt_not_dispositionable']);
    expect(h.runtime.agents.set).not.toHaveBeenCalled();
  });

  it('a wrap-up that owes nothing never reads the row, and ends as agent_returned', async () => {
    h.runtime.wrapup.stateFor.mockReturnValue({ ...heldWrapup, requires_disposition: false });

    const res = await post('/available');

    expect(res.statusCode).toBe(200);
    expect(repos.attempt.findById).not.toHaveBeenCalled();
    expect(h.runtime.wrapup.cancel).toHaveBeenCalledWith('sess-1', 'agent_returned');
  });
});
