/**
 * The attempt spine — what the campaign did, and to whom.
 *
 * Deliberately NOT the audit trail (`agency-activity.ts`). That one answers
 * *who did what to the campaign*: Manas stopped it at 14:22. This one answers
 * *what the campaign did to whom*: we dialled this number four times and Ravi
 * marked it Not Interested. A compliance request asks the second question, and
 * until now the product had no surface for it at all.
 *
 * ── Where the numbers come from, and what is deliberately absent ────────────
 *
 * `context` — the contact's uploaded CSV columns — appears on
 * {@link AgencyContactDetail} and nowhere else. The public API layer serves it only on the
 * single-contact route, so a list and an export cannot carry it by
 * construction. When rendering it, apply `AgencyContextDisplay.hidden` exactly
 * as the agent console does (`resolveContextFields`): the operator marked those
 * columns not-for-screen, and this screen has a wider audience than the one
 * that rule was written for.
 */

import type * as Core from '../../agency';
import type { AgencyPromiseFilter } from '../../agency/promise';
import type { AgencyAttemptOutcome, AgencyAttemptState } from './agency';
// Identical in the dialer contract, so re-exported rather than copied (`CONTRACT-DIFF.md` §3).
import type {
  AgencyContactDetail,
  AgencyContactRow,
  AgencyContactState,
  AgencyKeysetPage,
  AgencyRetrySelector,
} from '../../agency';
import {
  RETRY_NO_OUTCOME,
} from '../../agency';

export type {
  AgencyContactDetail,
  AgencyContactState,
  AgencyKeysetPage,
  AgencyRetrySelector,
};
export {
  RETRY_NO_OUTCOME,
};

/** One roster row, without `context`: the console's name for the dialer contract's `AgencyContactRow`. */
export type AgencyRosterContact = AgencyContactRow;

export interface AgencyAttempt extends Core.AgencyAttemptRow {
  /**
   * The agent's display name, resolved by the public API layer — the dialer runtime has no user table, so
   * it can only ever serve the id, and a column of UUIDs is not one a
   * supervisor can read.
   *
   * `null` means either "no agent was on this attempt" or "the public API layer could not
   * identify that id in this tenant". `agent_user_id` separates the two, which
   * is why both keys are always present. Optional here only because a public API layer
   * older than this build does not send it.
   */
  agent_name?: string | null;
  /**
   * Agent station AS9: how the attempt's campaign shows a customer's number on the agent's screens,
   * the campaign's `phone_display` judged by the server's policy (an unknown value is `masked`). On
   * the agent's own `GET /proxy/agency/my-attempts` only (My calls masks from it however the page was
   * opened); absent from the supervisor's reads and from an older server (show in full). Since AV3
   * a `masked` row's `phone_e164` is sent masked (`98••• ••210`), never in full.
   */
  phone_display?: Core.AgencyPhoneDisplay;
}

/**
 * A page of one of the two spine lists, as the console reads it: the dialer contract's keyset
 * page plus the opt-in `total`.
 *
 * `total` is present only when the request carried `?include_total=1`: the exact number of
 * rows the filters match (the whole filtered list, not what is left after the cursor),
 * counted with the same predicate as the rows. Off by default, so a keyset page stays one
 * index range scan; the dialer contract's `AgencyKeysetPage` header says why the page itself
 * never carries one. A drill-down from the Insights tab asks for it, so the list can say
 * "N calls" and the number can be checked against the one that was clicked.
 */
export interface AgencySpineListPage<TRow> extends AgencyKeysetPage<TRow> {
  total?: number;
}

export type AgencyAttemptsListPage = AgencySpineListPage<AgencyAttempt>;
export type AgencyRosterContactsPage = AgencySpineListPage<AgencyRosterContact>;

/** A flag filter on the wire: `1` (only these) or `0` (all but these). */
export type AgencyListFlag = '1' | '0';

export interface AgencyAttemptFilters {
  outcome?: string[];
  state?: string[];
  disposition_code?: string[];
  agent_user_id?: string;
  contact_id?: string;
  phone?: string;
  /** INCLUSIVE bounds on when the attempt was CREATED (an attempt that never dialled still lists). */
  from?: string;
  to?: string;
  /** The number the dial was presented from, matched exactly. */
  caller_id?: string;
  /** Wrap-up redials (`redial_number > 0`). */
  redial?: AgencyListFlag;
  /** Dialled by an agent from their own contact list. */
  agent_manual?: AgencyListFlag;
  /** From an agent-led reopen ("Retry not reached") placed through pacing. */
  agent_reopened?: AgencyListFlag;
  /** The dial spent an override (an outcome that let the agent go past the retry rules). */
  override_applied?: AgencyListFlag;
  /** A dial was placed (`dialed_at` set). */
  placed?: AgencyListFlag;
  /**
   * HALF-OPEN `[dialed_from, dialed_to)` on when the dial was PLACED, placed dials only: the
   * insights range convention, so a drill-down lists exactly the dials a range count counted.
   * Not the same window as `from`/`to`, which stay inclusive on `created_at`.
   */
  dialed_from?: string;
  dialed_to?: string;
}

/**
 * The insights roster's waiting buckets (`?waiting=`), each a subset of `pending` and together
 * a partition of it: `due_now` (next attempt at or before now, a due callback included),
 * `callback` (a callback booked for later), `retry` (a retry scheduled for later).
 */
export type AgencyContactWaiting = 'due_now' | 'retry' | 'callback';
export const AGENCY_CONTACT_WAITING = ['due_now', 'retry', 'callback'] as const;

export interface AgencyContactFilters {
  state?: string[];
  suppressed_reason?: string[];
  last_outcome?: string[];
  /**
   * The disposition an agent last filed against the contact.
   * The Contacts tab's third chip group ("How the agent wrote it up").
   *
   * Not a closed union: disposition codes are operator-authored per campaign
   * (`agency_campaigns.disposition_catalog`), so the vocabulary is that
   * campaign's catalog ∪ the three built-in codes, and it is validated
   * server-side against the campaign — not here.
   *
   * The public API layer's contacts allow-list forwards this key on the JSON roster and
   * the CSV export (`CONTACT_QUERY_PARAMS`). An unlisted key is a 400
   * `unknown_query_params`, not a silent drop — Apply on this group 400'd
   * and left the table on the previous page until the key was listed.
   * Do not rename it to `disposition`: the dialer runtime's parser reads
   * `last_disposition` only. Attempts use `disposition_code`.
   */
  last_disposition?: string[];
  /**
   * Owner: agent user ids, and/or {@link AGENCY_UNASSIGNED_FILTER} for the shared pool
   * (contact assignment). Repeated or comma-separated, like the other list filters.
   */
  assigned_to?: string[];
  phone?: string;
  from?: string;
  to?: string;
  /** One waiting bucket of the insights roster ({@link AgencyContactWaiting}). Not a retry dimension. */
  waiting?: AgencyContactWaiting;
  /** At least one dial placed (`1`) or none (`0`). Not a retry dimension. */
  attempted?: AgencyListFlag;
  /**
   * Promise to pay (PT7): `any` (contacts holding a promise) and/or the states. Repeated, ORed.
   * Not a retry dimension: "promised to pay" is a fact that moves with the calendar.
   */
  promise?: AgencyPromiseFilter[];
}

/** The `assigned_to` filter value that selects contacts in the shared pool (no owner). */
export const AGENCY_UNASSIGNED_FILTER = 'unassigned';

/**
 * The retry-campaign selector — one encoding used identically
 * as a preview query string and as a create body.
 *
 * ── It is deliberately a NEAR-COPY of {@link AgencyContactFilters} ───────────
 * The selectable facts already have a filter language, in
 * the dialer runtime's `spine-filters.ts`, with the algebra a selector needs (AND across
 * keys, OR within one, an absent key constraining nothing). The supervisor
 * narrows the Contacts tab until it shows the rows they mean and the filters
 * they were already looking at *become* the selector. Inventing a second
 * vocabulary is the thing that drifts.
 *
 * ── Where it differs, and why each difference is load-bearing ───────────────
 * `phone`, `from` and `to` are **not** selector dimensions and are stripped by
 * `selectorFromContactFilters` before any call. A phone filter is a lookup, not
 * a cohort; `from`/`to` filter `created_at`, which is when the row was
 * *ingested* and reads as "dialled between", which it is not. The dialer runtime answers
 * `400 <key> is not a retry selector dimension` for any of them, so sending one
 * fails the whole request rather than quietly widening the cohort.
 *
 * `never_attempted` and the two `attempt_count_*` bounds are additions that no
 * combination of contact filters expresses — a campaign stopped mid-run leaves
 * `pending` contacts nobody dialled, and retrying exactly those is the most
 * obvious case there is.
 *
 * `suppressed_reason` accepts only `max_attempts` and `manual` here. `dnc` and
 * `invalid` are refused with a 400 and excluded from the seed unconditionally
 * — a customer's recorded request not to be contacted is not an operator
 * choice, and a bad number does not become good.
 */

// ─── Vocabularies ───────────────────────────────────────────────────────────
//
// Transcribed from dialer runtime's contract, unlike the activity page's action list —
// which the public API layer serves precisely because it is the only service that knows BOTH
// stores' vocabularies. There is one store here and one authority, and these
// are frozen enumerations in a frozen cross-service contract rather than a
// catalog that grows: `AgencyAttemptOutcome` and `AgencyContactState` are
// already transcribed in `types/agency.ts` for the station socket, so serving
// them over the wire would be a second copy, not a first.
//
// The compile-time `satisfies` below is the guard: an outcome added to
// `types/agency.ts` and forgotten here is a type error, not a filter that
// silently matches nothing.

export const ATTEMPT_OUTCOME_LABELS = {
  connected: 'Connected',
  no_answer: 'No answer',
  busy: 'Busy',
  unreachable: 'Switched off or not reachable',
  failed: 'Failed',
  machine: 'Answering machine',
  invalid: 'Invalid number',
  abandoned: 'Abandoned (no agent free)',
  agent_disconnected: 'Agent disconnected',
  orphaned: 'Interrupted by a system fault',
  /*
    Says WHEN it was cancelled, not merely that it was, because that is the whole
    distinction from the two neighbours a supervisor is choosing between in this
    same filter: "No answer" is the customer letting it ring out, "Abandoned (no
    agent free)" is the customer picking up and reaching nobody, and this is the
    phone stopping because we stopped it. A bare "Cancelled" leaves someone
    building a retry list unable to tell the first from the third — which is the
    thing those two have in common (nothing was learned about the number) and
    why both are worth dialling again.

    Worded to match `OUTCOME_COPY` in `retry-summary.ts`, like
    every other entry here.
  */
  canceled: 'Stopped by us before answer',
} satisfies Record<AgencyAttemptOutcome, string>;

export const ATTEMPT_STATE_LABELS = {
  queued: 'Queued',
  dialing: 'Dialling',
  ringing: 'Ringing',
  answered: 'Answered',
  bridged: 'On the call',
  ended: 'Ended',
} satisfies Record<AgencyAttemptState, string>;

export const CONTACT_STATE_LABELS = {
  pending: 'Waiting',
  in_flight: 'Being dialled',
  connected: 'On a call',
  completed: 'Completed',
  exhausted: 'Exhausted',
  suppressed: 'Suppressed',
} satisfies Record<AgencyContactState, string>;

/**
 * Why a contact was taken off the roster.
 *
 * Spelled out rather than shown as a code, because these are the rows a
 * compliance question is usually about and `max_attempts` is not self-evident
 * to whoever is reading the answer.
 */
export const SUPPRESSED_REASON_LABELS: Record<string, string> = {
  dnc: 'On the Do Not Call list',
  invalid: 'Not a dialable number',
  max_attempts: 'Every permitted retry was used',
  manual: 'Removed by a supervisor',
  // SEC14, SEC15 (docs/security.md): the tenant may not call the number's country or range.
  destination_not_allowed: 'Country or number range not allowed',
  // The contacts list's filter value for a suppression with no reason recorded (NULL), so the
  // Insights roster's "suppressed, other" opens a list of exactly the rows it counts.
  none: 'No reason recorded',
};

export function attemptOutcomeLabel(outcome: string | null): string {
  if (outcome === null) return 'Not classified';
  return ATTEMPT_OUTCOME_LABELS[outcome as AgencyAttemptOutcome] ?? outcome;
}

/**
 * The attempt's own lifecycle, in words.
 *
 * A sibling of {@link attemptOutcomeLabel} rather than a bare map lookup, and for
 * the same reason: `AgencyAttemptState` is a closed union in a cross-service
 * contract that the dialer runtime owns, so a state the dialer runtime adds arrives here before this file
 * knows the word. Printing it unchanged is what lets that happen without a client
 * release — the property `AgencyCampaignStatusBadge` keeps for campaign status.
 */
export function attemptStateLabel(state: string): string {
  return ATTEMPT_STATE_LABELS[state as AgencyAttemptState] ?? state;
}

export function contactStateLabel(state: string): string {
  return CONTACT_STATE_LABELS[state as AgencyContactState] ?? state;
}

export function suppressedReasonLabel(reason: string | null): string | null {
  if (reason === null) return null;
  return SUPPRESSED_REASON_LABELS[reason] ?? reason;
}
