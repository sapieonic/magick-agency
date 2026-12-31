// GosSIP's callbacks, under `/api/v1/webhooks/gossip` (registered by `webhooks.routes.ts`;
// docs/gossip.md §6):
//
//   POST /gossip/webrtc-status/:callId  a call's `ringing`, `answer` and `hangup`
//   POST /gossip/events                 the account's own URL at the edge: `edge-started`, and a
//                                       `hangup` that has no URL of its call's (after an edge restart)
//
// Nothing is trusted unsigned (GS13). In this order: the signature over the raw body and the exact
// public URL (rebuilt from env by the function that built it at the dial, never from a Host
// header), its nonce once, the event's id once, and the call's token in the process that holds the
// call. The signature is checked in the process that received the request; with media workers the
// body then goes to the worker its URL's `w` names (IPC `carrier.gossip_callback`).
//
// The edge sends a callback answered 5xx again, signed afresh with the same event id, and never one
// answered 4xx. So a fault (Redis, the database, a worker that did not answer) is a 503 with the
// event id given back, and a refusal is a 4xx. While the edge is not configured the routes are 404.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  CallbackFormatError,
  handleOnce,
  parseCallback,
  verifyRequest,
  type ParsedCallback,
} from '@magick-comms/gossip-sdk';
import { createChildLogger } from '@magick-agency/observability';
import { trackGossipSignatureRefusal } from '@magick-agency/observability/metrics/voice';
import type { AppConfig } from '../../../config/index.js';
import type { WebRtcBridgeManager } from '../../../core/webrtc-bridge-manager.js';
import { carrierCallbackUrl } from '../../../core/bridge/carrier-urls.js';
import { GOSSIP_PROVIDER, gossipConfigured, type GossipCallbackStores } from '../../../telephony/gossip/gossip-edge.js';
import { getGossipSync } from '../../../telephony/gossip/gossip-sync-seam.js';
import { gossipCallEvent } from '../../../telephony/gossip/gossip.ending.js';
import { normalizeWebhookBase } from '../../../utils/webhook-base.js';

const log = createChildLogger({ component: 'gossip-webhooks' });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Far above the largest callback the edge sends (a few hundred bytes). */
export const GOSSIP_CALLBACK_MAX_BYTES = 64 * 1024;

type GossipSettings = AppConfig['telephony']['gossip'];

/** A verified callback of a call: plain data, so the process holding the call can run it. */
export interface GossipCallbackInput {
  callId: string;
  /** The call's webhook token off its URL; null for one that came to `/events`, whose URL has none. */
  token: string | null;
  /** The body as received, already verified. */
  body: string;
}

export interface GossipCallbackAnswer {
  statusCode: number;
  body: { status: boolean };
}

/**
 * With media workers: run a call's callback in the worker that holds it: the one its URL's `w`
 * names, else the one holding a slot for the call. Null: handle it here. Unset in one process.
 */
export type GossipCallbackForwarder = (
  input: GossipCallbackInput & { hint: string | undefined },
) => Promise<GossipCallbackAnswer | null>;

const answer = (statusCode: number): GossipCallbackAnswer => ({ statusCode, body: { status: statusCode < 300 } });
export const GOSSIP_CALLBACK_UNAVAILABLE = answer(503);

/**
 * Run one verified callback on the bridge: the call token (GS13), then the event. Never throws: a
 * fault is a 503, which gives the event id back.
 */
export async function handleGossipCallback(
  bridge: WebRtcBridgeManager,
  { callId, token, body }: GossipCallbackInput,
): Promise<GossipCallbackAnswer> {
  try {
    // One off `/events` has no token to check: its signature is all it can carry.
    if (token !== null && !await bridge.verifyWsToken(callId, token, 'webhook')) {
      log.warn({ callId }, 'GosSIP callback with an invalid call token, refusing');
      return answer(403);
    }
    const event = gossipCallEvent(parseCallback(body), callId);
    if (event) await bridge.handleCarrierStatus(callId, event, GOSSIP_PROVIDER);
    return answer(200);
  } catch (err) {
    log.error({ err, callId }, 'GosSIP callback failed');
    return GOSSIP_CALLBACK_UNAVAILABLE;
  }
}

/** A callback the handler refused or could not run: thrown inside `handleOnce`, so the event id is given back. */
class NotHandled extends Error {
  constructor(readonly result: GossipCallbackAnswer) {
    super(`callback answered ${result.statusCode}`);
  }
}

export interface GossipWebhookOptions {
  webrtcBridge: WebRtcBridgeManager | null | undefined;
  /** The media-worker forwarder, read per request (set once the cluster starts); null in one process. */
  forwarder: () => GossipCallbackForwarder | null;
  /** Tell the media workers that the edge restarted; nothing to do in one process. */
  announceRestart: () => void;
  /** `config.telephony.gossip`; read per request (tests set it). */
  settings: () => GossipSettings;
  /** The shared nonce and event stores, made on first use and closed with the app. */
  createStores: () => GossipCallbackStores;
}

type CallbackRequest = FastifyRequest<{ Params: { callId?: string }; Querystring: { token?: string; w?: string } }>;

export async function registerGossipWebhookRoutes(app: FastifyInstance, opts: GossipWebhookOptions): Promise<void> {
  let stores: GossipCallbackStores | null = null;
  app.addHook('onClose', async () => { await stores?.close(); });

  /** Verify, parse, tell the trunk sync, and hand a call's event on once. */
  const handle = async (request: CallbackRequest, signedUrl: (settings: GossipSettings, query: string) => string, urlCallId: string | null): Promise<GossipCallbackAnswer> => {
    const settings = opts.settings();
    if (!gossipConfigured({ gossip: settings }) || settings.callbackSecrets.length === 0) return answer(404);
    if (urlCallId !== null && !UUID.test(urlCallId)) return answer(404);
    const bridge = opts.webrtcBridge;
    if (!bridge) return GOSSIP_CALLBACK_UNAVAILABLE;
    const raw = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
    const queryAt = request.url.indexOf('?');
    stores ??= opts.createStores();
    const check = await verifyRequest({
      method: 'POST',
      url: signedUrl(settings, queryAt < 0 ? '' : request.url.slice(queryAt)),
      headers: request.headers,
      rawBody: raw,
      consumer: settings.consumer,
      secrets: settings.callbackSecrets,
      nonceStore: stores.nonces,
    });
    if (!check.ok) {
      trackGossipSignatureRefusal('callback', check.reason);
      log.warn({ callId: urlCallId, reason: check.reason }, 'GosSIP callback that does not verify, refusing');
      return answer(check.httpStatus);
    }

    let event: ParsedCallback;
    try {
      event = parseCallback(raw);
    } catch (err) {
      if (!(err instanceof CallbackFormatError)) throw err;
      log.error({ err, callId: urlCallId }, 'GosSIP callback that does not read as one');
      return answer(400);
    }
    // An event a newer edge sends that this version has no use for.
    if (event.event === 'unknown') return answer(200);
    // The calls the edge was on are gone, and a ringing one gets no callback: each process asks
    // about its own (docs/gossip.md §5). Not waited for, and harmless when the event is repeated.
    if (event.event === 'edge-started') {
      void bridge.endCallsLostByCarrier(GOSSIP_PROVIDER);
      opts.announceRestart();
    }
    // Not claimed: the sync only looks at the edge, so a repeat does no harm. One no running sync
    // took (it is starting or stopping) is a 503, and the edge delivers it again. The answer is read
    // for this event alone: the sync gives false for every other.
    if (event.event === 'edge-started') return getGossipSync()?.handleCallback(event) ? answer(200) : GOSSIP_CALLBACK_UNAVAILABLE;

    const clientRef = 'client_ref' in event && typeof event.client_ref === 'string' ? event.client_ref : null;
    if (urlCallId !== null && clientRef !== urlCallId) {
      log.warn({ callId: urlCallId }, 'GosSIP callback whose body names another call than its URL, refusing');
      return answer(403);
    }
    // On `/events` a call is known by our reference alone, and only its end is of use: whatever came
    // before it went to the call's own URL.
    const callId = urlCallId ?? (clientRef !== null && UUID.test(clientRef) && event.event === 'hangup' ? clientRef : null);
    if (callId === null) return answer(200);

    const input: GossipCallbackInput = {
      callId,
      token: urlCallId === null ? null : (typeof request.query.token === 'string' ? request.query.token : ''),
      body: raw.toString('utf8'),
    };
    const hint = typeof request.query.w === 'string' ? request.query.w : undefined;
    const once = await handleOnce(event.event_id, async () => {
      const forwarded = await opts.forwarder()?.({ ...input, hint }) ?? null;
      const result = forwarded ?? await handleGossipCallback(bridge, input);
      if (result.statusCode >= 300) throw new NotHandled(result);
    }, { store: stores.events });
    // `busy`: the same event is being handled now; the edge must ask again in case that one fails.
    return once === 'busy' ? GOSSIP_CALLBACK_UNAVAILABLE : answer(200);
  };

  const route = (
    path: string,
    signedUrl: (settings: GossipSettings, callId: string, query: string) => string,
  ): void => {
    app.post(path, { bodyLimit: GOSSIP_CALLBACK_MAX_BYTES }, async (request: CallbackRequest, reply: FastifyReply) => {
      const callId = request.params.callId ?? null;
      let result: GossipCallbackAnswer;
      try {
        result = await handle(request, (settings, query) => signedUrl(settings, callId ?? '', query), callId);
      } catch (err) {
        if (err instanceof NotHandled) result = err.result;
        else {
          log.error({ err, callId }, 'GosSIP callback failed');
          result = GOSSIP_CALLBACK_UNAVAILABLE;
        }
      }
      return reply.code(result.statusCode).send(result.body);
    });
  };

  // The signature covers the bytes, so the body is kept as they came: parsed JSON does not
  // serialise back to them. Scoped to this plugin.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: GOSSIP_CALLBACK_MAX_BYTES }, (_req, body, done) => done(null, body));

  route('/gossip/webrtc-status/:callId', (s, callId, query) => carrierCallbackUrl(s.webhookBaseUrl, 'webrtc-status', callId, query));
  route('/gossip/events', (s, _callId, query) => `${normalizeWebhookBase(s.webhookBaseUrl)}/events${query}`);
}
