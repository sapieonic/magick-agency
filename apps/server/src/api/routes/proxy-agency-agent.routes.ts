/*
 * The agent's session and attempt routes, served at the console's paths under `/proxy/agency`
 * (decision B16). Each handler validates the body, applies its RBAC floor
 * (`agency.station.connect`, `agency.attempts.handle|dispose`, `agency.dnc.write` +
 * `agency.dnc.manage` for a tenant-wide mark, `agency.supervise`) and asserts the actor, then
 * runs the internal handler instance's body (`agency.routes.ts`, sessions and attempts)
 * in-process through `callCore` (`../core-dispatch.ts`) with the request's tenant and account.
 * These routes also rewrite `station_ws_url` and write the eight `platform_audit_log` rows
 * (`platformAuditLogger`, decision B7). `callCore` refuses a path-escaping path with a fixed 400.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { sessionMiddleware } from '../../auth/session.middleware.js';
import { tenantContextMiddleware } from '../middleware/tenant-context.middleware.js';
import { requirePermission } from '../../rbac/rbac.middleware.js';
import { hasPermission } from '@magick-agency/contracts/rbac';
import { AGENCY_DNC_DEFAULT_SCOPE } from '@magick-agency/contracts/agency';
import { callCore, forwardCore } from '../core-dispatch.js';
import { createChildLogger } from '@magick-agency/observability';
import { rewriteStationWsUrl } from './proxy-agency-station.routes.js';
import { rejectPathEscapingParams } from './helpers/path-params.js';
// Audit fields read off the handler's untyped body, defensively (`stringField`'s rule).
import { stringField } from './helpers/core-campaign.js';
import { resolveAgencyActor, type AgencyActorFields } from '../../agency/agency-actor.js';
import { platformAuditLogger } from '../../audit/platform/audit-logger.js';
import { requestAuditActor, resolvedUserAuditActor, type AuditActorFields } from '../../audit/platform/audit-actor.js';
import { auditSoftphoneEnded } from '../../agency/softphone/softphone-audit.js';
import { takeSoftphoneSessionAudit } from './agency/softphone-answer.js';
import { takeInboundCloseAudit } from './agency/inbound-close-audit.js';
import { takeBreakUnchanged } from './agency/device-away.js';
import { sendCoreRefusal } from './proxy-agency-softphone/shared.js';
import { parseOr400 } from './helpers/parse-or-400.js';
import { stationDeviceSchema } from './helpers/station-device.js';
import { parseClientHeader } from '../../utils/client-header.js';
import { isUuid } from '../../utils/uuid.js';
import { agencyAttemptRepository, agencyCampaignRepository } from '../../db/repositories/agency.repository.js';
import { resolveReservedAgentUserId, sendActionError } from './agency/helpers.js';
import { masksNumbersFor } from '../../agency/visibility/policy.js';
import { maskedPhone } from '../../agency/visibility/strip.js';

const log = createChildLogger({ component: 'proxy-agency-agent' });

function accountAudit(request: FastifyRequest): { tenant_id: string; account_id?: string } {
  return {
    tenant_id: request.tenantId!,
    ...(request.accountId ? { account_id: request.accountId } : {}),
  };
}

/**
 * Agent-native surfaces for the Agency Dialer: session lifecycle and the three
 * actions an agent takes on the call currently on their station.
 *
 * ── Why these exist rather than reusing the generic call routes ─────────────
 * Two independent reasons, and both matter.
 *
 * 1. **RBAC.** The role hierarchy puts `agent` at level 5, deliberately below
 *    every other permission floor, so an agent cannot reach a generic call
 *    route — by design, not by oversight. Every agent action therefore needs a
 *    surface floored at `agent`.
 * 2. **Ownership.** The internal handler verifies the caller **is the reserved
 *    agent for that attempt**, which a generic call route has no way to express.
 *
 * The internal handler owns the business rules; these routes add
 * only RBAC, the actor and the tenant/account context. Do not mirror the
 * disposition-catalog rules here — a second copy of a rule is a second copy
 * that goes stale.
 *
 * ── The 403 that must not be flattened ─────────────────────────────────────
 * The internal handler answers 403 `not_your_attempt` for a caller who is not
 * the reserved agent. `error-mask.middleware.ts` passes every 4xx through, so
 * the console sees that code rather than "contact support and quote this
 * request id", which on an agent's screen between live calls would be
 * indistinguishable from an outage.
 */

/**
 * Note what these schemas deliberately do NOT declare: `agent_user_id` and
 * `on_behalf`. Zod strips unknown keys, so a client that sends either — a stale
 * console, or an agent trying to file a disposition under a colleague's name —
 * has them dropped before the body reaches the internal handler, and the route
 * then attaches the pair it derived from the session itself. Attribution is
 * never client-supplied.
 */
/**
 * `POST /sessions/:id/redial`: the attempt whose wrap-up the agent is looking at.
 * `agent_user_id` is not a client field (the actor is added server-side; zod strips it).
 */
const redialSchema = z.object({
  attempt_id: z.string().uuid(),
});

const dispositionSchema = z.object({
  disposition_code: z.string().min(1).max(50),
  notes: z.string().max(4000).optional(),
  callback_at: z.string().datetime().optional(),
  // Promise to pay (PT1): shape and size only; the runtime checks the date against the
  // customer's today and the amount's places (`promise_required`, `invalid_promise_*`).
  promise_date: z.string().min(1).max(32).optional(),
  promise_amount: z.string().max(32).optional(),
});

/**
 * Notes are a wholesale replacement and an empty string clears them, so `min(1)`
 * would make "clear my notes" unexpressible. The 4000 ceiling matches the notes
 * field on the disposition body — one limit for one column.
 */
const notesSchema = z.object({
  notes: z.string().max(4000),
});

const dncSchema = z.object({
  reason: z.string().max(1000).optional(),
  disposition_code: z.string().min(1).max(50).optional(),
  /**
   * How far this suppression reaches. **This field must not be stripped.** If
   * the schema declared only `reason` and `disposition_code`, Zod's default
   * strip would delete the `scope` the browser sent, the handler would forward
   * `parsed.data` without it, and the request would answer 200 — a silent scope
   * error on a terminal compliance write, which is the exact failure class
   * campaign-scoped DNC exists to prevent. Nothing would observe it, because
   * every step is internally consistent: the browser sends a field, the route
   * answers 200, the internal handler writes the scope it defaults to.
   *
   * **Absent means `'account'`** (SEC5, docs/security.md §1.1; B8's campaign
   * default is superseded): a customer who asks not to be called means every
   * campaign of the account. Absent never escalates to the tenant: that row
   * stays behind the gate below. `'campaign'` is still accepted when sent
   * explicitly (an older agent app sends it).
   *
   * Absent is forwarded to the internal handler as absent, not normalised to
   * `'campaign'` here. The handler owns the default; a second copy of it in this
   * route is a second copy that goes stale, and the two would then disagree
   * without either side erroring.
   */
  scope: z.enum(['account', 'campaign', 'tenant']).optional(),
});

/**
 * The second, higher floor the tenant-wide arm of mark-DNC carries. Hoisted
 * because `requirePermission` is a factory and this one is not attached to a
 * route — see the escalation gate in the `/attempts/:id/dnc` handler for why it
 * cannot be a `preHandler`.
 */
const requireDncManage = requirePermission('agency.dnc.manage');

/**
 * What the **browser** may say. `agent_user_id` is deliberately absent: which
 * agent is joining is the server's fact, taken from the authenticated session below,
 * not something a client gets to assert — a browser that could name the agent
 * could go available as a colleague.
 */
const createSessionSchema = z.object({
  campaign_id: z.string().uuid(),
  session_id: z.string().uuid().optional(),
}).merge(stationDeviceSchema);

const breakSchema = z.object({
  reason: z.string().min(1).max(50),
});

/** Free text, recorded on the internal handler's audit event for the override. */
const forceAvailableSchema = z.object({
  reason: z.string().max(1000).optional(),
});

/**
 * Decision Q8: the actor for a SESSION route. station-token / available / break /
 * break-cancel / leave / force-available all send the same pair the attempt actions
 * do (`resolveAgencyActor`: the authenticated user, plus `on_behalf` only for
 * `agency.supervise`), so the internal handler's `requireOwnedSession` refuses a
 * caller who is not the session's agent unless the route lets a supervisor act.
 * Without it, that check could only compare tenant + account and an agent could act
 * on a colleague's session. Spread LAST into the body, so nothing a client sent can
 * name the actor (the zod schemas strip it anyway).
 */
function sessionActorOrRefuse(
  request: FastifyRequest,
  reply: FastifyReply,
): AgencyActorFields | null {
  const actor = resolveAgencyActor(request);
  if (!actor.ok) {
    void reply.code(400).send({ error: 'Bad Request', code: actor.code, message: actor.message });
    return null;
  }
  return actor.actor;
}

/**
 * The campaign session routes that can take a session off the soft phone's break, or
 * withdraw a queued switch to it, report it on the internal answer
 * (`softphone_audit`, `takeSoftphoneSessionAudit`). Always taken off the body here, so
 * the client never sees it; on a success it becomes the `agency_session.softphone_ended`
 * row (`softphone-audit.ts`). Returns whether it did.
 */
function auditSoftphoneExit(request: FastifyRequest, result: { status: number; body: unknown }, actor: AuditActorFields): boolean {
  const exit = takeSoftphoneSessionAudit(result.body);
  if (!exit || result.status >= 400) return false;
  auditSoftphoneEnded({
    tenantId: request.tenantId!,
    accountId: request.accountId ?? null,
    sessionId: (request.params as { id: string }).id,
    campaignId: exit.campaign_id,
    actor,
    fromState: exit.from_state,
    via: exit.via,
    withdrawn: exit.withdrawn,
    ...(exit.break_reason ? { breakReason: exit.break_reason } : {}),
  });
  return true;
}

export async function proxyAgencyAgentRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', sessionMiddleware);
  app.addHook('preHandler', tenantContextMiddleware);
  // No capability gate: the app is the agency product, so the section-level `agency` gate
  // is always on. The `agency_dialer_enabled` feature flag and the RBAC floors below are
  // the gates.
  /*
   * Every `:id` here — a session id or an attempt id — is interpolated into an
   * internal handler path, and find-my-way hands the handler a percent-DECODED param.
   *
   * ── Stated honestly: on THIS plugin the hook is defence in depth ──────────
   *
   * The dot-segment family is already refused by `callCore`'s `isUnsafeCorePath`
   * check (`src/proxy/safe-core-path.ts`). What that check allows is a bare extra
   * slash — which on the sibling campaigns plugin is a real escalation, because
   * its `GET /campaigns/:id` puts the param in the LAST segment. Here every route
   * appends its own action after the param (`/available`, `/leave`,
   * `/station-token`, `/hangup`, `/disposition`, `/notes`, `/dnc`), so extra
   * segments land in the middle and produce a 404 rather than a different
   * internal handler route. No exploit is known through these routes today.
   *
   * It is registered anyway, and the reason is the shape of the risk rather than
   * a current bug: the floor here is `agency.station.connect`, which sits at
   * **agent (level 5)** — the lowest floor in the service — and every one of
   * these routes is a POST. A route added later that ends in its param, or an
   * internal action renamed so a param's suffix stops being unique, turns "no known
   * exploit" into a WRITE aimed somewhere nobody granted. A plugin hook costs one
   * line and cannot be forgotten by the next route; the alternative is relying on
   * whoever adds it to notice.
   *
   * See `path-params.ts` for why this rejects rather than encodes, and why the
   * character class rather than a uuid check is what closes the hole without
   * changing behaviour for any request that was not already an exploit.
   */
  app.addHook('preHandler', rejectPathEscapingParams());

  /**
   * POST /proxy/agency/sessions — an agent joins a campaign.
   *
   * The response's `station_ws_url` is rewritten onto `/proxy/agency/station`:
   * the internal handler mints it as `/api/v1/agency/station/<id>`, which is not
   * a registered route; the console connects to the proxy path. The query string
   * (which carries the station token) is preserved as-is — this route neither
   * mints nor validates it.
   *
   * A caller not actively staffed on the campaign, whose role cannot supervise, is
   * refused `403 not_staffed` by the internal handler (`sessions.ts`, which owns the
   * rule and its rehydrate exception); this route supplies `supervise`.
   */
  app.post('/sessions', {
    preHandler: requirePermission('agency.station.connect'),
  }, async (request, reply) => {
    const parsed = parseOr400(createSessionSchema, request.body, reply, 'agency');
    if (!parsed) return reply;

    // The internal handler's `POST /agency/sessions` requires `agent_user_id`, and
    // `parsed.data` never carries one — without it every join 400s and no agent can
    // reach a campaign. Refusing here when there is no actor hands the console the
    // same error shape the disposition and notes handlers produce.
    //
    // Only `agent_user_id` is threaded, never the whole actor: `on_behalf` answers
    // "may this user act on an attempt they did not take", and there is no
    // equivalent for joining — a supervisor cannot go available as someone else.
    const actor = resolveAgencyActor(request);
    if (!actor.ok) {
      return reply.code(400).send({ error: 'Bad Request', code: actor.code, message: actor.message });
    }
    // The staffing check's exemption (`not_staffed`): whether the caller's ROLE holds
    // `agency.supervise`, from the authenticated membership, never from the body (the
    // schema strips any `supervise` a client sends, and this is spread after it). The
    // same reading `resolveAgencyActor` makes for `on_behalf`, which is not threaded here.
    const role = request.membership?.role;
    const supervise = role ? hasPermission(role, 'agency.supervise') : false;

    const result = await callCore({
      method: 'POST',
      path: '/agency/sessions',
      // `client_kind` from `X-Client` picks the intervals served (a mobile station's
      // shorter heartbeat grace) and nothing else: it is client-declared.
      body: {
        ...parsed.data,
        agent_user_id: actor.actor.agent_user_id,
        client_kind: parseClientHeader(request.headers['x-client']).kind,
        supervise,
      },
      tenantId: request.tenantId!,
      accountId: request.accountId,
    });

    if (result.status < 400 && result.body && typeof result.body === 'object') {
      const body = result.body as Record<string, unknown>;
      if (typeof body['station_ws_url'] === 'string') {
        body['station_ws_url'] = rewriteStationWsUrl(body['station_ws_url']);
      }
      log.info(
        { tenantId: request.tenantId, campaignId: parsed.data.campaign_id },
        'Agency session created',
      );
    }
    if (result.status < 400) {
      const sessionId = stringField(result.body, 'session_id');
      platformAuditLogger.log({
        ...accountAudit(request),
        ...resolvedUserAuditActor(request, actor.actor.agent_user_id),
        action: 'agency_session.joined',
        resource_type: 'agency_session',
        ...(sessionId ? { resource_id: sessionId } : {}),
        campaign_id: parsed.data.campaign_id,
        details: { campaign_id: parsed.data.campaign_id },
      });
    }

    return sendCoreRefusal(request, reply, result);
  });

  /**
   * Session state transitions: `available`, `leave`, `station-token`, `break`,
   * `break/cancel`, and the supervisor's `force-available`.
   */
  app.post<{ Params: { id: string } }>('/sessions/:id/available', {
    preHandler: requirePermission('agency.station.connect'),
  }, async (request, reply) => {
    const actor = sessionActorOrRefuse(request, reply);
    if (!actor) return reply;
    const result = await callCore({
      method: 'POST',
      path: `/agency/sessions/${request.params.id}/available`,
      body: { ...actor },
      tenantId: request.tenantId!,
      accountId: request.accountId,
    });
    // Going available from the soft phone's break ends it (SP7).
    auditSoftphoneExit(request, result, resolvedUserAuditActor(request, actor.agent_user_id));
    // `503 dial_failed` (the state store did not take the write; nothing changed) is a
    // reviewed body the console reads by code, so it passes the 5xx mask.
    return sendCoreRefusal(request, reply, result);
  });

  app.post<{ Params: { id: string } }>('/sessions/:id/leave', {
    preHandler: requirePermission('agency.station.connect'),
  }, async (request, reply) => {
    const actor = sessionActorOrRefuse(request, reply);
    if (!actor) return reply;
    const result = await callCore({
      method: 'POST',
      path: `/agency/sessions/${request.params.id}/leave`,
      body: { ...actor },
      tenantId: request.tenantId!,
      accountId: request.accountId,
    });
    if (result.status < 400) {
      const campaignId = stringField(result.body, 'campaign_id');
      platformAuditLogger.log({
        ...accountAudit(request),
        ...requestAuditActor(request),
        action: 'agency_session.left',
        resource_type: 'agency_session',
        resource_id: request.params.id,
        ...(campaignId ? { campaign_id: campaignId, details: { campaign_id: campaignId } } : {}),
      });
    }
    return reply.code(result.status).send(result.body);
  });

  /**
   * POST /proxy/agency/sessions/:id/station-token — mint a fresh upgrade token.
   *
   * The station token is **single-use and lives ~2 minutes**, rather than
   * being a shift-length bearer sitting in a query string, so a reconnect needs
   * a new one. Deliberately cheap and separate from bootstrap: a reconnect
   * needs a token, not the whole campaign config again.
   *
   * Its `station_ws_url` gets the same rewrite as bootstrap's, onto
   * `/proxy/agency/station`, the path the console connects to.
   */
  app.post<{ Params: { id: string } }>('/sessions/:id/station-token', {
    preHandler: requirePermission('agency.station.connect'),
  }, async (request, reply) => {
    // OS3: the device reconnecting, and `take_over` on the agent's "Use it here". An empty body
    // (an older client) is still a valid mint.
    const device = parseOr400(stationDeviceSchema, request.body ?? {}, reply, 'agency');
    if (!device) return reply;
    const actor = sessionActorOrRefuse(request, reply);
    if (!actor) return reply;
    const result = await callCore({
      method: 'POST',
      path: `/agency/sessions/${request.params.id}/station-token`,
      body: { ...device.data, ...actor },
      tenantId: request.tenantId!,
      accountId: request.accountId,
    });

    if (result.status < 400 && result.body && typeof result.body === 'object') {
      const body = result.body as Record<string, unknown>;
      if (typeof body['station_ws_url'] === 'string') {
        body['station_ws_url'] = rewriteStationWsUrl(body['station_ws_url']);
      }
    }
    return sendCoreRefusal(request, reply, result);
  });

  app.post<{ Params: { id: string } }>('/sessions/:id/break', {
    preHandler: requirePermission('agency.station.connect'),
  }, async (request, reply) => {
    const parsed = parseOr400(breakSchema, request.body, reply, 'agency');
    if (!parsed) return reply;
    const actor = sessionActorOrRefuse(request, reply);
    if (!actor) return reply;
    const result = await callCore({
      method: 'POST',
      path: `/agency/sessions/${request.params.id}/break`,
      body: { ...parsed.data, ...actor },
      tenantId: request.tenantId!,
      accountId: request.accountId,
    });
    // A break with another reason, taken from the soft phone's, ends the soft phone too.
    auditSoftphoneExit(request, result, resolvedUserAuditActor(request, actor.agent_user_id));
    // The device-away break's no-ops (already on it, another break already chosen,
    // offline, a soft-phone session) changed nothing and are not a break: no row. Always
    // taken off, so the client never sees the marker.
    const unchanged = takeBreakUnchanged(result.body);
    if (result.status < 400 && !unchanged) {
      const campaignId = stringField(result.body, 'campaign_id');
      platformAuditLogger.log({
        ...accountAudit(request),
        ...requestAuditActor(request),
        action: 'agency_session.break_started',
        resource_type: 'agency_session',
        resource_id: request.params.id,
        ...(campaignId ? { campaign_id: campaignId } : {}),
        details: {
          reason: parsed.data.reason,
          ...(campaignId ? { campaign_id: campaignId } : {}),
        },
      });
    }
    // `503 dial_failed` (leaving the soft phone, nothing changed) passes the 5xx mask.
    return sendCoreRefusal(request, reply, result);
  });

  /**
   * POST /proxy/agency/sessions/:id/break/cancel — take back a **queued** break.
   *
   * A break requested while `on_call` is queued and applied at the end of
   * wrap-up, so there is a window — the rest of the conversation plus the
   * wrap-up — in which the agent has asked for a break and not yet got one.
   * `/available` operates on the current state and leaves `pending_state` alone,
   * so without this route changing your mind in that window is impossible and
   * the break lands anyway.
   *
   * Same `agency.station.connect` floor as the other session transitions: this
   * is the agent's own presence, not a supervisory act.
   */
  app.post<{ Params: { id: string } }>('/sessions/:id/break/cancel', {
    preHandler: requirePermission('agency.station.connect'),
  }, async (request, reply) => {
    const actor = sessionActorOrRefuse(request, reply);
    if (!actor) return reply;
    const result = await callCore({
      method: 'POST',
      path: `/agency/sessions/${request.params.id}/break/cancel`,
      body: { ...actor },
      tenantId: request.tenantId!,
      accountId: request.accountId,
    });
    // The ✕ on a queued switch to the soft phone withdraws the switch (SP7): audited as
    // that, `softphone_ended` with `withdrawn`, and not as a plain break cancel.
    const withdrewSwitch = auditSoftphoneExit(request, result, resolvedUserAuditActor(request, actor.agent_user_id));
    if (result.status < 400 && !withdrewSwitch) {
      const campaignId = stringField(result.body, 'campaign_id');
      platformAuditLogger.log({
        ...accountAudit(request),
        ...requestAuditActor(request),
        action: 'agency_session.break_cancelled',
        resource_type: 'agency_session',
        resource_id: request.params.id,
        ...(campaignId ? { campaign_id: campaignId, details: { campaign_id: campaignId } } : {}),
      });
    }
    return reply.code(result.status).send(result.body);
  });

  /**
   * POST /proxy/agency/sessions/:id/force-available — supervisor override.
   *
   * ── Why this is a different route with a different floor ───────────────────
   * `POST /sessions/:id/available` **refuses while a disposition is
   * outstanding**. That refusal is the only thing making a required disposition
   * required: collapse "I'm ready" and "I'm done writing up" into one control
   * and an agent skips every disposition by clicking Available.
   *
   * So this override — the one route that CAN end a held wrap-up — is gated at
   * `agency.supervise`, which an `agent` (level 5) cannot reach.
   * **The person who benefits from skipping a disposition cannot call the route
   * that skips it.** Get this floor wrong and the hole re-opens while looking
   * exactly like a working feature, which is why it is asserted against the
   * permission matrix rather than by inspection.
   *
   * The attempt is left `no_disposition`, identical to what the reaper's sweep
   * would have written, so forced and swept returns produce one shape of data.
   */
  app.post<{ Params: { id: string } }>('/sessions/:id/force-available', {
    preHandler: requirePermission('agency.supervise'),
  }, async (request, reply) => {
    const parsed = parseOr400(forceAvailableSchema, request.body ?? {}, reply, 'agency');
    if (!parsed) return reply;

    const actor = sessionActorOrRefuse(request, reply);
    if (!actor) return reply;
    const result = await callCore({
      method: 'POST',
      path: `/agency/sessions/${request.params.id}/force-available`,
      body: { ...parsed.data, ...actor },
      tenantId: request.tenantId!,
      accountId: request.accountId,
    });
    // The supervisor's release from the soft phone's break ends it (SP7); the actor is
    // the supervisor, as on the force_available row.
    auditSoftphoneExit(request, result, requestAuditActor(request));
    // An inbound call whose outcome the agent owed, closed by this force (docs/inbound.md §6):
    // filed under the call, whatever the release that followed answered (the close happened).
    const inboundClosed = takeInboundCloseAudit(result.body);
    if (inboundClosed) {
      platformAuditLogger.log({
        ...accountAudit(request),
        ...requestAuditActor(request),
        action: 'agency_inbound_call.closed',
        resource_type: 'agency_inbound_call',
        resource_id: inboundClosed.inbound_call_id,
        ...(inboundClosed.campaign_id ? { campaign_id: inboundClosed.campaign_id } : {}),
        details: {
          via: 'force_available',
          session_id: request.params.id,
          ...(parsed.data.reason ? { reason: parsed.data.reason } : {}),
        },
      });
    }

    if (result.status < 400) {
      log.info(
        { tenantId: request.tenantId, sessionId: request.params.id, actingUserId: request.user?.id },
        'Supervisor forced an agent back to available',
      );
      const campaignId = stringField(result.body, 'campaign_id');
      platformAuditLogger.log({
        ...accountAudit(request),
        ...requestAuditActor(request),
        action: 'agency_session.force_available',
        resource_type: 'agency_session',
        resource_id: request.params.id,
        ...(campaignId ? { campaign_id: campaignId } : {}),
        details: {
          ...(parsed.data.reason ? { reason: parsed.data.reason } : {}),
          ...(campaignId ? { campaign_id: campaignId } : {}),
        },
      });
    }
    return reply.code(result.status).send(result.body);
  });

  /**
   * POST /proxy/agency/sessions/:id/redial — wrap-up redial.
   *
   * The agent, in wrap-up after a connected call and before saving the outcome, redials
   * the same customer and is connected to them again (`agency/wrapup-redial.ts`). The
   * session's own agent only: the actor is sent without `on_behalf` mattering, because
   * the internal handler's `requireOwnedSession` does not let a supervisor act here.
   * Floored at `agency.attempts.handle`, the permission that handles a live call.
   */
  app.post<{ Params: { id: string } }>('/sessions/:id/redial', {
    preHandler: requirePermission('agency.attempts.handle'),
  }, async (request, reply) => {
    const parsed = parseOr400(redialSchema, request.body ?? {}, reply, 'agency');
    if (!parsed) return reply;
    const actor = sessionActorOrRefuse(request, reply);
    if (!actor) return reply;
    const result = await callCore({
      method: 'POST',
      path: `/agency/sessions/${request.params.id}/redial`,
      body: { ...parsed.data, ...actor },
      tenantId: request.tenantId!,
      accountId: request.accountId,
    });
    if (result.status < 400) {
      const redialOf = stringField(result.body, 'redial_of_attempt_id');
      const redialId = stringField(result.body, 'attempt_id');
      platformAuditLogger.log({
        ...accountAudit(request),
        ...resolvedUserAuditActor(request, actor.agent_user_id),
        action: 'agency_attempt.redialed',
        resource_type: 'agency_attempt',
        ...(redialOf ? { resource_id: redialOf } : {}),
        details: {
          session_id: request.params.id,
          ...(redialId ? { redial_attempt_id: redialId } : {}),
        },
      });
    }
    return sendCoreRefusal(request, reply, result);
  });

  /**
   * POST /proxy/agency/attempts/:id/hangup — the agent hangs up the live call.
   *
   * Floored at `agency.attempts.handle`. **This is the only hangup surface.**
   * The station socket acts only on `ping` and `media`; its `hangup` control
   * frame is withdrawn in the contract (`AgencyStationHangupFrame` is deprecated).
   *
   * Attributed like disposition and notes, and for the same reason: the internal
   * handler checks the caller **is** the reserved agent, and it cannot do that
   * without an actor. With no body the ownership rule could never run, and any
   * tenant member holding `agency.attempts.handle`, which is every agent, could
   * hang up any other agent's live call.
   */
  app.post<{ Params: { id: string } }>('/attempts/:id/hangup', {
    preHandler: requirePermission('agency.attempts.handle'),
  }, async (request, reply) => {
    const actor = resolveAgencyActor(request);
    if (!actor.ok) {
      return reply.code(400).send({ error: 'Bad Request', code: actor.code, message: actor.message });
    }

    const result = await callCore({
      method: 'POST',
      path: `/agency/attempts/${request.params.id}/hangup`,
      // The whole actor, unlike `/sessions`: a supervisor ending a call an agent
      // is stuck on is a real action, and `on_behalf` is what lets the handler allow it
      // without pretending the supervisor was the reserved agent.
      body: { ...actor.actor },
      tenantId: request.tenantId!,
      accountId: request.accountId,
    });
    if (result.status < 400) {
      const campaignId = stringField(result.body, 'campaign_id');
      platformAuditLogger.log({
        ...accountAudit(request),
        ...resolvedUserAuditActor(request, actor.actor.agent_user_id),
        action: 'agency_attempt.hung_up',
        resource_type: 'agency_attempt',
        resource_id: request.params.id,
        ...(campaignId ? { campaign_id: campaignId } : {}),
        details: {
          ...(actor.actor.on_behalf ? { on_behalf: true } : {}),
          ...(campaignId ? { campaign_id: campaignId } : {}),
        },
      });
    }
    return reply.code(result.status).send(result.body);
  });

  /**
   * POST /proxy/agency/attempts/:id/disposition — outcome, notes, callback.
   *
   * `requires_note` / `requires_datetime` come from the campaign's disposition
   * catalog and are enforced by the internal handler, not here. The schema above only bounds
   * shape and size; conditional requirements live where the catalog lives.
   *
   * Carries `AgencyActorFields`. This route attributes the action and asserts
   * whether the caller supervises; the internal handler decides whether that is
   * allowed against the attempt's reserved agent. See `src/agency/agency-actor.ts`
   * for how the check is divided between the two.
   */
  app.post<{ Params: { id: string } }>('/attempts/:id/disposition', {
    preHandler: requirePermission('agency.attempts.dispose'),
  }, async (request, reply) => {
    const parsed = parseOr400(dispositionSchema, request.body, reply, 'agency');
    if (!parsed) return reply;

    const actor = resolveAgencyActor(request);
    if (!actor.ok) {
      return reply.code(400).send({ error: 'Bad Request', code: actor.code, message: actor.message });
    }

    const result = await callCore({
      method: 'POST',
      path: `/agency/attempts/${request.params.id}/disposition`,
      body: { ...parsed.data, ...actor.actor },
      tenantId: request.tenantId!,
      accountId: request.accountId,
    });

    if (result.status < 400 && actor.actor.on_behalf) {
      // Worth a line of its own: a disposition filed by someone other than the
      // agent who took the call is the audit case this flag exists for; the
      // internal handler records it on the attempt, but this log line is where
      // an operator looks first.
      log.info(
        { tenantId: request.tenantId, attemptId: request.params.id, actingUserId: actor.actor.agent_user_id },
        'Agency disposition submitted on behalf of the reserved agent',
      );
    }
    if (result.status < 400) {
      // `disposition_code` and `on_behalf` are operational values (a fixed
      // catalog code / a boolean), not customer content — `notes` is free text
      // an agent typed and is deliberately excluded from the audit trail.
      const campaignId = stringField(result.body, 'campaign_id');
      platformAuditLogger.log({
        ...accountAudit(request),
        ...resolvedUserAuditActor(request, actor.actor.agent_user_id),
        action: 'agency_disposition.created',
        resource_type: 'agency_disposition',
        resource_id: request.params.id,
        ...(campaignId ? { campaign_id: campaignId } : {}),
        details: {
          disposition_code: parsed.data.disposition_code,
          ...(campaignId ? { campaign_id: campaignId } : {}),
          ...(actor.actor.on_behalf ? { on_behalf: true } : {}),
        },
      });
      // A suppress outcome's Do Not Call entry (DS8) gets the same `dnc_entry.created` row as
      // the station's Mark DNC, the soft phone's and inbound's, so the DNC trail lists every
      // entry whatever surface made it. Only when a NEW row was recorded; no phone number.
      const dncEntry = dispositionDncEntry(result.body);
      if (dncEntry?.created && dncEntry.id) {
        platformAuditLogger.log({
          ...accountAudit(request),
          ...resolvedUserAuditActor(request, actor.actor.agent_user_id),
          action: 'dnc_entry.created',
          resource_type: 'dnc_entry',
          resource_id: dncEntry.id,
          ...(campaignId ? { campaign_id: campaignId } : {}),
          details: {
            attempt_id: request.params.id,
            // A suppress outcome's entry is the account's (SEC5), as the station's mark defaults to.
            scope: 'account',
            disposition_code: parsed.data.disposition_code,
            ...(campaignId ? { campaign_id: campaignId } : {}),
            ...(actor.actor.on_behalf ? { on_behalf: true } : {}),
          },
        });
      } else if (dncEntry && !dncEntry.recorded) {
        log.warn({ tenantId: request.tenantId, attemptId: request.params.id },
          'Suppress outcome recorded, but the contact\'s number is not usable E.164: no Do Not Call entry was written');
      }
    }
    return reply.code(result.status).send(publicDispositionBody(result.body));
  });

  /**
   * POST /proxy/agency/attempts/:id/notes — save notes without dispositioning.
   *
   * Separate from the disposition submit because the two happen at different
   * times: agents type while the customer is still talking, and a call that ends
   * before they choose a code must not discard what they wrote. The internal handler accepts it
   * while the attempt is live *and* through wrap-up, and it is last-write-wins,
   * so a console autosave can fire on a timer without knowing which phase it is
   * in. It does **not** end wrap-up and does **not** satisfy
   * `requires_disposition`.
   *
   * Gated at `agency.attempts.dispose` rather than a permission of its own: notes
   * and the disposition are two halves of one record, and an agent who may write
   * the outcome may write the note that explains it.
   */
  app.post<{ Params: { id: string } }>('/attempts/:id/notes', {
    preHandler: requirePermission('agency.attempts.dispose'),
  }, async (request, reply) => {
    const parsed = parseOr400(notesSchema, request.body, reply, 'agency');
    if (!parsed) return reply;

    const actor = resolveAgencyActor(request);
    if (!actor.ok) {
      return reply.code(400).send({ error: 'Bad Request', code: actor.code, message: actor.message });
    }

    return forwardCore(request, reply, {
      method: 'POST',
      path: `/agency/attempts/${request.params.id}/notes`,
      body: { ...parsed.data, ...actor.actor },
    });
  });

  /**
   * POST /proxy/agency/attempts/:id/dnc — mark the contact on the line as
   * Do Not Call.
   *
   * The internal handler suppresses the contact and writes the `dnc_entries`
   * row (`markDnc`, `agency/dnc-mark.ts`) in one transaction with the attempt's
   * bookkeeping (decision B8): a failed insert rolls the suppression back, and
   * `dnc_recorded: false` means the number was not usable E.164 and no row was
   * written.
   *
   * ── The write is not unconditionally tenant-wide ───────────────────────────
   * An agent marking a number on one campaign must not suppress it across every
   * campaign in the tenant, in the over-block direction, with nothing on any
   * screen saying so. `scope` (above) is how the caller says which they meant,
   * and the tenant-wide arm carries its own permission floor (see the handler).
   *
   * ── The actor ──────────────────────────────────────────────────────────────
   * `AgencyDncRequest extends AgencyActorFields`, so `agent_user_id`/`on_behalf`
   * are the contract's own names. `dnc_entries.added_by` is the compliance
   * record of **who suppressed this number**; without the actor it lands NULL.
   *
   * The actor is the server's fact, never the browser's — same rule as every
   * sibling. Note what this deliberately does NOT do: the internal handler does
   * not refuse a plain mark-DNC from someone who is not the reserved agent (only
   * the disposition arm checks ownership), because a supervisor suppressing a
   * number mid-shift is a real action. Recording the authenticated caller is the
   * honest answer either way.
   */
  app.post<{ Params: { id: string } }>('/attempts/:id/dnc', {
    preHandler: requirePermission('agency.dnc.write'),
  }, async (request, reply) => {
    const parsed = parseOr400(dncSchema, request.body ?? {}, reply, 'agency');
    if (!parsed) return reply;

    /**
     * ── The escalation gate ────────────────────────────────────────────────
     * `scope: 'tenant'` is the irreversible, workspace-wide suppression, so it
     * carries a second and higher floor: `agency.dnc.manage` (`account_admin`),
     * the same floor `DELETE /dnc/:id` uses in `dnc.routes.ts` for the other
     * direction of the same compliance list. The route's own
     * `agency.dnc.write` preHandler stays at `agent`, because the ordinary
     * campaign-scoped mark really is an agent's own action on their own line.
     *
     * **Why this is not a second `preHandler`.** A preHandler is chosen per
     * ROUTE; this floor is chosen per REQUEST, from a body field. Fastify does
     * run preHandlers after body parsing, so one *could* read `request.body` —
     * but it would be reading the RAW body and deciding a compliance
     * escalation from a value that has not been through `dncSchema` and so is
     * not necessarily the value this handler goes on to forward. Gating on
     * `parsed.data.scope` makes the value checked and the value passed to
     * `callCore` the same value; that identity is the entire property being bought, and a
     * preHandler cannot have it.
     *
     * `requirePermission` is reused rather than reimplemented against
     * `hasPermission` so this refusal is identical to every other
     * `agency.dnc.manage` 403 on the DNC surface, and so the permission check
     * in `rbac.middleware.ts` keeps exactly one definition. It answers
     * the request itself, hence `reply.sent`. The 403 is returned before
     * `callCore` runs, and like every 4xx it passes `error-mask.middleware.ts`
     * unmasked rather than being flattened to "contact support".
     *
     * Enforced here and not left to the console: the console hides the
     * escalation behind this same permission, and a hidden button is not
     * enforcement — the request is trivially craftable by anyone holding only
     * `agency.dnc.write`.
     */
    if (parsed.data.scope === 'tenant') {
      await requireDncManage(request, reply);
      if (reply.sent) return reply;
      /**
       * …and on a membership of the WHOLE organisation (DS3), as `POST /dnc` requires for the
       * same row. The role floor alone let an account admin scoped to one account block a number
       * in every other account's campaigns from the station, which the Do Not Call page refuses
       * them. Their station still offers the campaign mark.
       */
      if (request.membership?.account_id != null) {
        return reply.code(403).send({
          error: 'Forbidden',
          message: 'Only a member of the whole organisation can block a number in every campaign',
        });
      }
    }

    const actor = resolveAgencyActor(request);
    if (!actor.ok) {
      return reply.code(400).send({ error: 'Bad Request', code: actor.code, message: actor.message });
    }

    // What agents can see (AV18, review fix 2026-12-18). A caller without `agency.supervise` marks
    // only a call they took (the station's own attempt, the one they are on or wrapping up):
    // another agent's attempt is 403 `not_your_attempt` (as a disposition or a note on it is), an
    // unknown one 404, both before anything is written, so the answer cannot be used to read
    // another call's number. Their answer's number follows the campaign's `phone_display`, as
    // everything else they are sent does.
    const role = request.membership?.role;
    const supervises = role ? hasPermission(role, 'agency.supervise') : false;
    let maskAnswer = false;
    if (!supervises) {
      const own = await agentOwnAttempt(request.params.id, request.tenantId!, request.accountId, actor.actor.agent_user_id);
      if (own === 'unknown') return reply.code(404).send({ error: 'Not Found', message: 'Attempt not found' });
      if (own === 'not_yours') return sendActionError(reply, 403, 'not_your_attempt');
      maskAnswer = masksNumbersFor(own.campaign, { userId: actor.actor.agent_user_id });
    }

    const result = await callCore({
      method: 'POST',
      path: `/agency/attempts/${request.params.id}/dnc`,
      body: { ...parsed.data, ...actor.actor },
      tenantId: request.tenantId!,
      accountId: request.accountId,
    });

    if (result.status < 400) {
      log.info(
        {
          tenantId: request.tenantId,
          attemptId: request.params.id,
          // Logged as the caller sent it, `undefined` included, rather than
          // defaulted to `'campaign'` — a log line that fills the blank in
          // cannot distinguish "asked for campaign" from "said nothing". The
          // internal handler's response is the record of where the row landed.
          scope: parsed.data.scope,
        },
        'Agent marked contact do-not-call',
      );

      // Compliance audit row. Deliberately NO phone number in `details` — the
      // internal handler's response carries `phone_e164`, but that is PII, and
      // the row records only that a suppression happened and its scope.
      // `entry_id` is included when the (untyped, passed-through) response
      // happens to carry one.
      const entryId = stringField(result.body, 'entry_id');
      const campaignId = stringField(result.body, 'campaign_id');
      platformAuditLogger.log({
        ...accountAudit(request),
        ...resolvedUserAuditActor(request, actor.actor.agent_user_id),
        action: 'dnc_entry.created',
        resource_type: 'dnc_entry',
        ...(entryId ? { resource_id: entryId } : {}),
        ...(campaignId ? { campaign_id: campaignId } : {}),
        details: {
          attempt_id: request.params.id,
          // Where the row landed: the scope asked for, else the handler's default (SEC5).
          scope: parsed.data.scope ?? AGENCY_DNC_DEFAULT_SCOPE,
          ...(campaignId ? { campaign_id: campaignId } : {}),
          ...(actor.actor.on_behalf ? { on_behalf: true } : {}),
        },
      });
    }
    return reply.code(result.status).send(maskAnswer ? maskedDncAnswer(result.body) : result.body);
  });
}

/**
 * The attempt `attemptId` when it is this tenant's and account's and `userId` took it (its
 * reserved session is theirs), with its campaign's `phone_display`; `not_yours` when another
 * agent's; `unknown` otherwise.
 */
async function agentOwnAttempt(
  attemptId: string,
  tenantId: string,
  accountId: string | null | undefined,
  userId: string,
): Promise<{ campaign: { phone_display: unknown } } | 'not_yours' | 'unknown'> {
  if (!isUuid(attemptId)) return 'unknown';
  const attempt = await agencyAttemptRepository.findById(attemptId);
  if (!attempt || attempt.tenant_id !== tenantId || (accountId != null && attempt.account_id !== accountId)) return 'unknown';
  if ((await resolveReservedAgentUserId(attempt.reserved_agent_id)) !== userId) return 'not_yours';
  const campaign = await agencyCampaignRepository.findById(attempt.campaign_id);
  if (!campaign) return 'unknown';
  return { campaign };
}

/** The Mark DNC answer with its number masked (AV3), when it carries one. */
function maskedDncAnswer(body: unknown): unknown {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  const phone = (body as Record<string, unknown>)['phone_e164'];
  if (typeof phone !== 'string') return body;
  return { ...(body as Record<string, unknown>), phone_e164: maskedPhone(phone) };
}

/** The internal disposition answer's DS8 entry facts (read defensively off the untyped body). */
function dispositionDncEntry(body: unknown): { recorded: boolean; id: string | null; created: boolean } | null {
  if (!body || typeof body !== 'object') return null;
  const raw = (body as Record<string, unknown>)['dnc_entry'];
  if (!raw || typeof raw !== 'object') return null;
  const e = raw as Record<string, unknown>;
  return {
    recorded: e['recorded'] === true,
    id: typeof e['id'] === 'string' ? e['id'] : null,
    created: e['created'] === true,
  };
}

/**
 * The disposition answer as the contract has it: `dnc_entry` is the audit's, never the client's;
 * the client gets only whether the entry is on the list (`dnc_recorded`, DS8), present exactly
 * when an entry was attempted, so the station never promises an entry that was not written.
 */
function publicDispositionBody(body: unknown): unknown {
  if (!body || typeof body !== 'object' || !('dnc_entry' in body)) return body;
  const { dnc_entry: _audit, ...rest } = body as Record<string, unknown>;
  const entry = dispositionDncEntry(body);
  return entry ? { ...rest, dnc_recorded: entry.recorded } : rest;
}
