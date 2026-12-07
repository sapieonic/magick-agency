import {
  AGENCY_PROMISE_MAX_DAYS_AHEAD,
  type AgencyActionErrorCode,
  type AgencyDisposition,
} from '@magick-agency/contracts/agency';
import type { AgencyCallAttemptRecord } from '../db/models/agency.model.js';
import { isUsableTimezone } from '@magick-agency/domain/zone-clock';
import {
  todayIn,
  validatePromiseFields,
  type PromiseDay,
  type ValidPromise,
} from '@magick-agency/domain/promise-to-pay';

/**
 * ─── AGENCY DIALER — DISPOSITION SUBMIT RULES ───────────────────────────────
 *
 * The decision logic, kept out of the route so it can be exercised directly.
 * Everything here is pure: no Redis, no database, no clock beyond one injected
 * `now`. The route owns ordering and I/O; this owns what is and is not allowed.
 */

/**
 * The code the reaper writes when a wrap-up lapsed with nothing submitted.
 * Named here, not in the reaper, because both sides must agree:
 * the sweep writes it and this module has to recognise it as "auto-closed"
 * rather than "the agent already dispositioned", which is a different message to
 * a different person.
 */
export const AUTO_DISPOSITION_CODE = 'no_disposition';

/** Which catalog entry a submitted code names, or the codes that are valid. */
export function resolveDisposition(
  catalog: AgencyDisposition[] | null | undefined,
  code: unknown,
): { ok: true; entry: AgencyDisposition } | { ok: false; allowed: string[] } {
  // Defensive on shape as well as membership, exactly as `resolveBreakReasons`
  // is: the column is CHECKed to be a JSON array but nothing constrains its
  // elements, so a malformed catalog must reject the submission rather than
  // throw a 500 that reads to the agent as the dialer being broken.
  const entries = Array.isArray(catalog)
    ? catalog.filter((d): d is AgencyDisposition =>
      !!d && typeof d === 'object' && typeof d.code === 'string' && d.code.length > 0)
    : [];
  const match = typeof code === 'string' ? entries.find((d) => d.code === code) : undefined;
  return match ? { ok: true, entry: match } : { ok: false, allowed: entries.map((d) => d.code) };
}

/** The system closed this attempt: its wrap-up lapsed with nothing saved ({@link AUTO_DISPOSITION_CODE}). */
export function closedBySystem(attempt: Pick<AgencyCallAttemptRecord, 'disposition_code'> | null | undefined): boolean {
  return attempt?.disposition_code === AUTO_DISPOSITION_CODE;
}

/**
 * Whether this attempt can be dispositioned at all, and why not if it cannot.
 *
 * Two refusals, each distinct from `already_dispositioned` so the console can
 * say "this call was closed automatically" or "it never connected" rather than
 * "you already did this": different facts, and only one of them is the agent's
 * doing. A call the system closed is `attempt_auto_closed`, and the route lets
 * the agent go on it (their wrap-up for it ends).
 *
 * **Never reached the agent** is keyed on `bridged_at`, not on the outcome. The
 * outcome is a classification that can be absent or late; `bridged_at` is the
 * instant media actually joined the two parties, so it is the only honest answer
 * to "was there a conversation to write up". A call that rang out has nothing to
 * disposition and never will.
 */
export function dispositionRefusal(attempt: AgencyCallAttemptRecord): AgencyActionErrorCode | null {
  // A wrap-up redial owes the CONVERSATION's outcome whatever its own: one that rang out
  // still carries it (`wrapup-redial.ts`), so it is dispositionable without a bridge,
  // but only once it has ENDED. While it is still queued or ringing nothing has parked
  // the customer for this write-up (the contact is `in_flight` under the live dial), so
  // the disposition could not release them, and the dial's end would park them
  // `connected` behind a write-up already taken: held for ever. A redial that bridged is
  // dispositionable mid-call like any conversation (the bridge parked the customer).
  if (attempt.bridged_at === null && (!attempt.redial_number || attempt.state !== 'ended')) {
    return 'attempt_not_dispositionable';
  }
  // An OPEN question, and this line is the whole of it. An agent whose
  // wrap-up lapsed and who then submits their real disposition is refused, and
  // the record of what was actually said is lost in favour of the auto-close.
  //
  // That follows the frozen contract, which names this case explicitly, so it is
  // deliberate rather than an oversight. But the argument against it is real:
  // `no_disposition` is an admission of ABSENCE, not a substantive claim, so
  // overwriting it with the agent's real account differs in kind from
  // overwriting one real code with another — which is what the 409 exists to
  // prevent. A third option loses nothing: supersede *and* keep both.
  //
  // It is not a two-line change, which is why it is an open question and not a
  // TODO: `no_disposition` feeds the retry policy, so anything that lets a later
  // submission replace it has to decide whether the retry decision is recomputed
  // retroactively. Do not "just allow it" here.
  //
  // What changed is who meets it. The reaper spares a wrap-up its agent is still in
  // (`findLapsedWrapups`), so this refusal reaches an agent who was gone when the call
  // was closed and came back to it; the route then ends their wrap-up for it, so a call
  // nothing can save no longer holds them out of the pool.
  if (closedBySystem(attempt)) return 'attempt_auto_closed';
  return null;
}

/**
 * Steps 1–4 of the `AgencyActorFields` ownership rule, in order.
 *
 * `reservedAgentUserId` is the user id behind the attempt's
 * `reserved_agent_id` **session**, resolved by the caller — the two columns are
 * different kinds of id and comparing them directly is the mistake this
 * signature exists to prevent.
 *
 * A null `reservedAgentUserId` (no reserved agent, or the session row is gone)
 * cannot match anything, so it falls to step 4: an attempt with no reserved
 * agent is not yours either, and a supervisor with `on_behalf` is still the
 * right way in.
 */
export function checkActor(
  reservedAgentUserId: string | null,
  actor: { agent_user_id?: unknown; on_behalf?: unknown },
): { ok: true; onBehalf: boolean; actorUserId: string } | { ok: false; code: AgencyActionErrorCode } {
  const actorUserId = typeof actor.agent_user_id === 'string' ? actor.agent_user_id.trim() : '';
  // 1. There is no anonymous disposition. It is the record of who said what
  //    about a customer, so an unattributed one is worth less than none.
  if (!actorUserId) return { ok: false, code: 'missing_actor' };
  // 2. The reserved agent, writing up their own call.
  if (reservedAgentUserId !== null && actorUserId === reservedAgentUserId) {
    return { ok: true, onBehalf: false, actorUserId };
  }
  // 3. Someone else, and the public API layer has vouched that they hold
  //    `agency.supervise`. This layer does not evaluate RBAC — which is exactly
  //    why the public API layer asserts it — so the flag is trusted and the fact
  //    is recorded, not inferred.
  if (actor.on_behalf === true) return { ok: true, onBehalf: true, actorUserId };
  // 4.
  return { ok: false, code: 'not_your_attempt' };
}

/**
 * Catalog-driven validation of the submitted fields.
 *
 * `requires_note` / `requires_datetime` are enforced here **as well as** in the
 * console, and that duplication is the point: they are operator config, a
 * console can hold a stale catalog for a whole shift, and the server is the only
 * place the requirement is actually true.
 */
export function validateDispositionFields(
  entry: AgencyDisposition,
  body: { notes?: unknown; callback_at?: unknown; promise_date?: unknown; promise_amount?: unknown },
  now: Date,
  /**
   * The customer's today, for a promised date (PT4): `promiseTodayFor` with the contact's
   * zone, else the campaign's. Absent: today in UTC (a call with no contact or campaign has
   * no promise to judge, since only a campaign catalogue may ask for one).
   */
  promiseToday?: PromiseDay,
  /**
   * The promised date stored on the call when it already carries THIS entry's code (a same-code
   * replay): sent again, it is not refused for its day having passed (`validatePromiseFields`).
   * Absent or null on a first save.
   */
  recordedPromiseDate?: string | null,
): { ok: true; notes: string | null; callbackAt: Date | null; promise: ValidPromise | null }
  | { ok: false; code: AgencyActionErrorCode } {
  const notesRaw = typeof body.notes === 'string' ? body.notes : null;
  // Whitespace is not a note. Without the trim, `requires_note` is satisfiable
  // with a space — which passes the check and records nothing.
  if (entry.requires_note && (notesRaw === null || notesRaw.trim().length === 0)) {
    return { ok: false, code: 'note_required' };
  }

  const hasCallback = body.callback_at !== undefined && body.callback_at !== null && body.callback_at !== '';
  if (entry.requires_datetime && !hasCallback) return { ok: false, code: 'datetime_required' };

  let callbackAt: Date | null = null;
  if (hasCallback) {
    if (typeof body.callback_at !== 'string') return { ok: false, code: 'invalid_callback_at' };
    const parsed = new Date(body.callback_at);
    if (Number.isNaN(parsed.getTime())) return { ok: false, code: 'invalid_callback_at' };
    // A callback in the past is a promise already broken: the contact would be
    // immediately dialable, so the customer told "Tuesday" is called now.
    if (parsed.getTime() <= now.getTime()) return { ok: false, code: 'invalid_callback_at' };
    callbackAt = parsed;
  }

  // Promise to pay (PT8): after the note and the callback, in the order the pad shows them.
  const promise = validatePromiseFields(entry, body, promiseToday ?? todayIn('UTC', now)!, recordedPromiseDate);
  if (!promise.ok) return { ok: false, code: promise.code };

  return { ok: true, notes: notesRaw, callbackAt, promise: promise.promise };
}

/**
 * The customer's today for a promised date (PT4): in the contact's zone when it is usable,
 * else the campaign's default, else UTC. The same zone choice as calling hours
 * (`resolveCallingWindow`), so "today" is the day the customer is living in.
 */
export function promiseZoneFor(contactTimezone: string | null | undefined, campaignTimezone: string | null | undefined): string {
  if (isUsableTimezone(contactTimezone)) return contactTimezone!.trim();
  if (isUsableTimezone(campaignTimezone)) return campaignTimezone!.trim();
  return 'UTC';
}

/** Human copy for each refusal. The console keys off `code`; this is its fallback. */
export function dispositionErrorMessage(code: AgencyActionErrorCode): string {
  switch (code) {
    case 'missing_actor':
      return 'The request did not identify who is dispositioning this call.';
    case 'not_your_attempt':
      return 'This call was handled by another agent.';
    case 'unknown_disposition_code':
      return 'That disposition code is not in this campaign\'s catalogue.';
    case 'invalid_dnc_scope':
      return 'The do-not-call scope must be "campaign" or "tenant".';
    case 'note_required':
      return 'This disposition requires a note.';
    case 'datetime_required':
      return 'This disposition requires a callback date and time.';
    case 'invalid_callback_at':
      return 'The callback time must be a valid date in the future.';
    // Promise to pay (PT8). The app versions that predate it show this text as it is, so it
    // names what to do, including updating the app.
    case 'promise_required':
      return 'This outcome needs the date the customer promised to pay. If your app does not ask for one, update it or pick another outcome.';
    case 'invalid_promise_date':
      return `The promised payment date must be a real date, not before today in the customer's timezone and at most ${AGENCY_PROMISE_MAX_DAYS_AHEAD} days ahead.`;
    case 'invalid_promise_amount':
      return 'The promised amount must be a number of 0 or more with at most two decimal places.';
    case 'promise_not_expected':
      return 'This outcome does not record a promise to pay. Remove the promised date and amount, or pick the promise outcome.';
    case 'attempt_not_dispositionable':
      return 'This call cannot be dispositioned: it never connected, or its redial has not ended.';
    case 'attempt_auto_closed':
      return 'This call was closed automatically because no outcome was saved in time, so it cannot be dispositioned now. The agent can take the next call.';
    case 'already_dispositioned':
      return 'This call already has a different disposition recorded.';
    case 'attempt_not_live':
      return 'This call is no longer connected on this server, so it cannot be hung up here.';
    default:
      return 'The request was refused.';
  }
}

/**
 * The copy for a promise refusal (PT8), or null for any other reason: the station's four, and
 * the soft phone's `promise_needs_contact` (PT13).
 */
export function promiseRefusalMessage(reason: string): string | null {
  if (reason === 'promise_needs_contact') {
    return 'A promise to pay cannot be saved on this call: the number is not an open contact on the campaign\'s list. Pick another outcome and put the promise in the note.';
  }
  return reason === 'promise_required' || reason === 'invalid_promise_date'
    || reason === 'invalid_promise_amount' || reason === 'promise_not_expected'
    ? dispositionErrorMessage(reason)
    : null;
}
