/**
 * The Coaching page's answer from the read's figures (docs/talking-style.md §5–§7; the wire is
 * `AgencyCoachingResponse`). Pure: the read (`./read.ts`) gathers every cohort agent's counts, and
 * this file turns them into values, the cohort's bands, the verdict, the links, the findings and the
 * pointers through the shared rules, never a second implementation of them:
 *
 *  - the result: Compare's own figures (`metricCounts`, `impossibleFigure`, `compareValue`,
 *    `compareCohortMetric`) over Compare's sources with the inbound calls left out and the soft-phone
 *    conversations in, on every result (D7, {@link withSoftPhone});
 *  - the standing and the verdict: `styleStanding`, `styleVerdict` (`@magick-agency/domain/talking-style`);
 *  - the facets: `wilsonInterval`, `cohortPercentiles`, `styleFacetStatus`, `styleCoverageApart`;
 *  - the links, findings and pointers: `styleLink`, `styleFindings`, `stylePointers`.
 *
 * {@link planCoaching} is everything but the evidence calls (they need SQL: `./evidence.ts`);
 * {@link coachingAnswer} adds them.
 */
import {
  STYLE_MEASURE_VERSION,
  STYLE_RUBRIC_VERSION,
  TALKING_STYLE_FACETS,
  TALKING_STYLE_FACET_KEYS,
  coachingResultDefinition,
  isJudgedStyleFacet,
  type AgencyCoachingAgent,
  type AgencyCoachingAlike,
  type AgencyCoachingCohort,
  type AgencyCoachingCoverage,
  type AgencyCoachingResponse,
  type AgencyCoachingResultRef,
  type AgencyStyleCohortFacet,
  type AgencyStyleFacetValue,
  type AgencyStyleLink,
  type AgencyStylePointer,
  type StyleMixBand,
  type TalkingStyleFacetKey,
} from '@magick-agency/contracts/api/agency/coaching';
import type { AgencyCompareMetricInfo, AgencyCompareValue } from '@magick-agency/contracts/api/agency/compare';
import { cohortPercentiles, compareCohortMetric, compareValue, judgeRateAgainstRest, wilsonInterval } from '@magick-agency/domain/agent-compare';
import {
  styleCoverageApart,
  styleFacetStatus,
  styleFindings,
  styleLink,
  stylePointers,
  styleStanding,
  styleTalkShareBandOf,
  styleVerdict,
  type StyleFacetFigure,
  type StyleLinkAgentArms,
  type StyleLinkBand,
  type StyleMixCounts,
  type StylePointerPick,
} from '@magick-agency/domain/talking-style';
import type {
  CoachingResultSource,
  StyleAgentCounts,
  StyleCoverageRow,
  StyleFacetCounts,
  StyleLinkRow,
  StyleMixRow,
  StylePaceRow,
  StyleSoftPhoneOutcomeRow,
} from '../../db/repositories/agency.repository.js';
import { impossibleFigure, metricCounts, type CompareAgentSources } from '../compare/assemble.js';

/** Everything the snapshot holds for one cohort agent. */
export interface CoachingCohortAgent {
  agent_user_id: string;
  /** Compare's sources for the result (the promises without inbound calls, D7). */
  sources: CompareAgentSources;
}

/** One read of a campaign's window for one result: shared by every pair of agents picked from it (§10.5). */
export interface CoachingSnapshot {
  asOf: Date;
  result: AgencyCompareMetricInfo;
  cohort: CoachingCohortAgent[];
  names: ReadonlyMap<string, string | null>;
  style: StyleAgentCounts[];
  pace: StylePaceRow[];
  links: StyleLinkRow[];
  band: { low: number; high: number } | null;
  /** The cohort median of reportable agents' longest-stretch medians: the arms' and the evidence's line. */
  stretchMedian: number | null;
  coverage: StyleCoverageRow[];
  cappedDays: number;
  mix: StyleMixRow[];
  demoted: TalkingStyleFacetKey[];
}

/** Everything but the evidence: what a plan records, and what the evidence is read for. */
export interface CoachingPlanned {
  response: Omit<AgencyCoachingResponse, 'pointers' | 'excerpts_available'>;
  pointers: StylePointerPick[];
  /** Per facet, the cohort agents `ahead` on it by Compare's rule (the contrast call's fallback, §7.4). */
  ahead: Partial<Record<TalkingStyleFacetKey, string[]>>;
}

const JUDGED_FACETS = TALKING_STYLE_FACET_KEYS.filter((k) => TALKING_STYLE_FACETS[k].kind === 'judged');

const EMPTY_COUNTS: StyleFacetCounts = {
  scored: 0, timed: 0, opening_n: 0, opening_k: 0, right_party_n: 0, right_party_k: 0,
  open_question_early_n: 0, open_question_early_k: 0, acknowledged_n: 0, acknowledged_k: 0,
  empathy_n: 0, empathy_k: 0, objection_calls: 0, objections_raised: 0, objections_answered: 0,
  language_match_n: 0, language_match_k: 0, commitment_asked_n: 0, commitment_asked_k: 0,
  next_step_confirmed_n: 0, next_step_confirmed_k: 0, stretch_n: 0, stretch_median: null,
  pauses_n: 0, pauses_sum: 0, share_n: 0, share_median: null, inband_k: 0, mood_n: 0, mood_calmer: 0,
};

const ratio = (k: number, n: number): number | null => (n > 0 ? k / n : null);

/** One agent's raw figure on one facet from its counts (§4.2; the unit of the catalog). */
export function facetFigure(
  facet: TalkingStyleFacetKey,
  c: StyleFacetCounts,
  extra: { inband: number; pace: { median: number; calls: number } | null },
): { value: number | null; numerator: number | null; denominator: number; calls: number; median: number | null } {
  const share = (k: number, n: number) => ({ value: ratio(k, n), numerator: k, denominator: n, calls: n, median: null });
  switch (facet) {
    case 'opening_complete': return share(c.opening_k, c.opening_n);
    case 'right_party': return share(c.right_party_k, c.right_party_n);
    case 'open_question_early': return share(c.open_question_early_k, c.open_question_early_n);
    case 'acknowledged': return share(c.acknowledged_k, c.acknowledged_n);
    case 'empathy_shown': return share(c.empathy_k, c.empathy_n);
    case 'language_match': return share(c.language_match_k, c.language_match_n);
    case 'commitment_asked': return share(c.commitment_asked_k, c.commitment_asked_n);
    case 'next_step_confirmed': return share(c.next_step_confirmed_k, c.next_step_confirmed_n);
    case 'objections_answered':
      return { value: ratio(c.objections_answered, c.objections_raised), numerator: c.objections_answered, denominator: c.objections_raised, calls: c.objection_calls, median: null };
    case 'talk_share':
      return { value: ratio(extra.inband, c.share_n), numerator: extra.inband, denominator: c.share_n, calls: c.share_n, median: c.share_median };
    case 'longest_stretch':
      return { value: c.stretch_n > 0 ? c.stretch_median : null, numerator: null, denominator: c.stretch_n, calls: c.stretch_n, median: null };
    case 'pace_wpm':
      return extra.pace === null
        ? { value: null, numerator: null, denominator: 0, calls: 0, median: null }
        : { value: extra.pace.median, numerator: null, denominator: extra.pace.calls, calls: extra.pace.calls, median: null };
    case 'long_pauses':
      return { value: ratio(c.pauses_sum, c.pauses_n), numerator: c.pauses_sum, denominator: c.pauses_n, calls: c.pauses_n, median: null };
    case 'mood_shift': return share(c.mood_calmer, c.mood_n);
  }
}

/** The facet value on the wire, with its interval and its guards. */
export function facetValue(
  facet: TalkingStyleFacetKey,
  fig: ReturnType<typeof facetFigure>,
  guards: { demoted: readonly TalkingStyleFacetKey[]; coverageApart: boolean },
): AgencyStyleFacetValue {
  const status = styleFacetStatus(fig, { judged: isJudgedStyleFacet(facet, guards.demoted), coverage_apart: guards.coverageApart });
  const interval = TALKING_STYLE_FACETS[facet].unit === 'share' && fig.numerator !== null ? wilsonInterval(fig.numerator, fig.denominator) : null;
  return { ...fig, interval, reportable: status.reportable, withheld: status.withheld };
}

/** The language most timed calls of the cohort were read in: pace is compared within one language only (TS33). */
function paceLanguage(pace: readonly StylePaceRow[]): string | null | undefined {
  const byLanguage = new Map<string | null, number>();
  for (const r of pace) byLanguage.set(r.language, (byLanguage.get(r.language) ?? 0) + r.calls);
  let best: { language: string | null; calls: number } | undefined;
  for (const [language, calls] of byLanguage) {
    if (best === undefined || calls > best.calls || (calls === best.calls && String(language) < String(best.language))) best = { language, calls };
  }
  return best?.language;
}

/** Each agent's in-band calls, summed over talk-length bands. */
function inbandByAgent(links: readonly StyleLinkRow[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of links) out.set(r.agent_user_id, (out.get(r.agent_user_id) ?? 0) + r.inband);
  return out;
}

/** Every cohort agent's raw figure on every facet (the two picked included). */
/** A cohort agent's figure on a facet, with `talk_share`'s median beside it. */
export type CohortFacetFigure = StyleFacetFigure & { median: number | null };

export function cohortFigures(snap: Pick<CoachingSnapshot, 'cohort' | 'style' | 'pace' | 'links'>): Map<TalkingStyleFacetKey, CohortFacetFigure[]> {
  const counts = new Map(snap.style.map((s) => [s.agent_user_id, s]));
  const inband = inbandByAgent(snap.links);
  const language = paceLanguage(snap.pace);
  const pace = new Map(snap.pace.filter((p) => p.language === language).map((p) => [p.agent_user_id, { median: p.median, calls: p.calls }]));
  const out = new Map<TalkingStyleFacetKey, CohortFacetFigure[]>();
  for (const facet of TALKING_STYLE_FACET_KEYS) {
    out.set(facet, snap.cohort.map(({ agent_user_id }) => ({
      agent_user_id,
      ...facetFigure(facet, counts.get(agent_user_id) ?? EMPTY_COUNTS, { inband: inband.get(agent_user_id) ?? 0, pace: pace.get(agent_user_id) ?? null }),
    })));
  }
  return out;
}

/** The cohort's band on a facet: percentiles over agents reportable on it (the floor of 40), pooled over everyone. */
export function cohortFacet(facet: TalkingStyleFacetKey, figures: readonly StyleFacetFigure[]): AgencyStyleCohortFacet {
  const rated = figures.filter((f) => f.value !== null && styleFacetStatus(f, { judged: false, coverage_apart: false }).reportable).map((f) => f.value as number);
  const share = TALKING_STYLE_FACETS[facet].unit === 'share';
  const num = figures.reduce((s, f) => s + (f.numerator ?? 0), 0);
  const den = figures.reduce((s, f) => s + f.denominator, 0);
  return { ...cohortPercentiles(rated), pooled: share && den > 0 ? num / den : null, agents_rated: rated.length };
}

/**
 * The cohort median the longest-stretch arms and evidence are cut at (findings' own median): give it
 * the cohort's agents only, as `cohortFigures` does the findings, or the two disagree.
 */
export function stretchMedianOf(style: readonly StyleAgentCounts[]): number | null {
  const figures = style.map((c) => ({ agent_user_id: c.agent_user_id, ...facetFigure('longest_stretch', c, { inband: 0, pace: null }) }));
  return cohortFacet('longest_stretch', figures).median;
}

/** The talk-share band from the converting calls' percentiles (§6.2). */
export const bandOf = styleTalkShareBandOf;

/**
 * Compare's sources for one cohort agent with their soft-phone conversations added (D7, TS13): the
 * page's result counts dialler AND soft-phone conversations, never inbound, on every result.
 * Promises already do (Compare's promise statement without inbound, `other_conversations`); for
 * success the soft-phone conversations and successes join the roster's `connected` and `successes`;
 * for an outcome set they join the rollup's conversations by code. So this page's success and
 * outcome-set figures can differ from Compare's (dialler only), and the page says so.
 */
export function withSoftPhone(
  sources: CompareAgentSources,
  softPhone: readonly StyleSoftPhoneOutcomeRow[],
  kind: CoachingResultSource['kind'],
): CompareAgentSources {
  if (kind === 'promises' || softPhone.length === 0) return sources;
  if (kind === 'success') {
    const conversations = softPhone.reduce((n, r) => n + r.conversations, 0);
    const successes = softPhone.reduce((n, r) => n + r.successes, 0);
    return { ...sources, roster: { ...sources.roster, connected: sources.roster.connected + conversations, successes: sources.roster.successes + successes } };
  }
  const rollup = new Map(sources.rollup ?? []);
  for (const r of softPhone) rollup.set(r.disposition_code, (rollup.get(r.disposition_code) ?? 0) + r.conversations);
  return { ...sources, rollup };
}

/** A cohort agent's conversion on the result, as Compare figures it, withheld when its counts cannot both be right. */
function conversionOf(metric: AgencyCompareMetricInfo, a: CompareAgentSources): AgencyCompareValue {
  const counts = metricCounts(metric, a);
  const value = compareValue(metric, counts.numerator, counts.denominator);
  return impossibleFigure(metric, a, counts) ? { ...value, value: null, reportable: false, interval: null, withheld: 'counts_disagree' } : value;
}

const ZERO_COVERAGE = { scored: 0, older_version: 0, too_short: 0, capped: 0, not_sampled: 0, unreadable: 0, queued: 0 };

/** Everything but the evidence, for the two picked agents (module note). Null when a pick is not in the cohort. */
export function planCoaching(
  snap: CoachingSnapshot,
  q: { campaignId: string; from: string; to: string; timezone: string; picked: readonly [string, string] },
): CoachingPlanned | null {
  const ids = new Set(snap.cohort.map((a) => a.agent_user_id));
  if (!q.picked.every((id) => ids.has(id))) return null;
  const metric = snap.result;
  const def = coachingResultDefinition(metric.ref as AgencyCoachingResultRef);

  // The result: every cohort agent's value, the band and pooled over those whose counts agree.
  const values = new Map(snap.cohort.map((a) => [a.agent_user_id, conversionOf(metric, a.sources)]));
  const counted = snap.cohort.filter((a) => values.get(a.agent_user_id)!.withheld !== 'counts_disagree');
  const resultCohort = compareCohortMetric(metric.definition, counted.map((a) => values.get(a.agent_user_id)!));
  const findingsMetric = { metric, cohort: counted.map((a) => ({ agent_user_id: a.agent_user_id, ...values.get(a.agent_user_id)! })) };

  // The mix bands, "How alike" and the coverage, per agent.
  const mixBy = new Map<string, StyleMixRow[]>();
  for (const r of snap.mix) mixBy.set(r.agent_user_id, [...(mixBy.get(r.agent_user_id) ?? []), r]);
  // Soft-phone calls are the mix's fourth band on every result (D7): the headline counts them too.
  const bandsOf = (agent: string): StyleMixCounts => {
    const out: Partial<Record<StyleMixBand, { numerator: number; denominator: number }>> = {};
    for (const r of mixBy.get(agent) ?? []) out[r.band] = { numerator: r.conversions, denominator: r.conversations };
    return out;
  };
  const conversationsOf = (agent: string) => (mixBy.get(agent) ?? []).reduce((s, r) => s + r.conversations, 0);
  const alikeOf = (agent: string): AgencyCoachingAlike => {
    const rows = mixBy.get(agent) ?? [];
    const total = rows.reduce((s, r) => s + r.conversations, 0);
    const first = rows.filter((r) => r.band === 'first_dial').reduce((s, r) => s + r.conversations, 0);
    return {
      first_dial_share: ratio(first, total),
      before_2pm_share: ratio(rows.reduce((s, r) => s + r.before_2pm, 0), total),
      avg_call_seconds: ratio(rows.reduce((s, r) => s + r.talk_seconds, 0), total),
      soft_phone_share: ratio(rows.filter((r) => r.band === 'soft_phone').reduce((s, r) => s + r.conversations, 0), total),
    };
  };
  const coverageRows = new Map(snap.coverage.map((c) => [c.agent_user_id, c]));
  const coverageOf = (agent: string): AgencyCoachingCoverage => {
    const { agent_user_id: _a, ...c } = coverageRows.get(agent) ?? { agent_user_id: agent, ...ZERO_COVERAGE };
    return { conversations: conversationsOf(agent), ...c };
  };

  const [a, b] = q.picked;
  const coverage = [coverageOf(a), coverageOf(b)] as const;
  const coverageApart = styleCoverageApart(coverage[0], coverage[1]);
  const alike = [alikeOf(a), alikeOf(b)] as const;

  const verdict = styleVerdict({
    agents: [
      { agent_user_id: a, numerator: values.get(a)!.numerator, denominator: values.get(a)!.denominator ?? 0, bands: bandsOf(a), before_2pm_share: alike[0].before_2pm_share },
      { agent_user_id: b, numerator: values.get(b)!.numerator, denominator: values.get(b)!.denominator ?? 0, bands: bandsOf(b), before_2pm_share: alike[1].before_2pm_share },
    ],
    agents_rated: resultCohort.agents_rated,
    min_gap: def.min_gap ?? 0.05,
  });

  // The facets.
  const figures = cohortFigures(snap);
  const perFacet = Object.fromEntries(TALKING_STYLE_FACET_KEYS.map((f) => [f, cohortFacet(f, figures.get(f)!)])) as Record<TalkingStyleFacetKey, AgencyStyleCohortFacet>;
  const facetsOf = (agent: string) => Object.fromEntries(TALKING_STYLE_FACET_KEYS.map((f) => {
    const fig = figures.get(f)!.find((x) => x.agent_user_id === agent)!;
    return [f, facetValue(f, fig, { demoted: snap.demoted, coverageApart })];
  })) as Record<TalkingStyleFacetKey, AgencyStyleFacetValue>;
  const facetValues = { [a]: facetsOf(a), [b]: facetsOf(b) };

  // The links (§6.1): campaign arms by talk band, each agent's over every band.
  const links: Partial<Record<TalkingStyleFacetKey, AgencyStyleLink>> = {};
  for (const facet of JUDGED_FACETS) {
    const byBand = new Map<number, StyleLinkBand>();
    const byAgent = new Map<string, StyleLinkAgentArms>();
    for (const r of snap.links) {
      const arms = r.arms[facet];
      if (!arms) continue;
      const band = byBand.get(r.talk_band) ?? { with: { numerator: 0, denominator: 0 }, without: { numerator: 0, denominator: 0 } };
      byBand.set(r.talk_band, addArms(band, arms));
      const agent = byAgent.get(r.agent_user_id) ?? { agent_user_id: r.agent_user_id, with: { numerator: 0, denominator: 0 }, without: { numerator: 0, denominator: 0 } };
      byAgent.set(r.agent_user_id, { agent_user_id: agent.agent_user_id, ...addArms(agent, arms) });
    }
    links[facet] = styleLink({ facet, bands: [...byBand.entries()].sort((x, y) => x[0] - y[0]).map(([, v]) => v), agents: [...byAgent.values()] });
  }

  const findings = styleFindings({
    facets: JUDGED_FACETS.map((facet) => ({ facet, cohort: figures.get(facet)! })),
    picked: [a, b],
    coverage: [coverage[0], coverage[1]],
    demoted: snap.demoted,
  });

  const picks = stylePointers({
    verdict,
    picked: [a, b],
    findings,
    links,
    team_median: Object.fromEntries(TALKING_STYLE_FACET_KEYS.map((f) => [f, perFacet[f].median])),
    figures: Object.fromEntries([a, b].map((agent) => [agent, Object.fromEntries(TALKING_STYLE_FACET_KEYS.map((f) => {
      const v = facetValues[agent]![f];
      return [f, { value: v.value, reportable: v.reportable }];
    }))])),
    demoted: snap.demoted,
  });

  // Who is `ahead` on each share facet among the cohort (Compare's stands_out): the contrast's fallback.
  const ahead: Partial<Record<TalkingStyleFacetKey, string[]>> = {};
  for (const facet of JUDGED_FACETS) {
    const d = TALKING_STYLE_FACETS[facet];
    if (d.unit !== 'share' || d.min_gap === null) continue;
    const cohort = figures.get(facet)!.filter((f) => f.value !== null).map((f) => ({ agent_user_id: f.agent_user_id, numerator: f.numerator ?? 0, denominator: f.denominator }));
    ahead[facet] = figures.get(facet)!
      .filter((f) => styleFacetStatus(f, { judged: false, coverage_apart: false }).reportable)
      .filter((f) => judgeRateAgainstRest({ agent_user_id: f.agent_user_id, cohort, better: 'higher', min_gap: d.min_gap as number })?.verdict === 'stands_out')
      .map((f) => f.agent_user_id);
  }

  const agentColumn = (agent: string, i: 0 | 1): AgencyCoachingAgent => ({
    agent_user_id: agent,
    agent_name: snap.names.get(agent) ?? null,
    conversion: values.get(agent)!,
    vs_team: styleStanding(findingsMetric, agent),
    coverage: coverage[i],
    alike: alike[i],
    facets: facetValues[agent]!,
    strengths: picks.strengths[agent] ?? [],
  });

  const totals = snap.coverage.filter((c) => ids.has(c.agent_user_id)).reduce((t, c) => ({ scored: t.scored + c.scored, older_version: t.older_version + c.older_version, capped: t.capped + c.capped }), { scored: 0, older_version: 0, capped: 0 });
  const cohort: AgencyCoachingCohort = {
    agents: snap.cohort.length,
    result: resultCohort,
    per_facet: perFacet,
    talk_share_band: snap.band,
    coverage: {
      conversations: snap.cohort.reduce((s, x) => s + conversationsOf(x.agent_user_id), 0),
      ...totals,
      capped_days: snap.cappedDays,
    },
  };

  return {
    response: {
      campaign_id: q.campaignId,
      from: q.from,
      to: q.to,
      timezone: q.timezone,
      as_of: snap.asOf.toISOString(),
      result: metric,
      rubric_version: STYLE_RUBRIC_VERSION,
      measure_version: STYLE_MEASURE_VERSION,
      demoted: [...snap.demoted],
      agents: [agentColumn(a, 0), agentColumn(b, 1)],
      verdict,
      cohort,
      links,
      findings,
      also: picks.also,
    },
    pointers: picks.pointers,
    ahead,
  };
}

function addArms<T extends StyleLinkBand>(into: T, arms: { with: number; with_converted: number; without: number; without_converted: number }): StyleLinkBand {
  return {
    with: { numerator: into.with.numerator + arms.with_converted, denominator: into.with.denominator + arms.with },
    without: { numerator: into.without.numerator + arms.without_converted, denominator: into.without.denominator + arms.without },
  };
}

/** The answer: the plan with its pointers' evidence calls. */
export function coachingAnswer(planned: CoachingPlanned, pointers: AgencyStylePointer[]): AgencyCoachingResponse {
  return { ...planned.response, pointers, excerpts_available: true };
}

/**
 * The answer for an account whose `analyze_calls` is off: every evidence and contrast call's excerpt
 * withheld (null), as the call page withholds the transcript, and `excerpts_available` false. The
 * figures, the moments and the calls themselves stay.
 */
export function withoutExcerpts(response: AgencyCoachingResponse): AgencyCoachingResponse {
  return {
    ...response,
    excerpts_available: false,
    pointers: response.pointers.map((p) => ({
      ...p,
      evidence: p.evidence.map((e) => ({ ...e, excerpt: null })),
      contrast: p.contrast === null ? null : { ...p.contrast, excerpt: null },
    })),
  };
}
