// Carrier-adapter types used by the VoiceLink adapter, its webhook normaliser and the
// WebRTC bridge.
import type { CarrierTerminalOutcome } from './carrier-module.js';

export interface OutboundCallRequest {
  callId: string;
  to: string;
  from: string;
  webhookUrl: string;
  statusCallbackUrl: string;
  /**
   * Explicit media-stream WebSocket URL for providers that bake the stream URL
   * into the dial request (rather than delivering it via answer XML). Set by the
   * WebRTC bridge so a VoiceLink leg streams to the bridge's dedicated
   * `/webrtc-call/:id/pstn-stream` endpoint. Ignored by providers that stream
   * via answer XML.
   */
  mediaStreamUrl?: string;
  maxDuration: number;
  /**
   * Ask the carrier to tell a person from an answering machine before it answers the call to us
   * (docs/predictive.md stage 8, `docs/carriers.md` "Answering-machine detection"). Synchronous
   * on every carrier that declares it: the carrier holds the answer callback until its verdict
   * (at most {@link MACHINE_DETECTION_MAX_SECONDS}), and the callback carries it. Sent only by an
   * adapter whose carrier declares `machineDetection`; ignored by the others (the bridge asks
   * only on such a carrier).
   */
  machineDetection?: boolean;
  enableRecording?: boolean;
  headers?: Record<string, string>;
  /**
   * Aborted when the dial is no longer wanted: the call was torn down while the dial was
   * still on its way out. An adapter that can hold a dial before sending it (a
   * calls-per-second gate) checks it before the carrier request and then sends nothing,
   * rejecting with `CarrierDialAbortedError` (an unplaced leg). An adapter that sends at
   * once may ignore it: the bridge hangs up whatever was placed once the dial returns.
   */
  signal?: AbortSignal;
}

/**
 * What a carrier hands back at dial time.
 *
 * The two ids are deliberately separate because not every carrier can name the
 * CALL at dial time. Plivo's create-call returns only a `request_uuid` — the
 * `call_uuid` that every subsequent operation (hangup, CDR, transfer, record)
 * requires does not exist until the call connects and reaches us on a webhook.
 * Collapsing the two would put a request id in a slot the hangup URL builds
 * from, and Plivo documents that a hangup with no call id disconnects EVERY
 * ongoing call on the account — so the distinction is a safety property, not
 * bookkeeping.
 */
export interface InitiateCallResult {
  /**
   * Carrier id for the CALL itself. Empty string when the provider cannot
   * supply one at dial time; the bridge backfills `provider_call_id` from the
   * carrier's own ids once they arrive (media-stream `start` frame or webhook).
   */
  providerCallId: string;
  /**
   * Provider id for the dial REQUEST, when the carrier distinguishes it from
   * the call id. Plivo: `request_uuid` — the only handle that exists before the
   * call connects, and the only id `DELETE /Request/{uuid}/` accepts.
   */
  providerRequestId?: string;
  /**
   * The call is already over: the far side refused it before it rang and the carrier said how
   * in the answer to the dial (docs/gossip.md GS12). No callback follows, so the bridge ends the
   * call at once with this outcome, sends no hang-up and arms no ring deadline. Absent on every
   * carrier whose terminal always comes as a callback.
   */
  settled?: CarrierTerminalOutcome;
}

export interface AnswerResponseOptions {
  enableRecording?: boolean;
  recordingCallbackUrl?: string;
  /**
   * Max recording length in seconds. Defaults to a provider-internal cap; pass the
   * call's max-duration so long calls (e.g. WebRTC human bridges up to several
   * hours) aren't silently truncated mid-recording.
   */
  recordingMaxLengthSeconds?: number;
  /**
   * The call's max duration in seconds. A carrier that streams via answer XML bounds
   * the stream by it, beside the dial's own time limit. Omitted: the carrier's default.
   */
  maxDurationSeconds?: number;
}

/**
 * The longest a carrier's answering-machine detection may hold a call before it answers it to us,
 * in seconds (Plivo's `machine_detection_time` in ms, Twilio's `MachineDetectionTimeout`). The
 * customer hears silence for this long at most after picking up, before our answer, the agent's
 * pick and the abandonment grace (docs/predictive.md stage 8): a person's verdict usually comes
 * sooner. Four seconds: long enough for a greeting to be told from a "Hello?", short enough that
 * a person is still there.
 */
export const MACHINE_DETECTION_MAX_SECONDS = 4;

/** A carrier's own HTTP request to us, as needed to verify its signature. */
export interface CarrierHttpRequest {
  method: 'GET' | 'POST';
  /** The full public URL the carrier called (our env webhook origin + path + query). */
  url: string;
  /** Parsed form/body params (string values). */
  params: Record<string, string>;
  /** Request headers; looked up case-insensitively. */
  headers: Record<string, string | undefined>;
}

export interface CallEvent {
  providerCallId: string;
  callId: string;
  /**
   * The carrier that sent this event, when the parser knows it. Optional:
   * absent means "unknown", and readers
   * must treat it so — it only lets a hot path skip work that cannot apply.
   */
  provider?: string;
  eventType: 'answer' | 'hangup' | 'ringing' | 'machine' | 'dtmf' | 'error';
  timestamp: Date;
  metadata: Record<string, unknown>;
  direction?: 'inbound' | 'outbound';
}

export interface ProviderCallStatus {
  status: string;           // Provider-native status (e.g. 'completed', 'failed', 'busy', 'no-answer')
  duration?: number;        // Call duration in seconds
  errorCode?: string;
  errorMessage?: string;
  /**
   * How the call ended, for an adapter that classifies the state it reads itself
   * (docs/gossip.md §5). Absent: the call has not ended, or the carrier's lifecycle reads `status`.
   */
  ended?: CarrierTerminalOutcome;
}

export interface AnnouncementResponseParams {
  type: 'tts' | 'audio';
  text?: string;
  audioUrl?: string;
  voice?: string;
  language?: string;
}

// ─── IVR-specific types ──────────────────────────────────────────────────

export interface IvrGatherParams {
  prompt?: string;
  audioUrl?: string;
  voice?: string;
  language?: string;
  numDigits: number;
  timeoutSeconds: number;
  finishOnKey?: string;
  actionUrl: string;
}

export interface IvrPlayParams {
  text?: string;
  audioUrl?: string;
  voice?: string;
  language?: string;
  loop?: number;
}

export interface IvrHangupParams {
  message?: string;
  voice?: string;
  language?: string;
}

export type IvrStepRenderParams =
  | { type: 'gather'; params: IvrGatherParams; noInputUrl: string }
  | { type: 'play'; params: IvrPlayParams; redirectUrl: string }
  | { type: 'hangup'; params: IvrHangupParams }
  | { type: 'redirect'; url: string };

// ─── Provider capabilities ───────────────────────────────────────────────

/**
 * Carrier facts a caller cannot infer from the interface, declared per adapter.
 *
 * A question about what the carrier can actually do belongs on the adapter that
 * knows the answer, not in a `provider === 'voicelink'` branch inside a caller.
 * A capability here is a **property of an operation that every adapter already
 * implements**, so it cannot be expressed as an optional method — `endCall`
 * exists on every adapter, and for some carriers it cannot do what its name says.
 */
export interface ProviderCapabilities {
  /**
   * Whether `endCall` tears down a leg the far end has NOT answered yet.
   *
   * False for an adapter whose `endCall` is a no-op or a throw, and for one
   * whose hangup needs an id the carrier only reveals after the answer. A false
   * here means a locally-initiated teardown during ring **leaves the customer's
   * phone ringing** with no lever to recall it: the pilot on 2026-09-08 dialled,
   * the agent dismissed the ringing call at +5.4s, and the customer answered into
   * a console nobody was watching (callId `064836f1-8915-49f8-9c5a-c741f3cdd2af`).
   */
  readonly cancelRinging: boolean;
  /**
   * Whether `initiateCall` only QUEUES the lead at the carrier rather than
   * dialling it. VoiceLink's `add_lead` appends to the bot's outbound queue and
   * returns an `outbound_queue_id`; the carrier dials when a channel frees up,
   * which under load is minutes later. A true here means no deadline may be
   * anchored on dispatch as though the phone were already ringing: callers give
   * such a call `QUEUED_DIAL_PICKUP_TIMEOUT_SECONDS` to be picked up, then run
   * their ordinary cap from answer.
   *
   * Optional and false when absent: an adapter whose create-call request places
   * the call keeps dispatch-anchored deadlines.
   */
  readonly queuesOutboundDials?: boolean;
  /**
   * How long the carrier itself lets an unanswered dial ring before it gives up, in seconds,
   * when the adapter sets that limit on every dial (Plivo's `ring_timeout`). The bridge then
   * holds no unanswered call much past it: if neither an answer nor the carrier's terminal has
   * been seen {@link RING_DEADLINE_MARGIN_SECONDS} after it (a lost callback), it asks the
   * carrier for the call's state and ends it (`WebRtcBridgeManager`'s ring deadline).
   *
   * Optional, and absent means no such deadline (VoiceLink: its `add_lead` only queues the
   * dial, and its terminal webhook is the end); such a call keeps only the max duration.
   */
  readonly ringTimeoutSeconds?: number;
  /**
   * Whether the adapter can start recording a live call it did not record from its answer
   * ({@link TelephonyProvider.startRecording}: Plivo's Record API). The bridge records a
   * connectable inbound call this way once an agent is put through, so the time the caller spent
   * on hold is never recorded. Optional and false when absent: such a carrier's inbound calls are
   * not recorded.
   */
  readonly recordsOnDemand?: boolean;
}

/** What {@link TelephonyProvider.startRecording} sends to the carrier. */
export interface StartRecordingRequest {
  /** Where the carrier posts the finished recording (our recording callback, with its webhook token). */
  callbackUrl: string;
  /** The longest the recording runs, in seconds. */
  timeLimitSeconds: number;
}

/** Read of {@link ProviderCapabilities.recordsOnDemand}: false when undeclared or when the method is missing. */
export function recordsOnDemand(provider: Pick<TelephonyProvider, 'capabilities' | 'startRecording'>): boolean {
  return provider.capabilities?.recordsOnDemand === true && typeof provider.startRecording === 'function';
}

/**
 * How long past a carrier's own ring timeout ({@link ProviderCapabilities.ringTimeoutSeconds})
 * the bridge waits for the answer or the carrier's terminal before it ends the call itself:
 * room for the create-call's own latency and a terminal callback in flight.
 */
export const RING_DEADLINE_MARGIN_SECONDS = 30;

/**
 * Fail-closed read of {@link ProviderCapabilities.cancelRinging}.
 *
 * An adapter that has not answered the question is treated as **unable** to
 * cancel, because the two ways of being wrong are not symmetric: assume it can
 * and a real customer's phone rings with nobody behind it, assume it cannot and
 * we log a warning we did not need.
 */
export function canCancelRinging(provider: Pick<TelephonyProvider, 'capabilities'>): boolean {
  return provider.capabilities?.cancelRinging === true;
}

/** Read of {@link ProviderCapabilities.queuesOutboundDials}; false when undeclared. */
export function queuesOutboundDials(provider: Pick<TelephonyProvider, 'capabilities'>): boolean {
  return provider.capabilities?.queuesOutboundDials === true;
}

// ─── Provider interface ──────────────────────────────────────────────────

export interface TelephonyProvider {
  readonly name: string;
  /**
   * Carrier facts about this adapter's own operations. See
   * {@link ProviderCapabilities}.
   *
   * **Optional, and that is a deliberate trade-off rather than an oversight.**
   * Test doubles for `TelephonyProvider` are hand-written stub objects, and
   * making this required would churn every one of them. The cost is that a new
   * adapter forgetting to declare
   * it compiles: the omission is caught by a test over the adapter registry
   * (`test/unit/telephony/provider-capabilities.test.ts`) instead of by `tsc`,
   * and `canCancelRinging` fails closed in the meantime.
   */
  readonly capabilities?: ProviderCapabilities;
  initiateCall(req: OutboundCallRequest): Promise<InitiateCallResult>;
  endCall(providerCallId: string): Promise<void>;
  getMediaStreamConfig(providerCallId: string): Promise<MediaStreamConfig>;
  parseWebhookEvent(rawBody: unknown, headers: Record<string, string>): CallEvent;
  generateAnswerResponse(callId: string, streamUrl: string, options?: AnswerResponseOptions): string;
  generateAnnouncementResponse(params: AnnouncementResponseParams): string;
  generateIvrResponse(steps: IvrStepRenderParams[]): string;
  getCallStatus(providerCallId: string): Promise<ProviderCallStatus>;
  getRecordingUrl(providerCallId: string): Promise<string | null>;
  validateWebhookSignature(rawBody: string, signature: string): boolean;
  /**
   * Cancel a dial the far end has not answered, by the dial REQUEST id
   * ({@link InitiateCallResult.providerRequestId}). Optional: a carrier whose dial
   * returns the call id at once hangs up a ringing leg with `endCall`.
   * `not_found`: the carrier no longer holds the request (answered, ended or never queued).
   */
  cancelDialRequest?(providerRequestId: string): Promise<'canceled' | 'not_found'>;
  /**
   * Verify a carrier callback's signature against this adapter's secret(s). Optional:
   * absent means the carrier signs nothing and the URL token is the only check.
   */
  verifyCarrierRequest?(req: CarrierHttpRequest): boolean;
  /**
   * Start recording a live call by the carrier's own call id; the recording is posted to
   * `callbackUrl` when it is ready. Optional, with {@link ProviderCapabilities.recordsOnDemand}.
   * Resolves the carrier's id for the recording (null when it names none); throws when the
   * carrier refused or could not be asked.
   */
  startRecording?(carrierCallId: string, req: StartRecordingRequest): Promise<{ recordingId: string | null }>;
  /**
   * Bound a live call's length on the carrier's side, by the carrier's own call id: the call ends
   * there at `maxSeconds` from its start even if our hangup never arrives. Optional: for a carrier
   * whose answer to an inbound call cannot carry such a limit (Plivo's `streamTimeout` does;
   * Twilio's TwiML has none, so its call gets a `TimeLimit` by REST). The bridge calls it once when
   * an inbound call is put through to an agent, best effort. Throws when the carrier refused or
   * could not be asked.
   */
  limitCallDuration?(carrierCallId: string, maxSeconds: number): Promise<void>;
}

export interface MediaStreamConfig {
  type: 'websocket' | 'rtp';
  url?: string;
  rtpHost?: string;
  rtpPort?: number;
  codec: 'pcmu' | 'pcma' | 'opus' | 'pcm16';
  sampleRate: number;
  direction: 'both' | 'send' | 'receive';
}
