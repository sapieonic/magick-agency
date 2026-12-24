/*
 * A campaign's automation run log (docs/integrations.md §7, "Routes and wire", MV56–MV63):
 * `GET /proxy/agency/campaigns/:id/automation-runs`, one row per time one of the campaign's
 * automation rules fired, newest first on the call log's keyset.
 *
 * The campaign Call log's floor and scope (MV56): `agency.supervise`, the account scope
 * (`400 account_scope_required`), the dialer's flag (`403 feature_disabled`, the internal handlers'
 * body byte for byte), then the campaign, which must be this tenant's and this account's (a 404
 * otherwise, the same as one that does not exist). Not behind `agency_automations_enabled`
 * (MV57): a run exists only if the flag was on when it was written, and switching the flag off
 * must not hide what was sent. Served from SQL (`ActionRunLogRepository`, no `callCore`). Its hooks:
 * the session, the tenant context and `Cache-Control: no-store` (the rows name customers).
 *
 * And beside it `GET /proxy/agency/campaigns/:id/automation-checks` (MV168): whether each of the
 * campaign's enabled rules that start an automation can run for the next call, for whoever may read
 * the log, with the log's guards. It asks MagickVoice (at most once a minute per automation), so with
 * the account's automations off it asks nothing and answers no rules. It takes no query.
 *
 * A row is built field by field (`toAutomationRunRow`): never the rendered payload, the rule's
 * conditions or variable map, or the idempotency key (MV59).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  AGENCY_AUTOMATION_RUNS_QUERY_PARAMS,
  type AgencyAutomationRunsPage,
} from '@magick-agency/contracts/api/agency/automation-runs';
import { sessionMiddleware } from '../../auth/session.middleware.js';
import { tenantContextMiddleware } from '../middleware/tenant-context.middleware.js';
import { requirePermission } from '../../rbac/rbac.middleware.js';
import { automationsEnabled } from '../../agency/integrations/gate.js';
import { getIntegrationCatalog } from '../../agency/integrations/index.js';
import type { AgencyCampaignAutomationCheck, AgencyCampaignAutomationChecksResponse } from '@magick-agency/contracts/api/agency/integrations';
import type { AgencyCampaignRecord } from '../../db/models/agency.model.js';
import {
  actionRunLogRepository,
  agencyCampaignRepository,
  type ActionRunLogInput,
  type ActionRunLogRow,
} from '../../db/repositories/agency.repository.js';
import type { AgencyKeysetPage } from '@magick-agency/contracts/agency';
import { forwardAllowedQuery, unknownQueryParamsError } from '../../agency/agency-spine.js';
import { clampLimit } from '../../agency/spine-filters.js';
import { parseAutomationRunsQuery, toAutomationRunRow } from '../../agency/integrations/automation-run-log.js';
import { accountCampaignOrRefuse, accountOrRefuse } from './helpers/account-scope.js';
import { dialerEnabled } from './helpers/dialer-gate.js';
import { noStoreHook } from './helpers/no-store.js';
import { replyValidationFailed } from './helpers/parse-or-400.js';
import { readKeysetCursor } from './helpers/read-cursor.js';

/** What the route reads; injectable for the route tests. */
export interface AutomationRunsRouteDeps {
  campaign(campaignId: string): Promise<AgencyCampaignRecord | null>;
  runs(input: ActionRunLogInput): Promise<AgencyKeysetPage<ActionRunLogRow>>;
  dialerEnabled(request: FastifyRequest, reply: FastifyReply): Promise<boolean>;
  automationsEnabled(tenantId: string, accountId: string): Promise<boolean>;
  checkRules(scope: { tenantId: string; accountId: string }, rules: unknown): Promise<AgencyCampaignAutomationCheck[]>;
}

const defaultDeps: AutomationRunsRouteDeps = {
  campaign: (id) => agencyCampaignRepository.findById(id),
  runs: (input) => actionRunLogRepository.listForCampaign(input),
  dialerEnabled,
  automationsEnabled,
  checkRules: (scope, rules) => getIntegrationCatalog().checkRules(scope, rules),
};

export interface ProxyAgencyAutomationRunsOptions {
  deps?: Partial<AutomationRunsRouteDeps>;
}

export async function proxyAgencyAutomationRunsRoutes(
  app: FastifyInstance,
  opts: ProxyAgencyAutomationRunsOptions = {},
): Promise<void> {
  const deps: AutomationRunsRouteDeps = { ...defaultDeps, ...opts.deps };
  app.addHook('preHandler', sessionMiddleware);
  app.addHook('preHandler', tenantContextMiddleware);
  app.addHook('onRequest', noStoreHook);

  app.get<{ Params: { id: string } }>('/campaigns/:id/automation-runs', {
    preHandler: requirePermission('agency.supervise'),
  }, async (request, reply) => {
    const accountId = accountOrRefuse(request.accountId, reply);
    if (!accountId) return reply;
    if (!(await deps.dialerEnabled(request, reply))) return reply;
    const tenantId = request.tenantId!;

    const forwarded = forwardAllowedQuery(request.query, AGENCY_AUTOMATION_RUNS_QUERY_PARAMS);
    if (!forwarded.ok) return reply.code(400).send(unknownQueryParamsError(forwarded.unknown));
    const parsed = parseAutomationRunsQuery(forwarded.query);
    if (!parsed.ok) return replyValidationFailed(reply, parsed.issues);
    const cursor = readKeysetCursor(request, reply);
    if (cursor === null) return reply;

    const campaign = await accountCampaignOrRefuse(reply, deps.campaign, request.params.id, tenantId, accountId);
    if (!campaign) return reply;

    const page = await deps.runs({
      tenantId,
      accountId,
      campaignId: campaign.id,
      filters: parsed.filters,
      ...(cursor ? { after: cursor } : {}),
      limit: clampLimit(forwarded.query['limit']),
    });
    const now = new Date();
    const body: AgencyAutomationRunsPage = {
      rows: page.rows.map((row) => toAutomationRunRow(row, now)),
      next_cursor: page.next_cursor,
      limit: page.limit,
    };
    return reply.send(body);
  });

  app.get<{ Params: { id: string } }>('/campaigns/:id/automation-checks', {
    preHandler: requirePermission('agency.supervise'),
  }, async (request, reply) => {
    const accountId = accountOrRefuse(request.accountId, reply);
    if (!accountId) return reply;
    if (!(await deps.dialerEnabled(request, reply))) return reply;
    const forwarded = forwardAllowedQuery(request.query, []);
    if (!forwarded.ok) return reply.code(400).send(unknownQueryParamsError(forwarded.unknown));
    const tenantId = request.tenantId!;
    const campaign = await accountCampaignOrRefuse(reply, deps.campaign, request.params.id, tenantId, accountId);
    if (!campaign) return reply;
    // A flag that cannot be read asks MagickVoice nothing, as the link's routes do.
    const on = await deps.automationsEnabled(tenantId, accountId).catch(() => false);
    const body: AgencyCampaignAutomationChecksResponse = {
      rules: on ? await deps.checkRules({ tenantId, accountId }, campaign.automation_rules) : [],
    };
    return reply.send(body);
  });
}
