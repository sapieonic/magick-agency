// What the WebRTC bridge needs to know about a carrier beyond `TelephonyProvider`:
// its media-stream wire protocol and how a hangup reaches it. One `CarrierModule` per
// carrier, registered in `carrier-modules.ts`; the bridge asks the module instead of
// branching on a provider name (decision B18).
import type { CallEvent, ProviderCallStatus } from './types.js';
import type { TelephonyConfig } from './carrier-catalog.js';

/** A per-call, stateful codec between the carrier's wire audio and the browser's PCM16 16 kHz. */
export interface CarrierMediaCodec {
  /** Carrier wire audio → browser PCM16 16 kHz. */
  carrierToPcm16k(carrier: Buffer): Buffer;
  /** Browser PCM16 16 kHz → carrier wire audio. */
  pcm16kToCarrier(pcm: Buffer): Buffer;
}

/** The carrier's own ids, captured off a valid stream `start` frame. */
export interface CarrierStreamStart {
  carrierCallId: string | null;
  streamId: string | null;
}

/**
 * Result of reading a stream `start` frame. A frame that negotiates a format the
 * codec cannot decode is `ok: false`, and the bridge ends the call rather than
 * relay garbage. So is one whose ids a carrier requires are malformed (`reason`
 * says which, for the log line; absent for a format refusal).
 */
export type CarrierStartResult =
  | ({ ok: true } & CarrierStreamStart)
  | { ok: false; encoding: string; rate: string; reason?: 'stream_id' };

export interface CarrierMediaProtocol {
  /** The negotiated wire format, for log lines (e.g. `A-law 8kHz`). */
  readonly formatLabel: string;
  /**
   * True when the carrier's media socket opens BEFORE the stream is negotiated, so
   * the relay is held (and the answer is not anchored) until a valid `start`.
   */
  readonly negotiatesOnStart: boolean;
  /**
   * The carrier's wire audio when it is raw G.711 at 8 kHz mono (one byte per sample, no
   * header), else null. `alaw8` (A-law) is byte for byte what an `alaw8` station socket
   * carries, so the bridge relays such a leg without a codec in either direction. `mulaw8`
   * (μ-law) is no browser leg's format: every browser leg transcodes through
   * {@link createCodec}, and a supervisor's listen tap maps it to A-law one byte at a time
   * (`core/bridge/listen-tap.ts`, LS17). Null: every leg transcodes through {@link createCodec}.
   */
  readonly wireFormat: 'alaw8' | 'mulaw8' | null;
  /** Read a parsed `start` frame. Called only when {@link negotiatesOnStart}. */
  parseStart(frame: unknown): CarrierStartResult;
  /** A fresh codec for one call (it carries resampler history across frames). */
  createCodec(): CarrierMediaCodec;
  /**
   * The base64 audio of a parsed inbound `media` frame, or null when it carries none. Absent:
   * `media.payload`, the shape VoiceLink, Plivo and Twilio share; GosSIP's frames are flat
   * (docs/gossip.md GS10). Must not throw.
   */
  readInbound?(frame: unknown): string | null;
  /**
   * Set for a carrier that opens its media socket again when it drops mid-call, for as long as
   * this many ms (docs/gossip.md GS14). The bridge then keeps the call through a closed socket and
   * relays nothing until a new socket's valid `start` names the same call; a `stop`, a terminal
   * event, a local hang-up or the end of the wait ends it. Closing our socket is not a hang-up
   * on such a carrier, so every end it did not itself report also sends one. Absent: a closed
   * media socket is the end of the call.
   */
  reconnectWindowMs?(telephony: TelephonyConfig): number;
  /**
   * Frame a base64 payload of carrier wire audio for sending to the carrier.
   * Null: nothing can be sent yet (a carrier that takes a frame only with the stream's
   * id, before the stream named one); the bridge sends nothing.
   */
  frameOutbound(payloadBase64: string, streamId: string | null): Record<string, unknown> | null;
  /**
   * Encode a cached PCM16 clip in the carrier's wire format. `byteRate` is wire bytes
   * per second of audio, which the clip pacer needs. Null when nothing can be played.
   */
  encodeClip(pcm16: Buffer, sampleRate: number): { buffer: Buffer; byteRate: number } | null;
}

/**
 * A terminal call classified in the bridge's one vocabulary, whichever carrier reported
 * it: `status` is what the row settles as, `outcome` its label, `rawCause` the carrier's
 * own wording and `sipCode` its SIP response code ('' when it sent none). The last two are
 * diagnostics only, never a status: the bridge stores them on the call
 * (`carrier_hangup_cause`, `carrier_sip_code`, 0102).
 */
export interface CarrierTerminalOutcome {
  status: 'completed' | 'no_answer' | 'busy' | 'unreachable' | 'canceled' | 'failed';
  outcome: string;
  rawCause: string;
  sipCode: string;
  /**
   * Whose fault an unanswered end was, for a carrier that says (docs/gossip.md §5): `trunk`, the
   * trunk or our set-up of it refused the call; `edge`, our own SIP edge lost it. Such an end says
   * nothing about the contact, so it spends none of their attempts. Absent: the customer's own
   * outcome, or a carrier that does not say.
   */
  fault?: CarrierFault;
  /**
   * An unanswered call the trunk did not take, for a carrier that says (docs/gossip.md §5): it is
   * full (`busy`), or it `refused` the call or gave no better reason. Said whether or not the phone
   * rang, unlike {@link fault}, and never charged by: it is what the dialler counts toward a pause.
   */
  trunkRefusal?: TrunkRefusal;
  /**
   * The person had picked up, by the carrier's own word, for a carrier that says (docs/gossip.md
   * §5). The bridge then settles the call as answered, though no answer was heard here, and looks at
   * whether its media ever came. Absent on every other carrier.
   */
  answered?: true;
}

export type TrunkRefusal = 'busy' | 'refused';

/** `trunk`: it is broken, or refuses us. `busy`: it is full for now. `edge`: our own edge lost the call. */
export type CarrierFault = 'trunk' | 'busy' | 'edge';

/** What the bridge reads off one of a carrier's lifecycle events. */
export interface CarrierEventFacts {
  /** The carrier's own id for the call, as this event names it, or ''. */
  carrierCallId: string;
  /** The carrier's recording URL, when this event carries one. */
  recordingUrl?: string;
  /** Whether the event itself says the far end answered. */
  wasAnswered: boolean;
  /**
   * Whether the event carries the carrier's answering-machine verdict "a machine answered"
   * (Plivo's `Machine=true`, Twilio's `AnsweredBy` of a machine or a fax). Absent: a person, no
   * verdict, or a carrier without detection. The bridge acts on it only for a call that asked for
   * detection (`WebRtcOutboundParams.machineDetection`), and only before the answer is anchored.
   */
  answeredByMachine?: boolean;
  /**
   * Classify the event as a terminal. `answered` is the event's own answer folded with
   * the bridge's answer anchor: a carrier whose terminal event omits the answer (a
   * VoiceLink `call.ended` carries no `callStatus`) still settles a talked call as one.
   */
  classify(answered: boolean): CarrierTerminalOutcome;
}

/**
 * How the bridge reads a carrier's lifecycle events. The carrier's own route parses its
 * callback into a `CallEvent`; the bridge hands that event back here for the carrier's
 * ids, recording URL and terminal classification, so its status handling has no branch
 * per carrier.
 */
export interface CarrierLifecycle {
  /** Read an event this carrier's parser produced. Never throws. */
  readEvent(event: CallEvent): CarrierEventFacts;
  /**
   * Classify the call's state as the adapter's `getCallStatus` read it, for the ring deadline
   * (`WebRtcBridgeManager.ringDeadlinePassed`): the verdict this carrier's own terminal callback
   * would give the call with no answer seen here, or null when the state does not say the call
   * has ended (ringing, queued, live, unknown). So a call settles the same whichever of the two
   * gets there first (docs/twilio.md §2.5). Never throws.
   *
   * Optional: absent, the bridge reads the state through its own table
   * (`RING_DEADLINE_CARRIER_ENDED`, outcome `ring_deadline_carrier_ended`). Twilio only today;
   * Plivo's CDR states are unconfirmed until its live check (docs/twilio.md §5 Q12).
   */
  classifyEndedState?(state: ProviderCallStatus): CarrierTerminalOutcome | null;
  /**
   * Classify an answered call by the frame that ends its media stream, for a carrier whose `stop`
   * says why (docs/gossip.md §7): the verdict its terminal callback would give, whichever of the
   * two comes first. Null when the frame gives no reason we know: the call is then left to that
   * callback, or to the closed socket. Never throws. Absent: a `stop` ends the call with no reason.
   */
  classifyStop?(frame: unknown): CarrierTerminalOutcome | null;
  /**
   * An unanswered call from `callerId` has ended by a {@link CarrierFault}, or was `refused`
   * ({@link CarrierTerminalOutcome.trunkRefusal}), learned from a callback or a state read (the adapter
   * sees to a dial's own answer). For the carrier's own metric, and to hold the caller ID of a full
   * trunk. Must not throw.
   */
  noteFault?(outcome: string, fault: CarrierFault | 'refused', callerId: string): void;
  /**
   * A dial from `callerId` had no clear answer and nothing has named its call, so it is given up.
   * Must not throw.
   */
  noteUnknownDial?(callerId: string): void;
}

export interface CarrierModule {
  /** The provider name, as stored on `agency_calls.provider` and campaigns. */
  readonly name: string;
  readonly media: CarrierMediaProtocol;
  /**
   * How a locally-initiated hangup of an ANSWERED call reaches the carrier.
   *
   *  - `close_media`: the carrier has no hangup API. Closing our media socket is the
   *    only lever, so teardown waits (bounded) for the carrier's terminal webhook,
   *    which also carries the recording URL.
   *  - `rest`: the adapter's `endCall` hangs the call up; teardown finalizes at once.
   */
  readonly answeredHangup: 'close_media' | 'rest';
  /**
   * How long a teardown waits for its hang-up request, in ms, for a carrier whose adapter tries it
   * again when it fails (docs/gossip.md §5): the agent is freed then, and the tries go on behind.
   * Absent: waited for to its end.
   */
  readonly hangupWaitMs?: number;
  /**
   * True when the media-stream URL goes in the dial request itself (the carrier dials
   * out to it). False when the carrier fetches it later from our answer response.
   */
  readonly mediaUrlInDialRequest: boolean;
  /**
   * Where the media-stream URL carries its provider token and the media worker hint
   * (`core/bridge/carrier-urls.ts`, docs/twilio.md TW8):
   *
   *  - `query`: `…/webrtc-call/:id/pstn-stream?token=<token>[&w=<slot>]` (VoiceLink, Plivo);
   *  - `path`: `…/webrtc-call/:id/pstn-stream/<token>[/<slot>]`, for a carrier that drops the
   *    stream URL's query string.
   *
   * The token check, the hold of early frames and the handoff are the same code either way;
   * only where the two values are read differs (`api/routes/webrtc-call.routes.ts`).
   */
  readonly streamTokenIn: 'query' | 'path';
  /**
   * Whether hanging up a call the far end has NOT answered stops it ringing: the
   * module-level statement of the adapter's `ProviderCapabilities.cancelRinging`, read
   * where no adapter is at hand (one on a tenant's account opens its secrets). The soft
   * phone tells the agent with it whether a hang-up while ringing leaves the customer's
   * phone ringing (`AgencyManualCall.can_cancel_ringing`, SP3). Held equal to the
   * adapter's declaration by `test/unit/telephony/provider-capabilities.test.ts`.
   */
  readonly cancelsRinging: boolean;
  /**
   * How the bridge reads this carrier's lifecycle events (status callbacks). Optional:
   * a carrier without it drives no status handling, and its events are refused.
   */
  readonly lifecycle?: CarrierLifecycle;
  /**
   * True for a carrier whose recording callback may never come (it does not retry one we
   * answered 5xx, or gives it up after a while): a recorded call that ends with no recording URL is noted, and the main
   * process asks the adapter for it (`getRecordingUrl`) once the callback has had its time,
   * storing what it answers through the callback's own path (`core/bridge/recording-recovery.ts`,
   * docs/twilio.md TW31). Absent: the carrier's callback is the only way a recording arrives.
   */
  readonly recoversMissingRecordings?: boolean;

  /**
   * Its recording may come long after the analysis stopped waiting for it (docs/gossip.md GS11: its edge
   * uploads for days): the analysis that gave up is then run after all.
   */
  readonly recordingsMayComeLate?: boolean;

  /**
   * For a carrier whose recordings are ours to delete (docs/gossip.md GS11): called once an arrived
   * recording was offered to its ended call. Lists the file for deletion, and resolves true, when that
   * call does not have it or may not keep it (deleted, erased, or none was asked for). Throws when it
   * could not be told. Absent: the file stays with the carrier.
   */
  discardUnkeptRecording?(callId: string, recordingUrl: string): Promise<boolean>;
  /**
   * True for a carrier whose adapters bound a live call's length on the carrier's side
   * (`TelephonyProvider.limitCallDuration`: Twilio, whose inbound answer cannot carry a limit).
   * Read by the bridge before it resolves a call's credential at an inbound bind, so a carrier
   * without it costs no lookup. Absent: the carrier's answer bounds the call (Plivo's stream
   * timeout). Held equal to the adapters by `test/unit/telephony/carrier-conformance.test.ts`.
   */
  readonly limitsInboundCallDuration?: boolean;
  /**
   * True for a carrier whose callbacks and stream name a call only once it has placed it
   * (docs/gossip.md §5): a dial whose own answer is lost, but which one of them has named already,
   * is a placed call and carries on. Absent: a dial with no clear answer ends the call.
   */
  readonly namedMeansPlaced?: boolean;
  /**
   * True for a carrier that can say at once whether a ringing call has just been answered
   * (docs/gossip.md GS9): it is asked before pacing cancels a surplus ringing call, so a person who
   * picked up a moment ago, whose answer is still on its way here, is not hung up on. Absent: the
   * call is cancelled on what this server knows.
   */
  readonly asksBeforeSurplusCancel?: true;
  /**
   * True for a carrier that opens a call's media only once somebody has picked up (docs/gossip.md
   * §5): a call whose media never validly started was answered unheard, and settles so
   * (`edge_lost`), and the call's `ended` says whether its media came.
   */
  readonly tellsUnheardAnswers?: true;
  /** Set by a carrier that signs its media socket's upgrade request (docs/gossip.md GS13). */
  readonly mediaUpgrade?: CarrierMediaUpgrade;
}

/**
 * The check of a signed media upgrade, made before the request is answered: a refusal is an HTTP
 * answer, never an accepted socket. A carrier without it is checked after the upgrade, by the
 * stream URL's token alone.
 */
export interface CarrierMediaUpgrade {
  /**
   * Whether the request looks like this carrier's, by the headers it signs with. Asked only for a
   * call this process does not hold, which names no carrier. Proves nothing.
   */
  claims(headers: Record<string, string | string[] | undefined>): boolean;
  /**
   * Whether the request is the carrier's own and new. It spends the request's nonce, so only the
   * process that completes the upgrade may ask. `query` is the request's own, as received (`?…`,
   * or ''): the URL the carrier signed is rebuilt from env (`carrierStreamUrl`).
   */
  verify(
    req: { callId: string; query: string; headers: Record<string, string | string[] | undefined> },
    telephony: TelephonyConfig,
  ): Promise<{ ok: true } | { ok: false; reason: string; httpStatus: 401 | 503 }>;
}
