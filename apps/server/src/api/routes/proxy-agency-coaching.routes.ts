import type { FastifyInstance } from 'fastify';
import { sessionMiddleware } from '../../auth/session.middleware.js';
import { tenantContextMiddleware } from '../middleware/tenant-context.middleware.js';
import { noStoreHook } from './helpers/no-store.js';
import { registerCoachingCallRoutes } from './proxy-agency-coaching/calls.js';
import { registerCoachingPlanRoutes } from './proxy-agency-coaching/plans.js';
import { registerCoachingReadRoutes } from './proxy-agency-coaching/read.js';
import { registerCoachingSettingsRoutes } from './proxy-agency-coaching/settings.js';
import { defaultCoachingRouteDeps, type CoachingRouteDeps } from './proxy-agency-coaching/shared.js';

export interface ProxyAgencyCoachingOptions {
  /** Tests replace any dependency (`./proxy-agency-coaching/shared.ts`). */
  deps?: Partial<CoachingRouteDeps>;
}

/**
 * Talking style coaching (docs/talking-style.md, decisions D1–D15, rulings TS1–TS34; the wire is
 * `packages/contracts/src/api/agency/coaching.ts`), at the console's paths under `/proxy/agency/`.
 * The supervisor's side only in this release (D1): no agent route.
 *
 *  - read (`./proxy-agency-coaching/read.ts`): `POST /coaching/query` (two agents of one campaign on
 *    the result the supervisor chose) and `GET /coaching/options` (the cohort, the catalog, the
 *    campaign's recording and the account's analysis), under the read's guards
 *    (`agency/coaching/read.ts`: one snapshot under `COACHING_READ_TIMEOUT_MS`, Compare's limiter
 *    counted together, a 30 s cache);
 *  - a call's talking style (`./calls.ts`): `GET /coaching/calls/:callId`,
 *    `POST /coaching/calls/:callId/feedback` (204, audited);
 *  - plans (`./plans.ts`): `GET|POST /coaching/plans`, `GET|PATCH /coaching/plans/:id` (audited);
 *  - Settings › Talking style (`./settings.ts`): `GET /coaching/settings`.
 *
 * Guards, in this order, on every route: the session and the tenant context (the hooks below), then
 * the route's own preHandlers (`coachingGuards`): the RBAC floor `agency.supervise` (an agent never
 * reaches the flag), then `agency_talking_style_enabled` for the tenant (`403 feature_disabled` off,
 * `503` when the flag store cannot be read); then the account scope (`400 account_scope_required`),
 * then the ids (a malformed one is the uniform 404 of its kind) and the body (the generic agency 400),
 * then the coaching refusals in the contract's order. Never cached by a browser (`Cache-Control:
 * no-store`): answers name agents.
 *
 * One read cache per registration (`CoachingReads`, on the process's Compare limiter), cleared when
 * the app closes.
 */
export async function proxyAgencyCoachingRoutes(app: FastifyInstance, opts: ProxyAgencyCoachingOptions = {}): Promise<void> {
  app.addHook('preHandler', sessionMiddleware);
  app.addHook('preHandler', tenantContextMiddleware);
  app.addHook('onRequest', noStoreHook);
  const deps: CoachingRouteDeps = { ...defaultCoachingRouteDeps(), ...opts.deps };
  app.addHook('onClose', async () => { deps.reads.clear(); });
  await registerCoachingReadRoutes(app, deps);
  await registerCoachingCallRoutes(app, deps);
  await registerCoachingPlanRoutes(app, deps);
  await registerCoachingSettingsRoutes(app, deps);
}
