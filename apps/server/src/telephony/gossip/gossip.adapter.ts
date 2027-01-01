// The adapter for calls on GosSIP, our own SIP edge (docs/gossip.md §5): dial, hang up and read a
// call over the edge's control API, on this deployment's own account from env (GS1). What each
// refusal means is decided here, in one place ({@link dialError}); how a call ended, in
// `gossip.ending.ts`.
import {
  isGossipError,
  type Call,
  type CallCreateRequest,
  type GossipApiError,
  type GossipClient,
  type GossipInputError,
} from '@magick-comms/gossip-sdk';
import { createChildLogger } from '@magick-agency/observability';
import { trackCarrierDialRefusal, trackGossipDialRefusal, type GossipDialRefusalCause } from '@magick-agency/observability/metrics/voice';
import type { AppConfig } from '../../config/index.js';
import type { CarrierTerminalOutcome } from '../carrier-module.js';
import type {
  AnnouncementResponseParams,
  AnswerResponseOptions,
  CallEvent,
  InitiateCallResult,
  IvrStepRenderParams,
  MediaStreamConfig,
  OutboundCallRequest,
  ProviderCallStatus,
  ProviderCapabilities,
  TelephonyProvider,
} from '../types.js';
import {
  CarrierDialAbortedError,
  CarrierDialNotSentError,
  CarrierDialOutcomeUnknownError,
  CarrierRateLimitedError,
  type CarrierDialNotSentAbout,
  type CarrierDialNotSentReason,
} from '../carrier-errors.js';
import { getCallerIdHolds, HOLD_DEFAULT_MS } from '../caller-id-hold.js';
import { gossipCapabilities } from './gossip.capabilities.js';
import { findGossipDialTrunk, type GossipDialTrunk } from './gossip-dial-trunk.js';
import { dialNumber } from '../dial-number.js';
import { GOSSIP_DIAL_RECOVER_MS, GOSSIP_PROVIDER, gossipClient, gossipConfigured } from './gossip-edge.js';
import { classifyGossipEnding, LOST_BY_THE_EDGE, readGossipEnding, trunkFaultCause } from './gossip.ending.js';
import { GOSSIP_CALL_ID } from './gossip-ids.js';
import { gossipRecordingStore, gossipRecordingUrl } from './gossip-recording-url.js';
import { getGossipSync } from './gossip-sync-seam.js';

const log = createChildLogger({ component: 'gossip-adapter' });

/** The edge's own limits on a call's length, in seconds. */
const MIN_DURATION_S = 10;
const MAX_DURATION_S = 14_400;
/** How long a state read may take. */
const CONTROL_TIMEOUT_MS = 5_000;
/** How long one try of a hang-up may take, and the waits before the next ones: about 7 s in all. */
const HANGUP_TIMEOUT_MS = 2_000;
const HANGUP_RETRY_WAITS_MS = [250, 1_000] as const;
/** The hold on a caller ID ({@link HOLD_DEFAULT_MS}): never shorter nor longer than these. */
const HOLD_FLOOR_MS = 5_000;
const HOLD_CAP_MS = 10 * 60_000;
/** How long a dial waits to learn the edge's boot id when this process does not know it yet. */
const PRIME_TIMEOUT_MS = 1_000;

type GossipConfig = AppConfig['telephony']['gossip'];

/** The clients already watched, and the boot id last seen on each. */
const watched = new WeakSet<GossipClient>();

/**
 * The process's client, watched for what a dial learns that the trunk sync must hear (GS8): the
 * edge restarted (its trunks are gone), or it does not have a trunk we named.
 */
function edgeClient(cfg: GossipConfig): GossipClient {
  const client = gossipClient(cfg);
  if (!watched.has(client)) {
    watched.add(client);
    let boot = client.bootId;
    client.observe({
      onBootId: (id) => {
        const before = boot;
        boot = id;
        if (before !== undefined && before !== id) getGossipSync()?.requestSync('edge restarted');
      },
      onUnknownTrunk: () => getGossipSync()?.requestSync('dial found its trunk missing'),
    });
  }
  return client;
}

/**
 * Learn the edge's boot id once, before the first dial: without it the SDK cannot ask what became
 * of a dial whose answer was lost (docs/gossip.md §5). Called at start and never waited for there.
 * Never throws; a dial that finds it still unknown asks again, briefly.
 */
export async function primeGossipEdge(cfg: GossipConfig, timeoutMs = CONTROL_TIMEOUT_MS): Promise<void> {
  if (!gossipConfigured({ gossip: cfg })) return;
  const client = edgeClient(cfg);
  if (client.bootId !== undefined) return;
  try {
    await client.health({ timeoutMs });
  } catch (err) {
    log.warn({ err }, 'GosSIP edge did not answer a health check');
  }
}

export interface GossipAdapterOptions {
  settings: GossipConfig;
  /** Tests only: replaces the database lookup. */
  findTrunk?: (callId: string) => Promise<GossipDialTrunk | null>;
}

/** The service-account factory (`SERVICE_ADAPTERS`). */
export function createGossipAdapter(config: AppConfig): GossipAdapter {
  return new GossipAdapter({ settings: config.telephony.gossip });
}

/** How long no recording is asked for after the edge failed to answer: past one pass of the sweep. */
const LOOKUPS_REST_MS = 120_000;

export class GossipAdapter implements TelephonyProvider {
  private lookupsRestUntil = 0;
  readonly name = GOSSIP_PROVIDER;
  readonly capabilities: ProviderCapabilities;
  private readonly settings: GossipConfig;
  private readonly findTrunk: (callId: string) => Promise<GossipDialTrunk | null>;

  constructor(opts: GossipAdapterOptions) {
    this.settings = opts.settings;
    this.findTrunk = opts.findTrunk ?? findGossipDialTrunk;
    this.capabilities = {
      cancelRinging: gossipCapabilities.cancelsRinging,
      ringTimeoutSeconds: opts.settings.ringTimeoutSeconds,
    };
  }

  /**
   * Place a call (docs/gossip.md §5). The trunk and the caller ID come from the database by our
   * call id (GS4), never from the request. Our call id is the idempotency key, so one call row
   * can ring a customer once however often its dial is asked about.
   *
   * The abort signal is read just before sending and not passed on: the edge would finish the
   * dial all the same, and we would lose the id to hang it up with.
   */
  async initiateCall(req: OutboundCallRequest): Promise<InitiateCallResult> {
    if (!gossipConfigured({ gossip: this.settings })) throw notSent('not_configured', 'configuration', 'the edge is not configured');
    if (!req.mediaStreamUrl) throw notSent('policy', 'configuration', 'no media stream URL');
    const to = dialNumber(req.to);
    if (!to) throw notSent('bad_number', 'destination', 'the number is not a phone number with its country code');

    let trunk: GossipDialTrunk | null;
    try {
      trunk = await this.findTrunk(req.callId);
    } catch (err) {
      log.error({ err, callId: req.callId }, 'Could not read the trunk for a GosSIP call, not dialling');
      throw notSent('trunk_unreadable', 'network', 'the trunk could not be read');
    }
    const from = trunk && dialNumber(trunk.callerIdDigits);
    if (!trunk || !from) throw notSent('no_trunk', 'configuration', 'the caller ID has no trunk this tenant may use');

    const client = edgeClient(this.settings);
    if (client.bootId === undefined) await primeGossipEdge(this.settings, PRIME_TIMEOUT_MS);
    if (req.signal?.aborted) throw new CarrierDialAbortedError(GOSSIP_PROVIDER);

    const body: CallCreateRequest = {
      to,
      from,
      trunk_id: trunk.trunkId,
      stream_url: req.mediaStreamUrl,
      callback_urls: { default: req.statusCallbackUrl },
      client_ref: req.callId,
      ring_timeout_s: this.settings.ringTimeoutSeconds,
      max_duration_s: Math.min(MAX_DURATION_S, Math.max(MIN_DURATION_S, Math.floor(req.maxDuration) || MIN_DURATION_S)),
      // Asked for only where the edge has a bucket for us (GS11), which refuses the dial otherwise.
      ...(req.enableRecording === true && gossipRecordingStore(this.settings) ? { record: true } : {}),
    };
    try {
      const { call } = await client.calls.create(body, { idempotencyKey: req.callId, recoverMs: GOSSIP_DIAL_RECOVER_MS });
      return { providerCallId: call.id };
    } catch (err) {
      const settled = refusedByTheFarSide(err);
      const holdMs = holdFor(err) ?? (settled?.settled.fault === 'busy' ? HOLD_DEFAULT_MS : null);
      if (holdMs !== null) await getCallerIdHolds().hold(GOSSIP_PROVIDER, from, holdMs);
      if (settled) {
        // An edge that restarted is no refusal (`gossipLifecycle.noteFault`).
        const { status, outcome, fault } = settled.settled;
        if (status === 'failed' && fault !== 'edge') trackGossipDialRefusal(trunkFaultCause(outcome));
        return settled;
      }
      throw dialError(err, holdMs);
    }
  }

  /**
   * Ends the call, ringing or answered. One already over (or that a restarted edge forgot) is
   * done. Tried again when it fails, unless the edge refuses our token: the leg that is left up is
   * a customer's phone ringing, or a line held open.
   */
  async endCall(providerCallId: string): Promise<void> {
    const id = callIdOf(providerCallId);
    for (let attempt = 0; ; attempt++) {
      try {
        await edgeClient(this.settings).calls.hangup(id, { timeoutMs: HANGUP_TIMEOUT_MS });
        return;
      } catch (err) {
        const wait = HANGUP_RETRY_WAITS_MS[attempt];
        if (wait === undefined || (isGossipError(err) && err.code === 'unauthorized')) throw err;
        log.warn({ err, carrierCallId: id }, 'GosSIP hang-up failed, trying again');
        await new Promise((resolve) => { setTimeout(resolve, wait); });
      }
    }
  }

  async getCallStatus(providerCallId: string): Promise<ProviderCallStatus> {
    let call: Call;
    try {
      call = await edgeClient(this.settings).calls.get(callIdOf(providerCallId), { timeoutMs: CONTROL_TIMEOUT_MS });
    } catch (err) {
      // It keeps every call it is on, so one it does not know was lost with it (a restart).
      if (isGossipError(err) && err.code === 'not_found') return { status: 'failed', ended: LOST_BY_THE_EDGE };
      log.warn({ err, carrierCallId: providerCallId }, 'Could not read a GosSIP call');
      return { status: 'unknown' };
    }
    if (call.state !== 'ended') return { status: call.state };
    const ending = readGossipEnding(call);
    return {
      status: ending.status || 'unknown',
      ended: classifyGossipEnding(ending, ending.answered),
    };
  }

  async getMediaStreamConfig(_providerCallId: string): Promise<MediaStreamConfig> {
    return { type: 'websocket', codec: 'pcma', sampleRate: 8000, direction: 'both' };
  }

  /**
   * The recording of a call whose `recording` callback never reached us (TW31's sweep), while the edge
   * still knows the call. Null: not uploaded yet, there is none, or the edge just failed to answer.
   */
  async getRecordingUrl(providerCallId: string): Promise<string | null> {
    const store = gossipRecordingStore(this.settings);
    if (!store || Date.now() < this.lookupsRestUntil) return null;
    let call: Call;
    try {
      call = await edgeClient(this.settings).calls.get(callIdOf(providerCallId), { timeoutMs: CONTROL_TIMEOUT_MS });
    } catch (err) {
      if (isGossipError(err) && err.code === 'not_found') return null;
      // The sweep asks one call at a time, other carriers' too: an edge that does not answer must not
      // cost it every call's timeout.
      this.lookupsRestUntil = Date.now() + LOOKUPS_REST_MS;
      throw err;
    }
    const { recording } = call;
    if (recording?.status !== 'uploaded' || !recording.bucket || !recording.key) return null;
    return gossipRecordingUrl({ bucket: recording.bucket, region: store.region, key: recording.key }, call.id, store);
  }

  /** Its callbacks are verified by their own route, over the raw body (`webhooks/gossip.ts`). */
  validateWebhookSignature(_rawBody: string, _signature: string): boolean {
    return false;
  }

  parseWebhookEvent(_rawBody: unknown, _headers: Record<string, string>): CallEvent {
    throw new Error('GosSIP callbacks are read by their own route');
  }

  // The stream URL goes in the dial, and the edge asks for no answer document.
  generateAnswerResponse(_callId: string, _streamUrl: string, _options?: AnswerResponseOptions): string {
    throw new Error('GosSIP has no answer document');
  }

  generateAnnouncementResponse(_params: AnnouncementResponseParams): string {
    throw new Error('GosSIP has no announcement document');
  }

  generateIvrResponse(_steps: IvrStepRenderParams[]): string {
    throw new Error('GosSIP has no IVR document');
  }
}

function callIdOf(providerCallId: string): string {
  if (!GOSSIP_CALL_ID.test(providerCallId)) throw new Error('GosSIP request refused: not a call id of the edge');
  return providerCallId;
}

/** A dial with nothing placed. Counted by cause (GS15), and with every carrier's refusals. */
function notSent(
  cause: GossipDialRefusalCause, reason: CarrierDialNotSentReason, detail: string, about?: CarrierDialNotSentAbout,
): CarrierDialNotSentError {
  trackGossipDialRefusal(cause);
  trackCarrierDialRefusal(GOSSIP_PROVIDER, 'not_sent');
  return new CarrierDialNotSentError(GOSSIP_PROVIDER, reason, detail, about);
}

/** The edge has locked us out for a wrong token: a set-up fault, whatever status it comes with. */
function lockedOut(err: GossipApiError): boolean {
  return err.details?.['reason'] === 'auth_failures';
}

/** The refusals that say the trunk, its carrier or the edge itself cannot take a dial just now. */
const BUSY_OR_AWAY: ReadonlySet<string> = new Set([
  'rate_limited', 'quota_exceeded', 'capacity_exceeded', 'draining', 'trunk_down', 'not_found', 'not_sent', 'internal_error',
]);

/** How long the dial's caller ID is held after this failure, or null when the failure is not of that kind. */
function holdFor(err: unknown): number | null {
  if (!isGossipError(err) || err.outcome === 'unknown' || lockedOut(err as GossipApiError)) return null;
  const code: string = err.code;
  if (!BUSY_OR_AWAY.has(code) && err.outcome !== 'not_sent' && err.retryAfterMs === undefined) return null;
  return Math.min(HOLD_CAP_MS, Math.max(HOLD_FLOOR_MS, err.retryAfterMs ?? HOLD_DEFAULT_MS));
}

/**
 * GS12: the far side refused the call before it rang, and the answer says how the call ended
 * (`busy`, a dead number, a trunk that is full). No callback follows, so the ending goes back with
 * the dial, whichever code it came with: an INVITE went out, so it is a call and not a dial to
 * send again. A fault of the trunk's own is told the same way as its `hangup` would tell it, with
 * `fault`. Null for any other failure.
 */
function refusedByTheFarSide(err: unknown): (InitiateCallResult & { settled: CarrierTerminalOutcome }) | null {
  if (!isGossipError(err) || err.outcome !== 'refused') return null;
  const api = err as GossipApiError;
  const { call_id: callId, call_status: status, call_reason: reason, q850 } = api.details ?? {};
  if (typeof callId !== 'string' || !GOSSIP_CALL_ID.test(callId) || typeof status !== 'string') return null;
  const ending = readGossipEnding({ status, reason, q850, sip_status: api.sipStatus, ended_by: 'remote', answered: false });
  return { providerCallId: callId, settled: classifyGossipEnding(ending, false) };
}

/** What a dial that placed no known call means (the table of docs/gossip.md §5). */
function dialError(err: unknown, holdMs: number | null): Error {
  if (!isGossipError(err) || err.outcome === 'unknown') {
    trackGossipDialRefusal('outcome_unknown');
    trackCarrierDialRefusal(GOSSIP_PROVIDER, 'outcome_unknown');
    return new CarrierDialOutcomeUnknownError(
      `GosSIP gave no clear answer to the dial${isGossipError(err) ? ` (${err.code})` : ''}; the call may have been placed`,
      { cause: err, carrierCallId: isGossipError(err) ? err.callId : undefined },
    );
  }
  const code: string = err.code;
  if (lockedOut(err as GossipApiError)) return notSent('edge_login', 'configuration', 'the edge refuses us after too many wrong tokens');
  switch (code) {
    // Back-pressure: the edge, the trunk or the trunk's carrier is full, or the edge is stopping.
    // Never tried again at once: the number is held, and the contact waits as long.
    case 'rate_limited':
    case 'quota_exceeded':
    case 'capacity_exceeded':
    case 'draining':
      trackGossipDialRefusal('busy');
      trackCarrierDialRefusal(GOSSIP_PROVIDER, 'rate_limited');
      // `rate_limited` alone is the trunk's answer; the others are limits of the edge's own.
      return new CarrierRateLimitedError(GOSSIP_PROVIDER, 'carrier', 0, holdMs ?? HOLD_DEFAULT_MS, code === 'rate_limited' ? 'trunk' : undefined);
    case 'trunk_down':
      return notSent('trunk_down', 'network', 'the trunk is down');
    case 'not_found':
      // The client's observer has asked for a sync.
      return notSent('trunk_missing', 'network', 'the edge does not have the trunk yet');
    case 'not_sent':
      return notSent('trunk_unreachable', 'network', 'the trunk did not answer the call request', 'trunk');
    // Ours to fix, and never `CarrierAuthRejectedError`: that would tell the tenant about an account of theirs.
    case 'unauthorized':
      return notSent('edge_login', 'configuration', 'the edge refused our token');
    case 'auth_rejected':
      return notSent('trunk_login', 'configuration', 'the trunk refused its login');
    case 'invalid_input':
      return (err as GossipInputError).field === 'to'
        ? notSent('bad_number', 'destination', 'the number is not a phone number with its country code')
        : notSent('policy', 'configuration', `the dial was not valid (${(err as GossipInputError).field})`);
    case 'internal_error':
      return notSent('edge_error', 'network', 'the edge failed before it placed the call');
    default:
      if ((err as Partial<GossipApiError>).details?.['problem'] === 'no_recording_bucket') {
        return notSent('no_recording_bucket', 'configuration', 'the edge has no recording bucket for us (GOSSIP_RECORDING_BUCKET is set here)');
      }
      if (err.outcome === 'not_sent') return notSent('edge_unreachable', 'network', `the edge could not be reached (${code})`);
      // What this trunk may dial or present, or where we may stream: never the contact's fault.
      return notSent('policy', 'configuration', `the edge refused the dial (${code}${policyDetail(err)})`, aboutTheNumber(err) ? 'number' : undefined);
  }
}

/** The trunk's policy refused the number dialled, which the next contact's may pass. */
function aboutTheNumber(err: unknown): boolean {
  const { code, details } = err as GossipApiError;
  return code === 'destination_not_allowed' || (details?.['field'] === 'to' && details['problem'] === 'number_not_dialable_on_trunk');
}

/** The edge's own word for what a refused field got wrong, when it is one of ours to read. */
function policyDetail(err: unknown): string {
  const problem = (err as Partial<GossipApiError>).details?.['problem'];
  return typeof problem === 'string' && /^[a-z_]{1,64}$/.test(problem) ? `: ${problem}` : '';
}
