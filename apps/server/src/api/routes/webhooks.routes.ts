// Carrier webhooks, under `/api/v1/webhooks`: the plugin-scoped form-urlencoded
// content-type parser, VoiceLink's `POST /voicelink/webrtc-status/:callId` (VoiceLink
// posts every lifecycle event of a bridge leg there, token-gated by the purpose-bound
// webhook token), Plivo's answer, status and recording callbacks
// (`webhooks/plivo.ts`, token-gated and signature-checked), and Plivo's inbound answer, hangup
// and fallback callbacks (`webhooks/plivo-inbound.ts`, docs/inbound.md §3.1). Twilio's outbound
// and inbound callbacks are wired here too (`webhooks/twilio.ts`, `webhooks/twilio-inbound.ts`,
// docs/twilio.md §2.7, §2.10): the outbound answer, status and recording callbacks of a bridge
// leg, and the inbound answer, status and fallback callbacks. GosSIP's are signed JSON read raw, in
// a scope of their own (`webhooks/gossip.ts`, docs/gossip.md §6).
import querystring from 'node:querystring';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { createChildLogger } from '@magick-agency/observability';
import { parseVoicelinkWebhook } from '../../telephony/voicelink/voicelink.webhook.js';
import type { VoicelinkWebhookBody } from '../../telephony/voicelink/voicelink.types.js';
import type { WebRtcBridgeManager } from '../../core/webrtc-bridge-manager.js';
import { registerPlivoWebhookRoutes, type PlivoCallbackForwarder } from './webhooks/plivo.js';
import { registerPlivoInboundWebhookRoutes } from './webhooks/plivo-inbound.js';
import { registerTwilioWebhookRoutes, type TwilioCallbackForwarder } from './webhooks/twilio.js';
import { registerTwilioInboundWebhookRoutes } from './webhooks/twilio-inbound.js';
import { registerGossipWebhookRoutes, type GossipCallbackForwarder, type GossipWebhookOptions } from './webhooks/gossip.js';
import { createGossipCallbackStores } from '../../telephony/gossip/gossip-edge.js';
import { config } from '../../config/index.js';

const log = createChildLogger({ component: 'webhooks-routes' });

/**
 * With media workers (`docs/scaling.md` §3.2): run a status post in the worker its URL's
 * `w` names, where the call (and the Q6 memo of its token) lives. Returns null to handle
 * it here instead (no hint, or the worker is gone: the late-terminal path). Unset in one
 * process.
 */
export type VoicelinkWebhookForwarder = (input: {
  callId: string;
  token: string | undefined;
  hint: string | undefined;
  body: unknown;
}) => Promise<VoicelinkWebhookAnswer | null>;

let webhookForwarder: VoicelinkWebhookForwarder | null = null;

export function setVoicelinkWebhookForwarder(forwarder: VoicelinkWebhookForwarder | null): void {
  webhookForwarder = forwarder;
}

/** The same for Plivo's callbacks (`webhooks/plivo.ts`): a hinted one runs in its worker. */
let plivoForwarder: PlivoCallbackForwarder | null = null;

export function setPlivoCallbackForwarder(forwarder: PlivoCallbackForwarder | null): void {
  plivoForwarder = forwarder;
}

/** The same for Twilio's callbacks (`webhooks/twilio.ts`): a hinted one runs in its worker. */
let twilioForwarder: TwilioCallbackForwarder | null = null;

export function setTwilioCallbackForwarder(forwarder: TwilioCallbackForwarder | null): void {
  twilioForwarder = forwarder;
}

/** The same for GosSIP's callbacks (`webhooks/gossip.ts`), verified here and run in the call's worker. */
let gossipForwarder: GossipCallbackForwarder | null = null;

export function setGossipCallbackForwarder(forwarder: GossipCallbackForwarder | null): void {
  gossipForwarder = forwarder;
}

/** With media workers: tells them the edge restarted, for the calls they hold. Unset in one process. */
let gossipRestartAnnouncer: (() => void) | null = null;

export function setGossipRestartAnnouncer(announce: (() => void) | null): void {
  gossipRestartAnnouncer = announce;
}

export async function webhooksRoutes(
  app: FastifyInstance,
  opts: {
    webrtcBridge?: WebRtcBridgeManager | null;
    /** Tests only: the edge's account and the callback stores, else env's and Redis's. */
    gossip?: Partial<Pick<GossipWebhookOptions, 'settings' | 'createStores'>>;
  },
): Promise<void> {
  const { webrtcBridge } = opts;

  // Carrier webhooks can arrive as application/x-www-form-urlencoded. Register a
  // content-type parser scoped to this plugin so Fastify can parse them.
  //
  // The undecoded string is stashed on the request as `rawBody` as well as
  // parsed, for a signature check over the exact bytes: `querystring.parse` +
  // `stringify` does not round-trip byte-for-byte (parameter order, `+` vs
  // `%20`, and the array-on-repeated-key collapse all move), so a check over a
  // re-serialised body would fail every valid request. Nothing reads `rawBody`
  // today: Plivo's signature is over the URL and the parsed params, not the bytes.
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string' },
    (req, body, done) => {
      (req as FastifyRequest & { rawBody?: string }).rawBody = body as string;
      done(null, querystring.parse(body as string));
    },
  );

  // ─── VoiceLink WebRTC human-bridge webhook ───────────────────────────────
  // VoiceLink has no answer XML — the PSTN leg connects to the pstn-stream WS
  // (URL baked into the add_lead dial request), so lifecycle arrives only here.
  // Owned by the WebRtcBridgeManager. Terminal events also carry the
  // carrier-managed recording URL, which the bridge persists for playback and
  // optional post-call analysis.
  // POST /api/v1/webhooks/voicelink/webrtc-status/:callId?token=<webhook token>
  app.post('/voicelink/webrtc-status/:callId', async (
    request: FastifyRequest<{ Params: { callId: string }; Querystring: { token?: string; w?: string } }>,
    reply: FastifyReply,
  ) => {
    const { callId } = request.params;
    if (!webrtcBridge) return reply.send({ status: true });
    const forwarded = webhookForwarder
      ? await webhookForwarder({ callId, token: request.query?.token, hint: request.query?.w, body: request.body })
      : null;
    const answer = forwarded ?? await handleVoicelinkStatusWebhook(webrtcBridge, callId, request.query?.token, request.body);
    return reply.code(answer.statusCode).send(answer.body);
  });

  // ─── Plivo (tenants' own accounts) ───────────────────────────────────────
  // POST /api/v1/webhooks/plivo/webrtc-{answer,status,recording}/:callId?token=<webhook token>
  // With media workers a hinted callback runs in its worker (`setPlivoCallbackForwarder`).
  registerPlivoWebhookRoutes(app, { webrtcBridge, forwarder: () => plivoForwarder });

  // ─── Plivo inbound (calls customers place to a tenant's linked numbers) ──
  // POST /api/v1/webhooks/plivo/inbound-{answer,status}/:credentialId?token=<purpose token>
  // POST /api/v1/webhooks/plivo/inbound-fallback (fixed XML). docs/inbound.md §3.1.
  registerPlivoInboundWebhookRoutes(app, { webrtcBridge });

  // ─── Twilio (the service's account and tenants' own; docs/twilio.md) ─────
  // POST /api/v1/webhooks/twilio/webrtc-{answer,status,recording}/:callId?token=<webhook token>
  // (docs/twilio.md §2.7), and POST /api/v1/webhooks/twilio/inbound-{answer,status}/:credentialId?token=
  // and /twilio/inbound-fallback (TwiML). docs/twilio.md §2.10.
  registerTwilioWebhookRoutes(app, { webrtcBridge, forwarder: () => twilioForwarder });
  registerTwilioInboundWebhookRoutes(app, { webrtcBridge });

  // ─── GosSIP (our own SIP edge; docs/gossip.md §6) ────────────────────────
  // POST /api/v1/webhooks/gossip/webrtc-status/:callId?token=<webhook token> and /gossip/events.
  // A scope of its own: its JSON bodies are kept as the bytes the edge signed.
  await app.register(registerGossipWebhookRoutes, {
    webrtcBridge,
    forwarder: () => gossipForwarder,
    announceRestart: () => gossipRestartAnnouncer?.(),
    settings: () => config.telephony.gossip,
    createStores: () => createGossipCallbackStores(config.redis.url, config.redis.keyPrefix),
    ...opts.gossip,
  });
}

/** What the status webhook answers: the HTTP status and body the carrier gets. */
export interface VoicelinkWebhookAnswer {
  statusCode: number;
  body: { status: boolean };
}

/**
 * The VoiceLink status webhook, after the route's parsing: verify the purpose-bound
 * webhook token, decode the event, hand it to the bridge. A function of plain data so the
 * process that owns the call can run it when the request arrived elsewhere
 * (`docs/scaling.md` §3.2); the route calls it directly.
 *
 * Verify the purpose-bound webhook token so forged lifecycle events (which drive
 * status/settlement/concurrency release) can't be posted with just a leaked call id.
 * Q6 (Manas, 2026-10-09): a missing token while Redis answers is refused 403; Redis
 * unavailable (absent or erroring), or the token's SET failed at mint, accepts. The token
 * outlives the call by 2h for the carrier's late terminal post.
 */
export async function handleVoicelinkStatusWebhook(
  webrtcBridge: WebRtcBridgeManager,
  callId: string,
  token: string | undefined,
  rawBody: unknown,
): Promise<VoicelinkWebhookAnswer> {
  const tokenOk = await webrtcBridge.verifyWsToken(callId, token, 'webhook');
  if (!tokenOk) {
    log.warn({ callId }, 'VoiceLink WebRTC webhook with invalid token — rejecting');
    return { statusCode: 403, body: { status: false } };
  }

  const body = (rawBody || {}) as VoicelinkWebhookBody;
  const event = parseVoicelinkWebhook(body, callId);
  // The carrier's own cause and SIP code, so what VoiceLink sent for a Busy or No answer call is
  // in the log (0102 keeps it on the row too): the event's metadata already holds them
  // normalised, so the body is not read again. Causes only: never the numbers on the call.
  const m = event?.metadata ?? {};
  const bounded = (v: unknown, max: number): string => String(v ?? '').slice(0, max);
  log.info(
    {
      callId, event: body.event, eventType: event?.eventType,
      callStatus: bounded(m['rawCallStatus'], 100), hangupCause: bounded(m['hangupCause'], 200),
      hangupReason: bounded(m['hangupReason'], 200), sipStatus: bounded(m['sipStatus'], 10),
    },
    'VoiceLink WebRTC status webhook received',
  );
  // parseVoicelinkWebhook returns null for informational events (call.initiated).
  if (event) {
    await webrtcBridge.handleVoicelinkStatus(callId, event);
  }
  return { statusCode: 200, body: { status: true } };
}
