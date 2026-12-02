import { coachingResultProblem, type AgencyCoachingResultRef } from '@magick-agency/contracts/api/agency/coaching';
import type { AgencyCompareMetricRef } from '@magick-agency/contracts/api/agency/compare';
import {
  compareStateFromParams,
  compareStateToParams,
  metricParam,
  parseMetricParam,
  windowDates,
  type CompareUrlState,
  type CompareWindowPreset,
} from '../agency/compare/compareUrl';
import { addDaysToDay } from '../agency/insights/range';
import { COACHING_PATH } from './coachingFlag';

/**
 * Coaching's state in the URL (`docs/talking-style.md` §8.3): the campaign, the window, the two
 * agents in their colour slots and the result, so a link opens the same comparison. Compare
 * agents' parameters and rules (`compareUrl.ts`) for the parts the two pages share, so a link from
 * Compare or Team performance carries over as it is; one more parameter, `result`.
 *
 * A LEAF: pure functions over `URLSearchParams`, no React.
 *
 * | Param | Value |
 * |---|---|
 * | `campaign`, `when`, `from`, `to` | as Compare agents |
 * | `agents` | two user ids in colour-slot order, comma-joined; an empty entry is a free slot |
 * | `result` | the result's id (`compareMetricId`), and `~` and its name for an outcome set with one |
 *
 * No result in the URL is no result chosen (D4): the page asks for one before it shows a verdict.
 * A result that is not one the page compares on (`coachingResultProblem`) is dropped, as is a
 * third agent, so a hand-edited link degrades to a question the server will answer.
 */

/** Exactly two colour slots (TS1, D6). */
export const COACHING_SLOTS = 2;

export interface CoachingUrlState {
  campaignId: string | null;
  window: CompareWindowPreset;
  from: string | null;
  to: string | null;
  /** Two entries: a user id, or null for a free slot. */
  slots: Array<string | null>;
  /** Null: not chosen yet (D4). */
  result: AgencyCoachingResultRef | null;
}

export const EMPTY_COACHING_SLOTS: ReadonlyArray<null> = Object.freeze([null, null]);

/** A ref the page can compare on, or null. */
export function asCoachingResult(ref: AgencyCompareMetricRef | null): AgencyCoachingResultRef | null {
  if (ref === null) return null;
  const candidate = ref as AgencyCoachingResultRef;
  return coachingResultProblem(candidate) === null ? candidate : null;
}

/** URL → state. */
export function coachingStateFromParams(params: URLSearchParams): CoachingUrlState {
  const base = compareStateFromParams(params);
  const slots = base.slots.slice(0, COACHING_SLOTS);
  const value = params.get('result');
  return {
    campaignId: base.campaignId,
    window: base.window,
    from: base.from,
    to: base.to,
    slots,
    result: value ? asCoachingResult(parseMetricParam(value)) : null,
  };
}

/** State → URL, a fresh set in a fixed key order. */
export function coachingStateToParams(state: CoachingUrlState): URLSearchParams {
  const compare: CompareUrlState = {
    campaignId: state.campaignId,
    window: state.window,
    from: state.from,
    to: state.to,
    slots: state.slots.slice(0, COACHING_SLOTS),
    lens: null,
    metrics: null,
    trend: undefined,
    viewId: null,
  };
  const params = compareStateToParams(compare);
  if (state.result) params.set('result', metricParam(state.result));
  return params;
}

/** The Coaching page's link for a state: what Compare agents and Team performance open. */
export function coachingPath(state: CoachingUrlState): string {
  const qs = coachingStateToParams(state).toString();
  return qs ? `${COACHING_PATH}?${qs}` : COACHING_PATH;
}

/**
 * "Compare talking style" from another page (§8.2): its campaign, window and two agents; the
 * result only when the source had one the page can compare on (D4: never a default).
 */
export function coachingLinkFrom(
  source: Pick<CompareUrlState, 'window' | 'from' | 'to'>,
  campaignId: string,
  agents: readonly string[],
  result: AgencyCompareMetricRef | null = null,
): string {
  const slots: Array<string | null> = [...EMPTY_COACHING_SLOTS];
  agents.slice(0, COACHING_SLOTS).forEach((id, i) => {
    slots[i] = id;
  });
  return coachingPath({
    campaignId,
    window: source.window,
    from: source.window === 'custom' ? source.from : null,
    to: source.window === 'custom' ? source.to : null,
    slots,
    result: asCoachingResult(result),
  });
}

/** The two slots swapped: the second agent becomes the first (colours follow the slots). */
export function swapSlots(slots: readonly (string | null)[]): Array<string | null> {
  return [slots[1] ?? null, slots[0] ?? null];
}

/** "Check a longer window" (§8.4): the 28 days ending on the window's last day. */
export function longerCoachingWindow(
  state: Pick<CoachingUrlState, 'window' | 'from' | 'to'>,
  today: string,
): Pick<CoachingUrlState, 'window' | 'from' | 'to'> | null {
  const dates = windowDates(state, today);
  if (dates === null) return null;
  const from = addDaysToDay(dates.to, -27);
  if (from >= dates.from) return null;
  return { window: 'custom', from, to: dates.to };
}
