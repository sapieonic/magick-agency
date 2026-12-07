// Twilio's Media Streams protocol (docs/twilio.md §2.4). Twilio opens the socket to the URL our
// answer TwiML names (`<Connect><Stream url>`, bidirectional, the token in the PATH: Twilio drops
// a stream URL's query string, TW8), sends `connected` (ignored), then `start` (the format and
// the ids), then `{event:'media', media:{payload}}` frames and finally `stop`; `mark` and `dtmf`
// are ignored by the bridge. Audio to Twilio goes as `{event:'media', streamSid, media:{payload}}`.
// G.711 μ-law 8 kHz both ways, as Plivo's: the codec, the clips and the listen tap are reused.
import type { CarrierLifecycle, CarrierMediaProtocol, CarrierModule, CarrierStartResult } from '../carrier-module.js';
import type { CallEvent, ProviderCallStatus } from '../types.js';
import { MulawTranscoder } from '../../utils/audio-fir.js';
import { pcmToMulaw } from '../../utils/audio.js';
import { twilioCapabilities } from './twilio.capabilities.js';
import { TWILIO_STREAM_SID } from './twilio-ids.js';
import { classifyTwilioOutcome, normalizeTwilioCallback, twilioCallbackFromEvent, TWILIO_TERMINAL_STATUSES } from './twilio.webhook.js';

/** The encoding `start.mediaFormat` must name. */
export const TWILIO_STREAM_ENCODING = 'audio/x-mulaw';
export const TWILIO_STREAM_SAMPLE_RATE = 8000;

const nonEmpty = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

export const twilioMedia: CarrierMediaProtocol = {
  formatLabel: 'μ-law 8kHz',
  negotiatesOnStart: true,
  wireFormat: 'mulaw8',

  parseStart(frame: unknown): CarrierStartResult {
    const data = (frame ?? {}) as Record<string, any>;
    const start = (data.start ?? {}) as Record<string, any>;
    const fmt = (start.mediaFormat ?? {}) as Record<string, any>;
    const encoding = String(fmt.encoding ?? '').toLowerCase();
    // A number on the wire: compared as text.
    const rate = String(fmt.sampleRate ?? '');
    if (encoding !== TWILIO_STREAM_ENCODING || rate !== String(TWILIO_STREAM_SAMPLE_RATE)) {
      return { ok: false, encoding, rate };
    }
    // Every frame we send names this id, so it must be a Stream SID: a start without one, or with
    // anything else, is refused as a bad format is (the bridge ends the call).
    const streamId = nonEmpty(start.streamSid) ?? nonEmpty(data.streamSid);
    if (streamId === null || !TWILIO_STREAM_SID.test(streamId)) return { ok: false, encoding, rate, reason: 'stream_id' };
    return { ok: true, carrierCallId: nonEmpty(start.callSid), streamId };
  },

  createCodec() {
    const t = new MulawTranscoder();
    return {
      carrierToPcm16k: (mulaw: Buffer) => t.mulawToPcm16k(mulaw),
      pcm16kToCarrier: (pcm: Buffer) => t.pcm16kToMulaw(pcm),
    };
  },

  /**
   * Twilio takes a media frame only with the stream's `streamSid`. The bridge relays nothing
   * before a valid `start` (`negotiatesOnStart`), which names it; with no stream id yet nothing
   * is sent (null).
   */
  frameOutbound(payloadBase64: string, streamId: string | null) {
    return streamId ? { event: 'media', streamSid: streamId, media: { payload: payloadBase64 } } : null;
  },

  encodeClip(pcm16: Buffer, sampleRate: number) {
    const mulaw = pcmToMulaw(pcm16, sampleRate);
    return mulaw.length > 0 ? { buffer: mulaw, byteRate: TWILIO_STREAM_SAMPLE_RATE } : null;
  },
};

/** Twilio's events (`twilioCallEvent`), read for the bridge. */
export const twilioLifecycle: CarrierLifecycle = {
  readEvent(event: CallEvent) {
    const n = twilioCallbackFromEvent(event);
    return {
      carrierCallId: n.callSid,
      wasAnswered: n.wasAnswered,
      ...(n.machine ? { answeredByMachine: true } : {}),
      classify: (answered: boolean) => classifyTwilioOutcome({ ...n, wasAnswered: answered }),
    };
  },
  /**
   * The call resource's `status` and `duration` (`TwilioAdapter.getCallStatus`) are what a
   * terminal status callback carries as `CallStatus` and `CallDuration`, so they are classified
   * as that callback is, with no answer seen here (the ring deadline runs only for a call with no
   * answer anchor): a `completed` with no duration is `failed` (picked up, never put through
   * here), not `no_answer`; one with a duration is `completed`; `canceled` is `canceled`. A
   * state that is not terminal (`queued`, `ringing`, `in-progress`, anything undocumented) is
   * null: the bridge ends the call and hangs it up.
   */
  classifyEndedState(state: ProviderCallStatus) {
    const status = typeof state.status === 'string' ? state.status.trim().toLowerCase() : '';
    if (!TWILIO_TERMINAL_STATUSES.has(status)) return null;
    const duration = state.duration;
    const params: Record<string, string> = { CallStatus: status };
    if (typeof duration === 'number' && Number.isInteger(duration) && duration >= 0) params['CallDuration'] = String(duration);
    return classifyTwilioOutcome(normalizeTwilioCallback('status', params));
  },
};

export const twilioCarrier: CarrierModule = {
  name: 'twilio',
  media: twilioMedia,
  // `POST …/Calls/{sid}.json` with `Status=completed` hangs the call up; teardown finalises at once.
  answeredHangup: 'rest',
  // The stream URL goes in the answer TwiML Twilio fetches on answer, not in the dial.
  mediaUrlInDialRequest: false,
  // Twilio drops the stream URL's query string: the token and the worker hint go in the path (TW8).
  streamTokenIn: 'path',
  cancelsRinging: twilioCapabilities.cancelsRinging,
  lifecycle: twilioLifecycle,
  // A recording callback can still never arrive (its retries spent, or never sent): ask for a
  // missing one (TW31).
  recoversMissingRecordings: true,
  // An inbound call's TwiML cannot bound its length: the adapter's `limitCallDuration` does, at the bind.
  limitsInboundCallDuration: true,
};
