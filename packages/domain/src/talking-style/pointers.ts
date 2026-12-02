/**
 * ─── TALKING STYLE — WHAT TO WORK ON, AND WHAT IS WORKING ───────────────────
 *
 * A LEAF module: pure functions over the findings and links, importing only the contract. No I/O.
 * docs/talking-style.md §7.2 (TS14, TS16); its table tests
 * (`test/unit/talking-style/pointers.test.ts`) are mutation-checked.
 *
 * **A facet is a pointer candidate for an agent only when it is `behind_team`.** Being behind the
 * other agent alone (`behind_other`) is never enough: the other agent may simply be exceptional.
 * Candidates are ranked in three tiers, each by its key, then the facet catalog's order:
 *
 * 1. `linked` facets (their link's status), by **plausible lift**: the agent's shortfall from the
 *    team's median × the link's `difference`. A sort key only; never shown, never summed (TS16).
 * 2. outcome-adjacent facets (TS14), by the shortfall alone;
 * 3. the rest (`not_linked`, `not_enough`, no link), by the shortfall: basis `practice`.
 *
 * The **shortfall** on a share facet is the team's median minus the agent's share (the cohort's
 * pooled share when no median is given); on `longest_stretch` (lower is better, in seconds) it is
 * `1 − median / the agent's median`, the share by which the agent's stretch would have to shrink to
 * reach the team's. Never below zero.
 *
 * With verdict `clear` the pointers are the WEAKER agent's: up to `STYLE_POINTERS_MAX` (3) from
 * tiers 1 and 2; "Also worth a look" (`also`) takes up to `STYLE_ALSO_MAX` (2) of what is left from
 * tiers 1 and 3 (a linked facet that did not fit, then the rest). Adjacent facets that did not fit
 * are not repeated (the console's grey line reads them from the findings). With any other verdict
 * nobody is clearly weaker, so the pointers are "Habits worth a look": up to three `behind_team`
 * facets of EITHER agent, all three tiers, ranked tier first, then key, then the page's agent
 * order; and no `also`.
 *
 * **What is working** ({@link stylePointers}'s `strengths`): per agent, up to `STYLE_STRENGTHS_MAX`
 * (2) judged facets where the agent is `ahead`, largest margin first; failing that, facets the
 * agent is reportable on, with no `behind_team`, `behind_other` or `not_clear` finding, at or
 * better than the team's median, largest margin first.
 */
import {
  STYLE_ALSO_MAX,
  STYLE_POINTERS_MAX,
  STYLE_STRENGTHS_MAX,
  TALKING_STYLE_FACETS,
  TALKING_STYLE_FACET_KEYS,
  isJudgedStyleFacet,
  type AgencyCoachingVerdict,
  type AgencyStyleAlso,
  type AgencyStyleFinding,
  type AgencyStyleLink,
  type AgencyStylePointer,
  type StylePointerBasis,
  type TalkingStyleFacetKey,
} from '@magick-agency/contracts/api/agency/coaching';

/** A pointer as the rules pick it; the server adds its `evidence` and `contrast` (§7.4). */
export type StylePointerPick = Omit<AgencyStylePointer, 'evidence' | 'contrast'>;

/** One agent's figure on a facet, for the strengths. */
export interface StylePointerFigure {
  value: number | null;
  reportable: boolean;
}

export interface StylePointersInput {
  verdict: Pick<AgencyCoachingVerdict, 'code' | 'weaker_agent_id'>;
  /** The two agents, in page order. */
  picked: readonly [string, string];
  /** `styleFindings`' answer for the two. */
  findings: readonly AgencyStyleFinding[];
  /** The facets' links (`styleLink`), by facet. */
  links: Readonly<Partial<Record<TalkingStyleFacetKey, Pick<AgencyStyleLink, 'status' | 'difference'>>>>;
  /** The team's median on each facet (`cohort.per_facet[facet].median`). */
  team_median: Readonly<Partial<Record<TalkingStyleFacetKey, number | null>>>;
  /** Each agent's figures, by user id, then facet. */
  figures: Readonly<Record<string, Readonly<Partial<Record<TalkingStyleFacetKey, StylePointerFigure>>>>>;
  /** Judged facets demoted to shown for the tenant (TS24). */
  demoted?: readonly TalkingStyleFacetKey[];
}

export interface StylePointersResult {
  pointers: StylePointerPick[];
  also: AgencyStyleAlso[];
  /** Per agent user id, in the page's order of the two. */
  strengths: Record<string, TalkingStyleFacetKey[]>;
}

interface Candidate {
  agent_user_id: string;
  agentIndex: number;
  facet: TalkingStyleFacetKey;
  basis: StylePointerBasis;
  key: number;
}

const TIER: Record<StylePointerBasis, number> = { linked: 0, adjacent: 1, practice: 2 };

/** How far the agent is short of the team on a facet (module note); never negative. */
export function styleShortfall(facet: TalkingStyleFacetKey, value: number, teamMedian: number): number {
  if (TALKING_STYLE_FACETS[facet].unit === 'seconds') return value > 0 ? Math.max(0, 1 - teamMedian / value) : 0;
  return Math.max(0, teamMedian - value);
}

/** How far the agent is AHEAD of the team on a facet: the shortfall's mirror (negative when behind). */
function margin(facet: TalkingStyleFacetKey, value: number, teamMedian: number): number {
  if (TALKING_STYLE_FACETS[facet].unit === 'seconds') return value > 0 ? teamMedian / value - 1 : 0;
  return value - teamMedian;
}

const byRank = (a: Candidate, b: Candidate) =>
  TIER[a.basis] - TIER[b.basis]
  || b.key - a.key
  || a.agentIndex - b.agentIndex
  || TALKING_STYLE_FACET_KEYS.indexOf(a.facet) - TALKING_STYLE_FACET_KEYS.indexOf(b.facet);

/** The pointers, "Also worth a look" and each agent's strengths (§7.2). */
export function stylePointers(input: StylePointersInput): StylePointersResult {
  const demoted = input.demoted ?? [];

  const candidatesFor = (agent: string, agentIndex: number): Candidate[] => input.findings
    .filter((f) => f.agent_user_id === agent && f.code === 'behind_team' && isJudgedStyleFacet(f.facet, demoted))
    .map((f) => {
      const median = input.team_median[f.facet] ?? f.baseline ?? f.value;
      const shortfall = styleShortfall(f.facet, f.value, median);
      const link = input.links[f.facet];
      if (TALKING_STYLE_FACETS[f.facet].adjacent) return { agent_user_id: agent, agentIndex, facet: f.facet, basis: 'adjacent' as const, key: shortfall };
      if (link?.status === 'linked' && link.difference !== null) {
        return { agent_user_id: agent, agentIndex, facet: f.facet, basis: 'linked' as const, key: shortfall * link.difference };
      }
      return { agent_user_id: agent, agentIndex, facet: f.facet, basis: 'practice' as const, key: shortfall };
    })
    .sort(byRank);

  let chosen: Candidate[];
  let also: AgencyStyleAlso[] = [];
  const weakerIndex = input.picked.indexOf(input.verdict.weaker_agent_id ?? '');
  if (input.verdict.code === 'clear' && weakerIndex >= 0) {
    const ranked = candidatesFor(input.picked[weakerIndex] as string, weakerIndex);
    chosen = ranked.filter((c) => c.basis !== 'practice').slice(0, STYLE_POINTERS_MAX);
    also = ranked
      .filter((c) => !chosen.includes(c) && c.basis !== 'adjacent')
      .slice(0, STYLE_ALSO_MAX)
      .map((c) => ({ agent_user_id: c.agent_user_id, facet: c.facet }));
  } else {
    chosen = input.picked.flatMap((agent, i) => candidatesFor(agent, i)).sort(byRank).slice(0, STYLE_POINTERS_MAX);
  }

  const pointers = chosen.map((c, i) => ({ agent_user_id: c.agent_user_id, facet: c.facet, rank: i + 1, basis: c.basis }));

  const strengths: Record<string, TalkingStyleFacetKey[]> = {};
  for (const agent of input.picked) {
    const mine = input.findings.filter((f) => f.agent_user_id === agent);
    const ahead = mine
      .filter((f) => f.code === 'ahead' && isJudgedStyleFacet(f.facet, demoted))
      .map((f) => ({ facet: f.facet, key: margin(f.facet, f.value, f.baseline ?? f.value) }));
    const flagged = new Set(mine.filter((f) => f.code !== 'ahead').map((f) => f.facet));
    const aheadFacets = new Set(ahead.map((s) => s.facet));
    const atOrAbove = TALKING_STYLE_FACET_KEYS
      .filter((facet) => isJudgedStyleFacet(facet, demoted) && !flagged.has(facet) && !aheadFacets.has(facet))
      .flatMap((facet) => {
        const fig = input.figures[agent]?.[facet];
        const median = input.team_median[facet];
        if (!fig?.reportable || fig.value === null || median === null || median === undefined) return [];
        const m = margin(facet, fig.value, median);
        return m >= 0 ? [{ facet, key: m }] : [];
      });
    const order = (a: { facet: TalkingStyleFacetKey; key: number }, b: { facet: TalkingStyleFacetKey; key: number }) =>
      b.key - a.key || TALKING_STYLE_FACET_KEYS.indexOf(a.facet) - TALKING_STYLE_FACET_KEYS.indexOf(b.facet);
    strengths[agent] = [...ahead.sort(order), ...atOrAbove.sort(order)].slice(0, STYLE_STRENGTHS_MAX).map((s) => s.facet);
  }

  return { pointers, also, strengths };
}
