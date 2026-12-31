// The PSTN media leg `GET /:id/pstn-stream`: the carrier connects to it with the
// purpose-bound provider token, which `attachPstnLegVerified` checks (VoiceLink from the URL
// in its dial request, Plivo from the URL in our answer XML). There is no
// browser leg route — every agency browser leg is a borrowed station socket bound
// in-process — and no call control API. `bridge` may be null when the app is
// built without storage (route-table tests); a connect then is refused by
// closing the socket.
//
// A carrier whose stream URL carries its token in the PATH (`CarrierModule.streamTokenIn:
// 'path'`, docs/twilio.md TW8: a carrier that drops the stream URL's query string) connects to
// `GET /:id/pstn-stream/:token`, or `GET /:id/pstn-stream/:token/:w` with a media worker's
// hint. Both run the same handler as the query form: only where the token and the hint are
// read differs (`core/bridge/carrier-urls.ts` builds both forms).
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type WebSocket from 'ws';
import type { WebRtcBridgeManager } from '../../core/webrtc-bridge-manager.js';
import { trackWebsocketConnection } from '@magick-agency/observability/metrics/voice';
import { createChildLogger } from '@magick-agency/observability';
import { letThroughWhenLimiterIsDown } from '../middleware/rate-limit.middleware.js';
import { signsMediaUpgrade } from '../../telephony/carrier-modules.js';
import { gossipConfigured } from '../../telephony/gossip/gossip-edge.js';
import { config } from '../../config/index.js';

const log = createChildLogger({ component: 'webrtc-call-routes' });

/** The PSTN media leg's route URLs under `/api/v1/webrtc-call`: the query form, then the two path forms (TW8). */
export const PSTN_STREAM_ROUTES = {
  query: '/:id/pstn-stream',
  path: '/:id/pstn-stream/:token',
  pathWithHint: '/:id/pstn-stream/:token/:w',
} as const;

/**
 * WebRTC human calling routes (browser→PSTN bridge).
 *
 * The PSTN media-stream WebSocket leg is registered unauthenticated at the plugin
 * root (guarded by its purpose-bound provider token).
 */
export async function webrtcCallRoutes(
  app: FastifyInstance,
  opts: { bridge: WebRtcBridgeManager | null },
): Promise<void> {
  const { bridge } = opts;

  // ─── Media-stream WebSocket legs (no header auth) ──────────────────────────

  // PSTN leg — the provider connects here: VoiceLink to the URL we baked into its
  // add_lead request, Plivo to the one our answer XML names. Either carries a
  // purpose-bound `token` — verify it so a leaked call id alone can't hijack the
  // provider socket.
  const attach = (socket: WebSocket, id: string, token: string | undefined, verified = false): void => {
    log.info({ callId: id }, 'WebRTC PSTN leg WebSocket connected');
    trackWebsocketConnection('webrtc_pstn', 1);
    socket.on('close', () => trackWebsocketConnection('webrtc_pstn', -1));
    if (!bridge) {
      try { socket.close(); } catch { /* ignore */ }
      return;
    }
    if (verified) {
      bridge.attachPstnLeg(id, socket);
      return;
    }
    bridge.attachPstnLegVerified(id, socket, token).catch((err) => {
      log.error({ err, callId: id }, 'Error attaching PSTN leg');
      try { socket.close(); } catch { /* ignore */ }
    });
  };

  // A carrier that signs its upgrade request is checked here, before the 101, and refused with an
  // HTTP answer (docs/gossip.md GS13). Only where the upgrade is completed: the primary of a media
  // worker cluster hands it over unread (`cluster/ws-handoff.plugin.ts` drops this hook), or the
  // request's nonce would count as used by the time the worker checked it.
  const verifiedUpgrades = new WeakSet<FastifyRequest>();
  const checkSignedUpgrade = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    // A plain GET is the route's own 404.
    if (!bridge || request.headers.upgrade?.toLowerCase() !== 'websocket') return;
    const { id } = request.params as { id: string };
    const { token } = request.query as { token?: string };
    const url = request.raw.url ?? '';
    const queryAt = url.indexOf('?');
    const check = await bridge.checkPstnUpgrade(id, {
      token, query: queryAt < 0 ? '' : url.slice(queryAt), headers: request.headers,
    });
    if (check === 'verified') verifiedUpgrades.add(request);
    else if (check !== 'unsigned') {
      log.warn({ callId: id, reason: check.reason, status: check.refuse }, 'Refused a signed carrier media upgrade');
      return reply.code(check.refuse).send();
    }
  };

  letThroughWhenLimiterIsDown(app);

  // The query form (`?token=…[&w=…]`). With media workers, the primary hands this upgrade to the
  // slot its URL's `w` query names (`docs/scaling.md` §2.5); in one process it is unused.
  // `limiterDown`: with the limiter's Redis away, and GosSIP configured, an upgrade it signed goes on to the checks
  // above, which hold without Redis. A 500 would end its live call, since a first socket that is
  // refused is not tried again (docs/gossip.md GS13). Every other carrier's upgrade is answered as
  // before, and all of them share one `carrier_media` count: no `rateLimit` option here.
  app.get<{ Params: { id: string }; Querystring: { token?: string } }>(PSTN_STREAM_ROUTES.query, {
    websocket: true, preValidation: checkSignedUpgrade,
    config: { wsOwner: { by: 'carrier_hint', param: 'id' }, limiterDown: (request) => gossipConfigured(config.telephony) && signsMediaUpgrade(request.headers) },
  }, (socket: WebSocket, request) => {
    attach(socket, request.params.id, request.query?.token, verifiedUpgrades.has(request));
  });

  // The path forms (TW8): the token is the `:token` segment and the hint the `:w` segment; a
  // query on them is never read. Without the hint segment a media worker cluster has no owner
  // for the upgrade (503), as the query form without `w`.
  const pathOwner = { wsOwner: { by: 'carrier_hint' as const, param: 'id', hintParam: 'w' } };
  const onPathForm = (socket: WebSocket, request: FastifyRequest<{ Params: { id: string; token: string } }>): void => {
    attach(socket, request.params.id, request.params.token);
  };
  app.get(PSTN_STREAM_ROUTES.path, { websocket: true, config: pathOwner }, onPathForm);
  app.get(PSTN_STREAM_ROUTES.pathWithHint, { websocket: true, config: pathOwner }, onPathForm);
}
