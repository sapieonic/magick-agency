// The WebRTC bridge: a carrier's PSTN leg (VoiceLink, or Plivo on a tenant's own
// account) ⇄ the agent's browser (station) socket, no AI pipeline. The constructor takes `TelephonyGuardHost` for capacity; analysis is reached
// only through the analysis seam (`getBridgeAnalysisHooks()`, docs/seams.md). Max
// duration comes from `account_settings.webrtc_max_duration_seconds`, and the default
// provider is `voicelink`. The members the dialer runtime calls (onLifecycle,
// createBridgedCall, createUnboundBridgedCall, bindBorrowedBrowserLeg,
// reattachBorrowedBrowserLeg, forceEndWithOutcome, playClipToCarrierThenHangUp,
// getActiveCallIds, hasActiveCall, gracefulShutdown) and the exported types are a fixed seam, pinned by
// `test/unit/core/webrtc-bridge-seam-contract.test.ts`. The inbound members
// (acceptInboundCall, playClipSequenceThenHangUp, playInboundHold, stopInboundHold,
// recordInboundAudio: docs/inbound.md §3, §5) are part of that seam too, as is openListenTap
// (a supervisor listening in: docs/listening.md).
import crypto from 'node:crypto';
import { releaseTelephonyLease } from './telephony-release.js';
import type Redis from 'ioredis';
import type WebSocket from 'ws';
import { config } from '../config/index.js';
import { createChildLogger } from '@magick-agency/observability';
import { TelephonyProviderRegistry } from '../telephony/factory.js';
import { getTelephonyCredentialService } from '../telephony/credentials/index.js';
import { WebhookUrlBuilder } from './webhook-url-builder.js';
import { readTtsPcm } from '../tts/tts-file-cache.js';
import { PacedAudioStreamer, type PacedStreamSink } from './paced-audio-streamer.js';
import { WebRtcBridgeSession, type CarrierTap } from './webrtc-bridge-session.js';
import { holdTonePcm16, recordBeepPcm16 } from './bridge/hold-tone.js';
import { webrtcCallRepository } from '@magick-agency/db/repositories/agency-call.repository';
import { accountSettingsRepository } from '@magick-agency/db/repositories/account-settings.repository';
import { getBridgeAnalysisHooks } from '../seams/bridge-analysis-hooks.js';
import { getTenantAccessGate } from '../seams/tenant-access-gate.js';
import { admitOutboundLeg } from '../seams/dialling-policy.js';
import { TENANT_ACCESS_REFUSAL_MESSAGE } from '@magick-agency/contracts/api/platform/tenant-access';
import { auditLogger } from '../audit/audit-logger.js';
import {
  trackWebrtcCallInitiated, trackWebrtcCallCompleted,
  type WebrtcCallEndedBy,
} from '../analytics/posthog.js';
import { canCancelRinging, recordsOnDemand, RING_DEADLINE_MARGIN_SECONDS } from '../telephony/types.js';
import { withTimeoutOr } from '../utils/with-timeout.js';
import { findCarrierModule, signsMediaUpgrade } from '../telephony/carrier-modules.js';
import { carrierDetectsMachines, carrierHasServiceAccount } from '../telephony/carrier-catalog.js';
import { carrierRecordsCalls } from '../telephony/carrier-recording.js';
import { serviceAccountDialReady } from '../telephony/carrier-dial-readiness.js';
import type { CarrierEventFacts, CarrierFault, CarrierTerminalOutcome, TrunkRefusal } from '../telephony/carrier-module.js';
import type { TelephonyGuardHost } from './telephony-guard-host.js';
import type { CallEvent, ProviderCallStatus, TelephonyProvider } from '../telephony/types.js';
import type { WebRtcCallRecord, WebRtcCallStatus } from '@magick-agency/db/models/agency-call.model';
import {
  WebRtcCallError,
  type ClipSequenceResult,
  type InboundAudioRecording,
  type InboundHoldOptions,
  type InboundHoldResult,
  type InboundRecordOptions,
  type ListenSink,
  type OpenListenTapResult,
  type ListenTapOpenOptions,
  type WebRtcBridgedCallParams,
  type WebRtcCallCorrelation,
  type WebRtcInboundAcceptance,
  type WebRtcInboundCallParams,
  type WebRtcLifecycleEvent,
  type WebRtcLifecycleListener,
  type WebRtcOutboundParams,
} from './bridge/bridge-types.js';
import { BridgeWsTokens, type WsTokenPurpose } from './bridge/ws-tokens.js';
import { admitBridgeCall } from './bridge/admission.js';
import { UnrequestedRecordings } from './bridge/unrequested-recording.js';
import {
  RECORDING_RECOVERY_BATCH, RECORDING_RECOVERY_INTERVAL_MS, RECORDING_RECOVERY_PASS_MAX, RecordingRecoveryQueue,
} from './bridge/recording-recovery.js';
import { isAcceptableAlawMessage, rawDataToBuffer } from './bridge/browser-leg-media.js';
import { LISTEN_TAP_DEFAULT_FAULT_BUDGET } from './bridge/listen-tap.js';
import {
  RELAY_DWELL_SAMPLE_EVERY, trackCarrierDialRefusal, trackRelayDwell, trackTenantDialPlaced, trackTenantTalkSeconds,
  trackWebsocketSendBackpressure,
} from '@magick-agency/observability/metrics/voice';
import {
  CarrierDialNotSentError, carrierAuthRejectionReason, isCarrierDialAborted, isDialOutcomeUnknown, unknownDialCallId,
} from '../telephony/carrier-errors.js';
import {
  CARRIER_MEDIA_LIMITS, closeForSendBacklog, sendVerdict, STATION_ALAW8_LIMITS, STATION_PCM16_LIMITS,
} from '../utils/ws-backpressure.js';
import { buildCarrierUrls, type CarrierUrls } from './bridge/carrier-urls.js';
import {
  carrierInitFailureErrorCode, carrierUnplacedRefusal, CREDENTIAL_UNAVAILABLE, isCredentialUnavailable, unplacedRefusalError, type UnplacedRefusal,
} from './bridge/dial-refusals.js';

/**
 * What a carrier that streams via its answer response (`mediaUrlInDialRequest: false`)
 * is answered with when the far end picks up: the stream to open, and the recording to
 * run (`WebRtcBridgeManager.answerCarrierCall`). The route renders it with the adapter.
 */
export interface CarrierAnswerPlan {
  streamUrl: string;
  enableRecording: boolean;
  recordingCallbackUrl?: string;
  maxDurationSeconds?: number;
}

/**
 * What the bridge plays to an inbound caller ({@link WebRtcBridgeManager.playInboundHold}, a
 * recording's prompt): `stop` is synchronous and final; `play` streams one clip (or loops it)
 * until it ends, the leg goes or the playback is stopped.
 */
interface CarrierPlayback {
  readonly stopped: boolean;
  stop(): void;
  play(clip: { buffer: Buffer; byteRate: number }, loop: boolean): Promise<void>;
}

/** A recording that captured nothing. */
function noRecording(result: InboundAudioRecording['result']): InboundAudioRecording {
  return { result, pcm16: Buffer.alloc(0), sampleRate: INBOUND_RECORDING_SAMPLE_RATE, seconds: 0 };
}

/**
 * One call's telephony slots, held under its concurrency key (`WebRtcBridgeManager.heldLeases`).
 * `credentialId`: the tenant carrier account it was admitted on (CR13), null on the service's
 * own account, so a release hands that account's own slot back too.
 */
export interface HeldLease {
  callId: string;
  concurrencyKey: string;
  tenantId: string;
  accountId: string;
  provider: string;
  credentialId: string | null;
}

/** A change in the telephony slots this process holds (`WebRtcBridgeManager.observeLeases`). */
export type LeaseChange =
  | { op: 'held'; lease: HeldLease }
  | { op: 'released'; concurrencyKey: string };

export {
  WebRtcCallError,
  type ClipSequenceResult,
  type InboundAudioRecording,
  type InboundHoldOptions,
  type InboundHoldResult,
  type InboundRecordOptions,
  type ListenSendResult,
  type ListenSink,
  type ListenTapEndReason,
  type ListenTapHandle,
  type ListenTapOpenOptions,
  type ListenTapRefusal,
  type ListenTapStats,
  type OpenListenTapResult,
  type WebRtcInboundAcceptance,
  type WebRtcInboundCallParams,
  type WebRtcBridgedCallParams,
  type WebRtcCallCorrelation,
  type WebRtcLifecycleEvent,
  type WebRtcLifecycleListener,
  type WebRtcOutboundParams,
  type WebRtcRejectReason,
} from './bridge/bridge-types.js';
export { MINTED_WS_TOKEN_CAP } from './bridge/ws-tokens.js';

const log = createChildLogger({ component: 'webrtc-bridge-manager' });

/** Map a terminal teardown to the analytics "who ended it" dimension. */
function webrtcEndedBy(opts: { status: WebRtcCallStatus; outcome?: string; errorCode?: string }): WebrtcCallEndedBy {
  if (opts.errorCode || opts.outcome === 'telephony_init_failed') return 'error';
  switch (opts.outcome) {
    case 'ended_by_user':
    case 'browser_hangup':
    // An agency agent's station socket dropping mid-call is the human end of the
    // call going away — the same dimension as a browser hangup, not an error.
    case 'agent_disconnected':
      return 'user';
    case 'max_duration_reached':
    case 'service_shutdown':
    case 'edge_lost':
    case 'system_rebooted':
    case 'stuck_active_call':
      return 'system';
    case 'pstn_stream_closed':
    case 'remote_hangup':
      return 'remote';
  }
  if (opts.status === 'no_answer' || opts.status === 'busy' || opts.status === 'unreachable') return 'remote';
  if (opts.status === 'failed') return 'error';
  return 'remote';
}

// The exported types and `WebRtcCallError` live in `bridge/bridge-types.ts` and are
// re-exported here unchanged: this module path is the seam (docs/seams.md §3.1).

/** How long to wait for a carrier's media `start` frame before tearing down a silent WS. */
const PROVIDER_START_TIMEOUT_SECONDS = 30;
/**
 * Most carrier frames held while the provider token is checked
 * ({@link WebRtcBridgeManager.attachPstnLegVerified}). The carrier sends `start` the moment
 * its socket opens, so the first frame is the one that matters; the rest would be 20 ms
 * media frames. The cap bounds what an unauthenticated socket can make us hold (each frame
 * is already bounded by the transport's `maxPayload`); frames past it are dropped and
 * counted in the log.
 */
export const PSTN_EARLY_FRAME_CAP = 16;
/**
 * What the bridge adds to a carrier's own reconnect window before it gives a dropped media stream
 * up (docs/gossip.md GS14): room for the last attempt after a close both sides saw, and for the
 * carrier to notice first (up to 15 s) after one it did not.
 */
export const MEDIA_RETURN_MARGIN_MS = 2_000;
export const MEDIA_RETURN_MARGIN_LOST_MS = 17_000;
/** The close code `ws` reports for a connection lost without a close frame. */
const WS_CLOSED_ABNORMALLY = 1006;
/**
 * How long to wait for the carrier's `call.ended` after a local hangup of an
 * **answered** call before finalizing anyway.
 *
 * 45s, sized against a measurement rather than a preference: VoiceLink reports
 * terminal state at dial+45–75s, so a 20s bound would retire essentially every
 * answered VoiceLink teardown on our own clock and throw the carrier's
 * disposition away. What the wait buys is the carrier's own view of a leg that
 * **connected** — talk time, hangup cause, recording URL.
 *
 * An **unanswered** call gets no wait at all (the other half of this split, in
 * {@link WebRtcBridgeManager.localHangup}): nothing connected, so there is
 * nothing to confirm, and an `ending` limbo would hold a concurrency slot for a
 * call that has already been given up on. Zero is the honest number there, not a
 * shorter timeout.
 */
const CARRIER_END_CONFIRM_TIMEOUT_SECONDS = 45;
/**
 * Max accepted decoded media frame bytes (~1s of PCM16 16k) — abusive frames are dropped.
 * An `alaw8` leg's binary frames have their own 1 s ceiling (`ALAW8_MAX_FRAME_BYTES`).
 */
const MAX_MEDIA_FRAME_BYTES = 64000;

/**
 * Is a base64 media payload too big to decode? Checked BEFORE decoding, so an
 * abusive frame cannot drive an allocation on the event loop. (Base64 is ~4/3 of
 * the bytes; twice the byte bound is a deliberately loose ceiling.)
 */
function isOversizedMediaPayload(payloadBase64: string): boolean {
  return payloadBase64.length > MAX_MEDIA_FRAME_BYTES * 2;
}

/** Close a socket on a teardown or refusal path, where a throw has nowhere useful to go. */
function closeQuietly(ws: WebSocket): void {
  try { ws.close(); } catch { /* ignore */ }
}

/**
 * Seconds a call's concurrency slots and carrier tokens outlive its max duration,
 * so neither expires under a call that runs to the cap. See `placeOutboundLeg`.
 */
const SLOT_TTL_GRACE_SECONDS = 60;
/**
 * What a carrier-side limit on a bound inbound call adds past our own max duration
 * (`limitInboundCallOnCarrier`), so our hangup, with its outcome, always comes first.
 */
const CARRIER_TIME_LIMIT_MARGIN_SECONDS = 60;
/**
 * Slack added to a clip's own duration before hanging up on it.
 *
 * Providers buffer playback, so "we finished sending" is not "the customer
 * finished hearing". Without a tail the apology loses its last syllable — and a
 * truncated apology reads as a fault rather than a courtesy.
 */
const CLIP_TAIL_GRACE_MS = 500;
/**
 * Wire frame size for clip playback, in ms of audio.
 *
 * 20ms because that is what a telephony media socket expects. It is not a free
 * parameter: {@link PacedAudioStreamer}'s own header records that dumping a clip
 * faster than real time overruns the carrier's jitter buffer and the audio is
 * dropped or garbled — which for this caller means the apology is *sent* and not
 * *heard*, the one failure we cannot see from our side.
 */
const CLIP_FRAME_MS = 20;
/**
 * Wall-clock ceiling on paced clip playback, over and above the clip's own length.
 *
 * A carrier can hold the socket open with a permanently full send buffer; the
 * pacer would then back off forever and the customer would sit on an open line.
 * Bounded here rather than left to the max-duration timer, which is measured in
 * half-hours.
 */
const CLIP_STREAM_GRACE_MS = 2000;
/**
 * How long the apology waits for the carrier's media to come up when the call is answered before
 * its stream is.
 *
 * VoiceLink opens its media socket before it reports the answer, so an answer with nobody free
 * finds the leg ready. Plivo (and Twilio) open their `<Stream>` only after our answer callback has
 * returned its XML, and a ring-first (predictive) call picks its agent INSIDE that callback, so
 * "nobody free" is known before the stream exists (docs/predictive.md PR35). Waiting is what lets
 * that customer hear the clip at all; bounded so a stream that never comes still ends in a hangup
 * rather than an open line. A stream normally opens within a second of the answer XML.
 */
export const CLIP_MEDIA_WAIT_MS = 5000;
/** How long a surplus cancel waits for the carrier to say whether the call still rings. */
const SURPLUS_CANCEL_ASK_MS = 1_000;
/** The call states that read as "not answered, not over" there; `unknown`: it could not say. */
const STILL_RINGING: ReadonlySet<string> = new Set(['dialing', 'ringing', 'unknown']);
/**
 * Max duration of a bridged human call (30 min hard cap) when the account's
 * `account_settings.webrtc_max_duration_seconds` is NULL or cannot be read.
 */
const DEFAULT_WEBRTC_MAX_DURATION_SECONDS = 1800;

/**
 * How long an inbound call waits, from our answer, for the carrier to open and negotiate the
 * stream our answer XML names before it is ended `failed` and hung up at the carrier
 * ({@link WebRtcBridgeManager.acceptInboundCall}). The outbound start timeout's length
 * (`PROVIDER_START_TIMEOUT_SECONDS`), which also bounds a stream opened but never started.
 */
export const INBOUND_MEDIA_DEADLINE_SECONDS = 30;

/**
 * The rate of the caller's audio {@link WebRtcBridgeManager.recordInboundAudio} hands back: the
 * carrier codec's own decode target (`CarrierMediaCodec.carrierToPcm16k`), PCM16 at 16 kHz.
 */
const INBOUND_RECORDING_SAMPLE_RATE = 16_000;
/** Bytes per second of {@link INBOUND_RECORDING_SAMPLE_RATE} PCM16 mono: the recording's bound. */
const INBOUND_RECORDING_BYTE_RATE = INBOUND_RECORDING_SAMPLE_RATE * 2;

/**
 * Orchestrates WebRTC human-bridge calls: browser leg ⇄ this service ⇄ the carrier's
 * PSTN leg, no AI pipeline.
 *
 * Concurrency goes through `TelephonyGuardHost`'s guards, so a tenant's
 * `account_settings.max_concurrent_calls` is enforced on one atomic Redis
 * counter. Media bridging and the call lifecycle live here.
 */
/** How many calls {@link WebRtcBridgeManager}'s carrier-leg memo remembers; the oldest is forgotten first. */
const CARRIER_LEGS_SETTLED_MAX = 10_000;

/**
 * A carrier's call state (`getCallStatus`, lower-cased) that says the call is over, and the
 * status the row settles as when the ring deadline finds it so (`ringDeadlinePassed`), for a
 * carrier whose lifecycle does not classify its own states (`CarrierLifecycle.classifyEndedState`:
 * Twilio does, so its `completed` settles as its terminal callback would). Never answered here,
 * so a `completed` is read as unanswered too (Plivo, docs/twilio.md §5 Q12).
 */
const RING_DEADLINE_CARRIER_ENDED: Readonly<Record<string, WebRtcCallStatus>> = {
  'busy': 'busy',
  'failed': 'failed',
  'no-answer': 'no_answer',
  'no_answer': 'no_answer',
  'timeout': 'no_answer',
  'cancel': 'no_answer',
  'canceled': 'no_answer',
  'completed': 'no_answer',
};

/**
 * A carrier terminal that says the far end answered, for a call we ended `canceled` before any
 * answer here (pacing's surplus cancel, PR21; an agent's dismissed dial). Synchronous
 * answering-machine detection holds the answer callback after a person picks up (PR44), so such a
 * cancel may have hung up on a person: pacing no longer surplus-cancels on a campaign that detects
 * machines, and this reports any that still happen. The settlement stays as written. Never throws.
 */
function warnIfCancelledCallWasAnswered(
  callId: string,
  provider: string,
  row: Pick<WebRtcCallRecord, 'outcome' | 'answered_at' | 'agency_attempt_id'>,
  wasAnswered: boolean,
): void {
  if (!wasAnswered || row.outcome !== 'canceled' || row.answered_at != null) return;
  log.warn(
    { callId, provider, agencyAttemptId: row.agency_attempt_id },
    'Carrier says a call we cancelled before the answer was answered — the person may have been hung up on',
  );
}

/** How a call settles: what {@link WebRtcBridgeManager.endCall}'s write takes beyond its own options. */
interface CallSettlement {
  status: WebRtcCallStatus;
  outcome?: string;
  errorCode?: string;
  errorMessage?: string;
  /** The carrier's words for the end ({@link carrierEvidence}); absent on an end we decided. */
  carrierCause?: string;
  carrierSipCode?: string;
  /** Told to the `ended` listeners, never written ({@link faultOf}). */
  fault?: CarrierFault;
  trunkRefusal?: TrunkRefusal;
  /** The carrier says the person had picked up ({@link answeredWithoutMedia}): the call settles as answered. */
  answered?: true;
  carrierMedia?: 'never';
}

/**
 * How a call settles that the carrier says was answered though its audio never came here (its
 * callbacks and its media socket were refused, or could not reach us; docs/gossip.md §5): as
 * answered, heard here or not, so a person who picked up is an abandoned call, never a `no_answer`.
 * `edge_lost`, unless the person hung up on an answer we had heard. An edge that stopped under the
 * call says nothing of its audio. {} for any other call.
 */
function answeredWithoutMedia(
  session: WebRtcBridgeSession, verdict: CarrierTerminalOutcome,
): Pick<CallSettlement, 'answered' | 'carrierMedia' | 'outcome'> {
  if (!verdict.answered || session.carrierMediaCame) return {};
  const theyHungUp = session.answeredAt !== null && verdict.outcome === 'remote_hangup';
  return {
    answered: true,
    ...(theyHungUp ? {} : { outcome: 'edge_lost' }),
    ...(verdict.outcome === 'edge_lost' ? {} : { carrierMedia: 'never' as const }),
  };
}

/**
 * How a call settles whose media socket opened and never gave a valid `start`, on a carrier that
 * opens one only once somebody has picked up (GosSIP): as {@link answeredWithoutMedia}. {} on any other.
 */
function streamNeverStarted(session: WebRtcBridgeSession): Partial<CallSettlement> {
  if (!session.carrier?.tellsUnheardAnswers || session.carrierMediaCame) return {};
  return { status: 'completed', outcome: 'edge_lost', errorCode: undefined, answered: true, carrierMedia: 'never' };
}

/**
 * The fault a carrier's verdict puts on the trunk or on our edge, as far as this call bears it out:
 * none once the call was answered, and none of the trunk's, broken or full, once it was reported
 * ringing (the person's phone rang, so the attempt was one). An edge that lost the call is at fault either way.
 * With it, what the end says of the trunk, rung or not (`CarrierTerminalOutcome.trunkRefusal`).
 */
function faultOf(session: WebRtcBridgeSession, verdict: CarrierTerminalOutcome): Pick<CallSettlement, 'fault' | 'trunkRefusal'> {
  if (session.answeredAt !== null) return {};
  const borneOut = verdict.fault === 'edge' || session.status !== 'ringing';
  return {
    ...(verdict.fault && borneOut ? { fault: verdict.fault } : {}),
    ...(verdict.trunkRefusal ? { trunkRefusal: verdict.trunkRefusal } : {}),
  };
}

/**
 * The carrier's evidence for a terminal, as the terminal write stores it (0102): its own words
 * (`carrier_hangup_cause`, the classifier's `rawCause`) and its SIP code (`carrier_sip_code`),
 * each bounded (the wire is unvalidated) and '' read as none. Causes only: `rawCause` is built
 * from status, cause and reason fields, never from a number.
 */
function carrierEvidence(verdict: Pick<CarrierTerminalOutcome, 'rawCause' | 'sipCode'>): {
  carrierCause: string;
  carrierSipCode: string;
} {
  return {
    carrierCause: (verdict.rawCause ?? '').slice(0, CARRIER_CAUSE_MAX),
    carrierSipCode: (verdict.sipCode ?? '').slice(0, CARRIER_SIP_CODE_MAX),
  };
}

/** Bounds for {@link carrierEvidence}: the SIP code's column is VARCHAR(10). */
const CARRIER_CAUSE_MAX = 500;
const CARRIER_SIP_CODE_MAX = 10;

/**
 * How a call nobody answered is settled from the carrier's own verdict, when no terminal callback
 * brought it: the verdict and the carrier's words, with `TELEPHONY_ERROR` on a `failed`, as
 * `handleCarrierStatus` writes it.
 */
function unansweredSettlement(verdict: CarrierTerminalOutcome): CallSettlement & { outcome: string } {
  return {
    status: verdict.status,
    outcome: verdict.outcome,
    ...carrierEvidence(verdict),
    ...(verdict.status === 'failed' ? { errorCode: 'TELEPHONY_ERROR', ...(verdict.rawCause ? { errorMessage: verdict.rawCause } : {}) } : {}),
  };
}

/**
 * How the ring deadline settles a call the carrier says has ended, or undefined when it does not
 * say so. A carrier whose lifecycle classifies its own states gets the verdict its terminal
 * callback would give ({@link unansweredSettlement}); any other carrier, {@link RING_DEADLINE_CARRIER_ENDED}.
 */
function ringDeadlineSettlement(
  session: WebRtcBridgeSession,
  state: ProviderCallStatus,
): (CallSettlement & { outcome: string }) | undefined {
  const classifyEndedState = findCarrierModule(session.provider)?.lifecycle?.classifyEndedState;
  if (classifyEndedState) {
    const verdict = classifyEndedState(state);
    return verdict
      ? { ...unansweredSettlement(verdict), ...faultOf(session, verdict), ...answeredWithoutMedia(session, verdict) }
      : undefined;
  }
  const status = Object.hasOwn(RING_DEADLINE_CARRIER_ENDED, state.status) ? RING_DEADLINE_CARRIER_ENDED[state.status] : undefined;
  return status ? { status, outcome: 'ring_deadline_carrier_ended' } : undefined;
}

export class WebRtcBridgeManager {
  private readonly sessions = new Map<string, WebRtcBridgeSession>();
  /** Hang-ups still going on behind calls that have ended ({@link hangupProviderLegInTime}); a shutdown waits for them. */
  private readonly hangupsBehind = new Set<Promise<void>>();
  /**
   * Calls whose carrier leg needs nothing more sent from this process: the carrier has
   * reported the call's terminal (`terminal`), or a hangup or cancel for it has gone out
   * (`hung_up`). It makes the hangup of a stray leg ({@link hangupStrayCarrierLeg}) at
   * most once per call, and never after the carrier said the call ended. Process-local
   * and bounded ({@link CARRIER_LEGS_SETTLED_MAX}, oldest first): a call it no longer
   * remembers, or one another process saw end, costs at most one more hangup by id,
   * which the carrier answers "already gone".
   */
  private readonly carrierLegsSettled = new Map<string, 'terminal' | 'hung_up'>();
  /**
   * Answered calls that ended here with nothing sent to their carrier leg: the carrier ended
   * it (its terminal, the media stream's `stop` or close). A `ringing` for one of these is a
   * callback delivered out of order (ringing comes before the answer), not a leg still being
   * connected, so {@link hangupStrayCarrierLeg} sends nothing for it. Not noted for a teardown
   * that hung the leg up: one whose hangup failed gives its claim back, and a later callback
   * may still send it. Process-local and bounded as {@link carrierLegsSettled} is.
   */
  private readonly answeredLegsEndedByCarrier = new Set<string>();
  /**
   * Recordings a carrier delivered for a call that did not ask for one (RC1): discarded at
   * every door ({@link recordingUrlFor}, {@link persistLateCarrierData}), logged and counted
   * once per call.
   */
  private readonly unrequestedRecordings = new UnrequestedRecordings();
  private readonly telephonyRegistry: TelephonyProviderRegistry;
  private readonly webhookUrls = new WebhookUrlBuilder();
  private readonly keyPrefix: string;
  private readonly startTimeoutSeconds = PROVIDER_START_TIMEOUT_SECONDS;

  /**
   * The guard host supplies the concurrency guards (`acquireTelephonyConcurrency`,
   * `releaseTelephonyLease`, `wakeSelfHeal`).
   */
  constructor(
    private readonly guardHost: TelephonyGuardHost,
    private readonly redis: Redis | null,
    /**
     * `carrierRouteHint`: this media worker's slot, written into the carrier's media and
     * webhook URLs (`bridge/carrier-urls.ts`). Absent in a single process.
     */
    private readonly options: { carrierRouteHint?: string } = {},
  ) {
    this.telephonyRegistry = new TelephonyProviderRegistry(config, { credentials: getTelephonyCredentialService });
    this.keyPrefix = config.redis.keyPrefix;
    this.tokens = new BridgeWsTokens(redis, this.keyPrefix);
    this.recordingRecovery = new RecordingRecoveryQueue(redis, this.keyPrefix);
  }

  /** Recorded calls that ended with no recording URL, to ask the carrier about (TW31). */
  private readonly recordingRecovery: RecordingRecoveryQueue;

  /** The per-call credentials — `bridge/ws-tokens.ts`. */
  private readonly tokens: BridgeWsTokens;

  /**
   * Told the moment this process takes or gives back a call's telephony slots
   * (`docs/scaling.md` §6.1): a media worker forwards each change to the primary, so a
   * worker that dies has its slots released exactly, including a call admitted a moment
   * before. `held` is told right after admission, before the call has a row, so its
   * `callId` is the concurrency key until then (log correlation only); `released` after
   * the release went out. One observer; null clears it.
   */
  private leaseObserver: ((change: LeaseChange) => void) | null = null;
  /**
   * Every slot set this process holds, by concurrency key: added where `held` is told and
   * removed where `released` is, in the same synchronous step. So it holds a call from its
   * admission (before it has a row or a session) until its release went out (after its
   * session is gone), and {@link heldLeases} always agrees with the deltas told so far.
   */
  private readonly leases = new Map<string, HeldLease>();

  observeLeases(observer: ((change: LeaseChange) => void) | null): void {
    this.leaseObserver = observer;
  }

  private noteLease(change: LeaseChange): void {
    if (change.op === 'held') this.leases.set(change.lease.concurrencyKey, change.lease);
    else this.leases.delete(change.concurrencyKey);
    if (!this.leaseObserver) return;
    try { this.leaseObserver(change); } catch { /* an observer never fails a call */ }
  }

  /**
   * The telephony slots this process holds: what the primary must release if it dies with
   * them (`docs/scaling.md` §6.1). Exactly the `held` deltas told and not yet `released`,
   * including a call admitted but not yet registered and one whose release is in flight.
   * Not part of the dialer's seam.
   */
  heldLeases(): HeldLease[] {
    return [...this.leases.values()].map((l) => ({ ...l }));
  }

  /**
   * Check a carrier-presented per-call token (`provider` for the PSTN media socket,
   * `webhook` for status posts). The webhook route and {@link attachPstnLegVerified}
   * call it here; the rules are `BridgeWsTokens.verifyWsToken`'s.
   */
  verifyWsToken(callId: string, token: string | undefined, purpose: WsTokenPurpose): Promise<boolean> {
    return this.tokens.verifyWsToken(callId, token, purpose);
  }

  /**
   * Record a verified carrier callback's signature nonce: false for one the call has seen
   * (a replay). Fails open on Redis. The rules are `BridgeWsTokens.claimCallbackNonce`'s.
   */
  claimCallbackNonce(callId: string, nonce: string): Promise<boolean> {
    return this.tokens.claimCallbackNonce(callId, nonce);
  }

  /** Forget a nonce whose callback could not be processed, so the carrier's retry is not a replay. */
  releaseCallbackNonce(callId: string, nonce: string): Promise<void> {
    return this.tokens.releaseCallbackNonce(callId, nonce);
  }

  private readonly lifecycleListeners = new Set<WebRtcLifecycleListener>();
  /** The hold tone encoded per carrier media module ({@link holdToneForCarrier}); null: that carrier cannot encode it. */
  private readonly encodedHoldTone = new WeakMap<object, { buffer: Buffer; byteRate: number } | null>();

  /**
   * Observe bridge lifecycle moments. Returns an unsubscribe function.
   *
   * Listeners are called synchronously and their throws are swallowed — a
   * subscriber must never be able to break call teardown, which is the one path
   * that releases concurrency slots.
   */
  onLifecycle(listener: WebRtcLifecycleListener): () => void {
    this.lifecycleListeners.add(listener);
    return () => this.lifecycleListeners.delete(listener);
  }

  /**
   * Anchor the carrier answer and emit the one-shot `answered` observation.
   *
   * Every `session.markAnswered()` call site in this class goes through here, so
   * the observation cannot drift from the anchor. It fires **only** on the write
   * that actually anchored — several sites anchor on one call (answer event,
   * stream start, socket backstop) and each would otherwise emit.
   *
   * Bridge vocabulary only; nothing here knows what a subscriber does with it.
   */
  private anchorAnswer(session: WebRtcBridgeSession): void {
    if (!session.markAnswered()) return;
    this.emitLifecycle({
      callId: session.callId,
      correlationId: session.correlationId,
      phase: 'answered',
      answered: true,
      answeredAt: session.answeredAt ?? undefined,
    });
  }

  /**
   * Announce the bridge — browser `in_progress` plus the `bridged` lifecycle
   * event — but only once both legs are actually live and the carrier's media is
   * negotiated. A no-op otherwise, so a caller can fire it at every moment that
   * could have completed the bridge without repeating the condition.
   *
   * Three sites reach it, and they are the three orderings the two legs can
   * arrive in: the PSTN leg connecting last ({@link attachPstnLeg}), the
   * carrier's `start` frame negotiating media last ({@link handleProviderStart} —
   * where `providerMediaReady` was set true on the line above, so that half of
   * the condition is implied), and the browser leg being bound last
   * ({@link bindBorrowedBrowserLeg}, i.e. late binding).
   *
   * **The lifecycle event is latched to once per call** (`markBridged`), and the
   * browser notification deliberately is NOT. They are different promises: a
   * PSTN leg that re-connects mid-call genuinely should tell the browser media
   * is live again, whereas `bridged` names a moment, and a subscriber that acts
   * on it — the agency dialer writes `bridged_at`, moves the agent to `on_call`
   * and re-sends the console's connect cue — must see that moment once.
   *
   * Latching it here rather than at the sites is what makes the re-entrant case
   * safe, and that case is the reason the latch exists rather than a hypothetical:
   * on a late-binding VoiceLink call `handleProviderStart` marks media ready,
   * anchors the answer — whose listener binds the station socket synchronously,
   * which lands here and announces the bridge — and then reaches its own call to
   * this method with both legs live and media ready. Two announcements, one
   * bridge, and the second rewrites `bridged_at` later than the truth.
   * See {@link reattachBorrowedBrowserLeg} for the same corruption arriving
   * through the other door; keeping that path out of here remains the primary
   * guard, with this latch behind it.
   */
  private emitBridgedIfLive(session: WebRtcBridgeSession): void {
    if (!session.bothLegsConnected || !session.providerMediaReady) return;
    this.notifyBrowser(session, { event: 'status', status: 'in_progress' });
    if (!session.markBridged()) return;
    this.emitLifecycle({
      callId: session.callId,
      correlationId: session.correlationId,
      phase: 'bridged',
      answered: session.answeredAt != null,
      answeredAt: session.answeredAt ?? undefined,
    });
    // A connectable inbound call records from the moment an agent is on it, never its hold.
    if (session.inboundConnectable && session.recordEnabled) {
      this.inBackground(this.startInboundRecording(session), session.callId, 'Error starting an inbound call`s recording');
    }
  }

  private emitLifecycle(event: WebRtcLifecycleEvent): void {
    for (const listener of this.lifecycleListeners) {
      try {
        listener(event);
      } catch (err) {
        log.error({ err, callId: event.callId, phase: event.phase }, 'WebRTC lifecycle listener threw');
      }
    }
  }

  getSession(callId: string): WebRtcBridgeSession | undefined {
    return this.sessions.get(callId);
  }

  getActiveCount(): number {
    return this.sessions.size;
  }

  /** Call ids this replica is actively bridging — excluded from the stale-call sweep. */
  getActiveCallIds(): string[] {
    return Array.from(this.sessions.keys());
  }

  /** Whether this replica holds a bridge session for the call (`agency_calls.id`): the listen grant's check. */
  hasActiveCall(callId: string): boolean {
    return this.sessions.has(callId);
  }

  /**
   * End every active bridge call on shutdown: hang up the carrier leg, persist the
   * terminal row, and release the shared slots. Without this a deploy during a
   * live call would strand the carrier leg (up to maxDuration of live audio),
   * leave the row non-terminal, and leak a concurrency slot until its Redis lock
   * TTL expires.
   * Call from the process SIGTERM handler before closing Redis/the DB pool.
   */
  async gracefulShutdown(): Promise<void> {
    const ids = this.getActiveCallIds();
    if (ids.length > 0) log.info({ count: ids.length }, 'Ending active WebRTC bridge calls for shutdown');
    await Promise.allSettled(
      ids.map((id) => {
        const session = this.sessions.get(id);
        return this.endCall(id, {
          status: session?.localEndStatus() ?? 'canceled',
          outcome: 'service_shutdown',
          hangupProvider: true,
        });
      }),
    );
    // A phone still ringing or in a call must not be left to its own timeout because we stopped.
    await Promise.allSettled(this.hangupsBehind);
  }

  // ─── Creation ────────────────────────────────────────────────────────────

  /**
   * Place an outbound leg that bridges to a **borrowed** media socket — one the
   * caller already has open and will keep open after this call ends.
   *
   * This is the dialer runtime's entry point. The agent's station socket is
   * opened once at shift start and reused across hundreds of attempts, so the
   * bridge **attaches and detaches it per attempt and never closes it**.
   * Concretely:
   *
   *  - no browser WS token is minted (there is no socket for the caller to open);
   *  - the socket is attached BEFORE the dial, so no early carrier event is missed;
   *  - `session.destroy()` detaches rather than closes it, and every listener this
   *    attempt registered is removed at detach — otherwise an 8-hour shift
   *    accumulates hundreds of live handler sets on one socket;
   *  - a mid-call close is recorded as `agent_disconnected` rather than
   *    `browser_hangup`; the carrier leg is still hung up, because the station
   *    socket IS the agent's media path and there is no "let the call finish".
   *
   * The caller keeps ownership throughout: closing the socket, and deciding when a
   * shift is over, are the caller's business and never the bridge's. Returns the
   * persisted call record (no token), with the carrier's handles on the leg it placed
   * (`provider_call_id` / `provider_request_id`); a call torn down before its dial was sent
   * (while the bridge prepared it, or while it waited for a calls-per-second slot) resolves
   * with neither, its `ended` already emitted (`dialWasSent`, `bridge/dial-refusals.ts`).
   * Throws {@link WebRtcCallError} on a closed socket, exhausted capacity, or a provider
   * rejection.
   */
  async createBridgedCall(params: WebRtcBridgedCallParams): Promise<WebRtcCallRecord> {
    // Pre-flight: dialing a customer with a dead agent socket manufactures exactly
    // the abandoned call reserve-before-dial exists to prevent. Fail before we
    // touch a concurrency slot or a carrier.
    if (params.browserSocket.readyState !== 1 /* OPEN */) {
      throw new WebRtcCallError(
        'Station socket is not open',
        'station_socket_unavailable',
        409,
      );
    }
    const { record } = await this.placeOutboundLeg({
      ...params,
      borrowedBrowserLeg: true,
      browserHangupOutcome: 'agent_disconnected',
    });
    return record;
  }

  /**
   * Place an outbound leg whose **borrowed** media socket is supplied later —
   * at the carrier answer — instead of before the dial. The bridge half of late
   * binding (`FF_AGENCY_LATE_BINDING`).
   *
   * For contrast, {@link createBridgedCall} borrows a socket that is already open
   * and attaches it before the dial. This one dials with **no browser leg at all**
   * and waits for {@link bindBorrowedBrowserLeg}.
   *
   * Why the caller wants that is not the bridge's business, but the shape it
   * forces on this method is: with no socket at dial time there is
   *
   *  - **no pre-flight socket check.** `createBridgedCall` refuses a dead station
   *    socket before touching a slot or a carrier; here there is nothing to
   *    check, so re-checking the agent at the bind is the caller's job and the
   *    bind is the only place it can be done. The bind refuses a closed socket.
   *  - **no browser token**, exactly as for a bound borrowed socket: there is no
   *    browser-stream route to gate. The leg is marked borrowed-unbound at dial
   *    time so the ownership guards treat it as borrowed during the ring window
   *    too — see `WebRtcBridgeSession.markBorrowedUnbound`.
   *  - **no `bridged` event at the answer.** Both legs are never live until the
   *    bind, so the emission sites simply do not fire; the bind emits it.
   *
   * Everything else — concurrency, persistence, the agency back-references,
   * recording, the max-duration guard, analysis — is the shared
   * {@link placeOutboundLeg} path, identical to {@link createBridgedCall}.
   */
  async createUnboundBridgedCall(params: Omit<WebRtcBridgedCallParams, 'browserSocket'>): Promise<WebRtcCallRecord> {
    const { record } = await this.placeOutboundLeg({
      ...params,
      borrowedBrowserLeg: true,
      browserHangupOutcome: 'agent_disconnected',
    });
    return record;
  }

  /**
   * The shared dial path behind both entry points: resolve the recording ceiling,
   * reserve the shared concurrency slots, persist the row, register the session,
   * arm the max-duration guard, attach a borrowed socket if one was supplied, mint
   * the carrier's per-call credentials, and place the outbound leg.
   *
   * Every leg is borrowed (both entry points), so no browser WS token is minted:
   * there is no browser connect to gate.
   */
  private async placeOutboundLeg(params: WebRtcOutboundParams & {
    /** What the leg belongs to; persisted as back-references and as the correlation id. */
    correlation: WebRtcCallCorrelation;
    /** Supplied ⇒ borrowed AND bound now: attached here, detached (never closed) at teardown. */
    browserSocket?: WebSocket;
    /**
     * True ⇒ the browser leg belongs to the CALLER, whether or not a socket has
     * been supplied yet.
     *
     * Separate from `browserSocket` because late binding has no socket at dial
     * time and must still be marked borrowed (`markBorrowedUnbound`), so the
     * ownership guards treat the leg as the caller's for the whole ring window.
     */
    borrowedBrowserLeg?: boolean;
    /** Terminal outcome recorded when the browser leg closes mid-call. */
    browserHangupOutcome: string;
    /** Borrowed sockets only: re-attach window on close. 0/absent ⇒ hang up now. */
    browserCloseGraceMs?: number;
  }): Promise<{ record: WebRtcCallRecord; session: WebRtcBridgeSession }> {
    // The bottom guard (docs/tenant-access.md TA6): no outbound leg for a tenant whose
    // account is on hold, whichever caller asked. FIRST, before any read, slot or row, so
    // there is nothing to release or tear down. An in-memory read through the seam.
    if (getTenantAccessGate().refusesOutbound(params.tenantId)) {
      throw new WebRtcCallError(TENANT_ACCESS_REFUSAL_MESSAGE, 'tenant_read_only', 423);
    }
    // The dialling policy's bottom guard (docs/security.md SEC12): the destination's country and
    // range (SEC14, SEC15) and the platform's calling ceiling in the customer's zone (SEC10), for
    // every outbound leg whichever path placed it. Also before any slot or row. Inbound legs
    // (`acceptInboundCall`) never come here: a call the customer places is not held to either.
    const admission = await admitOutboundLeg({
      tenantId: params.tenantId,
      accountId: params.accountId,
      destinationE164: params.destinationPhone,
      customerTimezone: params.customerTimezone ?? null,
    });
    if (!admission.ok) {
      throw admission.code === 'destination_not_allowed'
        ? new WebRtcCallError('This number is in a country or range the account may not call', 'destination_not_allowed', 403)
        : new WebRtcCallError('Outside the calling hours every call is held to', 'outside_calling_ceiling', 409);
    }
    // No provider named: the service's own VoiceLink account.
    const provider = params.provider || 'voicelink';
    // Per-account recording ceiling: an account with allow_recording=false cannot
    // record a human-bridge call even if record:true was requested. NULL (no row, or
    // never set) ⇒ NOT allowed: the same default the campaign-write check applies
    // (`DEFAULT_ALLOW_RECORDING` in `settings/agency-account-settings.ts`; a test pins
    // the two together). The baseline migration's SQL comment saying NULL inherits
    // `true` predates this and is superseded. A plain account_settings column read;
    // the voice engine knows nothing of why it's false.
    const allowRecording =
      (await accountSettingsRepository.getAllowRecording(params.tenantId, params.accountId)) ?? false;
    // The last word on a carrier that records nothing here (docs/gossip.md GS11): the campaign and the
    // soft phone have already asked for none, and no other caller can ask for one either.
    const recordEnabled = params.record === true && allowRecording && carrierRecordsCalls(provider);
    // Concurrency key — unique per call, used purely as the Redis lock id (the
    // DB row id isn't known until after insert).
    const concurrencyKey = crypto.randomUUID();

    // Resolve the max duration up front (reused for the slot TTL, the session
    // field, and the max-duration timer below). A WebRTC bridge can run up to
    // `maxDuration`s — far longer than the guards' default lock TTL
    // (`callTimeoutSeconds+30`≈330s) — so we override the lock TTL to
    // `maxDuration + 60` on BOTH acquires. Otherwise the lock expires mid-call
    // and the release can't decrement the counter (permanent +1 leak), while
    // reconcile would wrongly zero a live call's counter.
    const maxDuration = await this.resolveMaxDuration(params.tenantId, params.accountId);
    const slotTtlSeconds = maxDuration + SLOT_TTL_GRACE_SECONDS;

    // The tenant carrier account the call dials on (null: the service's own account): its own
    // cap, when it has one, is a further scope of the admission (CR13).
    const credentialId = params.telephonyCredentialId ?? null;
    await admitBridgeCall(this.guardHost, {
      concurrencyKey, tenantId: params.tenantId, accountId: params.accountId, provider, slotTtlSeconds,
      telephonyCredentialId: credentialId,
    });
    this.noteLease({ op: 'held', lease: { callId: concurrencyKey, concurrencyKey, tenantId: params.tenantId, accountId: params.accountId, provider, credentialId } });

    // 2. Persist the call (status initiating), pinned to the tenant carrier credential it
    // dials on (null: the service's own account). The insert re-checks that credential is
    // `active` in the same statement and writes nothing otherwise. The INSERT stays inside
    // the same try so a failure still releases the slots it just took.
    let record: WebRtcCallRecord;
    try {
      record = await webrtcCallRepository.create({
        ...(credentialId ? { telephony_credential_id: credentialId } : {}),
        tenant_id: params.tenantId,
        account_id: params.accountId,
        caller_id: params.callerId,
        destination_phone: params.destinationPhone,
        provider,
        initiated_by: params.initiatedBy ?? null,
        metadata: params.metadata ?? {},
        recording_requested: recordEnabled,
        // Immutable analysis intake fields. Stamp consent_at now when consent was
        // given so the durable record is captured at dial time.
        analysis_profile_id: params.analysisProfileId ?? null,
        analysis_language: params.analysisLanguage ?? null,
        analysis_consent: params.analysisConsent ?? null,
        analysis_consent_at: params.analysisConsent === true ? new Date() : null,
        // Agency back-references: the only thing on this row that knows the dialer
        // runtime exists. A soft-phone leg carries its manual call and NO campaign or
        // attempt id (`ck_agency_calls_manual_correlation`), so no campaign
        // aggregation over `agency_calls` ever counts it (docs/softphone.md §2).
        ...(params.correlation.kind === 'attempt'
          ? {
            campaign_id: params.correlation.campaignId,
            agency_attempt_id: params.correlation.agencyAttemptId,
            origin: 'campaign' as const,
            manual_call_id: null,
          }
          : {
            campaign_id: null,
            agency_attempt_id: null,
            origin: 'manual' as const,
            manual_call_id: params.correlation.manualCallId,
          }),
      });
    } catch (err) {
      await this.releaseSlotsByKey(concurrencyKey, params.tenantId, params.accountId, provider);
      // A credential that is not `active` at the insert: refused as a leg never placed,
      // with its own code (no row, no session, nothing at the carrier).
      if (isCredentialUnavailable(err)) {
        log.warn({ err, provider, telephonyCredentialId: credentialId }, 'WebRTC dial refused: its carrier credential is not active');
        throw unplacedRefusalError(CREDENTIAL_UNAVAILABLE, err);
      }
      throw err;
    }

    // 3. Register session + hold slots on it.
    const session = new WebRtcBridgeSession({
      callId: record.id,
      tenantId: params.tenantId,
      accountId: params.accountId,
      callerId: params.callerId,
      destinationPhone: params.destinationPhone,
      provider,
    });
    session.concurrencyKey = concurrencyKey;
    session.slotsHeld = true;
    session.recordEnabled = recordEnabled;
    // Answering-machine detection only where the carrier declares it (stage 8): asked of any
    // other carrier, it is not sent and no verdict is acted on.
    session.machineDetection = params.machineDetection === true && carrierDetectsMachines(provider);
    session.correlationId = params.correlation.kind === 'attempt'
      ? params.correlation.agencyAttemptId
      : params.correlation.manualCallId;
    // Before answer a manual leg's close hangs up at once (`browserCloseGraceMs`).
    session.browserLegGraceAfterAnswerOnly = params.correlation.kind === 'manual';
    // Read back off the persisted row, not off `params`, so the value handed on at
    // finalize is the one that was durably recorded.
    session.campaignId = record.campaign_id ?? null;
    session.agencyAttemptId = record.agency_attempt_id ?? null;
    session.manualCallId = record.manual_call_id ?? null;
    session.telephonyCredentialId = record.telephony_credential_id ?? null;
    // A carrier that negotiates the media stream via a `start` frame (VoiceLink)
    // holds the relay until a valid `start` (correct codec/rate) arrives.
    if (session.carrier?.media.negotiatesOnStart) session.providerMediaReady = false;
    this.sessions.set(record.id, session);
    // The lease now names its call (log correlation in a slot reap); still the same slots.
    const lease = this.leases.get(concurrencyKey);
    if (lease) this.leases.set(concurrencyKey, { ...lease, callId: record.id });

    // 4–5b run with the session registered, the slots held, and (from 4) the max-duration
    // timer armed, but with no carrier leg placed. A throw anywhere in them must tear all of
    // that down here: before this guard a throw (a token store, say) escaped with the
    // session, its slots, its lease entry, its timer and the borrowed station socket's
    // listeners all left in place until the max-duration timer fired, 30 minutes on.
    // See `abortUnplacedLeg` for why that teardown emits no `ended`.
    let adapter: TelephonyProvider;
    let carrierUrls: CarrierUrls;
    try {
      // 4. Max-duration guard (resolved above, reused for the slot TTL).
      session.maxDurationSeconds = maxDuration;
      session.setMaxDurationTimer(maxDuration, () => {
        // Answer-anchored, matching every other teardown path here (browser-close,
        // shutdown): a call that hit the ceiling mid-conversation is `completed`,
        // but one that was never answered never connected, so it settles `canceled`.
        // Hardcoding `completed` would record an unanswered call as a success.
        this.inBackground(this.localHangup(record.id, {
          status: session.localEndStatus(),
          outcome: 'max_duration_reached',
        }), record.id, 'Error ending call on max duration');
      });

      // 4b. Borrowed socket (agency): attach BEFORE the dial so no early carrier
      // event (`ringing`, or a fast `answer`) is notified into a null browser leg.
      // Relay is safe this early — media is dropped until the PSTN leg is live.
      if (params.browserSocket) {
        this.attachBorrowedBrowserLeg(
          session, params.browserSocket, params.browserHangupOutcome, params.browserCloseGraceMs ?? 0,
        );
      } else if (params.borrowedBrowserLeg) {
        // Late binding: no socket yet. Record the borrowed contract now anyway —
        // the outcome and grace window the bind will need, and `browserWsOwned =
        // false`, so the ownership guards treat it as borrowed during the ring.
        session.markBorrowedUnbound(params.browserHangupOutcome, params.browserCloseGraceMs ?? 0);
      }

      // 5. The carrier connects the provider WS + posts webhooks itself, so those two
      // legs get their own purpose-bound tokens (embedded only in the URLs we send
      // the carrier). No browser token: every leg is borrowed.
      const tokenTtl = maxDuration + SLOT_TTL_GRACE_SECONDS;
      let providerToken: string | undefined;
      let webhookToken: string | undefined;
      if (session.carrier) {
        providerToken = crypto.randomUUID();
        webhookToken = crypto.randomUUID();
        await Promise.all([
          this.tokens.storeWsToken(record.id, providerToken, tokenTtl, 'provider'),
          this.tokens.storeWsToken(record.id, webhookToken, tokenTtl, 'webhook'),
        ]);
      }

      // 5b. Everything the carrier request is built from. None of it asks the carrier
      // anything, so a throw here (no webhook base configured, a provider with no adapter,
      // a credential that cannot dial) is a failure before the carrier, torn down by the
      // catch below. Inside the carrier request's own try it was reported as the carrier
      // refusing the dial (`TELEPHONY_INIT_FAILED`, with an `ended`), and the dialer
      // charged the contact's `failed` allowance for a dial that never left this process.
      //
      // `base` is the provider's own webhook namespace (…/webhooks/voicelink,
      // …/webhooks/plivo), so `${base}/webrtc-status/${id}` resolves to its own route.
      const base = this.webhookUrls.baseUrl(provider);
      // No webhook base for this carrier (an optional one left unset): every dial on it
      // would be refused here, so it is the carrier's configuration that refuses, as the
      // adapter's own pre-send checks do (`carrier_dial_not_sent`, counted toward the
      // campaign's refusal breaker, PL11), not a bridge failure.
      if (base === '') {
        trackCarrierDialRefusal(provider, 'not_sent');
        throw new CarrierDialNotSentError(provider, 'configuration', 'no webhook base URL is configured for this carrier');
      }
      // The service's own account of a carrier whose service account is optional and not
      // configured here (docs/twilio.md TW3): refused before the carrier, as the base above.
      // A service account required at load (VoiceLink's) is never refused here.
      if (!session.telephonyCredentialId && carrierHasServiceAccount(provider) && !serviceAccountDialReady(provider)) {
        trackCarrierDialRefusal(provider, 'not_sent');
        throw new CarrierDialNotSentError(provider, 'configuration', 'the service account on this carrier is not configured');
      }
      // The account the leg is placed on: the tenant credential pinned on the row,
      // resolved for `dial` (active only, and of this tenant and provider), or, when it
      // is null, the service's own account through the synchronous lookup (which knows
      // no BYOC carrier: a Plivo dial with no credential throws here). An unresolvable
      // credential is a leg never placed; it never falls back (B20).
      adapter = session.telephonyCredentialId
        ? await this.telephonyRegistry.getForCredentialId(
          provider, session.telephonyCredentialId, 'dial', params.tenantId,
        )
        : this.telephonyRegistry.get(provider);
      // The stream URL goes in the dial (VoiceLink, no answer XML) or is kept for our
      // answer response (Plivo). Every callback embeds the webhook token so forged
      // lifecycle events (which drive status/concurrency) are rejected. A provider with
      // no carrier module gets untokenized URLs.
      carrierUrls = buildCarrierUrls({
        base,
        callId: record.id,
        mediaUrlInDialRequest: Boolean(session.carrier?.mediaUrlInDialRequest),
        streamTokenIn: session.carrier?.streamTokenIn ?? 'query',
        providerToken,
        webhookToken,
        routeHint: this.options.carrierRouteHint ?? null,
      });
      session.answerStreamUrl = carrierUrls.answerStreamUrl ?? null;
      session.recordingCallbackUrl = session.carrier ? carrierUrls.recordingCallbackUrl : null;

      auditLogger.log({
        callId: record.id,
        tenantId: params.tenantId,
        accountId: params.accountId,
        eventType: 'webrtc_call.initiating',
        eventCategory: 'call',
        severity: 'info',
        eventData: { provider, destination: params.destinationPhone, caller_id: params.callerId },
      });
    } catch (err) {
      if (isCredentialUnavailable(err)) {
        await this.abortUnplacedLeg(record.id, err, CREDENTIAL_UNAVAILABLE);
        throw unplacedRefusalError(CREDENTIAL_UNAVAILABLE, err);
      }
      const notSent = carrierUnplacedRefusal(err);
      if (notSent) {
        await this.abortUnplacedLeg(record.id, err, notSent);
        throw unplacedRefusalError(notSent, err);
      }
      await this.abortUnplacedLeg(record.id, err);
      throw err;
    }

    // A teardown that ran while 4–5 awaited (the agent's station socket closed during the
    // token store, a supervisor's force-end) has already claimed the call terminal, said
    // `ended` and released everything. Dialling now would ring a customer for a call that
    // no longer exists, only for the race check after the dial to hang it straight up.
    if (session.endHandled) {
      log.warn({ callId: record.id }, 'WebRTC call was torn down before its carrier leg was placed — not dialling');
      return { record, session };
    }

    // 6. Place the outbound telephony leg. Only the carrier request is inside this try:
    // its catch reports a dial the carrier refused (or may have queued) and hangs nothing
    // up. A step before it (5b) asks the carrier nothing and is torn down as unplaced; a
    // step after `initiateCall` resolved runs with the leg placed and must not land here
    // either (see the `provider_call_id` write below).
    // The teardown aborts it (`endCall`), so a dial still waiting to be sent is never sent.
    let settled: CarrierTerminalOutcome | null = null;
    const dialAbort = new AbortController();
    session.dialAbort = dialAbort;
    try {
      const result = await adapter.initiateCall({
        signal: dialAbort.signal,
        callId: record.id,
        to: params.destinationPhone,
        from: params.callerId,
        webhookUrl: carrierUrls.answerUrl,
        statusCallbackUrl: carrierUrls.statusCallbackUrl,
        mediaStreamUrl: carrierUrls.mediaStreamUrl,
        maxDuration,
        // The VoiceLink adapter does not send this flag; the carrier's recording URL
        // arrives on its terminal webhook. Plivo records from our answer XML (`<Record>`,
        // `answerCarrierCall`), its URL on the recording callback.
        enableRecording: recordEnabled,
        // Synchronous detection: the carrier holds its answer callback until its verdict, which
        // that callback carries (`answerCarrierCall`, `endMachineAnswer`).
        machineDetection: session.machineDetection,
      });
      session.providerCallId = result.providerCallId || null;
      session.providerRequestId = result.providerRequestId || null;
      // Per-tenant usage (SEC130): a leg the carrier took, whatever it becomes.
      trackTenantDialPlaced(params.tenantId);
      settled = result.settled ?? null;
      if (!settled) this.armRingDeadline(session, adapter);
    } catch (err) {
      // Torn down while the dial waited to be sent, and the adapter sent nothing: the leg
      // was never placed. The teardown has already settled the call (terminal row, `ended`,
      // slots), exactly as for a teardown just before the dial (above), so this returns
      // the same way and there is nothing to hang up.
      if (isCarrierDialAborted(err)) {
        if (session.endHandled) {
          log.info({ callId: record.id }, 'WebRTC call was torn down while its dial waited to be sent — the dial was not sent');
          return { record, session };
        }
        // Aborted by something other than the teardown (nothing else aborts it today):
        // still a leg never placed.
        await this.abortUnplacedLeg(record.id, err);
        throw err;
      }
      // Refused with nothing placed (a calls-per-second limit, or the carrier refusing the
      // credential): torn down as unplaced, no `ended`, its own code, so the caller neither
      // charges the contact a carrier refusal nor waits on an `ended` that never comes.
      const unplaced = carrierUnplacedRefusal(err);
      if (unplaced) {
        log.warn({ err, callId: record.id, code: unplaced.code }, 'WebRTC outbound dial refused before the carrier placed it');
        // The carrier refused the credential itself: every further dial on it would be
        // refused too, so the verdict goes on the credential (`invalid`), as a verify's
        // would, against the secret version this adapter holds. Nothing for the service's
        // own account (its adapter holds no credential). Never throws.
        const refusedCredential = carrierAuthRejectionReason(err);
        if (refusedCredential && session.telephonyCredentialId) {
          await this.telephonyRegistry.recordCredentialRefused(adapter, refusedCredential, {
            tenantId: params.tenantId, accountId: params.accountId, callId: record.id,
          });
        }
        await this.abortUnplacedLeg(record.id, err, unplaced);
        throw unplacedRefusalError(unplaced, err);
      }
      // (rejection of telephony init is reported as a completed `failed` call via
      // endCall below — not a pre-flight rejection.)
      //
      // A dial whose outcome is unknown (an `add_lead` that timed out, or a 2xx whose body
      // could not be read: the carrier may have queued the lead) fails the same way, so the
      // agent and the slots are released and the media token is cleared (a late carrier
      // connect is refused and closed, which hangs it up). Its own error code, and the
      // adapter's error as `cause`, let the caller defer the contact's redial
      // (`carrier-errors.ts`). So does a dial the carrier took the login for and then
      // refused with 401 (`CARRIER_API_REFUSED`, `carrierInitFailureErrorCode`): a carrier
      // refusal like any other here, told apart by the refusal breaker (its API streak).
      const outcomeUnknown = isDialOutcomeUnknown(err);
      if (outcomeUnknown && session.carrier?.namedMeansPlaced && session.carrierCallId) {
        // The dial's answer is lost, but a callback or the stream has named the call meanwhile: it
        // was placed (docs/gossip.md §5). It carries on as one, or is hung up below when a teardown
        // ended it first.
        log.warn({ err, callId: record.id, carrierCallId: session.carrierCallId }, 'Dial gave no clear answer, but the carrier has named the call: it is placed');
        session.providerCallId = session.carrierCallId;
        trackTenantDialPlaced(params.tenantId);
        this.armRingDeadline(session, adapter);
      } else {
        // The id the carrier's own unclear answer gave, if any: the leg is hung up by it. One that
        // is learned later, from a callback, is hung up then ({@link hangupStrayCarrierLeg}).
        const named = outcomeUnknown ? unknownDialCallId(err) : null;
        if (outcomeUnknown) session.carrier?.lifecycle?.noteUnknownDial?.(session.callerId);
        if (named) session.providerCallId = named;
        log.error({ err, callId: record.id, outcomeUnknown, carrierCallId: named }, 'WebRTC outbound initiation failed');
        if (named && session.endHandled) await this.hangupProviderLeg(session);
        await this.endCall(record.id, {
          status: 'failed',
          outcome: 'telephony_init_failed',
          errorCode: carrierInitFailureErrorCode(err),
          errorMessage: err instanceof Error ? err.message : String(err),
          hangupProvider: named !== null,
        });
        const refusal = new WebRtcCallError(
          err instanceof Error ? err.message : 'Telephony initiation failed',
          'telephony_init_failed',
          502,
        );
        refusal.cause = err;
        throw refusal;
      }
    } finally {
      session.dialAbort = null;
    }

    // The teardown-during-dial race, closed here because this is the first
    // instant it can be closed. `endCall`'s hangup needs a carrier handle (the call
    // id, or the dial request id it cancels by), which does not exist until the line
    // above — so a
    // teardown that ran while the dial was in flight (a borrowed socket is
    // attached BEFORE the dial, so an agent who dismisses a ringing call is
    // squarely inside this window) claimed the terminal state, found no carrier
    // handle, and left the leg dialling with nothing left to hang it up. The
    // session is already destroyed and out of the map at that point; we still
    // hold the reference, which is all the hangup needs.
    if (settled) {
      // Refused by the far side before it rang, and the carrier said how (docs/gossip.md GS12): no
      // callback follows, so the call ends here as its terminal callback would end it. Nothing is
      // hung up, here or for a late event: there is no leg. A no-op when a teardown ended it first.
      this.noteCarrierLegSettled(record.id, 'terminal');
      await this.endCall(record.id, { ...unansweredSettlement(settled), ...faultOf(session, settled), hangupProvider: false });
    } else if (session.endHandled) {
      log.warn(
        { callId: record.id, providerCallId: session.providerCallId, providerRequestId: session.providerRequestId },
        'WebRTC call was torn down mid-dial — hanging up the carrier leg now that it has an id',
      );
      await this.hangupProviderLeg(session);
    }
    // The carrier's REAL id wins when it is already known: a carrier that dials (its
    // `start` frame or a webhook) before its own add_lead response reaches us has
    // already backfilled `provider_call_id` (`persistCarrierCallId`), and this
    // dial-time placeholder — our own call id, for VoiceLink — would overwrite it.
    //
    // The leg is placed: a failed write here is a correlation gap, never a failed dial.
    // It used to sit inside the dial's try, whose catch ended the call `failed` with
    // `telephony_init_failed` and without hanging up the leg it had just placed: the
    // customer was rung by a call with no session behind it, the dialer charged the
    // contact a carrier refusal and scheduled its redial, and the soft phone recorded
    // the call as never placed. The carrier's own events backfill the id
    // (`persistCarrierCallId`).
    //
    // The dial request id (Plivo's `request_uuid`) is written with it: the only handle on
    // the call before the carrier names it.
    const placedIds = {
      provider_call_id: session.carrierCallId ?? session.providerCallId,
      provider_request_id: session.providerRequestId,
    };
    await webrtcCallRepository.update(record.id, {
      provider_call_id: placedIds.provider_call_id,
      ...(placedIds.provider_request_id ? { provider_request_id: placedIds.provider_request_id } : {}),
    })
      .catch((err: unknown) => log.error(
        { err, callId: record.id, providerCallId: session.providerCallId },
        'Could not persist the carrier call id — the call is placed and carries on',
      ));

    trackWebrtcCallInitiated(record);
    // The record answers with the carrier's handles on the leg the dial placed, which is how
    // a caller tells a placed dial from one a teardown stopped before it was sent (both
    // resolve; that one's record carries neither id, {@link dialWasSent}).
    return { record: { ...record, ...placedIds }, session };
  }

  // ─── Browser leg ───────────────────────────────────────────────────────────
  //
  // Every leg is borrowed: the caller's station socket. The refusals below that
  // read `browserWsOwned` turn away a session that was not dialled through a
  // borrowed entry point (the session default is owned).

  /**
   * Attach a **borrowed** browser socket for one attempt. There is no token to
   * verify — the caller handed us a socket it already authenticated and already
   * owns — and the listener teardown is *kept*, so `session.destroy()` can detach
   * cleanly instead of closing.
   *
   * Nagle is disabled here. It is idempotent per socket, so doing it once per
   * attempt on a shift-long socket is harmless.
   */
  private attachBorrowedBrowserLeg(
    session: WebRtcBridgeSession,
    ws: WebSocket,
    hangupOutcome: string,
    graceMs: number,
  ): void {
    const callId = session.callId;
    // Claim the socket first: the close handler's `session.browserWs !== ws` guard
    // must be satisfiable the instant it is registered.
    session.adoptBorrowedBrowserLeg(ws);
    session.browserHangupOutcome = hangupOutcome;
    session.browserLegGraceMs = graceMs;
    session.setBrowserLegTeardown(this.registerBrowserLegHandlers(session, ws, hangupOutcome, graceMs));
    this.disableNagle(ws, callId);
    log.info(
      { callId, status: session.status, mediaFormat: session.browserMediaFormat, passthrough: session.browserMediaPassthrough },
      'Borrowed browser leg attached',
    );
    this.notifyBrowser(session, { event: 'status', status: session.status });
  }

  /**
   * Whether the call keyed on `correlationId` is over or on its way out: no session by that id, or
   * one tearing down (its `ended` is emitted, or about to be). What a refused
   * {@link bindBorrowedBrowserLeg} is asked next: an ending call needs nothing more, while one
   * refused for any other reason (the socket closed between the caller's check and the bind's, a
   * leg already bound) is still the caller's to act on (the inbound connector cancels its offer).
   */
  isCallEnding(correlationId: string): boolean {
    const session = this.findByCorrelationId(correlationId);
    return !session || session.isTearingDown;
  }

  /**
   * Bind the caller's media socket to a call dialled by
   * {@link createUnboundBridgedCall} — the answer-time half of late binding.
   * Returns false when the call cannot take it, in which case the customer is on
   * the line with no agent and the caller must deal with that (the abandoned-call
   * path).
   *
   * **Synchronous, deliberately and non-negotiably.** The abandonment predicate
   * gives the whole bind path the attempt's abandonment grace as its budget (3 s by
   * default, as little as 1 s: `bridge_grace_ms`, AG1–AG3),
   * measured from the carrier answer, and every connected call would otherwise
   * count against a 3% regulatory ceiling. So there is no `await` here, nothing
   * is read from Redis or the DB, and everything the caller needs to send its
   * panel was pre-fetched at dial time.
   *
   * **Keyed on the correlation id, not the call id**, for the same reason
   * {@link reattachBorrowedBrowserLeg} is: the answer can precede the resolution
   * of the dial that would have told the caller the call id — a fast carrier
   * answers while `createUnboundBridgedCall` is still awaiting its INSERT — and
   * that is the exact race late binding makes ordinary rather than rare.
   *
   * The refusals, and what each one prevents:
   *  - `endHandled`/`ending`: the call is over or settling; a socket bound now
   *    would relay onto a session about to be destroyed.
   *  - an OWNED leg (`browserWsOwned`, the session default): no entry point here
   *    creates one, so reaching this with one means the call was not dialled
   *    unbound.
   *  - a leg that **has ever been bound** (`session.browserLegBound`): a second
   *    bind would silently displace a live agent mid-conversation —
   *    `adoptBorrowedBrowserLeg` drops the previous reference without closing or
   *    notifying it, so the first agent would simply go quiet. A socket that was
   *    bound and then DROPPED is this same case and is also refused: it is
   *    `reattachBorrowedBrowserLeg`'s job, which is the path that disarms the
   *    grace window. The flag rather than `browserWs` because the close handler
   *    leaves the reference in place, so the reference cannot tell "dropped"
   *    from "never bound" — and those two need opposite answers here.
   *  - a closed socket: the agent went away between the caller's check and here.
   *
   * On success it attaches through the same {@link attachBorrowedBrowserLeg} the
   * dial-time path uses — so listener teardown, Nagle and the status frame are
   * identical — and then emits `bridged` if both legs are live, which they are
   * whenever the carrier's media is already negotiated.
   *
   * **A connectable inbound call** (`WebRtcInboundCallParams.connectable`) is bound the same way,
   * keyed on the inbound call's correlation id, and the bind is also where its agent takes over:
   * whatever the bridge plays to the caller (the hold, {@link playInboundHold}) is stopped
   * synchronously before the relay attaches, the max duration is re-armed in full from now, and
   * talk time counts from now. A recording the call asked for starts at the `bridged` moment
   * ({@link startInboundRecording}).
   */
  bindBorrowedBrowserLeg(correlationId: string, ws: WebSocket): boolean {
    const session = this.findByCorrelationId(correlationId);
    if (!session || session.isTearingDown) return false;
    if (session.browserWsOwned) {
      log.warn({ callId: session.callId, correlationId }, 'Bind refused: browser leg is bridge-owned');
      return false;
    }
    if (session.browserLegBound) {
      log.warn(
        { callId: session.callId, correlationId, graceArmed: session.browserLegGraceArmed },
        'Bind refused: this call already has a bound browser leg (a re-attach is the route for a dropped one)',
      );
      return false;
    }
    if (ws.readyState !== 1 /* OPEN */) return false;

    // A connectable inbound call: the agent takes over the line. What the bridge plays to the
    // caller (the hold) stops HERE, before the relay attaches, so not one frame of it follows the
    // agent's first word; talk time and the max duration start now.
    if (session.inboundConnectable) this.takeInboundCallToAgent(session);
    this.attachBorrowedBrowserLeg(session, ws, session.browserHangupOutcome, session.browserLegGraceMs);
    log.info(
      { callId: session.callId, correlationId, status: session.status, answered: session.answeredAt != null },
      'Borrowed browser leg bound',
    );
    this.emitBridgedIfLive(session);
    return true;
  }

  /**
   * Re-attach a **borrowed** media socket to a call whose previous socket dropped
   * — the wifi-blip path. Disarms the deferred hangup and resumes
   * relay onto the new socket; returns false when there is nothing to resume onto.
   *
   * Keyed on the caller's own `correlationId`, not the call id, for the same
   * reason the lifecycle events are: the call id is only knowable once
   * `createBridgedCall` has resolved, and a socket can drop before that — during
   * the dial, which is exactly the network-drop-during-ring case. A caller that
   * could only re-attach by call id would be unable to re-attach at all in the
   * window it most needs to.
   *
   * A `false` return is not an error and must be treated as "the call is over":
   * either the window lapsed and the call already settled, or the id names no
   * live call. Deliberately refuses an OWNED browser leg — no borrowed entry point
   * creates one, so there is nothing of the caller's to resume.
   *
   * **This path deliberately does NOT emit `bridged`, and
   * {@link bindBorrowedBrowserLeg} deliberately does.** They look alike — both
   * end in `attachBorrowedBrowserLeg` on a live call — but a subscriber reads the
   * two as different facts. The agency dialer's `bridged` handler writes
   * `bridged_at` and re-sends the console's connect cue, and `bridged_at` is one
   * of the two columns the SQL abandonment predicate is built on: re-emitting it
   * for a wifi blip would move the recorded bridge instant minutes past the
   * answer and corrupt the compliance measurement of a call that was in fact
   * bridged on time. A re-attach resumes a bridge; it does not create one. Keep
   * the two paths distinct — `emitBridgedIfLive`'s once-per-call latch would now
   * swallow such an emission anyway, but that is a backstop, not the reason.
   *
   * **A leg that has NEVER been bound is refused**, and that guard is
   * load-bearing rather than tidy. Under late binding an unbound session has
   * `browserWsOwned === false`, `endHandled === false` and `ending === false`,
   * so every other refusal above passes and a reconnecting station socket would
   * be joined to a call that is still RINGING — defeating late binding and
   * putting the ringing panel back on the console, which is the popup late binding
   * exists to remove. `session.browserLegBound` is the test rather than
   * `session.browserWs`, because the close handler arms the grace window without
   * clearing the reference: a dropped socket and a never-bound one are
   * indistinguishable through it and need opposite answers.
   *
   * The agency dialer's `AgencyDialer.reattachStation` relies on the refusal:
   * it reads a `false` as "nothing live to resume", returns null, and the
   * console renders the reconnect from `takeMissedRelease` instead. That is the
   * correct outcome for an unbound attempt and not a lost reconnection — the
   * attempt binds at the ANSWER to whatever socket the station registry holds by
   * then, so a socket that reconnects during the ring needs no resumption at
   * all; it simply has to be registered before the carrier answers.
   */
  reattachBorrowedBrowserLeg(correlationId: string, ws: WebSocket): boolean {
    const session = this.findByCorrelationId(correlationId);
    if (!session || session.isTearingDown) return false;
    if (session.browserWsOwned) {
      log.warn({ callId: session.callId }, 'Re-attach refused: browser leg is bridge-owned');
      return false;
    }
    if (!session.browserLegBound) {
      log.warn(
        { callId: session.callId, correlationId, status: session.status },
        'Re-attach refused: this attempt has never been bound (late binding — it binds at the answer)',
      );
      return false;
    }
    if (ws.readyState !== 1 /* OPEN */) return false;

    const wasArmed = session.clearBrowserLegGrace();
    // `adoptBorrowedBrowserLeg` inside the attach runs the previous attempt's
    // listener teardown, so the dead socket's handlers go with it — including the
    // `close` handler that armed the window we just disarmed.
    this.attachBorrowedBrowserLeg(session, ws, session.browserHangupOutcome, session.browserLegGraceMs);
    log.info(
      { callId: session.callId, correlationId, wasArmed, status: session.status },
      'Borrowed browser leg re-attached',
    );
    return true;
  }

  /**
   * End a call by the caller's correlation id, under an outcome the caller names.
   *
   * The counterpart to {@link playClipToCarrierThenHangUp} for the cases where no
   * clip can be played — and, like it, keyed on the correlation id because a
   * caller that needs to end a call during the dial does not yet know its call id.
   * Returns false when there is no live call by that id.
   *
   * `onlyWhileRinging` (pacing's surplus cancel, PR21): also false, with nothing sent, for a call
   * its carrier says is no longer ringing, where the carrier can be asked
   * (`CarrierModule.asksBeforeSurplusCancel`). Its answer, or its end, is on its way here.
   */
  async forceEndWithOutcome(correlationId: string, outcome: string, opts: { onlyWhileRinging?: true } = {}): Promise<boolean> {
    const session = this.findByCorrelationId(correlationId);
    if (!session || session.endHandled) return false;
    if (opts.onlyWhileRinging && session.carrier?.asksBeforeSurplusCancel) {
      const ringing = await this.carrierSaysRinging(session);
      if (!ringing || session.answeredAt !== null || session.isTearingDown) return false;
    }
    await this.localHangup(session.callId, { status: session.localEndStatus(), outcome });
    return true;
  }

  /**
   * Whether the carrier has the unanswered call still ringing. True too when it does not say in
   * time: the cancel then goes on what this server knows, as on a carrier that cannot be asked.
   */
  private async carrierSaysRinging(session: WebRtcBridgeSession): Promise<boolean> {
    const carrierCallId = session.carrierCallId || session.providerCallId;
    if (!carrierCallId) return true;
    try {
      const adapter = await this.carrierCallbackAdapter(session.callId, session.provider);
      if (!adapter) return true;
      const read = await withTimeoutOr(adapter.getCallStatus(carrierCallId), SURPLUS_CANCEL_ASK_MS, null);
      return read === null || STILL_RINGING.has(read.status);
    } catch (err) {
      log.warn({ err, callId: session.callId }, 'Could not ask the carrier whether a surplus call still rings, cancelling it');
      return true;
    }
  }

  /**
   * Play a cached clip to the **carrier** leg, then hang up.
   *
   * The abandoned-call path needs this: a customer has answered and there is no
   * agent, so they must hear an apology rather than silence or a dead line. It
   * lives here because it is entirely bridge vocabulary — a clip hash, a wire
   * format and a terminal outcome — and the bridge stays ignorant of *why* a
   * caller wants it. The clip hash comes from the shared content-addressed
   * clip cache (`tts/tts-file-cache.ts`), so the caller resolves it however it
   * likes.
   *
   * **The first frame goes out as soon as there is media to play into**, because
   * the whole requirement is that the customer hears nothing longer than the clip's
   * own latency: with the carrier's media up it goes before the first await
   * ({@link PacedAudioStreamer} sends frame 0 at the top of its loop and only then
   * sleeps to the schedule); with the stream not open yet, as soon as its `start`
   * lands (the wait below, logged as `waitedMs` on the "Playing clip" line).
   *
   * **Playback is paced at real time, not blasted.** The clip is streamed in 20ms
   * frames against a monotonic schedule: a carrier's jitter buffer discards audio pushed faster than it plays, so a
   * burst-then-sleep would satisfy "we sent the whole apology" while the customer
   * heard a fragment of it. Pacing also means the hangup lands naturally after the
   * audio rather than being timed against it — the only wait left is
   * {@link CLIP_TAIL_GRACE_MS}, which covers the provider's own buffering, and it
   * is skipped when playback aborted because then there is nothing left to drain.
   *
   * **It waits for the carrier's media** when the stream has not opened yet, up to
   * {@link CLIP_MEDIA_WAIT_MS}: on a carrier whose stream follows our answer XML
   * (Plivo, Twilio) a ring-first call learns there is nobody free before the stream
   * exists. The first frame then goes out as soon as the stream's `start` lands. It
   * never waits on a carrier socket that was open and has closed (a dropped
   * VoiceLink socket, say): no clip can play there, so it returns false at once
   * rather than hold the customer in silence.
   *
   * Returns false when there is nothing to play onto (no session, already
   * ending, the carrier's media not up within the wait, or the clip is not on this replica's disk). A
   * `false` obliges the caller to hang up by its own route: the customer is live
   * either way, and the clip is the courtesy, not the mechanism. A clip that
   * started and then aborted — the carrier hung up mid-apology — returns **true**:
   * the call is settled here under the caller's outcome, so a second hangup would
   * be a no-op at best and a second terminal write at worst.
   */
  async playClipToCarrierThenHangUp(
    correlationId: string,
    opts: { clipHash: string; outcome: string; status?: WebRtcCallStatus },
  ): Promise<boolean> {
    const session = this.findByCorrelationId(correlationId);
    if (!session || session.isTearingDown) return false;
    const waitFrom = Date.now();
    if (session.pstnWs?.readyState !== 1 /* OPEN */ || !session.providerMediaReady) {
      // A socket that was open and is gone will not come back for this call: nothing to wait for,
      // except on a carrier that opens it again (GS14): the clip plays if it does in time.
      if (session.pstnWs && session.pstnWs.readyState !== 1 /* OPEN */ && !session.awaitingMedia) {
        log.warn({ callId: session.callId }, 'Carrier media socket closed — cannot play the abandon clip');
        return false;
      }
      if (!await this.waitForCarrierMedia(session, CLIP_MEDIA_WAIT_MS) || session.isTearingDown) {
        log.warn({ callId: session.callId, waitedMs: Date.now() - waitFrom }, 'Carrier media not up for the abandon clip — cannot play');
        return false;
      }
    }
    const waitedMs = Date.now() - waitFrom;

    const clip = this.convertClipForCarrier(session, opts.clipHash);
    if (!clip) {
      log.warn({ callId: session.callId, clipHash: opts.clipHash }, 'Abandon clip unavailable — cannot play');
      return false;
    }

    const clipMs = Math.ceil((clip.buffer.length / clip.byteRate) * 1000);
    log.info(
      // `waitedMs`: the silence before the clip while the carrier's stream opened (0 when it was up).
      { callId: session.callId, outcome: opts.outcome, clipMs, waitedMs },
      'Playing clip to carrier leg before hangup',
    );

    const play = async () => {
      const paced = new PacedAudioStreamer({
        frameBytes: Math.max(2, Math.round((clip.byteRate * CLIP_FRAME_MS) / 1000)),
        frameMs: CLIP_FRAME_MS,
        maxDurationMs: clipMs + CLIP_STREAM_GRACE_MS,
        callId: session.callId,
      });
      return { streamer: paced, result: await paced.stream(clip.buffer, this.makeClipSink(session)) };
    };
    let { streamer, result } = await play();
    // Cut off by a socket the carrier opens again (GS14): once more from the start, if it is back in time.
    if (result !== 'completed' && session.awaitingMedia && !session.isTearingDown
      && await this.waitForCarrierMedia(session, CLIP_MEDIA_WAIT_MS) && !session.isTearingDown) {
      ({ streamer, result } = await play());
    }

    // Let the provider drain what it has buffered. Only on a clean finish: an
    // abort means the socket closed or the deadline lapsed, and holding the
    // customer half a second longer for audio nobody is receiving is the opposite
    // of the courtesy this exists for.
    if (result === 'completed') {
      await new Promise<void>((resolve) => { setTimeout(resolve, CLIP_TAIL_GRACE_MS); });
    } else {
      log.warn(
        { callId: session.callId, framesSent: streamer.sentFrames, clipMs },
        'Abandon clip playback aborted before the end — hanging up now',
      );
    }

    await this.localHangup(session.callId, {
      status: opts.status ?? session.localEndStatus(),
      outcome: opts.outcome,
    });
    return true;
  }

  /**
   * Convert a cached clip to this session's carrier wire format (the carrier module's
   * `encodeClip`).
   */
  private convertClipForCarrier(
    session: WebRtcBridgeSession,
    clipHash: string,
  ): { buffer: Buffer; byteRate: number } | null {
    const clip = readTtsPcm(clipHash);
    if (!clip) return null;

    // A session with no carrier module has no wire format, so there is nothing to
    // play.
    return session.carrier ? session.carrier.media.encodeClip(clip.pcm16, clip.sampleRate) : null;
  }

  /**
   * {@link WebRtcBridgeSession.whenCarrierMediaReady}, given up as false after `ms`. A waiter the
   * timeout gave up on stays in the session's `mediaReadyWaiters` until the stream starts or the
   * session's teardown releases it (`destroy` settles every waiter), so it never outlives the call.
   */
  private async waitForCarrierMedia(session: WebRtcBridgeSession, ms: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); });
    try {
      return await Promise.race([session.whenCarrierMediaReady(), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The pacer's sink for the carrier leg, framed exactly as the browser→carrier
   * relay frames it. Kept identical on purpose: a clip that reached the customer in
   * a different envelope than live audio would be a second format to keep working.
   *
   * `isOpen` is what stops a clip mid-word when the customer hangs up, and
   * `bufferedAmount` is what stops us out-running a slow carrier — both read live
   * off the socket rather than being captured, because the socket is replaced on
   * neither path but *closed* on both.
   */
  private makeClipSink(session: WebRtcBridgeSession): PacedStreamSink {
    return {
      isOpen: () => session.pstnWs?.readyState === 1 && !session.isTearingDown,
      bufferedAmount: () => (session.pstnWs as unknown as { bufferedAmount?: number } | null)?.bufferedAmount ?? 0,
      send: (payloadBase64: string) => {
        if (!session.pstnWs || !session.carrier) return;
        const frame = session.carrier.media.frameOutbound(payloadBase64, session.providerStreamId);
        if (frame) this.send(session.pstnWs, frame);
      },
    };
  }

  // ─── Inbound calls (docs/inbound.md §3, §3.2) ──────────────────────────────

  /**
   * Take in a call a customer placed to one of a tenant's numbers, already answered by the
   * inbound answer webhook, whose media leg (`params.callId`) that webhook wrote: register a
   * session for it, take the shared slots, mint the provider token and hand back the stream the
   * answer XML names. Nothing is placed at the carrier: the carrier connects the stream when it
   * runs our answer XML, and the call is hung up through the credential it arrived on
   * (`call_control`).
   *
   * What differs from an outbound leg, and why:
   *  - **answered at once**: our answer XML answers the call, so the session is anchored here
   *    (talk time and the `answered` lifecycle event count from our answer) and there is no ring
   *    deadline. In its place, the **media deadline** ({@link INBOUND_MEDIA_DEADLINE_SECONDS}): a
   *    stream the carrier never opens, or never negotiates, ends the call `failed` and hangs it up
   *    at the carrier, so a lost stream never holds a caller in silence or a slot until the max
   *    duration;
   *  - **no browser leg**: media from the caller is dropped (nobody is bound); audio to the caller
   *    is what {@link playClipSequenceThenHangUp} plays;
   *  - **admission never refuses** (IB5): over the account's own limit the call is held with no
   *    slot (`account_full`); with the global or the carrier's scope full it is held with no slot
   *    to hear why (`no_capacity`). The caller decides what is played from `capacity`;
   *  - **no webhook token**: the carrier's status for an inbound call goes to the credential-level
   *    hangup URL, which the caller verifies; nothing posts to `…/webrtc-status/:callId`. (A
   *    recording started at the bind mints one then, for its own callback.)
   *
   * A **connectable** call (`params.connectable`, P2) is parked: its browser leg is borrowed and
   * unbound (so {@link bindBorrowedBrowserLeg} can put an agent on it, and a dropped agent socket
   * is held `browserCloseGraceMs` for {@link reattachBorrowedBrowserLeg}), its budget is
   * `parkedSeconds` + the account's max duration (the answer's `maxDurationSeconds`, which the
   * answer XML's stream timeout is; the slot and token lifetimes), and the bridge's own timer ends
   * it if it is still unbound after `parkedSeconds`, a backstop the caller's queue should never
   * reach; the bind re-arms the timer with the full max duration. Its talk time counts from the
   * bind (0 for a call no agent took), and `record` (under the account's recording ceiling)
   * records it from the bind. Any other call's budget is the account's max duration, or
   * `parkedSeconds` when that is longer (a voicemail's prompt and recording must fit).
   *
   * Idempotent per leg: a retried answer webhook (Plivo's own retry) is answered with the live
   * session's stream. A leg that has already ended here is `accepted: false` (`ended`): its
   * answer is a hangup. Never throws.
   */
  async acceptInboundCall(params: WebRtcInboundCallParams): Promise<WebRtcInboundAcceptance> {
    const existing = this.sessions.get(params.callId);
    if (existing) {
      if (existing.isTearingDown || !existing.answerStreamUrl) return { accepted: false, reason: 'ended' };
      return {
        accepted: true,
        streamUrl: existing.answerStreamUrl,
        maxDurationSeconds: existing.maxDurationSeconds ?? DEFAULT_WEBRTC_MAX_DURATION_SECONDS,
        capacity: existing.inboundCapacity ?? 'not_requested',
      };
    }
    const provider = params.provider;
    const carrier = findCarrierModule(provider);
    let base: string;
    try {
      base = this.webhookUrls.baseUrl(provider);
    } catch {
      base = '';
    }
    if (!carrier || base === '') {
      log.error({ callId: params.callId, provider }, 'Inbound call on a carrier with no stream to offer (no carrier module or no webhook base)');
      return { accepted: false, reason: 'stream_unavailable' };
    }
    const providerToken = crypto.randomUUID();
    let urls: CarrierUrls;
    try {
      urls = buildCarrierUrls({
        base, callId: params.callId, mediaUrlInDialRequest: false, streamTokenIn: carrier.streamTokenIn,
        providerToken, webhookToken: undefined, routeHint: this.options.carrierRouteHint ?? null,
      });
    } catch (err) {
      log.error({ err, callId: params.callId, provider }, 'Inbound call: the webhook base is not a URL — no stream to offer');
      return { accepted: false, reason: 'stream_unavailable' };
    }
    if (!urls.answerStreamUrl) return { accepted: false, reason: 'stream_unavailable' };

    // One read of the account's settings row for both the max duration and the recording ceiling.
    // A read that fails is the default duration, and records nothing.
    const settings = await accountSettingsRepository.findByTenantAndAccount(params.tenantId, params.accountId)
      .then((row) => ({ ok: true as const, row }), (err: unknown) => ({ ok: false as const, err }));
    const maxDuration = (settings.ok ? settings.row?.webrtc_max_duration_seconds : null) ?? DEFAULT_WEBRTC_MAX_DURATION_SECONDS;
    // Never shorter than the media deadline: a call is not even playable before then.
    const parkedSeconds = params.connectable
      ? Math.max(INBOUND_MEDIA_DEADLINE_SECONDS, Math.ceil(Number.isFinite(params.parkedSeconds) ? params.parkedSeconds : 0))
      : 0;
    // A connectable call may be held `parkedSeconds` before its max duration even starts; any other
    // call's `parkedSeconds` is a floor on its budget (a voicemail's prompt and recording).
    const floorSeconds = !params.connectable && Number.isFinite(params.parkedSeconds) ? Math.max(0, Math.ceil(params.parkedSeconds)) : 0;
    const budgetSeconds = params.connectable ? parkedSeconds + maxDuration : Math.max(maxDuration, floorSeconds);
    // Recording is decided once, under the account's ceiling (NULL ⇒ not allowed, as for a dial).
    let recordEnabled = false;
    if (params.connectable && params.record) {
      if (settings.ok) recordEnabled = settings.row?.allow_recording ?? false;
      else log.warn({ err: settings.err, callId: params.callId }, 'Could not read the account`s recording ceiling — not recording the inbound call');
    }
    const slotTtlSeconds = budgetSeconds + SLOT_TTL_GRACE_SECONDS;
    const concurrencyKey = crypto.randomUUID();
    let capacity: 'admitted' | 'account_full' | 'no_capacity' | 'not_requested' = 'not_requested';
    if (params.takeSlots) {
      try {
        // An inbound call on a tenant carrier account takes that account's own cap too (CR13).
        await admitBridgeCall(this.guardHost, {
          concurrencyKey, tenantId: params.tenantId, accountId: params.accountId, provider, slotTtlSeconds,
          telephonyCredentialId: params.telephonyCredentialId,
        });
        capacity = 'admitted';
        this.noteLease({ op: 'held', lease: { callId: params.callId, concurrencyKey, tenantId: params.tenantId, accountId: params.accountId, provider, credentialId: params.telephonyCredentialId ?? null } });
      } catch (err) {
        capacity = err instanceof WebRtcCallError && err.code === 'account_concurrency_limit' ? 'account_full' : 'no_capacity';
        log.warn({ err, callId: params.callId, capacity }, 'Inbound call admitted with no telephony slot');
      }
    }
    // A `no_capacity` call only hears "busy" and is never connected: the router takes its
    // admission and its recording back (`refuseAdmission`, the spine and the leg row). The session
    // drops it too, so a recording URL the carrier still sends is discarded at the bridge's door,
    // logged and counted (RC1), rather than silently by the repository's guard.
    if (capacity === 'no_capacity') recordEnabled = false;
    // The admission awaited: a retry of the same answer may have registered the leg meanwhile.
    const raced = this.sessions.get(params.callId);
    if (raced) {
      if (capacity === 'admitted') await this.releaseSlotsByKey(concurrencyKey, params.tenantId, params.accountId, provider, params.callId);
      return this.acceptInboundCall(params);
    }

    const session = new WebRtcBridgeSession({
      callId: params.callId,
      tenantId: params.tenantId,
      accountId: params.accountId,
      callerId: params.callerId,
      destinationPhone: params.destinationPhone,
      provider,
    });
    session.correlationId = params.correlationId;
    session.telephonyCredentialId = params.telephonyCredentialId;
    session.carrierCallId = params.carrierCallId;
    session.providerCallId = params.carrierCallId;
    session.status = 'in_progress';
    session.inboundCapacity = capacity;
    session.answerStreamUrl = urls.answerStreamUrl;
    // What the answer told the carrier (and tells a retried answer): the whole budget.
    session.maxDurationSeconds = budgetSeconds;
    if (params.connectable) {
      session.inboundConnectable = true;
      session.inboundBoundMaxSeconds = maxDuration;
      session.talkCountsFromBind = true;
      session.recordEnabled = recordEnabled;
      session.markBorrowedUnbound('agent_disconnected', Math.max(0, params.browserCloseGraceMs));
    }
    if (capacity === 'admitted') {
      session.concurrencyKey = concurrencyKey;
      session.slotsHeld = true;
    }
    if (carrier.media.negotiatesOnStart) session.providerMediaReady = false;
    this.sessions.set(params.callId, session);
    this.anchorAnswer(session);
    // A connectable call's timer is the parked backstop until the bind re-arms it.
    session.setMaxDurationTimer(params.connectable ? parkedSeconds : budgetSeconds, () => {
      this.inBackground(this.localHangup(params.callId, { status: session.localEndStatus(), outcome: 'max_duration_reached' }),
        params.callId, 'Error ending an inbound call on max duration');
    });
    session.setRingDeadlineTimer(INBOUND_MEDIA_DEADLINE_SECONDS, () => {
      if (session.providerMediaReady && session.pstnWs?.readyState === 1) return;
      log.warn({ callId: params.callId }, 'Inbound call: the carrier never opened or negotiated our stream — ending it');
      this.inBackground(this.endCall(params.callId, {
        status: 'failed', outcome: 'inbound_media_timeout', errorCode: 'INBOUND_MEDIA_TIMEOUT', hangupProvider: true,
      }), params.callId, 'Error ending an inbound call past its media deadline');
    });
    await this.tokens.storeWsToken(params.callId, providerToken, slotTtlSeconds, 'provider');
    log.info(
      { callId: params.callId, provider, capacity, connectable: params.connectable, parkedSeconds, record: recordEnabled },
      'Inbound call taken in — waiting for the carrier stream',
    );
    return { accepted: true, streamUrl: urls.answerStreamUrl, maxDurationSeconds: budgetSeconds, capacity };
  }

  /**
   * Play `clipHashes` to the carrier leg in order, then hang up under `outcome`: the inbound
   * caller's greeting and messages (docs/inbound.md §3, P1). The sequence counterpart of
   * {@link playClipToCarrierThenHangUp}, keyed on the correlation id the same way, with what an
   * inbound call needs that an abandoned outbound one does not:
   *
   *  - it **waits for the carrier's media** (the stream opening and negotiating, which follows our
   *    answer XML), rather than refusing a leg that is not up yet. The wait is bounded by the
   *    teardown, which always settles it: the media deadline, a caller who hangs up first, the max
   *    duration;
   *  - each clip is paced exactly as the apology clip is ({@link PacedAudioStreamer}, the
   *    carrier's framing); a clip not on this replica's disk is skipped, logged, and the rest play;
   *  - a caller who goes mid-clip (the stream closes, the call ends) **stops the sequence with no
   *    hangup of ours**: the call ends by its own path (the stream's close, the carrier's hangup),
   *    and the answer is `aborted` so the caller can tell a caller who left from one who heard it
   *    all. A clip cut by its own deadline with the leg still up is hung up as `completed`.
   * Never throws.
   */
  async playClipSequenceThenHangUp(
    correlationId: string,
    opts: { clipHashes: readonly string[]; outcome: string },
  ): Promise<ClipSequenceResult> {
    const session = this.findByCorrelationId(correlationId);
    if (!session || session.isTearingDown) return 'not_found';
    try {
      if (!await session.whenCarrierMediaReady() || session.isTearingDown) return 'no_media';
      const sink = this.makeClipSink(session);
      for (const clipHash of opts.clipHashes) {
        if (!sink.isOpen()) return 'aborted';
        const clip = this.convertClipForCarrier(session, clipHash);
        if (!clip) {
          log.warn({ callId: session.callId, clipHash }, 'Inbound clip unavailable on this replica — skipping it');
          continue;
        }
        const clipMs = Math.ceil((clip.buffer.length / clip.byteRate) * 1000);
        const streamer = new PacedAudioStreamer({
          frameBytes: Math.max(2, Math.round((clip.byteRate * CLIP_FRAME_MS) / 1000)),
          frameMs: CLIP_FRAME_MS,
          maxDurationMs: clipMs + CLIP_STREAM_GRACE_MS,
          callId: session.callId,
        });
        if (await streamer.stream(clip.buffer, sink) === 'aborted' && !sink.isOpen()) return 'aborted';
      }
      if (!sink.isOpen()) return 'aborted';
      await new Promise<void>((resolve) => { setTimeout(resolve, CLIP_TAIL_GRACE_MS); });
      if (!sink.isOpen()) return 'aborted';
      await this.localHangup(session.callId, { status: session.localEndStatus(), outcome: opts.outcome });
      return 'completed';
    } catch (err) {
      log.error({ err, callId: session.callId }, 'Inbound clip sequence failed — hanging the call up');
      await this.localHangup(session.callId, { status: session.localEndStatus(), outcome: opts.outcome }).catch(() => undefined);
      return 'aborted';
    }
  }

  /**
   * Hold an inbound caller: play `preambleClipHashes` once (the greeting, a recording notice),
   * then loop the hold clip (or, with none, the built-in generated hold tone: IQ24) until the hold
   * is stopped. **Never hangs up**, and nothing here ends the call: the caller decides what
   * follows (an agent, an overflow message, a voicemail), and the call's own budget (the parked
   * max-duration backstop, {@link acceptInboundCall}) bounds it.
   *
   * Like {@link playClipSequenceThenHangUp} it waits for the carrier's media first and paces
   * every clip at real time in the carrier's framing; a clip not on this replica's disk is skipped
   * (a missing hold clip falls back to the tone). It resolves:
   *  - `released` when the hold is stopped with the leg still up: {@link bindBorrowedBrowserLeg}
   *    (an agent took the call), {@link stopInboundHold}, {@link recordInboundAudio}, or a later
   *    `playInboundHold` on the same call. Each stops it synchronously: its sink refuses every
   *    frame from that instant, so none is sent after the call that stopped it returns;
   *  - `aborted` when the caller went (the stream closed, the call ended) while it played;
   *  - `no_media` when the call ended before the carrier's media was negotiated;
   *  - `not_found` when no live call has that correlation id.
   * Never throws.
   */
  async playInboundHold(correlationId: string, opts: InboundHoldOptions): Promise<InboundHoldResult> {
    const session = this.findByCorrelationId(correlationId);
    if (!session || session.isTearingDown) return 'not_found';
    const playback = this.claimCarrierPlayback(session);
    const leg = this.makeClipSink(session);
    // How a hold that is no longer playing ended. The leg is read first: teardown stops the
    // playback too, and a caller who left is `aborted`, never `released`.
    const ended = (): InboundHoldResult => (!leg.isOpen() ? 'aborted' : 'released');
    try {
      if (!await session.whenCarrierMediaReady() || session.isTearingDown) return 'no_media';
      for (const clipHash of opts.preambleClipHashes) {
        if (playback.stopped || !leg.isOpen()) return ended();
        const clip = this.convertClipForCarrier(session, clipHash);
        if (!clip) {
          log.warn({ callId: session.callId, clipHash }, 'Inbound preamble clip unavailable on this replica — skipping it');
          continue;
        }
        await playback.play(clip, false);
      }
      let hold = opts.holdClipHash ? this.convertClipForCarrier(session, opts.holdClipHash) : null;
      if (opts.holdClipHash && !hold) {
        log.warn({ callId: session.callId, clipHash: opts.holdClipHash }, 'Inbound hold clip unavailable on this replica — playing the hold tone');
      }
      hold ??= this.holdToneForCarrier(session);
      if (!hold) {
        log.error({ callId: session.callId }, 'Inbound hold: the carrier cannot encode the hold tone — nothing to play');
        return 'no_media';
      }
      if (playback.stopped || !leg.isOpen()) return ended();
      // The preamble is over (or there was none): the caller is now only waiting.
      try {
        opts.onPreambleDone?.();
      } catch (err) {
        log.error({ err, callId: session.callId }, 'Inbound hold: the preamble-done listener threw');
      }
      // The loop ends only when the hold is stopped or the leg goes. A pass cut by its own
      // deadline (a carrier that stopped reading) is retried while the leg is up: the caller is
      // still held, and the call's budget bounds the retries.
      while (!playback.stopped && leg.isOpen()) await playback.play(hold, true);
      return ended();
    } catch (err) {
      log.error({ err, callId: session.callId }, 'Inbound hold failed — the caller hears nothing more from it');
      return ended();
    } finally {
      this.endCarrierPlayback(session, playback);
    }
  }

  /**
   * Stop what the bridge is playing to an inbound caller ({@link playInboundHold}, or a
   * recording's prompt), synchronously: no frame of it is sent after this returns, and its promise
   * resolves `released` at the next frame boundary. A no-op when nothing plays or no live call has
   * that correlation id. Never hangs up.
   */
  stopInboundHold(correlationId: string): void {
    const session = this.findByCorrelationId(correlationId);
    if (!session) return;
    session.carrierPlayback?.stop();
    session.carrierPlayback = null;
  }

  /**
   * Record an inbound caller (a voicemail): stop whatever the bridge plays to them (the hold),
   * play `promptClipHashes` once and, with `beep`, the built-in 400 ms beep (IQ14), then capture
   * the caller's audio until `maxSeconds` of it (or of wall clock from its start, so a carrier
   * that stops sending frames still ends it), or until the caller hangs up. **Never hangs up**: a
   * `completed` recording leaves the caller on the line for the caller to end.
   *
   * The capture is a carrier tap (`WebRtcBridgeSession.installCarrierTap`), installed only for the
   * recording: every negotiated media frame from the caller is decoded through a codec of its own
   * (the relay's stateful codec is never shared) and kept, bounded to `maxSeconds` of PCM16 at
   * 16 kHz. The carrier's message handler feeds it before its browser-leg check, so the caller is
   * recorded with nobody bound.
   *
   * A second recording on the same call ends the first (`completed`, with what it had). Waits for
   * the carrier's media first. Resolves (never throws):
   *  - `completed` / `caller_left`, with the audio captured (`caller_left` during the prompt has
   *    none);
   *  - `no_media` / `not_found`, with none.
   */
  async recordInboundAudio(correlationId: string, opts: InboundRecordOptions): Promise<InboundAudioRecording> {
    const session = this.findByCorrelationId(correlationId);
    if (!session || session.isTearingDown) return noRecording('not_found');
    const playback = this.claimCarrierPlayback(session);
    const leg = this.makeClipSink(session);
    try {
      if (!await session.whenCarrierMediaReady() || session.isTearingDown) return noRecording('no_media');
      const prompt: Array<{ buffer: Buffer; byteRate: number } | null> = (opts.promptClipHashes ?? []).map((clipHash) => {
        const clip = this.convertClipForCarrier(session, clipHash);
        if (!clip) log.warn({ callId: session.callId, clipHash }, 'Recording prompt clip unavailable on this replica — skipping it');
        return clip;
      });
      if (opts.beep) prompt.push(this.encodeToneForCarrier(session, recordBeepPcm16()));
      for (const clip of prompt) {
        if (!leg.isOpen()) return noRecording('caller_left');
        // A prompt stopped by someone else (stopInboundHold) is cut short; the recording still runs.
        if (clip) await playback.play(clip, false);
      }
    } catch (err) {
      log.error({ err, callId: session.callId }, 'Recording prompt failed — recording without it');
    } finally {
      this.endCarrierPlayback(session, playback);
    }
    if (session.isTearingDown || !leg.isOpen()) return noRecording('caller_left');
    return this.captureCarrierAudio(session, Math.max(0, opts.maxSeconds));
  }

  /** Run the carrier tap for one recording ({@link recordInboundAudio}). */
  private captureCarrierAudio(session: WebRtcBridgeSession, maxSeconds: number): Promise<InboundAudioRecording> {
    return new Promise<InboundAudioRecording>((resolve) => {
      // Whole PCM16 samples only.
      const maxBytes = Math.floor((maxSeconds * INBOUND_RECORDING_BYTE_RATE) / 2) * 2;
      const codec = session.carrier?.media.createCodec() ?? null;
      const chunks: Buffer[] = [];
      let bytes = 0;
      let done = false;
      let timer: NodeJS.Timeout | null = null;
      const finish = (result: 'completed' | 'caller_left'): void => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        session.removeCarrierTap(tap);
        const pcm16 = Buffer.concat(chunks, bytes);
        const seconds = pcm16.length / INBOUND_RECORDING_BYTE_RATE;
        log.info({ callId: session.callId, result, seconds }, 'Inbound recording finished');
        resolve({ result, pcm16, sampleRate: INBOUND_RECORDING_SAMPLE_RATE, seconds });
      };
      const tap: CarrierTap = {
        feed: (wire: Buffer) => {
          if (done || !codec) return;
          const pcm = codec.carrierToPcm16k(wire);
          const take = pcm.length <= maxBytes - bytes ? pcm : pcm.subarray(0, maxBytes - bytes);
          if (take.length > 0) {
            chunks.push(take);
            bytes += take.length;
          }
          if (bytes >= maxBytes) finish('completed');
        },
        close: () => finish('caller_left'),
      };
      if (maxBytes <= 0 || !codec) {
        finish('completed');
        return;
      }
      timer = setTimeout(() => finish('completed'), maxSeconds * 1000);
      session.installCarrierTap(tap);
      log.info({ callId: session.callId, maxSeconds }, 'Inbound recording started');
    });
  }

  /**
   * Feed one carrier media frame (decoded once by `onPstnMessage`, which dropped an oversized one)
   * to the session's tap. One the tap cannot take is dropped and logged: never thrown out of the
   * socket listener.
   */
  private feedCarrierTap(session: WebRtcBridgeSession, tap: CarrierTap, wire: Buffer): void {
    try {
      tap.feed(wire);
    } catch (err) {
      log.warn({ err, callId: session.callId }, 'Dropped a carrier media frame the recording could not take');
    }
  }

  /**
   * Take over the line the bridge plays to an inbound caller (a hold, a recording's prompt): stop
   * what plays now, synchronously, and become it. The handle plays clips through a sink that
   * refuses every frame once the handle is stopped, so a stop (by {@link stopInboundHold}, a bind,
   * the next claim, or teardown) is never followed by a frame.
   */
  private claimCarrierPlayback(session: WebRtcBridgeSession): CarrierPlayback {
    session.carrierPlayback?.stop();
    const leg = this.makeClipSink(session);
    let stopped = false;
    let streamer: PacedAudioStreamer | null = null;
    const sink: PacedStreamSink = {
      isOpen: () => !stopped && leg.isOpen(),
      bufferedAmount: () => leg.bufferedAmount(),
      send: (payloadBase64: string) => {
        if (!stopped) leg.send(payloadBase64);
      },
    };
    const playback: CarrierPlayback = {
      get stopped() { return stopped; },
      stop: () => {
        stopped = true;
        streamer?.abort();
      },
      play: async (clip, loop) => {
        if (stopped) return;
        const clipMs = Math.ceil((clip.buffer.length / clip.byteRate) * 1000);
        const current = new PacedAudioStreamer({
          frameBytes: Math.max(2, Math.round((clip.byteRate * CLIP_FRAME_MS) / 1000)),
          frameMs: CLIP_FRAME_MS,
          maxDurationMs: clipMs + CLIP_STREAM_GRACE_MS,
          loop,
          callId: session.callId,
        });
        streamer = current;
        await current.stream(clip.buffer, sink);
        if (streamer === current) streamer = null;
      },
    };
    session.carrierPlayback = playback;
    return playback;
  }

  /** A playback is over: stopped for good, and no longer what the session plays. */
  private endCarrierPlayback(session: WebRtcBridgeSession, playback: CarrierPlayback): void {
    playback.stop();
    if (session.carrierPlayback === playback) session.carrierPlayback = null;
  }

  /**
   * The built-in hold tone in this session's carrier wire format ({@link encodeToneForCarrier}),
   * encoded once per carrier media module and kept: the tone never changes, and the encoded
   * buffer is only read (sliced into frames) by the playback.
   */
  private holdToneForCarrier(session: WebRtcBridgeSession): { buffer: Buffer; byteRate: number } | null {
    const media = session.carrier?.media;
    if (!media) return null;
    if (!this.encodedHoldTone.has(media)) this.encodedHoldTone.set(media, this.encodeToneForCarrier(session, holdTonePcm16()));
    return this.encodedHoldTone.get(media) ?? null;
  }

  /** A generated tone in this session's carrier wire format (`encodeClip`), or null when it has none. */
  private encodeToneForCarrier(
    session: WebRtcBridgeSession,
    tone: { pcm16: Buffer; sampleRate: number },
  ): { buffer: Buffer; byteRate: number } | null {
    return session.carrier ? session.carrier.media.encodeClip(tone.pcm16, tone.sampleRate) : null;
  }

  /**
   * The agent takes a connectable inbound call over ({@link bindBorrowedBrowserLeg}): stop what
   * plays to the caller, start talk time and re-arm the max duration in full, all synchronously.
   */
  private takeInboundCallToAgent(session: WebRtcBridgeSession): void {
    session.carrierPlayback?.stop();
    session.carrierPlayback = null;
    session.talkFrom = new Date();
    const maxDuration = session.inboundBoundMaxSeconds ?? DEFAULT_WEBRTC_MAX_DURATION_SECONDS;
    session.setMaxDurationTimer(maxDuration, () => {
      this.inBackground(this.localHangup(session.callId, { status: session.localEndStatus(), outcome: 'max_duration_reached' }),
        session.callId, 'Error ending an inbound call on max duration');
    });
    this.inBackground(this.limitInboundCallOnCarrier(session, maxDuration), session.callId, 'Error limiting an inbound call on the carrier');
  }

  /**
   * Bound a bound inbound call's length on the carrier's side too, for a carrier whose answer
   * cannot (`TelephonyProvider.limitCallDuration`: Twilio, whose TwiML has no stream timeout as
   * Plivo's answer does). Counted from the call's start, as a dial's limit is: the time it has run
   * so far, the max duration just re-armed, and {@link CARRIER_TIME_LIMIT_MARGIN_SECONDS} so our own
   * max duration ends it first. Only on a carrier whose module declares it
   * (`CarrierModule.limitsInboundCallDuration`), checked before the credential is resolved, so any
   * other carrier's bind costs no lookup. Once per call. Best effort: a failure is logged and never
   * ends the call. Never throws.
   */
  private async limitInboundCallOnCarrier(session: WebRtcBridgeSession, boundMaxSeconds: number): Promise<void> {
    if (session.inboundCarrierLimitSet) return;
    session.inboundCarrierLimitSet = true;
    const callId = session.callId;
    if (!findCarrierModule(session.provider)?.limitsInboundCallDuration) return;
    if (!session.carrierCallId) return;
    let adapter: TelephonyProvider;
    try {
      adapter = await this.telephonyRegistry.getForCredentialId(session.provider, session.telephonyCredentialId, 'call_control', session.tenantId);
    } catch (err) {
      log.warn({ err, callId }, 'Inbound call not limited on the carrier: the carrier account cannot be resolved');
      return;
    }
    if (typeof adapter.limitCallDuration !== 'function') return;
    const ranSeconds = Math.ceil(Math.max(0, Date.now() - session.startedAt.getTime()) / 1000);
    const maxSeconds = ranSeconds + boundMaxSeconds + CARRIER_TIME_LIMIT_MARGIN_SECONDS;
    if (session.isTearingDown) return;
    try {
      await adapter.limitCallDuration(session.carrierCallId, maxSeconds);
      log.info({ callId, maxSeconds }, 'Inbound call limited on the carrier at the bind');
    } catch (err) {
      log.warn({ err, callId }, 'Inbound call not limited on the carrier: it refused or could not be asked (our own max duration still ends it)');
    }
  }

  /**
   * Record a connectable inbound call from the moment an agent is on it (`bridged`): through the
   * carrier's record-on-demand API (`ProviderCapabilities.recordsOnDemand`, Plivo's Record API) on
   * the credential the call arrived on, with a `webhook` token minted now for the recording
   * callback (`…/webrtc-recording/:callId?token=…`, the route outbound recordings already post
   * to). Once per call. A carrier that cannot record on demand, or one that refuses, records
   * nothing and is logged: the call itself is never affected. Never throws.
   */
  private async startInboundRecording(session: WebRtcBridgeSession): Promise<void> {
    if (session.inboundRecordingStarted) return;
    session.inboundRecordingStarted = true;
    const callId = session.callId;
    if (!session.carrierCallId) {
      log.warn({ callId }, 'Inbound recording not started: the carrier`s call id is unknown');
      return;
    }
    let adapter: TelephonyProvider;
    try {
      adapter = await this.telephonyRegistry.getForCredentialId(session.provider, session.telephonyCredentialId, 'call_control', session.tenantId);
    } catch (err) {
      log.warn({ err, callId }, 'Inbound recording not started: the carrier account cannot be resolved');
      return;
    }
    if (!recordsOnDemand(adapter) || !adapter.startRecording) {
      log.warn({ callId, provider: session.provider }, 'Inbound recording not started: the carrier cannot record a live call on demand');
      return;
    }
    const webhookToken = crypto.randomUUID();
    let callbackUrl: string;
    try {
      callbackUrl = buildCarrierUrls({
        base: this.webhookUrls.baseUrl(session.provider), callId, mediaUrlInDialRequest: false,
        // No stream URL is built here (no provider token), so where its token would go is moot.
        streamTokenIn: session.carrier?.streamTokenIn ?? 'query',
        providerToken: undefined, webhookToken, routeHint: this.options.carrierRouteHint ?? null,
      }).recordingCallbackUrl;
    } catch (err) {
      log.warn({ err, callId }, 'Inbound recording not started: no webhook base to receive it');
      return;
    }
    const timeLimitSeconds = session.inboundBoundMaxSeconds ?? DEFAULT_WEBRTC_MAX_DURATION_SECONDS;
    // Lives for the call and then the post-end grace (`clearWsToken`): the carrier posts the
    // recording after the call has ended.
    await this.tokens.storeWsToken(callId, webhookToken, timeLimitSeconds + SLOT_TTL_GRACE_SECONDS, 'webhook');
    if (session.isTearingDown) return;
    try {
      const { recordingId } = await adapter.startRecording(session.carrierCallId, { callbackUrl, timeLimitSeconds });
      log.info({ callId, recordingId }, 'Inbound recording started at the bind');
    } catch (err) {
      log.warn({ err, callId }, 'Inbound recording not started: the carrier refused or could not be asked');
    }
  }

  /**
   * The adapter an inbound callback is checked against: the tenant credential in its URL, resolved
   * for `call_control` (anything not shredded still serves: a disabled or invalid credential's
   * calls are still verified, docs/inbound.md §10) and checked to be of `tenantId` and `provider`.
   * Null when the credential cannot serve (`isCredentialUnavailable`: not found, revoked, shredded,
   * of another tenant or carrier): the callback is refused. Throws when it could not be read (the
   * database, the credential store, or this server's keyring): a fault of ours, which the route
   * answers as one (a status callback 503, which the carrier retries), never as a refusal. Not
   * part of the dialer seam.
   */
  async inboundCallbackAdapter(credentialId: string, tenantId: string, provider: string): Promise<TelephonyProvider | null> {
    try {
      return await this.telephonyRegistry.getForCredentialId(provider, credentialId, 'call_control', tenantId);
    } catch (err) {
      if (!isCredentialUnavailable(err)) {
        log.error({ err, credentialId, provider }, 'Could not read the carrier account an inbound callback must be checked against — answering it as a fault');
        throw err;
      }
      log.warn({ err, credentialId, provider }, 'Cannot resolve the carrier account an inbound callback must be checked against — refusing it');
      return null;
    }
  }

  /**
   * Record a verified inbound callback's nonce for its credential: `replay` for one already seen,
   * `unavailable` when Redis cannot answer (`BridgeWsTokens.claimCredentialCallbackNonce`). The
   * caller decides what that means: Plivo's inbound callbacks fail closed (refused with a 503);
   * Twilio's inbound status callback fails open (TW32: processed with a warning).
   */
  claimInboundCallbackNonce(credentialId: string, nonce: string): Promise<'claimed' | 'replay' | 'unavailable'> {
    return this.tokens.claimCredentialCallbackNonce(credentialId, nonce);
  }

  /** Give back an inbound callback's nonce whose processing failed, so the carrier's retry is not a replay. */
  releaseInboundCallbackNonce(credentialId: string, nonce: string): Promise<void> {
    return this.tokens.releaseCredentialCallbackNonce(credentialId, nonce);
  }

  // ─── Live call listening (docs/listening.md, LS8) ────────────────────────

  /**
   * Attach a supervisor's sink to a call this process bridges: from now on it gets both legs as
   * tagged 20 ms A-law messages (`bridge/listen-tap.ts`), until its owner detaches it or the
   * bridge ends it (`ListenSink.close`: `call_ended`, `tap_error`, `send_backlog`,
   * `listener_disconnected`). Keyed on the call id (`agency_calls.id`). Synchronous, never waits.
   *
   * Refused `not_found` (no session for the call here), `ending` (it is settling) or
   * `not_bridged` (never bridged: still ringing, or an inbound caller parked on hold with no
   * agent bound; or a carrier the bridge relays no audio for). Once bridged, an agent's dropped
   * socket inside its re-attach window is still listenable: the customer is still on the line.
   * The caps (per call, per process, per supervisor) are the caller's, and so is the tap's fault
   * budget (`options`, read when the call's tap is made by its first sink).
   */
  openListenTap(callId: string, sink: ListenSink, options?: ListenTapOpenOptions): OpenListenTapResult {
    const session = this.sessions.get(callId);
    if (!session) return { refused: 'not_found' };
    if (session.isTearingDown) return { refused: 'ending' };
    if (!session.bridged || !session.carrier) return { refused: 'not_bridged' };
    // The budget is the caller's setting (the agency's `AGENCY_LISTEN_FAULT_BUDGET`), passed in:
    // the voice area reads no agency config (LS22 j).
    const handle = session.openListenTap(sink, options?.faultBudget ?? LISTEN_TAP_DEFAULT_FAULT_BUDGET);
    log.info({ callId, listenId: sink.listenId, listeners: session.listenTap?.sinkCount ?? 0 }, 'Listen tap attached');
    return handle;
  }

  /**
   * The live session a caller-supplied correlation id names, if any.
   *
   * A scan rather than a second index: `sessions` is bounded by live concurrency
   * (tens), and an index would be a second thing to keep in step with teardown —
   * a stale entry here would hand a re-attach a session that has already settled.
   */
  private findByCorrelationId(correlationId: string): WebRtcBridgeSession | undefined {
    for (const session of this.sessions.values()) {
      if (session.correlationId === correlationId) return session;
    }
    return undefined;
  }

  /**
   * Register this attempt's `message`/`close`/`error` handlers on a browser socket
   * and return a teardown that removes exactly those three.
   *
   * Named handler references (rather than inline closures) are the point: on a
   * borrowed socket reused across an 8-hour shift, un-removable listeners
   * accumulate one set per call — inert at first, then a
   * `MaxListenersExceededWarning`, then a stale session's close handler racing the
   * live one. This is a real leak, not a theoretical one.
   */
  private registerBrowserLegHandlers(
    session: WebRtcBridgeSession,
    ws: WebSocket,
    hangupOutcome: string,
    graceMs: number = 0,
  ): () => void {
    const callId = session.callId;

    // Routed on `isBinary`, never by trying `JSON.parse`: on an `alaw8` leg every audio
    // frame is binary, and parsing raw A-law as text 50 times a second costs a thrown
    // exception per frame and can, by chance, succeed. Only `ws`'s own `true` means
    // binary: a caller that emits a bare string or Buffer is speaking JSON text.
    const onMessage = (data: Buffer | ArrayBuffer | Buffer[] | string, isBinary?: boolean): void => {
      if (isBinary === true && typeof data !== 'string') {
        this.onBrowserBinary(session, rawDataToBuffer(data));
        return;
      }
      this.onBrowserMessage(session, typeof data === 'string' ? data : data.toString());
    };
    const hangUpForBrowserClose = (): void => {
      this.inBackground(
        this.localHangup(callId, { status: session.localEndStatus(), outcome: hangupOutcome }),
        callId, 'Error ending call on browser close',
      );
    };
    const onClose = (): void => {
      // Only the *current* browser socket ending should end the call (a superseded
      // socket from a reconnect must not). For a borrowed socket this is belt and
      // braces: the teardown has already removed this listener by the time the
      // attempt is over, so a station socket closing BETWEEN attempts never
      // reaches a finished call's handler.
      //
      // **This guard is NOT the grace window** and never was. It resolves which of
      // two *simultaneously open* sockets owns the call; it says nothing about a
      // socket that is simply gone, which is every real network drop. Conflating
      // them hides where the window actually is: the branch below.
      if (session.browserWs !== ws) return;

      // A caller that supplied a grace window gets the call held open rather than
      // hung up: the agent's media path has dropped, but a wifi roam or DHCP
      // re-acquire lands well inside it and the customer is still on the line.
      // Nothing is written anywhere for this — it is a `setTimeout` and nothing
      // else, and it cannot become a Redis TTL even in principle, because what it
      // defers is resuming media onto this in-memory session.
      // A manual (soft-phone) leg holds the window only once answered — see
      // `WebRtcBridgedCallParams.browserCloseGraceMs`.
      const graceApplies = !session.browserLegGraceAfterAnswerOnly || session.answeredAt != null;
      if (graceMs > 0 && graceApplies && !session.browserWsOwned && !session.isTearingDown) {
        log.info({ callId, graceMs, outcome: hangupOutcome }, 'Borrowed browser leg closed — holding for re-attach');
        session.armBrowserLegGrace(graceMs, hangUpForBrowserClose);
        return;
      }

      log.info({ callId, outcome: hangupOutcome }, 'Browser leg closed');
      hangUpForBrowserClose();
    };
    const onError = (err: Error): void => log.warn({ err, callId }, 'Browser leg WebSocket error');

    ws.on('message', onMessage);
    ws.on('close', onClose);
    ws.on('error', onError);

    return () => {
      ws.off('message', onMessage);
      ws.off('close', onClose);
      ws.off('error', onError);
    };
  }

  // ─── PSTN leg (carrier media stream) ────────────────────────────────────────

  /**
   * Verify the provider-WSS token then attach the PSTN leg.
   *
   * Q6 (Manas, 2026-10-09): the check runs for every live session on a carrier,
   * and a token is accepted only when it matches one minted for the call (SEC96, `verifyWsToken`).
   * An unknown call id skips the check and is refused by `attachPstnLeg` itself.
   */
  async attachPstnLegVerified(callId: string, ws: WebSocket, token: string | undefined): Promise<boolean> {
    const session = this.sessions.get(callId);
    if (!session?.carrier) return this.attachPstnLeg(callId, ws);
    if (session.carrier.mediaUpgrade) {
      // Such a carrier's sockets are checked before the upgrade ({@link checkPstnUpgrade}), so one
      // that reaches here came another way (the path-token route) with its signature unread.
      log.warn({ callId }, 'PSTN leg connect without the carrier’s signature checked, rejecting');
      closeQuietly(ws);
      return false;
    }

    // ── HOLD WHAT THE CARRIER SENDS WHILE THE TOKEN IS CHECKED ──────────────
    //
    // `ws` buffers nothing for an event with no listener, and the carrier sends its
    // `start` frame as soon as the socket opens. `attachPstnLeg` registers the real
    // listener only after the token check's Redis round trip, so a `start` that landed
    // inside it was dropped: the call then sat open until the start timeout and ended
    // `provider_start_timeout` (or, under load, a refusal that should have been
    // `unsupported_media_format` became a timeout). The frames are held here, unread,
    // and replayed in order once the leg is attached; on a refused token they are
    // discarded with the socket.
    const early: Array<Buffer | string> = [];
    let dropped = 0;
    const hold = (data: Buffer | string): void => {
      if (early.length < PSTN_EARLY_FRAME_CAP) early.push(data);
      else dropped++;
    };
    ws.on('message', hold);
    let ok: boolean;
    try {
      ok = await this.verifyWsToken(callId, token, 'provider');
    } finally {
      // Nothing is awaited between here and `attachPstnLeg` registering its own
      // listener, so no frame can fall between the two.
      ws.off('message', hold);
    }
    if (!ok) {
      log.warn({ callId }, 'PSTN leg connect with invalid provider token — rejecting');
      closeQuietly(ws);
      return false;
    }
    if (dropped > 0) {
      log.warn({ callId, held: early.length, dropped }, 'PSTN frames past the hold cap during the token check — dropped');
    }
    return this.attachPstnLeg(callId, ws, early);
  }

  /**
   * Check a media socket's upgrade request before it is answered, for a carrier that signs it
   * (`CarrierModule.mediaUpgrade`, docs/gossip.md GS13): the carrier's signature, the URL's token,
   * and a call this process holds and is not ending. `verified` lets the route attach the socket
   * with no second token check; `unsigned` is every other carrier's request, checked after the
   * upgrade as before; anything else is the HTTP status to refuse it with, because such a carrier
   * counts an accepted socket that closes as one of its few reconnects. Only the process that
   * completes the upgrade may call it: the check spends the request's nonce.
   */
  async checkPstnUpgrade(
    callId: string,
    req: { token: string | undefined; query: string; headers: Record<string, string | string[] | undefined> },
  ): Promise<'verified' | 'unsigned' | { refuse: 401 | 404 | 503; reason: string }> {
    const session = this.sessions.get(callId);
    if (!session) {
      return signsMediaUpgrade(req.headers) ? { refuse: 404, reason: 'unknown_call' } : 'unsigned';
    }
    const upgrade = session.carrier?.mediaUpgrade;
    if (!upgrade) return 'unsigned';
    const signature = await upgrade.verify({ callId, query: req.query, headers: req.headers }, config.telephony);
    if (!signature.ok) return { refuse: signature.httpStatus, reason: signature.reason };
    // The session is held here, so its token was minted here: read from memory, not from Redis.
    if (!this.tokens.mintedHere(callId, req.token, 'provider')) return { refuse: 401, reason: 'bad_token' };
    // Read again after the await above, in the tick the upgrade is answered in.
    if (this.sessions.get(callId) !== session || session.isTearingDown) return { refuse: 404, reason: 'call_ending' };
    return 'verified';
  }

  /**
   * Attach the provider media WebSocket (VoiceLink's lead WS, Plivo's `<Stream>`). `early` is what the
   * socket sent before this ran ({@link attachPstnLegVerified}); it is handled first, in
   * order, as though it had arrived after.
   */
  attachPstnLeg(callId: string, ws: WebSocket, early: ReadonlyArray<Buffer | string> = []): boolean {
    const session = this.sessions.get(callId);
    if (!session) {
      log.warn({ callId }, 'PSTN leg connect for unknown WebRTC call');
      closeQuietly(ws);
      return false;
    }

    // ── The terminal flags, not just the map ─────────────────────────────────
    //
    // `endCall` claims the call terminal (`endHandled = true`) and only removes it
    // from `this.sessions` ~100 lines later, AFTER awaiting `hangupProviderLeg` and
    // the repository write. Under ordinary loaded-Postgres latency that window is
    // wide, and a session inside it is still `this.sessions.get`-able — so
    // `!session` alone accepts a carrier leg for a call we have already finalized.
    //
    // The window matters because an unanswered VoiceLink cancel finalizes
    // immediately, so the terminal claim can land exactly when the carrier is
    // bringing the leg up. Accepting there would open the relay onto a dismissed
    // console, land a phantom `answered` entry in the compliance DENOMINATOR, and
    // let the `ended` arm see `bridged: true` and classify `connected` — which is
    // `max_attempts: 0`, permanently retiring a contact nobody ever spoke to.
    //
    // `ending` is refused alongside it: that flag is entered only on the ANSWERED
    // VoiceLink teardown, where we have deliberately closed `pstnWs` and are
    // awaiting `call.ended`. A fresh media connect there would reopen audio on a
    // call being torn down. It cannot starve the confirmation, which arrives on the
    // webhook path (`handleVoicelinkStatus`), never through here.
    if (session.isTearingDown) {
      log.warn(
        { callId, endHandled: session.endHandled, ending: session.ending, answered: session.answeredAt != null },
        'PSTN leg connect for a call already tearing down — refusing so the relay cannot reopen',
      );
      closeQuietly(ws);
      return false;
    }

    const prior = session.pstnWs;
    if (prior && prior !== ws) {
      if (prior.readyState === prior.OPEN) closeQuietly(prior);
    }
    session.pstnWs = ws;
    this.disableNagle(ws, callId);
    const reconnects = session.carrier?.media.reconnectWindowMs !== undefined;
    if (reconnects && (session.providerMediaReady || session.awaitingMedia)) {
      // The carrier's stream coming back (GS14), which may be before the old socket's close is
      // seen here. Nothing is relayed until its `start` names this call; the wait bounds it.
      session.providerMediaReady = false;
      if (!session.awaitingMedia) this.awaitMediaReturn(session, true);
    } else if (session.providerMediaReady) {
      // Media already negotiated (a provider that streams immediately, or a
      // mid-call re-connect): the socket connecting IS the media-ready signal.
      // Media flowing ⇒ the call is live — backstop the answer anchor in case the
      // answer event was dropped, so we never record 0 talk time / misclassify a
      // talked call as no_answer. First-write-wins, so a prior anchor is preserved.
      this.anchorAnswer(session);
      session.noteCarrierMediaReady();
    } else {
      // VoiceLink, Plivo: the socket opens BEFORE the carrier `start` frame. Do NOT anchor
      // answer here (an open-but-silent WS is not a connected call) — wait for a
      // valid `start` (handled in onPstnMessage). Arm a timeout so a WS that never
      // sends `start` is torn down instead of hanging as answered.
      this.armStartTimeout(session);
    }
    log.info({ callId, bothLegs: session.bothLegsConnected, mediaReady: session.providerMediaReady }, 'PSTN leg connected');
    this.emitBridgedIfLive(session);

    ws.on('message', (data: Buffer | string) => {
      // What a replaced socket still sends is not this call's: its `stop` would end a live call.
      if (reconnects && session.pstnWs !== ws) return;
      this.onPstnMessage(session, typeof data === 'string' ? data : data.toString());
    });
    ws.on('close', (code: number) => {
      if (session.pstnWs !== ws) return;
      log.info({ callId, code }, 'PSTN leg closed');
      // If WE closed the WS as part of a local hangup (VoiceLink `ending`), do NOT
      // finalize here — we're deliberately waiting for the carrier's `call.ended`
      // confirmation (or the bounded timeout). A stray close otherwise finalizes.
      if (session.ending) return;
      if (reconnects) {
        this.awaitMediaReturn(session, code !== WS_CLOSED_ABNORMALLY);
        return;
      }
      this.inBackground(this.endCall(callId, {
        status: session.remoteEndStatus(),
        outcome: 'pstn_stream_closed',
        hangupProvider: false,
      }), callId, 'Error ending call on PSTN close');
    });
    ws.on('error', (err) => log.warn({ err, callId }, 'PSTN leg WebSocket error'));
    // Before the closed-socket check below: a socket's frames come before its close.
    for (const data of early) this.onPstnMessage(session, typeof data === 'string' ? data : data.toString());
    if (ws.readyState !== 1 /* OPEN */) {
      if (reconnects) {
        this.awaitMediaReturn(session, false);
        return true;
      }
      this.inBackground(this.endCall(callId, {
        status: session.remoteEndStatus(),
        outcome: 'pstn_stream_closed',
        hangupProvider: false,
      }), callId, 'Error ending call (PSTN closed during attach)');
    }
    return true;
  }

  /** End the call unless its carrier's stream starts in time. */
  private armStartTimeout(session: WebRtcBridgeSession): void {
    const { callId } = session;
    session.setEndConfirmationTimer(this.startTimeoutSeconds, () => {
      if (!session.providerMediaReady && !session.endHandled) {
        log.warn({ callId, socket: session.pstnWs !== null }, 'Carrier media stream never sent a valid start — ending');
        this.inBackground(
          this.endCall(callId, {
            status: 'failed', outcome: 'provider_start_timeout', ...streamNeverStarted(session),
            hangupProvider: session.carrier?.media.reconnectWindowMs !== undefined,
          }),
          callId, 'Error ending call on start timeout',
        );
      }
    });
  }

  /**
   * The media socket of a carrier that opens it again has closed (docs/gossip.md GS14): the call
   * goes on with the relay shut, for the carrier's window and a margin, a longer one when the
   * socket was lost without a close, which the carrier may take a while to notice. The end of the
   * wait ends the call and hangs up, since a closed socket is no hang-up to such a carrier.
   */
  private awaitMediaReturn(session: WebRtcBridgeSession, clean: boolean): void {
    const window = session.carrier?.media.reconnectWindowMs?.(config.telephony);
    if (window === undefined || session.isTearingDown) return;
    const waitMs = window + (clean ? MEDIA_RETURN_MARGIN_MS : MEDIA_RETURN_MARGIN_LOST_MS);
    session.providerMediaReady = false;
    // The wait bounds a stream that never started too.
    session.clearEndConfirmationTimer();
    log.warn({ callId: session.callId, provider: session.provider, clean, waitMs }, 'Carrier media stream dropped, waiting for it to come back');
    session.setMediaWaitTimer(waitMs, () => {
      if (session.endHandled) return;
      log.warn({ callId: session.callId, provider: session.provider }, 'Carrier media stream did not come back, ending the call');
      this.inBackground(this.endCall(session.callId, {
        status: session.remoteEndStatus(),
        outcome: 'pstn_stream_closed',
        ...streamNeverStarted(session),
        hangupProvider: true,
      }), session.callId, 'Error ending call whose media stream did not come back');
    });
  }

  // ─── Media relay ─────────────────────────────────────────────────────────

  private onBrowserMessage(session: WebRtcBridgeSession, raw: string): void {
    const t0 = process.hrtime.bigint();
    let data: any;
    try {
      data = JSON.parse(raw);
    } catch {
      return; // non-JSON control frame
    }
    if (data?.event === 'media' && typeof data.media?.payload === 'string') {
      // An `alaw8` leg's audio is binary; a JSON media frame on it is not its format.
      if (session.browserMediaFormat !== 'pcm16') {
        this.noteIgnoredBrowserMedia(session, 'json media frame on an alaw8 leg');
        return;
      }
      const payload: string = data.media.payload;
      // Relayed only once both legs are live AND the provider stream is negotiated: no one to hear
      // it before (avoids buffering / sending before VoiceLink `start`).
      const relays = session.pstnWs?.readyState === 1 && session.providerMediaReady;
      if (!relays && session.listenTap === null) return;
      // Bound the frame: reject an oversized base64 payload before decoding so a compromised
      // browser token can't drive unbounded allocation on the loop. Not the tap's either.
      if (isOversizedMediaPayload(payload)) {
        if (relays) log.warn({ callId: session.callId, len: payload.length }, 'Dropped oversized browser media frame');
        return;
      }
      // Decoded once, for the relay and the listen tap; neither writes to it.
      const pcm = Buffer.from(payload, 'base64');
      if (relays) this.relayBrowserPcm16(session, pcm, t0);
      // The listen tap, after the relay's write and whether or not it relayed (one field read
      // with nobody listening; the tap never throws).
      const listen = session.listenTap;
      if (listen !== null) listen.feedAgentPcm16(pcm);
    }
    // 'start'/'connected'/'stop' from the browser are informational here.
  }

  /**
   * A `pcm16` agent's media frame (decoded, bounded) → the carrier. The caller has checked the
   * leg's format and that both legs are live with the provider stream negotiated.
   */
  private relayBrowserPcm16(session: WebRtcBridgeSession, pcm: Buffer, t0: bigint): void {
    // Guard the transcode: this runs in a ws 'message' listener, and an uncaught throw here would
    // crash the replica (there is no global uncaughtException handler). Drop the bad frame instead.
    try {
      if (session.carrier && session.codec) {
        // Browser PCM16 16kHz → carrier wire audio (stateful transcode), framed
        // the way the carrier expects.
        const wire = session.codec.pcm16kToCarrier(pcm);
        const frame = session.pstnWs && this.mayRelayToPstn(session)
          ? session.carrier.media.frameOutbound(wire.toString('base64'), session.providerStreamId)
          : null;
        if (session.pstnWs && frame) {
          this.send(session.pstnWs, frame);
          this.recordRelayFrame(session, 'b2p', t0);
        }
      }
    } catch (err) {
      log.warn({ err, callId: session.callId }, 'Dropped malformed browser media frame');
    }
  }

  /**
   * A binary frame from the browser leg: raw A-law 8 kHz on an `alaw8` leg
   * (contracts `AgencyStationMediaFormat`), ignored on a `pcm16` one.
   *
   * Passthrough when the carrier's wire audio is A-law too (VoiceLink): the bytes go
   * out as they came, base64 inside the carrier's frame — no decode, no resample, no
   * encode. Any other carrier transcodes A-law → PCM16 16 kHz → its codec, the same
   * path a `pcm16` leg takes from the middle on. Same gates as the JSON path, in the
   * same order: nothing is relayed before the carrier stream is live, and a bad frame
   * is dropped before any work is done on it.
   */
  private onBrowserBinary(session: WebRtcBridgeSession, alaw: Buffer): void {
    const t0 = process.hrtime.bigint();
    if (session.browserMediaFormat !== 'alaw8') {
      this.noteIgnoredBrowserMedia(session, 'binary frame on a pcm16 leg');
      return;
    }
    this.relayBrowserAlaw(session, alaw, t0);
    // The listen tap, after the relay's write and whether or not it relayed (one field read with
    // nobody listening; the tap never throws). A message the relay would refuse is not the tap's.
    const listen = session.listenTap;
    if (listen !== null && isAcceptableAlawMessage(alaw.length)) listen.feedAgentAlaw(alaw);
  }

  /** An `alaw8` agent's message → the carrier. The caller has checked the leg's format. */
  private relayBrowserAlaw(session: WebRtcBridgeSession, alaw: Buffer, t0: bigint): void {
    if (session.pstnWs?.readyState !== 1 || !session.providerMediaReady) return;
    if (!isAcceptableAlawMessage(alaw.length)) {
      this.noteIgnoredBrowserMedia(session, 'alaw8 frame not a whole number of 20 ms frames, or over 1 s', alaw.length);
      return;
    }
    const carrier = session.carrier;
    if (!carrier) return;
    try {
      const wire = session.browserMediaPassthrough
        ? alaw
        : session.codec!.pcm16kToCarrier(session.browserAlawCodec().alawToPcm16k(alaw));
      const frame = this.mayRelayToPstn(session) ? carrier.media.frameOutbound(wire.toString('base64'), session.providerStreamId) : null;
      if (frame) {
        this.send(session.pstnWs, frame);
        this.recordRelayFrame(session, 'b2p', t0);
      }
    } catch (err) {
      log.warn({ err, callId: session.callId }, 'Dropped malformed browser media frame');
    }
  }

  /**
   * Carrier wire audio → an `alaw8` browser leg, as binary 20 ms messages. Passthrough
   * when the carrier speaks A-law (the decoded payload IS the audio); otherwise the
   * carrier codec to PCM16 16 kHz, then A-law. The caller has already gated on both legs
   * being live and bounded the payload.
   */
  private relayCarrierToAlawBrowser(session: WebRtcBridgeSession, wire: Buffer, t0: bigint): void {
    const browserWs = session.browserWs;
    if (!browserWs) return;
    let alaw: Buffer;
    if (session.browserMediaPassthrough) {
      alaw = wire;
    } else if (session.codec) {
      alaw = session.browserAlawCodec().pcm16kToAlaw(session.codec.carrierToPcm16k(wire));
    } else {
      return;
    }
    session.browserAlawFramer.push(alaw, (frame) => {
      if (this.mayRelayToBrowser(session, browserWs)) this.sendBinary(browserWs, frame);
    });
    this.recordRelayFrame(session, 'p2b', t0);
  }

  /**
   * Count a browser media frame this leg does not take, logging only the first per call
   * (at debug): a client in the wrong mode sends 50 a second, and one line says it.
   */
  private noteIgnoredBrowserMedia(session: WebRtcBridgeSession, why: string, bytes?: number): void {
    if (session.ignoredBrowserMediaFrames++ === 0) {
      log.debug({ callId: session.callId, mediaFormat: session.browserMediaFormat, why, bytes },
        'Ignoring browser media frame not in this leg\'s format (further ones counted, not logged)');
    }
  }

  private onPstnMessage(session: WebRtcBridgeSession, raw: string): void {
    const t0 = process.hrtime.bigint();
    let data: any;
    try {
      data = JSON.parse(raw);
    } catch {
      return;
    }
    if (data?.event === 'start') {
      // A carrier that negotiates the media stream via `start` (VoiceLink):
      // validate the format, capture the real carrier ids + stream id, then open
      // the relay.
      //
      // Only such a carrier negotiates here. A `start` on another socket is a
      // no-op: its media is ready on connect, and a format check meant for a
      // negotiating carrier would tear down a working call.
      if (session.carrier?.media.negotiatesOnStart) this.handleProviderStart(session, data);
      return;
    }
    const readInbound = session.carrier?.media.readInbound;
    const audio: unknown = data?.event !== 'media' ? null : readInbound ? readInbound(data) : data.media?.payload;
    if (typeof audio === 'string') {
      // The carrier tap (an inbound recording) is fed BEFORE the browser-leg check: it records the
      // caller while nobody is bound. Installed only while recording, so otherwise this is one read.
      const payload: string = audio;
      // Nothing takes carrier audio before the stream is negotiated.
      if (!session.providerMediaReady) return;
      const relays = session.browserWs?.readyState === 1;
      if (!relays && !session.carrierTap && session.listenTap === null) return;
      // Bound the frame before decoding; too big for the relay is too big for every tap too.
      if (isOversizedMediaPayload(payload)) {
        if (relays) log.warn({ callId: session.callId, len: payload.length }, 'Dropped oversized PSTN media frame');
        return;
      }
      // Decoded once, for the recording, the relay and the listen tap; none writes to it.
      const wire = Buffer.from(payload, 'base64');
      if (session.carrierTap) this.feedCarrierTap(session, session.carrierTap, wire);
      if (relays) this.relayPstnMedia(session, wire, t0);
      // The listen tap, after the relay's write and whether or not it relayed: a supervisor still
      // hears the customer while the agent's socket is inside its re-attach window. One field read
      // with nobody listening; the tap never throws.
      const listen = session.listenTap;
      if (listen !== null) listen.feedCustomer(wire);
    } else if (data?.event === 'stop') {
      const classifyStop = session.carrier?.lifecycle?.classifyStop;
      if (classifyStop) {
        const verdict = classifyStop(data);
        log.info({ callId: session.callId, reason: String(data.reason ?? '').slice(0, 64), outcome: verdict?.outcome ?? null }, 'The carrier stopped the media stream');
        // The row's cause and SIP status are left to the terminal callback that follows.
        if (verdict) this.inBackground(this.endCall(session.callId, {
          status: verdict.status,
          outcome: verdict.outcome,
          ...answeredWithoutMedia(session, verdict),
          hangupProvider: false,
        }), session.callId, 'Error ending call on PSTN stop');
        return;
      }
      this.inBackground(this.endCall(session.callId, {
        status: session.remoteEndStatus(),
        outcome: 'pstn_stream_stopped',
        hangupProvider: false,
      }), session.callId, 'Error ending call on PSTN stop');
    }
    // 'playedStream'/'clearedAudio' are acks — ignored.
  }

  /** A carrier media frame → the agent's socket, in the leg's format. */
  private relayPstnMedia(session: WebRtcBridgeSession, wire: Buffer, t0: bigint): void {
    if (session.browserWs?.readyState !== 1) return;
    // Guard the transcode (see relayBrowserPcm16): a malformed frame from the PSTN leg must never
    // throw out of this ws listener and crash the replica.
    try {
      if (session.browserMediaFormat === 'alaw8') {
        this.relayCarrierToAlawBrowser(session, wire, t0);
      } else if (session.codec) {
        // Carrier wire audio → browser PCM16 16kHz (stateful transcode).
        const pcm = session.codec.carrierToPcm16k(wire);
        if (this.mayRelayToBrowser(session, session.browserWs)) {
          this.send(session.browserWs, { event: 'media', media: { payload: pcm.toString('base64') } });
          this.recordRelayFrame(session, 'p2b', t0);
        }
      }
    } catch (err) {
      log.warn({ err, callId: session.callId }, 'Dropped malformed PSTN media frame');
    }
  }

  /**
   * Handle a carrier WS `start` frame: validate the media format against the
   * carrier module (VoiceLink: A-law 8kHz, the only format its codec supports),
   * capture the real carrier call id / stream id, mark the stream media-ready
   * (which opens the relay and anchors answer), and cancel the start-timeout. An
   * unsupported/malformed start ends the call rather than decoding garbage.
   */
  private handleProviderStart(session: WebRtcBridgeSession, data: any): void {
    // A media `start` on a call we have already torn down. Reachable on a leg that
    // was attached BEFORE the terminal claim (`attachPstnLeg`'s own guard only
    // refuses new connects), and it is the exact sequence behind the pilot
    // defect: anchor the answer, mark media ready, `emitBridgedIfLive` — so
    // `answered` lands a phantom entry in the compliance denominator and `bridged`
    // classifies the attempt `connected`, which is `max_attempts: 0` and retires
    // the contact. `ending` is included because it implies the call was answered
    // and we have deliberately closed `pstnWs`; the carrier's confirmation arrives
    // on the webhook path, never here.
    if (session.isTearingDown) {
      log.warn(
        { callId: session.callId, endHandled: session.endHandled, ending: session.ending },
        'Provider media start for a call already tearing down — ignoring',
      );
      return;
    }
    const media = session.carrier?.media;
    if (!media) return;
    const parsed = media.parseStart(data);
    if (!parsed.ok) {
      log.error(
        { callId: session.callId, provider: session.provider, encoding: parsed.encoding, rate: parsed.rate, reason: parsed.reason ?? 'format' },
        'Carrier start with unsupported media format or a malformed stream id — ending call',
      );
      this.inBackground(this.endCall(session.callId, {
        status: 'failed',
        outcome: 'unsupported_media_format',
        errorCode: 'UNSUPPORTED_MEDIA_FORMAT',
        ...streamNeverStarted(session),
        // Closing the socket is the hang-up, except on a carrier that would only open it again.
        hangupProvider: media.reconnectWindowMs !== undefined,
      }), session.callId, 'Error ending call on bad start');
      return;
    }

    // Capture the carrier's real ids (distinct from our dial-time correlation id).
    const { carrierCallId, streamId } = parsed;
    if (media.reconnectWindowMs) {
      // A stream that comes back is this call's only when it says so (GS14).
      const known = session.carrierCallId || session.providerCallId;
      if (known && carrierCallId !== known) {
        log.error({ callId: session.callId, provider: session.provider }, 'Carrier start names another call, closing its socket');
        if (session.pstnWs) closeQuietly(session.pstnWs);
        return;
      }
      session.clearMediaWaitTimer();
    }
    if (carrierCallId && !session.carrierCallId) {
      session.carrierCallId = carrierCallId;
      void this.persistCarrierCallId(session.callId, carrierCallId);
    }
    if (streamId) session.providerStreamId = streamId;

    session.clearEndConfirmationTimer(); // cancel the start-timeout
    session.providerMediaReady = true;
    session.carrierMediaCame = true;
    // A clip waiting to play into this leg (an inbound call's messages) may go now.
    session.noteCarrierMediaReady();
    // The negotiated stream is the connect/answer moment for such a carrier.
    this.anchorAnswer(session);
    log.info(
      { callId: session.callId, provider: session.provider, carrierCallId, streamId },
      `Carrier stream started (${media.formatLabel}) — relay open`,
    );
    this.emitBridgedIfLive(session);
  }

  // ─── Carrier callbacks ───────────────────────────────────────────────────

  /**
   * A VoiceLink status webhook: {@link handleCarrierStatus} for `voicelink`. VoiceLink has
   * no answer XML — the PSTN leg is established when VoiceLink dials into the pstn-stream
   * WS (URL baked into the dial request), so `answer` arrives here as a status event and
   * anchors talk-time.
   */
  async handleVoicelinkStatus(callId: string, event: CallEvent): Promise<void> {
    await this.handleCarrierStatus(callId, event, 'voicelink');
  }

  /**
   * A carrier's lifecycle event (ringing, answer, terminal), parsed by that carrier's own
   * route into a `CallEvent`. The carrier module's `lifecycle` reads it (the carrier's
   * real call id, the recording URL, the terminal classification: no_answer / busy /
   * canceled / failed rather than a generic telephony error), so nothing here branches
   * on the carrier. Terminal events are handled even when the live session is already
   * gone (a late completion, or the carrier confirming a local hangup).
   *
   * `provider` is the carrier whose route received the event. An event for a call placed
   * on another carrier is ignored: each carrier's events are read only by its own module.
   */
  async handleCarrierStatus(callId: string, event: CallEvent, provider: string): Promise<void> {
    const lifecycle = findCarrierModule(provider)?.lifecycle;
    if (!lifecycle) {
      log.warn({ callId, provider }, 'Status event from a carrier with no lifecycle reader — ignoring');
      return;
    }
    // The carrier's own reading of the event: its real call id, recording URL, classifier.
    const facts = lifecycle.readEvent(event);
    const session = this.sessions.get(callId);

    // ── No live session: a late/terminal event (e.g. call.completed after we
    // already tore down, or carrier confirming our hangup). Persist final data
    // (recording URL, real carrier id, terminal outcome) idempotently and return.
    if (!session) {
      // Progress for a call that is no longer here: the carrier is still connecting a leg
      // nobody will take (a dismissal whose cancel came too late, a teardown that had no
      // handle to send). The event names the call: hang it up by that id.
      if (event.eventType === 'ringing' || event.eventType === 'answer') {
        this.inBackground(
          this.hangupStrayCarrierLeg(callId, provider, facts.carrierCallId, event.eventType, 'no live session'),
          callId, 'Error hanging up a carrier leg with no live session',
        );
        return;
      }
      await this.persistLateCarrierTerminal(callId, event, facts, provider);
      return;
    }
    if (session.provider !== provider) {
      log.warn({ callId, provider, callProvider: session.provider }, 'Status event from another carrier than the call was placed on — ignoring');
      return;
    }

    // Learn the carrier's real id even if a dial-time placeholder is present.
    if (facts.carrierCallId && facts.carrierCallId !== session.carrierCallId) {
      session.carrierCallId = facts.carrierCallId;
      await this.persistCarrierCallId(callId, facts.carrierCallId);
    }

    // ── Progress events for a call already tearing down ─────────────────────
    //
    // `answer` and `ringing` are PROGRESS, and progress on a settled call is not
    // information — it is corruption. `endCall` claims a call terminal
    // (`endHandled`) roughly a hundred lines before `sessions.delete`, awaiting a
    // carrier hangup and a repository write in between, so the session is still
    // `sessions.get`-able for that whole window.
    //
    // This is the same window `attachPstnLeg` refuses, and it is the one that
    // matters MOST here, because VoiceLink has no answer XML: `case 'answer'` IS
    // the answer path for that carrier. Left unguarded it would do three things to
    // a cancelled dial the customer then picked up: `anchorAnswer` emits
    // `answered`, which lands a phantom entry in the compliance DENOMINATOR and
    // (with the bind refused) drives `abandonAnsweredCall`; the `in_progress` write
    // lands on top of a terminal row; and `endCall`'s own `ended` then reads
    // `answered: true`, so the classifier's `canceled` arm records `abandoned` —
    // against the 3% ceiling — for a dial nobody had reached.
    //
    // Terminal events are deliberately NOT guarded here: `hangup`/`error` during
    // `ending` are the carrier confirmation `finalizeEnding` is waiting for, and
    // refusing them would strand the deferred teardown for its full 45s. That is
    // why this sits inside the switch's progress arms rather than at the top of
    // the method.
    if ((event.eventType === 'answer' || event.eventType === 'ringing')
      && session.isTearingDown) {
      log.warn(
        { callId, provider, eventType: event.eventType, endHandled: session.endHandled, ending: session.ending },
        'Carrier progress event for a call already tearing down — ignoring so it cannot resurrect the row or emit a phantom answer',
      );
      // Ignored for the call, but the leg it reports is real: the teardown's own hangup may
      // have had no call id to send (a cancel the carrier no longer held), and this event
      // names it. At most once with that teardown's hangup (the memo).
      this.inBackground(
        this.hangupStrayCarrierLeg(callId, provider, facts.carrierCallId || session.carrierCallId || '', event.eventType, 'tearing down'),
        callId, 'Error hanging up the carrier leg of a call tearing down',
      );
      return;
    }

    switch (event.eventType) {
      case 'answer':
        this.anchorAnswer(session);
        if (session.status !== 'in_progress') {
          session.status = 'in_progress';
          // Tracked: the terminal write in `endCall` must not overtake it.
          await session.trackProgressWrite(
            webrtcCallRepository.update(callId, { status: 'in_progress', answered_at: session.answeredAt }),
          );
          this.notifyBrowser(session, { event: 'status', status: 'answered' });
          // Such a carrier opens its socket only after this. If none comes, and the hangup is lost too,
          // nothing else would end the call and free its agent before the maximum duration.
          if (session.carrier?.media.reconnectWindowMs && !session.pstnWs && !session.isTearingDown) this.armStartTimeout(session);
        }
        return;
      case 'ringing':
        if (session.status === 'initiating') {
          session.status = 'ringing';
          await session.trackProgressWrite(webrtcCallRepository.update(callId, { status: 'ringing' }));
          this.notifyBrowser(session, { event: 'status', status: 'ringing' });
        }
        return;
      case 'hangup':
      case 'error': {
        this.noteCarrierLegSettled(callId, 'terminal');
        // A second terminal while the first one's teardown is still in flight
        // (`endHandled` is claimed ~100 lines before `sessions.delete`, across the
        // terminal write). VoiceLink posts `call.ended` and then `call.completed`, and
        // only the second carries the recording URL; delivered concurrently (or
        // retried), it lands in this window. Routed through `endCall` it would set
        // `session.recordingUrl` after the terminal write was composed and then return
        // at `endHandled` — the recording silently lost, and the analysis job left
        // waiting for one that never comes. It is a late terminal in all but name, so
        // it takes the late path, which fills the recording and carrier id idempotently.
        if (session.endHandled) {
          await this.persistLateCarrierTerminal(callId, event, facts, provider);
          return;
        }
        // Terminal. If we're already awaiting carrier confirmation of a local
        // hangup, THIS is that confirmation — finalize with the pending intent.
        if (session.ending) {
          await this.finalizeEnding(callId, facts);
          return;
        }
        // A machine's verdict on the terminal itself (a carrier that hung the machine up and
        // told only its hangup callback), before any answer here: the machine end, as at the
        // answer. After an answer the call is a conversation, whatever the verdict says.
        if (facts.answeredByMachine && session.machineDetection && session.answeredAt == null) {
          await this.endMachineAnswer(session, facts, false);
          return;
        }
        // Otherwise classify the remote outcome precisely (no_answer/busy/…).
        // A real VoiceLink `call.ended` payload carries NO `callStatus` (only
        // `status`, `hangupCause`, `answeredAt`), so `facts.wasAnswered` is false even
        // for a call we already anchored as answered on `call.answered`. Fold in the
        // session's own answer state so a normal remote hangup of an answered call
        // classifies as `completed`, not `failed`. `session.answeredAt` is the
        // authoritative first-write-wins anchor.
        const answered = facts.wasAnswered || session.answeredAt != null;
        const verdict = facts.classify(answered);
        const { status, outcome, rawCause } = verdict;
        const recordingUrl = this.recordingUrlFor(session, facts.recordingUrl, 'terminal');
        if (recordingUrl) session.recordingUrl = recordingUrl;
        const blame = faultOf(session, verdict);
        this.noteCarrierFault(session, outcome, blame);
        await this.endCall(callId, {
          ...blame,
          status,
          outcome,
          ...(status === 'failed' && !answered
            ? { errorCode: 'TELEPHONY_ERROR', errorMessage: rawCause || undefined }
            : {}),
          ...answeredWithoutMedia(session, verdict),
          // Every terminal the carrier reports keeps its own words and SIP code (0102), answered
          // or not: before, only an unanswered `failed` did, so a Busy or No answer row could not
          // say what the carrier sent.
          ...carrierEvidence(verdict),
          recordingUrl,
          hangupProvider: false,
        });
        return;
      }
      default:
        return;
    }
  }

  /**
   * Persist final data from a terminal carrier event that arrived with no live
   * session (late `call.completed`, or a carrier confirmation after teardown).
   * Idempotent: only fills recording/provider-id and, if the row wasn't already
   * terminal, records the classified outcome. Never runs teardown a second time
   * (it already ran).
   */
  private async persistLateCarrierTerminal(
    callId: string,
    event: CallEvent,
    facts: CarrierEventFacts,
    provider: string,
  ): Promise<void> {
    if (event.eventType !== 'hangup' && event.eventType !== 'error') return;
    this.noteCarrierLegSettled(callId, 'terminal');
    await this.persistLateCarrierData(callId, provider, facts, 'terminal');
  }

  /**
   * Tell the carrier's module of a fault learned after the dial, if there is one
   * ({@link CarrierLifecycle.noteFault}). A full trunk is told whether or not the phone rang: its
   * number rests either way.
   */
  private noteCarrierFault(session: WebRtcBridgeSession, outcome: string, blame: Pick<CallSettlement, 'fault' | 'trunkRefusal'>): void {
    const fault = blame.fault ?? blame.trunkRefusal;
    if (fault) findCarrierModule(session.provider)?.lifecycle?.noteFault?.(outcome, fault, session.callerId);
  }

  /**
   * A carrier's edge has started anew, so the calls it was on are gone (docs/gossip.md §5): ask it
   * about each live call of ours there and end the ones it no longer knows, a ringing one as our
   * fault and an answered one as over. A call it still knows, or cannot tell us of, is left to its
   * own callbacks and deadlines. Only this process's calls; the primary asks every worker. Never throws.
   */
  async endCallsLostByCarrier(provider: string): Promise<void> {
    const classify = findCarrierModule(provider)?.lifecycle?.classifyEndedState;
    if (!classify) return;
    const live = [...this.sessions.values()].filter((s) => s.provider === provider && !s.isTearingDown);
    await Promise.all(live.map(async (session) => {
      const { callId } = session;
      const carrierCallId = session.carrierCallId || session.providerCallId;
      if (!carrierCallId) return;
      try {
        const adapter = await this.carrierCallbackAdapter(callId, provider);
        const verdict = adapter && classify(await adapter.getCallStatus(carrierCallId));
        if (verdict?.fault !== 'edge' || session.isTearingDown) return;
        log.warn({ callId, provider, carrierCallId, answered: session.answeredAt !== null }, 'The carrier restarted and lost this call, ending it');
        this.noteCarrierLegSettled(callId, 'terminal');
        await this.endCall(callId, {
          ...(session.answeredAt !== null
            ? { status: session.remoteEndStatus(), outcome: 'edge_lost', ...carrierEvidence(verdict) }
            : { ...unansweredSettlement(verdict), ...faultOf(session, verdict) }),
          hangupProvider: false,
        });
      } catch (err) {
        log.error({ err, callId, provider, carrierCallId }, 'Could not check a live call after its carrier restarted');
      }
    }));
  }

  /** Remember that `callId`'s carrier leg needs nothing more sent ({@link carrierLegsSettled}). */
  private noteCarrierLegSettled(callId: string, how: 'terminal' | 'hung_up'): void {
    // A carrier terminal outranks our own hangup: it is final, and a hangup claim that
    // failed must not be released over it ({@link releaseCarrierLegHangup}).
    if (this.carrierLegsSettled.has(callId)) {
      if (how === 'terminal') this.carrierLegsSettled.set(callId, 'terminal');
      return;
    }
    if (this.carrierLegsSettled.size >= CARRIER_LEGS_SETTLED_MAX) {
      this.carrierLegsSettled.delete(this.carrierLegsSettled.keys().next().value!);
    }
    this.carrierLegsSettled.set(callId, how);
  }

  /** Remember an answered call that ended with nothing sent to its leg ({@link answeredLegsEndedByCarrier}). */
  private noteAnsweredLegEndedByCarrier(callId: string): void {
    if (this.answeredLegsEndedByCarrier.size >= CARRIER_LEGS_SETTLED_MAX) {
      this.answeredLegsEndedByCarrier.delete(this.answeredLegsEndedByCarrier.values().next().value!);
    }
    this.answeredLegsEndedByCarrier.add(callId);
  }

  /**
   * Claim the one hangup of `callId`'s carrier leg: false when the carrier has reported
   * its terminal or a hangup or cancel has already gone out. Synchronous, so two paths
   * racing to hang one leg up (the teardown and a late progress event) send one request.
   */
  private claimCarrierLegHangup(callId: string): boolean {
    if (this.carrierLegsSettled.has(callId)) return false;
    this.noteCarrierLegSettled(callId, 'hung_up');
    return true;
  }

  /**
   * Give back a hangup claim whose request failed, so a later path that can hang the leg
   * up (its next progress callback, a late answer) still does: left in place, the leg would
   * read as hung up and keep ringing the customer. Only our own `hung_up` claim is given
   * back, never a carrier terminal that arrived meanwhile.
   */
  private releaseCarrierLegHangup(callId: string): void {
    if (this.carrierLegsSettled.get(callId) === 'hung_up') this.carrierLegsSettled.delete(callId);
  }

  /**
   * Hang `callId`'s carrier leg up by `carrierCallId`, at most once: take the claim
   * ({@link claimCarrierLegHangup}), send the hangup, and give the claim back
   * ({@link releaseCarrierLegHangup}) if the send throws, then rethrow. False when the
   * claim was already taken (nothing sent), true once sent.
   */
  private async hangUpCarrierLegOnce(
    callId: string,
    adapter: Pick<TelephonyProvider, 'endCall'>,
    carrierCallId: string,
  ): Promise<boolean> {
    if (!this.claimCarrierLegHangup(callId)) return false;
    try {
      await adapter.endCall(carrierCallId);
      return true;
    } catch (err) {
      this.releaseCarrierLegHangup(callId);
      throw err;
    }
  }

  /**
   * Hang up a carrier leg that is still being connected for a call that has ended here,
   * or is ending: the carrier reported progress (`ringing`, `answer`) for a call with no
   * live session, or one tearing down. That leg reaches a customer nobody will take: a
   * dial the agent dismissed after the carrier had stopped holding its request (the
   * cancel answered "not found") but before the carrier named the call, so the teardown
   * had no id to hang up by. The event names it now.
   *
   * Sent, through the carrier's own adapter on the account the call was placed on (its
   * pinned credential resolved for `call_control`, {@link carrierCallbackAdapter}), only:
   *  - for a carrier whose adapter hangs a call up by its id (`answeredHangup: 'rest'`); a
   *    carrier whose only lever is closing our media socket has nothing to send here;
   *  - with a non-empty call id (an empty one may address every call on the account);
   *  - at most once per call, and never once the carrier has reported the call's terminal
   *    ({@link claimCarrierLegHangup});
   *  - never for a `ringing` of a call answered here that the carrier ended (its stream's
   *    `stop` or close, {@link answeredLegsEndedByCarrier}): callbacks are not delivered in
   *    order, and that one is stale, not a leg still connecting.
   * A late callback that sends nothing is logged at info, as what it is. Never throws.
   */
  private async hangupStrayCarrierLeg(
    callId: string,
    provider: string,
    carrierCallId: string,
    eventType: string,
    why: 'no live session' | 'tearing down',
  ): Promise<void> {
    if (findCarrierModule(provider)?.answeredHangup !== 'rest') return;
    if (!carrierCallId) {
      log.warn({ callId, provider, eventType, why }, 'Carrier progress for a call that has ended here names no call id — nothing can be hung up');
      return;
    }
    // Already settled: skip the adapter lookup. The claim itself is taken once there is an
    // adapter to send with: a claim taken before, with no adapter, marked the leg hung up
    // when nothing was sent.
    if (this.carrierLegsSettled.has(callId)) {
      log.info(
        { callId, provider, carrierCallId, eventType, why, settled: this.carrierLegsSettled.get(callId) },
        'Late carrier progress for a call whose leg has ended or been hung up — nothing sent',
      );
      return;
    }
    if (eventType === 'ringing' && this.answeredLegsEndedByCarrier.has(callId)) {
      log.info(
        { callId, provider, carrierCallId, eventType, why },
        'Ringing callback for a call that was answered and has ended — delivered out of order, nothing sent',
      );
      return;
    }
    // An account that could not be read (the lookup throws) is as one that cannot be resolved.
    const adapter = await this.carrierCallbackAdapter(callId, provider).catch(() => null);
    if (!adapter) {
      log.error(
        { callId, provider, carrierCallId, eventType, why },
        'Cannot resolve the carrier account to hang up a leg still connecting for a call that has ended — it may reach the customer',
      );
      return;
    }
    try {
      if (!await this.hangUpCarrierLegOnce(callId, adapter, carrierCallId)) return;
      log.warn(
        { callId, provider, carrierCallId, eventType, why },
        'Carrier was still connecting a call that has ended here — hung its leg up by the call id',
      );
    } catch (err) {
      log.error({ err, callId, provider, carrierCallId, eventType, why }, 'Hanging up a carrier leg still connecting for a call that has ended failed');
    }
  }

  /**
   * The recording URL a live call may keep (RC1): `url` when the call asked for a recording
   * (`recordEnabled`, its `recording_requested`), else nothing, the discard noted once per
   * call. Every live-session door goes through here; the late door checks the row's own flag.
   */
  private recordingUrlFor(
    session: WebRtcBridgeSession,
    url: string | null | undefined,
    where: 'live' | 'terminal',
  ): string | undefined {
    if (!url) return undefined;
    if (session.recordEnabled) return url;
    this.unrequestedRecordings.discard(session.callId, session.provider, where);
    return undefined;
  }

  /**
   * Fill a call row's recording URL and carrier id from a carrier event that has no live
   * session to go to, and wake a dialer-analysis job waiting on the recording. Idempotent:
   * a recording URL already on the row is kept. A row placed on another carrier is left
   * alone. Never throws. Resolves `written` when it wrote the recording URL, `failed` when
   * the row could not be read or written (logged), else `unchanged` (no row, another
   * carrier's, a URL already there, or one the call did not ask for).
   */
  private async persistLateCarrierData(
    callId: string,
    provider: string,
    facts: Pick<CarrierEventFacts, 'carrierCallId' | 'recordingUrl'> & Partial<Pick<CarrierEventFacts, 'wasAnswered' | 'classify'>>,
    what: 'terminal' | 'recording',
  ): Promise<'written' | 'unchanged' | 'failed'> {
    let patch: Record<string, unknown>;
    try {
      const existing = await webrtcCallRepository.findById(callId);
      if (!existing) return 'unchanged';
      // `provider` is absent only on a hand-built row; a real row always names its carrier.
      if (existing.provider && existing.provider !== provider) {
        log.warn({ callId, provider, callProvider: existing.provider }, 'Late carrier event from another carrier than the call was placed on — ignoring');
        return 'unchanged';
      }
      if (what === 'terminal') warnIfCancelledCallWasAnswered(callId, provider, existing, facts.wasAnswered === true);
      // RC1: a call that did not ask for a recording keeps none (the row's own flag, which an
      // inbound call's refused admission may have taken back after the leg was answered).
      let recordingUrl = facts.recordingUrl;
      if (recordingUrl && !existing.recording_requested) {
        this.unrequestedRecordings.discard(callId, provider, 'late');
        recordingUrl = undefined;
      }
      patch = {};
      if (recordingUrl && !existing.recording_url) patch.recording_url = recordingUrl;
      if (facts.carrierCallId && facts.carrierCallId !== existing.provider_call_id) {
        patch.provider_call_id = facts.carrierCallId;
      }
      // A late terminal fills the carrier's words on a row whose end did not have them (we ended
      // it first, or the first terminal said nothing); one already there is kept (0102).
      if (what === 'terminal' && facts.classify && existing.carrier_hangup_cause == null) {
        const { carrierCause, carrierSipCode } = carrierEvidence(facts.classify(facts.wasAnswered === true));
        if (carrierCause) patch.carrier_hangup_cause = carrierCause;
        if (carrierSipCode && existing.carrier_sip_code == null) patch.carrier_sip_code = carrierSipCode;
      }
      if (Object.keys(patch).length > 0) {
        await webrtcCallRepository.update(callId, patch);
        log.info({ callId, provider, patch: Object.keys(patch) }, `Persisted late carrier ${what} data`);
      }
    } catch (err) {
      log.error({ err, callId, provider }, `Failed to persist late carrier ${what} data`);
      return 'failed';
    }
    if (!patch.recording_url) return 'unchanged';
    // A late recording_url may satisfy a dialer-analysis job still awaiting one. The URL is
    // written whatever the hook does.
    try {
      if (findCarrierModule(provider)?.recordingsMayComeLate) await getBridgeAnalysisHooks().onRecordingReady(callId, { late: true });
      else await getBridgeAnalysisHooks().onRecordingReady(callId);
    } catch (err) {
      log.error({ err, callId, provider }, 'Recording-ready hook failed for a late carrier recording');
    }
    return 'written';
  }

  /**
   * A carrier's recording-ready callback (Plivo's `<Record callbackUrl>`), carrying the
   * recording URL. On a live call it is kept for the terminal write (which hands it to
   * analysis at finalize); once the call has ended or is ending, it is written to the row
   * at once and recording-ready fires, as for a late VoiceLink completion.
   *
   * On a carrier that recovers missing recordings (TW31), a call whose late write did not fail
   * (its row now holds the URL, or has nothing to recover) leaves the recovery queue here, so
   * the queue holds only the calls whose callback never came. One whose write failed stays,
   * for the sweep to retry.
   *
   * Resolves what became of the URL: `live` (kept on the live session for the terminal write),
   * the late write's `written`, `unchanged` or `failed` ({@link persistLateCarrierData}), or
   * `discarded` where the carrier's module lists for deletion a file its call may not keep.
   * Never throws.
   */
  async handleCarrierRecording(
    callId: string,
    provider: string,
    recording: { recordingUrl: string; carrierCallId?: string },
  ): Promise<'live' | 'written' | 'unchanged' | 'failed' | 'discarded'> {
    if (!recording.recordingUrl) return 'unchanged';
    const session = this.sessions.get(callId);
    if (session && session.provider === provider && !session.endHandled) {
      session.recordingUrl = this.recordingUrlFor(session, recording.recordingUrl, 'live') ?? null;
      return 'live';
    }
    let result: 'written' | 'unchanged' | 'failed' | 'discarded' = await this.persistLateCarrierData(
      callId, provider, { carrierCallId: recording.carrierCallId ?? '', recordingUrl: recording.recordingUrl }, 'recording',
    );
    const module = findCarrierModule(provider);
    if (result !== 'failed' && module?.discardUnkeptRecording) {
      try {
        if (await module.discardUnkeptRecording(callId, recording.recordingUrl)) result = 'discarded';
      } catch (err) {
        log.error({ err, callId, provider }, 'Could not tell whether a call may keep its recording');
        result = 'failed';
      }
    }
    if (result !== 'failed' && module?.recoversMissingRecordings) {
      await this.recordingRecovery.remove(callId);
    }
    return result;
  }

  /**
   * Whether a call that ended with no recording URL is to have it fetched from the carrier
   * later (TW31): its carrier declares `recoversMissingRecordings`, it asked for a recording,
   * the far end answered, and (inbound) the recording was started at the bind.
   */
  private mayRecoverRecording(session: WebRtcBridgeSession): boolean {
    if (!findCarrierModule(session.provider)?.recoversMissingRecordings) return false;
    if (!session.recordEnabled || session.answeredAt == null) return false;
    return !session.inboundConnectable || session.inboundRecordingStarted;
  }

  /**
   * Fetch the recordings whose callback never came (TW31): each recorded call noted at its end
   * with no recording URL ({@link mayRecoverRecording}) and still in the queue (its callback
   * takes it out, {@link handleCarrierRecording}), once it ended long enough ago for the
   * callback to have arrived (`bridge/recording-recovery.ts`). A pass reads the due calls page
   * by page (`batch` a page, oldest first) until none is left, so no call ages out unasked
   * while the sweep keeps up; it stops after `maxPerPass` calls or one sweep interval, and the
   * next pass starts again from the oldest. The carrier is asked on the account the call was
   * placed on (its pinned credential resolved for `recording`, as playback resolves it: a
   * revoked one is not asked, B21, or the service's own account), and what it answers is stored
   * through the callback's own path ({@link handleCarrierRecording}): the URL the adapter
   * builds, written only to a row that asked for a recording and has none, recording-ready
   * fired. A call whose row already has its URL, or that cannot have one, is dropped; one the
   * carrier has no finished recording for yet, whose account cannot be resolved, or whose URL
   * could not be written, is kept for the next pass until it ages out. `signal` ends the pass
   * after the call it is on (shutdown). Main process only (`bootstrap/voice.ts`); never throws.
   * Resolves how many recordings it stored.
   */
  async recoverMissingRecordings(
    opts: { now?: number; batch?: number; maxPerPass?: number; signal?: AbortSignal } = {},
  ): Promise<number> {
    const now = opts.now ?? Date.now();
    const batch = Math.max(1, opts.batch ?? RECORDING_RECOVERY_BATCH);
    const maxPerPass = opts.maxPerPass ?? RECORDING_RECOVERY_PASS_MAX;
    const stopAt = Date.now() + RECORDING_RECOVERY_INTERVAL_MS;
    let stored = 0;
    let looked = 0;
    // The calls this pass kept in the queue: still at its front, so the next page starts after
    // them. A call another path takes out meanwhile shifts the page by one: that call is looked
    // at by the next pass instead.
    let kept = 0;
    for (;;) {
      if (opts.signal?.aborted) break;
      if (looked >= maxPerPass || Date.now() >= stopAt) {
        log.warn({ looked, stored, kept }, 'Missing recording pass stopped at its bound — the next pass goes on from the oldest');
        break;
      }
      const limit = Math.min(batch, maxPerPass - looked);
      const due = await this.recordingRecovery.due(now, limit, kept);
      for (const callId of due) {
        if (opts.signal?.aborted) return stored;
        looked += 1;
        const result = await this.recoverMissingRecording(callId);
        if (result === 'stored') stored += 1;
        else if (result === 'kept') kept += 1;
      }
      if (due.length < limit) break;
    }
    return stored;
  }

  /** One call of {@link recoverMissingRecordings}: its recording stored, the call dropped, or kept for the next pass. */
  private async recoverMissingRecording(callId: string): Promise<'stored' | 'dropped' | 'kept'> {
    try {
      const row = await webrtcCallRepository.findById(callId);
      if (
        !row || row.recording_url || !row.recording_requested || !row.provider_call_id || !row.ended_at
        || !findCarrierModule(row.provider)?.recoversMissingRecordings
      ) {
        await this.recordingRecovery.remove(callId);
        return 'dropped';
      }
      let adapter: TelephonyProvider;
      try {
        adapter = await this.telephonyRegistry.getForCredentialId(
          row.provider, row.telephony_credential_id ?? null, 'recording', row.tenant_id);
      } catch (err) {
        log.warn({ err, callId, provider: row.provider }, 'Missing recording not fetched: the call`s carrier account cannot be used for recordings');
        return 'kept';
      }
      const recordingUrl = await adapter.getRecordingUrl(row.provider_call_id);
      if (!recordingUrl) return 'kept';
      // The callback's own path, which also takes the call out of the queue unless the write failed.
      const result = await this.handleCarrierRecording(callId, row.provider, { recordingUrl, carrierCallId: row.provider_call_id });
      if (result === 'written') {
        log.warn({ callId, provider: row.provider }, 'Recording callback never came — fetched the recording from the carrier and stored it');
        return 'stored';
      }
      if (result === 'unchanged' || result === 'discarded') return 'dropped';
      log.warn({ callId, provider: row.provider, result }, 'Fetched a missing recording from the carrier but could not store it — kept for the next pass');
      return 'kept';
    } catch (err) {
      log.error({ err, callId }, 'Fetching a missing recording from the carrier failed');
      return 'kept';
    }
  }

  /**
   * The adapter that checks a carrier callback for `callId`: the account the call was
   * placed on (the tenant credential pinned on it, resolved for `call_control`, or the
   * service's own account). Read off the live session, else off the call row (a callback
   * after teardown). Null when the call is unknown, was placed on another carrier, its
   * credential cannot serve (`isCredentialUnavailable`: revoked, shredded, of another
   * tenant), or it is pinned to no credential on a carrier with no service account: the
   * callback is then refused.
   *
   * Throws when the call row or its credential could not be READ (the database, the
   * credential store, or this server's keyring): that says nothing about the callback, so
   * the routes answer it as a fault (a status or recording callback 503, its replay key
   * given back, which the carrier retries), never as a refusal (a 403, never retried).
   */
  async carrierCallbackAdapter(callId: string, provider: string): Promise<TelephonyProvider | null> {
    const session = this.sessions.get(callId);
    let pin: { provider: string; credentialId: string | null; tenantId: string };
    if (session) {
      pin = { provider: session.provider, credentialId: session.telephonyCredentialId, tenantId: session.tenantId };
    } else {
      let row: WebRtcCallRecord | null;
      try {
        row = await webrtcCallRepository.findById(callId);
      } catch (err) {
        log.error({ err, callId, provider }, 'Could not read the call a carrier callback names — answering it as a fault');
        throw err;
      }
      if (!row) return null;
      pin = { provider: row.provider, credentialId: row.telephony_credential_id ?? null, tenantId: row.tenant_id };
    }
    if (pin.provider !== provider) {
      log.warn({ callId, provider, callProvider: pin.provider }, 'Carrier callback for a call placed on another carrier — refusing');
      return null;
    }
    try {
      return await this.telephonyRegistry.getForCredentialId(provider, pin.credentialId, 'call_control', pin.tenantId);
    } catch (err) {
      // With no credential pinned nothing is read: the service's own adapter is built from env,
      // and a carrier with no service account (Plivo) throws for good.
      if (pin.credentialId && !isCredentialUnavailable(err)) {
        log.error(
          { err, callId, provider, telephonyCredentialId: pin.credentialId },
          'Could not read the carrier account a callback must be checked against — answering it as a fault',
        );
        throw err;
      }
      log.error(
        { err, callId, provider, telephonyCredentialId: pin.credentialId },
        'Cannot resolve the carrier account a callback must be checked against — refusing it',
      );
      return null;
    }
  }

  /**
   * The far end answered a call whose carrier fetches the media stream from our answer
   * response (`mediaUrlInDialRequest: false`). Runs the answer as a status event (learns
   * the carrier's call id, anchors the answer, writes `in_progress`) and returns what the
   * answer response is built from: the stream URL kept at dial time and the recording.
   *
   * Null — the route answers with a hangup — for a call that is unknown here, placed on
   * another carrier, or tearing down (its teardown found no call to hang up: this is
   * where that customer's phone is put down), or that has no stream URL.
   */
  async answerCarrierCall(callId: string, event: CallEvent, provider: string): Promise<CarrierAnswerPlan | null> {
    const session = this.sessions.get(callId);
    // The answer for a call that has ended here (or is ending) is answered with a hangup,
    // and its leg is hung up by the id the answer names too (`hangupStrayCarrierLeg`): the
    // answer XML is one lever, the REST hangup the one the carrier always honours.
    const stray = (why: 'no live session' | 'tearing down'): void => {
      const carrierCallId = findCarrierModule(provider)?.lifecycle?.readEvent(event).carrierCallId ?? '';
      this.inBackground(
        this.hangupStrayCarrierLeg(callId, provider, carrierCallId, 'answer', why),
        callId, 'Error hanging up the carrier leg of an answer for a call that has ended',
      );
    };
    if (!session || session.provider !== provider) {
      log.warn({ callId, provider }, 'Answer callback for a call with no live session here — answering with a hangup');
      if (!session) stray('no live session');
      return null;
    }
    if (session.isTearingDown) {
      log.warn({ callId, provider, endHandled: session.endHandled }, 'Answer callback for a call already tearing down — answering with a hangup');
      stray('tearing down');
      return null;
    }
    if (!session.answerStreamUrl) {
      log.error({ callId, provider }, 'Answer callback for a call with no stream URL — answering with a hangup');
      return null;
    }
    // The carrier's answering-machine verdict, on a call that asked for it: ended before the
    // answer is anchored, so nobody is picked or bound and nothing reads it as answered. The
    // route answers with a hangup as well.
    const facts = findCarrierModule(provider)?.lifecycle?.readEvent(event);
    if (facts?.answeredByMachine && session.machineDetection) {
      await this.endMachineAnswer(session, facts, true);
      return null;
    }
    await this.handleCarrierStatus(callId, event, provider);
    // The answer may have been the last straw (a teardown that ran meanwhile).
    if (session.isTearingDown || this.sessions.get(callId) !== session) return null;
    return {
      streamUrl: session.answerStreamUrl,
      enableRecording: session.recordEnabled,
      ...(session.recordEnabled && session.recordingCallbackUrl ? { recordingCallbackUrl: session.recordingCallbackUrl } : {}),
      ...(session.maxDurationSeconds ? { maxDurationSeconds: session.maxDurationSeconds } : {}),
    };
  }

  /**
   * End a call the carrier's answering-machine detection said a machine answered (docs/predictive.md
   * stage 8): status `completed` (the carrier did pick up), outcome `machine`, never
   * answer-anchored. So no `answered` or `bridged` is emitted: a pooled dial picks nobody, a
   * reserved agent is released by the `ended`, and the attempt has no `answered_at`, which keeps
   * it out of every answered count and the abandonment predicate. `hangupProvider`: at the answer
   * callback the carrier still holds the line (the route's hangup answer is the other lever); on a
   * terminal it has already gone.
   */
  private async endMachineAnswer(session: WebRtcBridgeSession, facts: CarrierEventFacts, hangupProvider: boolean): Promise<void> {
    if (facts.carrierCallId && facts.carrierCallId !== session.carrierCallId) {
      session.carrierCallId = facts.carrierCallId;
      await this.persistCarrierCallId(session.callId, facts.carrierCallId);
    }
    log.info(
      { callId: session.callId, provider: session.provider, carrierCallId: session.carrierCallId },
      'Carrier answering-machine detection: a machine answered — ending the call before any agent is joined',
    );
    await this.endCall(session.callId, { status: 'completed', outcome: 'machine', hangupProvider });
  }

  // ─── Termination ─────────────────────────────────────────────────────────

  /**
   * A locally-initiated hangup (user, max-duration, browser close, an agency
   * agent dismissing a ringing dial). For a provider whose carrier leg is torn
   * down by an API call, this finalizes immediately. For a provider whose ONLY
   * teardown is closing our WS (VoiceLink), an **answered** call must NOT
   * finalize before the carrier confirms `call.ended` — otherwise we'd finalize
   * while the PSTN leg may still be live. So we enter an `ending` state: close the
   * provider WS, notify the browser, and wait for `call.ended` (or
   * {@link CARRIER_END_CONFIRM_TIMEOUT_SECONDS}) before the real `endCall`.
   * Idempotent.
   *
   * **An UNANSWERED call never enters `ending`** (the ring-cancel case; pilot
   * 2026-09-08, callId `064836f1-8915-49f8-9c5a-c741f3cdd2af`). Deferring it is
   * wrong twice. The cheap way: nothing connected and the carrier has nothing to
   * confirm, so the call would sit in limbo for the whole confirm window holding
   * a concurrency slot. The way that reaches customers: `ending` keeps the
   * session in `this.sessions`, so when the carrier answers *after* the agent has
   * dismissed the dial, the PSTN leg's `pstn-stream` connect finds a live session
   * and {@link attachPstnLeg} bridges it — into a console nobody is watching (16
   * seconds in the pilot). Finalizing now drops the session from the map, so that
   * same connect hits `attachPstnLeg`'s unknown-call branch and is closed, the
   * relay never opens, and the late `call.answered`/`call.ended` land in
   * {@link persistLateCarrierTerminal} where they belong. The point is the
   * *removal from the map*, not the status we write.
   */
  private async localHangup(
    callId: string,
    intent: { status: WebRtcCallStatus; outcome?: string; errorCode?: string; errorMessage?: string },
  ): Promise<void> {
    const session = this.sessions.get(callId);
    if (!session || session.endHandled) return;

    // A provider with a real hangup API → finalize now.
    if (session.carrier?.answeredHangup !== 'close_media') {
      await this.endCall(callId, { ...intent, hangupProvider: true });
      return;
    }

    // VoiceLink, never answered → finalize now (see the header). `hangupProvider`
    // is true so the attempt is made and, where it cannot succeed,
    // `hangupProviderLeg` says so at WARN with the call id an operator can grep.
    if (session.answeredAt === null) {
      log.info({ callId, intent: intent.outcome }, 'VoiceLink local hangup before answer — finalizing now, not deferring');
      await this.endCall(callId, { ...intent, hangupProvider: true });
      return;
    }

    // VoiceLink, answered → deferred, carrier-confirmed teardown.
    if (session.ending) return; // already awaiting confirmation
    session.ending = true;
    // A supervisor listening hears the call end now, not when the carrier confirms (up to
    // CARRIER_END_CONFIRM_TIMEOUT_SECONDS): the agent's socket stays bound through the wait and
    // keeps sending its microphone, which nobody on the call hears any more (LS15 f).
    session.endListenTap('call_ended');
    session.pendingEnd = intent;
    session.clearMaxDurationTimer();
    log.info({ callId, intent: intent.outcome }, 'VoiceLink local hangup — closing WS, awaiting call.ended');
    // Deliberately close the provider WS: this is VoiceLink's only hangup mechanism.
    try {
      if (session.pstnWs && session.pstnWs.readyState === 1) session.pstnWs.close();
    } catch (err) {
      log.warn({ err, callId }, 'Error closing VoiceLink PSTN WS on local hangup');
    }
    // Tell the browser the call is ending (audio stops now); the row is finalized
    // on carrier confirmation. The browser leg is closed at finalize.
    this.notifyBrowser(session, { event: 'status', status: 'ending' });
    // Bounded fallback: finalize even if `call.ended` never arrives.
    session.setEndConfirmationTimer(CARRIER_END_CONFIRM_TIMEOUT_SECONDS, () => {
      log.warn({ callId }, 'VoiceLink call.ended not received — finalizing on timeout');
      this.inBackground(this.finalizeEnding(callId, null), callId, 'Error finalizing VoiceLink call on timeout');
    });
  }

  /**
   * Finalize a VoiceLink call that was in the `ending` state, once the carrier
   * confirmed `call.ended`/`call.completed` (or the confirmation timed out).
   * Merges any final recording/outcome data into the pending intent and runs the
   * real terminal teardown exactly once.
   */
  private async finalizeEnding(
    callId: string,
    facts: CarrierEventFacts | null,
  ): Promise<void> {
    const session = this.sessions.get(callId);
    if (!session || session.endHandled) return;
    session.clearEndConfirmationTimer();
    const intent = session.pendingEnd ?? { status: 'completed', outcome: 'ended_by_user' };
    const recordingUrl = this.recordingUrlFor(session, facts?.recordingUrl, 'terminal');
    if (recordingUrl) session.recordingUrl = recordingUrl;
    await this.endCall(callId, {
      ...intent,
      // The carrier's confirmation names how it saw the call end (the cause does not depend on
      // the answer, so the answered fold is moot here). None on a confirmation timeout.
      ...(facts ? carrierEvidence(facts.classify(true)) : {}),
      recordingUrl: recordingUrl ?? session.recordingUrl ?? undefined,
      // WS already closed in localHangup; nothing more to hang up.
      hangupProvider: false,
    });
  }

  /**
   * Hang up the carrier leg, best effort. Never throws — every caller is on a
   * teardown path, and a carrier that will not answer must not be able to skip
   * terminal persistence or slot release.
   *
   * Its own method because two callers need it: {@link endCall} and the dial race
   * in {@link placeOutboundLeg}. A call tears down on the carrier account it was
   * PLACED on: the tenant credential pinned on its row (`telephony_credential_id`,
   * resolved for `call_control` and checked against the call's tenant), or, when
   * that is null, the service's own account. A null id takes the synchronous
   * `get(provider)` lookup directly, so a call on the service's own account tears
   * down exactly as it did before credentials existed.
   *
   * A pinned credential that does not resolve is logged at ERROR and the hangup is
   * skipped: there is no other account to hang the leg up on, and the leg may still
   * be live. It never falls back to the service's own account (decision B20).
   *
   * Which handle reaches the carrier, and never an empty one (a Plivo hangup with no id
   * disconnects every call on the account):
   *  - before the answer, with a dial request id (Plivo's `request_uuid`) and an adapter
   *    that cancels by it: the dial is cancelled by that id. If the carrier no longer
   *    holds the request (`not_found`: it has connected, or is ringing past the queue),
   *    or the cancel itself failed (a 5xx, a network error, a timeout: it says nothing
   *    about the leg), and the carrier has named the call (read again after the cancel:
   *    a ring callback may have named it meanwhile), the call is hung up by its id. If it
   *    has not, nothing more can be sent now: the carrier's next ring or answer callback
   *    names the call and hangs it up ({@link hangupStrayCarrierLeg}), and an answer
   *    callback is answered with a hangup besides;
   *  - otherwise the carrier's call id (`carrierCallId`, learned from its callbacks or
   *    stream), else the dial-time id (`providerCallId`), through `endCall`;
   *  - with neither, nothing is sent.
   *
   * The adapter is resolved even when there is no handle to send, because that
   * combination — a teardown with no carrier handle — is exactly the case the
   * capability warning below exists to report.
   */
  private async hangupProviderLeg(session: WebRtcBridgeSession): Promise<void> {
    const callId = session.callId;
    let hangupAdapter: TelephonyProvider;
    try {
      hangupAdapter = session.telephonyCredentialId
        ? await this.telephonyRegistry.getForCredentialId(
          session.provider, session.telephonyCredentialId, 'call_control', session.tenantId,
        )
        : this.telephonyRegistry.get(session.provider);
    } catch (err) {
      log.error(
        {
          err, callId, correlationId: session.correlationId, provider: session.provider,
          telephonyCredentialId: session.telephonyCredentialId,
        },
        'Cannot resolve the carrier account this call was placed on — the carrier leg was NOT hung up and may still be live',
      );
      return;
    }
    try {
      // A teardown while the far end is still RINGING, against a carrier whose
      // `endCall` cannot recall such a leg. WARN rather than a metric because
      // this file deliberately imports no metrics (suites mock that module with
      // explicit factories); this is the line an operator greps in Loki when
      // a customer reports a call from nobody. `canCancelRinging` fails closed, so
      // an adapter that has not declared the capability lands here too.
      if (session.answeredAt === null && !canCancelRinging(hangupAdapter)) {
        log.warn(
          { callId, correlationId: session.correlationId, provider: session.provider },
          'Pre-answer teardown on a carrier that cannot cancel a ringing leg — '
          + 'the customer may still be ringing and we have no lever to recall it',
        );
      }

      let carrierCallId = session.carrierCallId || session.providerCallId || null;
      if (session.answeredAt === null && session.providerRequestId && hangupAdapter.cancelDialRequest) {
        let cancelled: 'canceled' | 'not_found' | 'failed';
        try {
          cancelled = await hangupAdapter.cancelDialRequest(session.providerRequestId);
        } catch (err) {
          // A 5xx, a network error or a timeout says nothing about the leg: it may still
          // be ringing. Go on to the hangup by the call id, as for `not_found`.
          log.warn(
            { err, callId, correlationId: session.correlationId, provider: session.provider, providerRequestId: session.providerRequestId },
            'Cancelling the dial request failed — hanging up by the call id if the carrier has named it',
          );
          cancelled = 'failed';
        }
        if (cancelled === 'canceled') {
          this.noteCarrierLegSettled(callId, 'hung_up');
          return;
        }
        // The carrier may have named the call while the cancel was out (its ring callback).
        carrierCallId = session.carrierCallId || session.providerCallId || null;
        if (!carrierCallId) {
          log.warn(
            { callId, correlationId: session.correlationId, provider: session.provider, providerRequestId: session.providerRequestId, cancelled },
            'Carrier no longer holds the dial request (or the cancel failed) and has not named the call — '
            + 'its next ring or answer callback names it and is hung up then',
          );
          return;
        }
      }
      if (!carrierCallId) return;
      // A late progress event may already have hung this leg up (or the carrier ended it).
      // Not hung up on a throw: a later callback for the leg (a late answer) may still.
      await this.hangUpCarrierLegOnce(callId, hangupAdapter, carrierCallId);
    } catch (err) {
      log.warn({ err, callId }, 'Error hanging up provider leg (already ended?)');
    }
  }

  /** {@link hangupProviderLeg}, waited for no longer than the carrier allows (`CarrierModule.hangupWaitMs`): it goes on behind. */
  private async hangupProviderLegInTime(session: WebRtcBridgeSession): Promise<void> {
    const hangup = this.hangupProviderLeg(session);
    const waitMs = session.carrier?.hangupWaitMs;
    if (waitMs === undefined) return hangup;
    if (await withTimeoutOr(hangup.then(() => true), waitMs, false)) return;
    this.hangupsBehind.add(hangup);
    void hangup.finally(() => this.hangupsBehind.delete(hangup));
    log.warn({ callId: session.callId, provider: session.provider, waitMs }, 'The carrier is slow to take the hang-up; the call ends here, and it goes on behind');
  }

  /**
   * The pre-answer deadline, for a carrier that limits how long its dials ring
   * (`ProviderCapabilities.ringTimeoutSeconds`; none for one that does not, whose call keeps
   * only the max duration). Without it, a call whose answer and terminal callbacks were both
   * lost (refused for a rotated token, a forward to a media worker failing, and the carrier
   * not retrying) held its session, its concurrency slots and the reserved agent until the
   * max duration, 10 to 30 minutes on, long after the carrier had stopped ringing it.
   */
  private armRingDeadline(session: WebRtcBridgeSession, adapter: TelephonyProvider): void {
    const ringTimeout = adapter.capabilities?.ringTimeoutSeconds;
    if (typeof ringTimeout !== 'number' || !(ringTimeout > 0)) return;
    if (session.endHandled || session.answeredAt !== null) return;
    session.setRingDeadlineTimer(ringTimeout + RING_DEADLINE_MARGIN_SECONDS, () => {
      this.inBackground(this.ringDeadlinePassed(session.callId, adapter), session.callId, 'Error ending a call past its ring deadline');
    });
  }

  /**
   * The ring deadline passed with no answer and no terminal seen here. The carrier is asked
   * for the call's state when it can say (`getCallStatus`, by the call id it named): one it
   * reports ended is settled as it ended, with nothing sent; anything else (still ringing,
   * answered with no stream, unknown, or no call id yet) is ended `no_answer` and the leg
   * hung up or its dial cancelled, as any local teardown does.
   */
  private async ringDeadlinePassed(callId: string, adapter: TelephonyProvider): Promise<void> {
    const live = () => {
      const s = this.sessions.get(callId);
      return s && !s.isTearingDown && s.answeredAt === null ? s : null;
    };
    const session = live();
    if (!session) return;
    const carrierCallId = session.carrierCallId || session.providerCallId || null;
    let carrierState: ProviderCallStatus = { status: 'unknown' };
    if (carrierCallId) {
      try {
        const read = await adapter.getCallStatus(carrierCallId);
        carrierState = { ...read, status: read.status || 'unknown' };
      } catch (err) {
        log.warn({ err, callId, provider: session.provider }, 'Could not read the call`s state from the carrier at its ring deadline');
      }
    }
    if (!live()) return;
    const carrierStatus = carrierState.status;
    const ended = ringDeadlineSettlement(session, carrierState);
    log.warn(
      { callId, provider: session.provider, carrierCallId, providerRequestId: session.providerRequestId, carrierStatus },
      ended
        ? 'No answer or terminal callback by the ring deadline; the carrier says the call ended — settling it'
        : 'No answer or terminal callback by the ring deadline — ending the call and its carrier leg',
    );
    if (ended) this.noteCarrierFault(session, ended.outcome, ended);
    await this.endCall(callId, ended
      ? { ...ended, hangupProvider: false }
      : { status: 'no_answer', outcome: 'ring_deadline_passed', hangupProvider: true });
  }

  /**
   * Tear down a registered session whose carrier leg was never placed: a throw in
   * {@link placeOutboundLeg} between registering the session and the carrier request.
   * The full {@link endCall} (terminal row, timers, the borrowed socket detached, slots,
   * lease entry, tokens), with no carrier hangup because there is no leg, and with **no
   * `ended` lifecycle event**: the dial's rejection, thrown next, is the one signal.
   *
   * Why no `ended`: a dial that never reached the carrier is settled by the caller's
   * catch, exactly as a refused admission or a failed INSERT already is (neither ever
   * has a session). Both dial-side consumers settle on whichever signal comes first,
   * and an `ended` here would be settled as a call that was placed: the agency
   * dialer's `ended` arm (`live.placing`, an error code other than outcome-unknown)
   * would charge the contact's `failed` allowance and schedule the campaign's retry for
   * a dial that never left this process, and the soft phone would settle the manual
   * call there as well as in its own catch (`abandonUnplaced`), which a rejection that
   * is not `telephony_init_failed` sends it to. Nothing else was told about this call:
   * no carrier event can precede the carrier request, so no `answered` or `bridged`
   * was emitted for it.
   *
   * Never throws: the caller rethrows the original error.
   */
  private async abortUnplacedLeg(
    callId: string,
    err: unknown,
    /** A refusal with its own code (`bridge/dial-refusals.ts`); absent: a bridge setup failure. */
    refusal?: UnplacedRefusal,
  ): Promise<void> {
    if (refusal) log.warn({ err, callId, code: refusal.code }, 'WebRTC call refused before its carrier leg was placed — tearing it down');
    else log.error({ err, callId }, 'WebRTC call failed before its carrier leg was placed — tearing it down');
    try {
      await this.endCall(callId, {
        status: 'failed',
        outcome: refusal?.outcome ?? 'bridge_setup_failed',
        errorCode: refusal?.errorCode ?? 'BRIDGE_SETUP_FAILED',
        errorMessage: err instanceof Error ? err.message : String(err),
        hangupProvider: false,
        announce: false,
      });
    } catch (teardownErr) {
      log.error({ err: teardownErr, callId }, 'Teardown of a call that was never placed failed');
    }
  }

  /**
   * Idempotent teardown: persist the terminal row, close both legs, and release
   * the shared slots. `announce: false` skips the `ended` lifecycle event (only
   * {@link abortUnplacedLeg} passes it); everything else runs.
   */
  private async endCall(
    callId: string,
    opts: CallSettlement & {
      recordingUrl?: string;
      hangupProvider: boolean;
      announce?: boolean;
    },
  ): Promise<void> {
    const session = this.sessions.get(callId);
    if (!session) return;
    if (session.endHandled) return;
    session.endHandled = true;
    // Told now that the person had picked up: no `answered` event, for there is nobody left to bind.
    const answeredUnheard = opts.answered === true && session.markAnswered();
    if (!opts.hangupProvider && session.answeredAt != null) this.noteAnsweredLegEndedByCarrier(callId);
    // Listeners end before the awaits below (the carrier's hangup, the terminal write): frames
    // still arriving on either leg meanwhile are not theirs to hear (LS15 f).
    session.endListenTap('call_ended');
    session.clearMaxDurationTimer();
    session.clearRingDeadlineTimer();
    // A dial still waiting to be sent is called off (`OutboundCallRequest.signal`).
    session.dialAbort?.abort();

    const talkTime = session.getTalkTimeSeconds();
    const duration = session.getDurationSeconds();

    // Hang up the carrier leg if it's still up (best effort, never throws).
    if (opts.hangupProvider) await this.hangupProviderLegInTime(session);

    // The terminal write's one door for a recording (RC1): whatever brought the URL here.
    const recordingUrl = this.recordingUrlFor(session, opts.recordingUrl ?? session.recordingUrl ?? undefined, 'terminal');
    // A `ringing`/`in_progress` write still in flight would otherwise be free to land
    // after this one (two pool connections, no order between them) and leave a live
    // status on a terminal row. None can start from here on: every progress path
    // refuses once `endHandled` is set above.
    await session.progressWritesSettled();
    try {
      await webrtcCallRepository.update(callId, {
        status: opts.status,
        outcome: opts.outcome ?? null,
        error_code: opts.errorCode ?? null,
        error_message: opts.errorMessage ?? null,
        ...(opts.carrierCause !== undefined
          ? { carrier_hangup_cause: opts.carrierCause || null, carrier_sip_code: opts.carrierSipCode || null }
          : {}),
        ...(answeredUnheard ? { answered_at: session.answeredAt } : {}),
        ended_at: new Date(),
        duration_seconds: duration,
        talk_time_seconds: talkTime,
        ...(recordingUrl ? { recording_url: recordingUrl } : {}),
      });
    } catch (err) {
      log.error({ err, callId }, 'Failed to persist terminal WebRTC call row');
    }
    if (!recordingUrl && this.mayRecoverRecording(session)) {
      this.inBackground(this.recordingRecovery.add(callId, Date.now()), callId, 'Error noting a recording to fetch from the carrier');
    }

    // Product analytics — terminal funnel event (best-effort, PII-free).
    trackWebrtcCallCompleted({
      callId,
      tenantId: session.tenantId,
      accountId: session.accountId,
      provider: session.provider,
      status: opts.status,
      outcome: opts.outcome,
      connected: session.answeredAt != null,
      durationSeconds: duration,
      talkTimeSeconds: talkTime,
      errorCode: opts.errorCode,
      endedBy: webrtcEndedBy(opts),
    });

    // No settlement step: there is no billing in v1 (decision S6); the terminal row
    // above carries the usage facts for metering later. The per-tenant usage counter
    // (SEC130) is what the spend alerts read.
    trackTenantTalkSeconds(session.tenantId, talkTime);

    // Post-call analysis enqueue (agency_call_analysis), through the analysis seam
    // with the facts read off the session. Fire-and-forget so a gate/enqueue failure
    // can never affect teardown.
    void getBridgeAnalysisHooks().onCallFinalized({
      callId,
      tenantId: session.tenantId,
      accountId: session.accountId,
      campaignId: session.campaignId,
      answeredAt: session.answeredAt,
      talkTimeSeconds: session.getTalkTimeSeconds(),
    }).catch((err) =>
      log.error({ err, callId }, 'Dialer analysis enqueue failed'));

    auditLogger.log({
      callId,
      tenantId: session.tenantId,
      accountId: session.accountId,
      eventType: 'webrtc_call.ended',
      eventCategory: 'call',
      severity: 'info',
      eventData: { status: opts.status, outcome: opts.outcome, talk_time_seconds: talkTime },
    });

    // Observers (e.g. the agency dialer) see the terminal moment BEFORE teardown,
    // while the session is still readable. Listener throws are swallowed — nothing
    // a subscriber does may interrupt slot release below.
    if (opts.announce !== false) this.emitLifecycle({
      callId,
      correlationId: session.correlationId,
      phase: 'ended',
      status: opts.status,
      outcome: opts.outcome,
      errorCode: opts.errorCode,
      errorMessage: opts.errorMessage,
      answered: session.answeredAt != null,
      answeredAt: session.answeredAt ?? undefined,
      talkTimeSeconds: talkTime,
      ...(opts.fault ? { fault: opts.fault } : {}),
      ...(opts.trunkRefusal ? { trunkRefusal: opts.trunkRefusal } : {}),
      ...(answeredUnheard ? { answeredUnheard: true as const } : {}),
      ...(opts.carrierMedia ? { carrierMedia: opts.carrierMedia }
        : session.carrier?.tellsUnheardAnswers && session.carrierMediaCame ? { carrierMedia: 'came' as const } : {}),
    });

    // Notify the browser then tear down both legs.
    this.notifyBrowser(session, { event: 'ended', reason: opts.outcome ?? opts.status });
    session.destroy();
    this.sessions.delete(callId);

    // Release the shared slots.
    await this.releaseSlots(session);
    // Slot accounting changed — keep the self-heal poll armed so any drift left by
    // a partial release (or a lock that expired mid-call) is caught before dormancy.
    this.guardHost.wakeSelfHeal();
    await this.tokens.clearWsToken(callId);

    log.info({
      callId, status: opts.status, talkTime, duration,
      browserToPstnFrames: session.browserToPstnFrames,
      pstnToBrowserFrames: session.pstnToBrowserFrames,
      maxRelayDwellMicros: Math.round(session.maxRelayDwellMicros),
      browserMediaFormat: session.browserMediaFormat,
      ignoredBrowserMediaFrames: session.ignoredBrowserMediaFrames,
      droppedBrowserMediaFrames: session.droppedBrowserMediaFrames,
      droppedPstnMediaFrames: session.droppedPstnMediaFrames,
    }, 'WebRTC call ended');
  }

  // ─── Concurrency ─────────────────────────────────────────────────────────────
  private async releaseSlots(session: WebRtcBridgeSession): Promise<void> {
    if (!session.slotsHeld || !session.concurrencyKey) return;
    session.slotsHeld = false;
    await this.releaseSlotsByKey(
      session.concurrencyKey,
      session.tenantId,
      session.accountId,
      session.provider,
      session.callId,
    );
  }

  /**
   * A bridge holds three telephony scopes (global, account, provider) and hands
   * them back through the shared helper: one Redis transaction where that is
   * safe, per scope otherwise. The helper keeps its failure isolation (a throw on
   * one scope cannot skip another) and reports the outcome as
   * `telephony_lease_release_total{source="webrtc"}`.
   *
   * Does not wake the self-heal sweep. `releaseSlots` (end-of-call) wakes it
   * unconditionally right after; the dial-rollback caller does not wake it.
   */
  private async releaseSlotsByKey(
    key: string,
    tenantId: string,
    accountId: string,
    provider: string,
    callId?: string,
  ): Promise<void> {
    // `key` is a random uuid that appears in no other log line, so the bridge
    // call id is threaded through purely for correlation. The carrier account the slots
    // were admitted on is read off the lease itself (CR13), so the release hands back
    // exactly what the admission took.
    const credentialId = this.leases.get(key)?.credentialId ?? null;
    await releaseTelephonyLease(this.guardHost, {
      concurrencyKey: key, tenantId, accountId, provider, source: 'webrtc',
      ...(callId ? { callId } : {}),
      ...(credentialId ? { credentialId } : {}),
    });
    this.noteLease({ op: 'released', concurrencyKey: key });
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────

  /**
   * The per-account max duration (`account_settings.webrtc_max_duration_seconds`),
   * or {@link DEFAULT_WEBRTC_MAX_DURATION_SECONDS} on NULL or on a throw.
   */
  private async resolveMaxDuration(tenantId: string, accountId: string): Promise<number> {
    try {
      return (await accountSettingsRepository.getWebrtcMaxDurationSeconds(tenantId, accountId))
        ?? DEFAULT_WEBRTC_MAX_DURATION_SECONDS;
    } catch {
      return DEFAULT_WEBRTC_MAX_DURATION_SECONDS;
    }
  }

  private send(ws: WebSocket, payload: unknown): void {
    try {
      if (ws.readyState === 1) ws.send(JSON.stringify(payload));
    } catch (err) {
      log.warn({ err }, 'Error sending WebRTC frame');
    }
  }

  /**
   * Send one binary message. The Buffer goes to `ws` as is — server frames are not
   * masked, so `ws` writes the header and this payload without copying it.
   */
  private sendBinary(ws: WebSocket, frame: Buffer): void {
    try {
      if (ws.readyState === 1) ws.send(frame, { binary: true });
    } catch (err) {
      log.warn({ err }, 'Error sending WebRTC binary frame');
    }
  }

  /**
   * Tally a relayed media frame and track the worst-case in-process dwell; one frame in
   * `RELAY_DWELL_SAMPLE_EVERY` per call and direction also goes to `webrtc_relay_dwell_seconds`.
   * Called right after the relay's write and before the listen tap is fed, so the dwell never
   * includes the tap (docs/listening.md, LS8).
   */
  private recordRelayFrame(session: WebRtcBridgeSession, dir: 'b2p' | 'p2b', startedAt: bigint): void {
    const frames = dir === 'b2p' ? ++session.browserToPstnFrames : ++session.pstnToBrowserFrames;
    const dwellMicros = Number(process.hrtime.bigint() - startedAt) / 1000;
    if (dwellMicros > session.maxRelayDwellMicros) session.maxRelayDwellMicros = dwellMicros;
    if (frames % RELAY_DWELL_SAMPLE_EVERY === 0) trackRelayDwell(dir, dwellMicros / 1_000_000);
  }

  /**
   * Disable Nagle's algorithm on the WebSocket's underlying TCP socket so small
   * L16 audio frames are flushed immediately instead of being coalesced (Nagle
   * can add up to ~40ms before a packet leaves). `ws` exposes the raw socket as
   * `_socket`; guard defensively since it isn't part of the public type.
   */
  private disableNagle(ws: WebSocket, callId: string): void {
    try {
      const socket = (ws as unknown as { _socket?: { setNoDelay?: (b: boolean) => void } })._socket;
      socket?.setNoDelay?.(true);
    } catch (err) {
      log.warn({ err, callId }, 'Failed to set TCP_NODELAY on WebRTC leg');
    }
  }

  /**
   * Run a teardown step without awaiting it (timers and socket handlers have no
   * caller to hand a rejection to), logging rather than dropping a failure.
   */
  private inBackground(work: Promise<unknown>, callId: string, failure: string): void {
    work.catch((err) => log.error({ err, callId }, failure));
  }

  /** Record the carrier's own call id on the row. Best effort: logged, never thrown. */
  private persistCarrierCallId(callId: string, carrierCallId: string): Promise<void> {
    return webrtcCallRepository.update(callId, { provider_call_id: carrierCallId }).then(
      () => undefined,
      (err) => log.error({ err, callId }, 'Error persisting carrier call id'),
    );
  }

  /**
   * A control frame for the browser leg (`status`, `ended`): never dropped for back-pressure,
   * but a station whose backlog is past its hard cap is closed instead (see
   * {@link mayRelayToBrowser}).
   */
  private notifyBrowser(session: WebRtcBridgeSession, payload: unknown): void {
    const ws = session.browserWs;
    if (!ws) return;
    if (sendVerdict(ws, { media: false }, this.browserLegLimits(session)) === 'over_cap') {
      this.closeBrowserForBacklog(session, ws);
      return;
    }
    this.send(ws, payload);
  }

  // ─── Send back-pressure (`utils/ws-backpressure.ts`) ─────────────────────

  /** The browser leg's limits: its own format's soft limit, the station's hard cap. */
  private browserLegLimits(session: WebRtcBridgeSession) {
    return session.browserMediaFormat === 'alaw8' ? STATION_ALAW8_LIMITS : STATION_PCM16_LIMITS;
  }

  /**
   * May one more carrier → browser media frame be written? No when the station console
   * has stopped reading: past the soft limit (about 3 s of this leg's audio) the frame is
   * dropped and counted, because audio heard that late is worthless; past the hard cap
   * the station is closed 4408 `station_send_backlog`, and the call gets the usual
   * station-close grace while the console reconnects.
   */
  private mayRelayToBrowser(session: WebRtcBridgeSession, ws: WebSocket): boolean {
    switch (sendVerdict(ws, { media: true }, this.browserLegLimits(session))) {
      case 'send': return true;
      case 'drop':
        session.droppedBrowserMediaFrames++;
        trackWebsocketSendBackpressure('station', 'media_dropped');
        return false;
      case 'over_cap':
        this.closeBrowserForBacklog(session, ws);
        return false;
      case 'not_open': return false;
    }
  }

  /**
   * May one more browser → carrier media frame be written? Past the carrier's soft limit
   * the frame is dropped and counted. There is no hard cap: closing the carrier's media
   * stream would hang the call up (on GosSIP it would not, but would only be opened again).
   */
  private mayRelayToPstn(session: WebRtcBridgeSession): boolean {
    const ws = session.pstnWs;
    if (!ws) return false;
    const verdict = sendVerdict(ws, { media: true }, CARRIER_MEDIA_LIMITS);
    if (verdict === 'drop') {
      session.droppedPstnMediaFrames++;
      trackWebsocketSendBackpressure('carrier', 'media_dropped');
    }
    return verdict === 'send';
  }

  private closeBrowserForBacklog(session: WebRtcBridgeSession, ws: WebSocket): void {
    if (!closeForSendBacklog(ws)) return;
    trackWebsocketSendBackpressure('station', 'closed');
    log.warn({ callId: session.callId, bufferedAmount: ws.bufferedAmount, mediaFormat: session.browserMediaFormat },
      'Station console stopped reading mid-call: send backlog past its cap, closing 4408');
  }
}
