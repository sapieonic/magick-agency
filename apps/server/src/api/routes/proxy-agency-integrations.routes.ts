import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import { z } from 'zod';
import { forwardAllowedQuery, unknownQueryParamsError } from '../../agency/agency-spine.js';
import {
  AGENCY_INTEGRATION_ERROR_STATUS,
  AGENCY_INTEGRATION_TEMPLATES_QUERY_PARAMS,
  type AgencyIntegrationConnectionsResponse,
  type AgencyIntegrationTemplatesResponse,
  type AgencyIntegrationLinkResponse,
  type AgencyIntegrationRefusalBody,
} from '@magick-agency/contracts/api/agency/integrations';
import { sessionMiddleware } from '../../auth/session.middleware.js';
import { tenantContextMiddleware } from '../middleware/tenant-context.middleware.js';
import { requirePermission } from '../../rbac/rbac.middleware.js';
import { platformAuditLogger } from '../../audit/platform/audit-logger.js';
import { requestAuditActor } from '../../audit/platform/audit-actor.js';
import type { PlatformAuditAction } from '../../audit/platform/catalog.js';
import { getFeatureFlagService, FLAGS } from '../../feature-flags/index.js';
import {
  getIntegrationCatalog,
  getIntegrationLinkService,
  MAGICKVOICE_PROVIDER,
  toWireLink,
  type IntegrationActor,
  type IntegrationRefusal,
} from '../../agency/integrations/index.js';
import type { AgencyIntegrationLinkRecord } from '../../db/repositories/agency.repository.js';
import { accountOrRefuse } from './helpers/account-scope.js';
import { noStoreHook } from './helpers/no-store.js';
import { parseOr400 } from './helpers/parse-or-400.js';
import { sendRefusal, STATUS_TITLES } from './helpers/refusal.js';

/*
 * The account's link to MagickVoice (docs/integrations.md §2, §4; contracts
 * `api/agency/integrations.ts`), served under `/proxy/agency/integrations/magickvoice`. The public
 * layer of B16, served from SQL and the integration port (no `callCore`). The session and the
 * tenant context (the hooks below), then `agency.integrations.manage` (account admin, MV13), then
 * the account scope (`400 account_scope_required`), then, on the routes that talk to MagickVoice,
 * the `agency_automations_enabled` flag (`403 feature_disabled`, MV19), all as preHandlers:
 * Fastify has parsed the body by then, but no handler uses it (and so no key reaches MagickVoice)
 * until every gate has passed. Reading the link and disconnecting skip the flag (MV19): erasing a
 * stored key never depends on the feature being on, and neither sends anything to MagickVoice.
 *
 *  - `GET    /integrations/magickvoice`: the live link, or `{ link: null }`. Not flag-gated.
 *  - `POST   /integrations/magickvoice` `{ api_key }`: connect. 201.
 *  - `POST   /integrations/magickvoice/verify`: re-check the stored key; the result is on the link.
 *  - `POST   /integrations/magickvoice/rotate` `{ api_key }`: replace the key (same integration and account, MV11).
 *  - `DELETE /integrations/magickvoice`: disconnect. 204. Not flag-gated.
 *  - `GET    /integrations/magickvoice/connections`: the linked account's WhatsApp Business numbers,
 *    read live (MV77–MV80), for the rule editor.
 *  - `GET    /integrations/magickvoice/templates?language=`: its templates with each parameter's
 *    variable key, and the variable catalogue. These two need `agency.campaigns.write` (whoever
 *    edits a campaign's settings, where the rules are written), not the link's permission, then the
 *    account scope and the flag; they ask MagickVoice with the stored key, which never leaves.
 *
 * Every write is scoped by tenant and account in its own statement (the repository), so a link of
 * another tenant or account is the same 404 as none. Every write is audited (`agency_integration.*`,
 * MV14), and so is every refused connect and Replace key (`.connect_refused`, `.key_replace_refused`:
 * the code and MagickVoice's reason). The key is never logged, audited or answered: only its prefix.
 */

const keySchema = z.object({ api_key: z.string().max(200) }).strip();

const FEATURE_DISABLED = {
  error: 'Feature Not Enabled', code: 'feature_disabled', message: 'Automations are not switched on for this account.',
} as const;

const automationsOn = (tenantId: string, accountId: string): Promise<boolean> =>
  getFeatureFlagService().isEnabled(FLAGS.agency_automations_enabled, { tenantId, accountId }).catch(() => false);

const ACCOUNT_REQUIRED = 'The MagickVoice link belongs to one account. Send X-Account-Id.';

/** The account scope alone. Runs after the permission. */
const accountScope: preHandlerAsyncHookHandler = async (request, reply) => {
  if (!accountOrRefuse(request.accountId, reply, ACCOUNT_REQUIRED)) return reply;
};

/** The account scope, then the flag. Runs after the permission, before the handler uses the body. */
const accountAndFlag: preHandlerAsyncHookHandler = async (request, reply) => {
  const accountId = accountOrRefuse(request.accountId, reply, ACCOUNT_REQUIRED);
  if (!accountId) return reply;
  if (!(await automationsOn(request.tenantId!, accountId))) return reply.code(403).send(FEATURE_DISABLED);
};

/** Connect, re-check and Replace key: they ask MagickVoice, so only with automations on (MV19). */
const guards = { preHandler: [requirePermission('agency.integrations.manage'), accountAndFlag] };
/**
 * Reading the link and Disconnect: whatever the flag says (MV19), so an admin can always see a
 * stored key and erase it. Neither sends anything to MagickVoice.
 */
const flagFreeGuards = { preHandler: [requirePermission('agency.integrations.manage'), accountScope] };
/**
 * The rule editor's reads (MV77): whoever edits a campaign's settings, the account scope and the
 * flag. They ask MagickVoice, so only with automations on (MV19).
 */
const editorGuards = { preHandler: [requirePermission('agency.campaigns.write'), accountAndFlag] };

/** `?language=`: a WhatsApp language code (`en`, `en_US`, `hi`); any other key is refused before it. */
const templatesQuerySchema = z.object({
  language: z.string().regex(/^[a-z]{2,3}(_[A-Z]{2})?$/, 'must be a language code such as en, en_US or hi').optional(),
});

function sendIntegrationRefusal(reply: FastifyReply, refusal: IntegrationRefusal): FastifyReply {
  const status = AGENCY_INTEGRATION_ERROR_STATUS[refusal.code];
  const body: AgencyIntegrationRefusalBody = {
    error: STATUS_TITLES[status] ?? 'Error',
    code: refusal.code,
    message: refusal.message,
    ...(refusal.reason !== undefined ? { reason: refusal.reason } : {}),
    ...(refusal.retryable !== undefined ? { retryable: refusal.retryable } : {}),
  };
  // A fixed body this file owns (the messages are ours, never MagickVoice's text): a 503 keeps
  // its "try again" words instead of the 5xx mask's.
  if (status >= 500) reply.request.preserveReviewedUpstreamError = true;
  return reply.code(status).send(body);
}

function actorOf(request: FastifyRequest, reply: FastifyReply): IntegrationActor | null {
  const userId = request.user?.id;
  if (!userId) {
    void sendRefusal(reply, 400, 'missing_actor', 'This action must be attributed to a user.');
    return null;
  }
  return { tenantId: request.tenantId!, accountId: request.accountId!, userId };
}

function audit(request: FastifyRequest, action: PlatformAuditAction, row: AgencyIntegrationLinkRecord, details: Record<string, unknown> = {}): void {
  platformAuditLogger.log({
    tenant_id: row.tenant_id,
    account_id: row.account_id,
    ...requestAuditActor(request),
    action,
    resource_type: 'agency_integration_link',
    resource_id: row.id,
    details: {
      provider: row.provider,
      integration_id: row.external_integration_id,
      magickvoice_account_id: row.external_account_id,
      key_prefix: row.key_prefix,
      key_version: row.key_version,
      ...details,
    },
  });
}

/** A refused connect or Replace key: who tried, why, and the link when there is one. Never the key. */
function auditRefusal(request: FastifyRequest, action: PlatformAuditAction, refusal: IntegrationRefusal): void {
  platformAuditLogger.log({
    tenant_id: request.tenantId!,
    account_id: request.accountId!,
    ...requestAuditActor(request),
    action,
    resource_type: 'agency_integration_link',
    ...(refusal.linkId ? { resource_id: refusal.linkId } : {}),
    details: {
      provider: MAGICKVOICE_PROVIDER,
      outcome: 'refused',
      code: refusal.code,
      ...(refusal.reason !== undefined ? { reason: refusal.reason } : {}),
    },
  });
}

const linkBody = (row: AgencyIntegrationLinkRecord | null): AgencyIntegrationLinkResponse => ({ link: row ? toWireLink(row) : null });

export async function proxyAgencyIntegrationsRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', sessionMiddleware);
  app.addHook('preHandler', tenantContextMiddleware);
  app.addHook('onRequest', noStoreHook);
  const service = () => getIntegrationLinkService();
  const path = `/integrations/${MAGICKVOICE_PROVIDER}`;

  app.get(path, flagFreeGuards, async (request, reply) => {
    return reply.send(linkBody(await service().get({ tenantId: request.tenantId!, accountId: request.accountId! })));
  });

  app.post(path, guards, async (request, reply) => {
    const actor = actorOf(request, reply);
    if (!actor) return reply;
    const parsed = parseOr400(keySchema, request.body, reply, 'agency');
    if (!parsed) return reply;
    const result = await service().connect(actor, parsed.data.api_key);
    if (!result.ok) {
      auditRefusal(request, 'agency_integration.connect_refused', result.refusal);
      return sendIntegrationRefusal(reply, result.refusal);
    }
    audit(request, 'agency_integration.connected', result.value, { outcome: 'ok', scopes: result.value.scopes });
    return reply.code(201).send(linkBody(result.value));
  });

  app.post(`${path}/verify`, guards, async (request, reply) => {
    const actor = actorOf(request, reply);
    if (!actor) return reply;
    const result = await service().verify(actor);
    if (!result.ok) return sendIntegrationRefusal(reply, result.refusal);
    audit(request, 'agency_integration.checked', result.value, {
      status: result.value.status,
      error_code: result.value.last_error_code,
    });
    return reply.send(linkBody(result.value));
  });

  app.post(`${path}/rotate`, guards, async (request, reply) => {
    const actor = actorOf(request, reply);
    if (!actor) return reply;
    const parsed = parseOr400(keySchema, request.body, reply, 'agency');
    if (!parsed) return reply;
    const result = await service().rotate(actor, parsed.data.api_key);
    if (!result.ok) {
      auditRefusal(request, 'agency_integration.key_replace_refused', result.refusal);
      return sendIntegrationRefusal(reply, result.refusal);
    }
    audit(request, 'agency_integration.key_replaced', result.value.row, { outcome: 'ok', previous_key_prefix: result.value.previousPrefix });
    return reply.send(linkBody(result.value.row));
  });

  app.get(`${path}/connections`, editorGuards, async (request, reply) => {
    const result = await getIntegrationCatalog().connections({ tenantId: request.tenantId!, accountId: request.accountId! });
    if (!result.ok) return sendIntegrationRefusal(reply, result.refusal);
    const body: AgencyIntegrationConnectionsResponse = result.value;
    return reply.send(body);
  });

  app.get(`${path}/templates`, editorGuards, async (request, reply) => {
    // Unknown keys refused as every proxy route refuses them, then the language's own shape.
    const forwarded = forwardAllowedQuery(request.query, AGENCY_INTEGRATION_TEMPLATES_QUERY_PARAMS);
    if (!forwarded.ok) return reply.code(400).send(unknownQueryParamsError(forwarded.unknown));
    const parsed = parseOr400(templatesQuerySchema, forwarded.query, reply, 'agency');
    if (!parsed) return reply;
    const result = await getIntegrationCatalog().templates({ tenantId: request.tenantId!, accountId: request.accountId! }, parsed.data.language);
    if (!result.ok) return sendIntegrationRefusal(reply, result.refusal);
    const body: AgencyIntegrationTemplatesResponse = result.value;
    return reply.send(body);
  });

  app.delete(path, flagFreeGuards, async (request, reply) => {
    const actor = actorOf(request, reply);
    if (!actor) return reply;
    const result = await service().disconnect(actor);
    if (!result.ok) return sendIntegrationRefusal(reply, result.refusal);
    audit(request, 'agency_integration.disconnected', result.value);
    return reply.code(204).send();
  });
}
