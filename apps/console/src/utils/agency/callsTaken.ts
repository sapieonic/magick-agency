/**
 * Predictive calls an agent TOOK, on every per-agent screen (docs/compare-agents.md CP19).
 *
 * A predictive campaign rings customers for the whole team and puts a free agent through only
 * when one answers. Such a call is a call the agent took, never a dial placed for them: the
 * server leaves it out of the agent's dials and of both counts of their connect rate, and sends
 * it as `calls_taken`. It stays in their conversations, successes, talk and handle time, which
 * are calls they handled. An agent who only took such calls has no connect rate: the screens
 * show "—" with the reason, never a figure near 100%.
 *
 * One vocabulary for the roster, the agent record, the campaign's Agents tab, Compare agents and
 * the agent's own day, so a supervisor reads the same words for the same server fact.
 */
import { formatCount } from '../format/number';

/** The column or figure's name. */
export const CALLS_TAKEN_LABEL = 'Calls taken';

/** What a call taken is, in one clause (a header hint, a definition). */
export const CALLS_TAKEN_HINT = 'Predictive calls put through when a customer answered. Rung for the whole team, so not dials.';

/** The short reason beside a connect rate's "—" where it stands alone (a cell's subline under the dash): sentence case. */
export const RUNG_FOR_TEAM_SHORT = 'Rung for the team';

/** The same reason inside a sentence or in a lower-case table ("— (rung for the team)", Compare's cells). */
export const RUNG_FOR_TEAM_CLAUSE = 'rung for the team';

/** The full reason, for a tooltip or a screen reader. */
export const RUNG_FOR_TEAM_WORDS = 'No connect rate: predictive calls are rung for the whole team, not dialled for one agent.';

/** The served count, 0 when an older server did not send it. */
export function callsTaken(row: { calls_taken?: number } | null | undefined): number {
  const n = row?.calls_taken;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0;
}

/** The short reason for a withheld rate where the agent has a few dials of their own besides calls taken. */
export const FEW_OWN_DIALS_SHORT = 'Not enough of their own dials';

/** The same reason inside a sentence or a lower-case table. */
export const FEW_OWN_DIALS_CLAUSE = 'not enough of their own dials';

/** The full reason, for a tooltip or a screen reader. */
export const FEW_OWN_DIALS_WORDS =
  'Too few dials of their own to rate. Predictive calls they took are rung for the whole team, so they are not counted.';

/** The no-agent row of a predictive campaign's Agents tab: the team's ring-first dials that no agent took. */
export const RUNG_FOR_TEAM_ROW_HINT =
  'Predictive dials rung for the whole team that no agent took: the customer did not answer, or nobody was free.';

/**
 * Whether a connect rate that cannot be quoted (null, or under its floor) is missing because the
 * agent's calls were predictive calls they took and they placed no dial of their own: then it
 * reads "—" with {@link RUNG_FOR_TEAM_SHORT}, not "Not enough calls" or "Not measured".
 * `ownDials`: the dials placed for the agent (the row's dials or attempts).
 */
export function connectRateRungForTeam(
  quotable: boolean,
  row: { calls_taken?: number } | null | undefined,
  ownDials: number | null | undefined,
): boolean {
  return !quotable && callsTaken(row) > 0 && !(typeof ownDials === 'number' && ownDials > 0);
}

/**
 * Whether a connect rate that cannot be quoted is withheld for a few dials of the agent's own
 * beside calls taken: then it reads {@link FEW_OWN_DIALS_SHORT}, since "Rung for the team" would
 * hide that they did dial, and "Not enough calls" would read wrong beside a column of calls taken.
 */
export function connectRateFewOwnDials(
  quotable: boolean,
  row: { calls_taken?: number } | null | undefined,
  ownDials: number | null | undefined,
): boolean {
  return !quotable && callsTaken(row) > 0 && typeof ownDials === 'number' && ownDials > 0;
}

/** "+ 12 calls taken", the line under a dials count; null when none were taken. */
export function callsTakenLine(row: { calls_taken?: number } | null | undefined): string | null {
  const n = callsTaken(row);
  if (n === 0) return null;
  return `+ ${formatCount(n)} ${n === 1 ? 'call' : 'calls'} taken`;
}
