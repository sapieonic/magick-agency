/**
 * The Coaching page's read, with Compare's guards (docs/talking-style.md §10.5, TS31, CP6): it runs in
 * the primary against the live database, bounded on every side by the mechanics Compare and Team
 * performance share (`agency/budgeted-read.ts`):
 *
 *  - **One snapshot, one deadline.** Every statement of one read on one connection in a read-only
 *    REPEATABLE READ transaction, the whole read under `COACHING_READ_TIMEOUT_MS` (3 s), each statement
 *    under a `statement_timeout` of what is left (Compare's `COMPARE_STATEMENT_BUDGET`), the parallel
 *    workers capped. Past it: `503 coaching_timed_out`.
 *  - **The SAME limiter as Compare**, counted together (`compareFamilyLimiter`): at most
 *    `COMPARE_TENANT_CONCURRENT_READS` reads per tenant and a sixth of the pool in the process, Compare
 *    and Coaching between them. Past it: `429 coaching_busy` at once, never queued.
 *  - **A client that goes away** aborts the read once no request waits on it; the statement is
 *    cancelled and the slot comes back once it has ended.
 *  - **30 s caches** (`COACHING_CACHE_TTL_MS`): the SNAPSHOT keyed by what its SQL reads (tenant,
 *    account, campaign, window, zone, the result's id, the checklist version), never the two agents:
 *    they are picked from it, so swapping agents sends no SQL except the evidence step, itself cached
 *    on the snapshot's key and the pair. The options' cohort on its own key.
 *
 * The snapshot (`readSnapshot`): Compare's cohort statement (`rosterAttemptTotals` scoped to the
 * campaign), the result's source (Compare's promises with the inbound calls left out, D7, or the
 * rollup's codes for an outcome set; success is the roster's own; for success and an outcome set,
 * the agents' soft-phone conversations by code added to the dialler's, D7), the style aggregate (every facet's
 * counts per agent, pace per language, the converting calls' talk-share percentiles), the links' arms
 * (after the band and the stretch median are known), the coverage by status, the call-mix bands, and
 * the tenant's "Not right?" counts and its recorded demotions (TS24); then, on the pool, the membership filter
 * (Compare's `cohortMembership`) and the names. The evidence step: the candidates in one statement,
 * then at most twelve transcripts by primary key.
 */
import { getPool } from '@magick-agency/db';
import type { TransactionPool } from '@magick-agency/db/utils/transaction';
import { cancelBackend } from '@magick-agency/db/utils/cancel-backend';
import { TtlCache } from '@magick-agency/db/utils/ttl-cache';
import { membershipRepository } from '@magick-agency/db/repositories/membership.repository';
import { AGENCY_ROSTER_MIN_RATE_DENOMINATOR } from '@magick-agency/contracts/agency';
import {
  COACHING_CACHE_TTL_MS,
  COACHING_READ_TIMEOUT_MS,
  STYLE_DEMOTE_DISAGREE_SHARE,
  STYLE_DEMOTE_MIN_REVIEWED,
  STYLE_RUBRIC_VERSION,
  TALKING_STYLE_FACETS,
  type AgencyCoachingCohortAgent,
  type AgencyCoachingResponse,
  type AgencyStylePointer,
  type TalkingStyleFacetKey,
} from '@magick-agency/contracts/api/agency/coaching';
import { COMPARE_TENANT_CONCURRENT_READS, type AgencyCompareMetricInfo, type AgencyCompareOutcomeCode } from '@magick-agency/contracts/api/agency/compare';
import { agencyCoachingReadSeconds, agencyCoachingReadsRefusedTotal, type CoachingReadKind } from '@magick-agency/observability/metrics/agency';
import type { PoolClient } from 'pg';
import {
  agencyCallStyleRepository,
  agencyCoachingReadRepository,
  agencyCompareReadRepository,
  rosterAttemptTotals,
  type CoachingResultSource,
  type StyleFeedbackCount,
  type StyleRecentCallRow,
  type StyleWeekConversion,
  type StyleWeekCounts,
} from '../../db/repositories/agency.repository.js';
import { rosterParams } from '../agent-record.js';
import { agentNamesOrNone, type RosterMembershipRef } from '../agency-agent-identity.js';
import { BudgetedReads, SharedReads, type TenantReadLimiter } from '../budgeted-read.js';
import { COMPARE_STATEMENT_BUDGET, cohortMembership, compareFamilyLimiter, compareGlobalReadLimit, groupBy } from '../compare/read.js';
import { bandOf, planCoaching, stretchMedianOf, coachingAnswer, withSoftPhone, type CoachingSnapshot } from './assemble.js';
import { chooseEvidence, evidenceRequests, outcomeLabeller, pointersWithEvidence } from './evidence.js';
import { resultSource } from './validate.js';

/** A guard's refusal: the route answers it with the code's status and the reviewed body. */
export class CoachingRefusal extends Error {
  constructor(readonly code: 'coaching_busy' | 'coaching_timed_out') {
    super(code);
    this.name = 'CoachingRefusal';
  }
}

/** The caller went away (its `signal` aborted) before the answer. */
export class CoachingAborted extends Error {
  constructor() {
    super('coaching read aborted: the client went away');
    this.name = 'CoachingAborted';
  }
}

/** One campaign over a window of local dates, as the routes resolved it. */
export interface CoachingWindowScope {
  tenantId: string;
  accountId: string;
  campaignId: string;
  from: string;
  to: string;
  timezone: string;
  /** The name Postgres cuts the days in (`postgresZoneName`). */
  databaseTimezone: string;
  /** `[local midnight of from, local midnight after to)`. */
  start: Date;
  end: Date;
}

/** A query's resolved request. */
export interface CoachingQueryRead extends CoachingWindowScope {
  /** Lower-cased, in the page's order. */
  agentIds: readonly [string, string];
  result: AgencyCompareMetricInfo;
  /** The campaign's current catalog (the outcome labels of the evidence calls). */
  codes: readonly AgencyCompareOutcomeCode[];
}

export type CoachingQueryOutcome =
  | { kind: 'ok'; response: AgencyCoachingResponse }
  | { kind: 'not_in_cohort' };

/** What the read reaches besides the agency tables. Tests replace any of it. */
export interface CoachingReadDeps {
  pool: TransactionPool;
  memberships(userIds: readonly string[], tenantId: string): Promise<RosterMembershipRef[]>;
  names(userIds: readonly string[], tenantId: string): Promise<Map<string, string | null>>;
  cancelBackend(pid: number): Promise<boolean>;
  poolMax(): number;
  now(): Date;
}

export const defaultCoachingReadDeps = (): CoachingReadDeps => ({
  pool: { connect: () => getPool().connect() },
  cancelBackend: (pid) => cancelBackend(pid, () => getPool().options),
  poolMax: () => getPool().options.max ?? 30,
  memberships: (ids, tenantId) => membershipRepository.findAnyByUsersAndTenant(ids, tenantId),
  names: (ids, tenantId) => agentNamesOrNone(ids, tenantId, 'coaching'),
  now: () => new Date(),
});

/** Answers held at once. */
export const COACHING_CACHE_MAX_ENTRIES = 500;

/** The snapshot's cache key: what its SQL reads, never the two agents (module note). */
export function coachingSnapshotKey(q: Pick<CoachingQueryRead, 'tenantId' | 'accountId' | 'campaignId' | 'from' | 'to' | 'timezone' | 'result'>): string {
  return JSON.stringify([q.tenantId, q.accountId, q.campaignId, q.from, q.to, q.timezone, q.result.id, STYLE_RUBRIC_VERSION]);
}

/**
 * The judged facets a tenant's supervisors often mark wrong for this checklist (TS24): those recorded
 * as demoted (`recorded`, sticky: the first crossing of the threshold, kept until the checklist
 * version changes), and any whose current answers pass it (more than `STYLE_DEMOTE_DISAGREE_SHARE` of
 * at least `STYLE_DEMOTE_MIN_REVIEWED` disagree). Shown only.
 */
export function demotedFacets(counts: readonly StyleFeedbackCount[], recorded: readonly TalkingStyleFacetKey[] = []): TalkingStyleFacetKey[] {
  const now = counts
    .filter((c) => c.answers >= STYLE_DEMOTE_MIN_REVIEWED && c.disagreements > STYLE_DEMOTE_DISAGREE_SHARE * c.answers)
    .map((c) => c.facet);
  return [...new Set<TalkingStyleFacetKey>([...recorded, ...now])]
    .filter((f) => TALKING_STYLE_FACETS[f]?.kind === 'judged')
    .sort();
}

/** The options' cohort read. */
export interface CoachingCohortRead {
  agents: AgencyCoachingCohortAgent[];
  /** When the campaign's first scored call was made; null before any. */
  styleStartedAt: Date | null;
}

/** Settings › Talking style's read. */
export interface CoachingSettingsRead {
  usedToday: { tenant: number; account: number };
  campaigns: Array<{ campaign_id: string; name: string; records_calls: boolean; conversations: number; scored: number }>;
}

/** A plan's weekly figures, read for its progress. */
export interface CoachingPlanRead {
  weeks: StyleWeekCounts[];
  conversions: StyleWeekConversion[];
  recent: StyleRecentCallRow[];
}

export class CoachingReads {
  private readonly reads: BudgetedReads;
  private readonly snapshots: SharedReads<CoachingSnapshot>;
  private readonly evidence: SharedReads<AgencyStylePointer[]>;
  private readonly cohortCache: TtlCache<CoachingCohortRead>;
  private readonly deps: CoachingReadDeps;

  constructor(opts: {
    deps?: Partial<CoachingReadDeps>;
    ttlMs?: number;
    timeoutMs?: number;
    maxEntries?: number;
    /** Compare's limiter, shared (module note); absent: one of its own from `perTenant` and `global` (tests). */
    limiter?: TenantReadLimiter;
    perTenant?: number;
    global?: number;
  } = {}) {
    this.deps = { ...defaultCoachingReadDeps(), ...opts.deps };
    const ttlMs = opts.ttlMs ?? COACHING_CACHE_TTL_MS;
    const maxEntries = opts.maxEntries ?? COACHING_CACHE_MAX_ENTRIES;
    this.reads = new BudgetedReads({
      deps: this.deps,
      perTenant: opts.perTenant ?? COMPARE_TENANT_CONCURRENT_READS,
      global: opts.global ?? (() => compareGlobalReadLimit(this.deps.poolMax())),
      ...(opts.limiter ? { limiter: opts.limiter } : {}),
      timeoutMs: opts.timeoutMs ?? COACHING_READ_TIMEOUT_MS,
      budget: COMPARE_STATEMENT_BUDGET,
      busy: () => new CoachingRefusal('coaching_busy'),
      timedOut: () => new CoachingRefusal('coaching_timed_out'),
      aborted: () => new CoachingAborted(),
      refused: (reason) => agencyCoachingReadsRefusedTotal.inc({ reason }),
    });
    this.snapshots = new SharedReads(this.reads, new TtlCache<CoachingSnapshot>({ ttlMs, maxEntries, name: 'agency-coaching' }));
    this.evidence = new SharedReads(this.reads, new TtlCache<AgencyStylePointer[]>({ ttlMs, maxEntries, name: 'agency-coaching-evidence' }));
    this.cohortCache = new TtlCache<CoachingCohortRead>({ ttlMs, maxEntries, name: 'agency-coaching-cohort' });
  }

  /** The production reads: Compare's limiter, shared. */
  static shared(): CoachingReads {
    return new CoachingReads({ limiter: compareFamilyLimiter() });
  }

  /**
   * The comparison: the snapshot (cached, joined, or read under a slot), the two agents picked from
   * it, then their pointers' evidence (cached, joined, or read under a slot). Throws
   * {@link CoachingRefusal}; {@link CoachingAborted} when `signal` aborts first.
   */
  async query(q: CoachingQueryRead, signal?: AbortSignal): Promise<CoachingQueryOutcome> {
    const key = coachingSnapshotKey(q);
    const snap = await this.snapshots.get(key, q.tenantId, (gone) => this.readSnapshot(q, gone), signal);
    const planned = planCoaching(snap, { campaignId: q.campaignId, from: q.from, to: q.to, timezone: q.timezone, picked: q.agentIds });
    if (planned === null) return { kind: 'not_in_cohort' };
    if (planned.pointers.length === 0) return { kind: 'ok', response: coachingAnswer(planned, []) };
    const evidenceKey = JSON.stringify([key, snap.asOf.getTime(), q.agentIds]);
    const pointers = await this.evidence.get(evidenceKey, q.tenantId, async (gone) => {
      const requests = evidenceRequests(planned.pointers, q.agentIds, planned.ahead);
      const { rows, logs } = await this.reads.snapshot(async (db) => {
        const rows = await agencyCoachingReadRepository.evidence(db, {
          ...scopeOf(q), rubricVersion: STYLE_RUBRIC_VERSION, result: resultSource(q.result),
          band: snap.band, stretchMedian: snap.stretchMedian, requests,
        });
        const chosen = chooseEvidence(rows, planned.pointers.length, q.timezone);
        const logs = await agencyCoachingReadRepository.transcripts(db, q.tenantId, [...new Set(chosen.map((c) => c.row.call_id))]);
        return { rows: chosen, logs };
      }, gone, this.timing('evidence'));
      return pointersWithEvidence(planned.pointers, rows, logs, outcomeLabeller(q.codes));
    }, signal);
    return { kind: 'ok', response: coachingAnswer(planned, pointers) };
  }

  /**
   * The options' cohort: Compare's cohort with each agent's conversations and scored calls, and when
   * the campaign's first call was scored; its own 30 s cache.
   */
  async cohort(q: CoachingWindowScope, signal?: AbortSignal): Promise<CoachingCohortRead> {
    if (signal?.aborted) throw new CoachingAborted();
    const key = JSON.stringify([q.tenantId, q.accountId, q.campaignId, q.from, q.to, q.timezone]);
    const cached = this.cohortCache.get(key);
    if (cached) return cached;
    const release = this.reads.acquire(q.tenantId);
    try {
      const read = await this.reads.snapshot(async (db) => {
        const attempts = await rosterAttemptTotals({ tenantId: q.tenantId, accountId: q.accountId }, rosterParams({ from: q.start, to: q.end, campaignId: q.campaignId }), db);
        const ids = attempts.map((r) => r.agent_user_id);
        const mix = await agencyCoachingReadRepository.mix(db, { ...scopeOf(q), agentIds: ids, result: { kind: 'promises' }, timezone: q.databaseTimezone });
        const coverage = await agencyCoachingReadRepository.coverage(db, { ...scopeOf(q), rubricVersion: STYLE_RUBRIC_VERSION, timezone: q.databaseTimezone });
        const startedAt = await agencyCallStyleRepository.firstScoredAt(db, { tenantId: q.tenantId, accountId: q.accountId, campaignId: q.campaignId });
        return { attempts, mix, coverage: coverage.agents, startedAt };
      }, signal, this.timing('options'));
      if (signal?.aborted) throw new CoachingAborted();
      const memberships = await this.deps.memberships(read.attempts.map((r) => r.agent_user_id), q.tenantId);
      const { rows, active } = cohortMembership(read.attempts, memberships, q.accountId);
      const names = await this.deps.names(rows.map((r) => r.agent_user_id), q.tenantId);
      const conversations = new Map<string, number>();
      for (const r of read.mix) conversations.set(r.agent_user_id, (conversations.get(r.agent_user_id) ?? 0) + r.conversations);
      const scored = new Map(read.coverage.map((c) => [c.agent_user_id, c.scored]));
      const agents: AgencyCoachingCohortAgent[] = rows.map((r) => {
        const n = conversations.get(r.agent_user_id) ?? r.connected;
        return {
          agent_user_id: r.agent_user_id,
          name: names.get(r.agent_user_id) ?? null,
          conversations: n,
          scored: scored.get(r.agent_user_id) ?? 0,
          reportable: n >= AGENCY_ROSTER_MIN_RATE_DENOMINATOR,
          active: active.has(r.agent_user_id),
        };
      });
      agents.sort((x, y) => y.conversations - x.conversations
        || (x.name ?? '￿').localeCompare(y.name ?? '￿')
        || x.agent_user_id.localeCompare(y.agent_user_id));
      const out: CoachingCohortRead = { agents, styleStartedAt: read.startedAt };
      this.cohortCache.set(key, out);
      return out;
    } finally {
      release();
    }
  }

  /** A plan's weekly figures and its recent calls, in one snapshot under a slot (not cached: a plan is read alone). */
  async plan(q: {
    tenantId: string; accountId: string; campaignId: string; agentId: string;
    start: Date; from: Date; to: Date; result: AgencyCompareMetricInfo; band: { low: number; high: number } | null; recentLimit: number;
  }, signal?: AbortSignal): Promise<CoachingPlanRead> {
    const release = this.reads.acquire(q.tenantId);
    try {
      return await this.reads.snapshot(async (db) => {
        const scope = { tenantId: q.tenantId, accountId: q.accountId, campaignId: q.campaignId, from: q.from, to: q.to };
        const source = resultSource(q.result);
        const weeks = await agencyCoachingReadRepository.styleWeeks(db, { ...scope, agentId: q.agentId, start: q.start, rubricVersion: STYLE_RUBRIC_VERSION, band: q.band });
        const conversions = await agencyCoachingReadRepository.conversionWeeks(db, { ...scope, agentId: q.agentId, start: q.start, result: source });
        const recent = await agencyCoachingReadRepository.recentCalls(db, {
          ...scope, from: q.start, agentId: q.agentId, rubricVersion: STYLE_RUBRIC_VERSION, result: source, limit: q.recentLimit,
        });
        return { weeks, conversions, recent };
      }, signal, this.timing('plan'));
    } finally {
      release();
    }
  }

  /**
   * Settings › Talking style's figures, in one snapshot under a slot and its statement budget: the
   * calls taken today on the cap's clock (the tenant's, and this account's of them; since `capDayStart`)
   * and the account's campaigns' counts.
   */
  async settings(q: { tenantId: string; accountId: string; from: Date; to: Date; capDayStart: Date }, signal?: AbortSignal): Promise<CoachingSettingsRead> {
    const release = this.reads.acquire(q.tenantId);
    try {
      return await this.reads.snapshot(async (db) => {
        const usedToday = await agencyCallStyleRepository.takenSince(db, q.tenantId, q.accountId, q.capDayStart);
        const campaigns = await agencyCoachingReadRepository.settingsCampaigns(db, { tenantId: q.tenantId, accountId: q.accountId, from: q.from, to: q.to, rubricVersion: STYLE_RUBRIC_VERSION });
        return { usedToday, campaigns };
      }, signal, this.timing('settings'));
    } finally {
      release();
    }
  }

  /** Slots the tenant holds now (Compare's and Coaching's together when the limiter is shared). Test and diagnostic use. */
  inFlight(tenantId: string): number {
    return this.reads.inFlight(tenantId);
  }

  /** Drop every cached answer. */
  clear(): void {
    this.snapshots.clear();
    this.evidence.clear();
    this.cohortCache.clear();
  }

  private timing(read: CoachingReadKind) {
    return (result: Parameters<typeof agencyCoachingReadSeconds.observe>[0]['result'], seconds: number) =>
      agencyCoachingReadSeconds.observe({ read, result }, seconds);
  }

  /** The snapshot (module note). */
  private async readSnapshot(q: CoachingQueryRead, gone: AbortSignal): Promise<CoachingSnapshot> {
    const asOf = this.deps.now();
    const source = resultSource(q.result);
    const read = await this.reads.snapshot(async (db: PoolClient) => {
      const scope = scopeOf(q);
      const attempts = await rosterAttemptTotals({ tenantId: q.tenantId, accountId: q.accountId }, rosterParams({ from: q.start, to: q.end, campaignId: q.campaignId }), db);
      const ids = attempts.map((r) => r.agent_user_id);
      const cohortScope = { campaignId: q.campaignId, tenantId: q.tenantId, accountId: q.accountId, from: q.start, to: q.end, agentIds: ids };
      const promises = source.kind === 'promises' ? await agencyCompareReadRepository.promises(db, cohortScope, { inbound: false }) : null;
      const rollup = source.kind === 'outcomes' ? await agencyCompareReadRepository.rollupCodes(db, cohortScope) : null;
      // Promises already count the soft phone (Compare's statement without inbound); success and an
      // outcome set add the agents' soft-phone conversations to the dialler's (D7).
      const softPhone = source.kind === 'promises' ? [] : await agencyCoachingReadRepository.softPhoneOutcomes(db, { ...scope, agentIds: ids });
      const style = await agencyCoachingReadRepository.styleAgents(db, { ...scope, rubricVersion: STYLE_RUBRIC_VERSION, result: source });
      const band = bandOf(style.converting_share_p25, style.converting_share_p75);
      // The cohort (Compare's membership filter) before the links, so the longest-stretch arms are
      // cut at the COHORT's median, the one the findings judge against: an agent with style rows on
      // the campaign but outside the cohort never moves the line.
      const memberships = await this.deps.memberships(ids, q.tenantId);
      const cohortIds = new Set(cohortMembership(attempts, memberships, q.accountId).rows.map((r) => r.agent_user_id));
      const stretchMedian = stretchMedianOf(style.agents.filter((a) => cohortIds.has(a.agent_user_id)));
      const links = await agencyCoachingReadRepository.styleLinks(db, { ...scope, rubricVersion: STYLE_RUBRIC_VERSION, result: source, band, stretchMedian });
      const coverage = await agencyCoachingReadRepository.coverage(db, { ...scope, rubricVersion: STYLE_RUBRIC_VERSION, timezone: q.databaseTimezone });
      const mix = await agencyCoachingReadRepository.mix(db, { ...scope, agentIds: ids, result: source, timezone: q.databaseTimezone });
      const feedback = await agencyCallStyleRepository.feedbackCounts(q.tenantId, STYLE_RUBRIC_VERSION, db);
      const demotions = await agencyCallStyleRepository.demotions(q.tenantId, STYLE_RUBRIC_VERSION, db);
      return { attempts, memberships, promises, rollup, softPhone, style, band, stretchMedian, links, coverage, mix, feedback, demotions };
    }, gone, this.timing('query'));
    if (gone.aborted) throw new CoachingAborted();

    const { rows } = cohortMembership(read.attempts, read.memberships, q.accountId);
    const promisesBy = new Map((read.promises ?? []).map((p) => [p.agent_user_id, p]));
    const rollupBy = groupBy(read.rollup ?? [], (r) => r.agent_user_id);
    const softPhoneBy = groupBy(read.softPhone, (r) => r.agent_user_id);
    const cohort = rows.map((r) => ({
      agent_user_id: r.agent_user_id,
      sources: withSoftPhone({
        agent_user_id: r.agent_user_id,
        roster: r,
        occupancy: null,
        rollup: read.rollup === null ? null : sumBy(rollupBy.get(r.agent_user_id) ?? [], (c) => c.disposition_code, (c) => c.conversations),
        promises: read.promises === null ? null : { promises: 0, amount: 0, other_conversations: 0, ...promisesBy.get(r.agent_user_id) },
        callbacks: null,
        break_overruns: null,
      }, softPhoneBy.get(r.agent_user_id) ?? [], source.kind),
    }));
    const names = await this.deps.names(cohort.map((a) => a.agent_user_id), q.tenantId);
    return {
      asOf,
      result: q.result,
      cohort,
      names,
      style: read.style.agents,
      pace: read.style.pace,
      links: read.links,
      band: read.band,
      stretchMedian: read.stretchMedian,
      coverage: read.coverage.agents,
      cappedDays: read.coverage.cappedDays,
      mix: read.mix,
      demoted: demotedFacets(read.feedback, read.demotions),
    };
  }
}

/** The repository's scope of a window. */
function scopeOf(q: Pick<CoachingWindowScope, 'tenantId' | 'accountId' | 'campaignId' | 'start' | 'end'>) {
  return { tenantId: q.tenantId, accountId: q.accountId, campaignId: q.campaignId, from: q.start, to: q.end };
}

function sumBy<T, K>(rows: readonly T[], keyOf: (row: T) => K, valueOf: (row: T) => number): Map<K, number> {
  const out = new Map<K, number>();
  for (const row of rows) out.set(keyOf(row), (out.get(keyOf(row)) ?? 0) + valueOf(row));
  return out;
}

/** What a result's SQL converts on, re-exported for the plan routes. */
export type { CoachingResultSource };
