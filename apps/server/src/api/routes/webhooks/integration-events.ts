/*
 * `POST /api/v1/webhooks/<provider>/:linkId`: MagickVoice's signed events for one link
 * (docs/integrations.md MV111–MV116). Not a console route and not a carrier's: no session, no
 * tenant header. The signature, under the link's signing secret, is the credential; the URL's link
 * id names the tenant and the account (Settings › Integrations shows it to paste into MagickVoice).
 *
 * The raw body is kept as bytes (this plugin's own JSON parser, encapsulated so no other route
 * sees it), because the signature is over the exact bytes received; it is parsed only after the
 * signature verifies (`receiveIntegrationEvent`, `agency/integrations/integration-event-receiver.ts`,
 * which holds the order and the answers). A body over 64 KiB is refused by Fastify (413) before
 * anything is read.
 *
 * Rate limiting: the path is under `/api/v1/webhooks`, the app limiter's `webhook` bucket
 * (`rate-limit.middleware.ts`), keyed and budgeted apart from the console's traffic.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { MAGICKVOICE_PROVIDER, getIntegrationLinkService } from '../../../agency/integrations/index.js';
import {
  defaultReceiverDeps,
  receiveIntegrationEvent,
  type ReceiverDeps,
} from '../../../agency/integrations/integration-event-receiver.js';
import { MAX_EVENT_BODY_BYTES } from '../../../agency/integrations/magickvoice-fetch-transport.js';

/** The route under the plugin's `/api/v1/webhooks` prefix. */
export const INTEGRATION_EVENTS_ROUTE = `/${MAGICKVOICE_PROVIDER}/:linkId`;

type RawRequest = FastifyRequest & { rawBody?: Buffer };

export interface IntegrationEventsWebhookOptions {
  /** Tests: the receiver's reads and writes. */
  deps?: ReceiverDeps;
}

export async function integrationEventsWebhookRoutes(app: FastifyInstance, opts: IntegrationEventsWebhookOptions = {}): Promise<void> {
  const deps = opts.deps ?? defaultReceiverDeps((link) => getIntegrationLinkService().openSigningSecrets(link));

  // The exact bytes, kept; never parsed here (an unsigned body is never read).
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
    (req as RawRequest).rawBody = body as Buffer;
    done(null, null);
  });

  app.post<{ Params: { linkId: string } }>(INTEGRATION_EVENTS_ROUTE, { bodyLimit: MAX_EVENT_BODY_BYTES }, async (request, reply) => {
    const raw = (request as RawRequest).rawBody ?? Buffer.alloc(0);
    const answer = await receiveIntegrationEvent(request.params.linkId, raw, request.headers, deps);
    if (answer.retryAfterSeconds !== undefined) reply.header('retry-after', String(answer.retryAfterSeconds));
    // Fixed bodies this file's receiver owns: a 503 keeps its words instead of the 5xx mask's.
    if (answer.status >= 500) request.preserveReviewedUpstreamError = true;
    reply.header('cache-control', 'no-store');
    return reply.code(answer.status).send(answer.body);
  });
}
