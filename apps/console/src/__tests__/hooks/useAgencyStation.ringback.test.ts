import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({ mintStationToken: vi.fn() }));
vi.mock('../../api/agency', () => ({ mintStationToken: mocks.mintStationToken }));

import { useAgencyStation } from '../../hooks/useAgencyStation';
import { CueDispatcher, GET_READY_HOLD_MS, type CueTimer } from '../../utils/agencyCues';
import { RINGBACK_AFTER_RESERVED_MS, StationRingback } from '../../utils/agencyRingback';
import { RINGBACK_CYCLE_MS } from '../../utils/softphone/ringback';
import { FakeSocket, latestSocket as latest } from '../helpers/fakeSocket';
import { inboundCall } from '../helpers/inbound';
import { manualCall } from '../helpers/softphone';
import type { AgencySessionBootstrap, AgencyReservedAttempt } from '../../types/agency';

/**
 * The station's ringback (AS25) driven through the station hook's frame handlers, beside the
 * real cue dispatcher: one log of what both sinks were asked, in order, so "the ring stops before
 * connect plays" is the order of two entries. The frames are the server's own sequences:
 *  - late binding: `dial_activity{ringing}` → `reserved` → `bridged` (ms apart) or
 *    `dial_activity{!ringing}`;
 *  - early binding: `reserved` → (seconds) → `bridged` or `released`;
 *  - predictive: `ready` with `team_dial_activity`, `team_dial_activity`, `campaign_state` naming
 *    the mode.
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

const BOOTSTRAP: AgencySessionBootstrap = {
  session_id: 'sess-1',
  campaign_id: 'camp-1',
  campaign_name: 'Renewals',
  agent_user_id: 'u-1',
  state: 'offline',
  campaign_status: 'running',
  station_ws_url: '/proxy/agency/station/sess-1?token=t1',
  disposition_catalog: [],
  wrapup_seconds: 0,
  wrapup_auto_return: true,
  record_calls: false,
  break_reasons: [],
  context_display: {},
  intervals: {
    heartbeat_ms: 10_000,
    heartbeat_grace_ms: 30_000,
    reservation_lease_ms: 10_000,
    countdown_ms: 3000,
  },
};

/** The cue hold and the ring's cycle and delay, moved by hand (the socket keeps real timers). */
class ManualTimer implements CueTimer {
  private now = 0;
  private seq = 0;
  private readonly due = new Map<number, { at: number; fn: () => void }>();
  set = (fn: () => void, ms: number): unknown => {
    const id = ++this.seq;
    this.due.set(id, { at: this.now + ms, fn });
    return id;
  };
  clear = (handle: unknown): void => {
    this.due.delete(handle as number);
  };
  advance(ms: number): void {
    const until = this.now + ms;
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | null = null;
      for (const entry of this.due) if (entry[1].at <= until && (!next || entry[1].at < next[1].at)) next = entry;
      if (!next) break;
      this.due.delete(next[0]);
      this.now = next[1].at;
      next[1].fn();
    }
    this.now = until;
  }
}

const dial = (ringing: boolean, n = 0, campaignId = 'camp-1') => ({
  event: 'dial_activity',
  campaign_id: campaignId,
  ringing,
  unanswered_in_a_row: n,
});

describe('useAgencyStation — the ringback (AS25)', () => {
  let calls: string[];
  let timer: ManualTimer;
  let tones: boolean;
  let ringback: StationRingback;
  let cues: CueDispatcher;
  /** Set only while a frame or close handler runs: what it stops, it stopped in its own task. */
  let handling: boolean;
  let stopsInHandler: number;

  beforeEach(() => {
    handling = false;
    stopsInHandler = 0;
    FakeSocket.instances = [];
    mocks.mintStationToken.mockReset();
    vi.stubGlobal('WebSocket', FakeSocket as unknown as typeof WebSocket);
    calls = [];
    timer = new ManualTimer();
    tones = true;
    ringback = new StationRingback({
      sink: {
        audible: () => true,
        ring: () => calls.push('ring'),
        stop: () => {
          calls.push('stop');
          if (handling) stopsInHandler += 1;
        },
      },
      volume: () => 100,
      campaignTones: () => tones,
      timer,
    });
    cues = new CueDispatcher({
      sink: { audible: () => true, play: (cue) => calls.push(`cue:${cue}`) },
      volume: () => 100,
      escalated: () => false,
      campaignTones: () => tones,
      now: () => 0,
      log: () => undefined,
      timer,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function mounted(ready: Record<string, unknown> = {}) {
    const view = renderHook(() => useAgencyStation(BOOTSTRAP, { cues, ringback }));
    await waitFor(() => expect(FakeSocket.instances.length).toBe(1));
    act(() => latest().open());
    await waitFor(() => expect(view.result.current.connection).toBe('open'));
    act(() => latest().emit({ event: 'ready', session_id: 'sess-1', state: 'available', ...ready }));
    return view;
  }

  const emit = (frame: unknown) => act(() => latest().emit(frame));
  /**
   * Runs `fn` (a frame or a close) inside `act`, marking the handler's own task. React's effects,
   * the backstop among them, run after `fn` returns, so a stop they make is not counted.
   */
  const inHandler = (fn: () => void) => act(() => {
    handling = true;
    try {
      fn();
    } finally {
      handling = false;
    }
  });

  it('late binding: rings while the hidden dial rings, and stops when it ends unanswered', async () => {
    await mounted();
    emit(dial(true));
    expect(calls).toEqual(['ring']);
    emit(dial(true));
    expect(calls).toEqual(['ring']);
    emit(dial(false, 1));
    expect(calls).toEqual(['ring', 'stop']);
  });

  it('late binding answered: reserved stops the ring, the knocks are cancelled, connect alone', async () => {
    await mounted();
    emit(dial(true));
    emit({ event: 'reserved', attempt: ATTEMPT });
    emit({ event: 'bridged', attempt_id: 'att-1', bridged_at: '2026-12-19T10:00:00.000Z' });
    act(() => timer.advance(RINGBACK_AFTER_RESERVED_MS + RINGBACK_CYCLE_MS));
    expect(calls).toEqual(['ring', 'stop', 'cue:connect']);
  });

  it('early binding: knock-knock-knock, then ring, then bridged stops the ring BEFORE connect', async () => {
    await mounted();
    emit({ event: 'reserved', attempt: ATTEMPT });
    act(() => timer.advance(GET_READY_HOLD_MS));
    expect(calls).toEqual(['cue:get_ready']);
    act(() => timer.advance(RINGBACK_AFTER_RESERVED_MS - GET_READY_HOLD_MS));
    expect(calls).toEqual(['cue:get_ready', 'ring']);
    emit({ event: 'bridged', attempt_id: 'att-1', bridged_at: '2026-12-19T10:00:05.000Z' });
    expect(calls).toEqual(['cue:get_ready', 'ring', 'stop', 'cue:connect']);
  });

  it('early binding: a bridged inside the hold cancels the knocks and the ring', async () => {
    await mounted();
    emit({ event: 'reserved', attempt: ATTEMPT });
    act(() => timer.advance(GET_READY_HOLD_MS - 50));
    emit({ event: 'bridged', attempt_id: 'att-1', bridged_at: '2026-12-19T10:00:00.000Z' });
    act(() => timer.advance(RINGBACK_AFTER_RESERVED_MS + RINGBACK_CYCLE_MS));
    expect(calls).toEqual(['cue:connect']);
  });

  it('early binding unanswered: released stops the ring', async () => {
    await mounted();
    emit({ event: 'reserved', attempt: ATTEMPT });
    act(() => timer.advance(RINGBACK_AFTER_RESERVED_MS));
    emit({
      event: 'released',
      attempt_id: 'att-1',
      reason: 'no_answer',
      requires_disposition: false,
    });
    expect(calls).toEqual(['cue:get_ready', 'ring', 'stop']);
  });

  it('a stale released for another attempt does not stop the ring', async () => {
    await mounted();
    emit({ event: 'reserved', attempt: ATTEMPT });
    act(() => timer.advance(RINGBACK_AFTER_RESERVED_MS));
    emit({ event: 'released', attempt_id: 'att-old', reason: 'no_answer', requires_disposition: false });
    expect(calls).toEqual(['cue:get_ready', 'ring']);
  });

  it('a late-binding station: once a dial_activity was seen, a reserved never announced arms no ring', async () => {
    await mounted();
    emit(dial(true));
    emit(dial(false, 1));
    // The next dial was answered before the server announced it: `reserved`, and `bridged` late.
    emit({ event: 'reserved', attempt: ATTEMPT });
    act(() => timer.advance(RINGBACK_AFTER_RESERVED_MS + RINGBACK_CYCLE_MS));
    emit({ event: 'bridged', attempt_id: 'att-1', bridged_at: '2026-12-19T10:00:02.000Z' });
    expect(calls).toEqual(['ring', 'stop', 'cue:get_ready', 'cue:connect']);
  });

  /**
   * A wrap-up redial, in the server's order: `agent_state{wrapup}` → `reserved` → `bridged` →
   * `released`, with no `agent_state` for `reserved` or `on_call` (the dial path sends none), so
   * the stated state stays `wrapup` all through. The `reserved` commit itself re-runs the backstop
   * (a live attempt appears) while the stated state is `wrapup`.
   */
  it('a wrap-up redial rings after its knocks under a stated wrap-up, and stops before connect', async () => {
    const view = await mounted();
    emit({ event: 'agent_state', state: 'wrapup', since: '2026-12-19T10:00:00.000Z' });
    emit({ event: 'reserved', attempt: { ...ATTEMPT, attempt_id: 'att-2' } });
    expect(view.result.current.agentState).toBe('wrapup');
    act(() => timer.advance(RINGBACK_AFTER_RESERVED_MS));
    expect(calls).toEqual(['cue:get_ready', 'ring']);
    emit({ event: 'bridged', attempt_id: 'att-2', bridged_at: '2026-12-19T10:00:06.000Z' });
    expect(calls).toEqual(['cue:get_ready', 'ring', 'stop', 'cue:connect']);
    emit({ event: 'released', attempt_id: 'att-2', reason: 'remote_hangup', requires_disposition: true });
    expect(calls).toEqual(['cue:get_ready', 'ring', 'stop', 'cue:connect', 'cue:disconnect']);
  });

  it('a wrap-up redial’s ring survives the backstop re-running mid-ring, until bridged', async () => {
    const view = await mounted();
    emit({ event: 'agent_state', state: 'wrapup', since: '2026-12-19T10:00:00.000Z' });
    emit({ event: 'reserved', attempt: { ...ATTEMPT, attempt_id: 'att-2' } });
    act(() => timer.advance(RINGBACK_AFTER_RESERVED_MS));
    expect(calls).toEqual(['cue:get_ready', 'ring']);
    // The agent queues a break mid-ring: the server answers with an `agent_state` carrying its own
    // state (`reserved`) and the queue (`/sessions/:id/break`), which moves the stated state and
    // re-runs the backstop.
    emit({ event: 'agent_state', state: 'reserved', since: '2026-12-19T10:00:01.000Z', pending_state: 'break', pending_break_reason: 'lunch' });
    expect(view.result.current.agentState).toBe('reserved');
    // The wrap-up manager restates `wrapup` (with the queue) only when a wrap-up opens; were one
    // to arrive mid-ring it would re-run the backstop under `wrapup` and reach the in-task path.
    emit({ event: 'agent_state', state: 'wrapup', since: '2026-12-19T10:00:02.000Z', pending_state: 'break', pending_break_reason: 'lunch' });
    expect(view.result.current.agentState).toBe('wrapup');
    act(() => timer.advance(RINGBACK_CYCLE_MS));
    expect(calls).toEqual(['cue:get_ready', 'ring', 'ring']);
    emit({ event: 'bridged', attempt_id: 'att-2', bridged_at: '2026-12-19T10:00:06.000Z' });
    expect(calls).toEqual(['cue:get_ready', 'ring', 'ring', 'stop', 'cue:connect']);
  });

  it('no ring starts while an inbound call is on the line', async () => {
    await mounted();
    emit({ event: 'inbound_call', call: inboundCall() });
    emit(dial(true));
    expect(calls).toEqual(['cue:inbound_ring']);
    emit({ event: 'inbound_call', call: inboundCall({ state: 'ended', ended_at: '2026-11-09T10:05:00.000Z', settled_at: '2026-11-09T10:05:00.000Z' }) });
    emit(dial(true));
    expect(calls).toEqual(['cue:inbound_ring', 'ring']);
  });

  it('no ring starts while a soft-phone call is live; after a ready, its restatement stops one', async () => {
    await mounted();
    const live = manualCall({ session_id: 'sess-1' });
    emit({ event: 'manual_call', call: live });
    emit(dial(true));
    expect(calls).toEqual([]);
    // A reconnect: `ready` forgets the call (one settled while away is never restated), and the
    // server restates a live one right behind it, which stops what `ready` let ring.
    emit({ event: 'ready', session_id: 'sess-1', state: 'available', dial_activity: { ringing: true, unanswered_in_a_row: 0 } });
    emit({ event: 'manual_call', call: live });
    expect(calls).toEqual(['ring', 'stop']);
    emit(dial(true));
    expect(calls).toEqual(['ring', 'stop']);
  });

  it('a rehydrate never rings: ready with an active attempt, ringing or bridged', async () => {
    await mounted({
      active_attempt: { ...ATTEMPT, bridged_at: null },
      dial_activity: { ringing: true, unanswered_in_a_row: 0 },
    });
    act(() => timer.advance(RINGBACK_AFTER_RESERVED_MS + RINGBACK_CYCLE_MS));
    expect(calls).toEqual([]);
  });

  it('a reconnect onto an attempt stops a ring that was sounding', async () => {
    await mounted();
    emit({ event: 'reserved', attempt: ATTEMPT });
    act(() => timer.advance(RINGBACK_AFTER_RESERVED_MS));
    emit({ event: 'ready', session_id: 'sess-1', state: 'available', active_attempt: { ...ATTEMPT, bridged_at: '2026-12-19T10:00:00.000Z' } });
    expect(calls).toEqual(['cue:get_ready', 'ring', 'stop']);
  });

  it('ready restating a hidden dial ringing now rings, once', async () => {
    await mounted({ dial_activity: { ringing: true, unanswered_in_a_row: 2 } });
    expect(calls).toEqual(['ring']);
  });

  it('predictive never rings: ready with team_dial_activity', async () => {
    await mounted({ team_dial_activity: { ringing: true }, dial_activity: { ringing: true, unanswered_in_a_row: 0 } });
    emit(dial(true));
    emit({ event: 'reserved', attempt: ATTEMPT });
    act(() => timer.advance(RINGBACK_AFTER_RESERVED_MS + RINGBACK_CYCLE_MS));
    expect(calls).toEqual(['cue:get_ready']);
  });

  it('predictive: a team_dial_activity or a campaign_state naming it stops a ring; power lets it ring again', async () => {
    await mounted();
    emit(dial(true));
    emit({ event: 'team_dial_activity', campaign_id: 'camp-1', ringing: true });
    expect(calls).toEqual(['ring', 'stop']);
    emit({ event: 'campaign_state', status: 'running', reason: 'resumed', dialing: true, message: '', dialling_mode: 'power' });
    emit(dial(true));
    expect(calls).toEqual(['ring', 'stop', 'ring']);
    emit({ event: 'campaign_state', status: 'running', reason: 'resumed', dialing: true, message: '', dialling_mode: 'predictive' });
    expect(calls).toEqual(['ring', 'stop', 'ring', 'stop']);
  });

  it('call tones off on the campaign (AS24): silent', async () => {
    tones = false;
    await mounted();
    emit(dial(true));
    emit({ event: 'reserved', attempt: ATTEMPT });
    act(() => timer.advance(RINGBACK_AFTER_RESERVED_MS + RINGBACK_CYCLE_MS));
    expect(calls).toEqual([]);
  });

  it('drops another campaign’s dial', async () => {
    await mounted();
    emit(dial(true, 0, 'camp-other'));
    expect(calls).toEqual([]);
  });

  it('stops when the dial ends ahead of a queued break, the campaign stops dialling, or the socket goes', async () => {
    await mounted();
    emit(dial(true));
    // A break queued mid-ring, in the server's order: the hidden dial ends, then the break applies.
    emit(dial(false, 1));
    emit({ event: 'agent_state', state: 'break', since: '2026-12-19T10:00:00.000Z' });
    expect(calls).toEqual(['ring', 'stop']);

    emit({ event: 'agent_state', state: 'available', since: '2026-12-19T10:01:00.000Z' });
    emit(dial(true));
    emit({ event: 'campaign_state', status: 'paused', reason: 'paused', dialing: false, message: '' });
    expect(calls).toEqual(['ring', 'stop', 'ring', 'stop']);

    emit({ event: 'campaign_state', status: 'running', reason: 'resumed', dialing: true, message: '' });
    emit(dial(true));
    act(() => latest().serverClose(1006));
    expect(calls).toEqual(['ring', 'stop', 'ring', 'stop', 'ring', 'stop']);
  });

  /**
   * Defensive: the dial path sends no `agent_state` while a hidden dial rings (it stays quiet
   * until the dial resolves). Should one ever say the agent left the pool, the ring stops in the
   * frame's own task.
   */
  it('an agent_state leaving the pool stops a hidden dial’s ring in the frame’s own task, not in the backstop', async () => {
    await mounted();
    emit(dial(true));
    inHandler(() => latest().emit({ event: 'agent_state', state: 'break', since: '2026-12-19T10:00:00.000Z' }));
    expect(calls).toEqual(['ring', 'stop']);
    expect(stopsInHandler).toBe(1);
  });

  it('the socket’s close stops the ring in the close handler, not in the backstop effect', async () => {
    await mounted();
    emit(dial(true));
    inHandler(() => latest().serverClose(1006));
    expect(calls).toEqual(['ring', 'stop']);
    expect(stopsInHandler).toBe(1);
  });

  it('an inbound call that ended while the socket was away does not keep the station silent', async () => {
    await mounted();
    emit({ event: 'inbound_call', call: inboundCall() });
    // Reconnected: the server holds no inbound call for the station, so it restates none.
    emit({ event: 'ready', session_id: 'sess-1', state: 'available' });
    emit(dial(true));
    expect(calls).toEqual(['cue:inbound_ring', 'ring']);
  });

  it('a soft-phone call settled while the socket was away does not keep the station silent', async () => {
    await mounted();
    emit({ event: 'manual_call', call: manualCall({ session_id: 'sess-1' }) });
    emit({ event: 'ready', session_id: 'sess-1', state: 'available' });
    emit(dial(true));
    expect(calls).toEqual(['ring']);
  });

  it('a late restated inbound offer after its end is the older copy: the station rings again', async () => {
    await mounted();
    const offered = inboundCall();
    const ended = inboundCall({ state: 'ended', ended_at: '2026-11-09T10:05:00.000Z', settled_at: '2026-11-09T10:05:00.000Z' });
    emit({ event: 'inbound_call', call: offered });
    emit({ event: 'inbound_call', call: ended });
    emit({ event: 'inbound_call', call: offered });
    emit(dial(true));
    expect(calls).toEqual(['cue:inbound_ring', 'ring']);
  });

  it('a late live copy of a soft-phone call after its settled one is the older copy: the station rings again', async () => {
    await mounted();
    const live = manualCall({ session_id: 'sess-1', updated_at: '2026-11-09T10:00:00.000Z' });
    const settled = manualCall({
      session_id: 'sess-1',
      state: 'ended',
      updated_at: '2026-11-09T10:01:00.000Z',
      settled_at: '2026-11-09T10:01:00.000Z',
    });
    emit({ event: 'manual_call', call: live });
    emit({ event: 'manual_call', call: settled });
    emit({ event: 'manual_call', call: live });
    emit(dial(true));
    expect(calls).toEqual(['ring']);
  });

  it('an inbound offer stops the ring before its chime', async () => {
    await mounted();
    emit(dial(true));
    emit({ event: 'inbound_call', call: inboundCall() });
    expect(calls).toEqual(['ring', 'stop', 'cue:inbound_ring']);
  });

  it('a soft-phone call stops it', async () => {
    await mounted();
    emit(dial(true));
    emit({ event: 'manual_call', call: manualCall({ session_id: 'sess-1' }) });
    expect(calls).toEqual(['ring', 'stop']);
  });

  it('unmounting stops it', async () => {
    const view = await mounted();
    emit(dial(true));
    view.unmount();
    expect(calls).toEqual(['ring', 'stop']);
  });
});
