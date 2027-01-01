/*
 * The internal campaign routes' shared guards: the dialer feature `gate`, `requireOwned`
 * and the route-level `ownedCampaign` preHandler, and the config refusals the create, the
 * PATCH and the retry create share. Part of `agency-campaigns.routes.ts`.
 */
import type { FastifyRequest, FastifyReply, preHandlerAsyncHookHandler } from 'fastify';
import { getTenantId, getAccountId } from '../../middleware/auth.middleware.js';
import { getDiallingPolicyReader } from '../../../seams/dialling-policy.js';
import { getFeatureFlagService, FLAGS } from '../../../feature-flags/index.js';
import { agencyCampaignRepository } from '../../../db/repositories/agency.repository.js';
import { announcementRepository } from '@magick-agency/db/repositories/announcement.repository';
import { preflightAnalysisProfile } from '../../../analysis/profile-preflight.js';
import { campaignImportLineage, type AgencyCampaignRecord } from '../../../db/models/agency.model.js';
import { issuesToDetails, validateAgencyCampaignConfig, type CampaignConfigBase } from '../../../agency/campaign-config.js';
import { replyValidationFailed } from '../helpers/parse-or-400.js';
import {
  campaignCarrierRefusal,
  type CampaignCarrierChanged,
  type CampaignCarrierEffective,
  type CampaignCarrierOptions,
  type CampaignCarrierRefusal,
  type CampaignCarrierStored,
} from '../../../agency/campaign-carrier.js';
import { canonicalContextColumns, contextDisplayIssues, namesContextColumns } from '../../../agency/customer-facts.js';
import { agencyIngestJobRepository } from '../../../agency/agency-ingest-job.repository.js';
import {
  makesPredictive,
  predictiveConditionsRefusal,
  type PredictiveCampaignStored,
  type PredictiveCampaignView,
  type PredictiveRefusal,
} from '../../../agency/predictive/conditions.js';
import { predictiveFlagOn } from '../../../agency/predictive/flag.js';
import { sendRefusal } from '../helpers/refusal.js';
import { isCampaignNameTaken } from '../../../agency/campaign-name.js';
import { isDeadlock } from '@magick-agency/db/pg-errors';
import { AGENCY_CAMPAIGN_NAME_TAKEN_CODE } from '@magick-agency/contracts/errors';

/**
 * Every route is behind the flag — **except the two that reduce activity**.
 *
 * ── Why `/stop` and `/pause` are not gated ──────────────────────────────────
 *
 * `agency_dialer_enabled` is the kill switch, and the pacing engine honours it
 * (a running campaign is dropped within one supervise pass). But a kill switch
 * that also removes the off button is not a kill switch: with every lifecycle
 * route gated, turning the flag off would leave the campaign row stuck in
 * `running` forever, its supervisor unable to stop it, and the only way to reach
 * the Stop button being to re-enable the dialer for the whole account — i.e. to
 * turn dialing back on in order to turn it off.
 *
 * The line is **what a control does to dialing volume**, not what it is — but
 * "reduces dialing" is necessary and NOT sufficient. A control may be ungated
 * only if it also leaves the campaign in a state that reaches its own end without
 * the flag coming back, and **that half is the engine's to deliver, not this
 * file's.** Narrowing the status list below cannot deliver it: what would strand
 * a stopped campaign is not the status it came from but a pacing supervisor that
 * dropped flag-gated campaigns wholesale, leaving nothing to run `maybeFinalize`.
 * `PacingEngine` leads a `stopping` campaign regardless of the flag (dialing
 * refused at the dial site, not merely absent) and drains it on live attempts
 * rather than on the roster, so `stopping → stopped` completes on its own.
 *   - `/stop` from `running`/`paused` — reduces dialing, and the drain finishes
 *     without the flag. Ungated.
 *   - `/stop` from `draft` — REFUSED (409), see the route. Not for safety: a
 *     draft has nothing to stop, and the operator wants delete.
 *   - `/pause` — only reachable from `running`, reduces dialing, and `paused` is
 *     fully recoverable. Ungated.
 *   - `/start`, `/resume` — begin dialing for a tenant the platform believes has
 *     no dialer. Gated.
 *   - create, `PATCH`, and the reads — gated, because the flag's other job is to
 *     make the feature *absent* for a tenant who has not bought it, and a 403 on
 *     a read is the honest answer for a surface they should not see. An operator
 *     who needs to stop a campaign already holds its id (the console had it
 *     before the flag flipped), and `/stop` needs nothing else.
 */
export async function gate(request: FastifyRequest, reply: FastifyReply): Promise<boolean> {
  const enabled = await getFeatureFlagService().isEnabled(FLAGS.agency_dialer_enabled, {
    tenantId: getTenantId(request), accountId: getAccountId(request),
  });
  if (!enabled) {
    reply.code(403).send({ error: 'Feature Not Enabled', code: 'feature_disabled', message: 'Agency dialer is not enabled for this account.' });
    return false;
  }
  return true;
}

/**
 * The caller-ID pool must be a non-empty array of non-blank strings.
 *
 * **Length is not the real check.** `caller_ids: ['']` satisfies "at least one",
 * and `pickCallerId` then returns `''` — falsy, so the pacing engine takes its
 * no-caller-IDs halt and reports "has no caller IDs" about a campaign that has
 * one, which is a genuinely confusing thing to hand an operator. `caller_ids:
 * [123]` would be stored as-is and reach the dial.
 *
 * Deliberately shape-only. Ownership is checked by `carrierRejected` for a campaign on
 * a tenant's own carrier account (its caller IDs must be that account's synced numbers);
 * a campaign on the service's own account is not checked against the tenant's numbers.
 *
 * Returns the reason it is bad, or null when it is fine.
 */
export function callerIdsIssue(value: unknown): string | null {
  if (!Array.isArray(value) || value.length === 0) return 'at least one caller ID is required';
  // `.trim()` because a whitespace-only entry is the same defect as an empty one
  // and arrives from the same place — a text input or a CSV cell.
  if (!value.every((id) => typeof id === 'string' && id.trim().length > 0)) {
    return 'every caller ID must be a non-empty string';
  }
  return null;
}

export async function requireOwned(
  request: FastifyRequest<{ Params: { id: string } }>,
  reply: FastifyReply,
): Promise<AgencyCampaignRecord | null> {
  const campaign = await agencyCampaignRepository.findById(request.params.id);
  if (!campaign || campaign.tenant_id !== getTenantId(request) || campaign.account_id !== getAccountId(request)) {
    reply.code(404).send({ error: 'Not Found', code: 'campaign_not_found', message: 'Campaign not found' });
    return null;
  }
  return campaign;
}

/**
 * The campaign a route acts on, proved once per request by its `ownedCampaign`
 * preHandler and read by the handler with {@link campaignOf}.
 */
const ownedCampaigns = new WeakMap<FastifyRequest, AgencyCampaignRecord>();

/**
 * The route-level preHandler every `/:id…` route here carries: the feature `gate`
 * (unless `gated: false` — `/stop` and `/pause` only, see `gate`), then
 * `requireOwned`, in that order, each answering its own refusal. Runs after this
 * plugin's `authMiddleware`, exactly where the two calls used to open each handler.
 */
export function ownedCampaign(opts: { gated: boolean }): preHandlerAsyncHookHandler {
  return async (request, reply) => {
    if (opts.gated && !(await gate(request, reply))) return reply;
    const campaign = await requireOwned(request as FastifyRequest<{ Params: { id: string } }>, reply);
    if (!campaign) return reply;
    ownedCampaigns.set(request, campaign);
    return undefined;
  };
}

/** The campaign {@link ownedCampaign} proved for this request; a throw is a wiring defect. */
export function campaignOf(request: FastifyRequest): AgencyCampaignRecord {
  const campaign = ownedCampaigns.get(request);
  if (!campaign) throw new Error('agency campaign route registered without its ownedCampaign preHandler');
  return campaign;
}

/**
 * Refuse a config that would be stored happily and then behave wrongly.
 *
 * **This is enforcement, not a nicety.** The public API layer's own validator
 * (`agency/agency-campaign-config.ts`) runs on its proxy path only; this one runs
 * at the write, whatever reached it. The invariants are consumed by the retry
 * engine and the calling-hours gate, so this is where they have to hold.
 *
 * Returns false only when it has already replied.
 */
export async function configRejected(
  request: FastifyRequest,
  reply: FastifyReply,
  body: unknown,
  base: CampaignConfigBase,
): Promise<boolean> {
  const issues = validateAgencyCampaignConfig(body, base, {
    ...(await abandonmentCapFor(request, body)),
  });
  if (issues.length === 0) return false;
  replyValidationFailed(reply, issuesToDetails(issues));
  return true;
}

/**
 * SEC17: the tenant's maximum pause limit, read only when the body sets one (the tenant's
 * dialling policy, 10% unless a super admin raised it). A read that fails throws: the write is
 * refused (5xx) rather than stored unchecked.
 */
async function abandonmentCapFor(
  request: FastifyRequest,
  body: unknown,
): Promise<{ maxAbandonmentCeilingPct?: number }> {
  if (body === null || typeof body !== 'object' || (body as Record<string, unknown>)['abandonment_ceiling_pct'] === undefined) {
    return {};
  }
  const policy = await getDiallingPolicyReader().forTenant(getTenantId(request));
  return { maxAbandonmentCeilingPct: policy.maxAbandonmentCeilingPct };
}

/**
 * Run a write that gives a campaign `name`. When another campaign of the account has it (CN1, the
 * database's unique index, so two creates at once are judged as one after the other), answers 409
 * with the sentence on the name field too and returns null: the caller returns the reply.
 */
export async function orNameTaken<T extends object>(
  reply: FastifyReply, name: string, write: () => Promise<T>,
): Promise<T | null> {
  try {
    try {
      return await write();
    } catch (err) {
      // Two campaigns taking each other's name at once wait on each other, and Postgres ends one of
      // the two with a deadlock. Nothing of it was written: once more, and the rule answers.
      if (!isDeadlock(err)) throw err;
      return await write();
    }
  } catch (err) {
    if (!isCampaignNameTaken(err)) throw err;
    const message = `There is already a campaign called "${name}" in this account. Choose another name.`;
    sendRefusal(reply, 409, AGENCY_CAMPAIGN_NAME_TAKEN_CODE, message, { details: { name: message } });
    return null;
  }
}

/** Which of the three carrier fields `body` carries: what `campaignCarrierRefusal` judges. */
export function carrierFieldsChanged(body: Record<string, unknown>): CampaignCarrierChanged {
  return { provider: 'telephony_provider' in body, credential: 'telephony_credential_id' in body, callerIds: 'caller_ids' in body };
}

/** Send a carrier refusal: a 400 naming fields, or its coded 404/409. */
export function replyCarrierRefusal(reply: FastifyReply, refusal: CampaignCarrierRefusal): FastifyReply {
  if (refusal.kind === 'validation') return replyValidationFailed(reply, refusal.details);
  return reply.code(refusal.status).send({
    error: refusal.status === 404 ? 'Not Found' : 'Conflict', code: refusal.code, message: refusal.message,
  });
}

/**
 * Refuse a write that would leave the campaign on a carrier account it may not dial on
 * (`campaignCarrierRefusal`: the carrier active, a tenant-account carrier pinned to an
 * active credential of this tenant, its caller IDs that credential's numbers, a service
 * account's none pinned to a credential, CR9). `effective` is the campaign after the write;
 * `body` is what the caller sent, which decides what is judged; `stored` is the campaign
 * before it (null on a create), so caller IDs already in its pool on the same carrier
 * account are not re-judged; `opts` as `campaignCarrierRefusal` takes them (a retry judges a
 * service pool whole). Returns false only when it has already replied. The write then
 * re-checks CR9 under lock (`servicePinnedRefusalLocked` over `serviceCallerIdsJudged`).
 */
export async function carrierRejected(
  request: FastifyRequest,
  reply: FastifyReply,
  body: Record<string, unknown>,
  effective: CampaignCarrierEffective,
  stored: CampaignCarrierStored | null = null,
  opts: CampaignCarrierOptions = {},
): Promise<boolean> {
  const refusal = await campaignCarrierRefusal(
    { tenantId: getTenantId(request), accountId: getAccountId(request) },
    effective,
    carrierFieldsChanged(body),
    stored,
    opts,
  );
  if (!refusal) return false;
  replyCarrierRefusal(reply, refusal);
  return true;
}

/**
 * Validate `abandon_announcement_id` at CONFIG time.
 *
 * The resolver deliberately fails quiet at dial time — a customer has already
 * answered by then, so "not found" and "not configured" take the same path and
 * neither may throw. That is right for the call and useless for the operator: it
 * means a typo'd or cross-tenant id is invisible until the first abandoned call
 * silently plays nothing. So the ownership check lives here, where a mistake is
 * a 404 someone can read, and it is **scoped** — an id belonging to another
 * tenant would otherwise be a route to playing their recorded audio to our
 * customer, since the dial-time resolver looks up by id alone.
 *
 * `null` is always accepted: it is how an operator clears the apology.
 * Returns false only when it has already replied.
 */
export async function abandonAnnouncementRejected(
  request: FastifyRequest,
  reply: FastifyReply,
  value: unknown,
): Promise<boolean> {
  if (value === undefined || value === null) return false;
  if (typeof value !== 'string' || value.trim() === '') {
    replyValidationFailed(reply, { abandon_announcement_id: 'must be an announcement id, or null to clear it' });
    return true;
  }
  const announcement = await announcementRepository.findActiveByIdScoped(
    value, getTenantId(request), getAccountId(request),
  );
  if (!announcement) {
    reply.code(404).send({
      error: 'Not Found',
      code: 'announcement_not_found',
      message: 'abandon_announcement_id does not name an active announcement on this account.',
    });
    return true;
  }
  return false;
}

/**
 * Refuse an `analysis_profile_id` that is not this account's active profile,
 * through the shared `preflightAnalysisProfile`, so the rule has one definition.
 *
 * The campaign is the writer of that column for its legs: `agency-dialer`
 * passes `campaign.analysis_profile_id` into `createBridgedCall`, which stamps
 * it onto the leg. The end-of-call gate resolves it with the unscoped
 * `callAnalysisProfileRepository.findById` and checks the owner itself, but
 * there a foreign id is silently replaced by the account default and a
 * deactivated one is snapshotted as-is. Only a refusal here tells the operator.
 *
 * Deliberately not enforced at dial time as well: by then a customer is on the
 * line, and the honest answer to a misconfiguration is a status code the
 * operator reads at the edit, not a call that silently analyses wrong.
 *
 * Scoped `'agency'`, which is what makes this the same check the campaign's own
 * calls will get: the preflight asks `agency_call_analysis`, exactly as their
 * end-of-call gate will. Asking `dialer_call_analysis` instead would let an
 * agency-only tenant have agency analysis running while every campaign edit that
 * named a profile 403'd with "Dialer call analysis is not enabled for this
 * account."
 */
export async function analysisProfileRejected(
  request: FastifyRequest,
  reply: FastifyReply,
  value: unknown,
): Promise<boolean> {
  if (value === undefined || value === null) return false;
  if (typeof value !== 'string' || value.trim() === '') {
    replyValidationFailed(reply, { analysis_profile_id: 'must be a call-analysis profile id, or null to clear it' });
    return true;
  }
  const err = await preflightAnalysisProfile(value, getTenantId(request), getAccountId(request), 'agency');
  if (err) {
    reply.code(err.status).send({ error: err.error, code: err.code, message: err.message });
    return true;
  }
  return false;
}

/**
 * Agent station (BE-6, AS19): refuse `context_display.roles` / `.types` / `.facts` naming a column
 * the campaign's customer list does not have, listing the columns it does. The columns are the
 * imports' (the campaign's own, and its lineage root's for a retry); with none yet, nothing is
 * checked against a roster (the shape rules ran in `configRejected`). Read only when the body sets
 * roles, types or facts. Run on a PATCH's body and on a retry's `config_overrides` (with the
 * parent as `campaign`: the child's contacts are the parent's).
 * Accepted, the body's `context_display` is replaced by its roster spelling
 * (`canonicalContextColumns`, AS19 S9): a role or a fact named `amount due` is stored as the
 * roster's `Amount Due`, so the own-contacts list's exact-key match finds it.
 * Returns false only when it has already replied.
 */
export async function contextColumnsRejected(
  reply: FastifyReply,
  body: Record<string, unknown>,
  campaign: Pick<AgencyCampaignRecord, 'id' | 'root_campaign_id'>,
): Promise<boolean> {
  if (!namesContextColumns(body)) return false;
  const known = await agencyIngestJobRepository.knownContextColumns(campaignImportLineage(campaign));
  const issues = contextDisplayIssues(body, known);
  if (issues.length === 0) {
    body['context_display'] = canonicalContextColumns(body['context_display'], known);
    return false;
  }
  replyValidationFailed(reply, issuesToDetails(issues));
  return true;
}

/**
 * Predictive dialling's conditions check (`agency/predictive/conditions.ts`, docs/predictive.md §3):
 * refuse a create, PATCH or retry create that would make, keep or change a predictive campaign
 * without what it needs, with the contract's code (`AgencyPredictiveRefusalCode`) in the shape of
 * the other coded refusals here (`{ error, code, message, details }`). `stored` is the campaign
 * before the request (null on a create; a retry's parent as a draft), `after` the campaign as it
 * will be. The flag `agency_predictive_enabled` is read for the request's tenant and account (the
 * campaign's: `requireOwned` holds them equal) only when the request makes the campaign
 * predictive, so a power campaign's request reads nothing more. Returns false only when it has
 * already replied.
 */
export async function predictiveConditionsRejected(
  request: FastifyRequest,
  reply: FastifyReply,
  stored: PredictiveCampaignStored | null,
  body: Record<string, unknown>,
  after: PredictiveCampaignView,
): Promise<boolean> {
  const flagEnabled = makesPredictive(stored, after)
    ? await predictiveFlagOn({ tenantId: getTenantId(request), accountId: getAccountId(request) })
    : true;
  const refusal = predictiveConditionsRefusal({ stored, body, after, flagEnabled });
  if (!refusal) return false;
  replyPredictiveRefusal(reply, refusal);
  return true;
}

/** A predictive conditions refusal, with its contract code (`AgencyPredictiveRefusalCode`). */
export function replyPredictiveRefusal(reply: FastifyReply, refusal: PredictiveRefusal): FastifyReply {
  return sendRefusal(reply, refusal.status, refusal.code, refusal.message, { details: refusal.details });
}
