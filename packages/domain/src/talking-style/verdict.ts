/**
 * ─── TALKING STYLE — WHO IS WEAKER ──────────────────────────────────────────
 *
 * A LEAF module: pure functions over the read's counts, importing only the contract and
 * `agent-compare`. No I/O. docs/talking-style.md §5 (TS10, TS11, D5); its table tests
 * (`test/unit/talking-style/verdict.test.ts`) are mutation-checked.
 *
 * Two agents, `k` conversions of `n` conversations each, on the result the supervisor chose:
 *
 * 1. **Floor.** Both have `n ≥ AGENCY_ROSTER_MIN_RATE_DENOMINATOR` (20) and the campaign has at
 *    least `COMPARE_MIN_RATED_COHORT` (6) agents rated on the result (Compare's guard). Else
 *    `too_few`: nothing is compared.
 * 2. **The gap is real.** `d` = the leading (higher) rate minus the other, with its 95% interval
 *    from `rateDifferenceInterval`. Its LOWER end must lie above zero.
 * 3. **The gap matters.** `d` is at least the result's smallest gap (`min_gap`, 5 points).
 * 4. **The gap is not their call mix** (`standardisedDifference`): weighted to their combined mix,
 *    the gap keeps its sign, stays at least `min_gap`, and its interval's lower end stays above zero.
 * 5. **Verdict.** All four: `clear`, naming the other agent `weaker_agent_id`. A gap of at least
 *    `min_gap` failing step 2: `not_clear` (`could_be_chance`); failing step 4: `not_clear`
 *    (`mix_differs`). A gap under `min_gap`: `level` ("about level") only when its whole interval
 *    lies within `min_gap` either way; otherwise `not_clear`, with `could_be_chance` when the interval
 *    reaches zero and `under_min_gap` when it does not (more than chance, but under the gap worth
 *    naming, and it may reach it: "could be chance" would contradict "Why this?"). §5.3's one-week
 *    example (3.9 points, likely −7.4 to 14.9) is "Not clear yet", and "about level is not claimed
 *    either": a small point gap with a wide interval has not shown the two are level.
 *
 * Every verdict carries `checks`: how each step went (`pass`, `fail`, or `not_reached`: steps 2 and 3
 * after a failed floor, step 4 unless steps 2 and 3 both passed), so "Why this?" shows the rule's own
 * outcome rather than reading it back from the code. Steps 2 and 3 are both judged on the raw gap,
 * whichever decides the code: §5.3's 3.9-point example fails both.
 *
 * Every verdict carries `notes`: `different_hours` when the two agents' shares of calls before
 * 2:00 PM differ by more than `STYLE_DIFFERENT_HOURS_GAP` (§6.3). Shown, not adjusted.
 *
 * {@link styleStanding} gives each agent's standing on the result against the rest of the campaign
 * by Compare's own `clear_gap` and `stands_out` (`compareFindings`), not a second rule.
 */
import { AGENCY_ROSTER_MIN_RATE_DENOMINATOR } from '@magick-agency/contracts/agency/performance';
import { COMPARE_MIN_RATED_COHORT } from '@magick-agency/contracts/api/agency/compare';
import {
  STYLE_DIFFERENT_HOURS_GAP,
  type AgencyCoachingStanding,
  type AgencyCoachingVerdict,
  type StyleCheckOutcome,
  type StyleVerdictNote,
} from '@magick-agency/contracts/api/agency/coaching';
import { GAP_EPSILON, compareFindings, type CompareFindingsMetric } from '../agent-compare/findings';
import { rateDifferenceInterval } from '../agent-compare/wilson';
import { standardisedDifference, type StyleMixCounts } from './standardise';

/** One picked agent's counts on the result. */
export interface StyleVerdictAgent {
  agent_user_id: string;
  /** Conversions on the result: dialler and soft-phone conversations only (D7). */
  numerator: number;
  /** Dialler and soft-phone conversations. */
  denominator: number;
  /** The same conversations and conversions by call-mix band; the bands should sum to the totals. */
  bands: StyleMixCounts;
  /** Share of conversations that started before 2:00 PM local time; null or absent: unknown (no note). */
  before_2pm_share?: number | null;
}

export interface StyleVerdictInput {
  /** The two agents, in page order. */
  agents: readonly [StyleVerdictAgent, StyleVerdictAgent];
  /** Cohort agents rated (reportable) on the result, the two included. */
  agents_rated: number;
  /** The result's smallest gap (`coachingResultDefinition(ref).min_gap`, 0.05). */
  min_gap: number;
}

function notesFor(a: StyleVerdictAgent, b: StyleVerdictAgent): StyleVerdictNote[] {
  const x = a.before_2pm_share;
  const y = b.before_2pm_share;
  if (typeof x !== 'number' || typeof y !== 'number') return [];
  return Math.abs(x - y) > STYLE_DIFFERENT_HOURS_GAP + GAP_EPSILON ? ['different_hours'] : [];
}

/** The verdict of §5.2 for the two agents. */
export function styleVerdict(input: StyleVerdictInput): AgencyCoachingVerdict {
  const [a, b] = input.agents;
  const notes = notesFor(a, b);
  const nothing: AgencyCoachingVerdict = {
    code: 'too_few', reason: null, leading_agent_id: null, weaker_agent_id: null,
    gap: null, interval: null, adjusted_gap: null, adjusted_interval: null, notes,
    checks: { floor: 'fail', chance: 'not_reached', size: 'not_reached', mix: 'not_reached' },
  };

  // 1. The floor and the six-agent guard.
  if (a.denominator < AGENCY_ROSTER_MIN_RATE_DENOMINATOR || b.denominator < AGENCY_ROSTER_MIN_RATE_DENOMINATOR) return nothing;
  if (input.agents_rated < COMPARE_MIN_RATED_COHORT) return nothing;

  // Orient from the leading agent: the gap is never negative.
  const pA = a.numerator / a.denominator;
  const pB = b.numerator / b.denominator;
  const [lead, other] = pA >= pB ? [a, b] : [b, a];
  const raw = rateDifferenceInterval(lead.numerator, lead.denominator, other.numerator, other.denominator);
  if (raw === null) return nothing;
  const minGap = input.min_gap;
  // Steps 2 and 3 are both read off the raw gap once the floor holds; step 4 runs only after both.
  const chance: StyleCheckOutcome = raw.interval[0] > 0 ? 'pass' : 'fail';
  const size: StyleCheckOutcome = raw.difference + GAP_EPSILON >= minGap ? 'pass' : 'fail';
  const base = {
    leading_agent_id: pA === pB ? null : lead.agent_user_id,
    gap: raw.difference,
    interval: raw.interval,
    notes,
  };
  const unmixed = { adjusted_gap: null, adjusted_interval: null, checks: { floor: 'pass', chance, size, mix: 'not_reached' } } as const;

  // 3, then 5: a gap under the smallest gap is "about level" only when its interval says so.
  if (size === 'fail') {
    const withinEitherWay = raw.interval[0] > -minGap && raw.interval[1] < minGap;
    return withinEitherWay
      ? { ...base, ...unmixed, code: 'level', reason: null, weaker_agent_id: null }
      : { ...base, ...unmixed, code: 'not_clear', reason: chance === 'pass' ? 'under_min_gap' : 'could_be_chance', weaker_agent_id: null };
  }

  // 2. The interval must lie wholly above zero.
  if (chance === 'fail') {
    return { ...base, ...unmixed, code: 'not_clear', reason: 'could_be_chance', weaker_agent_id: null };
  }

  // 4. Weighted to the same mix, the gap must keep its sign, its size and its clearance of zero.
  const adjusted = standardisedDifference(lead.bands, other.bands);
  const adjustedFields = { adjusted_gap: adjusted?.difference ?? null, adjusted_interval: adjusted?.interval ?? null };
  const holds = adjusted !== null && adjusted.difference + GAP_EPSILON >= minGap && adjusted.interval[0] > 0;
  const checks = { floor: 'pass', chance, size, mix: holds ? 'pass' : 'fail' } as const;
  if (!holds) return { ...base, ...adjustedFields, checks, code: 'not_clear', reason: 'mix_differs', weaker_agent_id: null };

  return { ...base, ...adjustedFields, checks, code: 'clear', reason: null, weaker_agent_id: other.agent_user_id };
}

/**
 * One agent's standing on the result against the rest of the campaign (§5.2, the page's "Rohit is
 * also below the rest of the team"): Compare's `clear_gap` is `below`, its `stands_out` `above`,
 * anything else `no_clear_gap`. `metric` is the result as Compare resolves it, with EVERY cohort
 * agent's figure (dialler and soft phone only, D7); Compare's floors and six-agent guard apply.
 */
export function styleStanding(metric: CompareFindingsMetric, agentUserId: string): AgencyCoachingStanding {
  const { findings } = compareFindings({ metrics: [metric], picked: [agentUserId], max: Number.POSITIVE_INFINITY });
  if (findings.some((f) => f.code === 'clear_gap')) return 'below';
  if (findings.some((f) => f.code === 'stands_out')) return 'above';
  return 'no_clear_gap';
}
