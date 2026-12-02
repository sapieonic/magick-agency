/**
 * ─── TALKING STYLE — WHERE EACH AGENT STANDS ON EACH HABIT ──────────────────
 *
 * A LEAF module: pure functions over the read's counts, importing only the contract and
 * `agent-compare`. No I/O. docs/talking-style.md §7.1 (TS3, TS9, TS15); its table tests
 * (`test/unit/talking-style/findings.test.ts`) are mutation-checked.
 *
 * For each JUDGED facet (a shown facet, or one demoted for the tenant by TS24, yields nothing), for
 * each of the two agents:
 *
 * - **Coverage guards first (TS15).** If either agent's analysed share of their ELIGIBLE
 *   conversations (`scored / eligible`, {@link styleEligibleConversations}: the calls that could
 *   have been scored, never a call under 30 s of talk) is under `STYLE_MIN_COVERAGE_RATIO` (half) of
 *   the other's, every judged facet of BOTH agents is `too_few` ({@link styleCoverageApart}).
 *   Otherwise an agent whose
 *   figure is read on fewer than `STYLE_MIN_SCORED_CALLS` (40) calls, or has none, is `too_few` on
 *   that facet.
 * - **Against the team** (only when at least `COMPARE_MIN_RATED_COHORT` (6) cohort agents are
 *   reportable on the facet, the two included): a share facet by Compare's own rule
 *   (`judgeRateAgainstRest`: the rest of the cohort's pooled share, the agent left out; the
 *   agent's Wilson interval; the facet's `min_gap`): `clear_gap` is `behind_team`, `not_clear` is
 *   `not_clear`, `stands_out` is `ahead`. `talk_share` is judged on the share of calls inside the
 *   band, which is higher-is-better. `longest_stretch` by Compare's time rule: at least
 *   `min_ratio` (1.5) × the cohort median (reportable agents, the agent included) is
 *   `behind_team`, from `COMPARE_TIME_RATIO_NOT_CLEAR` (1.25) up to it `not_clear`; it is never
 *   `ahead` (Compare praises no time).
 * - **Against the other agent:** `behind_other` when the other is reportable too and the
 *   difference (`rateDifferenceInterval`, the other's share minus the agent's) lies wholly above
 *   zero by at least `min_gap`; `longest_stretch` at `min_ratio` × the other's median or more.
 *   Never a pointer on its own (§7.2).
 *
 * Findings come out in agent order, then facet catalog order, then `STYLE_FINDING_CODES` order.
 * {@link styleFacetStatus} is the same guards as a figure's `reportable` / `withheld`, so the page
 * draws exactly what the findings judged.
 */
import {
  COMPARE_MIN_RATED_COHORT,
  COMPARE_TIME_RATIO_NOT_CLEAR,
} from '@magick-agency/contracts/api/agency/compare';
import {
  STYLE_FINDING_CODES,
  STYLE_MIN_COVERAGE_RATIO,
  STYLE_MIN_SCORED_CALLS,
  TALKING_STYLE_FACETS,
  TALKING_STYLE_FACET_KEYS,
  isJudgedStyleFacet,
  type AgencyCoachingCoverage,
  type AgencyStyleFinding,
  type AgencyStyleWithheld,
  type TalkingStyleFacetKey,
} from '@magick-agency/contracts/api/agency/coaching';
import { GAP_EPSILON, judgeRateAgainstRest } from '../agent-compare/findings';
import { cohortPercentiles } from '../agent-compare/percentiles';
import { rateDifferenceInterval } from '../agent-compare/wilson';

/**
 * One cohort agent's figure on one facet. For a `share` facet `numerator` / `denominator` are hits
 * and what they are counted over (`value` their ratio); for `longest_stretch` `value` is the median
 * seconds and `numerator` is null.
 */
export interface StyleFacetFigure {
  agent_user_id: string;
  value: number | null;
  numerator: number | null;
  denominator: number;
  /** The scored calls the figure is read on: the count the floor applies to. */
  calls: number;
}

/** One facet: EVERY cohort agent's figure, the two picked included. */
export interface StyleFindingsFacet {
  facet: TalkingStyleFacetKey;
  cohort: readonly StyleFacetFigure[];
}

/**
 * One agent's talking style rows of the window by status (`AgencyCoachingCoverage` without the
 * conversations): `scored` is the current checklist's.
 */
export type StyleCoverage = Pick<AgencyCoachingCoverage, StyleCoverageStatusKey>;
type StyleCoverageStatusKey = Exclude<keyof AgencyCoachingCoverage, 'conversations'>;

/**
 * Which statuses are ELIGIBLE (TS15): a conversation that could have been scored. Every status
 * the gate gives a call it judged long enough is: scored (with this checklist or an older one),
 * capped and not sampled (the tenant's cost controls, not the call), unreadable (read but not
 * scorable) and queued (not read yet). `too_short` never is: under 30 s of talk it can never be
 * scored. A conversation with no row at all (the analysis skipped it: not recorded, under the
 * analysis's own floor, or before the flag) is not eligible either, so it is not counted here.
 * Every status key must be listed (`satisfies`), so a new status is a decision, not a default.
 */
const ELIGIBLE: Readonly<Record<StyleCoverageStatusKey, boolean>> = Object.freeze({
  scored: true,
  older_version: true,
  capped: true,
  not_sampled: true,
  unreadable: true,
  queued: true,
  too_short: false,
} satisfies Record<StyleCoverageStatusKey, boolean>);

/** The agent's eligible conversations: the denominator of TS15's analysed share. */
export function styleEligibleConversations(c: StyleCoverage): number {
  let n = 0;
  for (const key of Object.keys(ELIGIBLE) as StyleCoverageStatusKey[]) if (ELIGIBLE[key]) n += c[key];
  return n;
}

export interface StyleFindingsInput {
  facets: readonly StyleFindingsFacet[];
  /** The two agents, in page order. */
  picked: readonly [string, string];
  /** Their coverage, in the same order. */
  coverage: readonly [StyleCoverage, StyleCoverage];
  /** Judged facets demoted to shown for the tenant (TS24). */
  demoted?: readonly TalkingStyleFacetKey[];
}

const share = (c: StyleCoverage): number => {
  const eligible = styleEligibleConversations(c);
  return eligible > 0 ? c.scored / eligible : 0;
};

/**
 * TS15's ratio guard: either agent's analysed share of their eligible conversations is under
 * `STYLE_MIN_COVERAGE_RATIO` of the other's. Two agents with nothing analysed are not "apart"
 * (each is `too_few` on its own count).
 */
export function styleCoverageApart(a: StyleCoverage, b: StyleCoverage): boolean {
  const sa = share(a);
  const sb = share(b);
  return sa < STYLE_MIN_COVERAGE_RATIO * sb || sb < STYLE_MIN_COVERAGE_RATIO * sa;
}

/** A facet figure's `reportable` and `withheld` under the guards (for `AgencyStyleFacetValue`). `coverage_apart` applies to judged facets only. */
export function styleFacetStatus(
  figure: Pick<StyleFacetFigure, 'value' | 'calls'>,
  options: { judged: boolean; coverage_apart: boolean },
): { reportable: boolean; withheld: AgencyStyleWithheld | null } {
  if (figure.calls <= 0 || figure.value === null) return { reportable: false, withheld: 'none_applicable' };
  if (figure.calls < STYLE_MIN_SCORED_CALLS) return { reportable: false, withheld: 'too_few' };
  if (options.judged && options.coverage_apart) return { reportable: false, withheld: 'coverage_apart' };
  return { reportable: true, withheld: null };
}

const reportable = (f: StyleFacetFigure | undefined): f is StyleFacetFigure & { value: number } =>
  f !== undefined && f.value !== null && f.calls >= STYLE_MIN_SCORED_CALLS;

/** Both agents' facet findings (§7.1). */
export function styleFindings(input: StyleFindingsInput): AgencyStyleFinding[] {
  const demoted = input.demoted ?? [];
  const apart = styleCoverageApart(input.coverage[0], input.coverage[1]);
  const out: Array<AgencyStyleFinding & { order: [number, number, number] }> = [];
  const push = (agentIndex: number, finding: AgencyStyleFinding) => {
    out.push({
      ...finding,
      order: [agentIndex, TALKING_STYLE_FACET_KEYS.indexOf(finding.facet), STYLE_FINDING_CODES.indexOf(finding.code)],
    });
  };

  for (const { facet, cohort } of input.facets) {
    if (!isJudgedStyleFacet(facet, demoted)) continue;
    const def = TALKING_STYLE_FACETS[facet];
    const rated = cohort.filter(reportable);
    const teamJudged = rated.length >= COMPARE_MIN_RATED_COHORT;
    const median = facet === 'longest_stretch' ? cohortPercentiles(rated.map((f) => f.value)).median : null;

    input.picked.forEach((agent, agentIndex) => {
      const fig = cohort.find((f) => f.agent_user_id === agent);
      const calls = fig?.calls ?? 0;
      if (apart || !reportable(fig)) {
        push(agentIndex, { code: 'too_few', agent_user_id: agent, facet, value: calls, baseline: STYLE_MIN_SCORED_CALLS, interval: null, count: calls });
        return;
      }
      const other = cohort.find((f) => f.agent_user_id === input.picked[1 - agentIndex]);
      const base = { agent_user_id: agent, facet, count: fig.calls };

      if (def.unit === 'seconds') {
        const ratio = def.min_ratio as number;
        if (teamJudged && median !== null && median > 0) {
          if (fig.value + GAP_EPSILON >= ratio * median) {
            push(agentIndex, { ...base, code: 'behind_team', value: fig.value, baseline: median, interval: null });
          } else if (fig.value + GAP_EPSILON >= COMPARE_TIME_RATIO_NOT_CLEAR * median) {
            push(agentIndex, { ...base, code: 'not_clear', value: fig.value, baseline: median, interval: null });
          }
        }
        if (reportable(other) && other.value > 0 && fig.value + GAP_EPSILON >= ratio * other.value) {
          push(agentIndex, { ...base, code: 'behind_other', value: fig.value, baseline: other.value, interval: null });
        }
        return;
      }

      // A share facet (`band` is judged on the share inside the band: higher is better).
      const minGap = def.min_gap as number;
      if (teamJudged) {
        const judged = judgeRateAgainstRest({
          agent_user_id: agent,
          cohort: cohort.map((f) => ({ agent_user_id: f.agent_user_id, numerator: f.numerator ?? 0, denominator: f.denominator })),
          better: 'higher',
          min_gap: minGap,
        });
        if (judged !== null && judged.verdict !== 'none') {
          const code = judged.verdict === 'clear_gap' ? 'behind_team' : judged.verdict === 'stands_out' ? 'ahead' : 'not_clear';
          push(agentIndex, { ...base, code, value: judged.value, baseline: judged.baseline, interval: judged.interval });
        }
      }
      if (reportable(other) && fig.numerator !== null && other.numerator !== null) {
        const diff = rateDifferenceInterval(other.numerator, other.denominator, fig.numerator, fig.denominator);
        if (diff !== null && diff.interval[0] > 0 && diff.difference + GAP_EPSILON >= minGap) {
          push(agentIndex, {
            ...base,
            code: 'behind_other',
            value: fig.numerator / fig.denominator,
            baseline: other.numerator / other.denominator,
            interval: [-diff.interval[1], -diff.interval[0]],
          });
        }
      }
    });
  }

  out.sort((x, y) => x.order[0] - y.order[0] || x.order[1] - y.order[1] || x.order[2] - y.order[2]);
  return out.map(({ order: _order, ...finding }) => finding);
}
