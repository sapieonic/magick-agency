import { AGENCY_BREAK_DEFAULT_LIMIT_MINUTES } from '@magick-agency/contracts/agency/breaks';
import type {
  AgencyAgentLiveState,
  AgencySupervisorAgent,
} from '../types/agency-campaign';
import { SOFTPHONE_BREAK_REASON, SOFTPHONE_BREAK_REASON_LABEL } from '../types/softphone';
import { formatCount } from './format/number';
import { ON_SHIFT_STATES, stateShares } from './agency/metrics';
import { reservedBreakReasonLabel } from './agency/reservedBreakReason';
import { DOING_WORDS, STATION_COPY } from './agency/stationCopy';

/**
 * The agent floor — as pure functions, because the ordering IS the
 * feature and an ordering is a proposition, not a layout.
 *
 * ── Why risk, not the alphabet ──────────────────────────────────────────────
 * The floor exists so a supervisor can "spot trouble in seconds". A floor sorted by
 * name makes them read every tile to find the one that needs them, which is the
 * job the sort was supposed to do. So risk is the DEFAULT — "the default is what
 * gets used" — and the alphabet is the opt-in, for roll-call.
 *
 * ── Why the thresholds live here and not in JSX ─────────────────────────────
 * Every rank below is a claim about a named person ("Ravi has been in wrap-up
 * too long"), made to someone who is about to act on it. Each one is derived
 * from a timestamp and a campaign setting, and each derivation is a place to be
 * confidently wrong. They are tested rather than eyeballed.
 */

/**
 * How often the tiles repaint their time-in-state.
 *
 * One second, not `agencyClock`'s 250ms. That constant exists because a
 * *countdown*'s visible digit can lag the true boundary by nearly a full second
 * and the agent console's tolerance is one second total. Here the number counts
 * UP against thresholds measured in minutes, nobody is being held to it, and a
 * quarter-second repaint of a whole grid buys nothing.
 */
export const AGENCY_FLOOR_TICK_MS = 1_000;

/**
 * Grace beyond the campaign's configured wrap-up window before rank 1 fires.
 *
 * A wrap-up that has merely reached its deadline is not stuck: the window can
 * be held open legitimately (`wrapup_auto_return: false` waits on the agent,
 * and a required disposition holds it at `0:00` by design). Sixty seconds is
 * the margin that separates "still typing" from "walked away".
 */
export const WRAPUP_OVERRUN_GRACE_SECONDS = 60;

/** Rank 2's multiplier on average handle time. A call at 2× AHT is an outlier. */
export const CALL_OVERRUN_AHT_MULTIPLE = 2;

/**
 * The minutes a break may run before rank 3 (LF6, LF20): its reason's limit, else the floor's one
 * rule, 30 minutes (`AGENCY_BREAK_DEFAULT_LIMIT_MINUTES`).
 */
export function breakLimitMinutesOf(limit: number | null | undefined): number {
  return typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? limit : AGENCY_BREAK_DEFAULT_LIMIT_MINUTES;
}

/**
 * The risk ranking, worst first. **The order is load-bearing** and is pinned
 * literally in the tests rather than derived, because a reorder is a decision
 * someone made and should break a test rather than quietly change which agent a
 * supervisor looks at first.
 *
 * Ranked by *what a supervisor should do about it*, not by severity — the same
 * principle as the health strip's `AGENCY_STALL_PRIORITY`:
 *
 * 1. `wrapup_overrun`  — an agent held out of the pool by a write-up nobody is
 *                        doing. Costs the campaign an agent AND leaves an
 *                        attempt undispositioned. This is the one the
 *                        force-return control exists for.
 * 2. `call_overrun`    — a conversation running far past normal. Might need a
 *                        supervisor; might be a stuck leg.
 * 3. `long_break`      — a break past its reason's limit, or the floor's 30
 *                        minutes for a reason with none (LF6).
 * 4. `disconnected`    — the station socket is gone. Last, among the warnings,
 *                        because it is the one where the agent may already know
 *                        and be reconnecting.
 * 5. `none`            — everyone else, by name.
 */
export const AGENCY_FLOOR_RISK_ORDER = [
  'wrapup_overrun',
  'call_overrun',
  'long_break',
  'disconnected',
  'none',
] as const;

export type AgencyFloorRisk = (typeof AGENCY_FLOOR_RISK_ORDER)[number];

/** Rank index, 0 = worst. `none` is last and is the only non-warning rank. */
export const AGENCY_FLOOR_RISK_RANK: Record<AgencyFloorRisk, number> = Object.fromEntries(
  AGENCY_FLOOR_RISK_ORDER.map((risk, index) => [risk, index]),
) as Record<AgencyFloorRisk, number>;

/** Ranks 1–4 carry a warning glyph; `none` does not. */
export function isWarningRisk(risk: AgencyFloorRisk): boolean {
  return risk !== 'none';
}

/** The campaign/stats inputs the thresholds are measured against. */
export interface FloorThresholds {
  /**
   * The campaign's configured wrap-up window, in seconds.
   *
   * `null`/`undefined` means the campaign has no window, so **rank 1 cannot
   * fire**: there is no deadline for a wrap-up to have overrun. A wrap-up on
   * such a campaign ends when the agent ends it.
   */
  wrapupSeconds?: number | null;
  /**
   * Average handle time in seconds, from the stats payload.
   *
   * ── What rank 2 does when this is `null` ──────────────────────────────────
   * **It does not fire.** There is no threshold to compare against, and the
   * alternatives are both worse. Inventing a default (say, 300s) would
   * manufacture a warning about a real person from a number nobody measured —
   * and it would do it precisely on a new campaign, where `aht_seconds` is null
   * because too few calls have completed, which is also when every call looks
   * long relative to a guess. Falling back to a *longer* arbitrary number just
   * moves the lie.
   *
   * Not flagging is the safe answer: the tile still shows the state and a live
   * ticking duration, so a supervisor scanning the floor can still see a call at
   * 40 minutes. What they don't get is the console asserting it is abnormal
   * when the console has no idea what normal is here.
   */
  ahtSeconds?: number | null;
  /**
   * The limit of the break reason the agent is on, in minutes (LF6, LF20: the Live floor's row
   * carries it as `break_limit_minutes`). `null`/`undefined` is the floor's one rule, 30 minutes
   * ({@link breakLimitMinutesOf}); the campaign Agents tab passes none. Never the soft phone.
   */
  breakLimitMinutes?: number | null;
}

/**
 * Milliseconds this agent has been in their current state, or `null` when
 * `state_since` will not parse.
 *
 * `null` rather than `0`: a zero would render as "just now" and satisfy every
 * threshold as "fine", so an unparseable timestamp would silently clear a
 * warning. Every consumer below treats `null` as "cannot say".
 */
export function timeInStateMs(agent: AgencySupervisorAgent, now: number): number | null {
  const since = Date.parse(agent.state_since);
  if (!Number.isFinite(since)) return null;
  // Floored: a client clock a second ahead of the server would otherwise render
  // a negative duration for the first moments of every new state.
  return Math.max(0, now - since);
}

/** The analytics bucketing for `seconds_in_state` (never a raw duration — see events.ts). */
export type AgencyFloorStateBucket = 'under_60' | '1_5m' | '5_15m' | 'over_15m';

/**
 * Buckets an agent's time-in-state for `trackAgencyFloorIntervention`.
 *
 * `elapsedMs === null` — `state_since` would not parse — falls back to
 * `'under_60'` rather than adding a fifth "unknown" bucket the event's typed
 * shape does not carry; the tile itself renders a dash for the same case.
 */
export function secondsInStateBucket(elapsedMs: number | null): AgencyFloorStateBucket {
  if (elapsedMs === null) return 'under_60';
  const seconds = elapsedMs / 1000;
  if (seconds < 60) return 'under_60';
  if (seconds < 5 * 60) return '1_5m';
  if (seconds < 15 * 60) return '5_15m';
  return 'over_15m';
}

/**
 * The single highest risk this agent presents, or `'none'`.
 *
 * First match wins, in `AGENCY_FLOOR_RISK_ORDER`. One risk per tile, for the
 * same reason the health strip shows one diagnosis: a tile carrying three
 * warnings is a tile a supervisor does not act on.
 */
export function floorRisk(
  agent: AgencySupervisorAgent,
  now: number,
  thresholds: FloorThresholds,
): AgencyFloorRisk {
  const elapsedMs = timeInStateMs(agent, now);

  // 1. Stuck in wrap-up beyond the window plus its grace.
  if (agent.state === 'wrapup' && elapsedMs !== null) {
    const window = thresholds.wrapupSeconds;
    if (typeof window === 'number' && window >= 0) {
      if (elapsedMs > (window + WRAPUP_OVERRUN_GRACE_SECONDS) * 1000) return 'wrapup_overrun';
    }
  }

  // 2. On a call beyond 2× AHT. Silent when AHT is unknown — see `ahtSeconds`.
  if (agent.state === 'on_call' && elapsedMs !== null) {
    const aht = thresholds.ahtSeconds;
    if (typeof aht === 'number' && aht > 0) {
      if (elapsedMs > aht * CALL_OVERRUN_AHT_MULTIPLE * 1000) return 'call_overrun';
    }
  }

  // 3. On break beyond its reason's limit, or half an hour without one (LF6).
  //    Not the soft phone: that "break" is the agent working calls by hand
  //    (`docs/softphone.md` §2), and half an hour of it is a shift, not an agent
  //    who walked away; whatever limit is passed, it never applies there. The
  //    mobile app's device-away break IS flagged: half an hour with the app in
  //    the background is exactly an agent worth a supervisor's look. So is its
  //    phone-call pause (IQ51): an ordinary break, and half an hour of a personal
  //    call on shift is worth one too.
  if (agent.state === 'break' && !isOnSoftphone(agent) && elapsedMs !== null) {
    if (elapsedMs > breakLimitMinutesOf(thresholds.breakLimitMinutes) * 60_000) return 'long_break';
  }

  /*
   * 4. Heartbeat lost.
   *
   * `=== false`, and it must stay `=== false`. `connected` is `null` when the server's
   * Redis read faulted, and `!agent.connected` — the natural thing to type —
   * would turn that fault into a floor full of agents reported as dropped, on
   * the exact screen a supervisor uses to decide who to chase. A degraded read
   * is not evidence of a disconnection. Same rule as `concurrency_in_use`.
   */
  if (agent.connected === false) return 'disconnected';

  return 'none';
}

/**
 * What the warning glyph means, in one clause. `null` for `none`.
 *
 * Phrased as an observation rather than an instruction: the console can see that
 * a wrap-up has overrun, but it cannot know whether the right response is a tap
 * on the shoulder or a force-return.
 */
export const AGENCY_FLOOR_RISK_NOTE: Record<AgencyFloorRisk, string | null> = {
  wrapup_overrun: 'Wrap-up has run past this campaign’s window.',
  call_overrun: 'On a call far longer than this campaign’s average.',
  long_break: `On break for more than ${AGENCY_BREAK_DEFAULT_LIMIT_MINUTES} minutes.`,
  // Plain words (AS15), as Live floor says it; how long, where the row knows, is `disconnectedWords`.
  disconnected: 'Disconnected.',
  none: null,
};

/**
 * A floor row as the drawer and the Agents tab read it: the campaign floor's row, and since when its
 * screen has been disconnected where the read knows (Live floor's floor read carries
 * `disconnected_since`, BE-11; the campaign floor's stats read does not).
 */
export type FloorAgentRow = AgencySupervisorAgent & { disconnected_since?: string | null };

/** "for 2 min", "for under a minute": how long since `since` at `nowMs`; null when it cannot be read. */
export function disconnectedFor(since: string | null | undefined, nowMs: number): string | null {
  const at = since ? Date.parse(since) : Number.NaN;
  if (!Number.isFinite(at)) return null;
  const minutes = Math.floor(Math.max(0, nowMs - at) / 60_000);
  return minutes < 1 ? 'for under a minute' : `for ${formatCount(minutes)} min`;
}

/**
 * How long the agent's screen has been disconnected, in plain words (BE-11, AS15), on the server's
 * clock: "Disconnected for 2 min", "Disconnected for under a minute"; "Disconnected" alone when the
 * read does not say since when (the campaign floor's read, an older server, or right after a
 * restart: the server holds the time in memory only).
 */
export function disconnectedWords(since: string | null | undefined, nowMs: number): string {
  const time = disconnectedFor(since, nowMs);
  return time === null ? 'Disconnected' : `Disconnected ${time}`;
}

/**
 * {@link AGENCY_FLOOR_RISK_NOTE} for one agent: a long break names its reason's limit (LF6), "Past
 * the 15-minute limit for Tea.", and keeps the 30-minute sentence for a reason with none.
 */
export function floorRiskNote(risk: AgencyFloorRisk, breakLimitMinutes?: number | null, breakLabel?: string | null): string | null {
  if (risk !== 'long_break' || typeof breakLimitMinutes !== 'number') return AGENCY_FLOOR_RISK_NOTE[risk];
  return `Past the ${formatCount(breakLimitMinutesOf(breakLimitMinutes))}-minute limit for ${breakLabel ?? 'this break'}.`;
}

/**
 * The same risk as a *column-width* label — what the row's Actions cell shows.
 *
 * Two labels for one fact, deliberately. {@link AGENCY_FLOOR_RISK_NOTE} is the
 * sentence, and it stays: it is the cell's `title` and the drawer's wording, so
 * the short form is never the only carrier of what is wrong. What the table
 * needs beside it is something that fits a 200px column and is legible at a
 * glance down a floor of thirty — "2× AHT" is read as a scan, the sentence is
 * read once the supervisor has stopped on that row.
 */
export const AGENCY_FLOOR_RISK_FLAG: Record<AgencyFloorRisk, string | null> = {
  wrapup_overrun: 'Past wrap-up',
  call_overrun: '2× AHT',
  long_break: 'Long break',
  disconnected: 'Disconnected',
  none: null,
};

/**
 * The same risk again, as a clause that completes "N agents need a look — …".
 *
 * Written to read as a list item rather than a sentence, because the summary
 * joins several of them. Kept beside the other two labels so a change to what a
 * rank *means* is made in one place.
 */
export const AGENCY_FLOOR_RISK_CLAUSE: Record<AgencyFloorRisk, string | null> = {
  wrapup_overrun: 'past the wrap-up window',
  call_overrun: 'on a call past twice the handle-time average',
  // The campaign Agents tab's summary: its rows carry no limit, so its rule is the floor's 30 minutes.
  long_break: `on a break longer than ${AGENCY_BREAK_DEFAULT_LIMIT_MINUTES} minutes`,
  disconnected: 'disconnected',
  none: null,
};

/**
 * The floor's warnings as one sentence — the summary card's pill.
 *
 * `null` when nobody is flagged, which is the case that must render nothing at
 * all: a pill reading "0 agents need a look" is a warning-coloured box that says
 * there is no warning, and a supervisor learns to skip the box rather than read
 * it.
 *
 * Counted from the RANKED floor rather than re-derived, so the pill and the rows
 * can never disagree about who is flagged — one agent carries exactly one risk
 * (`floorRisk` is first-match-wins), so the clause counts sum to the head count.
 */
export function floorRiskSummary(ranked: readonly RankedFloorAgent[]): string | null {
  const flagged = ranked.filter((entry) => isWarningRisk(entry.risk));
  if (flagged.length === 0) return null;

  const head = flagged.length === 1 ? '1 agent needs a look' : `${formatCount(flagged.length)} agents need a look`;

  // One flagged agent gets the bare clause: "1 agent needs a look — 1 past the
  // wrap-up window" says the same number twice.
  const only = flagged[0];
  if (flagged.length === 1 && only) return `${head} — ${AGENCY_FLOOR_RISK_CLAUSE[only.risk]}.`;

  const clauses = AGENCY_FLOOR_RISK_ORDER.flatMap((risk) => {
    if (risk === 'none') return [];
    const count = flagged.filter((entry) => entry.risk === risk).length;
    if (count === 0) return [];
    return [`${formatCount(count)} ${AGENCY_FLOOR_RISK_CLAUSE[risk]}`];
  });
  return `${head} — ${clauses.join(', ')}.`;
}

/**
 * A ringing call (`reserved`: a call is being put through, the customer not yet connected), in the
 * station's own words (AS1 and LF42, Manas 2026-12-19: one state, one word and one colour on the
 * station, Live floor and the campaign's lists). Its colour is the palette's `st-coming`.
 */
export const CALL_COMING_LABEL = STATION_COPY.comingTitle;

/** Plain-language state names. The wire enum never reaches a supervisor. */
export const AGENCY_FLOOR_STATE_LABELS: Record<AgencyAgentLiveState, string> = {
  offline: 'Offline',
  available: 'Available',
  reserved: CALL_COMING_LABEL,
  on_call: 'On a call',
  wrapup: 'Wrapping up',
  break: 'On break',
};

/** The floor's label for an agent on an inbound call (P2). */
export const INBOUND_CALL_FLOOR_LABEL = 'Inbound call';

/**
 * IQ56: what the floor says of an agent whose phone's station did not declare `caps=inbound`
 * (an app build older than inbound calls): never offered a caller, never counted as one who
 * could take one. The tag's short text and its full label (tooltip, screen reader).
 */
export const APP_CANNOT_TAKE_INBOUND_LABEL = 'App can’t take inbound calls — update the app';
export const APP_CANNOT_TAKE_INBOUND_TAG = 'Update app';

/**
 * Whether the floor marks the agent with {@link APP_CANNOT_TAKE_INBOUND_LABEL}: a phone
 * (`client_kind: 'mobile'`) whose live station said it cannot take inbound calls
 * (`can_take_inbound: false`). Nothing for `true`, and nothing for `null` (no live station this
 * process holds: nothing is known, so nothing is claimed).
 */
export function cannotTakeInbound(agent: Pick<AgencySupervisorAgent, 'client_kind' | 'can_take_inbound'>): boolean {
  return agent.client_kind === 'mobile' && agent.can_take_inbound === false;
}
/** The floor's label for an agent who owes an ended inbound call's outcome (`inbound_outcome_owed`). */
export const INBOUND_WRAPUP_FLOOR_LABEL = 'Wrapping up an inbound call';

/**
 * Whether this agent's break is the soft phone (`break` with the reserved reason
 * `soft_phone`, SP7): pacing cannot reserve them, but they are working.
 */
export function isOnSoftphone(agent: Pick<AgencySupervisorAgent, 'state' | 'break_reason'>): boolean {
  return agent.state === 'break' && agent.break_reason === SOFTPHONE_BREAK_REASON;
}

/**
 * The agent's state as the floor and the drawer write it: the state, and a
 * break's reason code beside it — except the reserved breaks, which are named for
 * what they are: the soft phone rather than an idle "On break · soft_phone", the
 * mobile app's device-away break as "Away (app in background)", and its cellular-call
 * pause (IQ51) as "On a phone call".
 *
 * Whether a soft-phone agent is on a call right now is not on the wire
 * (`AgencySupervisorAgent` carries the session's state and reason only), so the
 * label says where they are and nothing it cannot know.
 *
 * An agent offered or connected to an inbound call (`on_inbound_call`, P2) reads "Inbound call"
 * whatever the state beneath it says (`reserved` while the call is offered, `on_call` once
 * connected): it is the one thing a supervisor needs to know about them; the row's dot still
 * follows the state, so an offered call is Call coming's colour (LF42). An inbound call that
 * ended and owes its outcome (`inbound_outcome_owed`) reads "Wrapping up an inbound call" while the
 * agent is in wrap-up: the supervisor's "Close and make available" acts on it.
 */
export function floorStateLabel(
  agent: Pick<AgencySupervisorAgent, 'state' | 'break_reason'>
    & Partial<Pick<AgencySupervisorAgent, 'on_inbound_call' | 'inbound_outcome_owed'>>,
): string {
  if (agent.on_inbound_call) return INBOUND_CALL_FLOOR_LABEL;
  if (agent.state === 'wrapup' && owesInboundOutcome(agent)) return INBOUND_WRAPUP_FLOOR_LABEL;
  if (isOnSoftphone(agent)) return SOFTPHONE_BREAK_REASON_LABEL;
  const label = AGENCY_FLOOR_STATE_LABELS[agent.state];
  if (agent.state !== 'break' || !agent.break_reason) return label;
  // A reserved break is named for what it is: the mobile app's `device_away` reads
  // "Away (app in background)" and its `phone_call` "On a phone call", never
  // "On break · device_away".
  return reservedBreakReasonLabel(agent.break_reason) ?? `${label} · ${agent.break_reason}`;
}

/**
 * The order the state summary reads in — busiest first, `offline` last.
 *
 * Not the wire enum's order and not alphabetical: a supervisor glancing at the
 * line wants "who is working" before "who is not", and `offline` on a live
 * floor is usually a stale row rather than news.
 */
const STATE_SUMMARY_ORDER: readonly AgencyAgentLiveState[] = [
  'on_call',
  'wrapup',
  'reserved',
  'available',
  'break',
  'offline',
] as const;

/**
 * The states that count as being ON SHIFT — every one but `offline`.
 *
 * ── The server's rule ────────────────────────────────────────────────────────
 * An agent who signed out is not on shift — the server's own `shift_seconds` excludes
 * `offline` (`foldOccupancy`), so including it here diluted every share by signed-out
 * time. This tab used to do the opposite: `offline` landed in the stacked bar and in
 * the total every other state's share was taken of.
 *
 * A signed-out agent is still a ROW in the table below — this governs the bar
 * and the readouts, which are about the floor as it stands.
 */
// One declaration for the rail, this tab and the per-agent occupancy bar
// (`agency/metrics.ts`); it is STATE_SUMMARY_ORDER without `offline`.

/**
 * A state's words in {@link stateSummary}'s line, after its count: the label in lower case, except
 * a ringing call, which reads "2 with a call coming" (the station's own words, `DOING_WORDS`), never
 * "2 call coming".
 */
function summaryWords(state: AgencyAgentLiveState): string {
  return state === 'reserved' ? DOING_WORDS.reserved : AGENCY_FLOOR_STATE_LABELS[state].toLowerCase();
}

/**
 * `agents_by_state` as one readable line — "3 on a call · 2 available".
 *
 * ── Why zeroes are dropped ──────────────────────────────────────────────────
 * The server seeds **every** state with a zero, so a faithful rendering is six
 * entries of which four are usually `0`. The two that matter then have to be
 * found rather than read. Dropping the zeroes is safe here in a way it is not
 * elsewhere on this screen: this is a total record, so an absent state is
 * provably "nobody in it" rather than "not measured".
 *
 * Returns `null` when the payload carried no counts at all — which is the case
 * that must not render as an empty floor. See the `undefined` branch in
 * `AgentFloor`, where this line is the only thing left standing.
 */
export function stateSummary(
  byState: Partial<Record<AgencyAgentLiveState, number>> | undefined,
): string | null {
  if (!byState) return null;
  const parts = STATE_SUMMARY_ORDER.flatMap((state) => {
    const count = byState[state];
    if (typeof count !== 'number' || count <= 0) return [];
    return [`${formatCount(count)} ${summaryWords(state)}`];
  });
  return parts.length > 0 ? parts.join(' · ') : null;
}

/** One band of the summary card's stacked bar, and one row of its legend. */
export interface FloorStateSlice {
  state: AgencyAgentLiveState;
  label: string;
  count: number;
  /** Share of the floor as a percentage, 0–100. The bar's width. */
  pct: number;
}

/**
 * `agents_by_state` as the bands of the stacked bar, busiest first.
 *
 * Zeroes are dropped for the same reason {@link stateSummary} drops them, with
 * one extra: a zero-width band is a rounding accident away from a 1px sliver of
 * a colour nobody is in. They are not *forgotten* — {@link floorZeroStates}
 * gives them back as a single quiet line, so the legend still accounts for all
 * six states.
 *
 * Returns `[]` when the payload carried no counts at all, which is the case that
 * must not draw an empty bar: an absent roll-up is "we don't know", and a bar
 * with no bands in it reads as "nobody is here".
 */
export function floorStateSlices(
  byState: Partial<Record<AgencyAgentLiveState, number>> | undefined,
): FloorStateSlice[] {
  // `ON_SHIFT_STATES`, not every state: see its note. `offline` in the bar puts
  // signed-out agents in the denominator every other band is a share of.
  return stateShares(byState, ON_SHIFT_STATES).shares.map(({ state, value, share }) => ({
    state,
    label: AGENCY_FLOOR_STATE_LABELS[state],
    count: value,
    pct: share,
  }));
}

/**
 * The states nobody is in, as one trailing legend item — "Reserved 0 · Offline 0".
 *
 * Collapsed rather than given a swatch each, because a legend is read to find a
 * colour and four of these have no colour on screen to find. `null` when every
 * state is occupied, or when there is no roll-up to speak for.
 */
export function floorZeroStates(
  byState: Partial<Record<AgencyAgentLiveState, number>> | undefined,
): string | null {
  if (!byState) return null;
  const empty = STATE_SUMMARY_ORDER.filter((state) => byState[state] === 0);
  if (empty.length === 0) return null;
  return empty.map((state) => `${AGENCY_FLOOR_STATE_LABELS[state]} 0`).join(' · ');
}

/**
 * The console's ONE count of agents on shift: the floor's rows in an `ON_SHIFT_STATES` state,
 * so everyone but the `offline` (a station that dropped and has not been reaped yet).
 * The floor's "N on shift", the Agents tab's badge and the stall banner's "N agents on
 * shift" all read it, so the three cannot disagree. Counting `agents.length` put two
 * signed-out agents on the badge and the banner above a floor that said "0 of 0 on shift".
 *
 * `null` when the payload carries no rows: that is "not known", never "nobody".
 */
export function agentsOnShift(agents: readonly Pick<AgencySupervisorAgent, 'state'>[] | null | undefined): number | null {
  if (!agents) return null;
  return agents.filter((agent) => ON_SHIFT_STATES.includes(agent.state)).length;
}

/** The summary card's right-hand readouts, plus the scale the row bars share. */
export interface FloorTotals {
  /** Everyone at a station on this campaign — the readouts' denominator. */
  onShift: number;
  /** Free to take a call right now. */
  available: number;
  /** Calls handled this shift, across the floor. */
  handled: number;
  /** `handled / onShift`, or `null` on an empty floor rather than a NaN. */
  perAgent: number | null;
  /** The busiest agent's count — what each row's bar is drawn against. */
  busiest: number;
}

/**
 * The floor's own arithmetic, from the roster rather than the roll-up.
 *
 * `agents_by_state` would give the same `available` — the server tallies it from this
 * very array — but `handled` and `busiest` are only in the rows, and taking two
 * of the four numbers from one source and two from another is how a card ends up
 * saying "3 of 9" above a table of eight.
 */
export function floorTotals(agents: readonly AgencySupervisorAgent[]): FloorTotals {
  /*
    `handled` and `busiest` deliberately range over EVERY agent, `onShift` does
    not: calls a person took before they logged out are calls they took, and
    dropping them would make the floor's total shrink as people go home.
  */
  const onShift = agentsOnShift(agents) ?? 0;
  const available = agents.filter((agent) => agent.state === 'available').length;
  const handled = agents.reduce((sum, agent) => sum + (agent.calls_handled || 0), 0);
  const busiest = agents.reduce((max, agent) => Math.max(max, agent.calls_handled || 0), 0);
  return { onShift, available, handled, perAgent: onShift > 0 ? handled / onShift : null, busiest };
}

/**
 * How long the fallback identifier is when the API could not resolve a name.
 *
 * Long enough to be unambiguous on a floor of a few dozen, short enough not to
 * dominate the tile.
 */
/**
 * The two fields the name fallback needs, and nothing else.
 *
 * ── Why this is structural rather than `AgencySupervisorAgent` ─────────────
 * The API enriches an agent id into a name on several payloads now — the live
 * floor, the attempts spine, and the roster read — and every one of them has the
 * same pair of fields for the same reason (the server has no user table, so
 * the id is all it can serve). Typing the helper on the *floor's* row would force
 * a second copy of {@link agentDisplayName} for each new payload, and a second
 * copy is a second answer to "what do we call somebody the API could not resolve".
 * That question has one right answer and it is below.
 */
export interface NamedAgent {
  agent_user_id: string;
  agent_name: string | null;
}

export const AGENT_ID_FALLBACK_LENGTH = 8;

/**
 * What the tile calls this person.
 *
 * **`agent_name: null` means the API could not resolve them** — a deleted user,
 * or an id from outside this tenant. The API sends `null` rather than a
 * placeholder precisely so this decision is made here, and there are two
 * tempting wrong answers:
 *
 * - **Blank.** A nameless tile is a tile a supervisor cannot act on, and it
 *   looks like a rendering bug rather than a fact about the data.
 * - **"Unknown".** Indistinguishable from a real name in a list, un-searchable,
 *   and identical for every unresolved agent — so two of them collapse into
 *   what reads as one person listed twice.
 *
 * So: a shortened `agent_user_id`, marked as an id. It is ugly on purpose. It
 * is also the only string on hand that is *true* and *distinct per person*,
 * which is exactly what the supervisor needs to tell two tiles apart and to
 * quote to support.
 *
 * A whitespace-only or empty name is treated as unresolved too — the API should
 * not send one, but rendering it would produce the blank tile above.
 */
export function agentDisplayName(agent: NamedAgent): string {
  const name = agent.agent_name?.trim();
  if (name) return name;
  return `Agent ${agent.agent_user_id.slice(0, AGENT_ID_FALLBACK_LENGTH)}`;
}

/** True when the tile is showing a fallback id rather than a resolved name. */
export function hasResolvedName(agent: NamedAgent): boolean {
  return Boolean(agent.agent_name?.trim());
}

/** How the floor is ordered. Risk is the default; the alphabet is opt-in. */
export type AgencyFloorSort = 'risk' | 'name';

export interface RankedFloorAgent {
  agent: AgencySupervisorAgent;
  risk: AgencyFloorRisk;
  /** What the tile calls them — also the alphabetical sort key. */
  displayName: string;
  /** Time in the current state, or `null` when `state_since` will not parse. */
  elapsedMs: number | null;
}

/**
 * Rank and order the floor.
 *
 * `risk`: rank ascending, then **longest-in-state first within a warning rank**
 * — of two overrunning wrap-ups the 12-minute one is the one to look at — then
 * by name, then by session id so the order is total and a poll cannot reshuffle
 * two tiles that compare equal. Rank 5 skips the duration tie-break entirely and
 * goes straight to the name, which is what the floor's design calls for.
 *
 * `name`: display name, then session id. Roll-call.
 *
 * The input array is never mutated — it comes straight off the poll response and
 * the page re-reads it.
 */
export function rankFloor(
  agents: readonly AgencySupervisorAgent[],
  now: number,
  thresholds: FloorThresholds,
  sort: AgencyFloorSort = 'risk',
): RankedFloorAgent[] {
  const ranked: RankedFloorAgent[] = agents.map((agent) => ({
    agent,
    risk: floorRisk(agent, now, thresholds),
    displayName: agentDisplayName(agent),
    elapsedMs: timeInStateMs(agent, now),
  }));

  const byName = (a: RankedFloorAgent, b: RankedFloorAgent) =>
    a.displayName.localeCompare(b.displayName) || a.agent.session_id.localeCompare(b.agent.session_id);

  if (sort === 'name') return ranked.sort(byName);

  return ranked.sort((a, b) => {
    const rankDelta = AGENCY_FLOOR_RISK_RANK[a.risk] - AGENCY_FLOOR_RISK_RANK[b.risk];
    if (rankDelta !== 0) return rankDelta;
    // Within a warning rank, worst-first means longest-in-state first. An
    // unparseable `state_since` sorts last of its rank rather than first: it is
    // "we can't say", and putting it at the head would push a real 12-minute
    // overrun below a tile carrying no duration at all.
    if (a.risk !== 'none') {
      const aMs = a.elapsedMs ?? -1;
      const bMs = b.elapsedMs ?? -1;
      if (aMs !== bMs) return bMs - aMs;
    }
    return byName(a, b);
  });
}

/**
 * Whether the force-return control is offered for this session.
 *
 * **`wrapup`, or an inbound outcome owed.** The route is the one thing that can end a
 * held wrap-up, and that is all it is for; offering it against an `available` or
 * `on_call` session would advertise an action the server will refuse. The one other
 * state it serves is an agent who owes an inbound call's outcome while on a break (a
 * restart rehydrates them onto `break`): the server closes that call's outcome as it
 * would from a wrap-up ({@link owesInboundOutcome}). Note this is deliberately NOT
 * gated on `wrapup_overrun` — a supervisor may know the agent has left for the
 * day thirty seconds in, and the console making them wait out a grace period it
 * invented would be the console overruling them.
 *
 * Permission is the caller's to check and is **not** folded in here: the UI gate
 * must be `hasPermission(role, 'agency.supervise')`, matching the API's
 * `requirePermission('agency.supervise')` exactly, or the button 403s on click.
 */
export function canForceAvailable(agent: AgencySupervisorAgent): boolean {
  return agent.state === 'wrapup' || owesInboundOutcome(agent);
}

/**
 * The agent owes the outcome of an inbound call that ended after they took it
 * (`inbound_outcome_owed`, docs/inbound.md §6): in an inbound wrap-up, or on a break (a restart
 * rehydrates them there). Force-available then closes that call's outcome as lapsed ("closed by a
 * supervisor") and returns them, whatever their state, so the drawer offers it as "Close and make
 * available" with its own confirm (SWE-N6).
 */
export function owesInboundOutcome(
  agent: Partial<Pick<AgencySupervisorAgent, 'inbound_outcome_owed'>>,
): boolean {
  return agent.inbound_outcome_owed === true;
}

/** The inbound force-return copy: the trigger, the confirm and the outcomes. */
export const INBOUND_FORCE_AVAILABLE = {
  trigger: 'Close and make available',
  title: 'Close this inbound call and make the agent available?',
  message:
    '{name} hasn’t saved the outcome of an inbound call yet. The call is closed with no outcome, recorded as closed by '
    + 'a supervisor, and {name} goes straight back into the pool and can be sent a new call immediately. The outcome '
    + 'can’t be filled in afterwards.',
  /** Added to the message for an agent on a break: making them available ends it. */
  onBreak: '{name} is on a break: this ends it.',
  /** Not the trigger's words, as the campaign confirm's (a restatement, never the same button twice). */
  confirmLabel: 'Close the call and return them',
  done: '{name} is available again. Their inbound call is closed.',
  /** The server would not close the call (one that predates closing an inbound wrap-up answers `inbound_call_live`). */
  refused: '{name} still owes this inbound call’s outcome and it couldn’t be closed. Ask them to save it, then try again.',
} as const;

export function inboundForceAvailableCopy(
  key: 'message' | 'done' | 'refused',
  displayName: string,
  state?: AgencySupervisorAgent['state'],
): string {
  const text = key === 'message' && state === 'break'
    ? `${INBOUND_FORCE_AVAILABLE.message} ${INBOUND_FORCE_AVAILABLE.onBreak}`
    : INBOUND_FORCE_AVAILABLE[key];
  return text.replaceAll('{name}', displayName);
}

/**
 * Mode B: force-available refused `409 agent_away_ring`. The agent is on `away_ring` (away from the
 * app, their phone ringing for inbound callers), so there is no station to return them to.
 */
export const AGENT_AWAY_RING_FORCE_REFUSED = 'They’re away from the app; their phone rings for inbound calls.';

/** Free-text reason cap, mirroring the API's `forceAvailableSchema`. */
export const FORCE_AVAILABLE_REASON_MAX = 1000;

/**
 * The destructive-confirm copy.
 *
 * It names the consequence **in the supervisor's terms**, which the API's route
 * comment spells out: the attempt is left `no_disposition`, identical to what
 * the reaper's sweep would have written. A confirm that said only "return this
 * agent to the pool" would hide the part that matters — the call this agent was
 * writing up loses its outcome, permanently, and that outcome is what the
 * campaign's reporting is made of.
 */
export const FORCE_AVAILABLE_CONFIRM = {
  title: 'End this wrap-up and return the agent?',
  /**
   * `{name}` is substituted by `forceAvailableConfirmMessage` so the sentence
   * names the person rather than "this agent" — a supervisor clicking through a
   * grid of tiles should see which one they are about to act on.
   */
  message:
    '{name} goes straight back into the pool and can be sent a new call immediately. '
    + 'The call they were writing up is left with no disposition — the same outcome the '
    + 'system records when a wrap-up is abandoned — and that cannot be filled in afterwards.',
  /**
   * Deliberately NOT the same string as the drawer's trigger ("End wrap-up").
   * The page's own precedent is Stop → "Stop campaign": the confirm restates
   * the action in fuller terms, so a supervisor who has read past the trigger
   * is not asked to click the identical word twice and cannot mistake the
   * dialog for the button they just pressed.
   */
  confirmLabel: 'End wrap-up and return',
} as const;

export function forceAvailableConfirmMessage(displayName: string): string {
  return FORCE_AVAILABLE_CONFIRM.message.replace('{name}', displayName);
}

/**
 * The width of a row's handled-calls bar, as a percentage of the busiest agent.
 *
 * Here rather than in `AgentFloor`'s row for the reason every derivation on this
 * surface is: a clamped division inlined into JSX is a claim about a person's
 * shift that no test can reach. `0` for a floor where nobody has handled
 * anything is correct and is not a null — nobody's bar is longer than anybody
 * else's, so every bar is empty.
 *
 * Clamped because `busiest` is a maximum over the SAME array: a row can only
 * exceed it if a caller passes a mismatched pair, and a bar wider than its track
 * is a rendering artefact rather than a fact worth showing.
 */
export function handledShare(handled: number | undefined, busiest: number): number {
  if (!Number.isFinite(busiest) || busiest <= 0) return 0;
  const value = typeof handled === 'number' && Number.isFinite(handled) ? handled : 0;
  return Math.max(0, Math.min(100, (value / busiest) * 100));
}

/**
 * `12.4 per agent`, or `null` when there is no floor to average over.
 *
 * One decimal, and never `0.0 per agent` off an empty floor — that reads as a
 * measurement of a floor that is not there.
 */
export function perAgentLabel(perAgent: number | null): string | null {
  return perAgent === null ? null : `${perAgent.toFixed(1)} per agent`;
}
