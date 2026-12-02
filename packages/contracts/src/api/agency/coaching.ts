/**
 * Talking style coaching: `POST /proxy/agency/coaching/query`, `GET /proxy/agency/coaching/options`,
 * a call's style block (`GET /proxy/agency/coaching/calls/:callId`, and `style` on the call detail
 * reads), "Not right?" (`POST …/calls/:callId/feedback`), coaching plans
 * (`/proxy/agency/coaching/plans*`) and Settings › Talking style (`GET …/settings`).
 * docs/talking-style.md: decisions D1–D15 (§0) and rulings TS1–TS34 (§2).
 *
 * A supervisor puts exactly TWO agents of ONE campaign side by side over a window (TS1, D6), on a
 * result they choose (TS6, D4). The server says which of them is weaker when chance and call mix
 * cannot explain it (the verdict, §5), how each of them talks on calls (the facets, §4), which
 * habits go with the result on that campaign (the links, §6), and a short list of pointers for the
 * weaker one (§7). Codes and numbers only: the console writes every word (TS17, AS15).
 *
 * ── Rules every shape here follows ──────────────────────────────────────────
 * - **Supervisors only in this release (D1).** Every route needs `agency.supervise` on the context
 *   account; an agent never reaches them. There is no agent's view, no sharing and no
 *   acknowledgement here: those come with the agent's view in a later release, with types of their
 *   own (none of these may be reused for an agent: they carry other agents' names and figures).
 * - **Flag** `agency_talking_style_enabled` (per tenant only, TS4) off: every route answers
 *   `403 feature_disabled`, after RBAC (the Compare order). Call analysis off for the account:
 *   `409 coaching_analysis_off` (TS5).
 * - **Calls counted: dialler and soft-phone conversations only, never inbound (D7, TS13)**, for the
 *   style sample AND the result. So `promises_rate` here can be lower than Compare's (which counts
 *   inbound promises too); the page says "Inbound calls are not counted here."
 * - **Rates, shares, gaps and intervals are FRACTIONS in [0, 1]** on this wire (`0.24`, not `24`),
 *   as on Compare. Seconds are seconds; `pace_wpm` is words a minute.
 * - **Reuse, not a second method (TS2):** the result's figures, cohort and floors are Compare's
 *   (`AgencyCompareValue`, `AgencyCompareCohortMetric`, `compareMetricId` for the result's id); the
 *   one new statistic is the interval of a difference of two rates (`rateDifferenceInterval` in
 *   `@magick-agency/domain/agent-compare`). The rules are `@magick-agency/domain/talking-style`.
 * - **Rubric versions are never mixed (TS34).** A read uses {@link STYLE_RUBRIC_VERSION}'s calls;
 *   calls of an older version are counted in `older_version` and left out.
 * - Refusals are `{ error, code, message }` with `code` an {@link AgencyCoachingErrorCode}
 *   (`../../errors` §12). A body that fails schema validation is the server's generic 400.
 * - The mobile app gets nothing from this file in this release (D1): it is not read by the
 *   contract-literal extractor (`tooling/contracts-literals.mjs`) and no `fixtures/agent/*.json`
 *   carries its shapes. When the agent's view ships, its own narrower types join the extractor.
 */
import { AGENCY_COACHING_ERROR_CODES, AGENCY_COACHING_ERROR_STATUS, type AgencyCoachingErrorCode } from '../../errors';
import type { AllListed } from '../../primitives';
import { AGENCY_NEW_CAMPAIGN_TIMEZONE } from '../../agency/campaign-defaults';
import {
  COMPARE_BUILTIN_METRICS,
  COMPARE_OUTCOME_SET_DEFINITION,
  COMPARE_TIME_RATIO_CLEAR,
  compareMetricRefProblem,
  type AgencyCompareBuiltinRef,
  type AgencyCompareCohortMetric,
  type AgencyCompareMetricInfo,
  type AgencyCompareOutcomeCode,
  type AgencyCompareOutcomeSetRef,
  type AgencyCompareValue,
  type CompareMetricDefinition,
  type CompareMetricRefProblem,
} from './compare';
import { reportWindowProblem } from './reports';
import type { DialerSpeakerRole } from './webrtc-call';

export { AGENCY_COACHING_ERROR_CODES, AGENCY_COACHING_ERROR_STATUS };
export type { AgencyCoachingErrorCode };

// ─────────────────────────────────────────────────────────────────────────────
// Versions and limits (§10.1)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The checklist the model reads calls against (the rubric text, `apps/server/src/analysis/
 * style-rubric.ts`, keyed by this). A change of wording is a new version, never an edit (TS34).
 */
export const STYLE_RUBRIC_VERSION = 1;

/** The version of `measureTalk` (the measured facets, TS23). A change of how a figure is measured is a new version. */
export const STYLE_MEASURE_VERSION = 1;

/** A conversation is read for talking style only with at least this many seconds of talk (TS13). */
export const STYLE_MIN_TALK_SECONDS = 30;

/** A facet is judged for an agent only on at least this many scored calls (TS15). */
export const STYLE_MIN_SCORED_CALLS = 40;

/**
 * Each agent's analysed share of their conversations must be at least this times the other's, or no
 * facet is judged for either (TS15, D8). The daily cap makes a fixed share floor meaningless, so
 * there is no absolute floor (the draft's 60% is gone, D8).
 */
export const STYLE_MIN_COVERAGE_RATIO = 0.5;

/** Each arm of a facet's link (calls with the habit, calls without) needs at least this many calls (§6.1). */
export const STYLE_LINK_MIN_ARM = 100;

/** A link's difference in the result between its arms must be at least this (3 points) to be `linked` (§6.1). */
export const STYLE_LINK_MIN_DIFFERENCE = 0.03;

/** An agent counts towards a link's "same direction for most agents" rule with at least this many calls in each arm (§6.1). */
export const STYLE_LINK_AGENT_MIN_ARM = 30;

/** The share of those agents that must show the link's direction (two in three, §6.1). */
export const STYLE_LINK_AGENT_AGREEMENT = 2 / 3;

/**
 * The talk-length bands a link is compared within (§6.1): 30–90 s, 90 s–4 min, over 4 min, cut at
 * these talk seconds (a call of exactly 90 s is in the second band).
 */
export const STYLE_LINK_TALK_BAND_EDGES = [90, 240] as const;

/** The most pointers (TS16). */
export const STYLE_POINTERS_MAX = 3;

/** The most "Also worth a look" lines (TS16). */
export const STYLE_ALSO_MAX = 2;

/** The most "What is working" facets per agent (§7.2). */
export const STYLE_STRENGTHS_MAX = 2;

/** In the verdict's mix check, a band where either agent has fewer conversations than this is merged into its neighbour (§5.2 step 4). */
export const STYLE_MIX_BAND_MIN = 10;

/** The verdict notes `different_hours` when the two agents' shares of calls before 2:00 PM differ by more than this (§6.3). */
export const STYLE_DIFFERENT_HOURS_GAP = 0.25;

/** The talk-share band (the middle half of converting calls' talk share) is widened to at least this (§6.2). */
export const STYLE_TALK_SHARE_BAND_MIN_WIDTH = 0.1;

/** A transcript's timings are used only when at least this share of its agent and customer turns carry both a start and an end (§4.1). */
export const STYLE_TIMING_OK_SHARE = 0.8;

/** A gap between one turn's end and the next turn's start of MORE than this many seconds is a long pause (exactly 5 s is not). */
export const STYLE_LONG_PAUSE_SECONDS = 5;

/** "The opening": this many seconds from the first agent turn's start; without timings, the first {@link STYLE_OPENING_AGENT_TURNS} agent turns (§4.1). */
export const STYLE_OPENING_SECONDS = 30;
export const STYLE_OPENING_AGENT_TURNS = 3;

/** "Early": this many seconds from the first agent turn's start; without timings, the first {@link STYLE_EARLY_AGENT_TURNS} agent turns (§4.1). */
export const STYLE_EARLY_SECONDS = 120;
export const STYLE_EARLY_AGENT_TURNS = 10;

/** The most moments stored per call (cited lines; §10.2). The server's config may lower it, never raise it. */
export const STYLE_MOMENTS_MAX = 16;

/** `longest_stretch` is behind at this many times the comparison's median or more (§4.2): Compare's time ratio. */
export const STYLE_LONGEST_STRETCH_RATIO = COMPARE_TIME_RATIO_CLEAR;

/**
 * A call's `mood_shift` (mean sentiment of the customer's last third of turns minus the first
 * third, on the analysis's −1 to 1 scale) is "calmer" at this or more, "more upset" at minus this
 * or less, else "the same" (§4.2, shown only).
 */
export const STYLE_MOOD_SHIFT_STEP = 0.2;

/** The calling day the daily cap is spread over, local hours in {@link STYLE_CAP_TIMEZONE} (TS25): 8:00 AM to 9:00 PM. */
export const STYLE_CAP_DAY_START_HOUR = 8;
export const STYLE_CAP_DAY_END_HOUR = 21;

/**
 * The one clock a tenant's daily cap runs on (TS25): its "today" and its calling day, whatever the
 * zones of the campaigns that take the calls, so a tenant with campaigns in several zones has one day
 * and one allowance. The platform stores no tenant or account zone, so it is the agency's default
 * zone, the one New campaign starts in ({@link AGENCY_NEW_CAMPAIGN_TIMEZONE}). Settings › Talking
 * style's "used today" counts on the same clock.
 */
export const STYLE_CAP_TIMEZONE = AGENCY_NEW_CAMPAIGN_TIMEZONE;

/** A pointer's evidence: at most this many of the agent's own calls (§7.4). */
export const STYLE_EVIDENCE_PER_POINTER = 3;

/** An evidence call has at least this many seconds of talk (§7.4). */
export const STYLE_EVIDENCE_MIN_TALK_SECONDS = 60;

/** A plan has 1 to this many focus facets (TS28). */
export const STYLE_PLAN_FOCUS_MAX = 3;

/** A plan's note, at most this many characters after trimming (§10.2). */
export const STYLE_PLAN_NOTE_MAX = 500;

/** A plan's review is this many days after it starts unless the supervisor picks a date (D11). */
export const STYLE_PLAN_REVIEW_DEFAULT_DAYS = 14;

/** The most evidence calls kept on a plan (three pointers, three own calls and a contrast each). */
export const STYLE_PLAN_EVIDENCE_MAX = 12;

/** A plan's weekly figure with fewer scored calls than this is drawn hollow, "Too few calls this week" (§8.8). */
export const STYLE_PROGRESS_WEEK_MIN_CALLS = 20;

/** A facet whose disagreement rate passes this share of at least {@link STYLE_DEMOTE_MIN_REVIEWED} reviewed moments in a tenant is shown only there (TS24). */
export const STYLE_DEMOTE_DISAGREE_SHARE = 0.2;
export const STYLE_DEMOTE_MIN_REVIEWED = 30;

/**
 * The coaching read's budget, counted as Compare's (§10.5, TS31). Its concurrency is Compare's own
 * limiter (`COMPARE_TENANT_CONCURRENT_READS` per tenant, the same process-wide share), counted
 * TOGETHER with Compare's reads, so the two pages cannot take twice as much between them.
 */
export const COACHING_READ_TIMEOUT_MS = 3_000;

/** How long the server keeps a coaching snapshot (§10.5), keyed by tenant, account, campaign, window, zone, result id and rubric version. */
export const COACHING_CACHE_TTL_MS = 30_000;

/** `429 coaching_busy`'s `Retry-After` and `retry_after_seconds`. */
export const COACHING_BUSY_RETRY_AFTER_SECONDS = 2;

// ─────────────────────────────────────────────────────────────────────────────
// The facet catalog (§4.2)
// ─────────────────────────────────────────────────────────────────────────────

/** Every facet on screen, in the page's order (§4.2). Fourteen: eleven judged, three shown only (D9: no conduct flag). */
export type TalkingStyleFacetKey =
  | 'opening_complete'
  | 'right_party'
  | 'talk_share'
  | 'longest_stretch'
  | 'pace_wpm'
  | 'long_pauses'
  | 'open_question_early'
  | 'acknowledged'
  | 'empathy_shown'
  | 'objections_answered'
  | 'language_match'
  | 'commitment_asked'
  | 'next_step_confirmed'
  | 'mood_shift';
export const TALKING_STYLE_FACET_KEYS = [
  'opening_complete',
  'right_party',
  'talk_share',
  'longest_stretch',
  'pace_wpm',
  'long_pauses',
  'open_question_early',
  'acknowledged',
  'empathy_shown',
  'objections_answered',
  'language_match',
  'commitment_asked',
  'next_step_confirmed',
  'mood_shift',
] as const satisfies readonly TalkingStyleFacetKey[];

/** The facets the model reads and cites (`source: 'model'`): the only facets a stored moment or "Not right?" may name. */
export type TalkingStyleModelFacetKey =
  | 'opening_complete'
  | 'right_party'
  | 'open_question_early'
  | 'acknowledged'
  | 'empathy_shown'
  | 'objections_answered'
  | 'language_match'
  | 'commitment_asked'
  | 'next_step_confirmed';
export const TALKING_STYLE_MODEL_FACET_KEYS = [
  'opening_complete',
  'right_party',
  'open_question_early',
  'acknowledged',
  'empathy_shown',
  'objections_answered',
  'language_match',
  'commitment_asked',
  'next_step_confirmed',
] as const satisfies readonly TalkingStyleModelFacetKey[];

/** The page's groups, in order. */
export type TalkingStyleFacetGroup = 'opening' | 'balance' | 'finding_out' | 'listening' | 'handling' | 'closing' | 'customer';
export const TALKING_STYLE_FACET_GROUPS = [
  'opening',
  'balance',
  'finding_out',
  'listening',
  'handling',
  'closing',
  'customer',
] as const satisfies readonly TalkingStyleFacetGroup[];

/**
 * TS9: `judged` can be named in a finding and become a pointer; `shown` is drawn with its coverage
 * and never named. (The draft's supervisor-only conduct flag is dropped, D9.) A judged facet a
 * tenant's supervisors often mark wrong is demoted to shown for that tenant (TS24): the response's
 * `demoted` lists those, and the rules treat them as shown.
 */
export type TalkingStyleFacetKind = 'judged' | 'shown';
export const TALKING_STYLE_FACET_KINDS = ['judged', 'shown'] as const satisfies readonly TalkingStyleFacetKind[];

/**
 * The facet's figure per agent:
 * - `share`: a fraction of what the facet is counted over (`counted_over`), with a Wilson interval;
 *   for `talk_share` the share of calls INSIDE the band (§6.2), its median share beside it;
 * - `seconds`: the median over timed calls (`longest_stretch`);
 * - `per_call`: an average per timed call (`long_pauses`);
 * - `wpm`: the median words a minute over timed calls of one language (`pace_wpm`, TS33).
 */
export type TalkingStyleFacetUnit = 'share' | 'seconds' | 'per_call' | 'wpm';
export const TALKING_STYLE_FACET_UNITS = ['share', 'seconds', 'per_call', 'wpm'] as const satisfies readonly TalkingStyleFacetUnit[];

/**
 * Which way is better: `higher`, `lower`, `band` (`talk_share`: inside the band is better, so its
 * judged figure, the share of calls inside, is higher-is-better) or `none` (shown only).
 */
export type TalkingStyleFacetBetter = 'higher' | 'lower' | 'band' | 'none';
export const TALKING_STYLE_FACET_BETTER = ['higher', 'lower', 'band', 'none'] as const satisfies readonly TalkingStyleFacetBetter[];

/** Where a facet comes from: `measured` by `measureTalk` (TS23), read by the `model` against the rubric, or `derived` from the stored analysis. */
export type TalkingStyleFacetSource = 'measured' | 'model' | 'derived';
export const TALKING_STYLE_FACET_SOURCES = ['measured', 'model', 'derived'] as const satisfies readonly TalkingStyleFacetSource[];

/**
 * What a facet's figure is counted over (its `denominator`, and the count {@link STYLE_MIN_SCORED_CALLS}
 * applies to):
 * - `scored_calls`: every scored call;
 * - `applicable_calls`: scored calls where the facet applied (`right_party` not "n.a.");
 * - `hardship_calls`: scored calls where the customer mentioned a hardship (`empathy_shown`);
 * - `objection_calls`: scored calls with at least one objection; the figure is objections answered
 *   over objections raised, pooled over those calls (`objections_answered`);
 * - `timed_calls`: scored calls with `timing_ok` (`longest_stretch`, `pace_wpm`, `long_pauses`);
 * - `mood_calls`: scored calls with a mood reading (`mood_shift`).
 */
export type TalkingStyleFacetBase =
  | 'scored_calls'
  | 'applicable_calls'
  | 'hardship_calls'
  | 'objection_calls'
  | 'timed_calls'
  | 'mood_calls';
export const TALKING_STYLE_FACET_BASES = [
  'scored_calls',
  'applicable_calls',
  'hardship_calls',
  'objection_calls',
  'timed_calls',
  'mood_calls',
] as const satisfies readonly TalkingStyleFacetBase[];

/** How one facet is read and judged (§4.2). */
export interface TalkingStyleFacetDefinition {
  group: TalkingStyleFacetGroup;
  kind: TalkingStyleFacetKind;
  /**
   * Outcome-adjacent (TS14): follows from the customer agreeing as much as it leads to it. Judged
   * and may be a pointer, but its link status is always `adjacent` and it never enters the lift
   * ranking; the console labels it "part of closing a call".
   */
  adjacent: boolean;
  unit: TalkingStyleFacetUnit;
  better: TalkingStyleFacetBetter;
  /**
   * The smallest gap worth naming, as a fraction (0.08 is eight points), on a `share` facet; for
   * `talk_share` on the share of calls inside the band. Null on every other facet.
   */
  min_gap: number | null;
  /** The smallest ratio worth naming on a `seconds` facet (`longest_stretch`: 1.5 × the median it is compared with). Null elsewhere. */
  min_ratio: number | null;
  source: TalkingStyleFacetSource;
  counted_over: TalkingStyleFacetBase;
}

/** Every facet's definition, in page order. The console's words for each live in its pointer catalog (§7.3). */
export const TALKING_STYLE_FACETS: Readonly<Record<TalkingStyleFacetKey, Readonly<TalkingStyleFacetDefinition>>> = Object.freeze({
  opening_complete: { group: 'opening', kind: 'judged', adjacent: false, unit: 'share', better: 'higher', min_gap: 0.08, min_ratio: null, source: 'model', counted_over: 'scored_calls' },
  right_party: { group: 'opening', kind: 'judged', adjacent: false, unit: 'share', better: 'higher', min_gap: 0.08, min_ratio: null, source: 'model', counted_over: 'applicable_calls' },
  talk_share: { group: 'balance', kind: 'judged', adjacent: false, unit: 'share', better: 'band', min_gap: 0.15, min_ratio: null, source: 'measured', counted_over: 'scored_calls' },
  longest_stretch: { group: 'balance', kind: 'judged', adjacent: false, unit: 'seconds', better: 'lower', min_gap: null, min_ratio: STYLE_LONGEST_STRETCH_RATIO, source: 'measured', counted_over: 'timed_calls' },
  pace_wpm: { group: 'balance', kind: 'shown', adjacent: false, unit: 'wpm', better: 'none', min_gap: null, min_ratio: null, source: 'measured', counted_over: 'timed_calls' },
  long_pauses: { group: 'balance', kind: 'shown', adjacent: false, unit: 'per_call', better: 'none', min_gap: null, min_ratio: null, source: 'measured', counted_over: 'timed_calls' },
  open_question_early: { group: 'finding_out', kind: 'judged', adjacent: false, unit: 'share', better: 'higher', min_gap: 0.1, min_ratio: null, source: 'model', counted_over: 'scored_calls' },
  acknowledged: { group: 'listening', kind: 'judged', adjacent: false, unit: 'share', better: 'higher', min_gap: 0.1, min_ratio: null, source: 'model', counted_over: 'scored_calls' },
  empathy_shown: { group: 'listening', kind: 'judged', adjacent: false, unit: 'share', better: 'higher', min_gap: 0.1, min_ratio: null, source: 'model', counted_over: 'hardship_calls' },
  objections_answered: { group: 'handling', kind: 'judged', adjacent: false, unit: 'share', better: 'higher', min_gap: 0.1, min_ratio: null, source: 'model', counted_over: 'objection_calls' },
  language_match: { group: 'handling', kind: 'judged', adjacent: false, unit: 'share', better: 'higher', min_gap: 0.08, min_ratio: null, source: 'model', counted_over: 'scored_calls' },
  commitment_asked: { group: 'closing', kind: 'judged', adjacent: true, unit: 'share', better: 'higher', min_gap: 0.1, min_ratio: null, source: 'model', counted_over: 'scored_calls' },
  next_step_confirmed: { group: 'closing', kind: 'judged', adjacent: true, unit: 'share', better: 'higher', min_gap: 0.1, min_ratio: null, source: 'model', counted_over: 'scored_calls' },
  mood_shift: { group: 'customer', kind: 'shown', adjacent: false, unit: 'share', better: 'none', min_gap: null, min_ratio: null, source: 'derived', counted_over: 'mood_calls' },
} satisfies Record<TalkingStyleFacetKey, TalkingStyleFacetDefinition>);

/** A judged facet that is not demoted (`demoted`: the response's list, TS24): one that may be named and become a pointer. */
export function isJudgedStyleFacet(key: TalkingStyleFacetKey, demoted: readonly TalkingStyleFacetKey[] = []): boolean {
  return TALKING_STYLE_FACETS[key].kind === 'judged' && !demoted.includes(key);
}

// ─────────────────────────────────────────────────────────────────────────────
// The result the supervisor compares on (TS6, D4)
// ─────────────────────────────────────────────────────────────────────────────

/** The built-in results on offer: promises (when the catalog records them) and successes. */
export type CoachingResultBuiltinKey = 'promises_rate' | 'success_rate';
export const COACHING_RESULT_BUILTIN_KEYS = ['promises_rate', 'success_rate'] as const satisfies readonly CoachingResultBuiltinKey[];

/** Promises made or Success: Compare's built-in ref, narrowed. */
export interface AgencyCoachingBuiltinResult extends AgencyCompareBuiltinRef {
  key: CoachingResultBuiltinKey;
}

/** "An outcome set…": Compare's outcome set ref, higher-is-better only (CP17). */
export interface AgencyCoachingOutcomeSetResult extends AgencyCompareOutcomeSetRef {
  better: 'higher';
}

/**
 * The result: REQUIRED, the supervisor always chooses (D4); there is no default. Its id (the cache
 * key, the URL) is Compare's `compareMetricId`.
 */
export type AgencyCoachingResultRef = AgencyCoachingBuiltinResult | AgencyCoachingOutcomeSetResult;

/** Why a result ref is refused before any catalog is read: Compare's ref problems, plus `not_a_result` (a built-in that is not promises or success, or an outcome set that is not `higher`). */
export type CoachingResultProblem = CompareMetricRefProblem | 'not_a_result';

/**
 * The shape rule for a result (null when it holds), for the console's menu and the server's
 * validation (any problem is `400 coaching_result_invalid`). Like `compareMetricRefProblem`, it
 * does not check codes against the catalog, nor promises against a catalog that records none: the
 * server does, with the same code.
 */
export function coachingResultProblem(ref: AgencyCoachingResultRef): CoachingResultProblem | null {
  const problem = compareMetricRefProblem(ref);
  if (problem !== null) return problem;
  if (ref.kind === 'builtin') return (COACHING_RESULT_BUILTIN_KEYS as readonly string[]).includes(ref.key) ? null : 'not_a_result';
  return ref.better === 'higher' ? null : 'not_a_result';
}

/** The result's definition: Compare's for the built-in key, Compare's outcome-set definition (higher) for a set. Its `min_gap` is the verdict's smallest gap (§5.2 step 3). */
export function coachingResultDefinition(ref: AgencyCoachingResultRef): CompareMetricDefinition {
  if (ref.kind === 'builtin') return COMPARE_BUILTIN_METRICS[ref.key];
  return { ...COMPARE_OUTCOME_SET_DEFINITION, better: 'higher' };
}

/** The coaching window rule: the reports' rule (RP2, TS1) answered with the coaching code. */
export function coachingWindowProblem(from: string, to: string, today?: string): Extract<AgencyCoachingErrorCode, 'coaching_window_invalid'> | null {
  return reportWindowProblem(from, to, today) === null ? null : 'coaching_window_invalid';
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /proxy/agency/coaching/query
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `POST /proxy/agency/coaching/query` body. Refusals, in the order the server checks them:
 * `coaching_campaign_required`, `coaching_campaign_not_found`; `coaching_agents_invalid` (not
 * exactly two distinct ids); `coaching_result_invalid`; `coaching_timezone_invalid`,
 * `coaching_window_invalid`; `coaching_analysis_off`; `coaching_agent_not_in_cohort`;
 * `coaching_busy` (429), `coaching_timed_out` (503).
 */
export interface AgencyCoachingQuery {
  campaign_id: string;
  /**
   * Exactly two distinct user ids, in the page's order (colours follow it: slot 1, slot 2). With one
   * agent picked the console asks for a second and sends nothing (TS1, D6).
   */
  agent_ids: [string, string];
  /** Required (D4). */
  result: AgencyCoachingResultRef;
  /** `YYYY-MM-DD`, the first local day. */
  from: string;
  /** `YYYY-MM-DD`, the last local day (inclusive), not after today in `timezone`. */
  to: string;
  /** IANA zone the days are cut in. */
  timezone: string;
}

/**
 * Why a facet figure is not judged or not drawn as a figure (the console words each, "Too few
 * analysed calls to judge (31; needs 40)"):
 * - `too_few`: fewer than {@link STYLE_MIN_SCORED_CALLS} calls counted for the facet;
 * - `coverage_apart`: the two agents' analysed shares are too far apart (TS15): set on BOTH agents'
 *   judged facets;
 * - `none_applicable`: nothing to count (no hardship mentioned, no objection raised, no timed call).
 */
export type AgencyStyleWithheld = 'too_few' | 'coverage_apart' | 'none_applicable';
export const AGENCY_STYLE_WITHHELD = ['too_few', 'coverage_apart', 'none_applicable'] as const satisfies readonly AgencyStyleWithheld[];

/** One agent's figure on one facet. Every figure travels with its counts. */
export interface AgencyStyleFacetValue {
  /** In the facet's unit (a share as a fraction). Null when nothing was counted. Served under the floor too: `reportable` says whether to judge it. */
  value: number | null;
  /** `share`: the hits (calls showing it; objections answered); `per_call`: the total (long pauses); null for a median. */
  numerator: number | null;
  /** `share`: what it is counted over (calls; objections raised); a median or an average: the calls it is over. */
  denominator: number;
  /** The scored calls the facet was read on, of its `counted_over` kind: the count the floor applies to. */
  calls: number;
  /** `talk_share` only: the median share of talk over its calls. Null on every other facet (its `value` already is a median, an average or a share). */
  median: number | null;
  /** `share` only: the 95% Wilson interval of `numerator / denominator`; null otherwise or on a zero denominator. */
  interval: [number, number] | null;
  /** `calls >= STYLE_MIN_SCORED_CALLS`, a non-null value, and the coverage guard holds. */
  reportable: boolean;
  /** Why not `reportable`; null when it is. */
  withheld: AgencyStyleWithheld | null;
}

/**
 * One agent's talking style coverage in the window: their dialler and soft-phone conversations
 * (`conversations`, the result's denominator) and what became of each for talking style. The rest
 * (`conversations` minus the others) has no style row yet. "Calls analysed for talking style" is
 * `scored` of `conversations`; the coverage guard compares `scored / conversations` (TS15).
 */
export interface AgencyCoachingCoverage {
  conversations: number;
  /** Scored with {@link STYLE_RUBRIC_VERSION}. */
  scored: number;
  /** Scored with an older checklist: left out (TS34). */
  older_version: number;
  /** Under {@link STYLE_MIN_TALK_SECONDS} of talk. */
  too_short: number;
  /** Past the tenant's daily allowance (TS25). */
  capped: number;
  /** Outside the tenant's sample (TS25). */
  not_sampled: number;
  /** Read but not scorable: speakers not told apart (`no_speakers`) or the style part failed (`failed`). */
  unreadable: number;
  /** Taken, the analysis not finished yet (`queued`). */
  queued: number;
}

/** "How alike their calls were" (TS13, §8.3 Region E), as fractions and seconds over the agent's conversations. */
export interface AgencyCoachingAlike {
  /** First dials (attempt 1 of a contact) among the agent's conversations. Soft-phone calls are not first dials. */
  first_dial_share: number | null;
  /** Conversations that started before 2:00 PM local time. */
  before_2pm_share: number | null;
  /** Talk seconds per conversation. */
  avg_call_seconds: number | null;
  /** Soft-phone calls among the agent's conversations (the mix's fourth band); 0 with none. */
  soft_phone_share: number | null;
}

/** An agent's standing on the result against the rest of the campaign, by Compare's own rules (§5.2): `below` is `clear_gap`, `above` is `stands_out`. */
export type AgencyCoachingStanding = 'below' | 'above' | 'no_clear_gap';
export const AGENCY_COACHING_STANDINGS = ['below', 'above', 'no_clear_gap'] as const satisfies readonly AgencyCoachingStanding[];

/** One picked agent's column. */
export interface AgencyCoachingAgent {
  agent_user_id: string;
  /** Null when the user no longer resolves. */
  agent_name: string | null;
  /** The result: ALL the agent's dialler and soft-phone conversations, not only the scored ones (§5.1), never inbound (D7). */
  conversion: AgencyCompareValue;
  vs_team: AgencyCoachingStanding;
  coverage: AgencyCoachingCoverage;
  alike: AgencyCoachingAlike;
  /** Keyed by every facet. */
  facets: Record<TalkingStyleFacetKey, AgencyStyleFacetValue>;
  /** "What is working": at most {@link STYLE_STRENGTHS_MAX} judged facets (§7.2). */
  strengths: TalkingStyleFacetKey[];
}

/**
 * The verdict's code (§5.2):
 * - `clear`: one agent is weaker and neither chance nor call mix explains it (`weaker_agent_id`);
 * - `not_clear`: a gap of at least the result's smallest gap that chance or the mix could explain
 *   (`reason`), or a smaller gap whose interval still reaches the smallest gap either way: the page
 *   says "Not clear yet" and never "about level" then;
 * - `level`: the gap is under the smallest gap and its interval lies wholly within it either way
 *   ("about level");
 * - `too_few`: an agent under the floor (`AGENCY_ROSTER_MIN_RATE_DENOMINATOR`), or fewer than
 *   `COMPARE_MIN_RATED_COHORT` agents rated on the result: nothing is compared.
 */
export type StyleVerdictCode = 'clear' | 'not_clear' | 'level' | 'too_few';
export const STYLE_VERDICT_CODES = ['clear', 'not_clear', 'level', 'too_few'] as const satisfies readonly StyleVerdictCode[];

/**
 * Why `not_clear`:
 * - `could_be_chance`: the gap's interval reaches zero;
 * - `mix_differs`: the gap does not hold once their calls are weighted to the same mix;
 * - `under_min_gap`: the interval lies wholly above zero (more than chance) but the gap is under the
 *   result's smallest gap, and its interval reaches that gap, so neither "weaker" nor "about level"
 *   is shown.
 */
export type StyleVerdictReason = 'could_be_chance' | 'mix_differs' | 'under_min_gap';
export const STYLE_VERDICT_REASONS = ['could_be_chance', 'mix_differs', 'under_min_gap'] as const satisfies readonly StyleVerdictReason[];

/** Notes beside any verdict: `different_hours` when their shares of calls before 2:00 PM differ by more than {@link STYLE_DIFFERENT_HOURS_GAP} (§6.3). */
export type StyleVerdictNote = 'different_hours';
export const STYLE_VERDICT_NOTES = ['different_hours'] as const satisfies readonly StyleVerdictNote[];

/** The call-mix bands of the verdict's mix check (§5.2 step 4), in merge order. */
export type StyleMixBand = 'first_dial' | 'second_third' | 'fourth_plus' | 'soft_phone';
export const STYLE_MIX_BANDS = ['first_dial', 'second_third', 'fourth_plus', 'soft_phone'] as const satisfies readonly StyleMixBand[];

/** How one step of the verdict's rule went (§5.2): it held, it did not, or it was not reached. */
export type StyleCheckOutcome = 'pass' | 'fail' | 'not_reached';
export const STYLE_CHECK_OUTCOMES = ['pass', 'fail', 'not_reached'] as const satisfies readonly StyleCheckOutcome[];

/**
 * Each step of the verdict's rule (§5.2), as `styleVerdict` ran it, for "Why this?":
 * - `floor`: both agents have enough conversations and the campaign enough agents rated;
 * - `chance`: the gap's 95% interval lies wholly above zero;
 * - `size`: the gap is at least the result's smallest gap;
 * - `mix`: weighted to the same call mix, the gap keeps its size and its clearance of zero.
 * `chance` and `size` are `not_reached` when the floor fails; `mix` unless both of them pass.
 */
export interface AgencyCoachingVerdictChecks {
  floor: StyleCheckOutcome;
  chance: StyleCheckOutcome;
  size: StyleCheckOutcome;
  mix: StyleCheckOutcome;
}

/**
 * Who is weaker, if anyone (§5.2). Gaps and intervals are fractions, ORIENTED from the leading agent
 * (the higher result) to the other, so `gap >= 0`; `interval` may run below zero ("7.4 points the
 * other way"). Null where nothing was compared (`too_few`).
 */
export interface AgencyCoachingVerdict {
  code: StyleVerdictCode;
  /** Set with `not_clear` only. */
  reason: StyleVerdictReason | null;
  /** The agent with the higher result; null on `too_few` or when the two rates are equal. */
  leading_agent_id: string | null;
  /** Set with `clear` only: the other agent (D5: "weaker"). */
  weaker_agent_id: string | null;
  /** Leading minus the other, raw. */
  gap: number | null;
  /** 95% interval of `gap` (`rateDifferenceInterval`). */
  interval: [number, number] | null;
  /** The gap with both agents' conversations weighted to their combined call mix; null when the check did not run (`level`, `too_few`, `could_be_chance` or `under_min_gap`). */
  adjusted_gap: number | null;
  /** 95% interval of `adjusted_gap` (the normal approximation over the bands). */
  adjusted_interval: [number, number] | null;
  notes: StyleVerdictNote[];
  /** How each step of the rule went: the console's "Why this?" shows these, never its own reading of the codes. */
  checks: AgencyCoachingVerdictChecks;
}

/** The cohort's figures for one facet: percentiles over REPORTABLE agents (`cohortPercentiles`), the pooled figure over every agent. */
export interface AgencyStyleCohortFacet {
  p25: number | null;
  median: number | null;
  p75: number | null;
  /** `share`: the sum of hits over the sum of counts across every cohort agent; null for medians and averages. */
  pooled: number | null;
  /** Agents reportable on the facet. Under `COMPARE_MIN_RATED_COHORT`: no team finding on it. */
  agents_rated: number;
}

/** The campaign's figures. */
export interface AgencyCoachingCohort {
  /** Every agent of the cohort (Compare's roster rows for the campaign and window), the picked two included. */
  agents: number;
  /** The result across the cohort (dialler and soft phone only): its band, its pooled rate and how many agents are rated on it (the six-agent guard). */
  result: AgencyCompareCohortMetric;
  /** Keyed by every facet. */
  per_facet: Record<TalkingStyleFacetKey, AgencyStyleCohortFacet>;
  /** The talk-share band (§6.2): p25 to p75 of `talk_share` on converting scored calls, widened to {@link STYLE_TALK_SHARE_BAND_MIN_WIDTH}. Null when no converting call was scored. */
  talk_share_band: { low: number; high: number } | null;
  /** The campaign's coverage: the cohort's conversations and scored calls, and the local days of the window on which the tenant's daily cap was reached (`capped_days`). */
  coverage: { conversations: number; scored: number; older_version: number; capped: number; capped_days: number };
}

/**
 * A facet's link to the result over the campaign's scored calls (§6.1):
 * - `linked`: calls with the habit end in the result more often, beyond chance, by at least
 *   {@link STYLE_LINK_MIN_DIFFERENCE}, for most agents;
 * - `not_linked`: enough calls, but no such difference;
 * - `not_enough`: an arm under {@link STYLE_LINK_MIN_ARM} calls, or no agent with
 *   {@link STYLE_LINK_AGENT_MIN_ARM} calls in each arm;
 * - `adjacent`: an outcome-adjacent facet (TS14), whatever the arithmetic says.
 */
export type StyleLinkStatus = 'linked' | 'not_linked' | 'not_enough' | 'adjacent';
export const STYLE_LINK_STATUSES = ['linked', 'not_linked', 'not_enough', 'adjacent'] as const satisfies readonly StyleLinkStatus[];

/** A plain rate: `numerator` of `denominator`, `rate` null on a zero denominator. */
export interface AgencyStyleRate {
  numerator: number;
  denominator: number;
  rate: number | null;
}

/**
 * One facet's link. `with` and `without` are the arms' raw rates (for the sentence "ended in a
 * promise 26% of the time, against 16% without"); `difference` and `interval` are compared within
 * talk-length bands and combined by the campaign's mix (§6.1), so they can differ a little from
 * `with − without`. `difference` is the lift's multiplier (§7.2).
 */
export interface AgencyStyleLink {
  status: StyleLinkStatus;
  with: AgencyStyleRate;
  without: AgencyStyleRate;
  difference: number | null;
  interval: [number, number] | null;
}

/**
 * A facet finding (§7.1). Stable for the record a plan keeps (CP4): a code's meaning never changes.
 * - `behind_team`: Compare's `clear_gap` on the facet (the agent's interval wholly on the worse side
 *   of the rest of the cohort's pooled figure, by at least the smallest gap; `longest_stretch`: at
 *   least 1.5 × the cohort median);
 * - `behind_other`: the difference from the other agent lies wholly on the worse side, by at least
 *   the smallest gap (never a pointer on its own);
 * - `ahead`: Compare's `stands_out` on the facet;
 * - `not_clear`: a worse-side gap from the team of at least the smallest gap that fails the interval;
 * - `too_few`: under the coverage guards (TS15).
 */
export type StyleFindingCode = 'behind_team' | 'behind_other' | 'ahead' | 'not_clear' | 'too_few';
export const STYLE_FINDING_CODES = ['behind_team', 'behind_other', 'ahead', 'not_clear', 'too_few'] as const satisfies readonly StyleFindingCode[];

/**
 * One finding. Codes and numbers only.
 *
 * | `code` | `value` | `baseline` | `interval` |
 * |---|---|---|---|
 * | `behind_team`, `ahead`, `not_clear` on a share | the agent's share | the rest of the cohort's pooled share (agent left out) | the agent's Wilson interval |
 * | the same on `longest_stretch` | the agent's median | the cohort median (agent included) | null |
 * | `behind_other` on a share | the agent's share | the other agent's share | the 95% interval of value − baseline |
 * | `behind_other` on `longest_stretch` | the agent's median | the other agent's median | null |
 * | `too_few` | the facet's `calls` | {@link STYLE_MIN_SCORED_CALLS} | null |
 */
export interface AgencyStyleFinding {
  code: StyleFindingCode;
  agent_user_id: string;
  facet: TalkingStyleFacetKey;
  value: number;
  baseline: number | null;
  interval: [number, number] | null;
  /** The calls the agent's figure is read on. */
  count: number;
}

/** Why a facet is a pointer: its `linked` lift, `adjacent` (gap from the team only, TS14), or `practice` (behind the team, not linked: offered only when no agent is clearly weaker, "Habits worth a look"). */
export type StylePointerBasis = 'linked' | 'adjacent' | 'practice';
export const STYLE_POINTER_BASES = ['linked', 'adjacent', 'practice'] as const satisfies readonly StylePointerBasis[];

/** The call types in the style sample (D7): dialler (`campaign`) and soft phone (`manual`). Never inbound. */
export type StyleCallKind = 'campaign' | 'manual';
export const STYLE_CALL_KINDS = ['campaign', 'manual'] as const satisfies readonly StyleCallKind[];

/** A cited moment shows the habit `done` or `missed`. */
export type StyleMomentKind = 'done' | 'missed';
export const STYLE_MOMENT_KINDS = ['done', 'missed'] as const satisfies readonly StyleMomentKind[];

/** One turn of an excerpt: the cited turn (`cited`) and one either side, read from the transcript at request time (TS26). */
export interface AgencyStyleExcerptTurn {
  turn_index: number;
  role: DialerSpeakerRole;
  content: string;
  cited: boolean;
}

/** An evidence or contrast call (§7.4). Opening it goes to the call page with `?moment=<turn_index>`. */
export interface AgencyStyleEvidenceCall {
  /** The call leg's id (the `webrtc_calls` id the style row is keyed by). */
  call_id: string;
  call_kind: StyleCallKind;
  /** The dialler attempt (the call page's id) for a `campaign` call; null for `manual`. */
  attempt_id: string | null;
  /**
   * The soft-phone call (the call page's id, `GET /softphone/calls/:id`) for a `manual` call; null for
   * `campaign`. Not `call_id`: that is the call's media leg, which the soft-phone call page cannot load.
   */
  manual_call_id: string | null;
  /** Whose call it is (supervisor answers only). */
  agent_user_id: string;
  started_at: string;
  talk_seconds: number;
  /** The outcome code and its catalog label; null when none was recorded. */
  outcome_code: string | null;
  outcome_label: string | null;
  /** Ended in the chosen result. */
  converted: boolean;
  moment: { turn_index: number; start_seconds: number | null; kind: StyleMomentKind };
  /** Null when the transcript is no longer kept: the figures remain, the lines do not (TS26). */
  excerpt: AgencyStyleExcerptTurn[] | null;
}

/** A pointer: a habit to work on, with the agent's own calls as evidence and one contrast call (§7.2, §7.4). */
export interface AgencyStylePointer {
  agent_user_id: string;
  facet: TalkingStyleFacetKey;
  /** 1-based. */
  rank: number;
  basis: StylePointerBasis;
  /** At most {@link STYLE_EVIDENCE_PER_POINTER}, newest first, at most one per local day. */
  evidence: AgencyStyleEvidenceCall[];
  /** From the other agent, or an agent `ahead` on the facet; null when none qualifies. */
  contrast: AgencyStyleEvidenceCall | null;
}

/** An "Also worth a look" line (§7.2): a facet the agent is behind the team on that did not make the pointers. */
export interface AgencyStyleAlso {
  agent_user_id: string;
  facet: TalkingStyleFacetKey;
}

/** `POST /proxy/agency/coaching/query` 200. */
export interface AgencyCoachingResponse {
  campaign_id: string;
  from: string;
  to: string;
  timezone: string;
  /** When the figures were read (ISO instant). */
  as_of: string;
  /** The result, resolved as Compare resolves a metric (its id, label and definition). */
  result: AgencyCompareMetricInfo;
  /** The checklist version read ({@link STYLE_RUBRIC_VERSION}) and the measure version. */
  rubric_version: number;
  measure_version: number;
  /** Judged facets demoted to shown for this tenant (TS24): drawn, never named. */
  demoted: TalkingStyleFacetKey[];
  /** The two agents, in `agent_ids` order. */
  agents: [AgencyCoachingAgent, AgencyCoachingAgent];
  verdict: AgencyCoachingVerdict;
  cohort: AgencyCoachingCohort;
  /** Keyed by every judged facet (demoted ones included, for the table); never a shown facet. */
  links: Partial<Record<TalkingStyleFacetKey, AgencyStyleLink>>;
  /** Both agents' findings, in agent order, then facet order, then {@link STYLE_FINDING_CODES} order. */
  findings: AgencyStyleFinding[];
  /** At most {@link STYLE_POINTERS_MAX}, by rank. With `verdict.code` `clear`, all for the weaker agent; otherwise for either agent behind the team ("Habits worth a look"). */
  pointers: AgencyStylePointer[];
  /** At most {@link STYLE_ALSO_MAX}; with `clear` only. */
  also: AgencyStyleAlso[];
  /**
   * The evidence calls' lines may be shown: false when the account's `analyze_calls` is off (the
   * rule the call page withholds a transcript by), and then every `excerpt` is null and the page
   * says lines are not shown for this account.
   */
  excerpts_available: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /proxy/agency/coaching/options
// ─────────────────────────────────────────────────────────────────────────────

/** `GET /proxy/agency/coaching/options?campaign_id=&from=&to=&timezone=`. Refusals: the campaign, zone and window codes, `coaching_analysis_off` is NOT one (the page shows that state from `analysis_on`), `coaching_busy`, `coaching_timed_out`. */
export interface AgencyCoachingOptionsQuery {
  campaign_id: string;
  from: string;
  to: string;
  timezone: string;
}

/** One agent of the cohort, for the chips (§8.3 Region C). */
export interface AgencyCoachingCohortAgent {
  agent_user_id: string;
  name: string | null;
  /** Dialler and soft-phone conversations in the window. */
  conversations: number;
  /** Scored calls of the current checklist in the window. */
  scored: number;
  /** `conversations >= AGENCY_ROSTER_MIN_RATE_DENOMINATOR`: false shows "few calls". */
  reportable: boolean;
  /** The membership is active now. */
  active: boolean;
}

/** `GET /proxy/agency/coaching/options` 200. */
export interface AgencyCoachingOptions {
  campaign_id: string;
  campaign_name: string;
  /** Most conversations first, then name, then id. */
  agents: AgencyCoachingCohortAgent[];
  /** The campaign's CURRENT catalog: the codes an outcome set may name. */
  outcome_codes: AgencyCompareOutcomeCode[];
  /** "Promises made" is offered. */
  records_promises: boolean;
  /** The campaign records its calls (unrecorded calls are never analysed). */
  records_calls: boolean;
  /** `agency_call_analysis` resolves on for the account. */
  analysis_on: boolean;
  /** When the campaign's first call scored for talking style was made (ISO instant); null before any. */
  style_started_at: string | null;
  rubric_version: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// A call's talking style: GET /proxy/agency/coaching/calls/:callId (and `style` on the call reads)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * What became of a call for talking style (the `agency_call_style.status` column, 0090):
 * `queued` (taken into the sample at enqueue and counted against the daily cap from then; the
 * analysis has not finished), then `scored`, `no_speakers` (diarisation failed, or one side never
 * spoke) or `failed` (the style part failed validation; the analysis itself completed); or, decided
 * at enqueue and never read, `too_short` (under {@link STYLE_MIN_TALK_SECONDS}), `capped` (past the
 * daily allowance) and `not_sampled` (outside the sample). The daily cap counts `queued`, `scored`,
 * `no_speakers` and `failed` ({@link STYLE_CAP_TAKEN_STATUSES}).
 */
export type StyleCallStatus = 'queued' | 'scored' | 'no_speakers' | 'too_short' | 'capped' | 'not_sampled' | 'failed';
export const STYLE_CALL_STATUSES = ['queued', 'scored', 'no_speakers', 'too_short', 'capped', 'not_sampled', 'failed'] as const satisfies readonly StyleCallStatus[];

/** The statuses of a call the tenant TOOK for talking style: what the daily cap counts (TS25). */
export const STYLE_CAP_TAKEN_STATUSES = ['queued', 'scored', 'no_speakers', 'failed'] as const satisfies readonly StyleCallStatus[];

/** One cited line: a model facet's moment, validated against the transcript before it was stored (TS18). Never text. */
export interface AgencyStyleMoment {
  facet: TalkingStyleModelFacetKey;
  kind: StyleMomentKind;
  turn_index: number;
  start_seconds: number | null;
}

/** The measured figures of one call (`measureTalk`, TS23). Timing figures are null when `timing_ok` is false. */
export interface AgencyCallStyleMeasured {
  timing_ok: boolean;
  agent_talk_seconds: number | null;
  customer_talk_seconds: number | null;
  /** By seconds when `timing_ok`, else by words. */
  talk_share: number | null;
  agent_words: number;
  customer_words: number;
  longest_stretch_seconds: number | null;
  /** Where the longest stretch starts, seconds from the recording's start. */
  longest_stretch_at: number | null;
  long_pauses: number | null;
  pace_wpm: number | null;
}

/** The checklist the model read (null: not applicable, or it could not point to a turn). */
export interface AgencyCallStyleChecklist {
  greeted: boolean | null;
  gave_name: boolean | null;
  gave_company: boolean | null;
  gave_reason: boolean | null;
  /** All four of the above (null when any is null, or the opening was cut off by truncation). */
  opening_complete: boolean | null;
  right_party: boolean | null;
  open_questions: number | null;
  closed_questions: number | null;
  open_question_early: boolean | null;
  acknowledged: boolean | null;
  hardship: boolean | null;
  /** Null when no hardship was mentioned. */
  empathy_shown: boolean | null;
  objections_raised: number | null;
  objections_answered: number | null;
  language_match: boolean | null;
  commitment_asked: boolean | null;
  next_step_confirmed: boolean | null;
}

/**
 * What a supervisor says about a moment (TS24). `looks_right` agrees with the reading; the other
 * three are a "Not right?" and count as disagreements. A facet's disagreement rate is the
 * disagreements over all answers for it in the tenant and rubric version.
 */
export type StyleMomentVerdict = 'looks_right' | 'did_happen' | 'did_not_happen' | 'wrong_line';
export const STYLE_MOMENT_VERDICTS = ['looks_right', 'did_happen', 'did_not_happen', 'wrong_line'] as const satisfies readonly StyleMomentVerdict[];
/** The answers that disagree with a reading (every verdict but `looks_right`). */
export const STYLE_MOMENT_DISAGREEMENTS = ['did_happen', 'did_not_happen', 'wrong_line'] as const satisfies readonly StyleMomentVerdict[];

/** A supervisor's own earlier feedback on a call's moment. */
export interface AgencyStyleMomentFeedback {
  facet: TalkingStyleModelFacetKey;
  turn_index: number;
  verdict: StyleMomentVerdict;
  created_at: string;
}

/** The call page's Talking style panel (§8.6). `measured`, `checklist` and `moments` are set only when `status` is `scored`. */
export interface AgencyCallStyle {
  call_id: string;
  call_kind: StyleCallKind;
  status: StyleCallStatus;
  rubric_version: number;
  measure_version: number;
  /** When the call was read (ISO instant). */
  scored_at: string;
  detected_language: string | null;
  measured: AgencyCallStyleMeasured | null;
  checklist: AgencyCallStyleChecklist | null;
  /** The customer's mood shift (−2 to 2); null when unread. */
  mood_shift: number | null;
  moments: AgencyStyleMoment[];
  /** The transcript is still kept, so the moments' lines can be shown (TS26). */
  transcript_kept: boolean;
  /** The caller's own "Not right?" answers on this call. */
  my_feedback: AgencyStyleMomentFeedback[];
}

/** `POST /proxy/agency/coaching/calls/:callId/feedback` body; 204. Refusals: `coaching_call_not_found`, `coaching_moment_invalid`. One per call, facet and supervisor: a second replaces the first. */
export interface AgencyStyleMomentFeedbackRequest {
  facet: TalkingStyleModelFacetKey;
  turn_index: number;
  verdict: StyleMomentVerdict;
}

// ─────────────────────────────────────────────────────────────────────────────
// Coaching plans: /proxy/agency/coaching/plans* (TS28, D11, D14; supervisors only, D1)
// ─────────────────────────────────────────────────────────────────────────────

/** `active` until reviewed as completed, or cancelled. One active plan per agent and campaign. */
export type StylePlanStatus = 'active' | 'completed' | 'cancelled';
export const STYLE_PLAN_STATUSES = ['active', 'completed', 'cancelled'] as const satisfies readonly StylePlanStatus[];

/** An optional aim for a focus facet, in its unit ("Reach 60%" is `0.6`). */
export interface AgencyCoachingPlanAim {
  facet: TalkingStyleFacetKey;
  target: number;
}

/** A facet's figure when the plan was made, with the team's band then. */
export interface AgencyCoachingPlanFacetFigure {
  value: number | null;
  numerator: number | null;
  denominator: number;
  calls: number;
  team_p25: number | null;
  team_median: number | null;
  team_p75: number | null;
}

/** The figures at the start (§10.2 `baseline`), written by the server from its own read. */
export interface AgencyCoachingPlanBaseline {
  from: string;
  to: string;
  timezone: string;
  rubric_version: number;
  result: AgencyCoachingResultRef;
  conversion: { value: number | null; numerator: number; denominator: number };
  /** Keyed by every judged facet. */
  facets: Partial<Record<TalkingStyleFacetKey, AgencyCoachingPlanFacetFigure>>;
}

/** What was on screen when the plan was made (§10.2 `shown`, CP4): codes and numbers, never words. */
export interface AgencyCoachingPlanShown {
  compared_with_agent_id: string;
  verdict: AgencyCoachingVerdict;
  /** The planned agent's findings. */
  findings: AgencyStyleFinding[];
  pointers: Array<{ facet: TalkingStyleFacetKey; rank: number; basis: StylePointerBasis }>;
  also: TalkingStyleFacetKey[];
}

/** A call kept on the plan to go through together (§8.7). The excerpt is read when the plan is opened, while the transcript is kept. */
export interface AgencyCoachingPlanEvidence {
  call_id: string;
  call_kind: StyleCallKind;
  /**
   * The dialler attempt (the call page's id) for a `campaign` call; null for `manual`. Written by the
   * server from the call's style row when the plan is saved (a request sends neither: it sends
   * {@link AgencyCoachingPlanEvidenceInput}); null too on a plan saved before this field existed.
   */
  attempt_id: string | null;
  /**
   * The soft-phone call (the call page's id) for a `manual` call; null for `campaign`. Written by the
   * server from the call's leg when the plan is saved, as `attempt_id` is; null on a plan saved before it.
   */
  manual_call_id: string | null;
  facet: TalkingStyleFacetKey;
  turn_index: number;
  start_seconds: number | null;
  kind: StyleMomentKind;
}

/**
 * A call to keep on a plan, as `POST /coaching/plans` takes it: the call, the facet and the moment.
 * Its `call_kind`, `attempt_id` and `manual_call_id` are not sent: the server writes them from the
 * call's style row and leg when the plan is saved ({@link AgencyCoachingPlanEvidence}).
 */
export type AgencyCoachingPlanEvidenceInput = Omit<AgencyCoachingPlanEvidence, 'call_kind' | 'attempt_id' | 'manual_call_id'>;

/** A coaching plan. */
export interface AgencyCoachingPlan {
  id: string;
  campaign_id: string;
  agent_user_id: string;
  agent_name: string | null;
  created_by: { user_id: string; name: string | null };
  status: StylePlanStatus;
  /** 1 to {@link STYLE_PLAN_FOCUS_MAX} distinct judged facets. */
  focus_facets: TalkingStyleFacetKey[];
  aims: AgencyCoachingPlanAim[];
  baseline: AgencyCoachingPlanBaseline;
  shown: AgencyCoachingPlanShown;
  note: string | null;
  evidence: AgencyCoachingPlanEvidence[];
  /** `YYYY-MM-DD`. */
  review_on: string;
  review_note: string | null;
  reviewed_at: string | null;
  closed_at: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * `POST /proxy/agency/coaching/plans`: 201 with the {@link AgencyCoachingPlan}. The server reads the
 * comparison the page showed (`compared_with_agent_id`, `result`, the window; usually its snapshot
 * cache) and records `baseline` and `shown` from it, so the record is the server's, not the
 * client's. Refusals: `coaching_plan_invalid`, `coaching_plan_exists`, the query's codes.
 */
export interface AgencyCreateCoachingPlanRequest {
  campaign_id: string;
  agent_user_id: string;
  compared_with_agent_id: string;
  result: AgencyCoachingResultRef;
  from: string;
  to: string;
  timezone: string;
  focus_facets: TalkingStyleFacetKey[];
  /** Default none. */
  aims?: AgencyCoachingPlanAim[];
  /** Default {@link STYLE_PLAN_REVIEW_DEFAULT_DAYS} days on, in `timezone`. */
  review_on?: string;
  /** Trimmed; at most {@link STYLE_PLAN_NOTE_MAX} characters. */
  note?: string | null;
  /**
   * At most {@link STYLE_PLAN_EVIDENCE_MAX}: the plan agent's own scored calls on the campaign in the
   * window, or the contrast call the page showed for one of their pointers; any other call is
   * `coaching_plan_invalid`.
   */
  evidence?: AgencyCoachingPlanEvidenceInput[];
}

/**
 * `PATCH /proxy/agency/coaching/plans/:id`: 200 with the plan. Only an `active` plan changes
 * (`coaching_plan_invalid` otherwise). A review either keeps going to a new date, completes the
 * plan, or changes its focus to a new date; cancel ends it. (Sharing with the agent comes with the
 * agent's view, D1.)
 */
export type AgencyUpdateCoachingPlanRequest =
  | { action: 'review'; decision: 'keep_going'; review_on: string; review_note?: string | null }
  | { action: 'review'; decision: 'complete'; review_note?: string | null }
  | {
    action: 'review';
    decision: 'change_focus';
    focus_facets: TalkingStyleFacetKey[];
    /** Replaces the plan's aims (`[]` clears them). Left out, the plan keeps its aims for the habits still in focus. */
    aims?: AgencyCoachingPlanAim[];
    review_on: string;
    review_note?: string | null;
  }
  | { action: 'cancel'; review_note?: string | null };

/** `GET /proxy/agency/coaching/plans?campaign_id=&agent_user_id=&status=&timezone=`. */
export interface AgencyCoachingPlanListQuery {
  campaign_id?: string;
  agent_user_id?: string;
  status?: StylePlanStatus;
  /** The reader's zone: `review_due` is "today or earlier" in it (UTC without one). */
  timezone?: string;
}

/** One row of the Plans list (§8.8). */
export interface AgencyCoachingPlanListItem {
  id: string;
  campaign_id: string;
  campaign_name: string;
  agent_user_id: string;
  agent_name: string | null;
  status: StylePlanStatus;
  focus_facets: TalkingStyleFacetKey[];
  created_at: string;
  review_on: string;
  /** Active and `review_on` is today or earlier in the request's zone. */
  review_due: boolean;
}

/** `GET /proxy/agency/coaching/plans` 200: newest first. */
export interface AgencyCoachingPlanList {
  plans: AgencyCoachingPlanListItem[];
}

/**
 * A weekly figure against the start (§8.8):
 * - `clear_improvement`: the week's interval lies wholly on the better side of the start figure;
 * - `moving_up`: better than the start, not clear yet (for `talk_share`, "moving towards the band");
 * - `not_moving`: the same as the start or worse;
 * - `too_few`: fewer than {@link STYLE_PROGRESS_WEEK_MIN_CALLS} calls that week (drawn hollow).
 */
export type StyleProgressCode = 'clear_improvement' | 'moving_up' | 'not_moving' | 'too_few';
export const STYLE_PROGRESS_CODES = ['clear_improvement', 'moving_up', 'not_moving', 'too_few'] as const satisfies readonly StyleProgressCode[];

/** One week of a plan's progress. Weeks before the start carry no progress code. */
export interface AgencyCoachingPlanWeek {
  /** `YYYY-MM-DD`, the week's first local day, and its last. */
  start: string;
  end: string;
  /** Weeks from the plan's start: −2, −1, 0 (the start week), 1, 2, … */
  offset: number;
  /** Keyed by the plan's focus facets. */
  facets: Partial<Record<TalkingStyleFacetKey, AgencyStyleFacetValue & { progress: StyleProgressCode | null }>>;
  /** The result that week: context, never a target on the plan. */
  conversion: AgencyCompareValue;
}

/** A plan's progress. */
export interface AgencyCoachingPlanProgress {
  weeks: AgencyCoachingPlanWeek[];
}

/** One call scored since the plan started, with the focus facets' ticks (true done, false missed, null not applicable). */
export interface AgencyCoachingPlanCall {
  /** The call's media leg (the style row's key). */
  call_id: string;
  call_kind: StyleCallKind;
  /** The dialler attempt (the call page's id) for a `campaign` call; null for `manual`. */
  attempt_id: string | null;
  /** The soft-phone call (the call page's id) for a `manual` call; null for `campaign`. */
  manual_call_id: string | null;
  started_at: string;
  outcome_label: string | null;
  converted: boolean;
  facets: Partial<Record<TalkingStyleFacetKey, boolean | null>>;
}

/** `GET /proxy/agency/coaching/plans/:id` 200. */
export interface AgencyCoachingPlanDetail {
  plan: AgencyCoachingPlan;
  progress: AgencyCoachingPlanProgress;
  /** Newest first, at most 20. */
  recent_calls: AgencyCoachingPlanCall[];
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /proxy/agency/coaching/settings (Settings › Talking style, read-only)
// ─────────────────────────────────────────────────────────────────────────────

/** `GET /proxy/agency/coaching/settings?timezone=` 200 (§8.12). */
export interface AgencyCoachingSettings {
  /** `agency_talking_style_sample_percent` for the tenant. */
  sample_percent: number;
  /** `agency_talking_style_daily_cap` for the tenant. */
  daily_cap: number;
  /** The cap's clock ({@link STYLE_CAP_TIMEZONE}): "today" and the calling day below are in it. */
  cap_timezone: string;
  /** Calls the tenant (every account) has taken for talking style today on the cap's clock: the count the cap is held to, a bare number. */
  used_today: number;
  /** Of those, the calls of this account. */
  used_today_account: number;
  /** How many the tenant may have taken by now (`styleCapAllowance` on the cap's clock). */
  allowed_now: number;
  /** The request's zone: the campaigns' last seven local days are in it. */
  timezone: string;
  /** The account's campaigns, by name. */
  campaigns: Array<{
    campaign_id: string;
    name: string;
    records_calls: boolean;
    /** The last 7 local days: dialler and soft-phone conversations, and those scored. */
    conversations_this_week: number;
    scored_this_week: number;
  }>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Refusal body
// ─────────────────────────────────────────────────────────────────────────────

/** The body of every coaching refusal. `message` is English fallback copy; the console keys off `code`. */
export interface AgencyCoachingErrorResponse {
  error: string;
  code: AgencyCoachingErrorCode;
  message: string;
  /** `coaching_busy` only: {@link COACHING_BUSY_RETRY_AFTER_SECONDS}, as the `Retry-After` header. */
  retry_after_seconds?: number;
  /** `coaching_plan_exists` only: the agent's active plan on the campaign. */
  plan_id?: string;
  /** `coaching_plan_invalid` only, when the server can name the field: field → reason. */
  details?: Record<string, string>;
}

const _facetsListed: AllListed<TalkingStyleFacetKey, typeof TALKING_STYLE_FACET_KEYS> = true;
const _modelFacetsListed: AllListed<TalkingStyleModelFacetKey, typeof TALKING_STYLE_MODEL_FACET_KEYS> = true;
const _groupsListed: AllListed<TalkingStyleFacetGroup, typeof TALKING_STYLE_FACET_GROUPS> = true;
const _kindsListed: AllListed<TalkingStyleFacetKind, typeof TALKING_STYLE_FACET_KINDS> = true;
const _unitsListed: AllListed<TalkingStyleFacetUnit, typeof TALKING_STYLE_FACET_UNITS> = true;
const _betterListed: AllListed<TalkingStyleFacetBetter, typeof TALKING_STYLE_FACET_BETTER> = true;
const _sourcesListed: AllListed<TalkingStyleFacetSource, typeof TALKING_STYLE_FACET_SOURCES> = true;
const _basesListed: AllListed<TalkingStyleFacetBase, typeof TALKING_STYLE_FACET_BASES> = true;
const _resultKeysListed: AllListed<CoachingResultBuiltinKey, typeof COACHING_RESULT_BUILTIN_KEYS> = true;
const _withheldListed: AllListed<AgencyStyleWithheld, typeof AGENCY_STYLE_WITHHELD> = true;
const _standingsListed: AllListed<AgencyCoachingStanding, typeof AGENCY_COACHING_STANDINGS> = true;
const _verdictsListed: AllListed<StyleVerdictCode, typeof STYLE_VERDICT_CODES> = true;
const _reasonsListed: AllListed<StyleVerdictReason, typeof STYLE_VERDICT_REASONS> = true;
const _notesListed: AllListed<StyleVerdictNote, typeof STYLE_VERDICT_NOTES> = true;
const _bandsListed: AllListed<StyleMixBand, typeof STYLE_MIX_BANDS> = true;
const _checksListed: AllListed<StyleCheckOutcome, typeof STYLE_CHECK_OUTCOMES> = true;
const _linksListed: AllListed<StyleLinkStatus, typeof STYLE_LINK_STATUSES> = true;
const _findingsListed: AllListed<StyleFindingCode, typeof STYLE_FINDING_CODES> = true;
const _basisListed: AllListed<StylePointerBasis, typeof STYLE_POINTER_BASES> = true;
const _callKindsListed: AllListed<StyleCallKind, typeof STYLE_CALL_KINDS> = true;
const _momentKindsListed: AllListed<StyleMomentKind, typeof STYLE_MOMENT_KINDS> = true;
const _statusesListed: AllListed<StyleCallStatus, typeof STYLE_CALL_STATUSES> = true;
const _momentVerdictsListed: AllListed<StyleMomentVerdict, typeof STYLE_MOMENT_VERDICTS> = true;
const _planStatusesListed: AllListed<StylePlanStatus, typeof STYLE_PLAN_STATUSES> = true;
const _progressListed: AllListed<StyleProgressCode, typeof STYLE_PROGRESS_CODES> = true;
void [
  _facetsListed, _modelFacetsListed, _groupsListed, _kindsListed, _unitsListed, _betterListed, _sourcesListed, _basesListed,
  _resultKeysListed, _withheldListed, _standingsListed, _verdictsListed, _reasonsListed, _notesListed, _bandsListed,
  _checksListed, _linksListed, _findingsListed, _basisListed, _callKindsListed, _momentKindsListed, _statusesListed,
  _momentVerdictsListed, _planStatusesListed, _progressListed,
];
