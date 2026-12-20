import {
  DIALLING_POLICY_MAX_CALLING_CODES,
  DIALLING_POLICY_REASON_MAX,
  NANP_SEPARATE_AREA_CODES,
  type SuperAdminTenantDiallingPolicy,
  type UpdateTenantDiallingPolicyBody,
} from '@magick-agency/contracts/api/platform/super-admin';
import {
  AGENCY_ABANDONMENT_MAXIMUM_RULE,
  isSupportedAbandonmentMaximumPct,
} from '@magick-agency/contracts/agency';

/**
 * The Dialling tab's form (docs/security.md SEC19), pure so its rules are tested without a page.
 * Each of the three limits is either the platform's (`own: false`) or the tenant's own value. The
 * calling hours may be narrower or wider than the platform's, inside the absolute bound the policy
 * names (`calling_ceiling_bound`, 8 AM–9 PM; SEC19a).
 */
export interface DiallingPolicyFormState {
  ceilingOwn: boolean;
  ceilingStart: string;
  ceilingEnd: string;
  codesOwn: boolean;
  /** As typed: codes separated by commas or spaces, a `+` allowed; `1-876` for a NANP area (SEC14a). */
  codes: string;
  maxOwn: boolean;
  /** As typed. */
  maxPct: string;
  reason: string;
}

/** The form as the stored policy has it: the tenant's own where it has one, else the effective value to start from. */
export function formFromPolicy(policy: SuperAdminTenantDiallingPolicy): DiallingPolicyFormState {
  const { overrides, effective } = policy;
  const ceiling = overrides.calling_ceiling ?? effective.calling_ceiling;
  const codes = overrides.allowed_calling_codes
    ?? (effective.allowed_calling_codes === '*' ? [] : effective.allowed_calling_codes);
  return {
    ceilingOwn: overrides.calling_ceiling !== null,
    ceilingStart: ceiling.start,
    ceilingEnd: ceiling.end,
    codesOwn: overrides.allowed_calling_codes !== null,
    codes: codes.join(', '),
    maxOwn: overrides.max_abandonment_ceiling_pct !== null,
    maxPct: String(overrides.max_abandonment_ceiling_pct ?? effective.max_abandonment_ceiling_pct),
    reason: '',
  };
}

/** `+91, 44 1, +1-876` → `['91', '44', '1', '1-876']`: without the `+`, in the order typed. */
export function parseCodes(text: string): string[] {
  return text
    .split(/[\s,]+/)
    .map((c) => c.replace(/^\+/, ''))
    .filter((c) => c.length > 0);
}

const HHMM = /^(?:[01]\d|2[0-3]):[0-5]\d$|^24:00$/;

/** `HH:MM` as minutes past midnight. */
function minutes(hhmm: string): number {
  const [h = 0, m = 0] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

/**
 * The PUT body, or the first problem in words. Only what differs from the stored policy is sent;
 * nothing changed is a problem too (the server refuses an empty change).
 */
export function bodyFromForm(
  form: DiallingPolicyFormState,
  policy: SuperAdminTenantDiallingPolicy,
): { body: UpdateTenantDiallingPolicyBody } | { problem: string } {
  const change: Omit<UpdateTenantDiallingPolicyBody, 'reason'> = {};
  const { overrides } = policy;

  if (!form.ceilingOwn) {
    if (overrides.calling_ceiling !== null) change.calling_ceiling = null;
  } else {
    const start = form.ceilingStart.trim();
    const end = form.ceilingEnd.trim();
    if (!HHMM.test(start) || !HHMM.test(end)) return { problem: 'Enter the calling hours as HH:MM, like 09:00.' };
    if (minutes(start) >= minutes(end)) return { problem: 'The calling hours must start before they end.' };
    // SEC19a: narrower or wider than the platform's, never outside the absolute bound (the server's).
    const bound = policy.calling_ceiling_bound;
    if (minutes(start) < minutes(bound.start) || minutes(end) > minutes(bound.end)) {
      return {
        problem: `The calling hours must lie between ${clock(bound.start)} and ${clock(bound.end)}: no organisation may call outside them.`,
      };
    }
    const stored = overrides.calling_ceiling;
    if (!stored || stored.start !== start || stored.end !== end) change.calling_ceiling = { start, end };
  }

  if (!form.codesOwn) {
    if (overrides.allowed_calling_codes !== null) change.allowed_calling_codes = null;
  } else {
    const codes = parseCodes(form.codes);
    if (codes.length === 0) return { problem: 'List at least one country code, like 91.' };
    if (codes.length > DIALLING_POLICY_MAX_CALLING_CODES) {
      return { problem: `List at most ${DIALLING_POLICY_MAX_CALLING_CODES} country codes.` };
    }
    if (codes.some((c) => !/^[1-9]\d{0,2}$/.test(c) && !/^1-\d{3}$/.test(c))) {
      return { problem: 'A country code is one to three digits, like 91 or 44, or 1- and an area code, like 1-876.' };
    }
    // SEC14a: `1` is the US and Canada; only another country that shares +1 is listed by area code.
    const notArea = codes.find((c) => c.startsWith('1-') && !isNanpArea(c.slice(2)));
    if (notArea) {
      return {
        problem: `${notArea} is not a country of its own: 1 covers the US and Canada. List 1- and an area code only for another country that shares +1, like 1-876 for Jamaica.`,
      };
    }
    if (new Set(codes).size !== codes.length) return { problem: 'A country code is listed twice.' };
    const stored = overrides.allowed_calling_codes;
    if (!stored || stored.join(',') !== codes.join(',')) change.allowed_calling_codes = codes;
  }

  if (!form.maxOwn) {
    if (overrides.max_abandonment_ceiling_pct !== null) change.max_abandonment_ceiling_pct = null;
  } else {
    // The server's own rule (SEC19): the range and precision the campaign controls can honour.
    const pct = Number(form.maxPct.trim());
    if (form.maxPct.trim() === '' || !isSupportedAbandonmentMaximumPct(pct)) {
      return { problem: AGENCY_ABANDONMENT_MAXIMUM_RULE };
    }
    if (overrides.max_abandonment_ceiling_pct !== pct) change.max_abandonment_ceiling_pct = pct;
  }

  if (Object.keys(change).length === 0) return { problem: 'Nothing has changed.' };
  const reason = form.reason.trim();
  if (reason.length === 0) return { problem: 'Say why you are making this change. It goes in the audit log.' };
  if (reason.length > DIALLING_POLICY_REASON_MAX) {
    return { problem: `Keep the reason to ${DIALLING_POLICY_REASON_MAX} characters.` };
  }
  return { body: { ...change, reason } };
}

/** `08:00` → `8:00 AM`, `24:00` → `12:00 AM` (midnight). */
export function clock(hhmm: string): string {
  const [h = 0, m = 0] = hhmm.split(':').map(Number);
  const hour = h % 24;
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${h12}:${String(m).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`;
}

/** A NANP area outside the US and Canada, listed on its own (SEC14a). */
function isNanpArea(area: string): boolean {
  return (NANP_SEPARATE_AREA_CODES as readonly string[]).includes(area);
}

/**
 * The countries as a line: `+91, +44`, `+1 (US and Canada)` (SEC14a: `1` is only those two),
 * `+1-876`, or `Any country` for `*`.
 */
export function codesLine(codes: string[] | '*'): string {
  if (codes === '*') return 'Any country';
  return codes.length === 0 ? 'None' : codes.map((c) => (c === '1' ? '+1 (US and Canada)' : `+${c}`)).join(', ');
}
