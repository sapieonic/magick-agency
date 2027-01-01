// GosSIP's media stream (docs/gossip.md §7): JSON frames over the socket the edge opens when the
// call is answered, A-law 8 kHz both ways, 20 ms a frame. Unlike the other carriers' its media
// frames are flat (`{event:'media', payload}`), it opens the socket again when it drops, and it
// signs the upgrade request.
import { gossipRecordingDeletionRepository } from '@magick-agency/db/repositories/gossip-recording-deletion.repository';
import { MemoryNonceStore, verifyRequest } from '@magick-comms/gossip-sdk';
import type { CarrierLifecycle, CarrierMediaProtocol, CarrierModule, CarrierStartResult } from '../carrier-module.js';
import { getCallerIdHolds, HOLD_DEFAULT_MS, HOLD_UNKNOWN_DIAL_MS } from '../caller-id-hold.js';
import { carrierStreamUrl } from '../../core/bridge/carrier-urls.js';
import { voicelinkMedia } from '../voicelink/voicelink.media.js';
import { trackGossipDialRefusal, trackGossipSignatureRefusal } from '@magick-agency/observability/metrics/voice';
import { classifyGossipStop, readGossipEvent, trunkFaultCause } from './gossip.ending.js';
import { gossipCapabilities } from './gossip.capabilities.js';
import { GOSSIP_CALL_ID } from './gossip-ids.js';

const STREAM_ID = /^str_[0-9A-HJKMNP-TV-Z]{26}$/;

export const gossipMedia: CarrierMediaProtocol = {
  formatLabel: 'A-law 8kHz',
  negotiatesOnStart: true,
  // `parseStart` refuses any other format.
  wireFormat: 'alaw8',

  parseStart(frame: unknown): CarrierStartResult {
    const start = (frame && typeof frame === 'object' ? frame : {}) as Record<string, unknown>;
    const fmt = (start['media_format'] ?? {}) as Record<string, unknown>;
    const encoding = String(fmt['encoding'] ?? '').toLowerCase();
    const rate = String(fmt['sample_rate'] ?? '');
    if (encoding !== 'audio/x-alaw' || rate !== '8000' || (fmt['channels'] ?? 1) !== 1) return { ok: false, encoding, rate };
    const callId = start['call_id'];
    const streamId = start['stream_id'];
    // A reconnect is told from the call's own socket by the call id, so one without it is no start.
    if (typeof callId !== 'string' || !GOSSIP_CALL_ID.test(callId) || typeof streamId !== 'string' || !STREAM_ID.test(streamId)) {
      return { ok: false, encoding, rate, reason: 'stream_id' };
    }
    return { ok: true, carrierCallId: callId, streamId };
  },

  // The same wire audio as VoiceLink's: raw A-law, 8 kHz.
  createCodec: () => voicelinkMedia.createCodec(),
  encodeClip: (pcm16, sampleRate) => voicelinkMedia.encodeClip(pcm16, sampleRate),

  // Exactly these two fields: the edge drops a frame with any other.
  frameOutbound: (payloadBase64) => ({ event: 'media', payload: payloadBase64 }),

  readInbound(frame) {
    const payload = (frame as { payload?: unknown } | null)?.payload;
    return typeof payload === 'string' ? payload : null;
  },

  reconnectWindowMs: (telephony) => telephony.gossip.reconnectWindowMs,
};

export const gossipLifecycle: CarrierLifecycle = {
  readEvent: readGossipEvent,
  // The adapter has classified it already, by the callback's own table.
  classifyEndedState: (state) => state.ended ?? null,
  classifyStop: classifyGossipStop,
  noteFault: (outcome, fault, callerId) => {
    if (fault !== 'edge') trackGossipDialRefusal(trunkFaultCause(outcome));
    if (fault === 'busy') void getCallerIdHolds().hold('gossip', callerId, HOLD_DEFAULT_MS);
  },
  noteUnknownDial: (callerId) => { void getCallerIdHolds().hold('gossip', callerId, HOLD_UNKNOWN_DIAL_MS); },
};

/**
 * The nonces of the media upgrades this process completed (GS13). In memory on purpose: a call's
 * sockets always come to the process that holds it, so a replay meets the nonce it repeats, and
 * a Redis that is away cannot refuse a call its only first socket.
 */
let upgradeNonces = new MemoryNonceStore();

/** Tests only: forget the upgrades seen. */
export function resetGossipUpgradeNoncesForTests(): void {
  upgradeNonces = new MemoryNonceStore();
}

export const gossipCarrier: CarrierModule = {
  name: 'gossip',
  media: gossipMedia,
  // `DELETE` of the call ends it, ringing or answered.
  answeredHangup: 'rest',
  // A first try the edge does not answer takes as long; the adapter's next ones go on behind.
  hangupWaitMs: 2_000,
  mediaUrlInDialRequest: true,
  streamTokenIn: 'query',
  cancelsRinging: gossipCapabilities.cancelsRinging,
  namedMeansPlaced: true,
  tellsUnheardAnswers: true,
  asksBeforeSurplusCancel: true,
  // The edge gives a callback up after some minutes, and our server may be away for longer: ask it
  // for the recording then (GS11).
  recoversMissingRecordings: true,
  recordingsMayComeLate: true,
  discardUnkeptRecording: (callId, recordingUrl) => gossipRecordingDeletionRepository.claimOrphan(callId, recordingUrl),
  lifecycle: gossipLifecycle,

  mediaUpgrade: {
    claims: (headers) => headers['x-gossip-signature'] !== undefined,
    async verify({ callId, query, headers }, telephony) {
      const { consumer, callbackSecrets, webhookBaseUrl } = telephony.gossip;
      if (webhookBaseUrl === '' || callbackSecrets.length === 0) return { ok: false, reason: 'not_configured', httpStatus: 401 };
      const result = await verifyRequest({
        method: 'GET', url: carrierStreamUrl(webhookBaseUrl, callId, query), headers, consumer, secrets: callbackSecrets, nonceStore: upgradeNonces,
      });
      if (!result.ok) trackGossipSignatureRefusal('upgrade', result.reason);
      return result.ok ? { ok: true } : { ok: false, reason: result.reason, httpStatus: result.httpStatus };
    },
  },
};
