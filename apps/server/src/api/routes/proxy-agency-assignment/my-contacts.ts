/*
 * The agent's own contacts: `GET /my-contacts/summary` and `GET /my-contacts`.
 * `agency.contacts.own` (floored at `agent`); the subject is ALWAYS `request.user.id`, never a
 * parameter; the `agency_contact_assignment_enabled` flag (`403 assignment_disabled`); the
 * campaign must be one the caller is actively staffed on (`403 not_staffed`, `staffedCampaign`). A contact of
 * another agent never appears: the repository's owner predicate is the caller's id.
 *
 * The agent's ACTIONS on these contacts (retry, call) are registered beside these by their
 * own file (`registerMyContactActionRoutes`), on the same plugin instance.
 *
 * Part of `proxy-agency-assignment.routes.ts`.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  AGENCY_MY_CONTACT_BUCKETS,
  type AgencyMyContactBucket,
  type AgencyMyContactsSummary,
  type AgencyMyOutcomeFilter,
} from '@magick-agency/contracts/api/agency/assignment';
import type { AgencyQueueState } from '@magick-agency/contracts/agency';
import { createChildLogger } from '@magick-agency/observability';
import { requirePermission } from '../../../rbac/rbac.middleware.js';
import type { AgencyCampaignRecord } from '../../../db/models/agency.model.js';
import { agencyAgentCallerIdRepository, agencyAssignmentReadRepository } from '../../../db/repositories/agency.repository.js';
import { dedicatedCallerIdOf, usableCallerIds } from '../../../agency/pacing/caller-id-pool.js';
import { dialableCallerIds } from '../../../agency/campaign-dialability.js';
import { clampLimit, multiParam, parsePhoneFilter, PHONE_FILTER_UNUSABLE_MESSAGE } from '../../../agency/spine-filters.js';
import { callingCeilingForDisplay } from '../../../seams/dialling-policy.js';
import type { CallingCeiling } from '../../../agency/calling-hours.js';
import { ownerModeOf, poolModeQueueState, readAgentQueueState } from '../../../agency/pacing/agent-queue.js';
import { UUID_RE } from '../../../utils/uuid.js';
import { parseOr400 } from '../helpers/parse-or-400.js';
import { readKeysetCursor } from '../helpers/read-cursor.js';
import { settledValue } from '../helpers/settled.js';
import { resolveMyAgentId } from '../proxy-agency-staffing/my.js';
import { agentRetryOpen, staffedCampaign } from './shared.js';
import {
  allowedOutcomeCodes, MASKED_DIGIT_SEARCH_MESSAGE, MASKED_PHONE_SEARCH_MESSAGE, resolveAgentVisibility,
  type AgentVisibilityPolicy,
} from '../../../agency/visibility/policy.js';
import { agentMyContact, maskedDigitSearch, myContactQColumns } from '../../../agency/visibility/strip.js';
import { heroColumns } from '../../../db/repositories/agency.repository.js';

const log = createChildLogger({ component: 'proxy-agency-my-contacts' });

const campaignId = z.string().regex(UUID_RE, 'must be a campaign id');

const summaryQuery = z.object({ campaign_id: campaignId }).strict();

const listQuery = z.object({
  campaign_id: campaignId,
  bucket: z.preprocess(
    multiParam,
    z.array(z.enum(AGENCY_MY_CONTACT_BUCKETS as unknown as [AgencyMyContactBucket, ...AgencyMyContactBucket[]])).optional(),
  ),
  phone: z.string().max(40).optional(),
  q: z.string().trim().min(1).max(200).optional(),
  // AV8: the latest outcome, where the campaign offers the filter (checked against its codes below).
  last_disposition: z.preprocess(multiParam, z.array(z.string().min(1).max(64)).max(50).optional()),
  cursor: z.string().max(500).optional(),
  limit: z.string().regex(/^\d{1,4}$/, 'must be a whole number').optional(),
}).strict();

/** A 400 in the zod-flatten shape `parseOr400` answers, for a field checked by hand. */
function fieldError(reply: FastifyReply, field: string, message: string): FastifyReply {
  return reply.code(400).send({ error: 'Validation Error', details: { formErrors: [], fieldErrors: { [field]: [message] } } });
}

/**
 * The summary's `caller_id`: the agent's dedicated number on the campaign by the dial path's
 * own rule, `dedicatedCallerIdOf` (DN2: the stored number counts only while it is still one of
 * the campaign's usable caller IDs; otherwise their contacts use the rotation). A failed read is
 * not the summary's failure: it answers `caller_id: null`, as for an agent with no number, with
 * a warning, so a dedication read blip never takes the agent's whole My contacts panel down.
 */
export function summaryCallerId(
  campaign: Pick<AgencyCampaignRecord, 'id' | 'tenant_id' | 'caller_ids'>,
  userId: string,
  read: PromiseSettledResult<string | null>,
): string | null {
  if (read.status === 'rejected') {
    const err = read.reason;
    log.warn(
      { tenantId: campaign.tenant_id, campaignId: campaign.id, userId, err: err instanceof Error ? err.message : String(err) },
      'My contacts summary: the dedicated caller ID read failed; answering caller_id: null',
    );
    return null;
  }
  const stored = read.value;
  if (stored === null) return null;
  return dedicatedCallerIdOf(usableCallerIds(campaign), new Map([[userId, stored]]), userId);
}

/**
 * The summary's `queue`: the reading pacing and the station use (`readAgentQueueState`). On a
 * `pool` campaign a failed read (the campaign probe timed out, the pool was exhausted) is not the
 * summary's failure: it answers from the tally already in hand (`poolModeQueueState`, the
 * campaign's earliest open contact), with a warning, as the summary answered on pool before the
 * probe (BE-5). On `strict` / `preferred` a failed read is rethrown, as it always was: the tally
 * has no stand-in for the agent's own queue.
 */
export function summaryQueue(
  campaign: Pick<AgencyCampaignRecord, 'id' | 'tenant_id' | 'assignment_mode' | 'calling_window_start' | 'calling_window_end' | 'calling_days' | 'default_timezone'>,
  userId: string,
  read: PromiseSettledResult<AgencyQueueState | undefined>,
  poolNextOpenAt: Date | null,
  now: Date,
  /** The tenant's calling ceiling (SEC11, SEC19a), for the fallback's window; absent: 8 AM–7 PM. */
  ceiling?: CallingCeiling,
): AgencyQueueState {
  if (read.status === 'fulfilled') return read.value ?? poolModeQueueState(campaign, poolNextOpenAt, now, ceiling);
  if (ownerModeOf(campaign) !== null) throw read.reason;
  const err = read.reason;
  log.warn(
    { tenantId: campaign.tenant_id, campaignId: campaign.id, userId, err: err instanceof Error ? err.message : String(err) },
    'My contacts summary: the pool queue read failed; answering from the campaign\'s earliest open contact',
  );
  return poolModeQueueState(campaign, poolNextOpenAt, now, ceiling);
}

/**
 * The agent's stored dedicated number, kept only while the campaign can still dial it: on a
 * campaign pinned to a tenant's carrier account, a number no longer active on it is not used
 * (PL13); on the service's own account, a number pinned to a credential (CR9). So the summary
 * does not name it.
 */
export async function dialableStoredCallerId(
  campaign: Pick<AgencyCampaignRecord, 'id' | 'tenant_id' | 'account_id' | 'caller_ids' | 'telephony_credential_id' | 'telephony_provider'>,
  stored: string | null,
): Promise<string | null> {
  if (stored === null) return stored;
  return (await dialableCallerIds(campaign)).includes(stored) ? stored : null;
}

/** AV8: a `last_disposition` filter on a campaign that does not offer it. */
export const OUTCOME_FILTER_OFF_MESSAGE = 'Your supervisor has not turned on the outcome filter for this campaign.';
/** AV8: a code the campaign does not let its agents filter by. */
export const OUTCOME_NOT_ALLOWED_MESSAGE = 'You can filter only by the outcomes your supervisor has chosen.';

/**
 * AV8: the summary's outcome filter: the allowed outcomes in the campaign's catalog order, each
 * with its label and the count of the agent's contacts whose latest outcome it is; null when the
 * campaign does not offer the filter (or offers no outcome it still has).
 */
export async function myOutcomeFilter(
  campaign: AgencyCampaignRecord,
  policy: Pick<AgentVisibilityPolicy, 'outcomeFilter' | 'pastOutcomes'>,
  userId: string,
): Promise<AgencyMyOutcomeFilter | null> {
  const codes = allowedOutcomeCodes(policy, campaign.disposition_catalog);
  if (codes.length === 0) return null;
  const counts = await agencyAssignmentReadRepository.myOutcomeCounts(campaign, userId, codes);
  return {
    outcomes: codes.map((code) => ({
      code,
      label: campaign.disposition_catalog.find((d) => d.code === code)?.label ?? code,
      count: counts.get(code) ?? 0,
    })),
  };
}

export async function registerMyContactRoutes(app: FastifyInstance): Promise<void> {
  /** GET /my-contacts/summary?campaign_id= — the caller's contacts on a campaign, in counts. */
  app.get('/my-contacts/summary', {
    preHandler: requirePermission('agency.contacts.own'),
  }, async (request, reply) => {
    const userId = resolveMyAgentId(request, reply);
    if (!userId) return reply;
    const query = parseOr400(summaryQuery, request.query ?? {}, reply, 'agency');
    if (!query) return reply;
    const campaign = await staffedCampaign(request, reply, query.data.campaign_id.toLowerCase(), userId);
    if (!campaign) return reply;

    const now = new Date();
    // What agents can see (AV): the campaign's policy, read for this request.
    const policy = resolveAgentVisibility(campaign);
    // Independent reads, started together; a throw is rethrown in this order.
    const [tallyRead, outcomeFilterRead, queueRead, callerIdRead, ceilingRead] = await Promise.allSettled([
      agencyAssignmentReadRepository.myTally(campaign, userId),
      // AV8: the outcomes the agent may filter by, with their counts; null where the campaign
      // does not offer the filter.
      myOutcomeFilter(campaign, policy, userId),
      readAgentQueueState(campaign, userId, now),
      agencyAgentCallerIdRepository.findForAgent(campaign.id, userId)
        .then((stored) => dialableStoredCallerId(campaign, stored)),
      // The tenant's ceiling (SEC19a) for the queue's fallback; cached, and never rejects.
      callingCeilingForDisplay(campaign.tenant_id),
    ]);
    const tally = settledValue(tallyRead);
    const outcomeFilter = settledValue(outcomeFilterRead);
    const ceiling = ceilingRead.status === 'fulfilled' ? ceilingRead.value : undefined;
    const queue = summaryQueue(campaign, userId, queueRead, tally.pool.next_open_at, now, ceiling);
    const callerId = summaryCallerId(campaign, userId, callerIdRead);
    const body: AgencyMyContactsSummary = {
      campaign_id: campaign.id,
      assignment_mode: campaign.assignment_mode,
      total: tally.own.total,
      counts: tally.own.counts,
      due_now: tally.own.due_now,
      queue,
      unassigned_open: campaign.assignment_mode === 'strict' ? tally.pool.open ?? 0 : 0,
      caller_id: callerId,
      retry: {
        // Off on a finished campaign too: the retry route would refuse `campaign_not_running`.
        allowed: agentRetryOpen(campaign),
        rounds: campaign.agent_retry_rounds,
        cooldown_minutes: campaign.agent_retry_cooldown_minutes,
        eligible: tally.own.eligible,
      },
      outcome_filter: outcomeFilter,
      // AV3, AV14: how this campaign shows numbers to its agents, so the list can say before a
      // search what it will refuse.
      phone_display: policy.phone,
    };
    return reply.code(200).send(body);
  });

  /**
   * GET /my-contacts?campaign_id=&bucket=&phone=&q=&cursor=&limit= — the caller's contacts, in
   * due order (`next_attempt_at`, then id), keyset paged.
   */
  app.get('/my-contacts', {
    preHandler: requirePermission('agency.contacts.own'),
  }, async (request, reply) => {
    const userId = resolveMyAgentId(request, reply);
    if (!userId) return reply;
    const query = parseOr400(listQuery, request.query ?? {}, reply, 'agency');
    if (!query) return reply;
    const phone = parsePhoneFilter(query.data.phone);
    if (phone === 'unusable') {
      return fieldError(reply, 'phone', PHONE_FILTER_UNUSABLE_MESSAGE);
    }
    const cursor = readKeysetCursor(request, reply);
    if (cursor === null) return reply;
    const campaign = await staffedCampaign(request, reply, query.data.campaign_id.toLowerCase(), userId);
    if (!campaign) return reply;
    // What agents can see (AV): the campaign's policy, read for this request.
    const policy = resolveAgentVisibility(campaign);
    // AV14: on a campaign that masks numbers, a search by part of a number would tell the hidden
    // digits: only the whole number (`+` and its digits) is searched.
    if (phone && phone.mode !== 'exact' && policy.phone === 'masked') {
      return fieldError(reply, 'phone', MASKED_PHONE_SEARCH_MESSAGE);
    }
    // AV14: a word search with a digit in it could find a number the rows mask (a text column's
    // value that looks like one, `isPhoneValue`), which SQL cannot judge: refused where numbers
    // are hidden. The console says so before sending.
    if (maskedDigitSearch(query.data.q, policy)) return fieldError(reply, 'q', MASKED_DIGIT_SEARCH_MESSAGE);
    const hero = heroColumns(campaign);
    const qColumns = myContactQColumns(hero, campaign.context_display, policy);
    const lastDispositions = query.data.last_disposition ? [...new Set(query.data.last_disposition)] : undefined;
    if (lastDispositions) {
      // AV8: refused, not ignored: a filter the campaign does not offer, or a code it does not
      // allow, would otherwise answer a list that looks filtered and is not.
      const allowed = new Set(allowedOutcomeCodes(policy, campaign.disposition_catalog));
      if (allowed.size === 0) return fieldError(reply, 'last_disposition', OUTCOME_FILTER_OFF_MESSAGE);
      if (lastDispositions.some((code) => !allowed.has(code))) {
        return fieldError(reply, 'last_disposition', OUTCOME_NOT_ALLOWED_MESSAGE);
      }
    }

    const page = await agencyAssignmentReadRepository.myContacts({
      campaign,
      userId,
      ...(query.data.bucket ? { buckets: [...new Set(query.data.bucket)] } : {}),
      ...(phone ? { phone } : {}),
      ...(query.data.q ? { q: query.data.q } : {}),
      // AV14: `q` searches only the columns the agent may see.
      ...(qColumns ? { qColumns } : {}),
      ...(lastDispositions ? { lastDispositions } : {}),
      ...(cursor ? { after: cursor } : {}),
      limit: clampLimit(query.data.limit),
    });
    // Agent station AS9: how the campaign shows a customer's number, on every row, so My customers
    // masks from the row wherever it is opened (the policy's `phone`: the bootstrap's reading,
    // `phoneDisplayOf`). Since AV3 the server masks it too, and AV2 keeps the name alone under
    // "Name only".
    const phoneDisplay = policy.phone;
    return reply.code(200).send({
      ...page,
      rows: page.rows.map((row) => ({ ...agentMyContact(row, campaign.context_display, policy, hero), phone_display: phoneDisplay })),
    });
  });
}
