import type { AgencyPredictiveStats, AgencyStall } from '../../types/agency-campaign';
import type { AgencyPredictiveHoldReason, AgencyPredictiveOneToOneReason } from '@magick-agency/contracts/agency';
import { formatCount, pct, plural } from '../format/number';

/**
 * A predictive campaign's engine in words (docs/predictive.md PD9, PD10; docs/insights.md
 * "Predictive dialling"): the 1:1 line of the health strip, Live floor's campaign card and the
 * Health tab's Predictive dialling panel. One place, so the three say the same thing.
 */

/** The reasons said in the same words on the setup screens and the campaign's health. */
export type PredictiveReasonWithClause = 'flag_off' | 'media_workers' | 'carrier_not_capable';

/**
 * Why predictive dialling cannot run, one clause per reason, in the one wording every screen uses:
 * the health strip, Live floor's card and Health's panel after "Dialling 1:1: ", and, as a sentence
 * (`predictiveReasonSentence`), the disabled Predictive card and the setup's 1:1 line
 * (`utils/agency/dialling.ts`). Plain words: no "machines" (answering machines are something else
 * on the same screen) and no vendor.
 */
export const PREDICTIVE_REASON_CLAUSE: Readonly<Record<PredictiveReasonWithClause, string>> = {
  flag_off: 'predictive dialling is not turned on for this account',
  media_workers: 'this service cannot dial predictively yet',
  carrier_not_capable: 'this campaign’s carrier account cannot stop a call while it rings',
};

/**
 * What to do about a carrier account that cannot ring first, said after the carrier's sentence
 * where the campaign is set up (the disabled Predictive card and the setup's 1:1 line, CS29, CS43):
 * "This campaign’s carrier account cannot stop a call while it rings. Choose another carrier
 * account on Name & number."
 */
export const PREDICTIVE_CARRIER_ACTION = 'Choose another carrier account on Name & number.';

/** A reason's clause as a sentence of its own: "This service cannot dial predictively yet." */
export function predictiveReasonSentence(reason: PredictiveReasonWithClause): string {
  const clause = PREDICTIVE_REASON_CLAUSE[reason];
  return `${clause.charAt(0).toUpperCase()}${clause.slice(1)}.`;
}

/** Why it dials 1:1, after "Dialling 1:1: " (PD10). */
export function oneToOneReasonText(
  reason: AgencyPredictiveOneToOneReason,
  agents?: { onCampaign?: number; minimum?: number },
): string {
  switch (reason) {
    case 'flag_off':
    case 'media_workers':
    case 'carrier_not_capable':
      return PREDICTIVE_REASON_CLAUSE[reason];
    case 'agents_below_minimum': {
      const on = agents?.onCampaign;
      const min = agents?.minimum;
      // Both numbers, or neither (an older server sends no evidence on the stall).
      if (typeof on === 'number' && typeof min === 'number') {
        return `${plural(on, 'agent')} on the campaign, predictive needs ${formatCount(min)}`;
      }
      return 'fewer agents are on the campaign than its minimum';
    }
    default:
      return 'predictive dialling cannot run now';
  }
}

/** {@link oneToOneReasonText} with the agents the stats' `predictive` block carries. */
function predictiveOneToOneText(reason: AgencyPredictiveOneToOneReason, predictive: AgencyPredictiveStats): string {
  return oneToOneReasonText(reason, { onCampaign: predictive.agents_on_campaign, minimum: predictive.min_agents });
}

/** "Dialling 1:1: …" for a 1:1 stall, with the agents it carries. */
export function oneToOneHeadline(stall: Extract<AgencyStall, { code: 'predictive_one_to_one' }>): string {
  return `Dialling 1:1: ${oneToOneReasonText(stall.reason, {
    onCampaign: stall.agents_on_campaign,
    minimum: stall.min_agents,
  })}.`;
}

/**
 * What to do about it. Only a campaign short of agents goes back to predictive on its own; the
 * others wait on a change someone has to make.
 */
export const ONE_TO_ONE_ADVICE: Record<AgencyPredictiveOneToOneReason, string> = {
  flag_off: 'Ask support to turn predictive dialling back on for this account, or switch it to Power.',
  media_workers: 'Ask support: this service needs a change before it can dial predictively.',
  carrier_not_capable: 'Pause it and choose another carrier account on Name & number, or switch it to Power.',
  agents_below_minimum: 'It goes back to predictive on its own once enough agents join.',
};

/**
 * Why the brake itself holds the campaign back (PD8), as a line of its own under the ratio: the
 * day's rule holds it at 1:1 until today's abandoned rate is back under the target; the burst rule
 * halved it for the minute. Said only while no 1:1 reason outside the brake is (that one explains
 * the 1:1 first). Null when nothing holds it.
 */
export function holdReasonText(
  reason: AgencyPredictiveHoldReason | null | undefined,
  targetPct: number,
): string | null {
  switch (reason) {
    case 'day_over_target':
      return `Holding at 1:1: today’s abandoned rate is above the ${pct(targetPct, 2)} target. It climbs again once the rate is back under.`;
    case 'burst':
      return 'Holding back: more than half of the last minute’s answers found nobody free.';
    default:
      return null;
  }
}

/** {@link holdReasonText} for a stats block, unless a 1:1 reason outside the brake is said first. */
export function predictiveHoldText(predictive: AgencyPredictiveStats): string | null {
  if (predictive.one_to_one_reason) return null;
  return holdReasonText(predictive.hold_reason, predictive.target_abandoned_pct);
}

/**
 * How the campaign's figures count a ring cancelled as surplus. Today a cancelled ring is a placed
 * dial: in the campaign's dials and its connect rate's denominator (docs/predictive.md PR21). Manas
 * may rule them out of both; then this one line changes, and every place that shows the figure
 * says so.
 */
export const RINGS_CANCELLED_COUNTING = 'Counted in the campaign’s dials and connect rate.';

/**
 * How a "No agent free" abandon is counted. True whatever is ruled on whether it uses one of the
 * customer's attempts (PR23, open): it is an abandoned call (PD7).
 */
export const NO_AGENT_COUNTING = 'Counted as abandoned calls.';

/** A ratio as the brake keeps it (two decimals at most): "1.6", "2", "1.25". */
export function ratioText(ratio: number): string {
  return String(Number(ratio.toFixed(2)));
}

/** A wait in milliseconds: "850 ms" under a second, "1.2 s" from one. */
export function waitText(ms: number): string {
  if (Math.round(ms) < 1000) return `${Math.round(ms)} ms`;
  return `${Number((ms / 1000).toFixed(1))} s`;
}

/**
 * Live floor's line for a predictive campaign's card: the brake now, or why it dials 1:1. Null for
 * a power campaign, and for the 1:1 reason when the card's stall line already says it.
 */
export function predictiveCardLine(
  predictive: AgencyPredictiveStats | null | undefined,
  stall: AgencyStall | null | undefined,
): string | null {
  if (!predictive) return null;
  const reason = predictive.one_to_one_reason;
  if (reason) {
    if (stall?.code === 'predictive_one_to_one') return null;
    return `Predictive, dialling 1:1: ${predictiveOneToOneText(reason, predictive)}`;
  }
  if (predictive.ratio === null) return 'Predictive';
  const line = `Predictive · ${ratioText(predictive.ratio)} calls per free agent (most ${ratioText(predictive.ceiling)})`;
  const hold = predictiveHoldText(predictive);
  return hold ? `${line}. ${hold}` : line;
}

/** One figure of the panel. */
export interface PredictiveFigure {
  value: string;
  sub: string;
  withheld: boolean;
}

/** The Predictive dialling panel's figures, from the stats' `predictive` block and the guardrail's. */
export interface PredictivePanelFigures {
  ratio: PredictiveFigure;
  /**
   * Why the brake itself holds the ratio back now (`holdReasonText`), said under the ratio; null
   * when nothing holds it or a 1:1 reason outside the brake is said instead.
   */
  hold: string | null;
  /**
   * Today's abandoned rate against the target; `ratePct` drawn on the meter when judged (amber
   * over the target, the meter's `target` tone, never the pause limit's red).
   */
  abandoned: PredictiveFigure & { ratePct: number | undefined; targetPct: number };
  /** The pause limit and its own window, the rolling 24 hours. */
  pauseLimit: string;
  noAgent: PredictiveFigure;
  ringsCancelled: PredictiveFigure;
  pooledDials: PredictiveFigure;
  wait: PredictiveFigure;
  /** "today from midnight (Asia/Kolkata)", or null when today's figures did not load. */
  dayNote: string | null;
}

const NOT_LOADED: PredictiveFigure = { value: '—', sub: 'Could not load today’s figures. They refresh on their own.', withheld: true };

export function predictivePanelFigures(
  predictive: AgencyPredictiveStats,
  guardrail: { ceilingPct: number; rate24hPct: number | null | undefined },
  campaignStatus: string,
): PredictivePanelFigures {
  const today = predictive.today;
  const ratio: PredictiveFigure = (() => {
    if (campaignStatus !== 'running') {
      return { value: '—', sub: `Not dialling now. Most ${ratioText(predictive.ceiling)} calls per free agent.`, withheld: true };
    }
    if (predictive.one_to_one_reason) {
      return {
        value: '1',
        sub: `Dialling 1:1: ${predictiveOneToOneText(predictive.one_to_one_reason, predictive)}.`,
        withheld: false,
      };
    }
    if (predictive.ratio === null) {
      return { value: '—', sub: 'Not known on this server just now. Refresh in a moment.', withheld: true };
    }
    return {
      value: ratioText(predictive.ratio),
      sub: `Most ${ratioText(predictive.ceiling)}. It adjusts itself every 15 seconds.`,
      withheld: false,
    };
  })();

  const target = predictive.target_abandoned_pct;
  const hold = campaignStatus === 'running' ? predictiveHoldText(predictive) : null;
  const pauseLimit = guardrail.rate24hPct === null || guardrail.rate24hPct === undefined
    ? `Pause limit ${pct(guardrail.ceilingPct, 2)}, judged over the last 24 hours, not today.`
    : `Pause limit ${pct(guardrail.ceilingPct, 2)}, judged over the last 24 hours (now ${pct(guardrail.rate24hPct)}), not today.`;

  if (!today) {
    return {
      ratio,
      hold,
      abandoned: { ...NOT_LOADED, ratePct: undefined, targetPct: target },
      pauseLimit,
      noAgent: NOT_LOADED,
      ringsCancelled: NOT_LOADED,
      pooledDials: NOT_LOADED,
      wait: NOT_LOADED,
      dayNote: null,
    };
  }

  const judged = today.abandoned_pct !== null;
  const abandoned = judged
    ? {
      value: pct(today.abandoned_pct!),
      sub: `${formatCount(today.abandoned)} of ${formatCount(today.answered)} answered calls today.`,
      withheld: false,
      ratePct: today.abandoned_pct!,
      targetPct: target,
    }
    : {
      value: 'Not judged yet',
      sub: `Not judged until ${formatCount(today.judged_from_answered)} answered calls: ${formatCount(today.answered)} so far, ${formatCount(today.abandoned)} abandoned.`,
      withheld: true,
      ratePct: undefined,
      targetPct: target,
    };

  return {
    ratio,
    hold,
    abandoned,
    pauseLimit,
    noAgent: {
      value: formatCount(today.no_agent_abandoned),
      sub: `Answered when no agent was free. ${NO_AGENT_COUNTING}`,
      withheld: false,
    },
    ringsCancelled: {
      value: formatCount(today.rings_cancelled),
      sub: `Hung up while ringing: more rang than the free agents could take. ${RINGS_CANCELLED_COUNTING}`,
      withheld: false,
    },
    pooledDials: {
      value: formatCount(today.pooled_dials),
      sub: 'Rung before an agent was chosen: the first free agent takes the customer who answers.',
      withheld: false,
    },
    wait: today.answer_to_agent_ms
      ? {
        value: waitText(today.answer_to_agent_ms.p50),
        sub: `Usually ${waitText(today.answer_to_agent_ms.p50)}; 9 in 10 within ${waitText(today.answer_to_agent_ms.p90)}. Over ${plural(today.pooled_bound, 'call')} joined to an agent today.`,
        withheld: false,
      }
      : { value: '—', sub: 'No call rung for the team has reached an agent today.', withheld: true },
    dayNote: `today from midnight (${today.timezone})`,
  };
}
