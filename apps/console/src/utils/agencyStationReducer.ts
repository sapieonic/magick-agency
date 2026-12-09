import type {
  AgencyAgentState,
  AgencyDialActivity,
  AgencyMissedRelease,
  AgencyQueueState,
  AgencyReservedAttempt,
  AgencyStationAgentStateFrame,
  AgencyStationErrorFrame,
  AgencyStationReadyFrame,
  AgencyStationReleasedFrame,
  AgencyTeamDialActivity,
} from '../types/agency';
import type {
  AgencyCampaignChangeReason,
  AgencyDiallingMode,
  AgencyHelpAnswerHow,
  AgencySessionHelp,
  AgencyStationHelpAnsweredFrame,
  AgencyStationHelpClearedFrame,
  AgencyStationSupervisorMessageFrame,
} from '@magick-agency/contracts/agency';
import type { AgencyManualCall } from '../types/softphone';
import { parseDialActivity, parseTeamDialActivity } from './agencyStationIdle';
import type { AgencyInboundCall, AgencyStationCustomerWaitingFrame } from '../types/inbound';
import type { WrapupAnchor } from './agencyWrapup';
import { newerCall } from './softphone/callState';
import { newerInboundCall } from './inbound/inboundCall';
import type { LiveAttempt, StationConnection } from '../hooks/agencyStation/types';

/**
 * The station's state, and the one pure function that moves it.
 *
 * `useAgencyStation` used to hold this as sixteen `useState` cells written in
 * groups — a `reserved` cleared five of them, a `released` set three — so the
 * rule "these fields move together" lived only in the order of the setter calls,
 * repeated at every frame that touches them. Here each frame is ONE transition and
 * the groups are written once, which also makes them testable without a socket.
 *
 * ── What stays out ───────────────────────────────────────────────────────────
 * The reducer is pure. The cues, the analytics, the diagnostics buffer and the
 * refs the socket callbacks read all stay in the hook's frame handler, which
 * runs before it dispatches. Where a transition depends on something only the
 * handler can know, the handler computes it and puts it in the action:
 *
 *  - **the present and the clock offset** — a wrap-up anchor is opened in the
 *    handler (`openWrapup` reads both), so the reducer receives an anchor;
 *  - **`liveRef`** — the attempt a `released` retains is read off the ref the
 *    handler has always read it from (the attempt as of the last render), and
 *    passed in as `retain`, so the reducer cannot quietly change which attempt
 *    that is.
 *
 * ── Where "the state before this frame" comes from ───────────────────────────
 * Two clauses ask whether a wrap-up actually happened (the `agent_state` and
 * `ready` release-clearing rules below). The hook used to answer that from
 * `agentStateRef`, written at the moment each frame was handled because the
 * rendered `agentState` was still pre-batch. A reducer receives the state as of
 * every action already dispatched, in order — the same "as of the last frame"
 * value — so it reads `state.agentState` and needs no ref.
 */

export interface StationState {
  connection: StationConnection;
  agentState: AgencyAgentState;
  /** `agent_state.since` — the ONLY anchor for break elapsed time. */
  agentStateSince: string | null;
  breakReasonCode: string | null;
  pendingBreakCode: string | null;
  /** Monotonic; moves on every frame that states the break queue. */
  pendingBreakStatements: number;
  missedRelease: AgencyMissedRelease | null;
  live: LiveAttempt | null;
  retainedAttempt: AgencyReservedAttempt | null;
  wrapup: WrapupAnchor | null;
  clockOffsetMs: number;
  release: AgencyStationReleasedFrame | null;
  releasedAt: number | null;
  lastError: AgencyStationErrorFrame | null;
  dialing: boolean;
  /**
   * Why the campaign last changed state (`campaign_state.reason`), so the station can say why
   * calls stopped in its own words (spec 02c) rather than show the frame's English sentence.
   * Null until a `campaign_state` frame arrives.
   */
  campaignReason: AgencyCampaignChangeReason | null;
  /**
   * When the reconnect ladder will try next (a local epoch ms), while one is scheduled; null
   * otherwise. Screen 09's "Trying again in 0:08" counts down to it. Cleared once the socket opens
   * again, or the ladder gives up.
   */
  nextRetryAt: number | null;
  missedPings: number;
  /** The session's soft-phone call, as the newest `manual_call` frame stated it. */
  manualCall: AgencyManualCall | null;
  /**
   * This agent's own queue on a `strict` / `preferred` campaign (contact
   * assignment), as the socket last stated it: `undefined` until the socket has
   * said anything (the bootstrap's `queue` stands until then), `null` when a
   * `ready` carried none (a `pool` campaign has no per-agent queue).
   */
  queue: AgencyQueueState | null | undefined;
  /**
   * The inbound call offered to or connected with this session, as the newest `inbound_call`
   * frame stated it (P2, `docs/inbound.md` §6): the WHOLE row, never patched. Kept through a
   * `ready`, like `manualCall`: the server re-sends it right after `ready` while it still holds
   * the station, and a call that settled or was requeued while the socket was away is the
   * panel's to reconcile (`useInboundCall`).
   */
  inboundCall: AgencyInboundCall | null;
  /**
   * "Your customer is waiting": a caller sticky to this agent is queued while the agent is busy
   * (`customer_waiting`). Cleared by the server's `customer_waiting` with `cleared: true` for that
   * caller (taken by anyone, overflowed, hung up), and, as a backstop, by what makes it untrue: an
   * offer (`inbound_call`), a `ready` (a snapshot: the server re-sends it
   * after `ready` while the caller still waits), and the agent leaving the busy states
   * (`available`: the release hook would have offered them the caller first; `break` and
   * `offline`: they are not eligible, so the caller goes to the team).
   */
  customerWaiting: AgencyStationCustomerWaitingFrame | null;
  /**
   * Late binding: the dials placed for this agent that they are shown only if the customer
   * answers (`dial_activity`, and `ready.dial_activity` at reconnect). `null` when nothing is
   * ringing and nothing has gone unanswered, which is also what an early-binding account always
   * holds (it is never sent the frame). Cleared by ANY `reserved`: the server resets its count
   * when it delivers that frame and sends nothing to say so, so the client must.
   */
  dialActivity: AgencyDialActivity | null;
  /**
   * Ring first (AS21): whether the campaign's dials ring for the team now, on a predictive
   * campaign. `null` on every other campaign: `ready.team_dial_activity` is present exactly on a
   * predictive one, so its presence is how the station knows to word its waiting screen for the
   * team (no flag, no mode read). A `team_dial_activity` frame moves `ringing` only once a `ready`
   * has said the campaign rings for the team.
   */
  teamDialActivity: AgencyTeamDialActivity | null;
  /**
   * The agent's open Need help request (LF4, LF15): set by the HTTP answer to the agent's own
   * raise (`help_set`), stated by `ready.help` on every (re)connect (a snapshot: absent means none
   * is open), and ended only by a `help_cleared` whose `raised_at` is this one's, or by the
   * agent's own cancel. A frame about any other request changes nothing (decision LF24); with
   * nothing open, a `help_answered` is kept as the notice and a `help_cleared` is remembered in
   * `helpEndedAt` (the raise's own answer may still be in flight, or have failed after the server
   * took it).
   */
  help: AgencySessionHelp | null;
  /**
   * What the station says about the request it showed last, once something happened to it: a
   * supervisor answered (`help_answered`, kept through the `help_cleared` that follows), or it
   * lapsed unanswered (`help_cleared` `expired`). A cancel and a session end say nothing; a cancel
   * landing after the answer keeps it. Cleared by the agent (Dismiss), by a new request, and by a
   * `ready` that states a different open one.
   */
  helpNotice: StationHelpNotice | null;
  /**
   * The `raised_at` of the last request this station saw end (a `help_cleared`, even with nothing
   * on screen, the agent's cancel, or a `ready` that no longer states it). An HTTP raise answer
   * that lands after its own request was already ended by a frame names this one, and must not
   * open it again.
   */
  helpEndedAt: string | null;
  /**
   * A raise of this agent's in flight: pressed, its request not settled (`help_raise_started`, ended
   * by `help_raise_ended` once its reply or failure is handled), as the moment it was pressed on the
   * server-aligned clock (epoch ms, server time); null with none. Nothing on screen reads it
   * ({@link helpFrameInScope}).
   */
  helpRaisingSince: number | null;
  /**
   * The `raised_at` of each request the agent pressed Cancel for (`help_cancel_pressed`, at the
   * press), oldest first, the last {@link HELP_CANCELS_HELD}. Nothing on screen reads it
   * ({@link helpFrameInScope}).
   */
  helpCancelsPressed: readonly string[];
  /**
   * Every `help_answered` and `help_cleared` this station heard, oldest first, the last
   * {@link HELP_FRAMES_HELD}, each with a `seq` that only grows (duplicates and frames about another
   * request than the one on screen included), and whether it was in scope when it landed
   * ({@link helpFrameInScope}). Nothing on screen reads it: Need help's telemetry (LF39) reads every
   * entry past the last `seq` it read, so frames that land in one render are all counted, in order.
   */
  helpFrames: readonly StationHelpFrame[];
  /**
   * Supervisors' messages to this agent (`supervisor_message`, LF5), oldest first, each id once,
   * until the agent dismisses it. Kept through a reconnect: a message is not state the server
   * restates, and one the agent has not read yet is still unread. At most
   * {@link SUPERVISOR_MESSAGES_HELD}; past that the oldest goes.
   */
  supervisorMessages: AgencyStationSupervisorMessageFrame[];
}

/**
 * The agent's own Need help presses, as Need help's telemetry scopes frames by them (LF39,
 * {@link helpFrameInScope}): a raise pressed (`at`: that moment on the server-aligned clock, epoch
 * ms in server time) and its request settled (answered, refused or failed), and Cancel pressed for
 * the request `raisedAt`.
 */
export type StationHelpPressAction =
  | { type: 'help_raise_started'; at: number }
  | { type: 'help_raise_ended' }
  | { type: 'help_cancel_pressed'; raisedAt: string };

/** One Need help frame as the station heard it (`StationState.helpFrames`). */
export interface StationHelpFrame {
  seq: number;
  frame: AgencyStationHelpAnsweredFrame | AgencyStationHelpClearedFrame;
  inScope: boolean;
}

/**
 * How many Need help frames the station keeps for its telemetry: a request has at most two
 * (`help_answered`, `help_cleared`), so far more than land between two renders.
 */
export const HELP_FRAMES_HELD = 32;

/**
 * How far before Need help was pressed a request may have been raised and a frame about it still
 * count for the raise in flight (LF39): an older one is a request this page never showed (it lapsed
 * just before the server's sweep, and the server expires it before answering the new raise).
 */
export const HELP_IN_FLIGHT_WINDOW_MS = 60_000;

/**
 * How many pressed cancels the station remembers for Need help's telemetry: a cancelled request's
 * frames land moments after the press, so far more than are ever waiting on theirs.
 */
export const HELP_CANCELS_HELD = 16;

/** What the station says about its last Need help request (see `StationState.helpNotice`). */
export type StationHelpNotice =
  | {
    kind: 'answered';
    raised_at: string;
    /** Who answered; null when the server could not read the name, or no `help_answered` came. */
    by_name: string | null;
    /** How; null when only the `help_cleared` (`answered`) arrived. */
    how: AgencyHelpAnswerHow | null;
  }
  | { kind: 'expired'; raised_at: string };

/** The most supervisor messages the station holds at once; past it the oldest is dropped. */
export const SUPERVISOR_MESSAGES_HELD = 20;

/** The agent states in which a sticky caller waits for this agent rather than going to them. */
const BUSY_FOR_WAITING: ReadonlySet<AgencyAgentState> = new Set<AgencyAgentState>(['reserved', 'on_call', 'wrapup']);

export const INITIAL_STATION_STATE: StationState = {
  connection: 'idle',
  agentState: 'offline',
  agentStateSince: null,
  breakReasonCode: null,
  pendingBreakCode: null,
  pendingBreakStatements: 0,
  missedRelease: null,
  live: null,
  retainedAttempt: null,
  wrapup: null,
  clockOffsetMs: 0,
  release: null,
  releasedAt: null,
  lastError: null,
  dialing: true,
  campaignReason: null,
  nextRetryAt: null,
  missedPings: 0,
  manualCall: null,
  queue: undefined,
  inboundCall: null,
  customerWaiting: null,
  dialActivity: null,
  teamDialActivity: null,
  help: null,
  helpNotice: null,
  helpEndedAt: null,
  helpRaisingSince: null,
  helpCancelsPressed: [],
  helpFrames: [],
  supervisorMessages: [],
};

export type StationAction =
  | { type: 'connection'; connection: StationConnection }
  | { type: 'missed_pings'; count: number }
  /** `wrapup`: the anchor opened from `frame.active_wrapup`, when it carried one. */
  | { type: 'ready'; frame: AgencyStationReadyFrame; wrapup: WrapupAnchor | null }
  | { type: 'agent_state'; frame: AgencyStationAgentStateFrame }
  | { type: 'wrapup'; anchor: WrapupAnchor }
  | { type: 'reserved'; attempt: AgencyReservedAttempt }
  | { type: 'bridged'; attemptId: string; bridgedAt: string }
  /**
   * `at`: the client's own stamp (the frame carries none). `retain`: the attempt
   * whose panel stays up through wrap-up, or null — see the module note.
   */
  | { type: 'released'; frame: AgencyStationReleasedFrame; at: number; retain: AgencyReservedAttempt | null }
  | {
    type: 'campaign_state';
    dialing: boolean;
    reason?: AgencyCampaignChangeReason | null;
    /** The campaign's mode as the frame says (AS21); absent from an older server. */
    diallingMode?: AgencyDiallingMode;
  }
  /** The reconnect ladder scheduled its next try (`at`, local epoch ms), or stopped (`null`). */
  | { type: 'retry_scheduled'; at: number | null }
  /** `offsetMs`: the estimator's new offset, or null when the pong carried no sample. */
  | { type: 'pong'; offsetMs: number | null }
  | { type: 'error'; frame: AgencyStationErrorFrame }
  /** A `manual_call` frame: the whole row, kept only when it is not older than the copy held. */
  | { type: 'manual_call'; call: AgencyManualCall }
  /** A `queue` frame: this agent's queue changed (sent only on a change). */
  | { type: 'queue'; queue: AgencyQueueState }
  /** An `inbound_call` frame: the whole row, kept only when it is not older than the copy held. */
  | { type: 'inbound_call'; call: AgencyInboundCall }
  /** A `customer_waiting` frame. */
  | { type: 'customer_waiting'; frame: AgencyStationCustomerWaitingFrame }
  /** A `dial_activity` frame for this station's campaign. */
  | { type: 'dial_activity'; activity: AgencyDialActivity }
  /** A `team_dial_activity` frame for this station's campaign (AS21). */
  | { type: 'team_dial_activity'; activity: AgencyTeamDialActivity }
  /**
   * The HTTP answer to the agent's own raise (the request now open) or cancel (`null`): the raise
   * itself sends no frame (LF15), so its answer is what shows it.
   */
  | { type: 'help_set'; help: AgencySessionHelp | null }
  | StationHelpPressAction
  | { type: 'help_answered'; frame: AgencyStationHelpAnsweredFrame }
  | { type: 'help_cleared'; frame: AgencyStationHelpClearedFrame }
  /** The agent dismissed what the station said about their last request. */
  | { type: 'help_notice_dismissed' }
  | { type: 'supervisor_message'; frame: AgencyStationSupervisorMessageFrame }
  /** The agent dismissed one message. */
  | { type: 'supervisor_message_dismissed'; id: string };

/**
 * `state` itself when nothing in `changes` differs — so a frame that restates
 * what the console already shows (a pong with nothing missed, a duplicate state)
 * costs no render, exactly as an unchanged `useState` setter did not.
 */
function patch(state: StationState, changes: Partial<StationState>): StationState {
  for (const key of Object.keys(changes) as (keyof StationState)[]) {
    if (!Object.is(state[key], changes[key])) return { ...state, ...changes };
  }
  return state;
}

/**
 * One authoritative statement of the break queue, from either frame that makes
 * one (`agent_state` and `ready`). The code and the statement counter are written
 * **here and nowhere else** so they cannot come apart: a consumer reconciling its
 * own copy needs the counter to move even when the code does not, and absence is
 * how the API says the queue is empty.
 */
function breakQueue(
  state: StationState,
  pending: AgencyAgentState | undefined,
  reason: string | undefined,
): Pick<StationState, 'pendingBreakCode' | 'pendingBreakStatements'> {
  return {
    pendingBreakCode: pending === 'break' ? (reason ?? null) : null,
    pendingBreakStatements: state.pendingBreakStatements + 1,
  };
}

export function stationReducer(state: StationState, action: StationAction): StationState {
  switch (action.type) {
    case 'connection':
      // A retry belongs to `reconnecting`: any other connection state ends the countdown.
      return patch(
        state,
        action.connection === 'reconnecting'
          ? { connection: action.connection }
          : { connection: action.connection, nextRetryAt: null },
      );

    case 'retry_scheduled':
      return patch(state, { nextRetryAt: action.at });

    case 'missed_pings':
      return patch(state, { missedPings: action.count });

    case 'ready': {
      /**
       * **`ready` is a full-state SNAPSHOT, not a set of additions** — replace or
       * clear, field by field, and never merely add. The reasoning for each
       * field is in `useAgencyStation`'s `ready` handler, beside the side effects
       * it shares a frame with.
       */
      const { frame } = action;
      const previousState = state.agentState;
      const next: Partial<StationState> = {
        agentState: frame.state,
        live: frame.active_attempt
          ? { attempt: frame.active_attempt, bridgedAt: frame.active_attempt.bridged_at }
          : null,
        missedRelease: frame.missed_release ?? null,
        ...breakQueue(state, frame.pending_state, frame.pending_break_reason),
        // A snapshot like every other field: absent means this campaign states no
        // per-agent queue, not "keep what we had".
        queue: frame.queue ?? null,
        // Re-sent by the server right after `ready` while the caller still waits.
        customerWaiting: null,
        // A snapshot too: absent means nothing ringing and a count of 0. Never beside
        // `active_attempt` by contract; a call on screen wins if a server ever sent both.
        // Checked as the `dial_activity` frame is (`parseDialActivity`): malformed reads as absent.
        dialActivity: frame.active_attempt ? null : parseDialActivity(frame.dial_activity),
        // A snapshot: present exactly on a predictive campaign (AS21), absent clears it.
        teamDialActivity: parseTeamDialActivity(frame.team_dial_activity),
        ...readyHelp(state, frame.help),
      };
      if (frame.state === 'wrapup') {
        // A deadline only when this replica still owns the timer; absent, the
        // anchor already held is kept and none is invented.
        if (frame.active_wrapup && action.wrapup) {
          const anchored = frame.active_wrapup.attempt_id;
          next.wrapup = action.wrapup;
          // A panel held for a different attempt than the API's wrap-up is from a
          // call that finished while the socket was away.
          const prev = state.retainedAttempt;
          next.retainedAttempt = prev && prev.attempt_id !== anchored ? null : prev;
        }
      } else {
        next.wrapup = null;
        next.retainedAttempt = null;
        // `release` goes only when something newer or better accounts for the
        // call: a wrap-up that genuinely happened, the API's own missed release,
        // or a new call.
        if (previousState === 'wrapup' || frame.missed_release || frame.active_attempt) {
          next.release = null;
          next.releasedAt = null;
        }
      }
      return { ...state, ...next };
    }

    case 'agent_state': {
      const { frame } = action;
      const previousState = state.agentState;
      const next: Partial<StationState> = {
        agentState: frame.state,
        agentStateSince: frame.since,
        breakReasonCode: frame.break_reason ?? null,
        ...breakQueue(state, frame.pending_state, frame.pending_break_reason),
      };
      if (!BUSY_FOR_WAITING.has(frame.state)) next.customerWaiting = null;
      if (frame.state !== 'wrapup') {
        // `agent_state` is the one authority for wrap-up ENDING.
        next.wrapup = null;
        next.retainedAttempt = null;
        // `release` outlives wrap-up only when there was no wrap-up: one that
        // happened already showed the release copy for the whole window.
        if (previousState === 'wrapup') {
          next.release = null;
          next.releasedAt = null;
        }
      }
      return { ...state, ...next };
    }

    case 'wrapup': {
      // The same consistency rule `ready` applies: a panel retained for a different
      // attempt than the one this wrap-up is for belongs to a finished call. It is
      // reachable with wrap-up redial — a redial that fails before connecting opens
      // a wrap-up on the NEW attempt, and without this the pad would submit the
      // outcome against the redialed (already closed) one, which `currentAttemptId`
      // prefers over the anchor.
      const prev = state.retainedAttempt;
      return patch(state, {
        wrapup: action.anchor,
        retainedAttempt: prev && prev.attempt_id !== action.anchor.attemptId ? null : prev,
      });
    }

    case 'reserved':
      // A new reservation always wins: whatever was on screen — a wrap-up, a
      // release, the account of a missed call — belongs to a call that is over.
      return {
        ...state,
        release: null,
        releasedAt: null,
        retainedAttempt: null,
        wrapup: null,
        missedRelease: null,
        live: { attempt: action.attempt, bridgedAt: null },
        // The hidden dial was answered (or this is a call shown from the start): the server
        // reset its count when it delivered this frame, and sends no frame to say so.
        dialActivity: null,
      };

    case 'bridged': {
      const prev = state.live;
      if (!prev || prev.attempt.attempt_id !== action.attemptId) return state;
      return { ...state, live: { ...prev, bridgedAt: action.bridgedAt } };
    }

    case 'released': {
      const { frame } = action;
      const next: Partial<StationState> = { release: frame, releasedAt: action.at, live: null };
      // The panel and pad stay up when there is still work to do.
      if (frame.requires_disposition && action.retain && action.retain.attempt_id === frame.attempt_id) {
        next.retainedAttempt = action.retain;
      }
      return { ...state, ...next };
    }

    case 'campaign_state': {
      // The mode changes only while paused, and agents stay connected through a pause: the resume's
      // frame says it (AS21). Power: the team's words go and later team frames are not taken.
      // Predictive: not ringing, outright, until a team frame says otherwise. A held `ringing: true`
      // goes too: the server forgets a paused campaign's value, and a ring held from before the
      // pause would otherwise stay on screen after the resume (amended 2026-12-09).
      let teamDialActivity = state.teamDialActivity;
      if (action.diallingMode === 'power') teamDialActivity = null;
      else if (action.diallingMode === 'predictive') {
        teamDialActivity = teamDialActivity?.ringing === false ? teamDialActivity : { ringing: false };
      }
      return patch(state, { dialing: action.dialing, campaignReason: action.reason ?? null, teamDialActivity });
    }

    case 'pong':
      return patch(
        state,
        action.offsetMs === null
          ? { missedPings: 0 }
          : { missedPings: 0, clockOffsetMs: action.offsetMs },
      );

    case 'error':
      return patch(state, { lastError: action.frame });

    case 'manual_call':
      // The frame's copy goes first so it wins a tie: the frame is the authority.
      return patch(state, { manualCall: newerCall(action.call, state.manualCall) });

    case 'queue': {
      // Compared by value: the frame is a fresh object each time, and a restated
      // queue must cost no render.
      const held = state.queue;
      const next = action.queue;
      if (held && held.due === next.due && held.reason === next.reason && held.next_due_at === next.next_due_at) {
        return state;
      }
      return { ...state, queue: { due: next.due, reason: next.reason, next_due_at: next.next_due_at } };
    }

    case 'inbound_call': {
      // The frame's copy goes first so it wins a tie: the frame is the authority. An offer
      // retires the waiting pill: the caller is the one being put through (the release hook
      // offers a sticky caller first), or no longer waits for this agent.
      const inboundCall = newerInboundCall(action.call, state.inboundCall);
      return patch(state, {
        inboundCall,
        customerWaiting: action.call.state === 'offered' ? null : state.customerWaiting,
      });
    }

    case 'customer_waiting':
      // `cleared`: that caller no longer waits for this agent (taken, overflowed, gone). Only the
      // pill for THAT caller goes; a clear for another caller changes nothing.
      if (action.frame.cleared) {
        return state.customerWaiting?.inbound_call_id === action.frame.inbound_call_id
          ? patch(state, { customerWaiting: null })
          : state;
      }
      return patch(state, { customerWaiting: action.frame });

    case 'help_raise_started':
      return { ...state, helpRaisingSince: action.at };

    case 'help_raise_ended':
      return state.helpRaisingSince === null ? state : { ...state, helpRaisingSince: null };

    case 'help_cancel_pressed': {
      if (state.helpCancelsPressed.includes(action.raisedAt)) return state;
      const pressed = [...state.helpCancelsPressed, action.raisedAt];
      return { ...state, helpCancelsPressed: pressed.length > HELP_CANCELS_HELD ? pressed.slice(pressed.length - HELP_CANCELS_HELD) : pressed };
    }

    case 'help_set': {
      const { help } = action;
      if (help === null) {
        // The agent's cancel: the request ends here, and says nothing (they know). An answer that
        // reached it first (`help_answered`, its `help_cleared` still on the way) is kept: the
        // supervisor is listening in or wrote, whatever the cancel says.
        if (state.help === null) return state;
        const answered = answeredNoticeFor(state.helpNotice, state.help.raised_at);
        return { ...state, help: null, helpNotice: answered, helpEndedAt: state.help.raised_at };
      }
      // A frame already ended this very request (it was answered or lapsed while the raise was in
      // flight): the late answer must not open it again.
      if (help.raised_at === state.helpEndedAt) return state;
      // A raise while one is open answers the open one unchanged (LF13): nothing moves.
      if (state.help?.raised_at === help.raised_at && state.help.call_id === help.call_id) return state;
      // An answer that arrived before the raise's own answer is about this request: kept.
      return {
        ...state,
        help: { raised_at: help.raised_at, call_id: help.call_id },
        helpNotice: answeredNoticeFor(state.helpNotice, help.raised_at),
      };
    }

    case 'help_answered': {
      const { frame } = action;
      // A late frame about an earlier request says nothing about the one on screen. With nothing
      // on screen it may be about a request whose raise answer is still in flight (or failed after
      // the server took it): the answer is kept, and shown. Heard either way (telemetry).
      const helpFrames = heardHelpFrame(state, frame);
      if (state.help !== null && state.help.raised_at !== frame.raised_at) return { ...state, helpFrames };
      return {
        ...state,
        helpNotice: { kind: 'answered', raised_at: frame.raised_at, by_name: frame.by_name, how: frame.how },
        helpFrames,
      };
    }

    case 'help_cleared': {
      const { frame } = action;
      const helpFrames = heardHelpFrame(state, frame);
      // An answer that arrived first stays, and an answer told only by the clear is still an answer.
      const answered: StationHelpNotice | null = frame.reason === 'answered'
        ? answeredNoticeFor(state.helpNotice, frame.raised_at)
          ?? { kind: 'answered', raised_at: frame.raised_at, by_name: null, how: null }
        : null;
      if (state.help === null) {
        // Nothing on screen: remembered as ended, so a raise answer still in flight cannot open it
        // (it would then stay open forever: no frame about it is coming). A lapse, a cancel or a
        // session end says nothing about a request the station is not showing.
        const helpNotice = answered ?? state.helpNotice;
        return { ...state, helpNotice, helpEndedAt: frame.raised_at, helpFrames };
      }
      // About another request than the one on screen: changes nothing on screen (only heard).
      if (state.help.raised_at !== frame.raised_at) return { ...state, helpFrames };
      // `cancelled` (the agent's own, from another window or the answer racing this frame) and
      // `session_ended` clear without a word.
      const helpNotice: StationHelpNotice | null = answered
        ?? (frame.reason === 'expired' ? { kind: 'expired', raised_at: frame.raised_at } : null);
      return { ...state, help: null, helpNotice, helpEndedAt: frame.raised_at, helpFrames };
    }

    case 'help_notice_dismissed':
      return patch(state, { helpNotice: null });

    case 'supervisor_message': {
      const { frame } = action;
      if (state.supervisorMessages.some((m) => m.id === frame.id)) return state;
      const next = [...state.supervisorMessages, frame];
      return { ...state, supervisorMessages: next.slice(Math.max(0, next.length - SUPERVISOR_MESSAGES_HELD)) };
    }

    case 'supervisor_message_dismissed': {
      const next = state.supervisorMessages.filter((m) => m.id !== action.id);
      return next.length === state.supervisorMessages.length ? state : { ...state, supervisorMessages: next };
    }

    case 'dial_activity': {
      // Compared by value, like `queue`: a restated activity must cost no render.
      const held = state.dialActivity;
      const next = action.activity;
      if (held && held.ringing === next.ringing && held.unanswered_in_a_row === next.unanswered_in_a_row) {
        return state;
      }
      // `parseDialActivity` already made `next` a fresh object of the two fields.
      return { ...state, dialActivity: next };
    }

    case 'team_dial_activity': {
      // Only on a campaign `ready` said rings for the team; a restated value costs no render.
      const held = state.teamDialActivity;
      if (held === null || held.ringing === action.activity.ringing) return state;
      return { ...state, teamDialActivity: action.activity };
    }
  }
}

/**
 * Which request a Need help frame counts for (LF39, its amendment 2): whether a `help_answered` or
 * `help_cleared` about `raisedAt`, landing on `state`, is in Need help telemetry's scope. Only a
 * frame in scope can send an end event (`utils/agency/helpTelemetry`). In scope:
 *  - a request the agent pressed Cancel for (`helpCancelsPressed`, recorded at the press, not at
 *    the cancel's reply), even after the reply and a new raise put another request on screen;
 *  - the request on screen;
 *  - with nothing on screen, any request while a raise is in flight (pressed, its reply not back:
 *    the frame may be about it), unless it names the request this station last saw end (a `ready`
 *    that left it out, its clear late) or one raised more than {@link HELP_IN_FLIGHT_WINDOW_MS}
 *    before Need help was pressed (server-aligned).
 * A raise whose reply failed is no longer in flight, so a frame about it afterwards is out of
 * scope, though the screen still shows its answer (LF24). Anything else is out of scope.
 */
export function helpFrameInScope(
  state: Pick<StationState, 'help' | 'helpRaisingSince' | 'helpEndedAt' | 'helpCancelsPressed'>,
  raisedAt: string,
): boolean {
  if (state.helpCancelsPressed.includes(raisedAt)) return true;
  if (state.help !== null) return state.help.raised_at === raisedAt;
  if (state.helpRaisingSince === null || raisedAt === state.helpEndedAt) return false;
  const raised = Date.parse(raisedAt);
  return Number.isFinite(raised) && raised >= state.helpRaisingSince - HELP_IN_FLIGHT_WINDOW_MS;
}

/** `helpFrames` with `frame` appended as heard on `state` (its scope decided now), the oldest dropped past the cap. */
function heardHelpFrame(
  state: StationState,
  frame: AgencyStationHelpAnsweredFrame | AgencyStationHelpClearedFrame,
): readonly StationHelpFrame[] {
  const seq = (state.helpFrames.at(-1)?.seq ?? 0) + 1;
  const next = [...state.helpFrames, { seq, frame, inScope: helpFrameInScope(state, frame.raised_at) }];
  return next.length > HELP_FRAMES_HELD ? next.slice(next.length - HELP_FRAMES_HELD) : next;
}

/** The notice when it says that request `raisedAt` was answered, else null. */
function answeredNoticeFor(notice: StationHelpNotice | null, raisedAt: string): StationHelpNotice | null {
  return notice?.kind === 'answered' && notice.raised_at === raisedAt ? notice : null;
}

/**
 * `ready.help`, the open request on (re)connect: a snapshot, so absence is the server saying none
 * is open (it was answered, cancelled, lapsed or ended while the socket was away, and the frame
 * that said so went to the socket that had gone). A request that ended unseen ends here without a
 * word: the station cannot tell how. A different open request retires a notice about an older one.
 * One stated with the `raised_at` of the request this station saw cleared (`helpEndedAt`) is stale,
 * and read as none.
 */
function readyHelp(
  state: StationState,
  stated: AgencySessionHelp | undefined,
): Pick<StationState, 'help' | 'helpNotice' | 'helpEndedAt'> {
  // A request this station already saw end is not open, whatever a ready says: the server keeps no
  // memory of the clears it sent, so a ready racing one can still state it.
  const help = stated && typeof stated.raised_at === 'string' && stated.raised_at !== state.helpEndedAt
    ? { raised_at: stated.raised_at, call_id: typeof stated.call_id === 'string' ? stated.call_id : null }
    : null;
  if (help === null) {
    return {
      help: null,
      helpNotice: state.helpNotice,
      helpEndedAt: state.help ? state.help.raised_at : state.helpEndedAt,
    };
  }
  return {
    help,
    helpNotice: state.helpNotice && state.helpNotice.raised_at !== help.raised_at ? null : state.helpNotice,
    helpEndedAt: state.helpEndedAt,
  };
}
