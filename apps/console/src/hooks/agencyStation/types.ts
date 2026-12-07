import type {
  AgencyAgentState,
  AgencyDialActivity,
  AgencyMissedRelease,
  AgencyQueueState,
  AgencyReservedAttempt,
  AgencySessionBootstrap,
  AgencyStationErrorFrame,
  AgencyStationReleasedFrame,
  AgencyTeamDialActivity,
} from '../../types/agency';
import type {
  AgencyCampaignChangeReason,
  AgencySessionHelp,
  AgencyStationMediaFormat,
  AgencyStationSupervisorMessageFrame,
} from '@magick-agency/contracts/agency';
import type { StationHelpNotice, StationHelpPressAction, StationState } from '../../utils/agencyStationReducer';
import type { AgencyManualCall } from '../../types/softphone';
import type { AgencyInboundCall, AgencyStationCustomerWaitingFrame } from '../../types/inbound';
import type { AgencyUplinkFrame } from '../../utils/agencyMedia';
import type { WrapupAnchor } from '../../utils/agencyWrapup';
import type { DiagnosticEntry } from '../../utils/agencyDiagnostics';

/**
 * The station socket's public types — what `useAgencyStation` hands the console.
 *
 * Kept apart from the hook so that the pure pieces it is built from (the reducer,
 * the liveness rules) can name them without importing the hook, and re-exported
 * from `hooks/useAgencyStation` so every existing import keeps working.
 */

/**
 * What the station socket needs from a session: its id, the first upgrade URL
 * (token appended) and the liveness intervals — and nothing about a campaign.
 *
 * A campaign session's `AgencySessionBootstrap` is one; so is a soft-phone
 * session (`docs/softphone.md` §2), which has no campaign, no catalog and no
 * break reasons, and connects the same socket to receive `manual_call` frames.
 * `campaign_id` is read for analytics only.
 */
export type StationSocketBootstrap = Pick<AgencySessionBootstrap, 'session_id' | 'station_ws_url' | 'intervals'> & {
  campaign_id?: string | null;
};

export type StationConnection =
  | 'idle'
  | 'connecting'
  | 'open'
  /** Socket lost, retry scheduled. Do NOT say "call ended" here. */
  | 'reconnecting'
  /** Terminal: this session cannot be reconnected. Re-bootstrap required. */
  | 'session_gone'
  /** Terminal: another window took this session. */
  | 'superseded'
  /**
   * Terminal *by choice*: the console has stopped retrying and is waiting for the
   * agent to say so. Reached two ways, both meaning "you are not receiving calls
   * and we are no longer pretending otherwise":
   *
   * - three missed pings — 30 s of silence on an open socket. The API's
   *   `OWNERSHIP_TTL_MS` is 30 s, so by this point the server really has dropped
   *   the agent; the socket is closed here so the API's registry stops claiming a
   *   station this console cannot use.
   * - the flap cap — more than `FLAP_LIMIT` connects inside `FLAP_WINDOW_MS`,
   *   which is not a network to wait out.
   *
   * Distinct from `session_gone`: the session is still joinable, so `reconnect()`
   * is a real way back and the rail offers it.
   */
  | 'disconnected';


/**
 * Where inbound audio goes.
 *
 * An interface rather than a callback prop so the console can hand over one
 * object with a **stable identity** for the life of the shift. That is
 * load-bearing here for the same reason the clock estimator lives in a ref: a
 * sink whose identity changed per render would change `handleFrame`, which
 * changes `connect`, which tears down and re-opens the station socket. An
 * inline arrow function in the caller's options object would do exactly that.
 */
export interface AgencyStationAudioSink {
  /** `pcm16`: base64 PCM16 mono 16 kHz — see `utils/agencyMedia.ts` for the provenance. */
  onMedia(payload: string): void;
  /**
   * `alaw8`: one binary message of raw G.711 A-law 8 kHz (the server sends one 160-byte
   * frame per message). Optional like the sink itself: absent, the bytes are dropped.
   */
  onAlaw?(bytes: ArrayBuffer): void;
}

export interface LiveAttempt {
  attempt: AgencyReservedAttempt;
  /**
   * Set only by `bridged` (or read off `ready.active_attempt.bridged_at` on a
   * reconnect). Its presence IS "the call is up", and **its absence IS "still
   * ringing"** — that is the whole pre-answer/post-answer discriminator, and the
   * only one the API supplies.
   *
   * `secondsRemaining` and `ringing` used to sit beside this, fed exclusively by
   * the `countdown` frame. The API emits no such frame and nothing read either field;
   * both went with the handler. `StateRail` has always derived "Ringing — get
   * ready" from `bridgedAt === null`, so nothing on screen changed.
   */
  bridgedAt: string | null;
}

export interface UseAgencyStationResult {
  connection: StationConnection;
  agentState: AgencyAgentState;
  /** `agent_state.since` — the ONLY anchor for break elapsed time. */
  agentStateSince: string | null;
  /** `agent_state.break_reason`, the code in effect while on break. */
  breakReasonCode: string | null;
  /**
   * `agent_state.pending_break_reason` — a break ACCEPTED BUT NOT YET APPLIED.
   *
   * Distinct from `breakReasonCode` above, which is the break in effect. This one
   * is the queue, and it is read off the socket because **the queue outlives the
   * request that created it**: the HTTP response was the console's only source
   * until now, so a break queued mid-call went invisible — and therefore
   * uncancellable — the moment the socket blipped or another window queued it.
   *
   * **`null` means the last transition said nothing is queued, not "unknown".**
   * The API's `/break/cancel` sends an `agent_state` with the pending fields omitted
   * for exactly this purpose, so absence is a statement. Read it together with
   * `agentStateSince`, which moves on every transition and is what tells a
   * consumer a frame has actually spoken.
   *
   * The API pairs `pending_state: 'break'` with `pending_break_reason` at all three of
   * its emitters (the `/break` route, wrap-up entry, and `ready`), so a queued
   * break with no code is not a state the API can produce and is not defended against
   * here.
   */
  pendingBreakCode: string | null;
  /**
   * How many authoritative frames have **stated** the queue. Monotonic; the value
   * means nothing and the *change* is the whole signal.
   *
   * A consumer that keeps its own copy of the queue — the console does, because the
   * HTTP response that queues a break is the fastest answer to the agent's own
   * click — cannot reconcile off `pendingBreakCode` alone. Absence is a statement
   * (`/break/cancel` omits the fields to say the queue is empty), so the second
   * statement of the same value has to be visible, and a value that is already
   * `null` moves nothing. `agentStateSince` used to serve as that marker and no
   * longer can: `ready` restates the queue and carries no `since`, deliberately —
   * a reconnect is not a transition, and the API refuses to invent the instant a break
   * was queued (`contracts.ts`, `AgencyStationReadyFrame.pending_state`).
   *
   * `0` therefore means "no frame has spoken yet", which is a different thing from
   * "the API says nothing is queued".
   */
  pendingBreakStatements: number;
  live: LiveAttempt | null;
  /**
   * The released attempt whose panel and pad **stay up** through wrap-up.
   *
   * on a `released` with `requires_disposition: true` the console takes
   * wrap-up shape *immediately* — "panel stays up and readable, pad enabled". The
   * Phase 1 hook cleared `live` on every `released`, which is correct for the
   * agent's *call* and wrong for the agent's *screen*: it left them dispositioning
   * a contact whose details had just vanished.
   *
   * Cleared by a new `reserved` (a new reservation always wins) and by
   * `agent_state` leaving `wrapup`.
   */
  retainedAttempt: AgencyReservedAttempt | null;
  /**
   * The attempt the station holds **now**, for the stale-response guard: the live
   * or reserved one, else the one being dispositioned. `null` only when there is
   * genuinely none — which is deliberately not a discard.
   */
  currentAttemptId: string | null;
  /**
   * Wrap-up, captured **once, on the frame**.
   *
   * `null` means **no wrap-up frame**, which is a different state from a frame
   * carrying `ends_at: null` — that one is a real held window and produces an
   * anchor with a null `deadlineMs`. There is deliberately no companion "waiting
   * for the frame" flag here: a flag beside a nullable anchor is how the two get
   * merged back together.
   */
  wrapup: WrapupAnchor | null;
  /**
   * Rolling median offset from `pong`, in ms, to subtract from a server instant
   *. Zero until the first sample, which is the honest position.
   */
  clockOffsetMs: number;
  release: AgencyStationReleasedFrame | null;
  /**
   * `Date.now()` when `release` was last set to a non-null frame — analytics only.
   * The wire's `released` frame carries no timestamp of its own (confirmed on
   * `AgencyStationReleasedFrame`), so this is the client's own stamp, cleared at
   * every site that clears `release` so the two never drift apart.
   */
  releasedAt: number | null;
  /**
   * The `released` that landed while this session had no socket (`ready`).
   *
   * Held **separately from `release`** rather than folded into it, and the reason
   * is the one the API states in the contract: this is history, not a transition. It
   * must not fire the disconnect cue, must not clear a panel, and must not open a
   * wrap-up — everything the `released` handler does is right for a call ending
   * now and wrong for one that ended nine minutes ago. Keeping it in its own field
   * means the distinction is structural instead of a comment asking for care.
   *
   * **The API consumes it on read**, so this frame is the only offer. Dropped, the
   * record is gone for good and the agent comes back to an empty station.
   */
  missedRelease: AgencyMissedRelease | null;
  lastError: AgencyStationErrorFrame | null;
  /** Whether the engine will produce further calls (from `campaign_state`). */
  dialing: boolean;
  /** Why the campaign last changed state (`campaign_state.reason`); null until a frame says. */
  campaignReason: AgencyCampaignChangeReason | null;
  /**
   * When the reconnect ladder will try next (local epoch ms) while one is scheduled, else null:
   * what screen 09's "Trying again in 0:08" counts down to.
   */
  nextRetryAt: number | null;
  /** Consecutive missed heartbeats, for the connection health pill. */
  missedPings: number;
  /**
   * The diagnostics buffer's entries — oldest first, one array for the life of
   * the hook, appended in place without a render (see `utils/agencyDiagnostics`).
   */
  diagnostics: readonly DiagnosticEntry[];
  // `hangup` removed — see the note where its implementation was.
  // Hanging up is `hangupAttempt()` in `src/api/agency.ts`, not a socket frame.
  /**
   * The session's soft-phone call as the last `manual_call` frame stated it
   * (`docs/softphone.md` §4.1 step 5): the WHOLE row, replaced on every frame,
   * never patched. `null` until a frame arrives. A `ready` does not clear it —
   * the server re-sends `manual_call` after a reconnect reattaches a live call
   * (§4.1 step 9), and a call that settled while the socket was away is the
   * soft phone's to reconcile against `GET /softphone/bootstrap`.
   */
  manualCall: AgencyManualCall | null;
  /**
   * Contact assignment: this agent's own queue on a `strict` / `preferred`
   * campaign, as the socket last stated it (`ready.queue`, then each `queue`
   * frame). `undefined` until the socket has said anything, so the console falls
   * back to the bootstrap's `queue`; `null` when the campaign states none.
   */
  queue: AgencyQueueState | null | undefined;
  /**
   * The inbound call offered to or connected with this session, as the last `inbound_call`
   * frame stated it (P2, `docs/inbound.md` §6): the WHOLE row, replaced on every frame. `null`
   * until a frame arrives. A `ready` keeps it; the server re-sends it after a reconnect while the
   * call still holds the station, and `useInboundCall` reconciles one that does not.
   */
  inboundCall: AgencyInboundCall | null;
  /** "Your customer is waiting" (`customer_waiting`), until something makes it untrue. */
  customerWaiting: AgencyStationCustomerWaitingFrame | null;
  /**
   * Late binding: the hidden dials for this agent as the socket last stated them
   * (`dial_activity`, `ready.dial_activity`). `null` when nothing is ringing and nothing has
   * gone unanswered, after any `reserved`, and always on an early-binding account. Raw: the
   * console smooths the gap between one dial and the next (`useDialActivityDisplay`).
   */
  dialActivity: AgencyDialActivity | null;
  /**
   * Ring first (AS21): whether a predictive campaign's dials ring for the team now
   * (`team_dial_activity`, `ready.team_dial_activity`); `null` on every other campaign.
   */
  teamDialActivity: AgencyTeamDialActivity | null;
  /**
   * Floor assist (LF4, LF15): the agent's open Need help request, as the raise's answer, `ready`
   * and `help_cleared` state it; what the station says about the last one (answered, lapsed);
   * and the supervisors' messages not yet dismissed, oldest first. See `StationState`.
   */
  help: AgencySessionHelp | null;
  helpNotice: StationHelpNotice | null;
  /** Every Need help frame heard (the last few), each with its `seq` and scope (telemetry, LF39). See `StationState`. */
  helpFrames: StationState['helpFrames'];
  supervisorMessages: readonly AgencyStationSupervisorMessageFrame[];
  /** The raise's answer (the open request) or the cancel's (`null`): the raise sends no frame. */
  setHelp: (help: AgencySessionHelp | null) => void;
  /** The agent's own Need help presses, which scope the frames for its telemetry (LF39, `helpFrameInScope`). */
  noteHelpPress: (press: StationHelpPressAction) => void;
  dismissHelpNotice: () => void;
  dismissSupervisorMessage: (id: string) => void;
  /** Force a reconnect (the "Reconnect" button on a dropped station). */
  reconnect: () => void;
  /**
   * Push one captured audio frame to the API. Returns whether it went on the wire.
   *
   * **Reads the socket ref at call time, never a closed-over socket**, so a
   * reconnect mid-call resumes the agent's uplink onto the new socket with no
   * re-wiring by the caller — and a `false` during the gap is a dropped 20 ms
   * frame, which is the correct outcome and is inaudible.
   *
   * Unlike the removed `hangup` frame, this one is read: the API's borrowed-leg
   * listener acts on `media` and nothing else
   * (`webrtc-bridge-manager.ts:1083`).
   *
   * **The frame must be in the socket's format** ({@link mediaFormat}): a base64 string
   * goes out as a JSON `media` frame on a `pcm16` socket, an `ArrayBuffer` of whole
   * 160-byte A-law frames as a binary message on an `alaw8` socket. Any other pairing
   * is refused (`false`) rather than sent: the server would drop it silently.
   */
  sendMedia: (frame: AgencyUplinkFrame) => boolean;
  /**
   * The audio format of the current (or next) socket: what `sendMedia` takes and what
   * the capture graph must produce. The caller's preference (`mediaFormat` option)
   * until the server refuses `alaw8`; then `pcm16` for the rest of this station.
   */
  mediaFormat: AgencyStationMediaFormat;
}
