/**
 * The bridge's exported types and its refusal error — the vocabulary of the
 * docs/seams.md §3.1 seam. Re-exported unchanged from `webrtc-bridge-manager.ts`,
 * which is the module path the seam (and its type-level test) names.
 */
import type WebSocket from 'ws';
import type { WebRtcCallStatus } from '@magick-agency/db/models/agency-call.model';
import type { AgencyListenEndReason } from '@magick-agency/contracts/agency';
import type { CarrierFault, TrunkRefusal } from '../../telephony/carrier-module.js';

/** Reason a call was refused before any provider work — drives the HTTP status. */
export type WebRtcRejectReason =
  | 'global_concurrency_limit'
  | 'account_concurrency_limit'
  | 'provider_concurrency_limit'
  | 'provider_concurrency_unavailable'
  // The tenant carrier account the dial names has as many live calls as its own cap allows,
  // across every account of the tenant (CR13). Back-pressure, as `provider_concurrency_limit`.
  | 'carrier_account_concurrency_limit'
  | 'telephony_init_failed'
  // Bridged (borrowed-socket) calls only: the caller's socket was not open at
  // dial time. Deliberately absent from the PostHog `WebrtcCallRejectionReason`
  // union — that is a published analytics contract with dashboards behind it, and
  // this reason belongs to the agency funnel.
  | 'station_socket_unavailable'
  // The rest are refusals before the carrier placed anything, each its own code so a
  // caller can tell them apart from a carrier refusal (`telephony_init_failed`, which
  // ends the call with an `ended`). None emits `ended`.
  //
  // The tenant carrier credential the dial names cannot dial: not `active` at the call
  // row's insert, or not resolvable for `dial` (disabled, revoked, shredded, another
  // tenant's or provider's). Never falls back to the service's own account (B20). Not a
  // keyring fault (no keyring, a secret that would not open): that is a bridge failure,
  // the credential being fine (`isCredentialUnavailable`).
  | 'telephony_credential_unavailable'
  // A calls-per-second limit gave the dial no slot: our own per-account gate, or the
  // carrier's 429. Nothing was placed; retryable, and says nothing about the contact.
  | 'carrier_rate_limited'
  // The carrier refused the credential itself (HTTP 401). Every further dial on it will
  // be refused too: the caller stops dialling on it.
  | 'carrier_auth_rejected'
  // The adapter refused the dial before sending anything to the carrier
  // (`CarrierDialNotSentError`): no webhook base, a malformed number or caller ID, the
  // carrier's API unreachable. Nothing was placed.
  | 'carrier_dial_not_sent'
  // The tenant's account is on hold (docs/tenant-access.md TA6): the bottom guard of
  // `placeOutboundLeg` refused the leg before any slot, row or carrier request. HTTP 423.
  | 'tenant_read_only'
  // The bottom guard on where and when (docs/security.md SEC12, `seams/dialling-policy.ts`): the
  // destination is in a blocked range or a country the tenant may not call (HTTP 403), or the
  // customer's local time is outside the tenant's calling ceiling (HTTP 409). Refused before any
  // slot, row or carrier request; nothing was placed.
  | 'destination_not_allowed'
  | 'outside_calling_ceiling';

export class WebRtcCallError extends Error {
  constructor(
    message: string,
    readonly code: WebRtcRejectReason,
    readonly statusCode: number,
  ) {
    super(message);
    this.name = 'WebRtcCallError';
  }
}

/** Dial-time inputs shared by both entry points into the bridge. */
export interface WebRtcOutboundParams {
  tenantId: string;
  accountId: string;
  callerId: string;
  destinationPhone: string;
  provider?: string;
  /**
   * The tenant carrier credential to dial on (BYOC, decisions B18–B20): pinned on the
   * call row at insert, which re-checks it is `active`, and resolved for `dial` to place
   * the leg. Null or absent: the service's own account for `provider`. A credential that
   * cannot dial refuses the leg (`telephony_credential_unavailable`); it never falls back.
   */
  telephonyCredentialId?: string | null;
  initiatedBy?: string | null;
  metadata?: Record<string, unknown>;
  record?: boolean;
  analysisProfileId?: string | null;
  analysisLanguage?: string | null;
  analysisConsent?: boolean | null;
  /**
   * Ask the carrier to tell a person from an answering machine before it answers the call
   * (docs/predictive.md stage 8). Honoured only on a carrier that declares `machineDetection`
   * (`carrierDetectsMachines`); ignored elsewhere. Detection is synchronous, so the carrier's
   * answer callback carries its verdict: a machine's is ended at once with the outcome `machine`
   * (status `completed`, never answer-anchored, so no `answered` and no `bridged` is emitted, and
   * nobody is bound); a person's is answered as any call.
   */
  machineDetection?: boolean;
  /**
   * The customer's zone as the dial path resolved it (the contact's, else the campaign's, else the
   * account's), for the bottom guard's calling-ceiling check (docs/security.md SEC12). Absent:
   * the platform's home zone.
   */
  customerTimezone?: string | null;
}

/**
 * What a bridged leg belongs to, persisted as back-references on `agency_calls` so
 * the bridge itself stays free of agency concepts (docs/seams.md §3.1,
 * docs/softphone.md §4.3):
 *
 * - `attempt` — a campaign attempt: `agency_calls.campaign_id` and
 *   `agency_attempt_id`, `origin = 'campaign'`.
 * - `manual` — a soft-phone call (`agency_manual_calls`): `origin = 'manual'` and
 *   `manual_call_id`, with NO campaign or attempt id (a soft-phone call's campaign
 *   is a tag on the manual-call row, never a campaign leg; the database CHECK
 *   `ck_agency_calls_manual_correlation` refuses anything else).
 *
 * The session's `correlationId` — what lifecycle events carry and what
 * `bindBorrowedBrowserLeg` / `reattachBorrowedBrowserLeg` / `forceEndWithOutcome` /
 * `playClipToCarrierThenHangUp` are keyed on — is the attempt id or the manual
 * call id. The two id spaces are distinct UUIDs, so one map serves both.
 */
export type WebRtcCallCorrelation =
  | { kind: 'attempt'; campaignId: string; agencyAttemptId: string }
  | { kind: 'manual'; manualCallId: string };

/**
 * {@link WebRtcOutboundParams} plus the borrowed-socket contract: the caller
 * supplies an already-open media socket it continues to own, and the
 * {@link WebRtcCallCorrelation} this leg belongs to.
 */
export interface WebRtcBridgedCallParams extends WebRtcOutboundParams {
  /**
   * The caller's live media socket — the agent's station socket. **Borrowed:**
   * attached for this attempt, detached at teardown, never closed by the bridge.
   */
  browserSocket: WebSocket;
  correlation: WebRtcCallCorrelation;
  /**
   * How long to hold the call open after the borrowed socket closes, waiting for
   * {@link WebRtcBridgeManager.reattachBorrowedBrowserLeg}. Omitted or 0 ⇒ a
   * close hangs up immediately.
   *
   * **A `manual` correlation honours it only once the carrier has answered**; a
   * close before the answer hangs up at once, as if it were 0. A soft-phone dial
   * is placed by the agent pressing Call: a console that closes while the phone
   * still rings is an agent who left, and holding the dial open would let the
   * customer answer into nobody. Campaign attempts keep the window on both sides
   * of the answer (their pre-answer close is the deferred-hangup/late-binding
   * machinery's to resolve).
   *
   * **The value is the caller's, deliberately.** A wifi blip is survivable and a
   * genuine departure is not, and where that line falls is a property of the
   * caller's product — how long its customer will hold on hearing silence —
   * never of the bridge. Naming a default here would put a dialer trade-off
   * inside the bridge.
   */
  browserCloseGraceMs?: number;
}

/**
 * A terminal or media-ready moment on a bridge call.
 *
 * Deliberately GENERIC. The agency dialer consumes it, but nothing here knows
 * that: the rule is that the agency module depends on the bridge and the bridge
 * never depends on the agency module, so this is a plain observation hook
 * any subsystem may subscribe to, carrying only bridge vocabulary.
 */
export interface WebRtcLifecycleEvent {
  callId: string;
  /**
   * The opaque id the caller supplied at dial time (see
   * `WebRtcBridgeSession.correlationId`). Present only for calls that supplied
   * one; correlate on this rather than `callId` if you need to match an event
   * that can fire *during* the dial.
   */
  correlationId?: string | null;
  /**
   * `answered` = the carrier answered; media may not be bridged yet, and on a lost
   * call never will be. `bridged` = both legs live and media negotiated.
   * `ended` = terminal.
   *
   * **`answered` and `bridged` are each emitted at most once per call**, and
   * `answered` strictly precedes `bridged`. A listener must not treat "not
   * `bridged`" as "`ended`" — switch on the value.
   *
   * `bridged` is latched because re-emitting it whenever a completing condition
   * is re-observed would announce a second bridge on a mid-call PSTN re-connect,
   * and — with late binding running the bind re-entrantly inside the `answered`
   * listener — two in one synchronous turn on a VoiceLink `start` frame. Both
   * write a later `bridged_at` over the real one, and `bridged_at` is half of the
   * SQL abandonment predicate (a late `bridged` write resurrects an ended attempt
   * and the reaper then rewrites its outcome). The latch lives on the
   * session (`WebRtcBridgeSession.markBridged`), the sibling of `markAnswered`.
   * The browser's `in_progress` status frame is NOT latched — see
   * {@link WebRtcBridgeManager.emitBridgedIfLive}.
   */
  phase: 'answered' | 'bridged' | 'ended';
  status?: WebRtcCallStatus;
  outcome?: string;
  errorCode?: string;
  errorMessage?: string;
  /** Whether the call was ever answer-anchored. */
  answered: boolean;
  /**
   * The **carrier answer instant**, present on every phase once anchored.
   *
   * A timestamp rather than only the `answered` boolean, because the interval
   * between answer and bridge is itself the signal a caller may need: it is what
   * separates a normally-connected call from one that answered and reached nobody.
   * Flattening it to a boolean makes that interval unrecoverable downstream —
   * every consumer can then only re-timestamp at its own observation point, which
   * measures its own latency rather than the call's.
   */
  answeredAt?: Date;
  talkTimeSeconds?: number;
  /**
   * On an unanswered `ended`: the trunk or our own edge was at fault, not the contact
   * (`CarrierTerminalOutcome.fault`, docs/gossip.md §5). Absent for every carrier that does not say.
   */
  fault?: CarrierFault;
  /** On an unanswered `ended`: the trunk did not take the call (`CarrierTerminalOutcome.trunkRefusal`). */
  trunkRefusal?: TrunkRefusal;
  /**
   * On `ended`, for a carrier that says whether the call was answered (`CarrierTerminalOutcome.answered`,
   * docs/gossip.md §5): its audio `came` here, or the person picked up and it `never` did.
   */
  carrierMedia?: 'came' | 'never';
  /** On `ended`: the call was answered, and only its end told us so. No `answered` came before it. */
  answeredUnheard?: true;
}

export type WebRtcLifecycleListener = (event: WebRtcLifecycleEvent) => void;

/**
 * A call a customer placed to one of a tenant's numbers, already answered by the inbound answer
 * webhook (docs/inbound.md §3): its media leg is the `agency_calls` row the webhook wrote
 * (`origin = 'inbound'`), and the bridge holds the caller on our stream (principle 2). The
 * bridge places nothing: it registers the session, takes the shared slots and hands back the
 * stream the answer XML names.
 */
export interface WebRtcInboundCallParams {
  /** The `agency_calls` leg the answer webhook wrote: the session's call id. */
  callId: string;
  /** What lifecycle events carry and the correlation-keyed members take: the inbound call's id. */
  correlationId: string;
  tenantId: string;
  accountId: string;
  provider: string;
  /** The tenant carrier credential the call arrived on (resolved for `call_control` to hang it up). */
  telephonyCredentialId: string | null;
  /** The number rung. */
  callerId: string;
  /** The caller's number, '' when withheld. */
  destinationPhone: string;
  /** The carrier's own call id (Plivo's `CallUUID`). */
  carrierCallId: string;
  /**
   * Take the shared slots (global, account, provider). False when the caller has already turned the
   * call away (its route is at its own `max_concurrent`): it is streamed only to hear why, and
   * holds no slot.
   */
  takeSlots: boolean;
  /**
   * The call may be put through to an agent (docs/inbound.md §5, P2): its browser leg is borrowed
   * and unbound, so `bindBorrowedBrowserLeg` (keyed on {@link correlationId}) can put the agent's
   * station socket on it later. False: the caller only ever hears messages (P1), and a bind is
   * refused.
   */
  connectable: boolean;
  /**
   * Connectable calls only: how long the call is held after the bound station socket drops,
   * waiting for `reattachBorrowedBrowserLeg` (0: a drop hangs up at once). The caller's value, as
   * {@link WebRtcBridgedCallParams.browserCloseGraceMs} is, and for the same reason.
   */
  browserCloseGraceMs: number;
  /**
   * A connectable call: the longest the call may be held before an agent is put through, in
   * seconds: the caller's messages, the queue's maximum wait, and anything played or recorded
   * after it (an overflow message, a voicemail). The call's whole budget is `parkedSeconds` + the
   * account's maximum duration: the answer's `maxDurationSeconds` (and so the stream's own timeout)
   * and the slot and token lifetimes are that sum, while the bridge's own timer ends a call still
   * unbound after `parkedSeconds`, as a backstop, and is re-armed with the full maximum duration at
   * the bind. Never taken as less than the media deadline (`INBOUND_MEDIA_DEADLINE_SECONDS`).
   *
   * Any other call (it only hears a message, or leaves a voicemail): a FLOOR on its budget, which is
   * the account's maximum duration or this, whichever is longer (0: the maximum duration). A
   * voicemail's prompt and recording must fit whatever the account's ceiling (docs/inbound.md §7).
   */
  parkedSeconds: number;
  /**
   * Record the conversation once an agent is put through (the route's `record_calls`). The bridge
   * still ANDs it with the account's recording ceiling (`allow_recording`), and starts it at the
   * `bridged` moment through the carrier's record-on-demand API (`recordsOnDemand`); a carrier
   * without one records nothing. Ignored for a call that is not {@link connectable}.
   */
  record: boolean;
}

/** What `WebRtcBridgeManager.playInboundHold` plays: the preamble once, then the hold on a loop. */
export interface InboundHoldOptions {
  /** Played once, in order (a greeting, a recording notice); a clip not on this replica's disk is skipped. */
  preambleClipHashes: readonly string[];
  /**
   * Looped after the preamble until the hold is stopped. Null (the route has no hold clip), or a
   * clip not on this replica's disk: the built-in generated hold tone instead (IQ24), never silence.
   */
  holdClipHash: string | null;
  /**
   * Called once, synchronously, when the preamble has finished playing and the hold loop starts
   * (straight after the media is ready when there is no preamble). The agency side queues the
   * caller from here, so no agent is bound while the greeting or the recording notice (IB7) is
   * still playing (docs/inbound.md §2, IQ5). Not called when the hold ends before the loop starts
   * (the caller left, a stop, no media). A listener that throws is logged, never the hold's fault.
   */
  onPreambleDone?: () => void;
}

/**
 * How `WebRtcBridgeManager.playInboundHold` ended. It never hangs up:
 *  - `released`: the hold was stopped with the leg still up: an agent was bound
 *    (`bindBorrowedBrowserLeg`), or `stopInboundHold`, or a recording took the line
 *    (`recordInboundAudio`), or a later `playInboundHold` replaced it;
 *  - `aborted`: the caller went (the stream closed, the call ended) while it played;
 *  - `no_media`: the call ended before the carrier's media was negotiated;
 *  - `not_found`: no live call by that correlation id.
 */
export type InboundHoldResult = 'released' | 'aborted' | 'no_media' | 'not_found';

/** What `WebRtcBridgeManager.recordInboundAudio` records, and what it plays first. */
export interface InboundRecordOptions {
  /** The longest recording, in seconds of the caller's audio (and of wall clock from its start). */
  maxSeconds: number;
  /** Played once before recording, in order (the prompt); a clip not on this replica's disk is skipped. */
  promptClipHashes?: readonly string[];
  /** Play the built-in 400 ms beep after the prompt, just before recording starts (IQ14). */
  beep?: boolean;
}

/**
 * The caller's audio `WebRtcBridgeManager.recordInboundAudio` captured. `result`:
 *  - `completed`: `maxSeconds` reached with the caller still on; the call is NOT hung up (the
 *    caller ends it, e.g. `forceEndWithOutcome`);
 *  - `caller_left`: the caller hung up (during the prompt, or while recording): what was captured
 *    until then;
 *  - `no_media`: the call ended before the carrier's media was negotiated; nothing captured;
 *  - `not_found`: no live call by that correlation id; nothing captured.
 */
export interface InboundAudioRecording {
  result: 'completed' | 'caller_left' | 'no_media' | 'not_found';
  /** PCM16 little-endian mono at {@link sampleRate}, decoded from the carrier's wire audio. */
  pcm16: Buffer;
  sampleRate: number;
  /** Seconds of audio in {@link pcm16}. */
  seconds: number;
}

/**
 * How an inbound call was taken in. `capacity` says what the caller hears next:
 *  - `admitted`: the slots are held;
 *  - `account_full`: the account's own limit refused a slot, and the call is held anyway, with no
 *    slot (decision IB5: an inbound call is never refused for the account limit; its live row
 *    counts in the account's live total instead);
 *  - `no_capacity`: the global or the carrier's scope is full (or cannot be read): the caller is to
 *    hear "all lines are busy" and be put down (`overflow_no_capacity`), on a session with no slot;
 *  - `not_requested`: `takeSlots` was false.
 * `accepted: false`: no stream can be offered (no webhook base configured), or the leg has
 * already ended here; the caller answers the call another way.
 */
export type WebRtcInboundAcceptance =
  | {
    accepted: true;
    streamUrl: string;
    maxDurationSeconds: number;
    capacity: 'admitted' | 'account_full' | 'no_capacity' | 'not_requested';
  }
  | { accepted: false; reason: 'stream_unavailable' | 'ended' };

/**
 * How `WebRtcBridgeManager.playClipSequenceThenHangUp` ended:
 *  - `completed`: every clip played (or was skipped as unavailable) and the call was hung up under
 *    the caller's outcome;
 *  - `aborted`: the far end went (the stream closed or the call ended) before the last clip
 *    finished; the call ends by its own path, never under the caller's outcome;
 *  - `no_media`: the call ended before the carrier's media was negotiated;
 *  - `not_found`: no live call by that correlation id.
 */
export type ClipSequenceResult = 'completed' | 'aborted' | 'no_media' | 'not_found';

// ─── Live call listening (docs/listening.md, LS8) ───────────────────────────

/**
 * Why the bridge ended a listener's sink (`ListenSink.close`), a subset of the contract's end
 * reasons: `call_ended` (the call started to settle: a VoiceLink hangup of ours entering `ending`,
 * the top of `endCall`, or the session destroyed, LS15 f), `tap_error` (the tap failed
 * `AGENCY_LISTEN_FAULT_BUDGET` frames of one leg in a row and detached), `send_backlog` (the sink
 * answered `backlog`: its socket's unsent bytes passed the hard cap) and `listener_disconnected`
 * (the sink answered `closed`, or its `send` threw).
 */
export type ListenTapEndReason = Extract<
  AgencyListenEndReason, 'call_ended' | 'tap_error' | 'send_backlog' | 'listener_disconnected'
>;

/**
 * What a sink did with one message (`ListenSink.send`): `sent`; `dropped` (its socket's backlog is
 * past the soft limit: this frame is thrown away and counted, the sink stays); `backlog` (past the
 * hard cap: the bridge ends the sink `send_backlog`); `closed` (its socket is no longer open: the
 * bridge ends the sink `listener_disconnected`).
 */
export type ListenSendResult = 'sent' | 'dropped' | 'backlog' | 'closed';

/** What one sink was given: messages sent, and frames it did not get (dropped or failed). */
export interface ListenTapStats {
  framesSent: number;
  framesDropped: number;
}

/**
 * One listener, as the bridge sees it (the agency's listener socket implements it). Both methods
 * must not throw; the bridge guards every call anyway, and a `send` that throws ends the sink
 * `listener_disconnected`. Neither may wait or touch the call: they run on the media relay's path.
 */
export interface ListenSink {
  /** The listen session's id (`agency_listen_sessions.id`), for the bridge's log lines. */
  readonly listenId: string;
  /**
   * One binary message: a tag byte (`AGENCY_LISTEN_LEG`) and 160 bytes of A-law (20 ms). The same
   * Buffer goes to every sink on the call and is never written again: send it as is.
   */
  send(message: Buffer): ListenSendResult;
  /**
   * The bridge is done with this sink (the reason, and what it was given). Called at most once,
   * and never after the owner's own `ListenTapHandle.detach()`.
   */
  close(reason: ListenTapEndReason, stats: ListenTapStats): void;
}

/** A sink attached to a call (`WebRtcBridgeManager.openListenTap`). */
export interface ListenTapHandle {
  readonly callId: string;
  readonly listenId: string;
  /** False once the sink is detached, by {@link detach} or by the bridge (`ListenSink.close`). */
  readonly attached: boolean;
  /** What the sink was given so far. */
  stats(): ListenTapStats;
  /** Detach the sink (the listener stopped or left): no further frames, no `close`. Idempotent. */
  detach(): void;
}

/**
 * Why `WebRtcBridgeManager.openListenTap` attached nothing: `not_found` (no session for the call
 * id in this process), `ending` (the call is settling), `not_bridged` (no agent on it yet: still
 * ringing, or an inbound caller parked on hold; or a carrier the bridge relays no audio for).
 */
export type ListenTapRefusal = 'not_found' | 'not_bridged' | 'ending';

/** What `WebRtcBridgeManager.openListenTap` answers. */
export type OpenListenTapResult = ListenTapHandle | { refused: ListenTapRefusal };

/**
 * What the caller of `WebRtcBridgeManager.openListenTap` decides for the tap: its fault budget
 * (`AGENCY_LISTEN_FAULT_BUDGET`, the agency's setting, passed in so the voice area reads no
 * agency config). Read when the call's tap is made (its first sink); absent,
 * `LISTEN_TAP_DEFAULT_FAULT_BUDGET` (`bridge/listen-tap.ts`).
 */
export interface ListenTapOpenOptions {
  faultBudget: number;
}
