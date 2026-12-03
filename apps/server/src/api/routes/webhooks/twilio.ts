// Twilio's callbacks for a bridge leg, under `/api/v1/webhooks/twilio` (docs/twilio.md §2.7):
//
//   POST /twilio/webrtc-answer/:callId     Url: we answer TwiML
//   POST /twilio/webrtc-status/:callId     StatusCallback
//   POST /twilio/webrtc-recording/:callId  recordingStatusCallback
//
// A STUB for now: it registers no route, and its handler refuses every callback (the answer
// with a hangup, the others 503, never a 200 for a post not processed). It exists so the
// shared wiring (`webhooks.routes.ts`, the media-worker forwarder in `cluster/media-cluster.ts`,
// the IPC message `carrier.twilio_callback` and its handler in `cluster/media-child.ts`) is in
// place with no Twilio registered. The real routes and checks (the purpose-bound webhook token,
// then `X-Twilio-Signature` from the account the call was placed on, TW9) replace this file's
// bodies; the exported names and shapes stay.
import type { FastifyInstance } from 'fastify';
import { createChildLogger } from '@magick-agency/observability';
import type { WebRtcBridgeManager } from '../../../core/webrtc-bridge-manager.js';

const log = createChildLogger({ component: 'twilio-webhooks' });

/** The three callbacks of a bridge leg. */
export type TwilioCallbackKind = 'answer' | 'status' | 'recording';

/** A Twilio callback after the route's parsing: plain data, so the process holding the call can run it. */
export interface TwilioCallbackInput {
  kind: TwilioCallbackKind;
  callId: string;
  /** The `token` query parameter. */
  token: string | undefined;
  /** The public URL Twilio called (`carrierCallbackUrl`: env base, route, call id, query): the signature's subject. */
  url: string;
  /** The form params, one string per key. */
  params: Record<string, string>;
  /** Only the signature header (`x-twilio-signature`, `TWILIO_SIGNATURE_HEADERS` in `cluster/ipc-protocol.ts`). */
  headers: Record<string, string | undefined>;
}

/** What Twilio is answered with: TwiML for the answer callback, a status body for the others. */
export interface TwilioCallbackAnswer {
  statusCode: number;
  contentType: 'text/xml' | 'application/json';
  body: string;
}

/**
 * With media workers: run a callback in the worker its URL's `w` names. Returns null to
 * handle it in this process instead (no hint). Unset in one process.
 */
export type TwilioCallbackForwarder = (
  input: TwilioCallbackInput & { hint: string | undefined },
) => Promise<TwilioCallbackAnswer | null>;

/** The answer callback's refusal: hang the call up. */
export const TWILIO_HANGUP_ANSWER: TwilioCallbackAnswer = {
  statusCode: 200,
  contentType: 'text/xml',
  body: '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>',
};
const UNAVAILABLE: TwilioCallbackAnswer = { statusCode: 503, contentType: 'application/json', body: '{"status":false}' };

/**
 * A callback that could not be processed: the answer callback hangs the call up, the others
 * are 503, never a 200 for a post that was not processed.
 */
export function twilioCallbackUnavailable(kind: TwilioCallbackKind): TwilioCallbackAnswer {
  return kind === 'answer' ? TWILIO_HANGUP_ANSWER : UNAVAILABLE;
}

/**
 * Handle one Twilio callback. STUB: no Twilio is registered, so nothing is verified or run and
 * every callback is refused as unavailable. Never throws.
 */
export async function handleTwilioCallback(
  _bridge: WebRtcBridgeManager,
  input: TwilioCallbackInput,
): Promise<TwilioCallbackAnswer> {
  log.warn({ callId: input.callId, kind: input.kind }, 'Twilio callback while Twilio is not registered — refusing');
  return twilioCallbackUnavailable(input.kind);
}

/**
 * Register Twilio's outbound callback routes. STUB: registers nothing (no route under
 * `/webhooks/twilio` exists until Twilio is registered).
 */
export function registerTwilioWebhookRoutes(
  _app: FastifyInstance,
  _opts: {
    webrtcBridge: WebRtcBridgeManager | null | undefined;
    /** The media-worker forwarder, read per request (set once the cluster starts); null in one process. */
    forwarder: () => TwilioCallbackForwarder | null;
    /** `TWILIO_WEBHOOK_BASE_URL`; read per request (tests set it). */
    webhookBaseUrl?: () => string;
  },
): void {
  // Nothing yet.
}
