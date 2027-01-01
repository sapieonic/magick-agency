import type WebSocket from 'ws';
import { createChildLogger } from '@magick-agency/observability';
import type { WebRtcCallStatus } from '@magick-agency/db/models/agency-call.model';
import type { CarrierMediaCodec, CarrierModule } from '../telephony/carrier-module.js';
import { findCarrierModule } from '../telephony/carrier-modules.js';
import { VoicelinkTranscoder } from '../utils/audio-fir.js';
import { AlawFramer, browserLegMediaFormatOf, type BrowserLegMediaFormat } from './bridge/browser-leg-media.js';
import { ListenTap } from './bridge/listen-tap.js';
import type { ListenSink, ListenTapEndReason, ListenTapHandle } from './bridge/bridge-types.js';

/** A consumer of the caller's media frames (`WebRtcBridgeSession.installCarrierTap`). */
export interface CarrierTap {
  /** One frame of the carrier's wire audio, as it arrived. Must not throw. */
  feed(wire: Buffer): void;
  /** The session is gone: no more frames will come. Called once. */
  close(): void;
}

/**
 * In-memory state for a single WebRTC human-bridge call. Holds the two media
 * WebSockets (browser leg + the carrier's PSTN leg) and the lifecycle flags/timers,
 * so the bridge can relay audio between them and tear both down idempotently.
 *
 * Concurrency accounting is NOT held here — it goes through
 * `TelephonyGuardHost`'s guards (see {@link WebRtcBridgeManager}).
 */
export class WebRtcBridgeSession {
  readonly callId: string;
  readonly tenantId: string;
  readonly accountId: string;
  readonly callerId: string;
  readonly destinationPhone: string;
  readonly provider: string;
  /** Session creation (≈ dial start), before the PSTN leg rings. */
  readonly startedAt: Date;

  /**
   * The call id the carrier returned at dial time (our own call id for VoiceLink,
   * since its real carrier id is async; null for Plivo, which names the call only on
   * its callbacks). NOT necessarily the carrier's id — see {@link carrierCallId}.
   * Persisted as `provider_call_id` until the carrier's own id is known.
   */
  providerCallId: string | null = null;
  /**
   * The provider's REAL call id, learned asynchronously from the WS `start` frame
   * (VoiceLink `start.call_sid`, Plivo `start.callId`) or a lifecycle callback
   * (VoiceLink `call.id`, Plivo `CallUUID`). Distinct from the dial-time id so CDR and
   * hangup lookups use the true carrier key (a Plivo hangup takes nothing else).
   * Null until the carrier reveals it.
   */
  carrierCallId: string | null = null;
  /**
   * The carrier's id for the dial REQUEST, when it names one apart from the call
   * (Plivo's `request_uuid`). The only handle a call has before the carrier names it, so
   * a teardown before then cancels the dial by it. Persisted as `provider_request_id`.
   */
  providerRequestId: string | null = null;
  /**
   * While the carrier request is on its way out: aborted by the teardown, so a dial still
   * waiting to be sent (a calls-per-second gate) is never sent (`OutboundCallRequest.signal`).
   * Null before and after the request.
   */
  dialAbort: AbortController | null = null;
  /** Provider media stream id (`start.stream_sid`) — needed for `clear`/commands. */
  providerStreamId: string | null = null;
  /**
   * For a carrier that takes the media stream URL from our answer response
   * (`mediaUrlInDialRequest: false`): that URL, built at dial time with the provider
   * token, for the answer route to render. Null otherwise. Never logged.
   */
  answerStreamUrl: string | null = null;
  /** The recording-ready callback URL our answer response names (with its webhook token). */
  recordingCallbackUrl: string | null = null;
  status: WebRtcCallStatus = 'initiating';
  /** An inbound call's admission (`WebRtcBridgeManager.acceptInboundCall`); null for a leg we placed. */
  inboundCapacity: 'admitted' | 'account_full' | 'no_capacity' | 'not_requested' | null = null;
  /**
   * An inbound call that may be put through to an agent (`WebRtcInboundCallParams.connectable`):
   * held parked until `bindBorrowedBrowserLeg`, which stops what plays to the caller, re-arms the
   * max duration with {@link inboundBoundMaxSeconds} and starts talk time ({@link talkFrom}).
   */
  inboundConnectable: boolean = false;
  /** A connectable inbound call's max duration once an agent is put through (the account's). */
  inboundBoundMaxSeconds: number | null = null;
  /**
   * When talk time starts, for a call whose talk does not start at the answer: a connectable
   * inbound call is answered by us and then held, so its talk is from the bind. Null while it is
   * unset; see {@link getTalkTimeSeconds}.
   */
  talkFrom: Date | null = null;
  /** Talk time counts from {@link talkFrom} only (0 until it is set), never from the answer. */
  talkCountsFromBind: boolean = false;
  /** Whether the recording at the bind has been asked for (`WebRtcBridgeManager.startInboundRecording`): once per call. */
  inboundRecordingStarted: boolean = false;
  /** Whether the carrier-side limit at the bind has been asked for (`WebRtcBridgeManager.limitInboundCallOnCarrier`): once per call. */
  inboundCarrierLimitSet: boolean = false;
  /**
   * What the bridge itself is playing to the carrier leg of an inbound call (a hold, a recording's
   * prompt), at most one at a time: whoever plays next, binds an agent or stops the hold calls
   * `stop()` first, synchronously, so no frame of it follows. Null when nothing plays.
   */
  carrierPlayback: { stop(): void } | null = null;
  /**
   * The carrier tap: while installed (an inbound recording, `WebRtcBridgeManager.recordInboundAudio`)
   * it is fed every negotiated media frame from the caller, whether or not a browser leg is bound.
   * {@link destroy} closes it. Null otherwise, so nothing is copied when nobody records.
   */
  private tap: CarrierTap | null = null;

  /**
   * The listen tap (`bridge/listen-tap.ts`, docs/listening.md LS8): while a supervisor listens, the
   * relay feeds it both legs, after its own write. Null otherwise, so a frame costs one read of this
   * field. Made by the first {@link openListenTap}, dropped when its last sink goes or it fails
   * (`tap_error`); the call's teardown ends it `call_ended` ({@link endListenTap}). A re-attach of the
   * agent's socket keeps it.
   */
  listenTap: ListenTap | null = null;

  /**
   * For providers that negotiate the media stream via a `start` frame (VoiceLink):
   * relay is gated until a valid `start` (correct codec/rate) is seen. Providers
   * that stream immediately start ready (the default). Set false at construction
   * for VoiceLink in the manager.
   */
  providerMediaReady: boolean = true;
  /** The carrier's stream has started on this call at least once (never reset by a drop). */
  carrierMediaCame = false;

  /**
   * Who waits for the carrier's media to be ready to play into ({@link whenCarrierMediaReady}):
   * told `true` by {@link noteCarrierMediaReady}, `false` by {@link destroy}. Each is told once.
   */
  private mediaReadyWaiters: Array<(ready: boolean) => void> = [];
  private destroyed = false;

  /**
   * Idempotent teardown lifecycle:
   *  - 'ending' is entered when we initiate a local hangup for a provider whose
   *    carrier leg is torn down by closing our WS (VoiceLink): we close the WS and
   *    WAIT for the carrier's `call.ended`/`call.completed` (or a timeout) before
   *    finalizing, so we never finalize while the PSTN leg may still be live.
   *  - `endHandled` is the final, once-only terminal claim (persist + release).
   */
  ending: boolean = false;
  /** The terminal intent captured when `ending` was entered, replayed at finalize. */
  pendingEnd: { status: WebRtcCallStatus; outcome?: string; errorCode?: string; errorMessage?: string } | null = null;
  private endConfirmationTimer: NodeJS.Timeout | null = null;

  /**
   * The progress row writes (`ringing`, `in_progress`) still in flight, which the
   * terminal write must follow. Each is its own pool query, and pg gives no order
   * between two connections: an `in_progress` UPDATE that has to open a new
   * connection lands AFTER a terminal UPDATE that found an idle one, leaving the row
   * `in_progress` with `ended_at` set. See {@link trackProgressWrite}.
   */
  private progressWrites: Promise<void> = Promise.resolve();

  /**
   * Register a progress write so {@link progressWritesSettled} waits for it. Issue it
   * in the same synchronous turn as the `isTearingDown` check that allowed it, so no
   * write can start after the terminal claim and escape the wait. Rejections are
   * the caller's to handle; the wait itself never throws.
   */
  trackProgressWrite<T>(write: Promise<T>): Promise<T> {
    const settled = write.then(() => undefined, () => undefined);
    this.progressWrites = Promise.all([this.progressWrites, settled]).then(() => undefined);
    return write;
  }

  /** Resolves once every progress write registered so far has settled. */
  progressWritesSettled(): Promise<void> {
    return this.progressWrites;
  }

  /**
   * Answer anchor (the connect moment) — set when the carrier reports the answer
   * (VoiceLink's stream `start` or the normalized `answer` event), with the PSTN
   * media-WS connect as a backstop if that report is dropped.
   * First-write-wins. Talk time is measured from here; 0 if never answered.
   */
  answeredAt: Date | null = null;

  /** Latched by {@link markBridged} the first time the bridge is announced. */
  private bridgeAnnounced: boolean = false;

  browserWs: WebSocket | null = null;
  pstnWs: WebSocket | null = null;

  /**
   * An opaque id the CALLER supplied at dial time, echoed back on every lifecycle
   * event. Deliberately generic — the bridge neither parses nor interprets it.
   *
   * It exists because a call's own id is not known until the DB insert returns,
   * i.e. not until `createBridgedCall` resolves — so a caller that correlates on
   * `callId` cannot have registered its mapping yet if the carrier answers
   * *during* the dial. That is not hypothetical: it is the exact race a fast
   * carrier produces, and it silently drops the `bridged` event. A correlation id
   * the caller already holds before dialing closes it.
   */
  correlationId: string | null = null;

  /**
   * Whether this session OWNS its browser WebSocket.
   *
   * `true` (the default): the socket exists only for this call and is closed at
   * teardown. No entry point here creates such a call.
   *
   * `false` — a **borrowed** socket supplied already-open by the caller, which is
   * every call here. The agent's station socket is opened once at shift start and
   * reused across hundreds of attempts, so closing it at the end of one call would
   * log the agent out after their first conversation. A borrowed socket is
   * *detached*, never closed.
   */
  browserWsOwned: boolean = true;

  /**
   * Whether a browser socket has EVER been attached to this call — set at the
   * first attach and never cleared.
   *
   * A monotonic fact, not a liveness one, and it exists because **`browserWs`
   * cannot answer this question**: the borrowed-socket close handler arms the
   * deferred-hangup window without nulling the reference (deliberately — the
   * reference is what `session.browserWs !== ws` compares against), so a dropped
   * socket and a bound one look identical through it, and a *never-bound* call
   * looks like neither only by accident of ordering.
   *
   * Two guards in {@link WebRtcBridgeManager} are unexpressible without it, and
   * they read it in opposite directions: a bind refuses a leg that IS bound (a
   * second bind would displace a live agent), and a re-attach refuses one that
   * is NOT (there is nothing to resume onto). Under late binding an unbound
   * session has `browserWsOwned === false`, `endHandled === false` and
   * `ending === false`, so every other guard a re-attach has passes.
   */
  browserLegBound: boolean = false;

  /**
   * Removes every listener this session attached to a **borrowed** browser
   * socket. Null for an owned socket, where closing the socket disposes of its
   * listeners anyway.
   *
   * This is the leak that matters: each attach registers `message`/`close`/
   * `error` per call, and a station socket carrying an 8-hour
   * shift would accumulate hundreds of live handler sets — inert at first, then a
   * `MaxListenersExceededWarning`, then genuinely ambiguous handling as a stale
   * session's `close` handler races the current one.
   */
  private browserLegTeardown: (() => void) | null = null;

  /**
   * The terminal outcome recorded when this call's browser leg closes mid-call,
   * captured at attach so a **re-attach** can restore exactly the same handling.
   * The caller's choice for a borrowed socket (`browser_hangup` otherwise). Held here rather than re-derived, because a re-attach that guessed
   * would settle a dropped agent's call under the wrong outcome.
   */
  browserHangupOutcome: string = 'browser_hangup';

  /**
   * How long this call is held open after a **borrowed** browser socket closes,
   * waiting for the same caller to re-attach (0 = no grace, close ⇒ hang up).
   *
   * The value is supplied by the caller at dial time and stored as given. The
   * bridge neither chooses it nor knows why it is what it is — that is the
   * dialer runtime's `DEFERRED_HANGUP_MS`, and since the dialer runtime depends on
   * the voice engine and never the reverse, this file must stay ignorant of it.
   */
  browserLegGraceMs: number = 0;

  /**
   * The in-process deferred-hangup timer, armed on a borrowed socket's close.
   *
   * **This cannot be a Redis TTL, and not merely by convention**: the
   * thing it defers is resuming media onto *this in-memory session*. If the
   * process died there is no session left to resume onto, so a key that survived
   * the process would be describing a resumption that can never happen. It is a
   * timer for the same reason `maxDurationTimer` is one.
   */
  private browserGraceTimer: NodeJS.Timeout | null = null;

  /**
   * The concurrency key (this call's id) under which the global + per-account
   * slots were acquired, and whether they're still held. Release is driven purely
   * from this flag (idempotent), never from a DB read.
   */
  concurrencyKey: string | null = null;
  slotsHeld: boolean = false;

  /** Set synchronously the first time end is claimed, so teardown is idempotent. */
  endHandled: boolean = false;

  /**
   * Whether this call opted into recording (the `record` flag at dial time, under
   * the account's recording ceiling). Set in `placeOutboundLeg`.
   */
  recordEnabled: boolean = false;
  /**
   * Whether the dial asked the carrier for answering-machine detection: the caller's
   * `machineDetection` on a carrier that declares it. Only such a call's machine verdict ends it
   * `machine` (`WebRtcBridgeManager`'s machine end). Set in `placeOutboundLeg`.
   */
  machineDetection: boolean = false;
  /**
   * Agency back-references, mirrored from the `agency_calls` row so teardown can
   * hand them on (the analysis hooks' `campaignId`) without re-reading it.
   *
   * `campaignId` is held as its own field rather than read off `correlationId`
   * (which happens to be the attempt id today) because that field is documented
   * as an opaque value the bridge must not interpret.
   */
  campaignId: string | null = null;
  agencyAttemptId: string | null = null;
  /** A soft-phone leg's `agency_manual_calls.id` (`origin = 'manual'`); null for a campaign leg. */
  manualCallId: string | null = null;
  /**
   * The browser-close grace window applies only once the carrier has answered
   * (a `manual` correlation: docs/softphone.md §4.1 step 4). Before the answer a
   * close hangs up at once. Set in `placeOutboundLeg`.
   */
  browserLegGraceAfterAnswerOnly: boolean = false;
  /**
   * The tenant carrier credential the call was placed on, mirrored from the row's
   * `telephony_credential_id` (pinned at insert, never updated: decision B20). Null =
   * the service's own carrier account. Teardown hangs up on this credential.
   */
  telephonyCredentialId: string | null = null;
  /** Finalized recording URL once the carrier's terminal webhook reports it. */
  recordingUrl: string | null = null;
  /**
   * Resolved max call duration (seconds), stored so it need not be re-read from
   * account settings. Set in `placeOutboundLeg`.
   */
  maxDurationSeconds: number | null = null;

  /**
   * Relay instrumentation — counts of media frames forwarded each direction and
   * the worst-case in-process relay dwell (receive→forward) in microseconds.
   * Lets us confirm the bridge's own relay overhead is sub-millisecond, so steady-state
   * mouth-to-ear latency can be attributed to the network/jitter buffers, not us.
   */
  browserToPstnFrames: number = 0;
  pstnToBrowserFrames: number = 0;
  maxRelayDwellMicros: number = 0;

  /**
   * The carrier this call runs on: its media protocol and hangup style. Null for a
   * provider name no carrier module answers to; such a session relays no audio.
   */
  readonly carrier: CarrierModule | null;

  /**
   * Per-session stateful codec between the carrier's wire audio and browser PCM16
   * 16 kHz — retains FIR history + decimation phase across frames so there are no
   * boundary clicks. Null exactly when {@link carrier} is.
   */
  readonly codec: CarrierMediaCodec | null;

  /**
   * The attached browser socket's media format (`bridge/browser-leg-media.ts`), read off
   * the socket at every attach — so a re-attach onto a reconnected socket that chose
   * another format switches the relay with it. `pcm16` until a socket is attached.
   */
  browserMediaFormat: BrowserLegMediaFormat = 'pcm16';

  /** Cuts carrier → browser `alaw8` audio into 20 ms messages. Reset at every attach. */
  readonly browserAlawFramer = new AlawFramer();

  /**
   * A-law 8 kHz ⇄ PCM16 16 kHz for an `alaw8` browser leg on a carrier whose wire audio
   * is NOT A-law: the browser side of the transcode, chained to {@link codec}. Created on
   * first use, so a passthrough call never builds one. (`VoicelinkTranscoder` is the
   * repo's stateful A-law ⇄ PCM16 16 kHz pair; nothing about it is VoiceLink's.)
   */
  private browserAlawTranscoder: VoicelinkTranscoder | null = null;

  /**
   * Browser media frames in the other format than this leg's (a binary frame on a
   * `pcm16` leg, a JSON `media` frame on an `alaw8` one) or of an unacceptable size,
   * dropped. Reported on the call's end line.
   */
  ignoredBrowserMediaFrames: number = 0;

  /**
   * Media frames for the browser leg (`droppedBrowserMediaFrames`) and the carrier
   * (`droppedPstnMediaFrames`) thrown away because the peer was not reading: its send
   * backlog was past the leg's soft limit (`utils/ws-backpressure.ts`). Reported on the
   * call's end line.
   */
  droppedBrowserMediaFrames: number = 0;
  droppedPstnMediaFrames: number = 0;

  private maxDurationTimer: NodeJS.Timeout | null = null;
  /** The ring deadline (`setRingDeadlineTimer`): cleared by the answer and by teardown. */
  private ringDeadlineTimer: NodeJS.Timeout | null = null;
  /** The wait for a carrier that opens its dropped media socket again (`setMediaWaitTimer`). */
  private mediaWaitTimer: NodeJS.Timeout | null = null;
  private readonly log;

  constructor(params: {
    callId: string;
    tenantId: string;
    accountId: string;
    callerId: string;
    destinationPhone: string;
    provider: string;
  }) {
    this.callId = params.callId;
    this.tenantId = params.tenantId;
    this.accountId = params.accountId;
    this.callerId = params.callerId;
    this.destinationPhone = params.destinationPhone;
    this.provider = params.provider;
    this.carrier = findCarrierModule(params.provider) ?? null;
    this.codec = this.carrier ? this.carrier.media.createCodec() : null;
    this.startedAt = new Date();
    this.log = createChildLogger({
      component: 'webrtc-bridge-session',
      callId: params.callId,
      tenantId: params.tenantId,
      accountId: params.accountId,
    });
  }

  /**
   * The call is settling: either the once-only terminal claim (`endHandled`) or the
   * VoiceLink `ending` limbo. Nothing may (re)open media, bind a leg or play a clip.
   */
  get isTearingDown(): boolean {
    return this.endHandled || this.ending;
  }

  /**
   * The status for a teardown WE initiate (hangup, max duration, shutdown, a lost
   * browser leg): an answered call is `completed`, an unanswered one we gave up on
   * is `canceled`.
   */
  localEndStatus(): WebRtcCallStatus {
    return this.answeredAt ? 'completed' : 'canceled';
  }

  /**
   * The status for a teardown the CARRIER side produced (the media stream closing
   * or stopping): an answered call is `completed`, an unanswered one `no_answer`.
   */
  remoteEndStatus(): WebRtcCallStatus {
    return this.answeredAt ? 'completed' : 'no_answer';
  }

  /**
   * True when the browser leg speaks the carrier's own wire audio (`alaw8` on VoiceLink):
   * media is relayed byte for byte, with no codec in either direction.
   */
  get browserMediaPassthrough(): boolean {
    return this.browserMediaFormat === 'alaw8' && this.carrier?.media.wireFormat === 'alaw8';
  }

  /** The browser-side A-law transcoder for a non-passthrough `alaw8` leg (created on first use). */
  browserAlawCodec(): VoicelinkTranscoder {
    this.browserAlawTranscoder ??= new VoicelinkTranscoder();
    return this.browserAlawTranscoder;
  }

  /** True once both legs' WebSockets are open and audio can flow. */
  get bothLegsConnected(): boolean {
    return (
      this.browserWs?.readyState === 1 /* OPEN */ &&
      this.pstnWs?.readyState === 1
    );
  }

  /**
   * Idempotent answer anchor (first write wins).
   *
   * Returns **true only on the write that actually anchored**, so a caller can
   * emit a one-shot "the carrier answered" observation without tracking that
   * itself. Three separate call sites anchor (VoiceLink stream start, the
   * normalized `answer` event, and the PSTN-socket backstop) and
   * on a given call several of them fire — an anchor observer keyed on anything
   * other than this return value would emit once per site.
   */
  markAnswered(): boolean {
    if (this.answeredAt === null) {
      this.answeredAt = new Date();
      // Answered: the ring deadline no longer applies.
      this.clearRingDeadlineTimer();
      return true;
    }
    return false;
  }

  /**
   * One-shot latch for the `bridged` announcement, the sibling of
   * {@link markAnswered}: **true only on the write that actually latched**, so a
   * caller can fire it at every moment that could have completed the bridge and
   * still announce it once.
   *
   * Three sites can complete a bridge (both legs live + media negotiated) and on
   * a late-binding VoiceLink call two of them fire in the same synchronous turn:
   * `handleProviderStart` sets `providerMediaReady`, anchors the answer — whose
   * `answered` listener BINDS the station socket re-entrantly, which announces
   * the bridge — and then reaches its own announcement line with everything
   * already true. Without the latch that call is announced twice, and the second
   * one is not cosmetic: the agency dialer's handler rewrites
   * `agency_call_attempts.bridged_at` with the later instant, which is one half
   * of the SQL abandonment predicate.
   *
   * A boolean rather than a `bridgedAt` timestamp, deliberately: the agency
   * dialer owns `bridged_at` and measures compliance from it, and a second
   * timestamp here would be a second answer to a question that must have one.
   */
  markBridged(): boolean {
    if (this.bridgeAnnounced) return false;
    this.bridgeAnnounced = true;
    return true;
  }

  /**
   * Resolves `true` once the carrier's media is negotiated on an open PSTN socket (so audio sent
   * now is heard), `false` if the session is torn down first. Already true, or already torn down,
   * resolves at once. Never rejects; teardown always settles it, so nothing waits past the call.
   */
  whenCarrierMediaReady(): Promise<boolean> {
    if (this.destroyed || this.endHandled) return Promise.resolve(false);
    if (this.providerMediaReady && this.pstnWs?.readyState === 1) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => { this.mediaReadyWaiters.push(resolve); });
  }

  /** The carrier's media is ready on an open PSTN socket: tell every {@link whenCarrierMediaReady} waiter. */
  noteCarrierMediaReady(): void {
    if (!this.providerMediaReady || this.pstnWs?.readyState !== 1) return;
    this.flushMediaReadyWaiters(true);
  }

  private flushMediaReadyWaiters(ready: boolean): void {
    const waiters = this.mediaReadyWaiters;
    this.mediaReadyWaiters = [];
    for (const resolve of waiters) resolve(ready);
  }

  /**
   * Connected talk time in whole seconds (0 if never answered), from the answer; for a call whose
   * talk starts at the bind ({@link talkCountsFromBind}: a connectable inbound call, held after our
   * answer) from {@link talkFrom}, and 0 while no agent was put through.
   */
  getTalkTimeSeconds(): number {
    const from = this.talkCountsFromBind ? this.talkFrom : this.answeredAt;
    if (from === null) return 0;
    return Math.round((Date.now() - from.getTime()) / 1000);
  }

  /** The tap installed now, if any. */
  get carrierTap(): CarrierTap | null {
    return this.tap;
  }

  /**
   * Install `tap`: it is fed the caller's media from now on, until {@link removeCarrierTap} or
   * {@link destroy} (which closes it). A tap already installed is closed first: one at a time.
   * On a session already destroyed it is closed at once.
   */
  installCarrierTap(tap: CarrierTap): void {
    this.closeCarrierTap();
    if (this.destroyed) {
      tap.close();
      return;
    }
    this.tap = tap;
  }

  /** Remove `tap` if it is the one installed (without closing it: its owner is done with it). */
  removeCarrierTap(tap: CarrierTap): void {
    if (this.tap === tap) this.tap = null;
  }

  private closeCarrierTap(): void {
    const tap = this.tap;
    this.tap = null;
    if (!tap) return;
    try {
      tap.close();
    } catch (err) {
      this.log.error({ err }, 'Error closing a carrier tap');
    }
  }

  /**
   * Whether the bridge was announced (`markBridged`): both legs were live with the carrier's media
   * negotiated, once. Stays true through an agent's dropped socket and its re-attach.
   */
  get bridged(): boolean {
    return this.bridgeAnnounced;
  }

  /**
   * End the listen tap, if there is one, with `reason` (every sink closed) and drop it. The call is
   * settling (LS15 f): `WebRtcBridgeManager` calls this as a hangup of ours starts waiting for the
   * carrier (`ending`) and at the top of the terminal teardown, so nothing either party says after
   * the hangup reaches a listener; {@link destroy} calls it too. Never throws.
   */
  endListenTap(reason: ListenTapEndReason): void {
    const tap = this.listenTap;
    this.listenTap = null;
    tap?.end(reason);
  }

  /**
   * Attach a listener's sink to this call's listen tap, making the tap on the first. The caller
   * (`WebRtcBridgeManager.openListenTap`) has checked the call is bridged and has a carrier.
   */
  openListenTap(sink: ListenSink, faultBudget: number): ListenTapHandle {
    let tap = this.listenTap;
    if (!tap) {
      tap = new ListenTap({
        callId: this.callId,
        carrierMedia: this.carrier!.media,
        faultBudget,
        onIdle: (idle) => {
          if (this.listenTap === idle) this.listenTap = null;
        },
      });
      this.listenTap = tap;
    }
    return tap.addSink(sink);
  }

  /** Total call duration (create → now) in whole seconds. */
  getDurationSeconds(): number {
    return Math.round((Date.now() - this.startedAt.getTime()) / 1000);
  }

  /**
   * Arm the bounded fallback that finalizes teardown if the carrier never confirms
   * `call.ended` after a local hangup. Idempotent (clears any prior timer).
   */
  setEndConfirmationTimer(seconds: number, onTimeout: () => void): void {
    this.clearEndConfirmationTimer();
    this.endConfirmationTimer = setTimeout(() => {
      this.log.warn({ seconds }, 'WebRTC carrier end-confirmation timeout — finalizing');
      onTimeout();
    }, seconds * 1000);
  }

  clearEndConfirmationTimer(): void {
    if (this.endConfirmationTimer) {
      clearTimeout(this.endConfirmationTimer);
      this.endConfirmationTimer = null;
    }
  }

  setMaxDurationTimer(seconds: number, onTimeout: () => void): void {
    this.clearMaxDurationTimer();
    this.maxDurationTimer = setTimeout(() => {
      this.log.warn({ seconds }, 'WebRTC call max duration reached');
      onTimeout();
    }, seconds * 1000);
  }

  clearMaxDurationTimer(): void {
    if (this.maxDurationTimer) {
      clearTimeout(this.maxDurationTimer);
      this.maxDurationTimer = null;
    }
  }

  /**
   * Arm the pre-answer deadline: `onTimeout` runs `seconds` from now unless the call is
   * answered ({@link markAnswered}) or torn down first. Idempotent.
   */
  setRingDeadlineTimer(seconds: number, onTimeout: () => void): void {
    this.clearRingDeadlineTimer();
    this.ringDeadlineTimer = setTimeout(() => {
      this.ringDeadlineTimer = null;
      onTimeout();
    }, seconds * 1000);
  }

  clearRingDeadlineTimer(): void {
    if (this.ringDeadlineTimer) {
      clearTimeout(this.ringDeadlineTimer);
      this.ringDeadlineTimer = null;
    }
  }

  /**
   * Claim a borrowed browser socket for this call: release anything previously
   * attached, mark the leg not-owned, and hold the reference.
   *
   * Two steps, because the close-handler's `session.browserWs !== ws` guard must
   * already be satisfiable when the manager registers it — so the reference is
   * claimed here and {@link setBrowserLegTeardown} records how to undo the
   * registration afterwards.
   */
  adoptBorrowedBrowserLeg(ws: WebSocket): void {
    this.releaseBrowserLeg();
    this.browserWsOwned = false;
    this.browserWs = ws;
    // Every borrowed attach — dial-time, late bind, re-attach — comes through
    // here, so this is the one place {@link browserLegBound} cannot be forgotten.
    this.browserLegBound = true;
    // And the one place the leg's format is learned: the socket's own, so a reconnect
    // that chose another format switches the relay. A tail held back for the previous
    // socket is not this one's to receive.
    this.browserMediaFormat = browserLegMediaFormatOf(ws);
    this.browserAlawFramer.reset();
    // A supervisor listening keeps listening: only the agent leg's own tap state starts afresh.
    this.listenTap?.resetAgentLeg();
  }

  /**
   * Declare the browser leg **borrowed but not yet bound**: the caller will
   * supply its socket later — at the carrier answer — rather than at dial time.
   * `browserWs` stays null, so nothing is attached and nothing relays.
   *
   * This sets exactly what {@link adoptBorrowedBrowserLeg} sets apart from the
   * socket itself, and the reason it is a separate call rather than a null
   * argument to that one is that there is no listener registration to undo here.
   *
   * It deliberately leaves {@link browserLegBound} false, which is the other
   * half of the contract: a socket-less call is not merely un-relayed, it is a
   * call a **re-attach must refuse** (see
   * `WebRtcBridgeManager.reattachBorrowedBrowserLeg`), because resuming onto a
   * call that is still ringing is exactly the ringing-panel behaviour late
   * binding exists to remove.
   *
   * **`browserWsOwned = false` from birth is the load-bearing part**, because it
   * is what makes the ownership guards correct for a call that has no socket yet
   * — they read ownership, not the socket:
   *
   *  - `WebRtcBridgeManager.bindBorrowedBrowserLeg` refuses a leg that IS owned,
   *    so the answer-time bind works on this call and nowhere else.
   *  - `WebRtcBridgeManager.reattachBorrowedBrowserLeg` refuses a leg that IS
   *    owned, so the wifi-blip path starts working on this call the instant a
   *    socket is bound, with no third state to teach it about.
   *
   * Leaving the default `true` until the bind would refuse the bind itself and
   * invert the re-attach guard for the whole ring window — which is precisely the
   * window this mode exists to cover.
   */
  markBorrowedUnbound(hangupOutcome: string, graceMs: number): void {
    this.browserWsOwned = false;
    this.browserHangupOutcome = hangupOutcome;
    this.browserLegGraceMs = graceMs;
  }

  /** Record how to remove the listeners just attached to a borrowed socket. */
  setBrowserLegTeardown(teardown: () => void): void {
    this.browserLegTeardown = teardown;
  }

  /** True while a dropped borrowed socket is inside its re-attach window. */
  get browserLegGraceArmed(): boolean {
    return this.browserGraceTimer !== null;
  }

  /**
   * Arm the deferred hangup: hold the call open for `ms` waiting for a re-attach.
   * Idempotent — a second close inside an armed window restarts nothing, because
   * the window is anchored on the FIRST drop. A flapping socket that re-armed on
   * every close could hold a customer on silence indefinitely, which is precisely
   * the bound the window exists to impose.
   */
  armBrowserLegGrace(ms: number, onExpiry: () => void): void {
    if (this.browserGraceTimer) return;
    this.browserGraceTimer = setTimeout(() => {
      this.browserGraceTimer = null;
      this.log.warn({ graceMs: ms }, 'Borrowed browser leg did not re-attach — hanging up');
      onExpiry();
    }, ms);
    // Never hold the event loop open for a grace window.
    this.browserGraceTimer.unref?.();
  }

  /** Disarm the deferred hangup. Returns whether one was actually armed. */
  clearBrowserLegGrace(): boolean {
    if (!this.browserGraceTimer) return false;
    clearTimeout(this.browserGraceTimer);
    this.browserGraceTimer = null;
    return true;
  }

  /**
   * Detach the browser leg WITHOUT closing it: run the per-attempt listener
   * teardown and drop our reference. Idempotent, and a no-op for an owned socket
   * (which registers no teardown). This is the counterpart of
   * {@link setBorrowedBrowserLeg} and the reason a station socket survives an
   * attempt — after it, the socket has exactly the listeners it had before the
   * attempt began.
   */
  releaseBrowserLeg(): void {
    const teardown = this.browserLegTeardown;
    this.browserLegTeardown = null;
    if (teardown) {
      try {
        teardown();
      } catch (err) {
        this.log.error({ err }, 'Error detaching borrowed WebRTC browser leg');
      }
    }
  }

  /**
   * Arm the wait for a carrier's dropped media socket to come back (docs/gossip.md GS14):
   * `onTimeout` runs `ms` from now unless a valid `start` resumes the stream
   * ({@link clearMediaWaitTimer}) or the call is torn down first. Arming again starts it afresh.
   */
  setMediaWaitTimer(ms: number, onTimeout: () => void): void {
    this.clearMediaWaitTimer();
    this.mediaWaitTimer = setTimeout(() => {
      this.mediaWaitTimer = null;
      onTimeout();
    }, ms);
  }

  clearMediaWaitTimer(): void {
    if (this.mediaWaitTimer) {
      clearTimeout(this.mediaWaitTimer);
      this.mediaWaitTimer = null;
    }
  }

  /** Whether the call is waiting for its carrier's media socket to come back. */
  get awaitingMedia(): boolean {
    return this.mediaWaitTimer !== null;
  }

  /**
   * Close the WebSockets we own and clear timers. Safe to call more than once.
   *
   * A **borrowed** browser socket is detached rather than closed: it belongs
   * to the caller, outlives this call, and closing it would end the agent's shift.
   */
  destroy(): void {
    this.destroyed = true;
    this.flushMediaReadyWaiters(false);
    // Whatever the bridge plays to the caller stops, and a recording learns the caller is gone.
    this.carrierPlayback?.stop();
    this.carrierPlayback = null;
    this.closeCarrierTap();
    // Every listener hears the call end, if the teardown has not ended them already.
    this.endListenTap('call_ended');
    this.clearMaxDurationTimer();
    this.clearRingDeadlineTimer();
    this.clearEndConfirmationTimer();
    this.clearMediaWaitTimer();
    // A call that ends for any other reason while a dropped socket is still
    // inside its window must not fire a hangup afterwards.
    this.clearBrowserLegGrace();
    // Capture before releaseBrowserLeg() clears the reference; a borrowed browser
    // socket is deliberately absent from the close list.
    const owned: (WebSocket | null)[] = [this.browserWsOwned ? this.browserWs : null, this.pstnWs];
    this.releaseBrowserLeg();
    for (const ws of owned) {
      if (ws) {
        try {
          if (ws.readyState === ws.OPEN) ws.close();
        } catch (err) {
          this.log.error({ err }, 'Error closing WebRTC bridge WebSocket');
        }
      }
    }
    this.browserWs = null;
    this.pstnWs = null;
    this.log.info({ browserWsOwned: this.browserWsOwned }, 'WebRTC bridge session destroyed');
  }
}
