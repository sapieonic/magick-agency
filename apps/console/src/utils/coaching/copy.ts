import {
  STYLE_MIN_SCORED_CALLS,
  STYLE_MOOD_SHIFT_STEP,
  TALKING_STYLE_FACETS,
  type AgencyCallStyle,
  type AgencyCoachingAgent,
  type AgencyCoachingResponse,
  type AgencyStyleFacetValue,
  type AgencyStyleFinding,
  type AgencyStyleLink,
  type StyleCheckOutcome,
  type StyleCallStatus,
  type StyleProgressCode,
  type StylePlanStatus,
  type TalkingStyleFacetGroup,
  type TalkingStyleFacetKey,
  type TalkingStyleModelFacetKey,
  type StyleMomentVerdict,
} from '@magick-agency/contracts/api/agency/coaching';
import { COMPARE_MIN_RATED_COHORT, type AgencyCompareMetricInfo, type AgencyCompareMetricRef } from '@magick-agency/contracts/api/agency/compare';
import { AGENCY_ROSTER_MIN_RATE_DENOMINATOR } from '@magick-agency/contracts/agency';
import { formatRate } from '../agency/compare/compareMetrics';
import { formatCount, pct, plural } from '../format/number';
import { durationWords } from '../format/duration';
import { dateFormatter, upperDayPeriod } from '../format/date';
import { formatReportDay } from '../reports/reportCopy';
import { zoneDay } from '../agency/insights/range';

/**
 * Every sentence of the Coaching page, the call page's Talking style panel, the plans and Settings ›
 * Talking style (`docs/talking-style.md` §6.4, §8), written by the console from the server's codes
 * and numbers (TS17, AS15): simple Indian English, British spelling, "1 Nov", "3:00 PM".
 *
 * The page says what goes together on a campaign's calls, never what leads to what (TS12). A test
 * scans this file and the pointer catalog for the words that would claim more than that; "weak" and
 * "weaker" are allowed (D5).
 *
 * Nothing here works out a verdict, a finding or a link: each function words one the server sent.
 */

// ─── Numbers ─────────────────────────────────────────────────────────────────

/** A share as a whole percentage: `0.52` → `52%`; null is a dash. */
export function pct0(fraction: number | null | undefined): string {
  return fraction === null || fraction === undefined || !Number.isFinite(fraction) ? '–' : formatRate(fraction);
}

/** A rate to one decimal, trailing zero trimmed (`pct`): `0.156` → `15.6%`, `0.24` → `24%`. */
export function pct1(fraction: number | null | undefined): string {
  return fraction === null || fraction === undefined || !Number.isFinite(fraction) ? '–' : pct(fraction * 100, 1);
}

/** A gap in points, to one decimal, without its sign: `0.084` → `8.4`, `-0.074` → `7.4`. */
export function points(fraction: number): string {
  return Number(Math.abs(fraction * 100).toFixed(1)).toString();
}

/** "8.4 points", "1 point". */
export function pointsWords(fraction: number): string {
  const p = points(fraction);
  return `${p} ${p === '1' ? 'point' : 'points'}`;
}

/** An interval's low end as words: "7.4 points the other way" below zero, else "4.7". */
function intervalEnd(fraction: number): string {
  return fraction < 0 ? `${pointsWords(fraction)} the other way` : points(fraction);
}

/** A point in a recording: `78` → `1:18`. */
export function clock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/** "at 1:18". */
export function atWords(seconds: number | null): string | null {
  return seconds === null ? null : `at ${clock(seconds)}`;
}

const WHEN: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true };

/** An instant on the reader's clock: "24 Nov, 11:42 AM". */
export function whenWords(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return upperDayPeriod(dateFormatter(WHEN).format(date));
}

/** A local day: "12 Dec". */
export function dayWords(day: string): string {
  return formatReportDay(day, false);
}

/**
 * The day an instant falls on in `zone` (the reader's, the page's zone): `2026-11-27T19:30:00Z` is
 * 28 Nov at 1:00 AM in Kolkata. Never the instant's UTC date (`iso.slice(0, 10)`), which is the day
 * before for the first five and a half hours of an Indian day.
 */
export function instantDay(iso: string, zone: string): string {
  return zoneDay(zone, new Date(iso));
}

/** An instant's day in `zone` as words: "28 Nov". */
export function instantDayWords(iso: string, zone: string): string {
  return dayWords(instantDay(iso, zone));
}

/** "1 Nov to 28 Nov". */
export function windowWords(from: string, to: string): string {
  return from === to ? dayWords(from) : `${dayWords(from)} to ${dayWords(to)}`;
}

/** The first word of a name, for the pointer lines ("Rohit"). */
export function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] ?? name;
}

// ─── The result (TS6) ────────────────────────────────────────────────────────

/** How the page names the result the supervisor chose: never "conversion" alone, never "payments". */
export interface ResultWords {
  /** In a heading: "promises", "successes", "Will pay". */
  plural: string;
  /** What a converting call ended in: "a promise", "a success", "Will pay". */
  single: string;
  /** The menu's label: "Promises made", "Success", the set's name. */
  menu: string;
  /** "212 promises", "212 successes", "212 ending in Will pay". */
  count: (n: number) => string;
  /** A call that did not convert: "No promise", "No success", "Not Will pay". */
  missed: string;
}

export function resultWords(ref: AgencyCompareMetricRef, label: string | null = null): ResultWords {
  if (ref.kind === 'builtin' && ref.key === 'promises_rate') {
    return { plural: 'promises', single: 'a promise', menu: 'Promises made', count: (n) => plural(n, 'promise'), missed: 'No promise' };
  }
  if (ref.kind === 'builtin') {
    return { plural: 'successes', single: 'a success', menu: 'Success', count: (n) => plural(n, 'success', 'successes'), missed: 'No success' };
  }
  const name = label ?? ref.label ?? ref.codes.join(', ');
  return { plural: name, single: name, menu: name, count: (n) => `${formatCount(n)} ending in ${name}`, missed: `Not ${name}` };
}

/** The result of an answer, named. */
export function answerResultWords(info: AgencyCompareMetricInfo): ResultWords {
  return resultWords(info.ref, info.label);
}

// ─── The facets (§4.2) ───────────────────────────────────────────────────────

export const GROUP_LABELS: Readonly<Record<TalkingStyleFacetGroup, string>> = {
  opening: 'Opening',
  balance: 'Balance',
  finding_out: 'Finding out',
  listening: 'Listening',
  handling: 'Handling',
  closing: 'Closing',
  customer: 'Customer',
};

export interface FacetCopy {
  /** The chart's row name. */
  name: string;
  /** The ⓘ: what is counted on a call. */
  definition: string;
  /** The habit as a gerund, inside a sentence: "acknowledging the customer". */
  gerund: string;
  /** The link's arms: "calls with an open question in the first two minutes", "without". */
  withArm: string;
  withoutArm: string;
  /** What the link's calls are: "analysed calls", "calls with an objection". */
  linkCalls: string;
  /** "What is working": "Speaks the customer’s language". */
  working: string;
  /** A share facet's figure with its noun: "52% of objections answered", "34% of calls". */
  figure: (value: string) => string;
}

const ofCalls = (value: string) => `${value} of calls`;

export const FACET_COPY: Readonly<Record<TalkingStyleFacetKey, FacetCopy>> = {
  opening_complete: {
    name: 'Complete opening',
    definition: 'In the first 30 seconds the agent greets, gives their own name, names the company and says why they are calling. All four.',
    gerund: 'opening with who you are and why you are calling',
    withArm: 'calls with a complete opening',
    withoutArm: 'without',
    linkCalls: 'analysed calls',
    working: 'Opens with who they are and why they are calling',
    figure: ofCalls,
  },
  right_party: {
    name: 'Right person checked',
    definition: 'The agent confirms who they are speaking to before any account detail.',
    gerund: 'checking the right person first',
    withArm: 'calls where the right person was checked first',
    withoutArm: 'where it was not',
    linkCalls: 'calls where it applied',
    working: 'Checks they have the right person',
    figure: ofCalls,
  },
  talk_share: {
    name: 'Agent’s share of talk',
    definition: 'The agent’s talk time over the whole call’s talk time. Counted here: the share of calls inside the band that converting calls sit in.',
    gerund: 'keeping the agent’s share of talk in the band',
    withArm: 'calls in that band',
    withoutArm: 'where the agent spoke more than that',
    linkCalls: 'analysed calls',
    working: 'Lets the customer speak',
    figure: (value) => `${value} of calls in the band`,
  },
  longest_stretch: {
    name: 'Longest stretch without the customer',
    definition: 'The longest run of the agent’s turns, in seconds, with no customer turn between.',
    gerund: 'keeping explanations short',
    withArm: 'calls with no long stretch without the customer',
    withoutArm: 'with one',
    linkCalls: 'analysed calls with timings',
    working: 'Keeps explanations short',
    figure: (value) => value,
  },
  pace_wpm: {
    name: 'Pace',
    definition: 'The agent’s words a minute, compared only between calls in the same language. Shown, never judged.',
    gerund: 'pace',
    withArm: '',
    withoutArm: '',
    linkCalls: '',
    working: 'Pace',
    figure: (value) => value,
  },
  long_pauses: {
    name: 'Long pauses',
    definition: 'Gaps of over 5 seconds between one turn’s end and the next turn’s start. A gap may be a hold or a lookup, so it is shown, never judged.',
    gerund: 'long pauses',
    withArm: '',
    withoutArm: '',
    linkCalls: '',
    working: 'Long pauses',
    figure: (value) => value,
  },
  open_question_early: {
    name: 'An open question early',
    definition: 'In the first two minutes the agent asks at least one question that cannot be answered yes or no.',
    gerund: 'asking an open question early',
    withArm: 'calls with an open question in the first two minutes',
    withoutArm: 'without',
    linkCalls: 'analysed calls',
    working: 'Asks an open question early',
    figure: ofCalls,
  },
  acknowledged: {
    name: 'Acknowledged before answering',
    definition: 'After the customer’s longest turn, the agent’s next turn refers to what they said before moving on.',
    gerund: 'acknowledging the customer',
    withArm: 'calls where the agent acknowledged the customer first',
    withoutArm: 'without',
    linkCalls: 'analysed calls',
    working: 'Shows they heard the customer',
    figure: ofCalls,
  },
  empathy_shown: {
    name: 'Empathy when the customer is in difficulty',
    definition: 'The customer mentions a hardship (job loss, illness, a death, a late salary) and the agent acknowledges it in words before returning to the ask.',
    gerund: 'acknowledging a difficulty',
    withArm: 'calls where the agent acknowledged a difficulty',
    withoutArm: 'where it was passed over',
    linkCalls: 'calls where the customer mentioned a difficulty',
    working: 'Acknowledges a customer’s difficulty',
    figure: (value) => `${value} of calls with a difficulty`,
  },
  objections_answered: {
    name: 'Objections answered',
    definition: 'For each objection the customer raises, the agent’s reply deals with it rather than repeating the ask. Counted over the objections raised.',
    gerund: 'answering objections',
    withArm: 'calls where every objection was answered',
    withoutArm: 'where one was left',
    linkCalls: 'calls with an objection',
    working: 'Answers objections',
    figure: (value) => `${value} of objections answered`,
  },
  language_match: {
    name: 'Spoke the customer’s language',
    definition: 'After the customer’s second turn, the agent replies in the language the customer is using.',
    gerund: 'speaking the customer’s language',
    withArm: 'calls in the customer’s language',
    withoutArm: 'without',
    linkCalls: 'analysed calls',
    working: 'Speaks the customer’s language',
    figure: ofCalls,
  },
  commitment_asked: {
    name: 'Asked for a date and an amount',
    definition: 'The agent asks for a specific commitment: a date and, on a collections campaign, an amount.',
    gerund: 'asking for a date and an amount',
    withArm: 'calls with a date and an amount asked for',
    withoutArm: 'without',
    linkCalls: 'analysed calls',
    working: 'Asks for a date and an amount',
    figure: ofCalls,
  },
  next_step_confirmed: {
    name: 'Confirmed the next step',
    definition: 'Before the call ends the agent says back what was agreed or what happens next.',
    gerund: 'confirming the next step',
    withArm: 'calls where the next step was confirmed',
    withoutArm: 'without',
    linkCalls: 'analysed calls',
    working: 'Confirms the next step',
    figure: ofCalls,
  },
  mood_shift: {
    name: 'Customers who ended calmer than they started',
    definition: 'The customer’s mood over the last third of the call against the first third. A result, not something the agent does, so it is shown, never judged.',
    gerund: 'the customer’s mood',
    withArm: '',
    withoutArm: '',
    linkCalls: '',
    working: 'Customers end calmer',
    figure: ofCalls,
  },
};

/** "Asking for a date and an amount": a gerund at the start of a sentence. */
function capitalise(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** A facet's figure in its unit, as the chart and the tables show it. */
export function facetValueWords(facet: TalkingStyleFacetKey, value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '–';
  switch (TALKING_STYLE_FACETS[facet].unit) {
    case 'share':
      return pct0(value);
    case 'seconds':
      return durationWords(value);
    case 'wpm':
      return `${Math.round(value)} words a minute`;
    case 'per_call':
      return `${Number(value.toFixed(1))} a call`;
  }
}

/** One agent's figure beside the chart: "88%", "63% of 240 calls", "61% in band · median 54%". */
export function facetFigureWords(facet: TalkingStyleFacetKey, v: AgencyStyleFacetValue): string {
  if (v.value === null) return '–';
  const base = facetValueWords(facet, v.value);
  if (facet === 'talk_share') return `${base} in band${v.median !== null ? ` · median ${pct0(v.median)}` : ''}`;
  const over = TALKING_STYLE_FACETS[facet].counted_over;
  if (over === 'hardship_calls') return `${base} of ${plural(v.denominator, 'call')}`;
  if (over === 'objection_calls') return `${base} of ${formatCount(v.denominator)}`;
  return base;
}

/** Why a figure is not judged: "Too few analysed calls to judge (31; needs 40)". */
export function withheldWords(v: Pick<AgencyStyleFacetValue, 'withheld' | 'calls'>): string | null {
  switch (v.withheld) {
    case 'too_few':
      return `Too few analysed calls to judge (${formatCount(v.calls)}; needs ${STYLE_MIN_SCORED_CALLS})`;
    case 'coverage_apart':
      return 'Too few analysed calls to judge';
    case 'none_applicable':
      return 'Nothing to count yet';
    case null:
      return null;
  }
}

// ─── The headline (§5, §8.3 Region D) ───────────────────────────────────────

/** An agent's name as the page shows it: the name, else "This agent". */
export function agentLabel(agent: Pick<AgencyCoachingAgent, 'agent_name'>, fallback = 'This agent'): string {
  return agent.agent_name?.trim() || fallback;
}

export function headlineWords(response: AgencyCoachingResponse, names: readonly [string, string]): string {
  const result = answerResultWords(response.result);
  const { verdict } = response;
  const [a, b] = names;
  switch (verdict.code) {
    case 'clear': {
      const weakerIndex = response.agents.findIndex((x) => x.agent_user_id === verdict.weaker_agent_id);
      const weaker = names[weakerIndex === 1 ? 1 : 0];
      const other = names[weakerIndex === 1 ? 0 : 1];
      return `${weaker} is weaker than ${other} on ${result.plural}`;
    }
    case 'not_clear':
      return `Not clear yet who is weaker on ${result.plural}`;
    case 'level':
      return `${a} and ${b} are about level on ${result.plural}`;
    case 'too_few':
      return `Too few conversations to compare on ${result.plural}`;
  }
}

/** The verdict's chip. */
export const VERDICT_CHIP: Readonly<Record<AgencyCoachingResponse['verdict']['code'], string>> = {
  clear: 'Clear',
  not_clear: 'Not clear yet',
  level: 'About level',
  too_few: 'Too few to compare',
};

/** One agent's row under the headline: "212 promises in 884 conversations · likely 21.3% to 26.9%". */
export function agentResultWords(agent: AgencyCoachingAgent, info: AgencyCompareMetricInfo): string {
  const result = answerResultWords(info);
  const c = agent.conversion;
  const denominator = c.denominator ?? 0;
  if (!c.reportable || c.value === null) {
    return `Too few conversations to compare (${formatCount(denominator)}; needs ${AGENCY_ROSTER_MIN_RATE_DENOMINATOR})`;
  }
  const range = c.interval ? ` · likely ${pct1(c.interval[0])} to ${pct1(c.interval[1])}` : '';
  return `${result.count(c.numerator)} in ${plural(denominator, 'conversation')}${range}`;
}

/**
 * A gap's range: "likely 4.7 to 12.1", or "could be anywhere from 7.4 points the other way to 14.9
 * points". `interval` is the GAP's, oriented as the gap is named (above zero is the named way round,
 * below zero the other way): the verdict's is already; a `behind_other` finding's is of the agent's
 * share minus the other's and is turned round first ({@link behindOtherGapInterval}).
 */
export function gapRangeWords(interval: [number, number] | null): string | null {
  if (!interval) return null;
  const [low, high] = interval;
  if (low < 0) return `could be anywhere from ${intervalEnd(low)} to ${pointsWords(high)}`;
  return `likely ${points(low)} to ${points(high)}`;
}

/** The lines under the stat block: the mix check, the reason, the standing against the team, the hours. */
export function verdictNotes(response: AgencyCoachingResponse, names: readonly [string, string]): string[] {
  const { verdict, agents } = response;
  const result = answerResultWords(response.result);
  const out: string[] = [];
  if (verdict.code === 'clear' && verdict.adjusted_gap !== null) {
    out.push(`Holds when their calls are weighted to the same mix of first dials and follow-ups (${pointsWords(verdict.adjusted_gap)}).`);
  }
  if (verdict.code === 'not_clear' && verdict.reason === 'mix_differs') {
    out.push(mixDiffersWords(agents, names));
    if (verdict.adjusted_gap !== null) {
      out.push(`Weighted to the same mix of first dials and follow-ups, the gap is ${pointsWords(verdict.adjusted_gap)}.`);
    }
  }
  if (verdict.code === 'not_clear' && verdict.reason === 'could_be_chance') {
    out.push(`At these numbers the gap could be chance. Check a longer window.`);
  }
  if (verdict.code === 'not_clear' && verdict.reason === 'under_min_gap') {
    const minGap = pointsWords(response.result.definition.min_gap ?? 0.05);
    out.push(`The gap is more than chance, but smaller than the ${minGap} this page needs to name anyone, and it could still reach ${minGap}. Check a longer window.`);
  }
  if (verdict.code === 'level') out.push(`The gap is smaller than the ${pointsWords(response.result.definition.min_gap ?? 0.05)} this page needs to name anyone.`);
  out.push(...standingWords(response, names, result.plural));
  if (verdict.notes.includes('different_hours')) {
    const [a, b] = agents;
    out.push(
      `They worked different hours: ${names[0]} took ${pct0(a.alike.before_2pm_share)} of calls before 2:00 PM, ${names[1]} ${pct0(b.alike.before_2pm_share)}.`,
    );
  }
  return out;
}

/** "Their calls were not alike enough to compare: Sana took mostly first dials, Imran mostly follow-ups." */
export function mixDiffersWords(agents: readonly AgencyCoachingAgent[], names: readonly [string, string]): string {
  const [a, b] = agents;
  const fa = a?.alike.first_dial_share ?? null;
  const fb = b?.alike.first_dial_share ?? null;
  const lead = 'Their calls were not alike enough to compare';
  if (fa !== null && fb !== null && (fa - 0.5) * (fb - 0.5) < 0) {
    const [first, follow] = fa > fb ? [names[0], names[1]] : [names[1], names[0]];
    return `${lead}: ${first} took mostly first dials, ${follow} mostly follow-ups.`;
  }
  return `${lead}: ${names[0]} took ${pct0(fa)} first dials, ${names[1]} ${pct0(fb)}.`;
}

/** Where each stands against the rest of the campaign (§5.2), by the server's `vs_team`. */
function standingWords(response: AgencyCoachingResponse, names: readonly [string, string], resultPlural: string): string[] {
  const [a, b] = response.agents;
  if (a.vs_team === 'above' && b.vs_team === 'above') return [`Both are above the rest of the team on ${resultPlural}.`];
  if (a.vs_team === 'below' && b.vs_team === 'below') return [`Both are below the rest of the team on ${resultPlural}.`];
  const weakerIndex = response.verdict.code === 'clear' ? response.agents.findIndex((x) => x.agent_user_id === response.verdict.weaker_agent_id) : -1;
  return response.agents.flatMap((agent, i) => {
    const name = names[i === 1 ? 1 : 0];
    if (agent.vs_team === 'no_clear_gap') return [];
    if (i === weakerIndex) {
      return [agent.vs_team === 'below' ? `${name} is also below the rest of the team.` : `${name} is still above the rest of the team.`];
    }
    return [`${name} is ${agent.vs_team === 'below' ? 'below' : 'above'} the rest of the team.`];
  });
}

/** The cohort under Compare's six-agent guard: "This campaign has too few agents to compare against (4; needs 6)." */
export function smallCohortWords(rated: number): string {
  return `This campaign has too few agents to compare against (${formatCount(rated)}; needs ${COMPARE_MIN_RATED_COHORT}).`;
}

/** A step's outcome as the sheet marks it: held, did not, or not reached (null). */
const held = (outcome: StyleCheckOutcome): boolean | null => (outcome === 'pass' ? true : outcome === 'fail' ? false : null);

/** The Why this? sheet (§5.2): its four steps, each with whether it held, as the server's rule ran them (`verdict.checks`). */
export function whySteps(response: AgencyCoachingResponse, names: readonly [string, string]): Array<{ title: string; text: string; held: boolean | null }> {
  const { verdict, agents, cohort } = response;
  const result = answerResultWords(response.result);
  const minGap = response.result.definition.min_gap ?? 0.05;
  const counts = agents.map((x, i) => `${names[i === 1 ? 1 : 0]} ${plural(x.conversion.denominator ?? 0, 'conversation')}`).join(', ');
  const floorHeld = held(verdict.checks.floor);
  const chanceHeld = held(verdict.checks.chance);
  const sizeHeld = held(verdict.checks.size);
  const mixHeld = held(verdict.checks.mix);
  const range = gapRangeWords(verdict.interval);
  const adjustedRange = gapRangeWords(verdict.adjusted_interval);
  // Soft-phone calls are named as a band only when either agent took one.
  const softPhone = agents.some((a) => (a.alike.soft_phone_share ?? 0) > 0);
  const mixBands = softPhone
    ? 'first dials, second and third attempts, later attempts and soft-phone calls'
    : 'first dials, second and third attempts and later attempts';
  return [
    {
      title: 'Enough conversations',
      text: `Both need at least ${AGENCY_ROSTER_MIN_RATE_DENOMINATOR} conversations, and the campaign at least ${COMPARE_MIN_RATED_COHORT} agents rated on ${result.plural}. Here: ${counts}; ${formatCount(cohort.result.agents_rated)} agents rated.`,
      held: floorHeld,
    },
    {
      title: 'The gap is more than chance',
      text:
        verdict.gap === null
          ? 'Not checked.'
          : `The gap is ${pointsWords(verdict.gap)}${range ? `, ${range}` : ''}. The whole likely range must be above zero.`,
      held: chanceHeld,
    },
    {
      title: 'The gap is big enough to matter',
      text: `It must be at least ${pointsWords(minGap)}.${verdict.gap === null ? '' : ` Here it is ${pointsWords(verdict.gap)}.`}`,
      held: sizeHeld,
    },
    {
      title: 'The gap is not their call mix',
      text:
        verdict.adjusted_gap === null
          ? `Their calls are weighted to the same mix of ${mixBands}. Not checked here.`
          : `Weighted to the same mix of ${mixBands}, the gap is ${pointsWords(verdict.adjusted_gap)}${adjustedRange ? `, ${adjustedRange}` : ''}.`,
      held: mixHeld,
    },
  ];
}

// ─── How alike their calls were (Region E) ──────────────────────────────────

export const ALIKE_LABELS = {
  first_dial_share: 'First dials',
  before_2pm_share: 'Calls before 2:00 PM',
  avg_call_seconds: 'Average call',
  analysed: 'Calls analysed for talking style',
} as const;

/** "702 of 884 (79%)". */
export function analysedWords(scored: number, conversations: number): string {
  const share = conversations > 0 ? ` (${pct0(scored / conversations)})` : '';
  return `${formatCount(scored)} of ${formatCount(conversations)}${share}`;
}

export const ALIKE_CLOSE = 'Close enough to compare.';

/** Region E's caption when the coverage guard held a side back (TS15). */
export function coverageApartWords(name: string): string {
  return `Too few of ${name}’s calls were analysed to compare how they talk.`;
}

// ─── The facet chart (Region F) ─────────────────────────────────────────────

export const FACET_CHART_TITLE = 'How they talk';
export const SHOW_DIFFERENCES = 'Show only where they differ';
export const LEGEND_BAND = 'middle half of the team';
export const LEGEND_MEDIAN = 'team median';

/** One facet's chip, from both agents' findings (§7.1). */
export function facetChipWords(
  facet: TalkingStyleFacetKey,
  findings: readonly AgencyStyleFinding[],
  names: ReadonlyMap<string, string>,
  shownOnly: boolean,
  values: readonly AgencyStyleFacetValue[],
): string {
  if (shownOnly) return 'Shown only';
  const parts: string[] = [];
  const name = (id: string) => names.get(id) ?? 'This agent';
  const of = findings.filter((f) => f.facet === facet);
  for (const f of of) {
    if (f.code === 'behind_team') parts.push(`${name(f.agent_user_id)} behind the team`);
  }
  for (const f of of) {
    if (f.code === 'ahead') parts.push(`${name(f.agent_user_id)} ahead`);
  }
  if (parts.length === 0) {
    const other = of.find((f) => f.code === 'behind_other');
    if (other) {
      const otherName = [...names.entries()].find(([id]) => id !== other.agent_user_id)?.[1] ?? 'the other agent';
      parts.push(`${name(other.agent_user_id)} behind ${otherName}`);
    }
  }
  if (parts.length === 0) {
    const thin = values.find((v) => !v.reportable);
    if (thin) return withheldWords(thin) ?? 'Too few analysed calls to judge';
    if (of.some((f) => f.code === 'not_clear')) parts.push('Not clear yet');
    else parts.push('No clear gap');
  }
  if (TALKING_STYLE_FACETS[facet].adjacent) parts.push('part of closing');
  return parts.join(' · ');
}

/** The expanded row's counts: "Ananya answered 298 of 402 objections; Rohit 202 of 388." */
export function facetCountsWords(facet: TalkingStyleFacetKey, rows: ReadonlyArray<{ name: string; value: AgencyStyleFacetValue }>): string | null {
  const shareRows = rows.filter((r) => r.value.numerator !== null && TALKING_STYLE_FACETS[facet].unit === 'share');
  if (shareRows.length === 0) return null;
  const [first, ...rest] = shareRows;
  const noun = facet === 'objections_answered' ? 'objections' : 'calls';
  const verb = facet === 'objections_answered' ? 'answered' : facet === 'talk_share' ? 'had' : 'showed it on';
  const head = `${first!.name} ${verb} ${formatCount(first!.value.numerator!)} of ${formatCount(first!.value.denominator)} ${noun}`;
  const tail = rest.map((r) => `${r.name} ${formatCount(r.value.numerator!)} of ${formatCount(r.value.denominator)}`);
  return `${[head, ...tail].join('; ')}.`;
}

/**
 * A `behind_other` finding's interval as the gap's: the finding's is of `value − baseline` (the agent's
 * share minus the other agent's, below zero when the agent is behind), the gap is the other agent's
 * share minus the agent's, so the interval is negated and its ends swapped.
 */
export function behindOtherGapInterval(interval: [number, number] | null): [number, number] | null {
  return interval ? [-interval[1], -interval[0]] : null;
}

/**
 * The expanded row's gap between the two, in whole points as the facets' shares are shown: "Gap 22
 * points, likely 15 to 29." The range only when the server sent one, oriented as the gap
 * ({@link gapRangeWords}).
 */
export function facetGapWords(gap: number, interval: [number, number] | null): string {
  const range = gapRangeWords(interval);
  const whole = Math.round(Math.abs(gap) * 100);
  return `Gap ${whole} ${whole === 1 ? 'point' : 'points'}${range ? `, ${range}` : ''}.`;
}

// ─── Links (§6.4) ────────────────────────────────────────────────────────────

/** The link sentence for a facet, or null when there is nothing to say (a shown facet). */
export function linkWords(facet: TalkingStyleFacetKey, link: AgencyStyleLink | undefined, result: ResultWords): string | null {
  if (!link) return null;
  const copy = FACET_COPY[facet];
  if (link.status === 'adjacent' || TALKING_STYLE_FACETS[facet].adjacent) {
    return `${capitalise(copy.gerund)} is part of closing a call, so it goes with ${result.plural} either way. Use it as a habit to check, not as a reason.`;
  }
  if (link.status === 'linked') {
    const calls = link.with.denominator + link.without.denominator;
    return `In this campaign, ${copy.withArm} ended in ${result.single} ${pct0(link.with.rate)} of the time, against ${pct0(link.without.rate)} ${copy.withoutArm} (${formatCount(calls)} ${copy.linkCalls}).`;
  }
  if (link.status === 'not_linked') {
    return `In this campaign, ${copy.gerund} made no clear difference to ${result.plural} (${pct0(link.with.rate)} against ${pct0(link.without.rate)}). It is still good practice.`;
  }
  return `There are not enough analysed calls on this campaign yet to say whether ${copy.gerund} goes with ${result.plural}.`;
}

/** The footnote on every page (§6.4). */
export const FOOTNOTE =
  'These figures show what goes together on this campaign’s calls. They do not prove that one leads to the other. The list, the customer and the time of day also play a part.';

/** Why this page's result can differ from Compare agents' (D7): soft-phone calls are counted, inbound calls are not. */
export const INBOUND_NOTE = 'Soft-phone calls are counted here; inbound calls are not.';

// ─── Pointers (Region G) ────────────────────────────────────────────────────

export function pointersHeading(clear: boolean, weaker: string | null): string {
  return clear && weaker ? `What to work on with ${weaker}` : 'Habits worth a look';
}

export function pointersSub(clear: boolean, weaker: string | null, count: number, result: ResultWords): string {
  if (!clear || !weaker) return 'Neither agent is clearly weaker, so nothing here explains a gap.';
  const howMany = count === 1 ? 'The habit' : `The ${['', 'one', 'two', 'three'][count] ?? formatCount(count)} habits`;
  return `${howMany} where ${weaker} is behind the team and that go with ${result.plural} in this campaign. Biggest first.`;
}

/** §7.2's plain paragraph: a clear gap, and nothing measured differs. */
export function nothingDiffersWords(name: string, result: ResultWords): string {
  return `${name}’s ${result.plural} are lower, but ${name}’s calls do not sound different on anything we measure. Look at the list ${name} was given, the hours worked and the call-backs.`;
}

export const OPEN_IN_COMPARE = 'Open in Compare agents';

/** A pointer's figures: "Rohit 52% of objections answered · the team 66% · Ananya 74%". */
export function pointerFigureWords(
  facet: TalkingStyleFacetKey,
  agent: { name: string; value: number | null; median?: number | null },
  teamMedian: number | null,
  other: { name: string; value: number | null } | null,
): string {
  const copy = FACET_COPY[facet];
  if (facet === 'talk_share') {
    const median = agent.median ?? null;
    const spoke = median !== null ? `${agent.name} spoke for ${pct0(median)} of the call (median)` : `${agent.name} ${pct0(agent.value)} of calls in the band`;
    return [spoke, `the team ${pct0(teamMedian)} of calls in the band`].join(' · ');
  }
  const value = facetValueWords(facet, agent.value);
  const parts = [`${agent.name} ${copy.figure(value)}`, `the team ${facetValueWords(facet, teamMedian)}`];
  if (other) parts.push(`${other.name} ${facetValueWords(facet, other.value)}`);
  return parts.join(' · ');
}

export const EVIDENCE_HEADING = (name: string) => `${name}’s calls`;
export const CONTRAST_HEADING = 'A call that shows it';
export const NO_EVIDENCE = 'No call of this window shows it with its lines still kept.';
export const EXCERPT_GONE = 'The transcript is no longer kept, so the lines cannot be shown.';
/** The account's `analyze_calls` is off: the call page withholds transcripts, so the lines are withheld here too. */
export const EXCERPTS_WITHHELD = 'Lines from calls are not shown for this account: viewing call analysis is turned off in its settings. The figures are still shown.';
export const ALSO_HEADING = 'Also worth a look';
export const OPEN_CALL = 'Open call';
export const WHAT_GOOD_LOOKS_LIKE = 'What good looks like';
export const TRY_SAYING = 'Try saying';
export const DRILL = 'Drill';

/** An evidence call's line: "24 Nov, 11:42 AM · 4m 5s · No promise · at 1:18". */
export function evidenceLineWords(
  call: { started_at: string; talk_seconds: number; outcome_label: string | null; converted: boolean; moment: { start_seconds: number | null } },
  result: ResultWords,
): string {
  const outcome = call.outcome_label ?? (call.converted ? capitalise(result.single.replace(/^an? /, '')) : result.missed);
  return [whenWords(call.started_at), durationWords(call.talk_seconds), outcome, atWords(call.moment.start_seconds)].filter(Boolean).join(' · ');
}

/** "Open with who you are and why you are calling (61% against the team’s 82%)". */
export function alsoWords(title: string, facet: TalkingStyleFacetKey, value: number | null, teamMedian: number | null): string {
  return `${title} (${facetValueWords(facet, value)} against the team’s ${facetValueWords(facet, teamMedian)})`;
}

/** The grey line under Also worth a look for the closing habits that did not make the list (TS14). */
export function adjacentAlsoWords(name: string, facets: readonly TalkingStyleFacetKey[]): string | null {
  if (facets.length === 0) return null;
  const gerunds = facets.map((f) => FACET_COPY[f].gerund);
  const list = gerunds.length === 1 ? gerunds[0]! : `${gerunds.slice(0, -1).join(', ')}, and ${gerunds[gerunds.length - 1]}`;
  const verb = facets.length === 1 ? 'is' : 'are';
  return `${capitalise(list)} ${verb} also lower for ${name}. ${facets.length === 1 ? 'It is' : 'They are'} part of closing a call, so ${facets.length === 1 ? 'it tends' : 'they tend'} to follow from the habits above.`;
}

// ─── What is working (Region H) ─────────────────────────────────────────────

export const WORKING_HEADING = 'What is working';
export const NOTHING_WORKING_YET = 'Nothing stands out yet in this window.';

/** "Answers objections (74%, ahead of the team)". */
export function workingWords(facet: TalkingStyleFacetKey, value: number | null, ahead: boolean): string {
  return `${FACET_COPY[facet].working} (${facetValueWords(facet, value)}${ahead ? ', ahead of the team' : TALKING_STYLE_FACETS[facet].unit === 'share' ? ' of calls' : ''})`;
}

// ─── The action bar and the page's states (Region I, §8.5) ──────────────────

export function planButtonWords(name: string | null): string {
  return name ? `Start a coaching plan for ${name}` : 'Start a coaching plan';
}

/** "As of 28 Nov, 6:40 PM · checklist version 1 · 8,630 of 11,366 conversations analysed". */
export function asOfWords(asOf: string, rubric: number, scored: number, conversations: number): string {
  return `As of ${whenWords(asOf)} · checklist version ${rubric} · ${formatCount(scored)} of ${plural(conversations, 'conversation')} analysed`;
}

export function cappedWords(days: number, calls: number): string {
  return `On ${plural(days, 'day')} the daily limit was reached and ${plural(calls, 'call')} ${calls === 1 ? 'was' : 'were'} not analysed.`;
}

export function olderChecklistWords(calls: number): string {
  return `${plural(calls, 'call')} ${calls === 1 ? 'was' : 'were'} analysed with an older checklist and ${calls === 1 ? 'is' : 'are'} left out.`;
}

export const STATES = {
  pageTitle: 'Coaching',
  pageSub: 'Compare how two agents talk on calls, against their results, and agree what to try next.',
  pickTitle: 'Pick two agents',
  pickNone: 'Pick two agents of this campaign to compare how they talk on calls.',
  pickSecond: 'Pick a second agent to compare',
  pickFull: 'Two agents is the most this page compares. Remove one to pick another.',
  chooseResult: 'Choose the result to compare on',
  chooseResultSub: 'The page names who is weaker only on the result you choose. Until then it shows how many of each agent’s calls were analysed.',
  analysisOffTitle: 'Talking style needs call analysis',
  analysisOff: 'Calls are not being transcribed for this account, so there is nothing to read. Ask your administrator to turn on call analysis.',
  notRecordedTitle: 'Calls on this campaign are not recorded',
  notRecorded: 'Calls on this campaign are not recorded, so they cannot be analysed. Turn on recording in the campaign’s Settings to start.',
  openSettings: 'Open the campaign’s Settings',
  noCampaigns: 'No campaigns yet',
  noCampaignsSub: 'Agents are compared within one campaign. Create a campaign first.',
  checkLonger: 'Check a longer window',
  stale: 'Showing the last figures that loaded',
  updating: 'Updating…',
  plansLink: (n: number | null) => (n === null ? 'Plans' : `Plans (${formatCount(n)})`),
  whyThis: 'Why this?',
  whyTitle: 'How the page decides who is weaker',
  swap: 'Swap the two agents',
  supervisorsOnly: 'Coaching is for supervisors',
  supervisorsOnlySub: 'Ask an account admin if you need to compare how agents talk.',
  queryFailed: 'The comparison couldn’t be worked out.',
  optionsFailed: 'The campaign’s agents couldn’t be loaded.',
  outcomeSet: 'An outcome set…',
  outcomeSetTitle: 'Compare on an outcome set',
  outcomeSetHint: 'Choose the outcomes that count as a good result. Higher is better.',
  outcomeSetName: 'Name (optional)',
  outcomeSetUse: 'Use these outcomes',
  noOutcomes: 'Choose at least one outcome.',
} as const;

/** §8.5 "First days after turning on", the start on the reader's day (`zone`). */
export function firstDaysWords(startedAt: string, scored: number, zone: string): string {
  return `Talking style started on ${instantDayWords(startedAt, zone)}. ${plural(scored, 'call')} analysed so far. Comparisons need at least ${STYLE_MIN_SCORED_CALLS} analysed calls for each agent.`;
}

export const NOT_STARTED_WORDS = 'No calls have been analysed for talking style yet. Comparisons need at least 40 analysed calls for each agent.';

/** "18 of 40". */
export function progressWords(scored: number): string {
  return `${formatCount(Math.min(scored, STYLE_MIN_SCORED_CALLS))} of ${STYLE_MIN_SCORED_CALLS}`;
}

// ─── The call page's panel (S3, §8.6) ───────────────────────────────────────

export const PANEL_TITLE = 'Talking style';

export function panelReadWords(style: Pick<AgencyCallStyle, 'scored_at' | 'rubric_version'>): string {
  return `Read on ${whenWords(style.scored_at)} · checklist version ${style.rubric_version}`;
}

/** Why a call has no reading. */
export const NO_READING_WORDS: Readonly<Record<Exclude<StyleCallStatus, 'scored'>, string>> = {
  queued: 'Being read for talking style. Check back in a few minutes.',
  too_short: 'Not analysed for talking style (the call was under 30 seconds).',
  no_speakers: 'Not analysed for talking style (the speakers could not be told apart).',
  capped: 'Not analysed for talking style (the daily limit was reached).',
  not_sampled: 'Not analysed for talking style (it was outside the share of calls read).',
  failed: 'Not analysed for talking style (the reading could not be completed).',
};

export const NOT_READ_WORDS = 'Not analysed for talking style.';
export const TRANSCRIPT_GONE_WORDS = 'The transcript is no longer kept, so the lines cannot be shown. The figures remain.';
export const TIMING_UNCLEAR_WORDS = 'The timings on this call were not clear enough to measure the longest stretch, the pace and the pauses.';

export function talkSplitWords(share: number): { agent: string; customer: string } {
  const agent = Math.round(share * 100);
  return { agent: `Agent ${agent}%`, customer: `Customer ${100 - agent}%` };
}

export function longestStretchWords(seconds: number, at: number | null): string {
  return `Longest stretch without the customer: ${durationWords(seconds)}${at !== null ? ` (${atWords(at)})` : ''}`;
}

export function paceWords(wpm: number): string {
  return `Pace: ${Math.round(wpm)} words a minute`;
}

export function pausesWords(count: number): string {
  return `Long pauses: ${formatCount(count)}`;
}

/** The checklist's line names, by model facet; the opening's four parts are their own lines. */
export const CHECK_LINES: Readonly<Record<TalkingStyleModelFacetKey, string>> = {
  opening_complete: 'Complete opening in the first 30 seconds',
  right_party: 'Right person checked',
  open_question_early: 'An open question in the first two minutes',
  acknowledged: 'Acknowledged before answering',
  empathy_shown: 'Empathy',
  objections_answered: 'Objections',
  language_match: 'Spoke the customer’s language',
  commitment_asked: 'Asked for a date and an amount',
  next_step_confirmed: 'Confirmed the next step',
};

export const OPENING_PARTS = { greeted: 'Greeting', gave_name: 'Own name', gave_company: 'Company', gave_reason: 'Reason for the call' } as const;

/** "(0 open, 6 closed)". */
export function questionsWords(open: number | null, closed: number | null): string | null {
  if (open === null && closed === null) return null;
  return `(${formatCount(open ?? 0)} open, ${formatCount(closed ?? 0)} closed)`;
}

export function objectionsWords(raised: number | null, answered: number | null): string {
  if (!raised) return 'Objections: none raised';
  return `Objections: ${formatCount(raised)} raised, ${formatCount(answered ?? 0)} answered`;
}

export const NO_DIFFICULTY = '(no difficulty mentioned)';

/** The tag on a cited transcript turn: "Missed · Objection not answered", "Done · Right person checked". */
export function momentTagWords(facet: TalkingStyleModelFacetKey, kind: 'done' | 'missed'): string {
  return `${kind === 'done' ? 'Done' : 'Missed'} · ${MOMENT_FACET_WORDS[facet][kind]}`;
}

const MOMENT_FACET_WORDS: Readonly<Record<TalkingStyleModelFacetKey, { done: string; missed: string }>> = {
  opening_complete: { done: 'Complete opening', missed: 'Opening incomplete' },
  right_party: { done: 'Right person checked', missed: 'Right person not checked' },
  open_question_early: { done: 'Open question', missed: 'No open question' },
  acknowledged: { done: 'Acknowledged', missed: 'Not acknowledged' },
  empathy_shown: { done: 'Empathy shown', missed: 'Difficulty passed over' },
  objections_answered: { done: 'Objection answered', missed: 'Objection not answered' },
  language_match: { done: 'Customer’s language', missed: 'Not the customer’s language' },
  commitment_asked: { done: 'Date and amount asked', missed: 'No date or amount asked' },
  next_step_confirmed: { done: 'Next step confirmed', missed: 'Next step not confirmed' },
};

/** "Customer’s mood: ended calmer than it started." */
export function moodWords(shift: number | null): string | null {
  if (shift === null) return null;
  if (shift >= STYLE_MOOD_SHIFT_STEP) return 'Customer’s mood: ended calmer than it started.';
  if (shift <= -STYLE_MOOD_SHIFT_STEP) return 'Customer’s mood: ended more upset than it started.';
  return 'Customer’s mood: about the same from start to end.';
}

export function callResultWords(outcome: string | null): string | null {
  return outcome ? `This call: ${outcome}.` : null;
}

export const FEEDBACK = {
  right: 'Right',
  notRight: 'Not right?',
  question: 'What is wrong?',
  send: 'Send',
  cancel: 'Cancel',
  thanks: 'Thank you. Your answer is saved.',
  failed: 'Your answer couldn’t be saved. Try again.',
} as const;

export const FEEDBACK_CHOICES: ReadonlyArray<{ verdict: Exclude<StyleMomentVerdict, 'looks_right'>; label: string }> = [
  { verdict: 'did_happen', label: 'This did happen' },
  { verdict: 'did_not_happen', label: 'This did not happen' },
  { verdict: 'wrong_line', label: 'Wrong line' },
];

/** What the supervisor said earlier about a line. */
export const FEEDBACK_GIVEN: Readonly<Record<StyleMomentVerdict, string>> = {
  looks_right: 'You said this is right',
  did_happen: 'You said this did happen',
  did_not_happen: 'You said this did not happen',
  wrong_line: 'You said this is the wrong line',
};

// ─── Plans (S4, S5) ──────────────────────────────────────────────────────────

export const PLAN = {
  sheetTitle: (name: string) => `Coaching plan for ${name}`,
  focus: `Focus (pick up to 3)`,
  focusNone: 'Pick at least one habit to work on.',
  focusMax: 'Three habits is the most a plan holds. Untick one to pick another.',
  aim: 'Aim (optional)',
  aimReach: 'Reach',
  aimHelp: (name: string, team: string) => `A step ${name} can reach in two weeks. The team’s middle is ${team}.`,
  reviewOn: 'Review on',
  note: (name: string) => `Note to ${name} (optional)`,
  noteLeft: (left: number) => `${formatCount(left)} ${left === 1 ? 'character' : 'characters'} left`,
  noteOver: (over: number) => `${formatCount(over)} ${over === 1 ? 'character' : 'characters'} too many`,
  calls: 'Calls to go through together',
  callsHint: 'Kept on the plan for you to go through with the agent.',
  cancel: 'Cancel',
  save: 'Save plan',
  saving: 'Saving…',
  saved: 'The plan is saved.',
  exists: 'This agent already has an active plan on this campaign.',
  openExisting: 'Open the plan',
  listTitle: 'Coaching plans',
  listSub: 'The plans you and other supervisors have started, newest first.',
  empty: 'No coaching plans yet',
  emptySub: 'Start one from Coaching, under a comparison of two agents.',
  columns: { agent: 'Agent', campaign: 'Campaign', focus: 'Focus', started: 'Started', review: 'Review', status: 'Status' },
  promisesCaption: 'Promises move for many reasons. Judge the plan on the habits.',
  resultsCaption: 'Results move for many reasons. Judge the plan on the habits.',
  tooFewWeek: 'Too few calls this week',
  recentCalls: 'Calls since the plan started',
  noRecentCalls: 'No call has been analysed since the plan started.',
  review: 'Review',
  keepGoing: 'Keep going for 2 more weeks',
  complete: 'Mark as completed',
  changeFocus: 'Change focus',
  reviewNote: 'Note (optional)',
  saveReview: 'Save review',
  cancelPlan: 'Cancel the plan',
  goThrough: 'Calls to go through together',
  frozen: 'This plan is closed. Its charts stay as they were.',
} as const;

export const PLAN_STATUS_WORDS: Readonly<Record<StylePlanStatus, string>> = {
  active: 'Active',
  completed: 'Completed',
  cancelled: 'Cancelled',
};

/** The Plans list's status: "Week 2", "Review due", "Completed". */
/** A plan's status in the list; an active plan's week counts the reader's days (`zone`) from the day it started. */
export function planListStatusWords(status: StylePlanStatus, reviewDue: boolean, createdAt: string, now: Date, zone: string): string {
  if (status !== 'active') return PLAN_STATUS_WORDS[status];
  if (reviewDue) return 'Review due';
  const day = (d: string) => Date.parse(`${d}T00:00:00Z`);
  const days = Math.max(0, Math.round((day(zoneDay(zone, now)) - day(instantDay(createdAt, zone))) / 86_400_000));
  return `Week ${Math.floor(days / 7) + 1}`;
}

/** "Started 28 Nov by Meenal Deshpande · review on 12 Dec", the start on the reader's day (`zone`). */
export function planHeaderWords(createdAt: string, by: string | null, reviewOn: string, zone: string): string {
  return `Started ${instantDayWords(createdAt, zone)}${by ? ` by ${by}` : ''} · review on ${dayWords(reviewOn)}`;
}

export function progressChipWords(facet: TalkingStyleFacetKey, code: StyleProgressCode): string {
  switch (code) {
    case 'clear_improvement':
      return 'Clear improvement';
    case 'moving_up':
      return facet === 'talk_share' ? 'Moving towards the band' : 'Moving up (not clear yet)';
    case 'not_moving':
      return 'Not moving yet';
    case 'too_few':
      return 'Too few calls this week';
  }
}

/** A week's label on a progress chart: "W-2", "Start", "W1". */
export function weekLabel(offset: number): string {
  if (offset === 0) return 'Start';
  return offset < 0 ? `W${offset}` : `W${offset}`;
}

/** "15.6% at start · 16.9% in W1 · 18.4% in W2". */
export function planResultLine(weeks: ReadonlyArray<{ offset: number; value: number | null }>): string {
  return weeks
    .filter((w) => w.offset >= 0)
    .map((w) => `${pct1(w.value)} ${w.offset === 0 ? 'at start' : `in ${weekLabel(w.offset)}`}`)
    .join(' · ');
}

export function planResultRangeWords(interval: [number, number] | null): string | null {
  return interval ? `Not clear yet (likely ${pct1(interval[0])} to ${pct1(interval[1])})` : null;
}

export function aimWords(facet: TalkingStyleFacetKey, target: number): string {
  return `Aim ${facetValueWords(facet, target)}`;
}

// ─── Settings › Talking style (§8.12) ───────────────────────────────────────

/** "India time" for the agency's default zone; the zone's own name otherwise. */
function zoneWords(zone: string): string {
  return zone === 'Asia/Kolkata' || zone === 'Asia/Calcutta' ? 'India time' : `${zone} time`;
}

export const SETTINGS = {
  title: 'Talking style',
  description: 'Talking style coaching reads analysed calls to compare how two agents talk. These settings are read-only.',
  on: (org: string | null) => `Talking style coaching: On${org ? ` for ${org}` : ''}`,
  who: 'Your administrator at Magick Agency controls this.',
  callsRead: (percent: number) =>
    percent >= 100 ? 'Calls read: all recorded calls of 30 seconds or more' : `Calls read: ${percent}% of recorded calls of 30 seconds or more`,
  /** The organisation's cap and today's use on the cap's one clock (TS25), this account's share beside it. */
  limit: (cap: number, used: number, usedHere: number, capZone: string) =>
    `Limit: ${plural(cap, 'call')} a day for the organisation, spread from 8:00 AM to 9:00 PM ${zoneWords(capZone)} · used today: ${formatCount(used)}, ${formatCount(usedHere)} from this account`,
  campaignsTitle: 'Campaigns',
  campaign: 'Campaign',
  recorded: 'Recorded',
  analysed: 'Analysed this week',
  yes: 'Yes',
  no: 'No',
  noCampaigns: 'No campaigns yet.',
  failed: 'Talking style settings couldn’t be loaded.',
  forbidden: 'Talking style settings are for supervisors.',
} as const;

/** "77%", or a dash with no conversations. */
export function analysedThisWeekWords(scored: number, conversations: number): string {
  return conversations > 0 ? pct0(scored / conversations) : '–';
}
