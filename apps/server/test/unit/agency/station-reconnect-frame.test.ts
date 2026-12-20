import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';

// ---------------------------------------------------------------------------
// The `ready` frame — what a reconnecting console is told, and what it was not.
//
// ── The gap, found from both sides ─────────────────────────────────────────
//
// A queued break is announced exactly twice: on the HTTP response that queued it,
// and on the `agent_state` frame emitted beside it. Both die with the socket. The
// next authoritative `agent_state` the agent gets is the one `releaseAgent` sends
// at the END of wrap-up — by which point the break has already been APPLIED.
//
// So an agent who queued a break mid-call and then lost their socket reconnected
// to a `ready` frame carrying their state, their live attempt or their wrap-up
// countdown, and no mention of the break — and were then pulled out of the pool by
// a request their console had forgotten making. The console side saw the same hole
// (a reconnect during wrap-up renders no pending-break badge) and the server side
// found it here. It is one gap.
//
// ── Why this file drives the REAL socket ──────────────────────────────────
//
// `handleStationSocket` is not exported, and that is right — it is transport. The
// frame is therefore asserted the only way it can be honestly: by opening the
// route's WebSocket through `injectWS` and reading what `StationRegistry.send` is
// handed. A test that called a lifted-out helper would prove the helper.
//
// The break registry is the REAL `BreakRegistry`, because "peeked, never taken" is
// half of what is being pinned and a double would let a `take()` pass.
//
// FALSIFICATION recorded per group.
// ---------------------------------------------------------------------------

vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/observability')>()),
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
  createChildLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

vi.mock('../../../src/config/index.js', () => ({
  config: {
    redis: { keyPrefix: '' },
    // The dialling policy's platform defaults (docs/security.md SEC12), opened to any hour and any
    // country: these cases are not about it.
    dialling: { ceiling: { start: '00:00', end: '24:00' }, callingCodes: '*' },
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
    contact: { findById: vi.fn(), markState: vi.fn(), unclaim: vi.fn(), probeAgentQueues: vi.fn(), probeCampaignQueue: vi.fn() },
    session: {
      findById: vi.fn(), setState: vi.fn().mockResolvedValue(undefined), leave: vi.fn(),
      // The station attach's session read (it also records `client_kind`): the row `findById` gives.
      readForStationAttach: vi.fn((id: string) => repos.session.findById(id)),
    },
  },
}));
vi.mock('../../../src/db/repositories/agency.repository.js', () => ({
  agencyAttemptRepository: repos.attempt,
  agencyCampaignRepository: repos.campaign,
  agencyContactRepository: repos.contact,
  agencyAgentSessionRepository: repos.session,
}));

// The station handler lives in `agency/station-socket.ts` (`registerStationSocket`), mounted below at the same prefix.
import { registerStationSocket } from '../../../src/agency/station-socket.js';
import { getPacingInvalidationBus, type PacingInvalidationEvent } from '../../../src/agency/pacing/invalidation-bus.js';
import { BreakRegistry } from '@magick-agency/domain/break-manager';

const SESSION = {
  id: 'sess-1', agent_user_id: 'u-agent', campaign_id: 'camp-1',
  tenant_id: 't1', account_id: 'a1', state: 'wrapup', left_at: null,
  // The attach read joins the campaign's mode (`readForStationAttach`).
  campaign_assignment_mode: 'pool',
  campaign_dialling_mode: 'power',
};

const WRAPUP_STATE = {
  attempt_id: 'att-1', ends_at: '2026-08-12T10:00:30.000Z', seconds_total: 30,
  auto_return: true, requires_disposition: true, disposition_submitted: false,
  held_reason: null,
};

interface Harness {
  app: FastifyInstance;
  breaks: BreakRegistry;
  /** Every frame `handleStationSocket` handed to the registry. */
  sent: any[];
  wrapupState: { value: typeof WRAPUP_STATE | null };
  activeAttempt: { value: unknown };
  /** What `dialer.dialActivityFor` answers (default null: nothing ringing, count 0). */
  dialActivity: { value: null | { ringing: boolean; unanswered_in_a_row: number } };
  /** What `dialer.hasUnannouncedAttempt` answers (default false). */
  unannounced: { value: boolean };
  /** The state the rehydrate answers (default `wrapup`). */
  rehydrateAgent: ReturnType<typeof vi.fn>;
  /** The session's open Need help as the repository reads it (`floorAssist.openHelp`; default none). */
  openHelp: ReturnType<typeof vi.fn>;
  /** The registry double's `send`, for a test that clears a request mid-attach. */
  send: (sessionId: string, frame: any) => boolean;
}

async function harness(): Promise<Harness> {
  const breaks = new BreakRegistry();
  const sent: any[] = [];
  const wrapupState = { value: null as typeof WRAPUP_STATE | null };
  const activeAttempt = { value: null as unknown };
  const dialActivity = { value: null as null | { ringing: boolean; unanswered_in_a_row: number } };
  const unannounced = { value: false };
  /** What `attach` last registered — see the `stations` double below. */
  const holder: { ws: unknown } = { ws: undefined };

  const runtime = {
    replicaId: 'r1',
    agents: { get: vi.fn().mockResolvedValue({ state: 'wrapup', attemptId: 'att-1', since: 1 }), set: vi.fn(), clear: vi.fn(), renew: vi.fn() },
    wrapup: { stateFor: vi.fn(() => wrapupState.value), noteDisposition: vi.fn() },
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
    floorAssist: { openHelp: vi.fn().mockResolvedValue(null) },
    // Ring first (AS21): the value last sent to a predictive campaign's waiting agents.
    teamDialActivity: { stateFor: vi.fn(() => ({ ringing: true })) },
    // The soft phone's runtime surface (docs/softphone.md): nothing live in these tests.
    softphone: { hasLiveCall: vi.fn(() => false), reattachStation: vi.fn(async () => null) },
    dialer: {
      reattachStation: vi.fn(() => activeAttempt.value),
      takeMissedRelease: vi.fn(() => null),
      dialActivityFor: vi.fn(() => dialActivity.value),
      hasUnannouncedAttempt: vi.fn(() => unannounced.value),
      hasLiveAttempt: vi.fn(() => false),
      // Arms the pre-bind grace for an unannounced dial. Reached SYNCHRONOUSLY from
      // the station socket's `close` handler, BEFORE it awaits anything — so a
      // double without it throws a TypeError inside that handler. Vitest still
      // reports every assertion as passing and exits NON-ZERO on the unhandled
      // error: a green-looking local run and a red CI job.
      noteStationClosed: vi.fn(),
      hangupAttempt: vi.fn(),
    },
    breaks,
    tokens: { mint: vi.fn(), verifyAndConsume: vi.fn().mockResolvedValue(true) },
    wakeStationSweep: vi.fn(),
    rehydrateAgent: vi.fn().mockResolvedValue('wrapup'),
    releaseStationOnClose: vi.fn().mockResolvedValue(false),
  };

  const app = Fastify();
  await app.register(websocket);
  await app.register(async (a) => registerStationSocket(a as never, runtime as never), { prefix: '/api/v1/agency' });
  await app.ready();
  return {
    app, breaks, sent, wrapupState, activeAttempt, dialActivity, unannounced, rehydrateAgent: runtime.rehydrateAgent,
    openHelp: runtime.floorAssist.openHelp, send: runtime.stations.send,
  };
}

/** Open the station socket and return the `ready` frame it produced. */
async function ready(h: Harness, query = ''): Promise<any> {
  const ws = await h.app.injectWS(`/api/v1/agency/station/sess-1?token=tok${query}`);
  await vi.waitFor(() => expect(h.sent.some((f) => f.event === 'ready')).toBe(true));
  ws.terminate();
  return h.sent.find((f) => f.event === 'ready');
}

let h: Harness;

beforeEach(async () => {
  vi.clearAllMocks();
  repos.session.findById.mockResolvedValue(SESSION);
  h = await harness();
});

afterEach(async () => { await h.app.close(); });

describe('a reconnect is told about the break it queued before the drop', () => {
  it('carries pending_state/pending_break_reason on `ready` during wrap-up', async () => {
    // FALSIFIED: with the two fields removed from the frame this reds, which is the
    // state the reviewers found — and `releaseAgent` still applies the break, so the
    // console and the pool disagree for the whole wrap-up window.
    h.wrapupState.value = WRAPUP_STATE;
    h.breaks.queue('sess-1', { code: 'lunch', label: 'Lunch' });

    const frame = await ready(h);

    expect(frame.state).toBe('wrapup');
    expect(frame.active_wrapup).toEqual(WRAPUP_STATE);
    expect(frame.pending_state).toBe('break');
    expect(frame.pending_break_reason).toBe('lunch');
  });

  it('PEEKS — the reconnect must not consume the break it reports', async () => {
    // The `take()` hazard, from the one place a reader would be tempted to use it:
    // a break applies exactly once, in `releaseAgent`, so consuming it to render a
    // badge would drop it and leave the agent `available` and instantly redialed.
    h.wrapupState.value = WRAPUP_STATE;
    h.breaks.queue('sess-1', { code: 'lunch', label: 'Lunch' });

    await ready(h);

    expect(h.breaks.peek('sess-1')).toEqual({ code: 'lunch', label: 'Lunch' });
  });

  it('reports it on an ATTEMPT reconnect too, not only a wrap-up one', async () => {
    // A break can be queued from `reserved` and `on_call` as well (`breakMustWait`),
    // and those reconnects arrive with `active_attempt` and no `active_wrapup`.
    // Hanging the fields off the wrap-up branch would cover one of three states.
    h.activeAttempt.value = { attempt_id: 'att-1', bridged_at: null, state: 'ringing' };
    h.breaks.queue('sess-1', { code: 'technical_issue', label: 'Technical issue' });

    const frame = await ready(h);

    expect(frame.active_attempt).toBeTruthy();
    expect(frame.active_wrapup).toBeUndefined();
    expect(frame.pending_state).toBe('break');
    expect(frame.pending_break_reason).toBe('technical_issue');
  });

  it('omits both fields entirely when nothing is queued', async () => {
    // `undefined` means "nothing queued" on this frame exactly as it does on
    // `agent_state`. An always-present field with a null value is one a console
    // eventually renders as an empty badge.
    h.wrapupState.value = WRAPUP_STATE;

    const frame = await ready(h);

    expect('pending_state' in frame).toBe(false);
    expect('pending_break_reason' in frame).toBe(false);
  });
});

describe('a reconnect onto a break is told the break\'s reason', () => {
  // FALSIFIED: with `break_reason` dropped from the frame the first case reds. Without
  // it the mobile app, killed by the OS while paused with `device_away` and relaunched,
  // can only show a generic "Break" (the `agent_state` frame that named it is gone).
  it('carries the row\'s break_reason when the rehydrated state is break', async () => {
    repos.session.findById.mockResolvedValue({ ...SESSION, kind: 'campaign', state: 'break', break_reason: 'device_away' });
    h.rehydrateAgent.mockResolvedValue('break');

    const frame = await ready(h);

    expect(frame.state).toBe('break');
    expect(frame.break_reason).toBe('device_away');
  });

  it('names a campaign break by its code too', async () => {
    repos.session.findById.mockResolvedValue({ ...SESSION, kind: 'campaign', state: 'break', break_reason: 'lunch' });
    h.rehydrateAgent.mockResolvedValue('break');

    expect((await ready(h)).break_reason).toBe('lunch');
  });

  it('a soft-phone session\'s break is soft_phone', async () => {
    repos.session.findById.mockResolvedValue({ ...SESSION, kind: 'softphone', campaign_id: null, state: 'break', break_reason: null });
    h.rehydrateAgent.mockResolvedValue('break');

    expect((await ready(h)).break_reason).toBe('soft_phone');
  });

  it('omits it on a break with no recorded reason, and whenever the state is not break', async () => {
    repos.session.findById.mockResolvedValue({ ...SESSION, kind: 'campaign', state: 'break', break_reason: null });
    h.rehydrateAgent.mockResolvedValue('break');
    expect('break_reason' in (await ready(h))).toBe(false);

    // `offline` keeps the last break's reason on the row; a reconnect that is not on
    // break must not be told it.
    h.sent.length = 0;
    repos.session.findById.mockResolvedValue({ ...SESSION, kind: 'campaign', state: 'offline', break_reason: 'lunch' });
    h.rehydrateAgent.mockResolvedValue('available');
    const frame = await ready(h);
    expect(frame.state).toBe('available');
    expect('break_reason' in frame).toBe(false);
  });
});

// Contact assignment (CA3): a reconnect on a strict / preferred campaign is told the agent's
// queue at once, because pacing sends the `queue` frame only when it changes.
// FALSIFIED: with `queue` dropped from the frame the first case reds.
describe("a reconnect on an owner-mode campaign is told the agent's queue", () => {
  const ALL_DAY = {
    calling_window_start: '00:00:00', calling_window_end: '24:00:00', calling_days: [1, 2, 3, 4, 5, 6, 7], default_timezone: 'UTC',
  };

  it('carries `queue` on a strict campaign, read for this agent', async () => {
    repos.session.findById.mockResolvedValue({ ...SESSION, campaign_assignment_mode: 'strict' });
    repos.campaign.findById.mockResolvedValue({ id: 'camp-1', assignment_mode: 'strict', disposition_catalog: [], ...ALL_DAY });
    const later = new Date(Date.now() + 600_000);
    repos.contact.probeAgentQueues.mockResolvedValue({
      agents: [{ agentUserId: 'u-agent', ownDue: false, ownNextAt: later, ownHasNonCallback: false }], pool: null,
    });

    const frame = await ready(h);

    expect(frame.queue).toEqual({ due: false, reason: 'callbacks_later', next_due_at: later.toISOString() });
    expect(repos.campaign.findById).toHaveBeenCalledWith('camp-1');
    expect(repos.contact.probeAgentQueues).toHaveBeenCalledWith('camp-1', ['u-agent'], expect.anything());
  });

  // Agent station BE-5: a pool campaign's reconnect is told the campaign's shared queue, but only
  // by a station that declared `caps=queue_pool` (AS18), a console's included.
  // FALSIFIED: with the attach's old mode gate put back (`campaignId && ownerMode`) the first reds;
  // with the capability gate dropped, the second.
  it('carries the campaign\'s shared `queue` on a pool campaign to a station that declared queue_pool, one probe for the campaign', async () => {
    repos.campaign.findById.mockResolvedValue({ id: 'camp-1', assignment_mode: 'pool', disposition_catalog: [], ...ALL_DAY });
    const later = new Date(Date.now() + 600_000);
    repos.contact.probeCampaignQueue.mockResolvedValue({ dueCount: 0, nextAt: later, hasNonCallback: false });
    expect((await ready(h, '&caps=queue_pool')).queue).toEqual({ due: false, reason: 'callbacks_later', next_due_at: later.toISOString() });
    expect(repos.contact.probeCampaignQueue).toHaveBeenCalledWith('camp-1', []);
    expect(repos.contact.probeAgentQueues).not.toHaveBeenCalled();
  });

  it('AS18: a station that did not declare queue_pool (an older console or app) gets no queue on a pool campaign, as before BE-5', async () => {
    repos.campaign.findById.mockResolvedValue({ id: 'camp-1', assignment_mode: 'pool', disposition_catalog: [], ...ALL_DAY });
    repos.contact.probeCampaignQueue.mockResolvedValue({ dueCount: 0, nextAt: new Date(), hasNonCallback: false });
    for (const query of ['', '&client=mobile&caps=inbound,floor_assist']) {
      h.sent.length = 0;
      expect('queue' in (await ready(h, query)), query).toBe(false);
    }
    expect(repos.contact.probeCampaignQueue).not.toHaveBeenCalled();
    // An owner-mode campaign's queue still reaches every station.
    h.sent.length = 0;
    repos.session.findById.mockResolvedValue({ ...SESSION, campaign_assignment_mode: 'strict' });
    repos.campaign.findById.mockResolvedValue({ id: 'camp-1', assignment_mode: 'strict', disposition_catalog: [], ...ALL_DAY });
    repos.contact.probeAgentQueues.mockResolvedValue({ agents: [{ agentUserId: 'u-agent', ownDue: true, ownNextAt: null, ownHasNonCallback: null }], pool: null });
    expect((await ready(h)).queue).toMatchObject({ due: true });
  });

  it('omits it on a soft-phone session, and when the read fails', async () => {
    repos.session.findById.mockResolvedValue({
      ...SESSION, kind: 'softphone', campaign_id: null, state: 'break', break_reason: null, campaign_assignment_mode: null,
    });
    expect('queue' in (await ready(h))).toBe(false);
    expect(repos.campaign.findById).not.toHaveBeenCalled();

    h.sent.length = 0;
    repos.session.findById.mockResolvedValue({ ...SESSION, campaign_assignment_mode: 'preferred' });
    repos.campaign.findById.mockRejectedValue(new Error('db down'));
    const frame = await ready(h);
    expect(frame.event).toBe('ready');
    expect('queue' in frame).toBe(false);
  });

  // The pacing leader forgets the last `queue` frame it sent this session once `ready` is out
  // (a frame it sent while this run read the queue is overwritten by `ready`, and a failed read
  // clears the station's queue), so its next tick tells the agent again.
  // FALSIFIED: with the publish removed (or moved before the `ready` send) the first case reds.
  describe('tells the pacing leader after `ready` (station_ready)', () => {
    let events: { event: PacingInvalidationEvent; readySent: boolean }[];
    let unsubscribe: () => void;
    beforeEach(() => {
      events = [];
      unsubscribe = getPacingInvalidationBus().subscribe((event) => {
        events.push({ event, readySent: h.sent.some((f) => f.event === 'ready') });
      });
    });
    afterEach(() => { unsubscribe(); });

    it('on an owner-mode campaign, after the `ready` frame, also when the queue read failed', async () => {
      repos.session.findById.mockResolvedValue({ ...SESSION, campaign_assignment_mode: 'preferred' });
      repos.campaign.findById.mockRejectedValue(new Error('db down'));
      await ready(h);
      expect(events).toEqual([
        { event: { type: 'station_ready', sessionId: 'sess-1', campaignId: 'camp-1' }, readySent: true },
      ]);
    });

    // A whole floor reconnecting after a deploy: an older build on a pool campaign is sent no
    // queue state (AS18), so its reconnect costs no campaign read and no pacing wake-up here (the
    // attach's own `agent_available` wakes pacing for it), as before BE-5. The session read's mode
    // decides, before any read.
    // FALSIFIED: with the attach's gate back to `campaignId` alone, the pool station without
    // queue_pool reads the campaign and publishes station_ready, and the first case reds.
    it('the three stations: pool without queue_pool neither reads nor publishes; pool with it and owner-mode do both', async () => {
      repos.campaign.findById.mockResolvedValue({ id: 'camp-1', assignment_mode: 'pool', disposition_catalog: [], ...ALL_DAY });
      repos.contact.probeCampaignQueue.mockResolvedValue({ dueCount: 1, nextAt: new Date(), hasNonCallback: null });
      for (const query of ['', '&client=mobile&caps=inbound,floor_assist']) {
        h.sent.length = 0;
        expect('queue' in (await ready(h, query)), query).toBe(false);
      }
      expect(repos.campaign.findById).not.toHaveBeenCalled();
      expect(events).toEqual([]);

      h.sent.length = 0;
      expect((await ready(h, '&client=mobile&caps=inbound,queue_pool')).queue).toMatchObject({ due: true });
      expect(repos.campaign.findById).toHaveBeenCalledTimes(1);
      expect(events).toEqual([
        { event: { type: 'station_ready', sessionId: 'sess-1', campaignId: 'camp-1' }, readySent: true },
      ]);

      events.length = 0;
      h.sent.length = 0;
      repos.session.findById.mockResolvedValue({ ...SESSION, campaign_assignment_mode: 'strict' });
      repos.campaign.findById.mockResolvedValue({ id: 'camp-1', assignment_mode: 'strict', disposition_catalog: [], ...ALL_DAY });
      repos.contact.probeAgentQueues.mockResolvedValue({ agents: [{ agentUserId: 'u-agent', ownDue: true, ownNextAt: null, ownHasNonCallback: null }], pool: null });
      expect((await ready(h, '&client=mobile&caps=inbound')).queue).toMatchObject({ due: true });
      expect(repos.campaign.findById).toHaveBeenCalledTimes(2);
      expect(events).toEqual([
        { event: { type: 'station_ready', sessionId: 'sess-1', campaignId: 'camp-1' }, readySent: true },
      ]);
    });

    it('on a pool campaign too (BE-5), never on a soft-phone session', async () => {
      repos.campaign.findById.mockResolvedValue({ id: 'camp-1', assignment_mode: 'pool', disposition_catalog: [], ...ALL_DAY });
      repos.contact.probeCampaignQueue.mockResolvedValue({ dueCount: 1, nextAt: new Date(), hasNonCallback: null });
      await ready(h, '&caps=queue_pool');
      expect(events).toEqual([
        { event: { type: 'station_ready', sessionId: 'sess-1', campaignId: 'camp-1' }, readySent: true },
      ]);
      events.length = 0;
      h.sent.length = 0;
      repos.session.findById.mockResolvedValue({
        ...SESSION, kind: 'softphone', campaign_id: null, state: 'break', break_reason: null, campaign_assignment_mode: null,
      });
      await ready(h);
      expect(events).toEqual([]);
    });
  });
});

describe('a reconnect mid-ring is told a hidden dial is ringing (late binding)', () => {
  // FALSIFIED: with `dial_activity` dropped from the frame the first case reds. Without it a
  // socket that drops while a hidden dial rings comes back to a screen that looks idle until
  // the next `dial_activity`, up to a whole ring later: the "is it stuck?" this exists for.
  it('carries the dialer\'s dial activity on `ready`', async () => {
    h.dialActivity.value = { ringing: true, unanswered_in_a_row: 2 };

    const frame = await ready(h);

    expect(frame.dial_activity).toEqual({ ringing: true, unanswered_in_a_row: 2 });
  });

  it('omits it when there is nothing to say, and beside a resumed attempt', async () => {
    expect('dial_activity' in await ready(h)).toBe(false);

    await h.app.close();
    h = await harness();
    h.activeAttempt.value = { attempt_id: 'att-1', bridged_at: null, state: 'ringing' };
    h.dialActivity.value = { ringing: true, unanswered_in_a_row: 2 };
    expect('dial_activity' in await ready(h)).toBe(false);
  });
});

describe('a reconnect on a predictive campaign is told the team\'s dial activity (ring first, AS21)', () => {
  // FALSIFIED: with `team_dial_activity` dropped from the frame the first case reds; with the mode
  // check dropped (sent on every campaign) the second reds.
  it('carries it on a predictive campaign, ringing or not: its presence says the calls ring for the team', async () => {
    repos.session.findById.mockResolvedValue({ ...SESSION, state: 'available', campaign_dialling_mode: 'predictive' });
    h.rehydrateAgent.mockResolvedValue('available');

    const frame = await ready(h);

    expect(frame.team_dial_activity).toEqual({ ringing: true });
    expect('dial_activity' in frame).toBe(false);
  });

  it('omits it on a power campaign and on a soft-phone session', async () => {
    repos.session.findById.mockResolvedValue({ ...SESSION, state: 'available', campaign_dialling_mode: 'power' });
    h.rehydrateAgent.mockResolvedValue('available');
    expect('team_dial_activity' in await ready(h)).toBe(false);

    await h.app.close();
    h = await harness();
    repos.session.findById.mockResolvedValue({
      ...SESSION, kind: 'softphone', campaign_id: null, state: 'break', break_reason: null,
      campaign_assignment_mode: null, campaign_dialling_mode: null,
    });
    h.rehydrateAgent.mockResolvedValue('break');
    expect('team_dial_activity' in await ready(h)).toBe(false);
  });
});

describe('a reconnect mid-ring is told the state the agent was last shown (late binding)', () => {
  // FALSIFIED: with `state: resumedState` restored the first case reds. The agent is `reserved`
  // server-side while a hidden dial rings, but was never told; `reserved` with no attempt made
  // the console show "Ringing — get ready" and the app "A call is coming through" for a call
  // that may never be answered.
  it('says `available` while only a hidden dial holds the agent', async () => {
    h.rehydrateAgent.mockResolvedValue('reserved');
    h.unannounced.value = true;
    h.dialActivity.value = { ringing: true, unanswered_in_a_row: 1 };

    const frame = await ready(h);

    expect(frame.state).toBe('available');
    expect(frame.active_attempt).toBeUndefined();
    expect(frame.dial_activity).toEqual({ ringing: true, unanswered_in_a_row: 1 });
  });

  it('says `reserved` for a call the agent was shown, and for any reservation that is not a hidden dial', async () => {
    h.rehydrateAgent.mockResolvedValue('reserved');
    h.activeAttempt.value = { attempt_id: 'att-1', bridged_at: null, state: 'ringing' };
    h.unannounced.value = true;
    expect((await ready(h)).state).toBe('reserved');

    await h.app.close();
    h = await harness();
    h.rehydrateAgent.mockResolvedValue('reserved');
    expect((await ready(h)).state).toBe('reserved');
  });
});

describe('a reconnect is told the session\'s open Need help (LF4, LF12, LF15)', () => {
  // FALSIFIED: with `help` dropped from the frame the first case reds; with the capability check
  // dropped, the phone case does; reading `help` from the attach's row again (the help read
  // removed), the cleared-before-the-read case does.
  const RAISED = new Date(Date.now() - 60_000);
  const OPEN = { raised_at: RAISED.toISOString(), call_id: 'call-1' };

  it('carries the open request the repository reads (its OPEN rule on the database clock): when it was raised and on which call', async () => {
    h.openHelp.mockResolvedValue(OPEN);
    expect((await ready(h)).help).toEqual(OPEN);
    expect(h.openHelp).toHaveBeenCalledWith({ id: 'sess-1', tenant_id: 't1', account_id: 'a1' });
  });

  it('omits it when the repository finds none open (never raised, answered, cleared or past its 15 minutes)', async () => {
    h.openHelp.mockResolvedValue(null);
    expect('help' in (await ready(h))).toBe(false);
  });

  it('reads it after the socket is registered, never from the attach\'s row: a request cleared before the read is not shown', async () => {
    // The attach's row still has it open (read before the clear); the repository, read after, does not.
    repos.session.findById.mockResolvedValue({ ...SESSION, help_raised_at: RAISED, help_answered_at: null, help_call_id: 'call-1' });
    h.openHelp.mockResolvedValue(null);
    expect('help' in (await ready(h))).toBe(false);
  });

  it('a request read as open, then cleared before ready went out: its help_cleared reaches the socket first, and ready says what was read (the client ignores a ready.help it has seen cleared)', async () => {
    h.openHelp.mockImplementation(async () => {
      // The clear lands while the read is in flight: its UPDATE committed after the read's snapshot,
      // its frame reaches the newly registered socket before `ready` does.
      h.send('sess-1', { event: 'help_cleared', raised_at: OPEN.raised_at, reason: 'cancelled' });
      return OPEN;
    });
    expect((await ready(h)).help).toEqual(OPEN);
    const events = h.sent.map((f) => f.event);
    expect(events.indexOf('help_cleared')).toBeLessThan(events.indexOf('ready'));
  });

  it('a failed read omits it, and ready is still sent', async () => {
    h.openHelp.mockRejectedValue(new Error('pool down'));
    const frame = await ready(h);
    expect(frame.event).toBe('ready');
    expect('help' in frame).toBe(false);
  });

  it('not to a phone that cannot receive the floor assist frames (which are what end it): not even read', async () => {
    h.openHelp.mockResolvedValue(OPEN);
    const ws = await h.app.injectWS('/api/v1/agency/station/sess-1?token=tok&client=mobile&caps=inbound');
    await vi.waitFor(() => expect(h.sent.some((f) => f.event === 'ready')).toBe(true));
    ws.terminate();
    expect('help' in h.sent.find((f) => f.event === 'ready')).toBe(false);
    expect(h.openHelp).not.toHaveBeenCalled();
  });
});
