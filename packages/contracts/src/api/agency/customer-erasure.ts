/**
 * "Erase this number": a customer's data deleted on their request (docs/security.md §6,
 * SEC111–SEC116).
 *
 * | Route | Body | Answer |
 * |---|---|---|
 * | `POST /proxy/agency/customers/erase` | {@link CustomerErasureRequest} | {@link CustomerErasureResponse} |
 * | `POST /super-admin/tenants/:id/erasures` | {@link SuperAdminCustomerErasureRequest} | {@link CustomerErasureResponse} |
 *
 * ── Rules ───────────────────────────────────────────────────────────────────
 * - **The number never travels in a URL.** The console names the number by the customer-history
 *   search that found it (`search_id`, CH6): the caller erases exactly what they searched and saw.
 * - **Scope.** The console's route needs `agency.dnc.manage` (account admin and above) and erases in
 *   every account where the caller holds it; a tenant-level caller (organisation admin or owner)
 *   erases across the whole organisation, the rows with no account included. A super-admin's erases
 *   across the whole organisation.
 * - **What goes.** Every roster row with the number (and its call attempts, their outcomes, notes
 *   and promises), every call to or from it (dialler, soft phone and inbound: the call record, its
 *   recording link, transcript, analysis and talking style reading, and it leaves every coaching
 *   plan's evidence), stored voicemails, automation runs for those calls, the settled messages that
 *   carried the number to MagickVoice, removed DNC entries, and the rows holding it in a roster
 *   import's review sample. The uploaded roster files themselves are not rewritten: they are
 *   deleted with their import at the retention period.
 * - **Blocking the number is a choice** (`add_to_dnc`, SEC113 amended 2026-12-22). `true`, or left
 *   out: the number is put on the Do Not Call list, `source: 'erasure'`, so it is never called
 *   again; an entry already there at that scope is kept as it is and held, so it cannot be removed
 *   either (docs/security.md SEC9a). `false`: the data goes and the list is not touched. Nothing is
 *   written or held, so the number can be called again if a later list has it; an entry already
 *   there stays as it was, and still blocks it.
 * - **What stays.** The audit trail keeps its rows, and the erasure's own row carries the choice and
 *   a keyed hash of the number, never the number.
 * - **A call in progress blocks it.** `409 call_in_progress` while a call with the number is ringing,
 *   connected or in wrap-up; nothing is erased. Try again once it has ended.
 * - **Idempotent.** A second erasure of the same number erases nothing more and answers zeros.
 * - Allowed while the account is on hold (an erasure is a legal obligation, docs/tenant-access.md).
 */

/** `POST /proxy/agency/customers/erase`: the customer-history search whose number is erased. */
export interface CustomerErasureRequest {
  search_id: string;
  /** Also put the number on the Do Not Call list, for good. Left out means `true`. */
  add_to_dnc?: boolean;
}

/** `POST /super-admin/tenants/:id/erasures`: the number, E.164 (`+` and 8 to 15 digits). */
export interface SuperAdminCustomerErasureRequest {
  phone_e164: string;
  /** Also put the number on the Do Not Call list, for good. Left out means `true`. */
  add_to_dnc?: boolean;
}

/** How many rows of each kind an erasure deleted. */
export interface CustomerErasureCounts {
  /** Roster rows (contacts). */
  contacts: number;
  /** Dialler call attempts (with their outcomes, notes and promises). */
  attempts: number;
  /** Soft-phone calls. */
  softphone_calls: number;
  /** Inbound calls. */
  inbound_calls: number;
  /** Call records (recording links, transcripts, analyses). */
  call_records: number;
  /** Talking style readings. */
  call_readings: number;
  /** Stored voicemail recordings deleted from storage. */
  voicemails: number;
  /** Automation runs. */
  automation_runs: number;
  /** Settled DNC messages to MagickVoice. */
  dnc_messages: number;
  /** Removed DNC entries kept for the record. */
  dnc_removals: number;
  /** Roster imports whose review sample (the first rejected rows) held the number: those rows taken out. */
  import_samples: number;
}

/** The 200 of either route. */
export interface CustomerErasureResponse {
  erased: CustomerErasureCounts;
  /**
   * `added`: a Do Not Call entry was written; `already_listed`: an entry was already there
   * everywhere erased, and is now held; `not_added`: the caller chose not to block the number
   * (`add_to_dnc: false`), so the list was not touched (an entry already there still blocks it).
   */
  dnc: 'added' | 'already_listed' | 'not_added';
  /**
   * Stored files that could not be deleted (a voicemail): the rows are gone, and the service's
   * operators have been alerted to delete the files by hand.
   */
  files_not_deleted: number;
}

/** The error codes of the console's route (besides the customer-history family's 400 and 404). */
export type CustomerErasureErrorCode = 'call_in_progress';

/** `409`: a call with the number is live; nothing was erased. */
export interface CustomerErasureConflict {
  error: 'Conflict';
  code: 'call_in_progress';
  message: string;
}

/** The message of the 409, in the console's words. */
export const CUSTOMER_ERASURE_IN_PROGRESS_MESSAGE =
  'A call with this number is in progress or being wrapped up. Try again once it has ended.';
