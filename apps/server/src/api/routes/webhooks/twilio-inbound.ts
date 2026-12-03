// Twilio's inbound callbacks (calls customers place to a tenant's linked Twilio numbers), under
// `/api/v1/webhooks/twilio` (docs/twilio.md §2.10; docs/inbound.md for the inbound model).
//
// A STUB for now: it registers no route, so `webhooks.routes.ts` is wired for Twilio inbound
// with no Twilio registered. The real routes replace this file's body; the exported name stays.
import type { FastifyInstance } from 'fastify';
import type { WebRtcBridgeManager } from '../../../core/webrtc-bridge-manager.js';

/** Register Twilio's inbound callback routes. STUB: registers nothing. */
export function registerTwilioInboundWebhookRoutes(
  _app: FastifyInstance,
  _opts: { webrtcBridge: WebRtcBridgeManager | null | undefined; budgetMs?: number },
): void {
  // Nothing yet.
}
