/*
 * Campaign create, list, the batched summaries read, one campaign, and PATCH. Part of
 * `agency-campaigns.routes.ts`.
 */
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { getTenantId, getAccountId, getOriginator } from '../../middleware/auth.middleware.js';
import { auditLogger } from '../../../audit/audit-logger.js';
import { agencyAgentCallerIdRepository, agencyCampaignRepository } from '../../../db/repositories/agency.repository.js';
import { AGENCY_CALLER_ID_DEDICATED_CODE } from '@magick-agency/contracts/api/agency/agent-caller-id';
import { usableCallerIds } from '../../../agency/pacing/caller-id-pool.js';
import type { AgencyCampaignRecord } from '../../../db/models/agency.model.js';
import type {
  AgencyAssignmentMode,
  AgencyPhoneDisplay,
  AgencyAgentVisibility,
  AgencyCallbackFallback,
  AgencyCampaignStatus,
  AgencyDiallingMode,
  AgencyNoAgentAction,
  AgencyOnUnstaff,
} from '@magick-agency/contracts/agency';
// The two `last_transition_by_*` columns folded into the one wire object. Every
// route here that serves a campaign row goes through it, so the fold has one
// definition — see its header for why it is derived from the record rather than
// an allow-list.
import { formatAgencyCampaignResponse } from '../../responses/agency-campaign.response.js';
import { CONFIG_CHANGE_HEADER, TEMPLATE_APPLY_HEADER } from '../../middleware/headers.js';
import { campaignConfigChange, encodeConfigChange, withCarrierAccountLabels } from '../../../agency/campaign-config-audit.js';
import { telephonyCredentialRepository } from '@magick-agency/db/repositories/telephony-credential.repository';
import {
  CAMPAIGN_CONFIG_COLUMN_DEFAULTS, issuesToDetails, validatePredictiveSettings,
} from '../../../agency/campaign-config.js';
import { replyValidationFailed } from '../helpers/parse-or-400.js';
import { sendRefusal } from '../helpers/refusal.js';
// How many ids one `GET /summaries` may name; the staffing `my-*` routes split
// longer lists into reads of at most this many.
import { CAMPAIGN_SUMMARIES_MAX_IDS } from '../helpers/core-campaign.js';
import { campaignNameIssue } from '../../../agency/campaign-name.js';
import { abandonAnnouncementRejected, analysisProfileRejected, callerIdsIssue, campaignOf, carrierFieldsChanged, carrierRejected, configRejected, gate, orNameTaken, ownedCampaign, replyCarrierRefusal } from './guards.js';
import { contextColumnsRejected, predictiveConditionsRejected, replyPredictiveRefusal } from './guards.js';
import { predictiveFlagOn } from '../../../agency/predictive/flag.js';
import {
  PREDICTIVE_CONDITION_FIELDS, makesPredictive, predictiveConditionsRefusal, predictiveViewAfter, type PredictiveRefusal,
} from '../../../agency/predictive/conditions.js';
import { normalizeAgentScript } from '../../../agency/agent-script.js';
import { storedAutomationRules, trimCallerIds } from '../../../agency/campaign-stored-values.js';
import {
  DEFAULT_CAMPAIGN_PROVIDER,
  serviceCallerIdsJudged,
  servicePinnedRefusalLocked,
  type CampaignCarrierRefusal,
} from '../../../agency/campaign-carrier.js';
import {
  patchNamesSectionField,
  templateApplyRefsOf,
  templateKeptRules,
  templateSourceApplied,
  templateSourceIssue,
  templateSourceRecompute,
  type TemplateSourceRefs,
} from '../../../agency/campaign-templates/template-source.js';
import type { AgencyCampaignTemplateSource } from '@magick-agency/contracts/api/agency/campaign-templates';


/** Every campaign status, as a record so a status added to the type must be added here. */
const CAMPAIGN_STATUSES: Record<AgencyCampaignStatus, true> = {
  draft: true,
  running: true,
  paused: true,
  stopping: true,
  completed: true,
  stopped: true,
};

/**
 * The list route's `status` filter: `undefined` when absent or blank, the
 * statuses when every one is known, `'invalid'` otherwise.
 */
export function parseStatusFilter(raw: unknown): AgencyCampaignStatus[] | undefined | 'invalid' {
  if (raw === undefined || raw === '') return undefined;
  if (typeof raw !== 'string') return 'invalid';
  const parts = [...new Set(raw.split(',').map((s) => s.trim()).filter(Boolean))];
  if (parts.length === 0) return undefined;
  if (!parts.every((s): s is AgencyCampaignStatus => Object.hasOwn(CAMPAIGN_STATUSES, s))) return 'invalid';
  return parts;
}

/**
 * The list route's `archived` filter (AR3): `false` when absent or blank (the campaigns that are
 * not archived), `true` for `true` (only the archived ones), `'invalid'` otherwise. A typo is a
 * 400, never the other list.
 */
export function parseArchivedFilter(raw: unknown): boolean | 'invalid' {
  if (raw === undefined || raw === '') return false;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return 'invalid';
}

/** The statuses in which `assignment_mode` may change (CA10): before the first dial, or paused. */
const ASSIGNMENT_MODE_EDITABLE: ReadonlySet<AgencyCampaignStatus> = new Set(['draft', 'paused']);

/**
 * `assignment_mode` changes only while the campaign is `draft` or `paused`: 409
 * `mode_change_requires_pause` otherwise. This handler is the authority (the public
 * API layer holds no campaign copy and forwards the 409 unchanged).
 *
 * The mode decides which agent pacing pairs with which contact, and a running campaign
 * has agents mid-queue on the old rule: their queue frames, the `unassigned_open` count
 * and a callback's owner were all computed under it. Pausing first drains that and
 * makes the switch a deliberate act. Sending the stored mode again is not a change and
 * is accepted at any status, so a settings form that re-sends every field does not
 * 409 on a running campaign. Every other setting stays patchable at any status.
 *
 * Returns false only when it has already replied.
 */
export function assignmentModeChangeRefused(
  reply: FastifyReply,
  body: Record<string, unknown>,
  campaign: { status: AgencyCampaignStatus; assignment_mode: AgencyAssignmentMode },
): boolean {
  const next = body['assignment_mode'];
  if (next === undefined || next === campaign.assignment_mode) return false;
  if (ASSIGNMENT_MODE_EDITABLE.has(campaign.status)) return false;
  reply.code(409).send({
    error: 'Conflict',
    code: 'mode_change_requires_pause',
    message: `The assignment mode can be changed only while the campaign is a draft or paused; it is ${campaign.status}. Pause it first.`,
  });
  return true;
}

/**
 * DN6: the numbers a PATCH's `caller_ids` (already validated and trimmed) would drop that are
 * dedicated to an agent on this campaign, sorted. Only a number the campaign still has counts
 * (one a direct write already dropped is dropped). `dedicated` is the campaign's effective
 * dedicated numbers (`mapForCampaign`).
 */
export function droppedDedicatedCallerIds(
  campaign: AgencyCampaignRecord,
  dedicated: Iterable<string>,
  next: readonly string[],
): string[] {
  const usable = new Set(usableCallerIds(campaign));
  const kept = new Set(next);
  return [...new Set(dedicated)].filter((n) => usable.has(n) && !kept.has(n)).sort();
}

/** The 409 `caller_id_dedicated`, naming the numbers the PATCH would drop. */
export function replyCallerIdDedicated(reply: FastifyReply, dropped: readonly string[]): FastifyReply {
  return sendRefusal(reply, 409, AGENCY_CALLER_ID_DEDICATED_CODE, dropped.length === 1
    ? `${dropped[0]} is dedicated to an agent on this campaign. Release it from the agent before removing it.`
    : `${dropped.join(', ')} are dedicated to agents on this campaign. Release them from the agents before removing them.`,
  { details: { caller_ids: [...dropped] } });
}

/**
 * The PATCH's write. With `caller_ids`, the dedicated caller ID guard (DN6) and the write are
 * one transaction holding the campaign row `FOR UPDATE` (`updateLocked`): the dedications are
 * read after the lock, against the row as locked, and a dedication PUT (which reads the row
 * `FOR SHARE` and validates the number there) either committed before the lock, and is seen,
 * or waits and then sees the new `caller_ids`. So a number cannot be dedicated as it is
 * dropped, and never silently reactivates when it is added back.
 *
 * `lockedCallerIds` (CR9, `serviceCallerIdsJudged`): the numbers a write leaving the campaign on
 * the service's own account adds. They are re-checked in that same transaction with their rows
 * held `FOR SHARE` (`servicePinnedRefusalLocked`), after the campaign row's lock, so a move of
 * one onto a tenant's account (CR6) either committed first and is refused (`{ carrierRefused }`)
 * or waits for this write and then sees the campaign holding it.
 *
 * A campaign made from a template (`template_source`, CT9) has its record recomputed from the row
 * as written, in the same transaction (`templateSourceRecompute`), when the body names a section
 * field: a section changed away from the template reads `campaign`, one changed back reads the
 * template's source again. Best effort: a template read that fails leaves the record, never fails
 * the PATCH (the record is never read at run time, CT1). A body that names no section field (a
 * rename) cannot change it and reads no template. A template's apply (CT16) names the templates it
 * applies (`applied`): the record is switched to them in the same transaction, and a failure to read
 * them fails the PATCH, so the settings and the record are written together or not at all. Every
 * settings PATCH comes here, the public one and an apply alike. Without any of these, the plain
 * update.
 */
export async function writeCampaignPatch(
  campaign: AgencyCampaignRecord,
  body: Record<string, unknown>,
  applied: TemplateSourceRefs | null = null,
  lockedCallerIds: readonly string[] = [],
  /** `agency_predictive_enabled`, when the route read it (the PATCH makes the campaign predictive on the row it read). */
  predictiveFlag: boolean | null = null,
): Promise<
  | { row: AgencyCampaignRecord | null }
  | { refused: string[] }
  | { carrierRefused: CampaignCarrierRefusal }
  | { predictiveRefused: PredictiveRefusal }
  | { predictiveInvalid: Record<string, string> }
> {
  const recordAfter = applied
    ? await templateSourceApplied(campaign, applied)
    : patchNamesSectionField(body) ? await templateSourceRecompute(campaign) : null;
  // Predictive dialling's conditions, judged on the row as locked (docs/predictive.md PR33): judged
  // on the row the route read, two PATCHes at once (one clearing the clip, the other making the
  // campaign predictive; one asking `strict`, the other predictive) would each pass on its own.
  // Only a PATCH that names a field the conditions read can be refused by them. The target and
  // the pause limit too: two PATCHes at once (one raising the target, one lowering the limit; one
  // making the campaign predictive, one lowering the limit) would each pass on its own and meet
  // the CHECK together (final review).
  const predictiveRecheck = PREDICTIVE_CONDITION_FIELDS.some((f) => f in body)
    || 'predictive_target_abandoned_pct' in body || 'abandonment_ceiling_pct' in body;
  if (!('caller_ids' in body) && !recordAfter && lockedCallerIds.length === 0 && !predictiveRecheck) {
    return { row: await agencyCampaignRepository.update(campaign.id, body) };
  }
  const next = 'caller_ids' in body ? body.caller_ids as string[] : null;
  type Refused =
    | { dedicated: string[] } | { carrier: CampaignCarrierRefusal }
    | { predictive: PredictiveRefusal } | { predictiveInvalid: Record<string, string> };
  const written = await agencyCampaignRepository.updateLocked<Refused>(campaign.id, body, async (row, client) => {
    if (predictiveRecheck) {
      // The target under the pause limit, on the row as locked.
      const issues = validatePredictiveSettings(body, row);
      if (issues.length > 0) return { predictiveInvalid: issuesToDetails(issues) };
      const after = predictiveViewAfter(row, body);
      // The flag, when the PATCH makes the campaign predictive on the row as locked: the route's
      // reading, or (it made it predictive only here: another PATCH switched it to power
      // meanwhile) read now, the one case that costs a read under the lock.
      const flagEnabled = makesPredictive(row, after)
        ? predictiveFlag ?? await predictiveFlagOn({ tenantId: row.tenant_id, accountId: row.account_id })
        : true;
      const refusal = predictiveConditionsRefusal({ stored: row, body, after, flagEnabled });
      if (refusal) return { predictive: refusal };
    }
    // CR9 under the numbers' `FOR SHARE` (after the campaign row's lock, the order every
    // campaign write takes them in): a move onto a tenant's account cannot commit beside it.
    const carrier = await servicePinnedRefusalLocked(client, lockedCallerIds);
    if (carrier) return { carrier };
    if (next === null) return null;
    const dedicated = await agencyAgentCallerIdRepository.mapForCampaign(row.id, client);
    const dropped = droppedDedicatedCallerIds(row, dedicated.values(), next);
    return dropped.length > 0 ? { dedicated: dropped } : null;
  }, ...(recordAfter ? [recordAfter] : []));
  if (!('refused' in written)) return written;
  if ('predictive' in written.refused) return { predictiveRefused: written.refused.predictive };
  if ('predictiveInvalid' in written.refused) return { predictiveInvalid: written.refused.predictiveInvalid };
  return 'carrier' in written.refused ? { carrierRefused: written.refused.carrier } : { refused: written.refused.dedicated };
}

/** Registered by `agencyCampaignRoutes` on its own instance, after its `authMiddleware`. */
export async function registerCampaignCrudRoutes(app: FastifyInstance): Promise<void> {
  // ── POST /api/v1/agency-campaigns ────────────────────────────────────────
  app.post('/', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(await gate(request, reply))) return reply;
    const body = request.body as Record<string, unknown> | undefined;
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    const callerIdsError = callerIdsIssue(body?.caller_ids);

    const nameError = campaignNameIssue(name);
    if (nameError || callerIdsError) {
      return replyValidationFailed(reply, {
        ...(nameError ? { name: nameError } : {}),
        ...(callerIdsError ? { caller_ids: callerIdsError } : {}),
      });
    }
    const callerIds = trimCallerIds(body!.caller_ids as string[]);

    // Before the announcement lookup: this is pure and costs no round trip, and a
    // body that is going to be refused should not spend a DB read first.
    //
    // The base is the schema's COLUMN DEFAULTS, not `{}` — an omitted window
    // side becomes the default rather than nothing, so `{ calling_window_start:
    // '20:00' }` alone stores 20:00–20:00 and never dials. Validating the body in
    // isolation cannot see that, and the default path is the ordinary one.
    //
    // MV142 (amended): a create has no stored rules, so every value name is new, except where the
    // rules are a template's (`templateKeptRules`): a dotted name the template kept is kept on the
    // campaign made from it too, its run skipped as MV150 says.
    const kept = templateKeptRules(body);
    if (await configRejected(request, reply, body, kept ? { ...CAMPAIGN_CONFIG_COLUMN_DEFAULTS, kept_automation_rules: kept } : CAMPAIGN_CONFIG_COLUMN_DEFAULTS)) return reply;

    // Campaign templates (CT9): the record of the template the public create filled the body from.
    // Only the public layer writes it (it takes out any a client sent, `create-fill.ts`); a
    // malformed one is refused, never stored.
    const templateSource = body?.template_source ?? null;
    if (templateSource !== null) {
      const issue = templateSourceIssue(templateSource);
      if (issue) return replyValidationFailed(reply, { template_source: issue });
    }

    if (await abandonAnnouncementRejected(request, reply, body?.abandon_announcement_id)) return reply;

    if (await analysisProfileRejected(request, reply, body?.analysis_profile_id)) return reply;

    // The carrier account it dials on. Omitted, the campaign is on the service's own
    // carrier (the column DEFAULT) with no credential; named, it is judged in full.
    const telephonyProvider = body?.telephony_provider ?? DEFAULT_CAMPAIGN_PROVIDER;
    const telephonyCredentialId = body?.telephony_credential_id ?? null;
    const carrierEffective = {
      telephony_provider: telephonyProvider, telephony_credential_id: telephonyCredentialId, caller_ids: callerIds,
    };
    if (await carrierRejected(request, reply, { ...body, caller_ids: callerIds }, carrierEffective)) return reply;
    // CR9 again, in the INSERT's transaction, with the numbers' rows held `FOR SHARE`: a move of
    // one onto a tenant's account cannot commit beside the create (`servicePinnedRefusalLocked`).
    const lockedCallerIds = serviceCallerIdsJudged(carrierEffective, carrierFieldsChanged({ ...body, caller_ids: callerIds }));

    // Predictive dialling (docs/predictive.md §3): a create in predictive needs the flag, a shared
    // list, a carrier that cancels ringing and a clip (`predictive/conditions.ts`). A power create
    // reads nothing more. After the carrier and the clip are judged, so each is known to be one
    // this account may use.
    if (await predictiveConditionsRejected(request, reply, null, body ?? {},
      predictiveViewAfter(null, body ?? {}, telephonyProvider as string))) return reply;

    const input: Parameters<typeof agencyCampaignRepository.create>[0] = {
      tenant_id: getTenantId(request),
      account_id: getAccountId(request),
      name,
      caller_ids: callerIds,
      telephony_provider: telephonyProvider as string,
      telephony_credential_id: telephonyCredentialId as string | null,
      calling_window_start: body?.calling_window_start as string | undefined,
      calling_window_end: body?.calling_window_end as string | undefined,
      calling_days: body?.calling_days as number[] | undefined,
      default_timezone: body?.default_timezone as string | undefined,
      wrapup_seconds: body?.wrapup_seconds as number | undefined,
      wrapup_auto_return: body?.wrapup_auto_return as boolean | undefined,
      // Omitted ⇒ `false`, the column DEFAULT (0008). Shape-checked by `configRejected`.
      allow_wrapup_redial: body?.allow_wrapup_redial as boolean | undefined,
      // Contact assignment and agent retry (0009). Omitted ⇒ the column DEFAULTs
      // (`AGENCY_CONTACT_ASSIGNMENT_DEFAULTS`); shape-checked by `configRejected`.
      assignment_mode: body?.assignment_mode as AgencyAssignmentMode | undefined,
      on_unstaff: body?.on_unstaff as AgencyOnUnstaff | undefined,
      callback_owner_grace_minutes: body?.callback_owner_grace_minutes as number | undefined,
      callback_fallback: body?.callback_fallback as AgencyCallbackFallback | undefined,
      allow_agent_retry: body?.allow_agent_retry as boolean | undefined,
      agent_retry_rounds: body?.agent_retry_rounds as number | undefined,
      agent_retry_cooldown_minutes: body?.agent_retry_cooldown_minutes as number | undefined,
      retry_policy: body?.retry_policy,
      disposition_catalog: body?.disposition_catalog,
      // Automatic outcomes (0022). Omitted ⇒ `{}`; checked against the catalog by `configRejected`.
      outcome_dispositions: body?.outcome_dispositions,
      // Automation rules (0079, MV33). Omitted ⇒ `[]`; shape and codes checked by `configRejected`.
      automation_rules: storedAutomationRules(body?.automation_rules),
      // Inbound sticky routing (0024). Omitted ⇒ `true`; shape-checked by `configRejected`.
      inbound_sticky_enabled: body?.inbound_sticky_enabled as boolean | undefined,
      // The agent station's settings (0056), each shape-checked by `configRejected`: the daily
      // target (BE-2; omitted or null ⇒ none), the number display (AS9; omitted ⇒ `full`) and the
      // script (BE-8, stored with its texts trimmed as the PATCH stores it; omitted ⇒ none).
      daily_target_calls: body?.daily_target_calls as number | null | undefined,
      phone_display: body?.phone_display as AgencyPhoneDisplay | undefined,
      // AS24: whether the campaign's call tones play; omitted ⇒ `true`, the column DEFAULT.
      call_tones: body?.call_tones as boolean | undefined,
      // AV: what agents can see; omitted ⇒ `{}`, the column DEFAULT (every key its default).
      agent_visibility: body?.agent_visibility as AgencyAgentVisibility | undefined,
      agent_script: body?.agent_script !== undefined ? normalizeAgentScript(body.agent_script) : undefined,
      context_display: body?.context_display,
      // The break catalog (LF6), stored as the PATCH stores it and checked by the same rule
      // (`validateBreakReasons`, in `configRejected` above). Omitted ⇒ `[]`: the built-in reasons.
      break_reasons: body?.break_reasons,
      // Campaign templates (0067, CT9): checked above; omitted ⇒ NULL, made without a template.
      template_source: templateSource as AgencyCampaignTemplateSource | null,
      record_calls: body?.record_calls as boolean | undefined,
      analysis_profile_id: (body?.analysis_profile_id as string | null) ?? null,
      abandon_announcement_id: (body?.abandon_announcement_id as string | null) ?? null,
      // Omitted ⇒ the repository applies
      // `DEFAULT_ABANDONMENT_CEILING_PCT`, which is also the column's DEFAULT.
      abandonment_ceiling_pct: body?.abandonment_ceiling_pct as number | undefined,
      // The abandonment grace (0075, AG2), checked by `configRejected` (whole seconds 1–5, in ms).
      // Omitted ⇒ `DEFAULT_ABANDONMENT_GRACE_MS`, the column's DEFAULT.
      abandonment_grace_ms: body?.abandonment_grace_ms as number | undefined,
      // Predictive dialling (0096, docs/predictive.md §5): bounds checked by `configRejected`, the
      // conditions above. Omitted ⇒ the column DEFAULTs (`AGENCY_PREDICTIVE_CAMPAIGN_DEFAULTS`): power.
      dialling_mode: body?.dialling_mode as AgencyDiallingMode | undefined,
      predictive_ceiling: body?.predictive_ceiling as number | undefined,
      predictive_target_abandoned_pct: body?.predictive_target_abandoned_pct as number | undefined,
      predictive_min_agents: body?.predictive_min_agents as number | undefined,
      no_agent_action: body?.no_agent_action as AgencyNoAgentAction | undefined,
      machine_detection: body?.machine_detection as boolean | undefined,
      // The originator: the signed-in creator's user id when the public layer
      // creates it (IN8), any other caller's label verbatim, NULL with none.
      created_by: getOriginator(request) ?? null,
    };
    const created = await orNameTaken(reply, name, async () => (lockedCallerIds.length === 0
      ? { row: await agencyCampaignRepository.create(input) }
      : agencyCampaignRepository.createLocked(input, (client) => servicePinnedRefusalLocked(client, lockedCallerIds))));
    if (created === null) return reply;
    if ('refused' in created) return replyCarrierRefusal(reply, created.refused);
    const campaign = created.row;

    auditLogger.log({
      tenantId: campaign.tenant_id, accountId: campaign.account_id,
      eventType: 'agency_campaign.created', eventCategory: 'call', severity: 'info',
      actor: getOriginator(request) ?? 'system:api',
      eventData: { campaign_id: campaign.id, name: campaign.name },
    });
    return reply.code(201).send(formatAgencyCampaignResponse(campaign));
  });

  // ── GET /api/v1/agency-campaigns ─────────────────────────────────────────
  //
  // `status` is an optional comma-separated filter (`?status=running,paused`).
  // It narrows `total` too, so a caller can page through just those. An unknown
  // value is a 400 rather than an empty list: a typo must not read as "nothing
  // is running".
  //
  // `archived` (AR3): absent or `false` lists the campaigns that are not archived, `true` only the
  // archived ones (newest archived first). It narrows `total` as `status` does.
  app.get('/', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(await gate(request, reply))) return reply;
    const q = request.query as { limit?: string; offset?: string; status?: string; archived?: string };
    const limit = Math.min(Math.max(Number(q?.limit ?? 50) || 50, 1), 100);
    const offset = Math.max(Number(q?.offset ?? 0) || 0, 0);
    const statuses = parseStatusFilter(q?.status);
    if (statuses === 'invalid') {
      return replyValidationFailed(reply, { status: `must be a comma-separated list of: ${Object.keys(CAMPAIGN_STATUSES).join(', ')}` });
    }
    const archived = parseArchivedFilter(q?.archived);
    if (archived === 'invalid') {
      return replyValidationFailed(reply, { archived: 'must be true or false' });
    }
    const { rows, total } = await agencyCampaignRepository.list(
      getTenantId(request), getAccountId(request), limit, offset, statuses, archived,
    );
    return reply.send({
      campaigns: rows.map(formatAgencyCampaignResponse),
      total, limit, offset,
    });
  });

  // ── GET /api/v1/agency-campaigns/summaries?ids=<id>,<id> ─────────────────
  //
  // `{ campaigns: [{ id, name, status }] }` for the named campaigns this tenant AND
  // account own — `requireOwned`'s rule over a set, in one statement
  // (`findOwnedSummaries`). An id that is unknown or owned elsewhere is absent, so a
  // foreign id and a missing one stay indistinguishable. Gated like every read.
  // The staffing plugin's `my-*` routes label an agent's assignments with it in one
  // round trip instead of one campaign read per assignment. A static segment, so the
  // router never hands it to `/:id`.
  app.get('/summaries', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(await gate(request, reply))) return reply;
    const raw = (request.query as { ids?: unknown } | undefined)?.ids;
    const ids = typeof raw === 'string'
      ? raw.split(',').map((id) => id.trim()).filter((id) => id.length > 0)
      : [];
    if (ids.length > CAMPAIGN_SUMMARIES_MAX_IDS) {
      return replyValidationFailed(reply, { ids: `at most ${CAMPAIGN_SUMMARIES_MAX_IDS} campaign ids per request` });
    }
    const campaigns = await agencyCampaignRepository.findOwnedSummaries(
      ids, getTenantId(request), getAccountId(request),
    );
    return reply.send({ campaigns });
  });

  // ── GET /api/v1/agency-campaigns/:id ─────────────────────────────────────
  app.get<{ Params: { id: string } }>('/:id', {
    preHandler: ownedCampaign({ gated: true }),
  }, async (request, reply) => {
    const campaign = campaignOf(request);
    return reply.send(formatAgencyCampaignResponse(campaign));
  });

  /**
   * Partial update of campaign configuration.
   *
   * PATCH only. Every field is optional and this is a partial update, which PUT
   * misdescribes, so there is deliberately no PUT alias: an alias the proxy layer
   * calls would be the real interface, not a transition, and would reach
   * customer-facing docs as one.
   *
   * `status` is deliberately NOT patchable: lifecycle goes through the four
   * transition routes, so a config edit can never race the pacing leader's
   * `running → completed` / `stopping → stopped` writes.
   */
  const patchHandler = async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const campaign = campaignOf(request);

    const body = { ...(request.body as Record<string, unknown> | undefined) };
    // A template's apply (CT16) names the templates whose record the write stores with the settings.
    const applied = templateApplyRefsOf(request.headers[TEMPLATE_APPLY_HEADER]);
    if (applied === 'invalid') {
      return replyValidationFailed(reply, { template_source: 'the applied template is not one' });
    }
    if ('status' in body) {
      return replyValidationFailed(reply, { status: 'status is not editable — use /start, /pause, /resume or /stop' });
    }
    // A rename is stored trimmed, as a create is. A taken name is the write's to refuse (CN1).
    if ('name' in body) {
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      const nameError = campaignNameIssue(name, campaign.name);
      if (nameError) return replyValidationFailed(reply, { name: nameError });
      body.name = name;
    }
    // Checked on the PATCH too, not just create — for the same reason as the
    // apology below: config is the thing an operator edits *after* the campaign
    // exists, so a create-only validator guards the least likely path.
    //
    // The base is the STORED campaign, so the cross-field window rule is evaluated
    // on the effective result, which is why the enforcement belongs here, beside
    // the row, rather than at the proxy route.
    // `caller_ids` is checked on PATCH as well as create, so a campaign cannot be
    // broken after the fact — and `caller_ids` is not part of
    // `validateAgencyCampaignConfig`'s remit (that validator owns the retry/window/
    // disposition invariants), so nothing else catches it. The pacing engine
    // halts on an unusable pool instead of throwing mid-tick, but a campaign that
    // silently stops dialing on a config edit is still the wrong answer: the
    // operator finds out from a dial counter that stopped moving, and the refusal
    // belongs at the edit. Same helper as create, so the two cannot drift.
    if ('caller_ids' in body) {
      const issue = callerIdsIssue(body.caller_ids);
      if (issue) {
        return replyValidationFailed(reply, { caller_ids: issue });
      }
      body.caller_ids = trimCallerIds(body.caller_ids as string[]);
    }

    // AS19: this also checks the script's keys against the card both ways (`agentScriptIssues`,
    // the stored row as the base). Accepted race (AS19 R3, not fixed): the base is read before
    // `writeCampaignPatch` takes the row's lock, so two PATCHes at once, one dropping a fact and
    // one adding that fact's `{key}` to the script, can each pass against the old row and leave a
    // script naming a key the card no longer has. The clients then show the `{word}` as written,
    // and a later save that sends the script is refused until the key is taken out or put back.
    //
    // MV142 (amended): the stored rules keep their value names. An apply's rules (CT16) are the
    // template's as filled in, so the names the template kept are kept too, as at New campaign.
    const base = applied !== null && body['automation_rules'] !== undefined
      ? { ...campaign, kept_automation_rules: body['automation_rules'] }
      : campaign;
    if (await configRejected(request, reply, body, base)) return reply;
    // BE-6: the roles and types against the campaign's customer list, after the shape check.
    if (await contextColumnsRejected(reply, body, campaign)) return reply;
    // BE-8: the script is stored with its texts trimmed (the rules counted them trimmed).
    if ('agent_script' in body) body.agent_script = normalizeAgentScript(body.agent_script);
    // MV174: the automations' names as stored, a rule that sends none keeping its own.
    if ('automation_rules' in body) body.automation_rules = storedAutomationRules(body.automation_rules, campaign.automation_rules);

    // After the shape check, so a malformed mode is the 400 that names the field.
    if (assignmentModeChangeRefused(reply, body, campaign)) return reply;

    // The carrier account, judged on the campaign as it will be after this PATCH: moving
    // to the service's carrier must clear the credential (`telephony_credential_id: null`),
    // moving to a tenant's carrier must name an active one and that account's numbers.
    const carrierEffective = {
      telephony_provider: 'telephony_provider' in body ? body.telephony_provider : campaign.telephony_provider,
      telephony_credential_id: 'telephony_credential_id' in body ? body.telephony_credential_id : campaign.telephony_credential_id,
      caller_ids: (body.caller_ids as string[] | undefined) ?? campaign.caller_ids,
    };
    if (await carrierRejected(request, reply, body, carrierEffective, campaign)) return reply;
    // What CR9 judged, re-checked in the write's transaction under lock (`writeCampaignPatch`).
    const lockedCallerIds = serviceCallerIdsJudged(carrierEffective, carrierFieldsChanged(body), campaign);

    if ('abandon_announcement_id' in body
      && await abandonAnnouncementRejected(request, reply, body.abandon_announcement_id)) return reply;
    // Guarded on presence, like the apology above: a PATCH that does not mention
    // the profile must not 403 merely because `agency_call_analysis` is off.
    if ('analysis_profile_id' in body
      && await analysisProfileRejected(request, reply, body.analysis_profile_id)) return reply;
    // Predictive dialling (docs/predictive.md §3) is judged at the write, on the row as locked
    // (`writeCampaignPatch`, PR33), so after every refusal above. Its flag is read here, outside
    // the lock, when the PATCH makes the campaign predictive on the row read (PD1).
    const predictiveFlag = makesPredictive(campaign, predictiveViewAfter(campaign, body))
      ? await predictiveFlagOn({ tenantId: campaign.tenant_id, accountId: campaign.account_id })
      : null;
    // DN6: never drop a dedicated caller ID. Checked at the write, under the campaign row's
    // lock (`writeCampaignPatch`), so after every other refusal.
    const written = await orNameTaken(reply, typeof body.name === 'string' ? body.name : campaign.name,
      () => writeCampaignPatch(campaign, body, applied, lockedCallerIds, predictiveFlag));
    if (written === null) return reply;
    if ('carrierRefused' in written) return replyCarrierRefusal(reply, written.carrierRefused);
    if ('predictiveInvalid' in written) return replyValidationFailed(reply, written.predictiveInvalid);
    if ('predictiveRefused' in written) return replyPredictiveRefusal(reply, written.predictiveRefused);
    if ('refused' in written) return replyCallerIdDedicated(reply, written.refused);
    const updated = written.row;
    // `update` can only return null if the row vanished between the ownership
    // check and the write — a delete racing an edit. 404 rather than serving
    // `null` as a campaign.
    if (!updated) {
      return reply.code(404).send({
        error: 'Not Found', code: 'campaign_not_found', message: 'Campaign not found',
      });
    }
    const response = formatAgencyCampaignResponse(updated);
    // What changed, for the public route's `agency_campaign.config_changed` row (IN8):
    // this handler is the one place holding the row before AND after the write.
    // Compared over the body's own keys (the caller's, before `caller_ids` trimming).
    const change = campaignConfigChange(
      request.body, formatAgencyCampaignResponse(campaign), response,
    );
    if (change) {
      // The carrier account by its label, never its id (read only when it changed).
      const tenantId = getTenantId(request);
      const labelled = await withCarrierAccountLabels(change, async (credentialId) => {
        const credential = await telephonyCredentialRepository.findById(credentialId);
        return credential && credential.tenant_id === tenantId ? credential.label : null;
      });
      reply.header(CONFIG_CHANGE_HEADER, encodeConfigChange(labelled));
    }
    return reply.send(response);
  };
  app.patch<{ Params: { id: string } }>('/:id', { preHandler: ownedCampaign({ gated: true }) }, patchHandler);
}
