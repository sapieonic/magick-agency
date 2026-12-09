import { describe, it, expect } from 'vitest';
import {
  INITIAL_STATION_STATE,
  stationReducer,
  type StationAction,
  type StationState,
} from '../../utils/agencyStationReducer';
import type { WrapupAnchor } from '../../utils/agencyWrapup';
import type {
  AgencyDialActivity,
  AgencyReservedAttempt,
  AgencyStationReadyFrame,
  AgencyStationReleasedFrame,
} from '../../types/agency';

/**
 * The station's transitions, without a socket. Each frame is one transition, and
 * the groups of fields it moves together are what these pin — the hook-level
 * tests (`useAgencyStation.test.ts`) still drive the same rules through real
 * frames on a fake socket.
 */

const ATTEMPT: AgencyReservedAttempt = {
  attempt_id: 'att-1',
  campaign_id: 'camp-1',
  campaign_name: 'Renewals',
  contact_id: 'c-1',
  phone_e164: '+919876543210',
  caller_id: '+911234567890',
  attempt_number: 1,
  context: {},
  prior_attempts: [],
};
const NEXT: AgencyReservedAttempt = { ...ATTEMPT, attempt_id: 'att-2', contact_id: 'c-2' };

const RELEASED: AgencyStationReleasedFrame = {
  event: 'released',
  attempt_id: 'att-1',
  reason: 'completed',
  requires_disposition: true,
  message: 'Call ended.',
};

const ANCHOR: WrapupAnchor = {
  attemptId: 'att-1',
  deadlineMs: 1_000_000,
  totalMs: 30_000,
  requiresDisposition: true,
  heldReason: null,
  autoReturn: true,
  redialRemaining: null,
};

const run = (actions: StationAction[], from: StationState = INITIAL_STATION_STATE) =>
  actions.reduce(stationReducer, from);

/** On a bridged call. */
const onCall = () =>
  run([
    { type: 'reserved', attempt: ATTEMPT },
    { type: 'bridged', attemptId: 'att-1', bridgedAt: '2026-08-11T10:00:04.000Z' },
    { type: 'agent_state', frame: { event: 'agent_state', state: 'on_call', since: 'S1' } },
  ]);

/** In a wrap-up that requires a disposition, panel retained. */
const inWrapup = () =>
  run(
    [
      { type: 'released', frame: RELEASED, at: 500, retain: ATTEMPT },
      { type: 'agent_state', frame: { event: 'agent_state', state: 'wrapup', since: 'S2' } },
      { type: 'wrapup', anchor: ANCHOR },
    ],
    onCall(),
  );

function ready(overrides: Partial<AgencyStationReadyFrame> = {}): AgencyStationReadyFrame {
  return { event: 'ready', session_id: 'sess-1', state: 'available', ...overrides };
}

describe('stationReducer — the groups move together', () => {
  it('reserved replaces the panel and clears everything about the last call', () => {
    const s = run([{ type: 'reserved', attempt: NEXT }], {
      ...inWrapup(),
      missedRelease: { attempt_id: 'old', reason: 'completed', requires_disposition: false, message: 'x', ended_at: '2026-08-11T10:00:00.000Z' },
    });
    expect(s.live).toEqual({ attempt: NEXT, bridgedAt: null });
    expect(s.retainedAttempt).toBeNull();
    expect(s.wrapup).toBeNull();
    expect(s.release).toBeNull();
    expect(s.releasedAt).toBeNull();
    expect(s.missedRelease).toBeNull();
  });

  it('bridged opens the call only for the attempt that is live', () => {
    const ringing = run([{ type: 'reserved', attempt: ATTEMPT }]);
    const other = stationReducer(ringing, { type: 'bridged', attemptId: 'att-9', bridgedAt: 'B' });
    // Not merely equal: the same object, so a stray frame costs no render.
    expect(other).toBe(ringing);
    expect(stationReducer(ringing, { type: 'bridged', attemptId: 'att-1', bridgedAt: 'B' }).live?.bridgedAt).toBe('B');
  });

  it('released clears live, stamps the release, and retains the panel when owed a disposition', () => {
    const s = run([{ type: 'released', frame: RELEASED, at: 500, retain: ATTEMPT }], onCall());
    expect(s.live).toBeNull();
    expect(s.release).toBe(RELEASED);
    expect(s.releasedAt).toBe(500);
    expect(s.retainedAttempt).toBe(ATTEMPT);
  });

  it('released retains nothing when no disposition is owed, or the retained attempt is another', () => {
    const none = run(
      [{ type: 'released', frame: { ...RELEASED, requires_disposition: false }, at: 1, retain: ATTEMPT }],
      onCall(),
    );
    expect(none.retainedAttempt).toBeNull();
    const mismatched = run([{ type: 'released', frame: RELEASED, at: 1, retain: NEXT }], onCall());
    expect(mismatched.retainedAttempt).toBeNull();
  });
});

describe('stationReducer — a wrap-up for another attempt (wrap-up redial)', () => {
  it('keeps the retained panel when the wrap-up is for the same attempt', () => {
    expect(inWrapup().retainedAttempt).toBe(ATTEMPT);
  });

  /**
   * A redial that fails before it connects opens a wrap-up on the NEW attempt. A
   * panel still retained for the redialed one would win `currentAttemptId` and the
   * outcome would be saved against a call the server already closed.
   */
  it('drops a retained panel for a different attempt, so the outcome goes to the anchor’s', () => {
    const s = stationReducer(inWrapup(), {
      type: 'wrapup',
      anchor: { ...ANCHOR, attemptId: 'att-2', redialRemaining: 1 },
    });
    expect(s.retainedAttempt).toBeNull();
    expect(s.wrapup?.attemptId).toBe('att-2');
    expect(s.wrapup?.redialRemaining).toBe(1);
  });

  it('carries attempt.redial through reserved and ready unchanged', () => {
    const redial = { of_attempt_id: 'att-1', number: 1, remaining: 1 };
    const reserved = run([{ type: 'reserved', attempt: { ...NEXT, redial } }]);
    expect(reserved.live?.attempt.redial).toEqual(redial);

    const restored = stationReducer(INITIAL_STATION_STATE, {
      type: 'ready',
      frame: ready({
        state: 'on_call',
        active_attempt: { ...NEXT, redial, bridged_at: '2026-08-11T10:00:04.000Z', state: 'bridged' },
      }),
      wrapup: null,
    });
    expect(restored.live?.attempt.redial).toEqual(redial);
    expect(restored.live?.bridgedAt).toBe('2026-08-11T10:00:04.000Z');
  });
});

describe('stationReducer — agent_state is the authority for wrap-up ending', () => {
  it('leaving wrap-up clears the anchor, the retained panel and the release', () => {
    const s = run(
      [{ type: 'agent_state', frame: { event: 'agent_state', state: 'available', since: 'S3' } }],
      inWrapup(),
    );
    expect(s.agentState).toBe('available');
    expect(s.agentStateSince).toBe('S3');
    expect(s.wrapup).toBeNull();
    expect(s.retainedAttempt).toBeNull();
    // A wrap-up happened, so its release copy has already been shown.
    expect(s.release).toBeNull();
    expect(s.releasedAt).toBeNull();
  });

  it('keeps a release no wrap-up ever explained (on_call → available)', () => {
    const released = run([{ type: 'released', frame: RELEASED, at: 7, retain: ATTEMPT }], onCall());
    const s = run(
      [{ type: 'agent_state', frame: { event: 'agent_state', state: 'available', since: 'S3' } }],
      released,
    );
    expect(s.release).toBe(RELEASED);
    expect(s.releasedAt).toBe(7);
    expect(s.retainedAttempt).toBeNull();
  });

  it('reads "the state before this frame" from the state as of the last action, mid-batch', () => {
    // released → agent_state{wrapup} → agent_state{available}, all before any
    // render: the second agent_state must see `wrapup` as the previous state.
    const s = run(
      [
        { type: 'released', frame: RELEASED, at: 1, retain: ATTEMPT },
        { type: 'agent_state', frame: { event: 'agent_state', state: 'wrapup', since: 'S2' } },
        { type: 'agent_state', frame: { event: 'agent_state', state: 'available', since: 'S3' } },
      ],
      onCall(),
    );
    expect(s.release).toBeNull();
  });
});

describe('stationReducer — ready is a snapshot, not a set of additions', () => {
  it('clears a live attempt the API no longer holds', () => {
    const s = stationReducer(onCall(), { type: 'ready', frame: ready(), wrapup: null });
    expect(s.live).toBeNull();
    expect(s.agentState).toBe('available');
  });

  it('rehydrates a live attempt with its bridged_at', () => {
    const s = stationReducer(INITIAL_STATION_STATE, {
      type: 'ready',
      frame: ready({ state: 'on_call', active_attempt: { ...ATTEMPT, bridged_at: 'B', state: 'bridged' } }),
      wrapup: null,
    });
    expect(s.live?.bridgedAt).toBe('B');
    expect(s.live?.attempt.attempt_id).toBe('att-1');
  });

  it('a wrap-up that lapsed while away closes the pad’s routes, and its release goes', () => {
    const s = stationReducer(inWrapup(), { type: 'ready', frame: ready(), wrapup: null });
    expect(s.wrapup).toBeNull();
    expect(s.retainedAttempt).toBeNull();
    expect(s.release).toBeNull();
  });

  it('keeps an unexplained release across a reconnect in the idle window', () => {
    const released = run(
      [
        { type: 'released', frame: RELEASED, at: 7, retain: ATTEMPT },
        { type: 'agent_state', frame: { event: 'agent_state', state: 'available', since: 'S3' } },
      ],
      onCall(),
    );
    const s = stationReducer(released, { type: 'ready', frame: ready(), wrapup: null });
    expect(s.release).toBe(RELEASED);
  });

  it('in wrap-up: takes the API’s anchor, and drops a panel for a different attempt', () => {
    const otherAnchor: WrapupAnchor = { ...ANCHOR, attemptId: 'att-2' };
    const s = stationReducer(inWrapup(), {
      type: 'ready',
      frame: ready({
        state: 'wrapup',
        active_wrapup: {
          attempt_id: 'att-2',
          ends_at: null,
          requires_disposition: true,
          disposition_submitted: false,
          auto_return: true,
        },
      }),
      wrapup: otherAnchor,
    });
    expect(s.wrapup).toBe(otherAnchor);
    expect(s.retainedAttempt).toBeNull();
  });

  it('in wrap-up with no active_wrapup (another replica): keeps the anchor it holds', () => {
    const before = inWrapup();
    const s = stationReducer(before, { type: 'ready', frame: ready({ state: 'wrapup' }), wrapup: null });
    expect(s.wrapup).toBe(before.wrapup);
    expect(s.retainedAttempt).toBe(before.retainedAttempt);
  });

  it('assigns the missed release unconditionally — absence says there is none', () => {
    const withMissed = stationReducer(INITIAL_STATION_STATE, {
      type: 'ready',
      frame: ready({
        missed_release: { attempt_id: 'att-1', reason: 'completed', requires_disposition: false, message: 'x', ended_at: '2026-08-11T10:00:00.000Z' },
      }),
      wrapup: null,
    });
    expect(withMissed.missedRelease?.attempt_id).toBe('att-1');
    const cleared = stationReducer(withMissed, { type: 'ready', frame: ready(), wrapup: null });
    expect(cleared.missedRelease).toBeNull();
  });
});

describe('stationReducer — the break queue is one statement', () => {
  it('moves the counter on every statement, including the ones that say it is empty', () => {
    const queued = stationReducer(INITIAL_STATION_STATE, {
      type: 'agent_state',
      frame: { event: 'agent_state', state: 'on_call', since: 'S1', pending_state: 'break', pending_break_reason: 'lunch' },
    });
    expect(queued.pendingBreakCode).toBe('lunch');
    expect(queued.pendingBreakStatements).toBe(1);

    const emptied = stationReducer(queued, {
      type: 'agent_state',
      frame: { event: 'agent_state', state: 'on_call', since: 'S1' },
    });
    expect(emptied.pendingBreakCode).toBeNull();
    expect(emptied.pendingBreakStatements).toBe(2);

    // `ready` states it too, and an empty queue on an already-empty pill still
    // moves the counter — absence is the signal.
    const restated = stationReducer(emptied, { type: 'ready', frame: ready(), wrapup: null });
    expect(restated.pendingBreakStatements).toBe(3);
  });
});

describe('stationReducer — an unchanged value costs no render', () => {
  it.each<StationAction>([
    { type: 'connection', connection: 'idle' },
    { type: 'missed_pings', count: 0 },
    { type: 'pong', offsetMs: null },
    { type: 'pong', offsetMs: 0 },
    { type: 'campaign_state', dialing: true },
  ])('returns the same state for %o', (action) => {
    expect(stationReducer(INITIAL_STATION_STATE, action)).toBe(INITIAL_STATION_STATE);
  });

  it('a pong clears the misses and moves the offset only when it carried a sample', () => {
    const missing = stationReducer(INITIAL_STATION_STATE, { type: 'missed_pings', count: 2 });
    const noSample = stationReducer(missing, { type: 'pong', offsetMs: null });
    expect(noSample.missedPings).toBe(0);
    expect(noSample.clockOffsetMs).toBe(0);
    expect(stationReducer(missing, { type: 'pong', offsetMs: -10_000 }).clockOffsetMs).toBe(-10_000);
  });
});

describe('stationReducer — dial activity (late binding)', () => {
  const ringing = { ringing: true, unanswered_in_a_row: 2 };

  it('starts null, and a dial_activity frame states it', () => {
    expect(INITIAL_STATION_STATE.dialActivity).toBeNull();
    const state = run([{ type: 'dial_activity', activity: ringing }]);
    expect(state.dialActivity).toEqual(ringing);
  });

  it('a restated activity costs no render', () => {
    const state = run([{ type: 'dial_activity', activity: ringing }]);
    expect(stationReducer(state, { type: 'dial_activity', activity: { ...ringing } })).toBe(state);
  });

  it('any reserved clears it: the server reset its count and says nothing more', () => {
    const state = run([
      { type: 'dial_activity', activity: ringing },
      { type: 'reserved', attempt: ATTEMPT },
    ]);
    expect(state.dialActivity).toBeNull();
  });

  it('ready is a snapshot: present is taken, absent clears', () => {
    const held = run([{ type: 'dial_activity', activity: ringing }]);
    const withActivity = stationReducer(held, {
      type: 'ready',
      frame: ready({ dial_activity: { ringing: false, unanswered_in_a_row: 3 } }),
      wrapup: null,
    });
    expect(withActivity.dialActivity).toEqual({ ringing: false, unanswered_in_a_row: 3 });
    const without = stationReducer(held, { type: 'ready', frame: ready(), wrapup: null });
    expect(without.dialActivity).toBeNull();
  });

  it('ready with a malformed dial_activity reads it as absent, as the frame handler does', () => {
    const held = run([{ type: 'dial_activity', activity: ringing }]);
    for (const bad of [
      { ringing: 'yes', unanswered_in_a_row: 2 },
      { ringing: true, unanswered_in_a_row: -1 },
      { ringing: true, unanswered_in_a_row: 1.5 },
      { ringing: true },
    ]) {
      const state = stationReducer(held, {
        type: 'ready',
        frame: ready({ dial_activity: bad as unknown as AgencyDialActivity }),
        wrapup: null,
      });
      expect(state.dialActivity).toBeNull();
    }
  });

  it('ready with an active attempt clears it, whatever else it carries', () => {
    const held = run([{ type: 'dial_activity', activity: ringing }]);
    const state = stationReducer(held, {
      type: 'ready',
      frame: ready({ state: 'reserved', active_attempt: { ...ATTEMPT, bridged_at: null, state: 'ringing' }, dial_activity: ringing }),
      wrapup: null,
    });
    expect(state.dialActivity).toBeNull();
  });
});

describe('the station screen\'s two client-side facts (spec 02c, 09)', () => {
  it('keeps the campaign_state reason beside dialing, and clears it with a frame that has none', () => {
    const paused = stationReducer(INITIAL_STATION_STATE, { type: 'campaign_state', dialing: false, reason: 'paused_by_supervisor' });
    expect(paused.dialing).toBe(false);
    expect(paused.campaignReason).toBe('paused_by_supervisor');
    expect(stationReducer(paused, { type: 'campaign_state', dialing: true }).campaignReason).toBeNull();
  });

  it('a campaign_state naming predictive sets the team value to not ringing outright; power clears it; none keeps it (AS21)', () => {
    const ringing = { ...INITIAL_STATION_STATE, teamDialActivity: { ringing: true } };
    const resumed = stationReducer(ringing, { type: 'campaign_state', dialing: true, diallingMode: 'predictive' });
    expect(resumed.teamDialActivity).toEqual({ ringing: false });
    const quiet = stationReducer(resumed, { type: 'campaign_state', dialing: true, diallingMode: 'predictive' });
    expect(quiet.teamDialActivity).toBe(resumed.teamDialActivity);
    expect(stationReducer(INITIAL_STATION_STATE, { type: 'campaign_state', dialing: true, diallingMode: 'predictive' }).teamDialActivity)
      .toEqual({ ringing: false });
    expect(stationReducer(ringing, { type: 'campaign_state', dialing: true, diallingMode: 'power' }).teamDialActivity).toBeNull();
    expect(stationReducer(ringing, { type: 'campaign_state', dialing: true }).teamDialActivity).toEqual({ ringing: true });
  });

  it('holds the next retry while reconnecting, and drops it on any other connection state', () => {
    const reconnecting = stationReducer(INITIAL_STATION_STATE, { type: 'connection', connection: 'reconnecting' });
    const scheduled = stationReducer(reconnecting, { type: 'retry_scheduled', at: 12_345 });
    expect(scheduled.nextRetryAt).toBe(12_345);
    // A second `reconnecting` (the retry's own connect) keeps the countdown's target.
    expect(stationReducer(scheduled, { type: 'connection', connection: 'reconnecting' }).nextRetryAt).toBe(12_345);
    expect(stationReducer(scheduled, { type: 'connection', connection: 'open' }).nextRetryAt).toBeNull();
    expect(stationReducer(scheduled, { type: 'connection', connection: 'disconnected' }).nextRetryAt).toBeNull();
  });
});
