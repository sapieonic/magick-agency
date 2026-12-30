/**
 * The Coaching page's own reads (docs/talking-style.md §5, §6, §7.4, §10.5): the statements over
 * `agency_call_style` and the call tables that Compare's do not serve. Each is ONE statement for the
 * whole cohort of one campaign over a window (never one per agent or per facet), run on the caller's
 * client inside the coaching read's read-only REPEATABLE READ transaction under its
 * `statement_timeout` (`agency/coaching/read.ts`). The cohort itself and the result's figures are
 * Compare's statements (`rosterAttemptTotals`, `COACHING_PROMISES_SQL`, `COMPARE_ROLLUP_CODES_SQL`).
 *
 * Every statement names the tenant, the account and the campaign. The style rows are read on
 * `idx_agency_call_style_campaign_scored` (tenant, campaign, `call_started_at`) where scored, the
 * coverage on its complement `idx_agency_call_style_campaign_unscored` too, an agent's weeks and the
 * evidence calls on `idx_agency_call_style_agent`; the integration suite holds the plans.
 *
 * ── A call's conversion ─────────────────────────────────────────────────────
 * Read at request time, never stored on the style row, because an outcome can be overridden after
 * the call (§10.5). A dialler call's attempt, a soft-phone call's manual call: a promise
 * (`promise_date`), a success code of the campaign's catalog (`successDispositionSql`, the roster's
 * predicate), or a code of the outcome set.
 *
 * ── The figures ─────────────────────────────────────────────────────────────
 *  - **Talk share** per call: agent seconds over both sides' when the transcript was timed and some
 *    talk was, else agent words over both sides' (`measureTalk`'s rule, recomputed from the stored
 *    counts).
 *  - **Pace** per call: agent words per minute of agent talk on a timed call. Shown only (TS9, TS33):
 *    `measureTalk` counts timed turns' words only, the stored words are every turn's, and a timed
 *    call has at least 80% of its turns timed, so the two differ a little; it is never judged.
 *  - **The facets' arms** for the links (§6.1) are counted per agent and talk-length band
 *    (`STYLE_LINK_TALK_BAND_EDGES`), so the campaign's arms are the sum over agents and each agent's
 *    the sum over bands: one statement serves both.
 */
import {
  STYLE_LINK_TALK_BAND_EDGES,
  STYLE_LONGEST_STRETCH_RATIO,
  STYLE_MOOD_SHIFT_STEP,
  type StyleMixBand,
  type TalkingStyleFacetKey,
} from '@magick-agency/contracts/api/agency/coaching';
import { successDispositionSql } from '@magick-agency/domain/success-disposition';
import { AGENT_LEG_TALK_ATTEMPT_SQL, CONVERSATION_ATTEMPT_SQL } from './sql-fragments.js';
import { SOFTPHONE_CONNECTED_SQL } from './softphone-campaign-sql.js';
import { params } from './query-builders.js';
import type { RosterQueryable } from './agent-roster-stats.js';
import { campaignRecordsCalls } from '../../../agency/campaign-recording.js';

/** What a call is converted on: the supervisor's result (TS6). */
export type CoachingResultSource =
  | { kind: 'promises' }
  | { kind: 'success' }
  | { kind: 'outcomes'; codes: readonly string[] };

/** One campaign over `[from, to)` in an account. */
export interface CoachingScope {
  tenantId: string;
  accountId: string;
  campaignId: string;
  from: Date;
  to: Date;
}

/** The facets the model reads and whose arms are yes/no columns. */
const YES_NO = ['open_question_early', 'acknowledged', 'language_match', 'commitment_asked', 'next_step_confirmed'] as const;

/** One agent's counts behind every facet (or one week's, for a plan). */
export interface StyleFacetCounts {
  scored: number;
  timed: number;
  opening_n: number;
  opening_k: number;
  right_party_n: number;
  right_party_k: number;
  open_question_early_n: number;
  open_question_early_k: number;
  acknowledged_n: number;
  acknowledged_k: number;
  empathy_n: number;
  empathy_k: number;
  objection_calls: number;
  objections_raised: number;
  objections_answered: number;
  language_match_n: number;
  language_match_k: number;
  commitment_asked_n: number;
  commitment_asked_k: number;
  next_step_confirmed_n: number;
  next_step_confirmed_k: number;
  stretch_n: number;
  stretch_median: number | null;
  pauses_n: number;
  pauses_sum: number;
  share_n: number;
  share_median: number | null;
  /** Calls whose share is inside the band given; 0 when no band was given. */
  inband_k: number;
  mood_n: number;
  mood_calmer: number;
}

export interface StyleAgentCounts extends StyleFacetCounts {
  agent_user_id: string;
}

export interface StyleWeekCounts extends StyleFacetCounts {
  /** Weeks from the plan's start instant (negative before it). */
  week: number;
}

/** One agent's median pace per detected language, over timed calls (TS33). */
export interface StylePaceRow {
  agent_user_id: string;
  language: string | null;
  calls: number;
  median: number;
}

/** What {@link AgencyCoachingReadRepository.styleAgents} answers. */
export interface StyleAgentsRead {
  agents: StyleAgentCounts[];
  pace: StylePaceRow[];
  /** p25 and p75 of talk share over the campaign's CONVERTING scored calls (`percentile_cont`), for the band (§6.2). */
  converting_share_p25: number | null;
  converting_share_p75: number | null;
}

/** One facet's two arms in one agent's talk-length band: calls and conversions. */
export interface StyleArmCounts {
  with: number;
  with_converted: number;
  without: number;
  without_converted: number;
}

/** One agent's arms in one talk-length band, for every judged facet. */
export interface StyleLinkRow {
  agent_user_id: string;
  /** 0, 1 or 2: under 90 s, 90 s to 4 min, over 4 min (`STYLE_LINK_TALK_BAND_EDGES`). */
  talk_band: number;
  arms: Partial<Record<TalkingStyleFacetKey, StyleArmCounts>>;
  /** Calls with a talk share inside the band. */
  inband: number;
}

/** One agent's talking style coverage by status (TS15, TS34). */
export interface StyleCoverageRow {
  agent_user_id: string;
  scored: number;
  older_version: number;
  too_short: number;
  capped: number;
  not_sampled: number;
  unreadable: number;
  queued: number;
}

/** One agent's conversations in one call-mix band (§5.2 step 4), with what "How alike" needs (TS13). */
export interface StyleMixRow {
  agent_user_id: string;
  band: StyleMixBand;
  conversations: number;
  conversions: number;
  before_2pm: number;
  talk_seconds: number;
}

/** One agent's soft-phone conversations on the campaign ending in one outcome code, and how many were a success. */
export interface StyleSoftPhoneOutcomeRow {
  agent_user_id: string;
  disposition_code: string | null;
  conversations: number;
  successes: number;
}

/** A week of one agent's conversations on the campaign: their count and conversions (a plan's context). */
export interface StyleWeekConversion {
  week: number;
  conversations: number;
  conversions: number;
}

/** An evidence candidate (§7.4): a scored call with its transcript still kept. */
export interface StyleEvidenceRow {
  /** Which request it answers (the caller's key). */
  slot: string;
  call_id: string;
  call_kind: 'campaign' | 'manual';
  attempt_id: string | null;
  /** The soft-phone call (its call page's id) for a `manual` row, off the leg; null for `campaign`. */
  manual_call_id: string | null;
  agent_user_id: string;
  call_started_at: Date;
  talk_seconds: number;
  disposition_code: string | null;
  converted: boolean;
  moments: Array<{ facet: string; kind: string; turn_index: number; start_seconds: number | null }>;
  longest_stretch_at: number | null;
}

/** A plan evidence call's style row, as {@link AgencyCoachingReadRepository.callKinds} reads it. */
export interface StyleEvidenceCallKind {
  call_kind: 'campaign' | 'manual';
  /** The dialler attempt; null for a soft-phone call. */
  attempt_id: string | null;
  /** The soft-phone call, off the leg; null for a dialler call. */
  manual_call_id: string | null;
  /** Whose call it is. */
  agent_user_id: string;
  /** Its reading is `scored`. */
  scored: boolean;
}

/** One of an agent's recent scored calls (a plan's list), with its raw style columns for the ticks. */
export interface StyleRecentCallRow {
  call_id: string;
  call_kind: 'campaign' | 'manual';
  attempt_id: string | null;
  /** The soft-phone call, off the leg; null for a dialler call. */
  manual_call_id: string | null;
  call_started_at: Date;
  disposition_code: string | null;
  converted: boolean;
  /** The style columns as read (greeted … next_step_confirmed, timing_ok, longest_stretch_seconds). */
  row: Record<string, unknown>;
  share: number | null;
}

/** One evidence request: an agent set, a facet, done or missed, converted or not (§7.4). */
export interface StyleEvidenceRequest {
  slot: string;
  agentIds: readonly string[];
  facet: TalkingStyleFacetKey;
  /** `missed`: the agent's own calls where it was missed; `done`: a contrast call that shows it. */
  kind: 'done' | 'missed';
  converted: boolean;
  minTalkSeconds: number;
  /** Prefer this agent's calls (the contrast's other agent), then the rest of `agentIds`. */
  prefer?: string | null;
  limit: number;
}

const n = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/** A call's conversion on `result` for alias `x` (an attempt or a manual call) on catalog `catalog`. */
function convertedOn(result: CoachingResultSource, x: string, catalog: string, codesParam: () => string): string {
  switch (result.kind) {
    case 'promises': return `${x}.promise_date IS NOT NULL`;
    case 'success': return successDispositionSql({ attempt: x, catalog });
    case 'outcomes': return `${x}.disposition_code = ANY(${codesParam()}::text[])`;
  }
}

/**
 * A style row's conversion (module note): its attempt's or its manual call's, by its kind. The
 * attempt is `a`, the manual call `m`, the campaign `camp`.
 */
function styleConvertedSql(result: CoachingResultSource, codesParam: () => string): string {
  return `CASE s.call_kind
            WHEN 'campaign' THEN COALESCE(${convertedOn(result, 'a', 'camp.disposition_catalog', codesParam)}, false)
            ELSE COALESCE(${convertedOn(result, 'm', 'camp.disposition_catalog', codesParam)}, false)
          END`;
}

/** The talk share of a style row (module note). */
const SHARE_SQL = `CASE
            WHEN s.timing_ok AND coalesce(s.agent_talk_seconds, 0) + coalesce(s.customer_talk_seconds, 0) > 0
              THEN (s.agent_talk_seconds / (s.agent_talk_seconds + s.customer_talk_seconds))::float8
            WHEN coalesce(s.agent_words, 0) + coalesce(s.customer_words, 0) > 0
              THEN s.agent_words::float8 / (s.agent_words + s.customer_words)
          END`;

/** The talk-length band of a style row (§6.1). */
const TALK_BAND_SQL = `CASE WHEN s.talk_seconds < ${STYLE_LINK_TALK_BAND_EDGES[0]} THEN 0 WHEN s.talk_seconds < ${STYLE_LINK_TALK_BAND_EDGES[1]} THEN 1 ELSE 2 END`;

/**
 * The scored style rows of the campaign's window (or one agent's, `agentParam`), the current
 * checklist only, with their talk share, pace and conversion. Joins the call tables only for the
 * conversion: a dialler row's attempt by its id, a soft-phone row's leg and manual call by theirs.
 */
function scoredCallsCte(o: {
  /** The WHERE clause's scope over `s` (tenant, campaign or agent, account, window). */
  scope: string;
  rubricVersion: string;
  converted: string | null;
}): string {
  const joins = o.converted === null ? '' : `
      LEFT JOIN agency_call_attempts a ON s.call_kind = 'campaign' AND a.id = s.attempt_id
      LEFT JOIN agency_calls lc ON s.call_kind = 'manual' AND lc.id = s.call_id
      LEFT JOIN agency_manual_calls m ON m.id = lc.manual_call_id`;
  return `calls AS MATERIALIZED (
    SELECT s.call_id, s.agent_user_id, s.call_started_at, s.talk_seconds, s.timing_ok,
           s.greeted, s.gave_name, s.gave_company, s.gave_reason, s.right_party, s.open_question_early,
           s.acknowledged, s.hardship, s.empathy_shown, s.objections_raised, s.objections_answered,
           s.language_match, s.commitment_asked, s.next_step_confirmed, s.long_pauses,
           s.longest_stretch_seconds, s.mood_shift, s.detected_language,
           ${SHARE_SQL} AS share,
           CASE WHEN s.timing_ok AND s.agent_talk_seconds > 0 THEN (s.agent_words / (s.agent_talk_seconds / 60.0))::float8 END AS pace,
           ${TALK_BAND_SQL} AS talk_band,
           ${o.converted ?? 'NULL::boolean'} AS converted
      FROM agency_call_style s
      JOIN agency_campaigns camp ON camp.id = s.campaign_id AND camp.tenant_id = s.tenant_id${joins}
     WHERE ${o.scope}
       AND s.status = 'scored' AND s.rubric_version = ${o.rubricVersion}
  )`;
}

/** The per-group counts behind every facet (see {@link StyleFacetCounts}); `band` adds the in-band count. */
function facetCountsSql(band: { low: string; high: string } | null): string {
  const yesNo = YES_NO.map((f) => `count(${f})::int AS ${f}_n, count(*) FILTER (WHERE ${f})::int AS ${f}_k`).join(',\n           ');
  return `count(*)::int AS scored,
           count(*) FILTER (WHERE timing_ok)::int AS timed,
           count(*) FILTER (WHERE greeted IS NOT NULL AND gave_name IS NOT NULL AND gave_company IS NOT NULL AND gave_reason IS NOT NULL)::int AS opening_n,
           count(*) FILTER (WHERE greeted AND gave_name AND gave_company AND gave_reason)::int AS opening_k,
           count(right_party)::int AS right_party_n,
           count(*) FILTER (WHERE right_party = 1)::int AS right_party_k,
           ${yesNo},
           count(*) FILTER (WHERE hardship AND empathy_shown IS NOT NULL)::int AS empathy_n,
           count(*) FILTER (WHERE hardship AND empathy_shown)::int AS empathy_k,
           count(*) FILTER (WHERE objections_raised > 0 AND objections_answered IS NOT NULL)::int AS objection_calls,
           coalesce(sum(objections_raised) FILTER (WHERE objections_raised > 0 AND objections_answered IS NOT NULL), 0)::int AS objections_raised,
           coalesce(sum(objections_answered) FILTER (WHERE objections_raised > 0 AND objections_answered IS NOT NULL), 0)::int AS objections_answered,
           count(*) FILTER (WHERE timing_ok AND longest_stretch_seconds IS NOT NULL)::int AS stretch_n,
           percentile_cont(0.5) WITHIN GROUP (ORDER BY longest_stretch_seconds) FILTER (WHERE timing_ok AND longest_stretch_seconds IS NOT NULL) AS stretch_median,
           count(*) FILTER (WHERE timing_ok AND long_pauses IS NOT NULL)::int AS pauses_n,
           coalesce(sum(long_pauses) FILTER (WHERE timing_ok AND long_pauses IS NOT NULL), 0)::int AS pauses_sum,
           count(share)::int AS share_n,
           percentile_cont(0.5) WITHIN GROUP (ORDER BY share) AS share_median,
           ${band ? `count(*) FILTER (WHERE share BETWEEN ${band.low}::float8 AND ${band.high}::float8)::int` : '0'} AS inband_k,
           count(mood_shift)::int AS mood_n,
           count(*) FILTER (WHERE mood_shift >= ${STYLE_MOOD_SHIFT_STEP})::int AS mood_calmer`;
}

function readCounts(r: Record<string, unknown>): StyleFacetCounts {
  return {
    scored: n(r['scored']), timed: n(r['timed']),
    opening_n: n(r['opening_n']), opening_k: n(r['opening_k']),
    right_party_n: n(r['right_party_n']), right_party_k: n(r['right_party_k']),
    open_question_early_n: n(r['open_question_early_n']), open_question_early_k: n(r['open_question_early_k']),
    acknowledged_n: n(r['acknowledged_n']), acknowledged_k: n(r['acknowledged_k']),
    empathy_n: n(r['empathy_n']), empathy_k: n(r['empathy_k']),
    objection_calls: n(r['objection_calls']), objections_raised: n(r['objections_raised']), objections_answered: n(r['objections_answered']),
    language_match_n: n(r['language_match_n']), language_match_k: n(r['language_match_k']),
    commitment_asked_n: n(r['commitment_asked_n']), commitment_asked_k: n(r['commitment_asked_k']),
    next_step_confirmed_n: n(r['next_step_confirmed_n']), next_step_confirmed_k: n(r['next_step_confirmed_k']),
    stretch_n: n(r['stretch_n']), stretch_median: num(r['stretch_median']),
    pauses_n: n(r['pauses_n']), pauses_sum: n(r['pauses_sum']),
    share_n: n(r['share_n']), share_median: num(r['share_median']), inband_k: n(r['inband_k']),
    mood_n: n(r['mood_n']), mood_calmer: n(r['mood_calmer']),
  };
}

/** The arms of each judged facet (§6.1): `[with, without]` predicates over the `calls` CTE. */
function armPredicates(band: { low: string; high: string } | null, stretchMedian: string | null): Array<[TalkingStyleFacetKey, string, string]> {
  return [
    ['opening_complete', 'greeted AND gave_name AND gave_company AND gave_reason',
      'greeted IS NOT NULL AND gave_name IS NOT NULL AND gave_company IS NOT NULL AND gave_reason IS NOT NULL AND NOT (greeted AND gave_name AND gave_company AND gave_reason)'],
    ['right_party', 'right_party = 1', 'right_party = 0'],
    ['talk_share',
      band ? `share BETWEEN ${band.low}::float8 AND ${band.high}::float8` : 'false',
      band ? `share > ${band.high}::float8` : 'false'],
    ['longest_stretch',
      stretchMedian ? `timing_ok AND longest_stretch_seconds < ${stretchMedian}::float8` : 'false',
      stretchMedian ? `timing_ok AND longest_stretch_seconds > ${STYLE_LONGEST_STRETCH_RATIO} * ${stretchMedian}::float8` : 'false'],
    ['open_question_early', 'open_question_early', 'NOT open_question_early'],
    ['acknowledged', 'acknowledged', 'NOT acknowledged'],
    ['empathy_shown', 'hardship AND empathy_shown', 'hardship AND NOT empathy_shown'],
    ['objections_answered', 'objections_raised > 0 AND objections_answered = objections_raised', 'objections_raised > 0 AND objections_answered < objections_raised'],
    ['language_match', 'language_match', 'NOT language_match'],
    ['commitment_asked', 'commitment_asked', 'NOT commitment_asked'],
    ['next_step_confirmed', 'next_step_confirmed', 'NOT next_step_confirmed'],
  ];
}

/** The model facets' moments as stored: what an evidence request matches with `@>`. */
const MODEL_FACETS: ReadonlySet<string> = new Set([
  'opening_complete', 'right_party', 'open_question_early', 'acknowledged', 'empathy_shown',
  'objections_answered', 'language_match', 'commitment_asked', 'next_step_confirmed',
]);

/** The local hour before which a call counts as "before 2:00 PM" (§8.3 Region E). */
const BEFORE_HOUR = 14;

export class AgencyCoachingReadRepository {
  /**
   * Every cohort agent's counts behind every facet, their median pace per language, and the
   * converting calls' talk-share percentiles for the band (§4.2, §6.2): one statement over the
   * campaign's scored rows of the current checklist.
   */
  async styleAgents(db: RosterQueryable, q: CoachingScope & { rubricVersion: number; result: CoachingResultSource }): Promise<StyleAgentsRead> {
    const p = params();
    const scope = `s.tenant_id = ${p.add(q.tenantId)}::uuid AND s.campaign_id = ${p.add(q.campaignId)}::uuid AND s.account_id = ${p.add(q.accountId)}::uuid
       AND s.call_started_at >= ${p.add(q.from)}::timestamptz AND s.call_started_at < ${p.add(q.to)}::timestamptz`;
    const version = `${p.add(q.rubricVersion)}::smallint`;
    let codes: string | null = null;
    const codesParam = () => (codes ??= p.add([...(q.result.kind === 'outcomes' ? q.result.codes : [])]));
    const converted = styleConvertedSql(q.result, codesParam);
    const sql = `
      WITH ${scoredCallsCte({ scope, rubricVersion: version, converted })}
      SELECT 'agent' AS kind, agent_user_id, NULL::text AS language, ${facetCountsSql(null)},
             NULL::float8 AS pace_median, NULL::float8 AS p25, NULL::float8 AS p75
        FROM calls GROUP BY agent_user_id
      UNION ALL
      SELECT 'pace', agent_user_id, detected_language, ${facetCountsSql(null)},
             percentile_cont(0.5) WITHIN GROUP (ORDER BY pace), NULL, NULL
        FROM calls WHERE pace IS NOT NULL GROUP BY agent_user_id, detected_language
      UNION ALL
      SELECT 'band', NULL, NULL, ${facetCountsSql(null)},
             NULL, percentile_cont(0.25) WITHIN GROUP (ORDER BY share), percentile_cont(0.75) WITHIN GROUP (ORDER BY share)
        FROM calls WHERE converted AND share IS NOT NULL`;
    const { rows } = await db.query<Record<string, unknown>>(sql, p.values);
    const out: StyleAgentsRead = { agents: [], pace: [], converting_share_p25: null, converting_share_p75: null };
    for (const r of rows) {
      if (r['kind'] === 'agent') out.agents.push({ agent_user_id: String(r['agent_user_id']), ...readCounts(r) });
      else if (r['kind'] === 'pace') {
        out.pace.push({ agent_user_id: String(r['agent_user_id']), language: (r['language'] as string | null) ?? null, calls: n(r['scored']), median: n(r['pace_median']) });
      } else {
        out.converting_share_p25 = num(r['p25']);
        out.converting_share_p75 = num(r['p75']);
      }
    }
    return out;
  }

  /**
   * Every cohort agent's facet arms per talk-length band (§6.1), and their calls inside the
   * talk-share band: one statement. `band` null: the talk-share arms are empty; `stretchMedian`
   * null: the longest-stretch arms are.
   */
  async styleLinks(
    db: RosterQueryable,
    q: CoachingScope & { rubricVersion: number; result: CoachingResultSource; band: { low: number; high: number } | null; stretchMedian: number | null },
  ): Promise<StyleLinkRow[]> {
    const p = params();
    const scope = `s.tenant_id = ${p.add(q.tenantId)}::uuid AND s.campaign_id = ${p.add(q.campaignId)}::uuid AND s.account_id = ${p.add(q.accountId)}::uuid
       AND s.call_started_at >= ${p.add(q.from)}::timestamptz AND s.call_started_at < ${p.add(q.to)}::timestamptz`;
    const version = `${p.add(q.rubricVersion)}::smallint`;
    let codes: string | null = null;
    const codesParam = () => (codes ??= p.add([...(q.result.kind === 'outcomes' ? q.result.codes : [])]));
    const converted = styleConvertedSql(q.result, codesParam);
    const band = q.band === null ? null : { low: p.add(q.band.low), high: p.add(q.band.high) };
    const median = q.stretchMedian === null ? null : p.add(q.stretchMedian);
    const arms = armPredicates(band, median);
    const columns = arms.map(([facet, w, o]) => [
      `count(*) FILTER (WHERE ${w})::int AS "${facet}_w"`,
      `count(*) FILTER (WHERE (${w}) AND converted)::int AS "${facet}_wc"`,
      `count(*) FILTER (WHERE ${o})::int AS "${facet}_o"`,
      `count(*) FILTER (WHERE (${o}) AND converted)::int AS "${facet}_oc"`,
    ].join(',\n             ')).join(',\n             ');
    const sql = `
      WITH ${scoredCallsCte({ scope, rubricVersion: version, converted })}
      SELECT agent_user_id, talk_band,
             ${columns},
             ${band ? `count(*) FILTER (WHERE share BETWEEN ${band.low}::float8 AND ${band.high}::float8)::int` : '0'} AS inband
        FROM calls GROUP BY agent_user_id, talk_band`;
    const { rows } = await db.query<Record<string, unknown>>(sql, p.values);
    return rows.map((r) => ({
      agent_user_id: String(r['agent_user_id']),
      talk_band: n(r['talk_band']),
      inband: n(r['inband']),
      arms: Object.fromEntries(arms.map(([facet]) => [facet, {
        with: n(r[`${facet}_w`]), with_converted: n(r[`${facet}_wc`]), without: n(r[`${facet}_o`]), without_converted: n(r[`${facet}_oc`]),
      }])),
    }));
  }

  /**
   * Every cohort agent's style rows of the window by status (TS15, TS34), each half on its own
   * partial index (scored and not, 0090): scored with the current
   * checklist or an older one, and the rest. A `queued` row whose analysis ended without a reading
   * is unreadable, not waiting: the call's analysis `completed` (the reading is written in the same
   * transaction, so it never came: a job without the checklist, or a write that failed twice),
   * `failed`, `skipped` or `expired`, or the call gone. And the local days (in `timezone`) of the window on which a call was capped.
   */
  async coverage(db: RosterQueryable, q: CoachingScope & { rubricVersion: number; timezone: string }): Promise<{ agents: StyleCoverageRow[]; cappedDays: number }> {
    const values = [q.tenantId, q.campaignId, q.accountId, q.from, q.to, q.rubricVersion, q.timezone];
    const { rows } = await db.query<Record<string, unknown>>(
      `WITH rows AS MATERIALIZED (
         SELECT s.agent_user_id, s.status, s.rubric_version, s.call_started_at, false AS dead
           FROM agency_call_style s
          WHERE s.tenant_id = $1::uuid AND s.campaign_id = $2::uuid AND s.account_id = $3::uuid
            AND s.call_started_at >= $4::timestamptz AND s.call_started_at < $5::timestamptz
            AND s.status = 'scored'
         UNION ALL
         SELECT s.agent_user_id, s.status, s.rubric_version, s.call_started_at,
                (s.status = 'queued' AND (c.id IS NULL OR c.analysis_status IN ('completed', 'failed', 'skipped', 'expired', 'deleted'))) AS dead
           FROM agency_call_style s
           LEFT JOIN agency_calls c ON s.status = 'queued' AND c.id = s.call_id
          WHERE s.tenant_id = $1::uuid AND s.campaign_id = $2::uuid AND s.account_id = $3::uuid
            AND s.call_started_at >= $4::timestamptz AND s.call_started_at < $5::timestamptz
            AND s.status <> 'scored'
       )
       SELECT agent_user_id,
              count(*) FILTER (WHERE status = 'scored' AND rubric_version = $6::smallint)::int AS scored,
              count(*) FILTER (WHERE status = 'scored' AND rubric_version < $6::smallint)::int AS older_version,
              count(*) FILTER (WHERE status = 'too_short')::int AS too_short,
              count(*) FILTER (WHERE status = 'capped')::int AS capped,
              count(*) FILTER (WHERE status = 'not_sampled')::int AS not_sampled,
              count(*) FILTER (WHERE status IN ('no_speakers', 'failed') OR dead)::int AS unreadable,
              count(*) FILTER (WHERE status = 'queued' AND NOT dead)::int AS queued,
              NULL::int AS capped_days
         FROM rows GROUP BY agent_user_id
       UNION ALL
       SELECT NULL, 0, 0, 0, 0, 0, 0, 0,
              count(DISTINCT (call_started_at AT TIME ZONE $7::text)::date) FILTER (WHERE status = 'capped')::int
         FROM rows`,
      values,
    );
    const agents: StyleCoverageRow[] = [];
    let cappedDays = 0;
    for (const r of rows) {
      if (r['agent_user_id'] === null) { cappedDays = n(r['capped_days']); continue; }
      agents.push({
        agent_user_id: String(r['agent_user_id']),
        scored: n(r['scored']), older_version: n(r['older_version']), too_short: n(r['too_short']), capped: n(r['capped']),
        not_sampled: n(r['not_sampled']), unreadable: n(r['unreadable']), queued: n(r['queued']),
      });
    }
    return { agents, cappedDays };
  }

  /**
   * The cohort's dialler and soft-phone conversations by call-mix band (§5.2 step 4), with their
   * conversions on the result, those that started before 2:00 PM local time (in `timezone`), and their
   * talk seconds (TS13's "How alike"). Dialler: the roster's conversations (`CONVERSATION_ATTEMPT_SQL`,
   * `dialed_at` in the window), the agent's leg's talk; soft phone: its connected calls
   * (`created_at` in the window) and their `talk_seconds`, converted on every result (D7): a promise,
   * a success code of the campaign's catalog, or a code of the set.
   */
  async mix(db: RosterQueryable, q: CoachingScope & { agentIds: readonly string[]; result: CoachingResultSource; timezone: string }): Promise<StyleMixRow[]> {
    if (q.agentIds.length === 0) return [];
    const p = params();
    const tenant = p.add(q.tenantId);
    const account = p.add(q.accountId);
    const campaign = p.add(q.campaignId);
    const from = p.add(q.from);
    const to = p.add(q.to);
    const agents = p.add([...q.agentIds]);
    const tz = p.add(q.timezone);
    let codes: string | null = null;
    const codesParam = () => (codes ??= p.add([...(q.result.kind === 'outcomes' ? q.result.codes : [])]));
    const attemptConverted = convertedOn(q.result, 'a', 'c.disposition_catalog', codesParam);
    const manualConverted = convertedOn(q.result, 'm', 'mc.disposition_catalog', codesParam);
    const { rows } = await db.query<Record<string, unknown>>(
      `SELECT s.agent_user_id,
              CASE WHEN a.attempt_number <= 1 THEN 'first_dial' WHEN a.attempt_number <= 3 THEN 'second_third' ELSE 'fourth_plus' END AS band,
              count(*)::int AS conversations,
              count(*) FILTER (WHERE ${attemptConverted})::int AS conversions,
              count(*) FILTER (WHERE extract(hour FROM a.dialed_at AT TIME ZONE ${tz}::text) < ${BEFORE_HOUR})::int AS before_2pm,
              coalesce(sum(extract(epoch FROM (a.ended_at - a.bridged_at))) FILTER (WHERE ${AGENT_LEG_TALK_ATTEMPT_SQL}), 0)::float8 AS talk_seconds
         FROM agency_call_attempts a
         JOIN agency_agent_sessions s ON s.id = a.reserved_agent_id
         JOIN agency_campaigns c ON c.id = a.campaign_id
        WHERE s.tenant_id = ${tenant}::uuid AND s.account_id = ${account}::uuid
          AND a.campaign_id = ${campaign}::uuid
          AND a.dialed_at IS NOT NULL AND a.dialed_at >= ${from}::timestamptz AND a.dialed_at < ${to}::timestamptz
          AND ${CONVERSATION_ATTEMPT_SQL}
          AND s.agent_user_id = ANY(${agents}::uuid[])
        GROUP BY 1, 2
       UNION ALL
       SELECT m.agent_user_id, 'soft_phone',
              count(*)::int,
              count(*) FILTER (WHERE ${manualConverted})::int,
              count(*) FILTER (WHERE extract(hour FROM m.created_at AT TIME ZONE ${tz}::text) < ${BEFORE_HOUR})::int,
              coalesce(sum(m.talk_seconds), 0)::float8
         FROM agency_manual_calls m
         JOIN agency_campaigns mc ON mc.id = m.campaign_id AND mc.tenant_id = m.tenant_id
        WHERE m.campaign_id = ${campaign}::uuid
          AND m.created_at >= ${from}::timestamptz AND m.created_at < ${to}::timestamptz
          AND m.tenant_id = ${tenant}::uuid AND m.account_id = ${account}::uuid
          AND ${SOFTPHONE_CONNECTED_SQL}
          AND m.agent_user_id = ANY(${agents}::uuid[])
        GROUP BY 1`,
      p.values,
    );
    return rows.map((r) => ({
      agent_user_id: String(r['agent_user_id']),
      band: r['band'] as StyleMixBand,
      conversations: n(r['conversations']),
      conversions: n(r['conversions']),
      before_2pm: n(r['before_2pm']),
      talk_seconds: n(r['talk_seconds']),
    }));
  }

  /**
   * Each cohort agent's soft-phone conversations on the campaign in the window, by outcome code (NULL:
   * closed without one), with those a success code of the campaign's catalog (D7: the page's success
   * and outcome-set results count soft-phone conversations beside the dialler's; inbound never). The
   * conversations are Compare's soft-phone conversations (`SOFTPHONE_CONNECTED_SQL`, `created_at` in
   * the window, on `idx_agency_manual_calls_campaign`), converted by the same join the links use
   * (the call's code against the campaign's catalog).
   */
  async softPhoneOutcomes(db: RosterQueryable, q: CoachingScope & { agentIds: readonly string[] }): Promise<StyleSoftPhoneOutcomeRow[]> {
    if (q.agentIds.length === 0) return [];
    const { rows } = await db.query<Record<string, unknown>>(
      `SELECT m.agent_user_id, m.disposition_code, count(*)::int AS conversations,
              count(*) FILTER (WHERE ${successDispositionSql({ attempt: 'm', catalog: 'c.disposition_catalog' })})::int AS successes
         FROM agency_manual_calls m
         JOIN agency_campaigns c ON c.id = m.campaign_id AND c.tenant_id = m.tenant_id
        WHERE m.campaign_id = $1::uuid
          AND m.created_at >= $2::timestamptz AND m.created_at < $3::timestamptz
          AND m.tenant_id = $4::uuid AND m.account_id = $5::uuid
          AND ${SOFTPHONE_CONNECTED_SQL}
          AND m.agent_user_id = ANY($6::uuid[])
        GROUP BY m.agent_user_id, m.disposition_code`,
      [q.campaignId, q.from, q.to, q.tenantId, q.accountId, [...q.agentIds]],
    );
    return rows.map((r) => ({
      agent_user_id: String(r['agent_user_id']),
      disposition_code: (r['disposition_code'] as string | null) ?? null,
      conversations: n(r['conversations']),
      successes: n(r['successes']),
    }));
  }

  /**
   * One agent's counts behind every facet per week from `start` (a plan's progress, §8.8): weeks of
   * seven days from the plan's start instant, negative before it, over `[from, to)`. `band`: the
   * talk-share band the plan was made with.
   */
  async styleWeeks(
    db: RosterQueryable,
    q: CoachingScope & { agentId: string; start: Date; rubricVersion: number; band: { low: number; high: number } | null },
  ): Promise<StyleWeekCounts[]> {
    const p = params();
    const tenant = p.add(q.tenantId);
    const agent = p.add(q.agentId);
    const scope = `s.tenant_id = ${tenant}::uuid AND s.agent_user_id = ${agent}::uuid
       AND s.call_started_at >= ${p.add(q.from)}::timestamptz AND s.call_started_at < ${p.add(q.to)}::timestamptz
       AND s.campaign_id = ${p.add(q.campaignId)}::uuid AND s.account_id = ${p.add(q.accountId)}::uuid`;
    const version = `${p.add(q.rubricVersion)}::smallint`;
    const start = p.add(q.start);
    const band = q.band === null ? null : { low: p.add(q.band.low), high: p.add(q.band.high) };
    const sql = `
      WITH ${scoredCallsCte({ scope, rubricVersion: version, converted: null })}
      SELECT floor(extract(epoch FROM (call_started_at - ${start}::timestamptz)) / 604800)::int AS week, ${facetCountsSql(band)}
        FROM calls GROUP BY 1 ORDER BY 1`;
    const { rows } = await db.query<Record<string, unknown>>(sql, p.values);
    return rows.map((r) => ({ week: n(r['week']), ...readCounts(r) }));
  }

  /** One agent's dialler and soft-phone conversations and conversions per week from `start` (a plan's context, D7). */
  async conversionWeeks(
    db: RosterQueryable,
    q: CoachingScope & { agentId: string; start: Date; result: CoachingResultSource },
  ): Promise<StyleWeekConversion[]> {
    const p = params();
    const tenant = p.add(q.tenantId);
    const account = p.add(q.accountId);
    const campaign = p.add(q.campaignId);
    const from = p.add(q.from);
    const to = p.add(q.to);
    const agent = p.add(q.agentId);
    const start = p.add(q.start);
    let codes: string | null = null;
    const codesParam = () => (codes ??= p.add([...(q.result.kind === 'outcomes' ? q.result.codes : [])]));
    const attemptConverted = convertedOn(q.result, 'a', 'c.disposition_catalog', codesParam);
    const manualConverted = convertedOn(q.result, 'm', 'mc.disposition_catalog', codesParam);
    const softPhone = `
       UNION ALL
       SELECT floor(extract(epoch FROM (m.created_at - ${start}::timestamptz)) / 604800)::int, (${manualConverted})
         FROM agency_manual_calls m
         JOIN agency_campaigns mc ON mc.id = m.campaign_id AND mc.tenant_id = m.tenant_id
        WHERE m.campaign_id = ${campaign}::uuid
          AND m.created_at >= ${from}::timestamptz AND m.created_at < ${to}::timestamptz
          AND m.tenant_id = ${tenant}::uuid AND m.account_id = ${account}::uuid
          AND ${SOFTPHONE_CONNECTED_SQL}
          AND m.agent_user_id = ${agent}::uuid`;
    const { rows } = await db.query<Record<string, unknown>>(
      `SELECT week, count(*)::int AS conversations, count(*) FILTER (WHERE converted)::int AS conversions
         FROM (
           SELECT floor(extract(epoch FROM (a.dialed_at - ${start}::timestamptz)) / 604800)::int AS week, (${attemptConverted}) AS converted
             FROM agency_call_attempts a
             JOIN agency_agent_sessions s ON s.id = a.reserved_agent_id
             JOIN agency_campaigns c ON c.id = a.campaign_id
            WHERE s.tenant_id = ${tenant}::uuid AND s.account_id = ${account}::uuid
              AND a.campaign_id = ${campaign}::uuid
              AND a.dialed_at IS NOT NULL AND a.dialed_at >= ${from}::timestamptz AND a.dialed_at < ${to}::timestamptz
              AND ${CONVERSATION_ATTEMPT_SQL}
              AND s.agent_user_id = ${agent}::uuid${softPhone}
         ) x
        GROUP BY week ORDER BY week`,
      p.values,
    );
    return rows.map((r) => ({ week: n(r['week']), conversations: n(r['conversations']), conversions: n(r['conversions']) }));
  }

  /**
   * Evidence candidates (§7.4): for each request, the newest scored calls of its agents in the window
   * that show the facet done or missed, converted or not, with at least `minTalkSeconds` of talk and
   * their transcript still kept, at most `limit`; ONE statement (a branch per request, each on
   * `idx_agency_call_style_agent`). A model facet matches a stored moment of its kind; `talk_share`
   * and `longest_stretch` (measured, no moment) match the band and the stretch median.
   */
  async evidence(
    db: RosterQueryable,
    q: CoachingScope & {
      rubricVersion: number;
      result: CoachingResultSource;
      band: { low: number; high: number } | null;
      stretchMedian: number | null;
      requests: readonly StyleEvidenceRequest[];
    },
  ): Promise<StyleEvidenceRow[]> {
    if (q.requests.length === 0) return [];
    const p = params();
    const tenant = p.add(q.tenantId);
    const account = p.add(q.accountId);
    const campaign = p.add(q.campaignId);
    const from = p.add(q.from);
    const to = p.add(q.to);
    const version = p.add(q.rubricVersion);
    let codes: string | null = null;
    const codesParam = () => (codes ??= p.add([...(q.result.kind === 'outcomes' ? q.result.codes : [])]));
    const converted = styleConvertedSql(q.result, codesParam);
    // Bound only when a branch reads them: a parameter no statement names has no type (42P18).
    let bandParams: { low: string; high: string } | null = null;
    const band = () => (q.band === null ? null : (bandParams ??= { low: p.add(q.band.low), high: p.add(q.band.high) }));
    let medianParam: string | null = null;
    const median = () => (q.stretchMedian === null ? null : (medianParam ??= p.add(q.stretchMedian)));
    const branches: string[] = [];
    for (const r of q.requests) {
      let habit: string;
      if (MODEL_FACETS.has(r.facet)) {
        habit = `s.moments @> ${p.add(JSON.stringify([{ facet: r.facet, kind: r.kind }]))}::jsonb`;
      } else if (r.facet === 'talk_share') {
        const b = band();
        if (b === null) continue;
        habit = r.kind === 'done' ? `(${SHARE_SQL}) BETWEEN ${b.low}::float8 AND ${b.high}::float8` : `(${SHARE_SQL}) > ${b.high}::float8`;
      } else if (r.facet === 'longest_stretch') {
        const m = median();
        if (m === null) continue;
        habit = r.kind === 'done'
          ? `s.timing_ok AND s.longest_stretch_seconds < ${m}::float8`
          : `s.timing_ok AND s.longest_stretch_seconds >= ${STYLE_LONGEST_STRETCH_RATIO} * ${m}::float8`;
      } else {
        continue;
      }
      const prefer = r.prefer ? p.add(r.prefer) : null;
      branches.push(`(
        SELECT ${p.add(r.slot)}::text AS slot, s.call_id, s.call_kind, s.attempt_id,
               CASE WHEN s.call_kind = 'manual' THEN lc.manual_call_id END AS manual_call_id, s.agent_user_id, s.call_started_at,
               s.talk_seconds, COALESCE(a.disposition_code, m.disposition_code) AS disposition_code,
               (${converted}) AS converted, s.moments, s.longest_stretch_at
          FROM agency_call_style s
          JOIN agency_campaigns camp ON camp.id = s.campaign_id AND camp.tenant_id = s.tenant_id
          JOIN agency_calls lc ON lc.id = s.call_id
          LEFT JOIN agency_call_attempts a ON s.call_kind = 'campaign' AND a.id = s.attempt_id
          LEFT JOIN agency_manual_calls m ON s.call_kind = 'manual' AND m.id = lc.manual_call_id
         WHERE s.tenant_id = ${tenant}::uuid AND s.agent_user_id = ANY(${p.add([...r.agentIds])}::uuid[])
           AND s.call_started_at >= ${from}::timestamptz AND s.call_started_at < ${to}::timestamptz
           AND s.campaign_id = ${campaign}::uuid AND s.account_id = ${account}::uuid
           AND s.status = 'scored' AND s.rubric_version = ${version}::smallint
           AND s.talk_seconds >= ${p.add(r.minTalkSeconds)}::int
           AND lc.conversation_log IS NOT NULL
           AND ${habit}
           AND (${converted}) = ${p.add(r.converted)}::boolean
         ORDER BY ${prefer ? `(s.agent_user_id = ${prefer}::uuid) DESC, ` : ''}s.call_started_at DESC
         LIMIT ${p.add(r.limit)}::int
      )`);
    }
    if (branches.length === 0) return [];
    const { rows } = await db.query<StyleEvidenceRow>(branches.join('\n      UNION ALL\n'), p.values);
    return rows.map((r) => ({ ...r, talk_seconds: n(r.talk_seconds), longest_stretch_at: num(r.longest_stretch_at) }));
  }

  /**
   * One agent's newest scored calls on the campaign since `from` (a plan's "Calls since the plan
   * started", §8.8), at most `limit`, with their conversion and outcome, on `idx_agency_call_style_agent`.
   */
  async recentCalls(
    db: RosterQueryable,
    q: CoachingScope & { agentId: string; rubricVersion: number; result: CoachingResultSource; limit: number },
  ): Promise<Array<StyleRecentCallRow>> {
    const p = params();
    const tenant = p.add(q.tenantId);
    const agent = p.add(q.agentId);
    const from = p.add(q.from);
    const to = p.add(q.to);
    const campaign = p.add(q.campaignId);
    const account = p.add(q.accountId);
    const version = p.add(q.rubricVersion);
    let codes: string | null = null;
    const codesParam = () => (codes ??= p.add([...(q.result.kind === 'outcomes' ? q.result.codes : [])]));
    const converted = styleConvertedSql(q.result, codesParam);
    const limit = p.add(q.limit);
    const { rows } = await db.query<Record<string, unknown>>(
      `SELECT s.call_id, s.call_kind, s.attempt_id, lc.manual_call_id, s.call_started_at,
              COALESCE(a.disposition_code, m.disposition_code) AS disposition_code, (${converted}) AS converted,
              s.greeted, s.gave_name, s.gave_company, s.gave_reason, s.right_party, s.open_question_early, s.acknowledged,
              s.hardship, s.empathy_shown, s.objections_raised, s.objections_answered, s.language_match,
              s.commitment_asked, s.next_step_confirmed, s.timing_ok, s.longest_stretch_seconds,
              ${SHARE_SQL} AS share
         FROM agency_call_style s
         JOIN agency_campaigns camp ON camp.id = s.campaign_id AND camp.tenant_id = s.tenant_id
         LEFT JOIN agency_call_attempts a ON s.call_kind = 'campaign' AND a.id = s.attempt_id
         LEFT JOIN agency_calls lc ON s.call_kind = 'manual' AND lc.id = s.call_id
         LEFT JOIN agency_manual_calls m ON m.id = lc.manual_call_id
        WHERE s.tenant_id = ${tenant}::uuid AND s.agent_user_id = ${agent}::uuid
          AND s.call_started_at >= ${from}::timestamptz AND s.call_started_at < ${to}::timestamptz
          AND s.campaign_id = ${campaign}::uuid AND s.account_id = ${account}::uuid
          AND s.status = 'scored' AND s.rubric_version = ${version}::smallint
        ORDER BY s.call_started_at DESC
        LIMIT ${limit}::int`,
      p.values,
    );
    return rows.map((r) => ({
      call_id: String(r['call_id']),
      call_kind: r['call_kind'] as 'campaign' | 'manual',
      attempt_id: (r['attempt_id'] as string | null) ?? null,
      manual_call_id: (r['manual_call_id'] as string | null) ?? null,
      call_started_at: r['call_started_at'] as Date,
      disposition_code: (r['disposition_code'] as string | null) ?? null,
      converted: r['converted'] === true,
      row: r,
      share: num(r['share']),
    }));
  }

  /**
   * The account's campaigns not archived, by name, each with its dialler and soft-phone
   * conversations in `[from, to)` and its calls scored with `rubricVersion` (Settings › Talking style,
   * §8.12). Per campaign, each count on its own index (the attempts' campaign window, the manual calls'
   * `idx_agency_manual_calls_campaign`, the style rows' scored index).
   */
  async settingsCampaigns(db: RosterQueryable, q: { tenantId: string; accountId: string; from: Date; to: Date; rubricVersion: number }):
    Promise<Array<{ campaign_id: string; name: string; records_calls: boolean; conversations: number; scored: number }>> {
    const { rows } = await db.query<Record<string, unknown>>(
      `SELECT c.id AS campaign_id, c.name, c.record_calls, c.telephony_provider,
              (SELECT count(*) FROM agency_call_attempts a
                WHERE a.campaign_id = c.id AND a.dialed_at IS NOT NULL
                  AND a.dialed_at >= $3::timestamptz AND a.dialed_at < $4::timestamptz
                  AND ${CONVERSATION_ATTEMPT_SQL})
            + (SELECT count(*) FROM agency_manual_calls m
                WHERE m.campaign_id = c.id AND m.tenant_id = $1::uuid AND m.account_id = $2::uuid
                  AND m.created_at >= $3::timestamptz AND m.created_at < $4::timestamptz
                  AND ${SOFTPHONE_CONNECTED_SQL}) AS conversations,
              (SELECT count(*) FROM agency_call_style s
                WHERE s.tenant_id = $1::uuid AND s.campaign_id = c.id
                  AND s.call_started_at >= $3::timestamptz AND s.call_started_at < $4::timestamptz
                  AND s.status = 'scored' AND s.rubric_version = $5::smallint) AS scored
         FROM agency_campaigns c
        WHERE c.tenant_id = $1::uuid AND c.account_id = $2::uuid AND c.archived_at IS NULL
        ORDER BY c.name, c.id`,
      [q.tenantId, q.accountId, q.from, q.to, q.rubricVersion],
    );
    return rows.map((r) => ({
      campaign_id: String(r['campaign_id']), name: String(r['name']), 
      records_calls: campaignRecordsCalls(r as { record_calls: boolean | null; telephony_provider: string | null }),
      conversations: n(r['conversations']), scored: n(r['scored']),
    }));
  }

  /**
   * The given calls' style rows on the campaign in the account (a plan's evidence, checked before it
   * is kept): their kind, dialler attempt (null for a soft-phone call) and soft-phone call (off the
   * leg, by its primary key; null for a dialler call), whose call each is and whether it was scored,
   * by call id. A call not read for talking style there is absent.
   */
  async callKinds(db: RosterQueryable, q: { tenantId: string; accountId: string; campaignId: string; callIds: readonly string[] }):
    Promise<Map<string, StyleEvidenceCallKind>> {
    if (q.callIds.length === 0) return new Map();
    const { rows } = await db.query<{ call_id: string; call_kind: 'campaign' | 'manual'; attempt_id: string | null; manual_call_id: string | null; agent_user_id: string; status: string }>(
      `SELECT s.call_id, s.call_kind, s.attempt_id, lc.manual_call_id, s.agent_user_id, s.status
         FROM agency_call_style s
         LEFT JOIN agency_calls lc ON s.call_kind = 'manual' AND lc.id = s.call_id AND lc.tenant_id = s.tenant_id
        WHERE s.call_id = ANY($1::uuid[]) AND s.tenant_id = $2::uuid AND s.account_id = $3::uuid AND s.campaign_id = $4::uuid`,
      [[...q.callIds], q.tenantId, q.accountId, q.campaignId],
    );
    return new Map(rows.map((r) => [r.call_id, {
      call_kind: r.call_kind,
      attempt_id: r.call_kind === 'campaign' ? r.attempt_id : null,
      manual_call_id: r.call_kind === 'manual' ? r.manual_call_id : null,
      agent_user_id: r.agent_user_id,
      scored: r.status === 'scored',
    }]));
  }

  /** The transcripts of at most a few calls, read by primary key in the tenant (the evidence's excerpts, TS26). */
  async transcripts(db: RosterQueryable, tenantId: string, callIds: readonly string[]): Promise<Map<string, unknown[] | null>> {
    if (callIds.length === 0) return new Map();
    const { rows } = await db.query<{ id: string; conversation_log: unknown[] | null }>(
      `SELECT id, conversation_log FROM agency_calls WHERE id = ANY($1::uuid[]) AND tenant_id = $2::uuid`,
      [[...callIds], tenantId],
    );
    return new Map(rows.map((r) => [r.id, r.conversation_log]));
  }
}

export const agencyCoachingReadRepository = new AgencyCoachingReadRepository();
