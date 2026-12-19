/*
 * The account's All calls and the agent's My calls (`docs/call-log.md` §7, CL31–CL38): the
 * campaign Call log's read (`AgencyAttemptRepository.listCallLog`) at two more scopes.
 *
 *  - `GET /proxy/agency/calls` (`agency.supervise`): every call of the account, of the three
 *    types, with the Call log's filters, chips and counts, each row's campaign named, and
 *    `campaign_id` a campaign's id or `none` (the calls filed under no campaign). The floor is
 *    the account's Soft-phone calls list's, which this replaces: that list was scoped to the
 *    whole account only for `agency.supervise`.
 *  - `GET /proxy/agency/my-calls` (`agency.station.connect`): the caller's own calls. The
 *    subject is the session's user and nothing in the query can name another. The customer's
 *    number is masked here where the row's campaign hides numbers from agents (AS9), and the
 *    rows carry no media (`agency/call-lists.ts` `toMyCallRow`), only a play hint (`can_play`,
 *    CL62) judged by each call's own campaign. To follow up
 *    (`type=to_follow_up`) is the caller's open Missed rows (the Missed list's own rule, by its
 *    own index), then `callbacks_due`: the callbacks they booked that are due today or late,
 *    My day's call-later read on each campaign they are on. `disposition_code` filters by the
 *    call's saved outcome on one campaign that offers it (CL61, AV8's rule; refused 400
 *    otherwise), `contact_id` by one of the agent's own customers in My customers (CL64; any
 *    other is a 404).
 *
 *  - `GET /proxy/agency/my-recordings/:callType/:callId` (`agency.station.connect`): an agent
 *    plays a call's recording where its campaign allows it (docs/decisions.md AV6; its own file,
 *    `proxy-agency-call-lists/my-recordings.ts`, with every gate).
 *
 * Both read the repositories here, as My day does (`proxy-agency-my-day.routes.ts`): nothing in
 * either touches per-session runtime state. Both sit behind the dialer's flag and neither behind
 * the soft phone's or inbound's (a list keeps the calls it holds when a flag goes off, SR5).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  AGENCY_CALLS_NO_CAMPAIGN,
  AGENCY_MY_CALLS_FILTER_MESSAGES,
  AGENCY_MY_CALLS_QUERY_PARAMS,
  type AgencyAccountCallsPage,
  type AgencyMyCallbackDue,
  type AgencyMyCallsOutcomeFilter,
  type AgencyMyCallsPage,
} from '@magick-agency/contracts/api/agency/call-log';
import { accountSettingsRepository } from '@magick-agency/db/repositories/account-settings.repository';
import { AGENCY_MY_CALL_LATER_ROWS_MAX } from '@magick-agency/contracts/api/agency/my-day';
import { createChildLogger } from '@magick-agency/observability';
import { sessionMiddleware } from '../../auth/session.middleware.js';
import { tenantContextMiddleware } from '../middleware/tenant-context.middleware.js';
import { requirePermission } from '../../rbac/rbac.middleware.js';
import type { AgencyCampaignRecord } from '../../db/models/agency.model.js';
import {
  agencyAttemptRepository,
  agencyCallListRepository,
  agencyCallSettingsRepository,
  agencyCampaignRepository,
  agencyInboundCallRepository,
  agencyMyDayRepository,
  type CallLogScope,
  type MyCallLatersInput,
  type StaffedCampaign,
} from '../../db/repositories/agency.repository.js';
import { callbackCodes } from '../../db/repositories/agency/assignment-sql.js';
import {
  ATTEMPT_QUERY_PARAMS,
  CALL_LOG_QUERY_PARAMS,
  PAGING_QUERY_PARAMS,
  forwardAllowedQuery,
  unknownQueryParamsError,
} from '../../agency/agency-spine.js';
import { agentNamesOrNone } from '../../agency/agency-agent-identity.js';
import { callLogPeopleIds, toCallLogWireRow, withCallLogNames } from '../../agency/campaign-call-log.js';
import {
  callListLabelIds,
  unfiledInboundIds,
  contactNameMap,
  contactPhoneDisplayMap,
  mergeCallbacksDue,
  myCallsContact,
  myCallsOutcomeFilter,
  myCallsOutcomeIssue,
  parseCallLogQuery,
  playCandidates,
  toMyCallRow,
} from '../../agency/call-lists.js';
import { DEFAULT_ALLOW_RECORDING } from '../../settings/agency-account-settings.js';
import { multiParam } from '../../agency/spine-filters.js';
import { sendRefusal } from './helpers/refusal.js';
import { assignmentEnabledFor } from './proxy-agency-assignment/shared.js';
import { myCallLater, myDayWindow, type MyCallLaterRead } from '../../agency/my-day.js';
import { ownerModeOf } from '../../agency/pacing/agent-queue.js';
import { clampLimit } from '../../agency/spine-filters.js';
import { UUID_RE } from '../../utils/uuid.js';
import { accountCampaignOrRefuse, accountOrRefuse } from './helpers/account-scope.js';
import { parseCallLogType } from './helpers/call-log-query.js';
import { dialerEnabled } from './helpers/dialer-gate.js';
import { noStoreHook } from './helpers/no-store.js';
import { replyValidationFailed } from './helpers/parse-or-400.js';
import { readKeysetCursor } from './helpers/read-cursor.js';
import { resolveMyAgentId } from './proxy-agency-staffing.routes.js';
import { registerMyRecordingRoute } from './proxy-agency-call-lists/my-recordings.js';

const log = createChildLogger({ component: 'proxy-agency-call-lists' });

/** `GET /calls`'s own query key beside the Call log's. */
const ACCOUNT_CALLS_QUERY_PARAMS = ['campaign_id'] as const;

/**
 * Everything `GET /my-calls` takes. No `agent_user_id`: the subject is the session's user. No
 * number either (CL36): the customer filter is `contact_id`, one of the agent's own customers (CL64).
 */
export const MY_CALLS_QUERY_PARAMS = AGENCY_MY_CALLS_QUERY_PARAMS;

/** What the routes read; injectable for the route tests. */
export interface CallListsRouteDeps {
  campaign(campaignId: string): Promise<AgencyCampaignRecord | null>;
  /** The account's campaigns the user is actively staffed on, archived ones left out. */
  staffedCampaigns(tenantId: string, accountId: string, userId: string): Promise<StaffedCampaign[]>;
  callLaters(input: MyCallLatersInput): Promise<MyCallLaterRead>;
  dialerEnabled(request: FastifyRequest, reply: FastifyReply): Promise<boolean>;
  now(): Date;
}

const defaultDeps: CallListsRouteDeps = {
  campaign: (id) => agencyCampaignRepository.findById(id),
  staffedCampaigns: (tenantId, accountId, userId) => agencyCallListRepository.staffedCampaigns(tenantId, accountId, userId),
  callLaters: (input) => agencyMyDayRepository.callLaters(input),
  dialerEnabled,
  now: () => new Date(),
};

export interface ProxyAgencyCallListsOptions {
  deps?: Partial<CallListsRouteDeps>;
}

/**
 * The callbacks the agent booked that are due today or late: My day's call-later read
 * (`myCallLaterStatement`, its rule for whose callbacks they are, per assignment mode) on each
 * campaign of the account they are actively on, to the end of that campaign's day. Archived
 * campaigns are left out: nothing is dialled on one (`staffedCampaigns`, one read).
 *
 * `campaign` is the list's Campaign filter: the rows of that campaign alone, and none under "No
 * campaign" (a callback is booked on a campaign's contact, so it always has one). `total` stays
 * the whole count, the number on the To follow up chip, which no filter narrows. `contact` (My
 * calls' customer filter, CL64) is that customer's callback alone, read with the contact in the
 * statement (one more read, on the contact's campaign), so the per-campaign cap cannot drop it.
 * `campaign` is compared as given: the route lower-cases it.
 */
export async function myCallbacksDue(
  deps: CallListsRouteDeps,
  q: { tenantId: string; accountId: string; userId: string; now: Date; campaign?: string; contact?: { id: string; campaign_id: string } },
): Promise<{ rows: AgencyMyCallbackDue[]; total: number }> {
  const staffed = await deps.staffedCampaigns(q.tenantId, q.accountId, q.userId);
  const lists = await Promise.all(staffed.map(async (campaign) => {
    const input = {
      campaignId: campaign.id,
      agentUserId: q.userId,
      ownerMode: ownerModeOf(campaign) !== null,
      callbackCodes: callbackCodes(campaign.disposition_catalog),
      dueBefore: myDayWindow(campaign.default_timezone, q.now).end,
      now: q.now,
      limit: AGENCY_MY_CALL_LATER_ROWS_MAX,
    };
    const one = q.contact?.campaign_id === campaign.id ? q.contact.id : null;
    const [read, contactRead] = await Promise.all([
      deps.callLaters(input),
      one ? deps.callLaters({ ...input, contactId: one }) : Promise.resolve(null),
    ]);
    const later = myCallLater(campaign, read, q.now);
    // Under the customer filter the rows are that customer's (none on another campaign); the total stays whole.
    const shownRows = q.contact ? (contactRead ? myCallLater(campaign, contactRead, q.now).rows : []) : later.rows;
    return {
      rows: shownRows.map((r) => ({
        contact_id: r.contact_id,
        campaign_id: campaign.id,
        campaign_name: campaign.name,
        // AV3: masked in `myCallLater` where the campaign hides numbers (a number-like name).
        customer_name: r.customer_name,
        due_at: r.due_at,
        overdue: r.overdue,
      })),
      total: later.today + later.overdue,
    };
  }));
  const shown = q.campaign === undefined
    ? lists
    : lists.filter((l, i) => q.campaign !== AGENCY_CALLS_NO_CAMPAIGN && staffed[i]!.id === q.campaign);
  return { rows: mergeCallbacksDue(shown.map((l) => l.rows)), total: lists.reduce((n, l) => n + l.total, 0) };
}

export async function proxyAgencyCallListsRoutes(app: FastifyInstance, opts: ProxyAgencyCallListsOptions = {}): Promise<void> {
  const deps: CallListsRouteDeps = { ...defaultDeps, ...opts.deps };
  app.addHook('preHandler', sessionMiddleware);
  app.addHook('preHandler', tenantContextMiddleware);
  // Lists of customers' numbers and what was said to them: never cached by a browser or a proxy.
  app.addHook('onRequest', noStoreHook);
  // An agent plays a recording the campaign lets them play (docs/decisions.md AV6, its own file).
  await registerMyRecordingRoute(app);

  /**
   * GET /proxy/agency/calls — the account's All calls: `{ rows, next_cursor, limit, counts?, rule }`.
   *
   * The Call log's query (`type`, the attempt list's filters, `status`, `include_counts`,
   * `cursor`, `limit`) and `campaign_id`. A campaign's id reads that campaign's Call log itself
   * (the same statement, on the campaign's own indexes) once the campaign is known to be this
   * account's; another account's or tenant's is a 404, as on the Call log. `none` reads the
   * calls filed under no campaign.
   */
  app.get('/calls', { preHandler: requirePermission('agency.supervise') }, async (request, reply) => {
    const accountId = accountOrRefuse(request.accountId, reply);
    if (!accountId) return reply;
    if (!(await deps.dialerEnabled(request, reply))) return reply;
    const tenantId = request.tenantId!;

    const forwarded = forwardAllowedQuery(
      request.query, [...ATTEMPT_QUERY_PARAMS, ...CALL_LOG_QUERY_PARAMS, ...ACCOUNT_CALLS_QUERY_PARAMS], PAGING_QUERY_PARAMS,
    );
    if (!forwarded.ok) return reply.code(400).send(unknownQueryParamsError(forwarded.unknown));
    const { type: rawType, campaign_id: rawCampaign, ...query } = forwarded.query;
    const typed = parseCallLogType(rawType, reply);
    if (!typed) return reply;
    const parsed = parseCallLogQuery({ ...query, ...(typed.source ? { source: typed.source } : {}) });
    if (!parsed.ok) return replyValidationFailed(reply, parsed.issues);

    let scope: CallLogScope = { kind: 'account', tenantId, accountId };
    if (rawCampaign === AGENCY_CALLS_NO_CAMPAIGN) {
      scope = { kind: 'account', tenantId, accountId, campaign: 'none' };
    } else if (rawCampaign !== undefined) {
      if (!UUID_RE.test(rawCampaign)) {
        return replyValidationFailed(reply, [{ param: 'campaign_id', message: `must be a campaign id or ${AGENCY_CALLS_NO_CAMPAIGN}` }]);
      }
      const campaign = await accountCampaignOrRefuse(reply, deps.campaign, rawCampaign, tenantId, accountId);
      if (!campaign) return reply;
      scope = { kind: 'campaign', campaignId: campaign.id, tenantId };
    }

    const cursor = readKeysetCursor(request, reply);
    if (cursor === null) return reply;
    const { filters, source, includeCounts, ...narrowed } = parsed.value;
    const [page, counts, rule] = await Promise.all([
      agencyAttemptRepository.listCallLog({
        scope, filters, source, ...narrowed,
        ...(cursor ? { after: cursor } : {}),
        limit: clampLimit((request.query as { limit?: unknown } | undefined)?.limit),
      }),
      includeCounts ? agencyAttemptRepository.countCallLog({ scope, filters, ...narrowed }) : Promise.resolve(null),
      agencyCallSettingsRepository.requireCampaign(tenantId, accountId),
    ]);

    // Names are a courtesy on top of the calls: a failed lookup serves the rows without them.
    // The agents and the Missed rows' assignees are one lookup over both.
    const [people, campaignNames] = await Promise.all([
      agentNamesOrNone(callLogPeopleIds(page.rows), tenantId, 'all calls'),
      agencyCallListRepository.campaignNames(tenantId, accountId, callListLabelIds(page.rows).campaignIds)
        .catch((err: unknown) => {
          log.warn(
            { tenantId, err: err instanceof Error ? err.message : String(err) },
            'all calls: the campaigns\' names could not be read',
          );
          return new Map<string, string>();
        }),
    ]);
    const body: AgencyAccountCallsPage = {
      rows: page.rows.map((row) => ({
        ...toCallLogWireRow(withCallLogNames(row, people)),
        campaign_name: row.campaign_id ? campaignNames.get(row.campaign_id) ?? null : null,
      })),
      next_cursor: page.next_cursor,
      limit: page.limit,
      ...(counts ? { counts } : {}),
      rule: { require_campaign: rule.on, require_campaign_since: rule.since ? new Date(rule.since).toISOString() : null },
    };
    return reply.send(body);
  });

  /**
   * GET /proxy/agency/my-calls — the caller's own calls: `{ rows, next_cursor, limit, counts?,
   * callbacks_due?, outcome_filter?, contact? }`. `counts` with `include_counts=1`; `callbacks_due` on the first page of
   * `type=to_follow_up`, narrowed by `campaign_id` and `contact_id` as the rows are (the counts are not).
   * `outcome_filter` with a campaign named (null where it offers none), `contact` with `contact_id`.
   * A label read that fails is a 500, never rows served unmasked.
   */
  app.get('/my-calls', { preHandler: requirePermission('agency.station.connect') }, async (request, reply) => {
    const userId = resolveMyAgentId(request, reply);
    if (userId === null) return reply;
    const accountId = accountOrRefuse(request.accountId, reply);
    if (!accountId) return reply;
    if (!(await deps.dialerEnabled(request, reply))) return reply;
    const tenantId = request.tenantId!;

    const forwarded = forwardAllowedQuery(request.query, MY_CALLS_QUERY_PARAMS);
    if (!forwarded.ok) return reply.code(400).send(unknownQueryParamsError(forwarded.unknown));
    const {
      type: rawType, campaign_id: campaignAsGiven, from, to, include_counts: rawCounts,
      disposition_code: rawCodes, contact_id: rawContact,
    } = forwarded.query;
    // Ids are compared in lower case everywhere below (the read, the callbacks' campaign, the
    // outcome filter's `campaign_id`), so an id sent in capitals means the same campaign.
    const rawCampaign = campaignAsGiven?.toLowerCase();
    const typed = parseCallLogType(rawType, reply);
    if (!typed) return reply;
    // A filter asked for with nothing in it (`contact_id=`, `disposition_code=,`) is refused, never
    // read as no filter (CL61, CL64): `forwardAllowedQuery` drops a blank value, so the raw query is asked.
    const asked = (key: string) => Object.prototype.hasOwnProperty.call(request.query ?? {}, key);
    if (asked('contact_id') && rawContact === undefined) {
      return replyValidationFailed(reply, [{ param: 'contact_id', message: AGENCY_MY_CALLS_FILTER_MESSAGES.contactEmpty }]);
    }
    if (rawContact !== undefined && !UUID_RE.test(rawContact)) {
      return replyValidationFailed(reply, [{ param: 'contact_id', message: 'must be a customer id' }]);
    }
    // CL61: the outcome filter, offered on one campaign at a time by My customers' rule (AV8).
    let outcomeFilter: AgencyMyCallsOutcomeFilter | null | undefined;
    if (rawCampaign !== undefined && rawCampaign !== AGENCY_CALLS_NO_CAMPAIGN) {
      if (!UUID_RE.test(rawCampaign)) {
        return replyValidationFailed(reply, [{ param: 'campaign_id', message: `must be a campaign id or ${AGENCY_CALLS_NO_CAMPAIGN}` }]);
      }
      // The read keys two of its branches on the campaign alone, so the campaign is checked to be
      // this account's first; another account's or tenant's is as unknown as one that does not exist.
      const campaign = await accountCampaignOrRefuse(reply, deps.campaign, rawCampaign, tenantId, accountId);
      if (!campaign) return reply;
      outcomeFilter = myCallsOutcomeFilter(campaign);
    }
    const codes = [...new Set(multiParam(rawCodes) ?? [])];
    const outcomeIssue = myCallsOutcomeIssue(codes, {
      campaign: rawCampaign === AGENCY_CALLS_NO_CAMPAIGN ? 'none' : outcomeFilter,
      toFollowUp: typed.source === 'to_follow_up',
      asked: asked('disposition_code'),
    });
    if (outcomeIssue !== null) return replyValidationFailed(reply, [{ param: 'disposition_code', message: outcomeIssue }]);
    // CL64: the customer filter, one of the agent's own customers in My customers (its flag, its
    // owner predicate, the agent staffed on the contact's campaign); any other is one 404, so
    // nothing is told about a contact that is not theirs.
    let contact: Awaited<ReturnType<typeof agencyCallListRepository.myContact>> = null;
    if (rawContact !== undefined) {
      const [enabled, found] = await Promise.all([
        assignmentEnabledFor(tenantId, accountId),
        agencyCallListRepository.myContact(tenantId, accountId, userId, rawContact.toLowerCase()),
      ]);
      if (!enabled || !found) {
        return sendRefusal(reply, 404, 'contact_not_found', AGENCY_MY_CALLS_FILTER_MESSAGES.contactNotFound);
      }
      contact = found;
    }
    const parsed = parseCallLogQuery({
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
      ...(rawCounts !== undefined ? { include_counts: rawCounts } : {}),
      ...(typed.source ? { source: typed.source } : {}),
    });
    if (!parsed.ok) return replyValidationFailed(reply, parsed.issues);
    const cursor = readKeysetCursor(request, reply);
    if (cursor === null) return reply;

    const scope: CallLogScope = {
      kind: 'agent', tenantId, accountId, agentUserId: userId,
      ...(rawCampaign === AGENCY_CALLS_NO_CAMPAIGN ? { campaign: 'none' as const } : rawCampaign ? { campaign: rawCampaign } : {}),
    };
    const toFollowUp = parsed.value.source === 'to_follow_up';
    const now = deps.now();
    const wantsCallbacks = parsed.value.includeCounts || (toFollowUp && !cursor);
    // CL61: the call's own saved outcome (`disposition_code`) on every type; CL64: the calls tied to
    // the contact (the attempt's contact, the soft-phone call's and the inbound call's matched one).
    const filters = {
      ...parsed.value.filters,
      ...(codes.length > 0 ? { dispositionCodes: codes } : {}),
      ...(contact ? { contactId: contact.id } : {}),
    };
    const [page, callbacks, missed] = await Promise.all([
      agencyAttemptRepository.listCallLog({
        scope,
        filters,
        source: parsed.value.source,
        ...(cursor ? { after: cursor } : {}),
        limit: clampLimit((request.query as { limit?: unknown } | undefined)?.limit),
      }),
      wantsCallbacks
        ? myCallbacksDue(deps, {
          tenantId, accountId, userId, now,
          ...(rawCampaign !== undefined ? { campaign: rawCampaign } : {}),
          ...(contact ? { contact: { id: contact.id, campaign_id: contact.campaign_id } } : {}),
        })
        : Promise.resolve(null),
      // The Missed calls badge's own count of the caller's open rows.
      parsed.value.includeCounts
        ? agencyInboundCallRepository.countMissed({ tenantId, accountId, assignee: { userId } })
        : Promise.resolve(null),
    ]);

    const ids = callListLabelIds(page.rows);
    // An inbound row filed under no campaign is masked by its matched contact's campaign, when it
    // has one: only the campaigns' read waits for those; the contacts' names are read beside both.
    const campaignLabels = async () => {
      const matched = await agencyCallListRepository.inboundMatchedCampaigns(tenantId, accountId, unfiledInboundIds(page.rows));
      return {
        matchedCampaignIds: matched,
        campaigns: await agencyCallListRepository.campaigns(tenantId, accountId, [...new Set([...ids.campaignIds, ...matched.values()])]),
      };
    };
    // CL62: the play hint's inputs. The account's recording switch (a failed read offers no Play:
    // the route would refuse it too) and which placed rows asked for a recording.
    const candidates = playCandidates(page.rows);
    const playInputs = async () => {
      const [settings, requested] = await Promise.all([
        accountSettingsRepository.findByTenantAndAccount(tenantId, accountId).catch((err: unknown) => {
          log.warn({ tenantId, err: err instanceof Error ? err.message : String(err) }, 'my calls: the account settings read failed; no Play');
          return undefined;
        }),
        agencyCallListRepository.recordingRequested(tenantId, accountId, candidates),
      ]);
      return { allowRecording: settings !== undefined && (settings?.allow_recording ?? DEFAULT_ALLOW_RECORDING) === true, requested };
    };
    const noPlay = candidates.legs.length === 0;
    const [{ matchedCampaignIds, campaigns }, contacts, play] = await Promise.all([
      campaignLabels(),
      agencyCallListRepository.contactNames(tenantId, accountId, ids.contactIds),
      noPlay ? Promise.resolve(undefined) : playInputs(),
    ]);
    const labels = {
      campaigns, contactNames: contactNameMap(contacts), contactPhoneDisplays: contactPhoneDisplayMap(contacts),
      matchedCampaignIds, viewerUserId: userId, ...(play ? { play } : {}),
    };
    const callbacksShown = callbacks?.rows;
    const body: AgencyMyCallsPage = {
      rows: page.rows.map((row) => toMyCallRow(row, labels)),
      next_cursor: page.next_cursor,
      limit: page.limit,
      ...(missed && callbacks
        ? { counts: { to_follow_up: missed.open + callbacks.total, missed_open: missed.open, callbacks_due: callbacks.total } }
        : {}),
      ...(toFollowUp && !cursor && callbacksShown ? { callbacks_due: callbacksShown } : {}),
      ...(outcomeFilter !== undefined ? { outcome_filter: outcomeFilter } : {}),
      ...(contact ? { contact: myCallsContact(contact) } : {}),
    };
    return reply.send(body);
  });
}
