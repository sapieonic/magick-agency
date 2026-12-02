/**
 * ─── TALKING STYLE — THE DAILY CAP, SPREAD THROUGH THE DAY ──────────────────
 *
 * A LEAF module: one pure function, importing only contract constants and the zone clock (itself
 * a leaf with no imports, the repo's one wall-clock reader). No I/O and no clock read: the caller
 * passes the instant. docs/talking-style.md TS25, D8.
 *
 * `agency_talking_style_daily_cap` is the most calls a tenant may have read for talking style in a
 * local day. So that the first hours of the day cannot spend it (and the sample has no
 * time-of-day bias), it is spread LINEARLY over the calling day, 8:00 AM to 9:00 PM
 * (`STYLE_CAP_DAY_START_HOUR`, `STYLE_CAP_DAY_END_HOUR`) in the given zone:
 *
 *   allowance(t) = 0                                     at or before 8:00 AM
 *                = ⌊cap × (t − 8:00 AM) / 13 h⌋          between
 *                = cap                                   at or after 9:00 PM
 *
 * on the local wall clock (whole seconds). The enqueue takes a call only while the calls already
 * taken today are FEWER than the allowance at that instant; otherwise the call is stored `capped`.
 * Rounding down keeps the count at or under the line: with the default 200 the first call can be
 * taken 3 min 54 s after 8:00 AM, and one more every 3 min 54 s or so. "Today" is the local date
 * in the same zone (the caller counts the day's taken calls from local midnight). A cap that is not
 * a whole number of 0 or more is read as its floor, at least 0.
 */
import {
  STYLE_CAP_DAY_END_HOUR,
  STYLE_CAP_DAY_START_HOUR,
} from '@magick-agency/contracts/api/agency/coaching';
import { isUsableTimezone, localParts } from '../zone-clock';

const DAY_START = STYLE_CAP_DAY_START_HOUR * 3600;
const DAY_END = STYLE_CAP_DAY_END_HOUR * 3600;

/**
 * How many calls a tenant may have taken for talking style by `at`, local time in `timezone`
 * (module note). Null when the zone is not one we evaluate (`isUsableTimezone`: `Area/Location` or
 * `UTC`) or the instant cannot be read (the caller treats that as no
 * allowance: no cost without a clear yes).
 */
export function styleCapAllowance(dailyCap: number, at: Date, timezone: string): number | null {
  if (!isUsableTimezone(timezone)) return null;
  const parts = localParts(timezone.trim(), at);
  if (parts === null) return null;
  const cap = Number.isFinite(dailyCap) ? Math.max(0, Math.floor(dailyCap)) : 0;
  const seconds = parts.hour * 3600 + parts.minute * 60 + parts.second;
  if (seconds <= DAY_START) return 0;
  if (seconds >= DAY_END) return cap;
  return Math.floor((cap * (seconds - DAY_START)) / (DAY_END - DAY_START));
}
