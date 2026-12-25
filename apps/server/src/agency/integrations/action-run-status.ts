/**
 * What MagickVoice's word for a message means for a run (`docs/integrations.md` §8, MV70–MV75).
 * Pure: the worker (`action-run-worker.ts`), the status check (`action-run-status-check.ts`) and
 * their unit tests read it.
 *
 * ── The run's status for a message's (MV70) ──────────────────────────────────
 * `queued` and `sent` at MagickVoice are both the run's `sent`: from Agency's side the message is
 * handed over, and the queue at MagickVoice (credits, its own pace, the provider) is MagickVoice's
 * to work through. The status check reads the remote word and
 * follows it. `delivered` and `read` are the run's own; `failed` is the run's `failed`, its reason
 * the failure's code (`message_<code>`, MV71). A status this build does not know moves nothing.
 *
 * ── Never backwards (MV72) ───────────────────────────────────────────────────
 * `read` beats `delivered` beats `sent`. `failed` is taken only from `sent`: a message MagickVoice
 * has said was delivered reached the customer, and a later failure of it says nothing Agency can
 * act on. {@link movesForward} is the rule; the repository's write carries the same rule in SQL, so
 * a stale read raced by a newer one cannot undo it.
 *
 * ── When to look again (MV73) ────────────────────────────────────────────────
 * Seven looks at most, each at its own time after the send ({@link STATUS_CHECK_AFTER_S}): the first
 * about a minute after the send ({@link STATUS_CHECK_FIRST_S}, the default of the worker's
 * `statusFirstCheckS`, `AGENCY_AUTOMATION_STATUS_FIRST_CHECK_SECONDS`, MV99), then about 5 and 30 minutes, 3, 12
 * and 24 hours after the send, and a last one just before {@link STATUS_CHECK_CEILING_MS} (48 h);
 * then a run still `sent` keeps `sent`, with `delivery_status_unchecked` and a line saying the checks
 * stopped. Thinned from a minute-by-minute start (MV82) so that an account sending at its full pace
 * (20 a minute, MV54) needs at most 140 reads a minute, inside the check's own pace.
 *
 * ── A fallback while events flow (MV126) ─────────────────────────────────────
 * That full schedule is kept for an account whose events are not flowing (no events sweep finishing
 * passes, MV125). While they flow, a message is looked at only about 15 minutes, 3 hours and 24
 * hours after its send and once more before 48 hours ({@link STATUS_CHECK_FALLBACK_AFTER_S}), and a
 * started automation always so (MV127). Whatever the schedules, at most
 * {@link STATUS_CHECK_MAX_LOOKS} looks a run, and none past the 48-hour ceiling.
 *
 * ── A wait inside an automation (MV170) ──────────────────────────────────────
 * A started automation that says it is at a wait is next looked at just after the wait ends, past
 * the 48-hour ceiling when the wait is, on looks of its own: at most {@link WAIT_LOOKS_MAX} a run,
 * none later than {@link WAIT_LOOK_CEILING_MS} after its start ({@link nextAutomationLook}). And one
 * that finished with a message sent gets one more look about 15 minutes after it finished
 * ({@link lateLookAt}): a provider can refuse a message MagickVoice had already handed it.
 */
import {
  AGENCY_ACTION_RUN_MESSAGE_FAILURE_REASONS,
} from '@magick-agency/contracts/api/agency/automation-runs';
import { INTEGRATION_MESSAGE_FAILURE_CODES } from './integration-transport.js';

/** The run statuses a message MagickVoice accepted can hold. */
export type TrackedRunStatus = 'sent' | 'delivered' | 'read' | 'failed';

const RANK: Readonly<Record<Exclude<TrackedRunStatus, 'failed'>, number>> = { sent: 1, delivered: 2, read: 3 };

/** The run's status for MagickVoice's message status, or null for a status this build does not know. */
export function runStatusOf(remote: string): TrackedRunStatus | null {
  switch (remote) {
    case 'queued':
    case 'sent': return 'sent';
    case 'delivered': return 'delivered';
    case 'read': return 'read';
    case 'failed': return 'failed';
    default: return null;
  }
}

/** Whether a run at `from` may move to `to` (module note: forward only; `failed` from `sent` only). */
export function movesForward(from: TrackedRunStatus, to: TrackedRunStatus): boolean {
  if (from === 'failed' || from === 'read') return false;
  if (to === 'failed') return from === 'sent';
  return RANK[to] > RANK[from];
}

/** Whether a run at `status` is still worth looking at: `sent` and `delivered` (a delivered message may yet be read). */
export function isStillTracked(status: TrackedRunStatus): boolean {
  return status === 'sent' || status === 'delivered';
}

const FAILURE_CODES: ReadonlySet<string> = new Set(INTEGRATION_MESSAGE_FAILURE_CODES);

/** The run's reason for a message's failure code (MV71): `message_<code>`, `message_unknown` for a code not on the list. */
export function failureReasonOf(code: string | null | undefined): (typeof AGENCY_ACTION_RUN_MESSAGE_FAILURE_REASONS)[number] {
  const known = typeof code === 'string' && FAILURE_CODES.has(code) ? code : 'unknown';
  return `message_${known}` as (typeof AGENCY_ACTION_RUN_MESSAGE_FAILURE_REASONS)[number];
}

/**
 * The run's line for a delivery failure: the server's own words (MV59: a reason whose line the
 * server writes, never MagickVoice's message).
 */
export const MESSAGE_FAILURE_DETAIL: Readonly<Record<(typeof AGENCY_ACTION_RUN_MESSAGE_FAILURE_REASONS)[number], string>> = {
  message_outside_service_window: 'WhatsApp would not deliver it: the customer has not messaged this number recently enough',
  message_recipient_unavailable: 'WhatsApp could not deliver it to this number',
  message_template_invalid: 'WhatsApp did not accept the template with these values',
  message_template_paused: 'WhatsApp has paused this template',
  message_rate_limited: 'WhatsApp refused it for sending too fast',
  message_connection_unavailable: 'The WhatsApp number it was sent from was not available',
  message_provider_error: 'WhatsApp could not send it',
  message_unknown: 'MagickVoice said the message failed',
};

/**
 * The full schedule's looks after the first, by the time since the send (MV73, MV82): about 5 and
 * 30 minutes, 3, 12 and 24 hours, and 47 h 59 min after it. Timed from the send, not from the look
 * before, so a first look later than a minute (a configured `statusFirstCheckSeconds`, MV99, or the
 * fallback's 15 minutes before events stopped flowing, MV126) still reaches the last look just
 * before the ceiling.
 */
export const STATUS_CHECK_AFTER_S = [300, 1800, 10800, 43200, 86400, 172740] as const;
/** The first look, after the send: the default of `AGENCY_AUTOMATION_STATUS_FIRST_CHECK_SECONDS` (MV99). */
export const STATUS_CHECK_FIRST_S = 60;
/** No look past this long after `sent_at` (MV73). */
export const STATUS_CHECK_CEILING_MS = 48 * 3600 * 1000;

/**
 * The next look on the full schedule after a look at `now` (MV73): the first of
 * {@link STATUS_CHECK_AFTER_S} after the send more than a minute after `now`, or null when none is
 * left before the ceiling (48 h after `sentAt`): the checks stop there. `now` and `sentAt` in ms.
 */
export function nextCheckAt(sentAt: number, now: number): Date | null {
  return nextMarkAt(STATUS_CHECK_AFTER_S, sentAt, now);
}

/** The ceiling's line on a run still `sent` (MV73). */
export const STATUS_UNCHECKED_DETAIL = 'Stopped checking delivery 48 hours after it was sent';

/**
 * The status check as a fallback (MV126): when events are flowing for the account (MV125: its link's
 * events sweep finishing passes with MagickVoice answering), MagickVoice's events move the run
 * within about a minute, so the poll only covers an event that never came. It then looks on this
 * thinned schedule, by the time since the send: about 15 minutes, 3 hours and 24 hours after it, and
 * a last look just before the 48-hour ceiling. A started automation (MV127) is always on it.
 */
export const STATUS_CHECK_FALLBACK_AFTER_S = [900, 10800, 86400, 172740] as const;

/**
 * The most looks (claims) the status check gives one run, whichever schedule it was on, look by
 * look (MV126): the full schedule's seven. The look that reaches it is the last; a claim past it
 * (a check whose process died and whose lease lapsed) stops the checks without asking.
 */
export const STATUS_CHECK_MAX_LOOKS = 7;

/** A look up to this long before a mark (either schedule's) counts as that mark's: the next look is the mark after it. */
const FALLBACK_SLACK_MS = 60_000;

/**
 * The next look on the thinned schedule after a look at `now` (MV126): the first mark after the
 * send more than a minute after `now`, or null when none is left (the checks stop). `now` and
 * `sentAt` in milliseconds.
 */
export function nextFallbackCheckAt(sentAt: number, now: number): Date | null {
  return nextMarkAt(STATUS_CHECK_FALLBACK_AFTER_S, sentAt, now);
}

/** Both schedules' rule: the first mark after the send more than a minute after `now`, none past the ceiling. */
function nextMarkAt(marksS: readonly number[], sentAt: number, now: number): Date | null {
  for (const after of marksS) {
    const at = sentAt + after * 1000;
    if (at > now + FALLBACK_SLACK_MS) return at > sentAt + STATUS_CHECK_CEILING_MS ? null : new Date(at);
  }
  return null;
}

/** The first look after a send at `sentAt` (ms) on the thinned schedule (MV126, MV127). */
export function firstFallbackCheckAt(sentAt: number): Date {
  return new Date(sentAt + STATUS_CHECK_FALLBACK_AFTER_S[0] * 1000);
}

/**
 * The first look at a started automation known to have a wait step (MV172), after its start: its
 * first message may go in seconds and nothing is heard until the wait ends, so waiting for the
 * schedule's 15 minutes would say "no result yet" of a message already sent.
 */
export const EARLY_LOOK_AFTER_MS = 60_000;

/** Whether a claimed look at a still running automation is that early one: the schedule's first is still to come and no wait is known. */
export function isEarlyLook(run: { wait_looks: number; waiting_until: Date | null }, now: number, sentAt: number): boolean {
  return run.waiting_until === null && run.wait_looks === 0 && now < firstFallbackCheckAt(sentAt).getTime() - FALLBACK_SLACK_MS;
}

/** The most looks a wait gives a run beyond the schedule's (MV170; `ck_agency_action_runs_wait_looks`). */
export const WAIT_LOOKS_MAX = 8;
/** No look for a wait past this long after the start (MV170): 30 days. */
export const WAIT_LOOK_CEILING_MS = 30 * 86_400_000;
/** A wait's look is this long after it ends: MagickVoice wakes the run within its own minute. */
export const WAIT_LOOK_AFTER_MS = 60_000;
/**
 * The looks of a run that waited, once no schedule's look is left and it says no wait: 15 minutes on,
 * then four times as long each, a day at most, so an hour's outage does not use them all.
 */
const AFTER_WAIT_FIRST_MS = 900_000;

/** When a run is looked at next (null: the checks stop), and the wait looks it has then used. */
export interface NextLook {
  at: Date | null;
  waitLooks: number;
}

/**
 * The look after a look at `now` for a started automation that is still running (MV127, MV170):
 * just after `waitingUntil` while that is ahead, else the thinned schedule's next, else (a run that
 * waited) a look of its own. `run.checks` counts this look; the start itself is look 0.
 */
export function nextAutomationLook(
  run: { checks: number; wait_looks: number }, now: number, sentAt: number, waitingUntil: Date | null,
): NextLook {
  const used = run.wait_looks;
  const extra = (at: number): NextLook | null =>
    used < WAIT_LOOKS_MAX && at <= sentAt + WAIT_LOOK_CEILING_MS ? { at: new Date(at), waitLooks: used + 1 } : null;
  if (waitingUntil !== null && waitingUntil.getTime() > now) {
    const look = extra(waitingUntil.getTime() + WAIT_LOOK_AFTER_MS);
    if (look) return look;
  }
  const scheduled = run.checks - used >= STATUS_CHECK_MAX_LOOKS ? null : nextFallbackCheckAt(sentAt, now);
  if (scheduled) return { at: scheduled, waitLooks: used };
  const after = used === 0 ? null : extra(now + Math.min(AFTER_WAIT_FIRST_MS * 4 ** (used - 1), 86_400_000));
  return after ?? { at: null, waitLooks: used };
}

/** Whether a claimed look at a still running automation is past every bound: nothing is asked (MV127, MV170). */
export function automationLookTooLate(run: { checks: number; wait_looks: number }, now: number, sentAt: number): boolean {
  if (run.checks > STATUS_CHECK_MAX_LOOKS + run.wait_looks) return true;
  // A day's grace: a look due just before the ceiling may be claimed after it.
  return now >= sentAt + (run.wait_looks === 0 ? STATUS_CHECK_CEILING_MS : WAIT_LOOK_CEILING_MS + 86_400_000);
}

/** How long after an automation finished its one later look is (MV170). */
export const LATE_LOOK_AFTER_MS = 900_000;

/**
 * The one look after an automation finished (MV170), or null: only when it reported its steps and at
 * least one was sent. `as` how old that report is: `event`, a snapshot taken when it finished,
 * however late it arrived; `read`, live now, so a finish longer ago than the wait needs no look.
 */
export function lateLookAt(steps: ReadonlyArray<{ status: string }> | null | undefined, finishedAt: Date | null, now: number, as: 'event' | 'read'): Date | null {
  if (!steps?.some((s) => s.status === 'sent')) return null;
  const at = (finishedAt?.getTime() ?? now) + LATE_LOOK_AFTER_MS;
  if (at > now) return new Date(Math.min(at, now + LATE_LOOK_AFTER_MS));
  return as === 'event' ? new Date(now) : null;
}

/** A MagickVoice error code as a run's line may carry it: its own closed-looking shape only. */
const ERROR_CODE = /^[a-z0-9_.-]{1,64}$/i;

/** MagickVoice's codes for a run it ended because somebody switched its automation off or deleted it while the run was going: the run's line, and why its messages were not sent. */
const AUTOMATION_STOPPED = {
  automation_paused: { detail: 'The MagickVoice automation was switched off before this run finished', why: 'the automation was switched off in MagickVoice' },
  automation_deleted: { detail: 'The MagickVoice automation was deleted before this run finished', why: 'the automation was deleted in MagickVoice' },
} as const;

const isStoppedCode = (code: string | null): code is keyof typeof AUTOMATION_STOPPED => code !== null && Object.hasOwn(AUTOMATION_STOPPED, code);

/** Why a failed run's messages still to come were not sent (MV169), told by its stored `detail`; null when the automation itself broke. */
export function automationStoppedWords(reason: string | null, detail: string | null): string | null {
  if (reason !== 'automation_failed') return null;
  return Object.values(AUTOMATION_STOPPED).find((s) => s.detail === detail)?.why ?? null;
}

/**
 * What a finished MagickVoice automation run does to its `run_automation` run (MV116), by its final
 * status and error code (its `automation_run.finished`, a look, or a start answered already
 * finished): `succeeded` is the run's `delivered` (the console's "Completed", MV115); `failed` is
 * `failed` (`automation_failed`, the error's code in the server's line, never its message;
 * words of its own when the automation was switched off or deleted meanwhile, MV169);
 * `cancelled` is `cancelled`: `automation_event_not_accepted` or `automation_conditions_not_met`
 * when MagickVoice's code says the automation chose to do nothing (MV149), else `automation_cancelled`.
 */
export function automationRunOutcomeOf(status: 'succeeded' | 'failed' | 'cancelled', errorCode: string | null): {
  status: 'delivered' | 'failed' | 'cancelled'; reason: string | null; detail: string | null;
} {
  switch (status) {
    case 'succeeded': return { status: 'delivered', reason: null, detail: null };
    case 'cancelled':
      if (errorCode === 'event_not_accepted') {
        return { status: 'cancelled', reason: 'automation_event_not_accepted', detail: "The MagickVoice automation does not listen for this rule's event, so it did nothing" };
      }
      if (errorCode === 'conditions_not_met') {
        return { status: 'cancelled', reason: 'automation_conditions_not_met', detail: "The MagickVoice automation's conditions did not match this run, so it did nothing" };
      }
      return { status: 'cancelled', reason: 'automation_cancelled', detail: 'The MagickVoice automation was cancelled on MagickVoice' };
    default:
      return {
        status: 'failed', reason: 'automation_failed',
        detail: isStoppedCode(errorCode) ? AUTOMATION_STOPPED[errorCode].detail
          : `The MagickVoice automation failed${errorCode && ERROR_CODE.test(errorCode) ? ` (${errorCode})` : ''}`,
      };
  }
}
