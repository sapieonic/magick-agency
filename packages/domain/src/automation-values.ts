/**
 * ─── AUTOMATION VALUES — A CALL'S FACTS AS A CUSTOMER READS THEM (docs/integrations.md MV64–MV67) ──
 *
 * A LEAF module: imports only `zone-clock.ts`. How the automation rules write a date, a time and
 * an amount into a WhatsApp template's variable, in the house style (root `CLAUDE.md`, AS15): a
 * day as "20 Nov", an instant as "20 Nov, 3:00 PM" in the customer's zone, a promised amount
 * grouped as the console groups it ("1,25,000") with no currency symbol (PT5: no currency is
 * configured anywhere, so none is printed). The server's enqueue renders with these
 * (`renderRuleAction`, `automation-rules.ts`), once, and the run's payload keeps the text.
 *
 * Built by hand from the zone clock's wall-clock parts rather than `Intl`'s `en-IN` output: the
 * message a customer receives must not change with the server's ICU data, and `en-IN` writes the
 * day period in lower case ("3:00 pm"), which the house style capitalises (the console's
 * `upperDayPeriod`). The console's own formatters (`apps/console/src/utils/format/date.ts`,
 * `promise.ts`) print the same text for the same value; `automation-values.test.ts` holds the
 * examples.
 *
 * Total: nothing here throws. A value that cannot be read answers null and the caller says so.
 */
import { isUsableTimezone, localParts } from './zone-clock';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
/** A plain decimal amount, as `NUMERIC(14,2)::text` writes it: `12500`, `12500.5`, `12500.50`. */
const AMOUNT_RE = /^(\d+)(?:\.(\d{1,2}))?$/;

/**
 * The zone a call's times are written in: the contact's when usable, else the campaign's, else
 * UTC, the order the calling hours and the promise's "today" read zones in (PT4).
 */
export function automationZone(contactTimezone: string | null | undefined, campaignTimezone: string | null | undefined): string {
  if (isUsableTimezone(contactTimezone)) return contactTimezone!.trim();
  if (isUsableTimezone(campaignTimezone)) return campaignTimezone!.trim();
  return 'UTC';
}

/**
 * A calendar day (`YYYY-MM-DD`, a promise's date) as "20 Nov", from its own parts, so no zone can
 * move it a day. Null when it is not a real date.
 */
export function formatDayMonth(date: string): string | null {
  const m = DATE_RE.exec(date.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1) return null;
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) return null;
  return `${day} ${MONTHS[month - 1]}`;
}

/** "3:00 PM": a 12-hour clock, the day period in capitals. */
function clock(hour: number, minute: number): string {
  const h = hour % 12 === 0 ? 12 : hour % 12;
  return `${h}:${String(minute).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`;
}

/**
 * An instant as "20 Nov, 3:00 PM" on `timezone`'s wall clock. Null when the instant or the zone
 * cannot be read.
 */
export function formatDayMonthTime(instant: Date | string, timezone: string): string | null {
  const at = instant instanceof Date ? instant : new Date(instant);
  if (!Number.isFinite(at.getTime())) return null;
  const p = localParts(timezone, at);
  if (!p) return null;
  return `${p.day} ${MONTHS[p.month - 1]}, ${clock(p.hour, p.minute)}`;
}

/** `1,25,000`: the last three digits, then pairs (the Indian grouping the console's `en-IN` prints). */
function groupIndian(digits: string): string {
  if (digits.length <= 3) return digits;
  const last = digits.slice(-3);
  let rest = digits.slice(0, -3);
  const pairs: string[] = [];
  while (rest.length > 2) {
    pairs.unshift(rest.slice(-2));
    rest = rest.slice(0, -2);
  }
  if (rest.length > 0) pairs.unshift(rest);
  return `${pairs.join(',')},${last}`;
}

/**
 * A promised amount (PT5) as the console prints it: grouped `1,25,000`, `12,500.50`, a whole
 * amount without `.00`, and no currency symbol. From the decimal STRING, so nothing is rounded
 * through a float. Null when it is not a plain decimal.
 */
export function formatPromisedAmount(amount: string): string | null {
  const m = AMOUNT_RE.exec(amount.trim());
  if (!m) return null;
  const whole = groupIndian(m[1]!.replace(/^0+(?=\d)/, ''));
  const frac = (m[2] ?? '').padEnd(2, '0');
  return frac === '00' ? whole : `${whole}.${frac}`;
}
