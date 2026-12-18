import { AGENCY_OVERRIDE_NOTE_MAX, AGENCY_OVERRIDE_NOTE_MIN } from '@magick-agency/contracts/agency';
import type {
  AgencyContactOverride,
  AgencyMyContact,
  AgencyAgentRetryBlock,
  AgencyAgentRetryErrorCode,
  AgencyMyContactBucket,
} from '@magick-agency/contracts/api/agency/assignment';
import type { AgencyAgentState } from '../types/agency';
import { errorCode, errorDetails } from './agencyErrors';
import { apiErrorMessage } from '../api/client';
import { formatSpineTimestamp } from './agencySpineCopy';
import { plural } from './format/number';

/**
 * The agent's own contacts: refusal copy for every code their routes answer,
 * why a contact cannot be retried, and the rules that decide whether "Call" and
 * "Retry not reached" are offered.
 *
 * `Record`s over the whole unions (like `softphone/refusalCopy.ts`), so a code
 * added to the contract without copy fails the type check rather than reaching
 * an agent as the server's raw sentence.
 */

export const AGENT_RETRY_REFUSAL_COPY: Record<AgencyAgentRetryErrorCode, string> = {
  assignment_disabled: 'My customers is turned off for your team. Ask your supervisor.',
  not_staffed: 'You are no longer on this work. Ask your supervisor to add you back.',
  agent_retry_disabled: 'This work does not let you call your customers again yourself.',
  contact_not_found: 'That customer is not yours any more. They may have moved to another agent. Refresh the list.',
  contact_not_retryable: 'That customer cannot be called now.',
  contact_in_flight: 'This customer is already on a call. Wait for it to finish.',
  campaign_not_running: 'Calls are stopped for this work, so nothing can be dialled.',
  agent_not_available: 'Start calls first. You can call a customer only while you are ready for calls.',
  outside_calling_hours: 'It is outside calling hours for this work.',
  override_note_invalid: `The note needs ${AGENCY_OVERRIDE_NOTE_MIN} to ${AGENCY_OVERRIDE_NOTE_MAX} characters.`,
  dnc_listed: 'We must not call this number.',
  dnc_unavailable:
    'We could not check if this number may be called, so nothing was dialled. Try again in a moment.',
  no_caller_id: 'There is no number to call from on this work. Tell your supervisor.',
  no_station: 'Your screen is not connected. Wait for the internet to come back, then try again.',
  dial_failed: 'The call could not be placed. The customer is still yours. Try again.',
  feature_disabled: 'Calling is turned off for your team. Ask your supervisor.',
};

/** Why one contact cannot be retried by its agent now. */
export const RETRY_BLOCK_COPY: Record<AgencyAgentRetryBlock, string> = {
  retry_disabled: 'This work does not let you call again yourself',
  not_retryable: 'Not a customer you missed',
  rounds_used: 'Already called again as many times as allowed',
  cooldown: 'Wait a little after the last call',
  suppressed: 'Don’t call again. Never called',
};

/**
 * The agent panel's names for each group of customers. The station's words (AS15): the
 * supervisor's `CONTACT_BUCKET_LABELS` say "Callback" and "suppressed", which an agent never reads.
 */
export const MY_CONTACT_BUCKET_LABELS: Record<AgencyMyContactBucket, string> = {
  pending: 'Not called yet',
  callback: 'Call later booked',
  not_reached: 'Not reached',
  in_progress: 'On a call',
  reached: 'Reached',
  exhausted: 'No tries left',
  suppressed: 'Don’t call again',
};

/** A refusal in the agent's words, with its detail filled in where the body carries one. */
export function agentRetryRefusal(err: unknown, fallback: string): string {
  // The account is on hold (docs/tenant-access.md TA5): the hold's own sentence.
  return apiErrorMessage(err, () => retryRefusalByCode(err, fallback));
}

function retryRefusalByCode(err: unknown, fallback: string): string {
  const code = errorCode(err) as AgencyAgentRetryErrorCode | null;
  // A code this client has no words for: the caller's own line, never the server's sentence (AS15).
  if (code === null || !Object.prototype.hasOwnProperty.call(AGENT_RETRY_REFUSAL_COPY, code)) return fallback;
  const details = errorDetails(err);
  if (code === 'outside_calling_hours' && typeof details?.['next_open_at'] === 'string') {
    return `${AGENT_RETRY_REFUSAL_COPY[code]} It opens again ${formatSpineTimestamp(details['next_open_at'])}.`;
  }
  if (code === 'contact_not_retryable') {
    const blocked = details?.['blocked'];
    if (typeof blocked === 'string' && blocked in RETRY_BLOCK_COPY) {
      const reason = RETRY_BLOCK_COPY[blocked as AgencyAgentRetryBlock];
      const at = typeof details?.['available_at'] === 'string'
        ? `. Try after ${formatSpineTimestamp(details['available_at'])}`
        : '';
      return `${AGENT_RETRY_REFUSAL_COPY[code]} ${reason}${at}.`;
    }
  }
  return AGENT_RETRY_REFUSAL_COPY[code];
}

/** The buckets the agent's filter offers, in the order an agent works them. */
export const MY_CONTACT_FILTER_BUCKETS: readonly AgencyMyContactBucket[] = [
  'callback',
  'pending',
  'not_reached',
  'reached',
  'exhausted',
  'suppressed',
];

/** The override badge on a row: what the agent may still do with this contact. */
export function overrideBadge(override: AgencyContactOverride | null): string | null {
  if (!override) return null;
  const parts: string[] = [];
  if (override.extra_attempts > 0) {
    parts.push(plural(override.extra_attempts, 'extra attempt'));
  }
  if (override.retry_delay) parts.push('may call early');
  if (override.calling_hours) parts.push('may call outside hours');
  return parts.length > 0 ? `Override: ${parts.join(', ')}` : null;
}

/**
 * Whether "Call" can be pressed for this contact now, and why not when it cannot.
 * Mirrors the server's manual-call rule (CA7): a retry-eligible contact, a
 * contact due now, or an open contact holding an unspent "call early" override.
 * The server re-checks every part; this only keeps a button from promising a
 * call it will refuse.
 */
export type CallGate = { ok: true } | { ok: false; reason: string };

export function contactCallGate(
  contact: AgencyMyContact,
  station: { sessionId: string | null; agentState: AgencyAgentState; dialing: boolean },
  now: number,
): CallGate {
  if (!station.sessionId) return { ok: false, reason: 'Your screen is not connected yet.' };
  if (!station.dialing) return { ok: false, reason: 'Calls are stopped for this work.' };
  if (station.agentState !== 'available') {
    return { ok: false, reason: 'Start calls first, then call a customer.' };
  }
  if (contact.bucket === 'suppressed') return { ok: false, reason: RETRY_BLOCK_COPY.suppressed };
  if (contact.bucket === 'in_progress') return { ok: false, reason: 'Already on a call.' };
  if (contact.retry.eligible) return { ok: true };
  if (contact.state === 'pending') {
    const due = Date.parse(contact.next_attempt_at);
    if (!Number.isNaN(due) && due <= now) return { ok: true };
    if (contact.override?.retry_delay) return { ok: true };
    return { ok: false, reason: `Not due until ${formatSpineTimestamp(contact.next_attempt_at)}` };
  }
  const blocked = contact.retry.blocked;
  if (blocked === 'cooldown' && contact.retry.available_at) {
    return { ok: false, reason: `${RETRY_BLOCK_COPY.cooldown}, until ${formatSpineTimestamp(contact.retry.available_at)}` };
  }
  return { ok: false, reason: blocked ? RETRY_BLOCK_COPY[blocked] : RETRY_BLOCK_COPY.not_retryable };
}

/** "Retry not reached (N)" is offered when nothing is due and there is something to retry. */
export function showRetryNotReached(summary: {
  due_now: number;
  retry: { allowed: boolean; eligible: number };
}): boolean {
  return summary.retry.allowed && summary.due_now === 0 && summary.retry.eligible > 0;
}

/** What agents can see (AV3, AV8, AV14): what My customers says when a search cannot be sent or was refused. */
export const MY_CONTACTS_SEARCH_COPY = {
  /** A part of a number where numbers are hidden (the server searches only a whole number). */
  maskedPhone: 'Numbers are hidden on this campaign. Search by the whole number, starting with +.',
  /** A word search with a digit in it where numbers are hidden (the server refuses it). */
  maskedDigits: 'Numbers are hidden on this campaign, so search by name or other words, without digits.',
  /** The outcome chosen is no longer offered (the supervisor changed the filter). */
  outcomeFilterChanged: 'Your supervisor has changed the outcome filter, so every outcome is shown.',
} as const;

/** The My customers query field a 400 refused (`details.fieldErrors`), or null. */
export function myContactsRefusedField(err: unknown): 'phone' | 'q' | 'last_disposition' | null {
  if (!err || typeof err !== 'object') return null;
  if ((err as { statusCode?: unknown }).statusCode !== 400) return null;
  const body = (err as { details?: unknown }).details;
  const fields = body && typeof body === 'object'
    ? ((body as { details?: { fieldErrors?: unknown } }).details?.fieldErrors ?? null)
    : null;
  if (!fields || typeof fields !== 'object') return null;
  for (const key of ['last_disposition', 'phone', 'q'] as const) {
    if (Object.prototype.hasOwnProperty.call(fields, key)) return key;
  }
  return null;
}

/** Whether a My customers word search has a digit in it (refused where numbers are hidden, AV14). */
export function hasDigit(text: string): boolean {
  return /\p{Nd}/u.test(text);
}
