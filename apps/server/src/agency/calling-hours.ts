import {
  instantForLocalTime,
  isoDowOf,
  isUsableTimezone,
  localParts,
} from '@magick-agency/domain/zone-clock';
import type { AgencyCampaignRecord, AgencyContactRecord } from '../db/models/agency.model.js';

/**
 * The wall-clock primitives live in `@magick-agency/domain/zone-clock` (the repo's one reader,
 * shared with the inbound route schedule); re-exported here for the campaign validator and the
 * report schedule, which judge zones by the same rule the dial-time gate does.
 */
export { isUsableTimezone, localParts };
export type { LocalParts } from '@magick-agency/domain/zone-clock';

/**
 * ─── AGENCY DIALER — CALLING HOURS, IN THE CUSTOMER'S TIMEZONE ────
 *
 * **The window is evaluated in the CONTACT's timezone, not the campaign's and not
 * the server's.** A campaign configured 09:00–20:00 running from an ap-south-1
 * replica against a roster of US numbers would otherwise dial at 03:30 local, and
 * the config would look correct on every screen.
 *
 * The contact's zone comes from a **mapped CSV column only** and is never
 * inferred from the area code (NANP prefixes cross zone boundaries and number
 * portability decoupled prefix from location); absent or unusable, the campaign
 * default applies. That fallback is an honest default, not an inference.
 *
 * Pure and total. `now` is a parameter rather than an ambient `new Date()` because
 * a clock-derived instant cannot be asserted with an exact value otherwise,
 * and **nothing here throws** — a bad timezone string arrives from a customer CSV,
 * and a `RangeError` escaping into the pacing tick would take the whole campaign
 * down rather than the one contact. Unusable input is reported as `unresolvable`,
 * which the gate turns into "do not dial", never into "dial".
 *
 * ── `calling_days` is ISO-8601: 1=Mon … 7=Sun. `0` is REJECTED ───────────────
 *
 * The column's default `'{1,2,3,4,5}'` is Mon–Fri under **both** Postgres `dow`
 * (0=Sun…6=Sat) and `isodow` (1=Mon…7=Sun), so the ambiguity is undetectable by
 * testing the default and would surface as an off-by-one on Sundays months later.
 * It is fixed here as ISO-8601, and `0` is rejected rather than read as Sunday:
 * a caller sending `0` believes `dow`, so accepting it means we and they disagree
 * about which days the campaign runs. The campaign-config validator and the
 * console's day picker follow this one definition.
 */

/**
 * The tenant's calling ceiling (docs/security.md SEC10, SEC11): the hours of the customer's day
 * no call may be placed outside, every day of the week, whatever window a campaign or an account
 * sets. `HH:MM[:SS]`, `start < end` (a same-day stretch: a ceiling that wraps midnight, or is
 * empty, cannot be read and closes every window it is attached to). The platform's is 08:00–19:00
 * (SEC-B); a super admin may set another per tenant (`tenant_dialling_policy`).
 */
export interface CallingCeiling {
  start: string;
  end: string;
}

/** Everything the window predicate needs, resolved. */
export interface CallingWindow {
  /** `HH:MM` or `HH:MM:SS` — Postgres renders a `TIME` column as the latter. */
  start: string;
  end: string;
  /** ISO-8601 day numbers, 1=Mon…7=Sun. */
  days: number[];
  /** IANA zone the window is evaluated in. */
  timezone: string;
  /**
   * SEC11: the tenant's calling ceiling, evaluated in the same zone. Set, the window is open only
   * where BOTH it and the ceiling are (their intersection): nothing widens the ceiling, so a
   * campaign window of 00:00–24:00 is open 08:00–19:00. Absent or null: the window alone, which
   * only readers that place no call use (an automation's quiet hours, MV52).
   */
  ceiling?: CallingCeiling | null;
}

/**
 * `unresolvable` is deliberately NOT folded into `closed`.
 *
 * Both stop this dial, but they mean different things and the caller treats them
 * differently: `closed` has a computable next-open instant to defer the contact
 * to, while `unresolvable` has none — there is no answer to "when does a campaign
 * with an unparseable timezone next open". Collapsing them would have the gate
 * invent a next-open instant from a window it could not read.
 */
export type CallingWindowState = 'open' | 'closed' | 'unresolvable';

/**
 * Where the zone came from: the contact's mapped column, the campaign's default, or (an untagged
 * soft-phone call, which has neither, SEC13) the account's call settings.
 */
export type TimezoneSource = 'contact' | 'campaign_default' | 'account_default';

/** Which zone applies to this contact, and where it came from. */
export interface ResolvedCallingWindow extends CallingWindow {
  timezoneSource: TimezoneSource;
  /**
   * True when the contact carried a timezone we could not use and the campaign
   * default was substituted. Worth logging: it means an ingest mapping is
   * producing junk, and the symptom otherwise is calls at the wrong local time
   * for one slice of a roster.
   */
  contactTimezoneRejected: boolean;
}

/**
 * `HH:MM[:SS]` → seconds since local midnight, or null.
 *
 * **`24:00:00` is accepted and means end-of-day (86400).** Postgres' own `TIME`
 * type permits it, and it is the only way to express a window that is open all
 * day: `23:59:59` leaves a one-second hole at the end of every day, which as a
 * campaign configuration is a rounding error and as a test fixture is a flake that
 * fires once per day and looks like anything but a clock.
 */
function parseTimeOfDay(raw: string | null | undefined): number | null {
  if (typeof raw !== 'string') return null;
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(raw.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  const s = m[3] === undefined ? 0 : Number(m[3]);
  if (h === 24) return mi === 0 && s === 0 ? 86_400 : null;
  if (h > 23 || mi > 59 || s > 59) return null;
  return h * 3600 + mi * 60 + s;
}

/**
 * Validate `calling_days` as ISO-8601 day numbers. Null ⇒ the array is not
 * something we can honour, which is `unresolvable` rather than "every day".
 *
 * An empty array is VALID and means no day is dialable. It is not silently
 * widened to "all days": an operator who cleared the picker has said not to dial,
 * and reading that as seven days would dial a whole roster on a misconfiguration.
 */
function normalizeDays(days: unknown): number[] | null {
  if (!Array.isArray(days)) return null;
  const out = new Set<number>();
  for (const d of days) {
    const n = Number(d);
    // 0 is rejected on purpose: a caller sending 0 believes Postgres `dow`.
    if (!Number.isInteger(n) || n < 1 || n > 7) return null;
    out.add(n);
  }
  return [...out];
}

interface ValidWindow {
  start: number;
  end: number;
  days: number[];
  timezone: string;
}

function validate(window: CallingWindow): ValidWindow | null {
  const start = parseTimeOfDay(window.start);
  const end = parseTimeOfDay(window.end);
  const days = normalizeDays(window.days);
  if (start === null || end === null || days === null) return null;
  if (!isUsableTimezone(window.timezone)) return null;
  return { start, end, days, timezone: window.timezone };
}

/**
 * Which zone this contact's window is evaluated in.
 *
 * The contact column wins when it names a zone this runtime can evaluate;
 * otherwise the campaign default, flagged so the substitution is visible.
 */
export function resolveCallingWindow(
  campaign: Pick<AgencyCampaignRecord,
    'calling_window_start' | 'calling_window_end' | 'calling_days' | 'default_timezone'>,
  contact: Pick<AgencyContactRecord, 'timezone'>,
  /**
   * SEC11: the tenant's calling ceiling, intersected with the campaign's window. Required, so
   * every reader says whether it is asking about a dial (the ceiling) or not (null).
   */
  ceiling: CallingCeiling | null,
): ResolvedCallingWindow {
  const mapped = contact.timezone;
  const usable = isUsableTimezone(mapped);
  return {
    start: campaign.calling_window_start,
    end: campaign.calling_window_end,
    days: campaign.calling_days,
    ceiling,
    // Trimmed, because `isUsableTimezone` trims before deciding and ICU does not
    // — so an accepted-but-untrimmed value would come back `unresolvable` later,
    // which is safe but would make the two answers disagree.
    timezone: usable ? mapped!.trim() : campaign.default_timezone,
    timezoneSource: usable ? 'contact' : 'campaign_default',
    // Absent is the ordinary case (no mapped column) and is not a rejection.
    contactTimezoneRejected: mapped !== null && mapped !== undefined && mapped.trim() !== '' && !usable,
  };
}

/** An account's own calling window (`agency_call_settings`, 0110, SEC13), for a call filed under no campaign. */
export interface AccountCallingWindow {
  calling_window_start: string;
  calling_window_end: string;
  calling_days: number[];
  default_timezone: string;
}

/**
 * The window of a soft-phone call filed under no campaign (SEC13): the account's own, in its zone
 * (there is no contact and no campaign to name one), intersected with the tenant's ceiling.
 */
export function resolveAccountCallingWindow(account: AccountCallingWindow, ceiling: CallingCeiling | null): ResolvedCallingWindow {
  return {
    start: account.calling_window_start,
    end: account.calling_window_end,
    days: account.calling_days,
    ceiling,
    timezone: account.default_timezone.trim(),
    timezoneSource: 'account_default',
    contactTimezoneRejected: false,
  };
}

/**
 * The state of a window's CEILING alone at `now` (every day, the window's zone): which of the two
 * closed a window that is not open. `open` when the window carries no ceiling.
 */
export function ceilingState(window: CallingWindow, now: Date): CallingWindowState {
  const ceiling = ceilingWindowOf(window);
  if (ceiling === undefined) return 'open';
  if (ceiling === null) return 'unresolvable';
  return baseWindowState(ceiling, now);
}

/**
 * Is the window open at `now`?
 *
 * **An overnight window (`start > end`) is supported**, because the columns permit
 * it and a 20:00–02:00 campaign is a real configuration. `calling_days` gates the
 * day the window **opens**, and a window that opened on an allowed day stays open
 * across midnight regardless of whether the following day is allowed — the only
 * reading that does not chop a night in half or let a Friday-night window run into
 * a Saturday nobody enabled.
 *
 * `start == end` is an EMPTY window, not a 24-hour one. Both readings are
 * defensible from the schema; only one of them declines to dial at 03:00 because
 * of a config typo.
 */
export function callingWindowState(window: CallingWindow, now: Date): CallingWindowState {
  const ceiling = ceilingWindowOf(window);
  if (ceiling === undefined) return baseWindowState(window, now);
  // An unreadable ceiling closes the window for good (fail closed): there is no lawful hour to find.
  if (ceiling === null) return 'unresolvable';
  const base = baseWindowState(window, now);
  if (base !== 'open') return base;
  return baseWindowState(ceiling, now);
}

/**
 * The ceiling as a window of its own: every day, the window's zone. `undefined` when the window
 * carries none; `null` when it carries one that cannot be read (not `start < end`), which closes
 * the window rather than dropping the ceiling.
 */
function ceilingWindowOf(window: CallingWindow): CallingWindow | null | undefined {
  if (!window.ceiling) return undefined;
  const start = parseTimeOfDay(window.ceiling.start);
  const end = parseTimeOfDay(window.ceiling.end);
  if (start === null || end === null || start >= end) return null;
  return { start: window.ceiling.start, end: window.ceiling.end, days: [...EVERY_DAY], timezone: window.timezone };
}

const EVERY_DAY = [1, 2, 3, 4, 5, 6, 7] as const;

/** {@link CallingCeiling} is readable: both times parse and `start < end`. The super-admin route's check. */
export function isValidCallingCeiling(ceiling: CallingCeiling): boolean {
  const start = parseTimeOfDay(ceiling.start);
  const end = parseTimeOfDay(ceiling.end);
  return start !== null && end !== null && start < end;
}

/** The window without its ceiling. */
function baseOf(window: CallingWindow): CallingWindow {
  return { start: window.start, end: window.end, days: window.days, timezone: window.timezone };
}

/** {@link callingWindowState} of the window alone, its ceiling ignored. */
function baseWindowState(window: CallingWindow, now: Date): CallingWindowState {
  const w = validate(window);
  if (!w) return 'unresolvable';
  if (w.days.length === 0 || w.start === w.end) return 'closed';
  const p = localParts(w.timezone, now);
  if (!p) return 'unresolvable';

  const t = p.hour * 3600 + p.minute * 60 + p.second;
  if (w.start < w.end) {
    return w.days.includes(p.isoDow) && t >= w.start && t < w.end ? 'open' : 'closed';
  }
  // Overnight. Two arms: the evening of an allowed day, or the small hours
  // belonging to an allowed day that has already ended.
  if (w.days.includes(p.isoDow) && t >= w.start) return 'open';
  const yesterday = p.isoDow === 1 ? 7 : p.isoDow - 1;
  if (w.days.includes(yesterday) && t < w.end) return 'open';
  return 'closed';
}

/** How far past a computed opening we will hunt for the real one across a DST gap. */
const GAP_SCAN_LIMIT_MS = 4 * 60 * 60 * 1000;
const GAP_SCAN_STEP_MS = 5 * 60 * 1000;

/**
 * The next instant at or after `now` at which the window is open, or null when
 * there is none.
 *
 * This is what an out-of-hours unclaim writes to `next_attempt_at`, which
 * is why it must be the **exact** next opening and strictly in the future: with
 * `now()` the contact is re-claimed on the very next tick and a campaign whose
 * roster is all out of hours spins at 4 claims/second all night, burning agent
 * reservations on calls it will never place. Getting it right also means the
 * contact wakes at the right local time with no scheduler anywhere.
 *
 * **Null means "no opening exists"** — an empty `calling_days`, `start == end`, or
 * a window we cannot read. The caller must not treat null as "now"; it parks the
 * contact instead.
 *
 * ── Why the answer is verified rather than computed ─────────────────────────
 *
 * Across a spring-forward gap the algebra is not merely imprecise, it errs in the
 * dangerous direction. For a window opening 02:30 on a day when 02:00→03:00 is
 * skipped, the two-pass conversion lands on 01:30 local — **before** the window
 * opens — and a gate trusting it would dial an hour early, in the customer's
 * night, once a year, in a subset of zones. So every candidate is checked with
 * `callingWindowState` and stepped forward until it is genuinely open.
 *
 * A fall-back (repeated hour) needs no such care: both occurrences of the local
 * time are inside the window, so either instant is a lawful opening and picking
 * the later one merely starts up to an hour late.
 */
export function nextWindowOpen(window: CallingWindow, now: Date): Date | null {
  const ceiling = ceilingWindowOf(window);
  if (ceiling === undefined) return baseNextOpen(window, now);
  if (ceiling === null) return null;
  return nextOpenOfBoth(baseOf(window), ceiling, now);
}

/** How far ahead the intersection's search looks: the base search's own eight days, and one more. */
const INTERSECTION_HORIZON_MS = 9 * 24 * 3_600_000;

/**
 * SEC11: the first instant after `now` at which BOTH windows are open. Each step moves to the
 * next instant one of them opens and asks the other there, so it only moves forward; it gives up
 * (null: no opening, the gate parks the contact) past {@link INTERSECTION_HORIZON_MS}, which is
 * what a window that never meets the ceiling (a 20:00–23:00 campaign under 08:00–19:00) reaches.
 * Called when the window is closed at `now`, as the base search is, so the answer is after it.
 */
function nextOpenOfBoth(base: CallingWindow, ceiling: CallingWindow, now: Date): Date | null {
  const limit = now.getTime() + INTERSECTION_HORIZON_MS;
  const openAtOrAfter = (w: CallingWindow, t: Date): Date | null =>
    baseWindowState(w, t) === 'open' ? t : baseNextOpen(w, t);
  let t = now;
  for (let step = 0; step < 64 && t.getTime() <= limit; step++) {
    const a = openAtOrAfter(base, t);
    if (!a) return null;
    const b = openAtOrAfter(ceiling, a);
    if (!b) return null;
    if (b.getTime() > limit) return null;
    if (baseWindowState(base, b) === 'open') return b;
    t = b;
  }
  return null;
}

/** {@link nextWindowOpen} of the window alone, its ceiling ignored. */
function baseNextOpen(window: CallingWindow, now: Date): Date | null {
  const w = validate(window);
  if (!w) return null;
  if (w.days.length === 0 || w.start === w.end) return null;
  const p = localParts(w.timezone, now);
  if (!p) return null;

  // 8 local days, not 7: the day the search starts is usually already spent, so a
  // window that runs on exactly one weekday needs the eighth day to be reachable.
  for (let offset = 0; offset <= 8; offset++) {
    const date = new Date(Date.UTC(p.year, p.month - 1, p.day + offset));
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth() + 1;
    const day = date.getUTCDate();
    if (!w.days.includes(isoDowOf(year, month, day))) continue;

    const candidate = instantForLocalTime(w.timezone, year, month, day, w.start);
    if (!candidate) continue;
    const opened = snapForwardToOpen(window, candidate);
    if (opened && opened.getTime() > now.getTime()) return opened;
  }
  return null;
}

/**
 * Walk a candidate forward until the window is genuinely open, or give up.
 *
 * Only the DST-gap case walks at all — in the ordinary case the candidate is the
 * opening instant and the first check returns it. The step is 5 minutes because
 * not every transition is a whole hour (Lord Howe shifts 30 minutes).
 */
function snapForwardToOpen(window: CallingWindow, candidate: Date): Date | null {
  if (baseWindowState(window, candidate) === 'open') return candidate;
  for (let delta = GAP_SCAN_STEP_MS; delta <= GAP_SCAN_LIMIT_MS; delta += GAP_SCAN_STEP_MS) {
    const stepped = new Date(candidate.getTime() + delta);
    if (baseWindowState(window, stepped) === 'open') return stepped;
  }
  return null;
}

/**
 * The instant a callback asked for at `requestedAt` will actually be dialled: the
 * request itself when the window is open then, else the window's next opening after
 * it. Evaluated AT the requested instant, not now — the question is whether the
 * window is open when the agent promised, which for a callback is days away.
 *
 * Falls back to the request unchanged when the window has no next opening at all
 * (an empty `calling_days`, a `start == end` window, an unusable timezone) rather
 * than inventing a time: the pre-dial gate parks such a contact and is the
 * authority. Shared by the station's disposition route and the soft phone's.
 */
export function scheduleCallbackInWindow(window: CallingWindow, requestedAt: Date): Date {
  if (callingWindowState(window, requestedAt) === 'open') return requestedAt;
  return nextWindowOpen(window, requestedAt) ?? requestedAt;
}

/** A local calendar date as one comparable number (`20261120`). */
function dateKey(year: number, month: number, day: number): number {
  return year * 10_000 + month * 100 + day;
}

/** The longest a zone's clock jumps forward at once, with room to spare (real jumps are 1 h, at most 2 h). */
const MAX_CLOCK_JUMP_MS = 6 * 3_600_000;

/**
 * The first instant of local calendar day `year-month-day` in `timezone` (`day` may overflow the
 * month, as `Date.UTC` takes it), or null when the zone is unusable. Usually its local midnight;
 * but where the clocks jump forward AT midnight (America/Santiago on 6 Sep 2026: 23:59:59 on the
 * 5th is followed by 01:00 on the 6th) there is no midnight, and the day begins at the jump.
 * `instantForLocalTime` alone would answer an hour early there: an instant that is still the day
 * before, so a day "ending" at it would end before the last hour of itself.
 */
function firstInstantOfLocalDay(timezone: string, year: number, month: number, day: number): Date | null {
  const wanted = new Date(Date.UTC(year, month - 1, day));
  const target = dateKey(wanted.getUTCFullYear(), wanted.getUTCMonth() + 1, wanted.getUTCDate());
  const reached = (ms: number): boolean | null => {
    const p = localParts(timezone, new Date(ms));
    return p ? dateKey(p.year, p.month, p.day) >= target : null;
  };
  const midnight = instantForLocalTime(timezone, wanted.getUTCFullYear(), wanted.getUTCMonth() + 1, wanted.getUTCDate(), 0);
  if (!midnight) return null;
  const atMidnight = reached(midnight.getTime());
  if (atMidnight === null) return null;
  if (atMidnight) return midnight;
  // The midnight the zone skipped: the day begins at the jump, the first instant on that date,
  // found by halving the interval to the millisecond.
  let lo = midnight.getTime();
  let hi = lo + MAX_CLOCK_JUMP_MS;
  if (reached(hi) !== true) return null;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (reached(mid)) hi = mid;
    else lo = mid;
  }
  return new Date(hi);
}

/**
 * The instant the local calendar day holding `now` ends in `timezone` (the first instant of the
 * next local day: its midnight, or the jump where the clocks skip midnight), or null when the
 * zone is unusable. "Today" on the insights page (callbacks due today) is `[now, localDayEnd)`, so
 * a day in Asia/Kolkata ends at 18:30 UTC. Always after `now`.
 */
export function localDayEnd(timezone: string, now: Date): Date | null {
  if (!isUsableTimezone(timezone)) return null;
  const p = localParts(timezone, now);
  if (!p) return null;
  return firstInstantOfLocalDay(timezone, p.year, p.month, p.day + 1);
}

/**
 * The instant the local calendar day holding `now` began in `timezone` (its local midnight, or the
 * jump on a day whose midnight the clocks skipped), or null when the zone is unusable. With
 * {@link localDayEnd}, the agent's day on My day (`[localDayStart, localDayEnd)`, agent station
 * BE-1, holding `now`): in Asia/Kolkata it starts at 18:30 UTC the evening before.
 */
export function localDayStart(timezone: string, now: Date): Date | null {
  if (!isUsableTimezone(timezone)) return null;
  const p = localParts(timezone, now);
  if (!p) return null;
  return firstInstantOfLocalDay(timezone, p.year, p.month, p.day);
}

/**
 * When today's calling window closes: for a same-day window on a calling day, the end of the
 * window on the local date; for an overnight window, the end of the stretch open now (the small
 * hours belong to yesterday's window), else tomorrow morning's end of the window opening today.
 * Null when today has no window (not a calling day, an empty or unreadable window). The insights
 * paused headline counts callbacks due in `[now, windowEndToday)`; a result in the past (the
 * window already closed today) counts nothing.
 */
export function windowEndToday(window: CallingWindow, now: Date): Date | null {
  const ceiling = ceilingWindowOf(window);
  if (ceiling === undefined) return baseWindowEndToday(window, now);
  if (ceiling === null) return null;
  // SEC11: the earlier of the two closings; a ceiling closed for the day already ends it in the past.
  const base = baseWindowEndToday(baseOf(window), now);
  const cap = baseWindowEndToday(ceiling, now);
  if (!base || !cap) return null;
  return base.getTime() <= cap.getTime() ? base : cap;
}

/** {@link windowEndToday} of the window alone, its ceiling ignored. */
function baseWindowEndToday(window: CallingWindow, now: Date): Date | null {
  const w = validate(window);
  if (!w || w.days.length === 0 || w.start === w.end) return null;
  const p = localParts(w.timezone, now);
  if (!p) return null;
  if (w.start < w.end) {
    return w.days.includes(p.isoDow) ? instantForLocalTime(w.timezone, p.year, p.month, p.day, w.end) : null;
  }
  const t = p.hour * 3600 + p.minute * 60 + p.second;
  const yesterday = p.isoDow === 1 ? 7 : p.isoDow - 1;
  if (t < w.end && w.days.includes(yesterday)) return instantForLocalTime(w.timezone, p.year, p.month, p.day, w.end);
  return w.days.includes(p.isoDow) ? instantForLocalTime(w.timezone, p.year, p.month, p.day + 1, w.end) : null;
}
