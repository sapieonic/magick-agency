import type { AgencyAccountCallingWindow } from '../../types/call-settings';
import { TIME_RE, isUsableTimezone } from '../agency/config/callingWindow';

/**
 * Settings › Calls, "Calling hours for calls with no campaign" (docs/security.md SEC13, SEC19c):
 * the account's own window, which bounds soft-phone calls filed under no campaign. The
 * organisation's calling ceiling bounds it too: hours partly outside the ceiling are saved and
 * not used outside it; hours wholly outside it are refused, here and by the server
 * (`PUT /proxy/agency/call-settings/calling-window`).
 *
 * The section edits "Any time" (`00:00`–`24:00`, the default: only the ceiling applies) or its own
 * hours. A time input cannot hold `24:00`, so "Any time" is a choice of its own, not two times.
 */

/** The window SEC13 starts every account on: any hour, every day. */
export const ANY_TIME = { start: '00:00', end: '24:00' } as const;

export function isAnyTime(window: Pick<AgencyAccountCallingWindow, 'start' | 'end'>): boolean {
  return window.start === ANY_TIME.start && window.end === ANY_TIME.end;
}

/** `HH:MM` (or `24:00`) as minutes past midnight; NaN when it is not a time. */
function minutesOf(value: string): number {
  const match = /^(\d{2}):(\d{2})/.exec(value);
  return match ? Number(match[1]) * 60 + Number(match[2]) : Number.NaN;
}

/** A time as the section says it: `09:00` → "9:00 AM", `15:30` → "3:30 PM", `24:00` → "12:00 AM". */
export function clockLabel(value: string): string {
  const minutes = minutesOf(value);
  if (Number.isNaN(minutes)) return value;
  const hours = Math.floor(minutes / 60) % 24;
  const h12 = hours % 12 === 0 ? 12 : hours % 12;
  return `${h12}:${String(minutes % 60).padStart(2, '0')} ${hours < 12 ? 'AM' : 'PM'}`;
}

/** "9:00 AM to 9:00 PM". */
export function hoursLabel(start: string, end: string): string {
  return `${clockLabel(start)} to ${clockLabel(end)}`;
}

/**
 * Whether the window opens at some time inside the ceiling: the server's rule
 * (`windowMeetsCeiling`). An overnight window (start after end) meets it when either piece does.
 */
export function meetsCeiling(window: Pick<AgencyAccountCallingWindow, 'start' | 'end'>, ceiling: { start: string; end: string }): boolean {
  const [s, e, cs, ce] = [minutesOf(window.start), minutesOf(window.end), minutesOf(ceiling.start), minutesOf(ceiling.end)];
  if ([s, e, cs, ce].some(Number.isNaN)) return true;
  if (s < e) return s < ce && e > cs;
  return s < ce || e > cs;
}

/** Whether some of the window's hours lie outside the ceiling (they are not used). */
export function reachesOutsideCeiling(window: Pick<AgencyAccountCallingWindow, 'start' | 'end'>, ceiling: { start: string; end: string }): boolean {
  if (isAnyTime(window)) return false;
  const [s, e, cs, ce] = [minutesOf(window.start), minutesOf(window.end), minutesOf(ceiling.start), minutesOf(ceiling.end)];
  if ([s, e, cs, ce].some(Number.isNaN)) return false;
  return !(s < e && s >= cs && e <= ce);
}

export const ACCOUNT_WINDOW_COPY = {
  heading: 'Calling hours for calls with no campaign',
  description:
    'Soft-phone calls that are not filed under a campaign can only be made in these hours and on these days, in the customer’s own time. A campaign’s calls follow the campaign’s own hours.',
  anyTime: 'Any time within your organisation’s calling hours',
  ownHours: 'Only between these hours',
  start: 'From',
  end: 'To',
  days: 'Calling days',
  timezone: 'Time zone when the customer’s is not known',
  save: 'Save calling hours',
  saving: 'Saving…',
  saved: 'Calling hours saved.',
  saveFailed: 'That didn’t save. Try again in a moment.',
  timeInvalid: 'Enter a time, like 9:00 AM.',
  sameTime: 'The hours cannot start and end at the same time.',
  noDays: 'Pick at least one day.',
  timezoneInvalid: 'Use a full time zone name, like Asia/Kolkata.',
} as const;

/** "Your organisation’s calling hours are 9:00 AM to 9:00 PM in the customer’s time. Calls are never made outside them." */
export function ceilingLine(ceiling: { start: string; end: string }): string {
  if (isAnyTime(ceiling)) return 'Your organisation has no calling hours of its own set, so these hours are the only limit.';
  return `Your organisation’s calling hours are ${hoursLabel(ceiling.start, ceiling.end)} in the customer’s time. Calls are never made outside them.`;
}

/** Shown under hours that reach outside the ceiling: they are kept, but those hours are not used. */
export function clippedLine(ceiling: { start: string; end: string }): string {
  return `Calls are only made between ${hoursLabel(ceiling.start, ceiling.end)}, so the hours outside that are not used.`;
}

/** The refusal for hours wholly outside the ceiling; the server says the same. */
export function outsideCeilingLine(ceiling: { start: string; end: string }): string {
  return `These hours are all outside your organisation’s calling hours, ${hoursLabel(ceiling.start, ceiling.end)} in the customer’s time, so no call could be placed. Choose hours that overlap them.`;
}

/** The section's findings, keyed by the request's fields (`start`, `end`, `days`, `timezone`). */
export function windowFindings(window: AgencyAccountCallingWindow, ceiling: { start: string; end: string }): Record<string, string> {
  const findings: Record<string, string> = {};
  if (!isAnyTime(window)) {
    if (!TIME_RE.test(window.start)) findings['start'] = ACCOUNT_WINDOW_COPY.timeInvalid;
    if (!TIME_RE.test(window.end)) findings['end'] = ACCOUNT_WINDOW_COPY.timeInvalid;
    if (!findings['start'] && !findings['end']) {
      if (window.start.slice(0, 5) === window.end.slice(0, 5)) findings['end'] = ACCOUNT_WINDOW_COPY.sameTime;
      else if (!meetsCeiling(window, ceiling)) findings['end'] = outsideCeilingLine(ceiling);
    }
  }
  if (window.days.length === 0) findings['days'] = ACCOUNT_WINDOW_COPY.noDays;
  if (!isUsableTimezone(window.timezone)) findings['timezone'] = ACCOUNT_WINDOW_COPY.timezoneInvalid;
  return findings;
}
