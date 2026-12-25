/**
 * The automation runs' safety checks (`docs/integrations.md` §8, rulings MV49–MV55): whether a run
 * may be sent to the customer now, judged twice by one definition, when the run is written (the
 * enqueue, `action-run-enqueue.ts`) and again just before its send (the worker,
 * `action-run-worker.ts`), because hours or days can pass between the two (a backoff, a deferral)
 * and the customer's state can change in them (a DNC mark, a message another rule sent).
 *
 * In order, the first that holds decides:
 *  1. **The campaign stopped** (MV55): `stopping` or `stopped`. At the enqueue the run is written
 *     `skipped`; just before the send it is `cancelled` (`campaign_stopped`), as Stop cancels the
 *     runs already waiting (MV48). Not for a run whose last send is unclear (`sendUnclear`, MV48
 *     amended): the Stop is the one check it passes, and it meets every other check below, so a
 *     resend after the Stop is still never made to a DNC number or outside calling hours. That pass
 *     has a time limit (MV98): once `AGENCY_AUTOMATION_UNCLEAR_AFTER_STOP_HOURS` have gone by since
 *     the Stop (the campaign's `stopping_at`), or when the Stop's time is not on record, such a run
 *     is `cancelled` (`unclear_send_after_stop`) instead.
 *  2. **A suppress outcome** (MV51): the call's outcome is a catalogue entry with `suppress: true`
 *     (`outcomeSuppresses`, read as the automatic outcomes read it) → `skipped`.
 *  3. **Do Not Call** (MV50): the number the run acts on, checked as the dial is (`DncRegistry.check`,
 *     the campaign's account and campaign scopes) → `skipped` when listed, or when the number cannot
 *     be checked (not E.164). When the list cannot be read it fails closed: `skipped` at the enqueue,
 *     put back with the backoff just before the send (a try counted, `failed` after the last).
 *  4. **The per-contact cap** (MV53, WhatsApp only): `AGENCY_AUTOMATION_CONTACT_CAP` messages of one
 *     template to one number per linked account in `AGENCY_AUTOMATION_CONTACT_CAP_HOURS` → `skipped`.
 *  5. **Quiet hours** (MV52): outside the contact's calling window (`calling-hours.ts`, the contact's
 *     zone, else the campaign's) the run waits for the window's next opening, its due time moved
 *     there, not counted as a try. A window with no opening at all → `skipped`.
 *  6. **The pace** (MV54, just before the send only: the enqueue sends nothing):
 *     `AGENCY_AUTOMATION_SENDS_PER_MINUTE` WhatsApp sends, and apart from them
 *     `AGENCY_AUTOMATION_STARTS_PER_MINUTE` automation starts (MV164), per linked account in any
 *     minute; past it the run waits until the oldest of its kind is a minute old, not counted as a try.
 *
 * 1–5 are about the customer and apply to a call's run only; a campaign trigger's run has no
 * customer and meets only the pace. Every skip carries a reason code (a closed list,
 * `ActionRunSkipReason`) and a line for people in plain words.
 */
import type {
  ActionRunDeferReason,
  ActionRunSafetyStage,
  ActionRunSkipReason,
} from '@magick-agency/observability/metrics/agency';
import type { AgencyAutomationActionKind } from '@magick-agency/contracts/agency';
import { outcomeSuppresses } from '@magick-agency/domain/auto-disposition';
import { config } from '../../config/index.js';
import { callingWindowState, nextWindowOpen, resolveCallingWindow, type CallingWindow } from '../calling-hours.js';
import type { DncCheck, DncCheckScope } from '../dnc-registry.js';

/** The limits (the agency block's `automations` keys, `config/blocks/agency.ts`). */
export interface ActionRunSafetyLimits {
  contactCap: number;
  contactCapHours: number;
  /** WhatsApp messages per linked account in any minute (MV54). */
  sendsPerMinute: number;
  /** Automations started per linked account in any minute, counted apart (MV164). */
  startsPerMinute: number;
  /** MV98: how long after the Stop a run whose last send is unclear may still be sent again. */
  unclearAfterStopHours: number;
}

/** A run's own pace: a message's sends or an automation's starts per account per minute (MV54, MV164). */
export function pacePerMinute(limits: Pick<ActionRunSafetyLimits, 'sendsPerMinute' | 'startsPerMinute'>, actionKind: AgencyAutomationActionKind): number {
  return actionKind === 'run_automation' ? limits.startsPerMinute : limits.sendsPerMinute;
}

/** The configured limits, read per call so a test can change them. */
export function actionRunSafetyLimits(): ActionRunSafetyLimits {
  return config.agency.automations;
}

/** One run as the checks read it. */
export interface ActionRunSafetySubject {
  tenantId: string;
  accountId: string;
  campaignId: string;
  /** A call's run (its trigger is `call.*`): the customer checks apply. */
  isCall: boolean;
  campaignStatus: string;
  /** The campaign's outcome list, and the call's outcome code (a person's, else the automatic one). */
  catalog: unknown;
  outcomeCode: string | null;
  /** The number the run acts on (a WhatsApp message's `to`, else the contact's); null when the call's contact is gone. */
  phone: string | null;
  /** A WhatsApp run's cap key; null for any other. */
  cap: { to: string; templateName: string } | null;
  /** The contact's calling window, resolved; null when the call's contact is gone. */
  window: CallingWindow | null;
  /**
   * Just before the send: the run's last send is unclear (`send_unclear`, MV81), so it may have
   * reached the customer. The Stop does not cancel such a run (MV48 amended); every other check
   * still holds. Absent: false.
   */
  sendUnclear?: boolean;
  /**
   * When Stop was pressed (the campaign's `stopping_at`, else its `ended_at`): the start of MV98's
   * time limit for a run whose last send is unclear. Absent or null on a stopped campaign: not on
   * record, so the limit counts as passed.
   */
  stoppedAt?: Date | null;
  /** The run's action, for its own pace (MV164) and the words of a line about it (a message's send, an automation's start). Absent: a message. */
  actionKind?: AgencyAutomationActionKind;
}

/** What the checks decided. */
export type ActionRunSafetyVerdict =
  | { kind: 'clear' }
  | { kind: 'skip'; reason: ActionRunSkipReason; detail: string }
  | { kind: 'defer'; reason: ActionRunDeferReason; until: Date; detail: string }
  | { kind: 'cancel'; reason: 'campaign_stopped' | 'unclear_send_after_stop'; detail: string }
  | { kind: 'retry'; reason: 'dnc_unavailable'; detail: string };

/** The reads the checks make (the database; doubles in unit tests). */
export interface ActionRunSafetyReads {
  dnc(tenantId: string, phone: string, scope: DncCheckScope): Promise<DncCheck>;
  /** Runs already counted against the cap for this key (MV53). */
  capCount(subject: ActionRunSafetySubject & { cap: { to: string; templateName: string } }, windowHours: number): Promise<number>;
}

/** Just before a send, the pace's read too (MV54, MV164): the account's runs of the run's kind sent in the last minute. */
export interface ActionRunSendSafetyReads extends ActionRunSafetyReads {
  recentSends(tenantId: string, accountId: string, actionKind: AgencyAutomationActionKind): Promise<{ sent: number; oldest: Date | null }>;
}

/** The reads a stage makes: the send's include the pace's. */
export type ActionRunSafetyReadsAt<S extends ActionRunSafetyStage> = S extends 'send' ? ActionRunSendSafetyReads : ActionRunSafetyReads;

/** What the checks read of a call's run, as the enqueue's and the send's reads both answer it. */
export interface ActionRunSafetyFacts {
  tenant_id: string;
  account_id: string;
  campaign_id: string;
  campaign_status: string;
  disposition_catalog: unknown;
  disposition_code: string | null;
  auto_disposition_code: string | null;
  /** Null when the call's contact (or the call) is gone. */
  contact_id: string | null;
  phone_e164: string | null;
  contact_timezone: string | null;
  calling_window_start: string;
  calling_window_end: string;
  calling_days: number[];
  default_timezone: string;
}

/**
 * The checks' subject for a run of `facts`: `cap` its WhatsApp cap key (null for any other), the
 * number it acts on the message's `to`, else the contact's; the contact's calling window in the
 * contact's zone, else the campaign's. A call whose contact is gone has neither.
 */
export function safetySubjectOf(
  facts: ActionRunSafetyFacts,
  cap: { to: string; templateName: string } | null,
  isCall = true,
): ActionRunSafetySubject {
  const gone = facts.contact_id === null;
  return {
    tenantId: facts.tenant_id,
    accountId: facts.account_id,
    campaignId: facts.campaign_id,
    isCall,
    campaignStatus: facts.campaign_status,
    catalog: facts.disposition_catalog,
    outcomeCode: facts.disposition_code ?? facts.auto_disposition_code,
    phone: gone ? null : (cap?.to ?? facts.phone_e164),
    cap,
    // No calling ceiling: an automation sends a message, never a call (the ceiling, SEC10, holds calls).
    window: gone ? null : resolveCallingWindow(facts, { timezone: facts.contact_timezone }, null),
  };
}

/** The lines for people (simple Indian English, British spelling). */
export const ACTION_RUN_SAFETY_DETAIL = {
  campaign_stopped: 'Campaign stopped',
  outcome_suppressed: 'This outcome is set to suppress the contact',
  dnc_listed: 'The number is on the do-not-call list',
  number_unverifiable: 'The number could not be checked against the do-not-call list',
  dnc_unavailable_skip: 'The do-not-call list could not be checked, so nothing was sent',
  dnc_unavailable_retry: 'The do-not-call list could not be checked; it will be tried again',
  no_calling_window: "The contact's calling hours have no next opening, so nothing was sent",
  call_not_found: 'The call this message was for is no longer on record',
  outside_calling_hours: "Waiting for the contact's calling hours to open",
  pace_limited: "Waiting to keep this account's steady sending pace",
} as const;

/**
 * MV98's line, by the configured limit: "Campaign stopped and this message's earlier send could not be
 * confirmed within 24 hours, so it was not sent again". The worker's `closingDetail` adds "An earlier
 * try may already have sent this message." (the run's last send is unclear by definition).
 */
export function unclearAfterStopDetail(hours: number, actionKind: 'whatsapp_template' | 'run_automation' = 'whatsapp_template'): string {
  const within = hours === 1 ? 'an hour' : `${hours} hours`;
  return actionKind === 'run_automation'
    ? `Campaign stopped and this automation's earlier start could not be confirmed within ${within}, so it was not started again`
    : `Campaign stopped and this message's earlier send could not be confirmed within ${within}, so it was not sent again`;
}

/** Whether MV98's limit has passed: `stoppedAt` plus `hours` reached by `now`, or no Stop time on record. */
export function unclearAfterStopPassed(stoppedAt: Date | null | undefined, hours: number, now: Date): boolean {
  return !(stoppedAt instanceof Date) || now.getTime() >= stoppedAt.getTime() + hours * 3_600_000;
}

/** "Already sent this template to this contact in the last 24 hours", by the configured window. */
export function contactCapDetail(hours: number): string {
  return `Already sent this template to this contact in the last ${hours === 1 ? 'hour' : `${hours} hours`}`;
}

/** The campaign statuses after Stop was pressed. */
const STOPPED: ReadonlySet<string> = new Set(['stopping', 'stopped']);

/**
 * Judge `subject` at `stage` (module note). `alsoCounted`: runs of the same cap key written earlier
 * in this one enqueue (two rules of one call naming one template), which the database cannot see yet.
 * Throws only when a read throws (the DNC read never does: it answers `unavailable`).
 */
export async function judgeActionRun<S extends ActionRunSafetyStage>(
  stage: S,
  subject: ActionRunSafetySubject,
  reads: ActionRunSafetyReadsAt<S>,
  limits: ActionRunSafetyLimits,
  now: Date,
  alsoCounted = 0,
): Promise<ActionRunSafetyVerdict> {
  if (subject.isCall) {
    if (STOPPED.has(subject.campaignStatus)) {
      const unclear = stage === 'send' && subject.sendUnclear === true;
      if (!unclear) {
        return stage === 'enqueue'
          ? { kind: 'skip', reason: 'campaign_stopped', detail: ACTION_RUN_SAFETY_DETAIL.campaign_stopped }
          : { kind: 'cancel', reason: 'campaign_stopped', detail: ACTION_RUN_SAFETY_DETAIL.campaign_stopped };
      }
      // MV98: the unclear send's pass of the Stop ends once the limit has gone by since the Stop.
      if (unclearAfterStopPassed(subject.stoppedAt, limits.unclearAfterStopHours, now)) {
        return { kind: 'cancel', reason: 'unclear_send_after_stop', detail: unclearAfterStopDetail(limits.unclearAfterStopHours, subject.actionKind) };
      }
    }
    if (outcomeSuppresses(subject.catalog, subject.outcomeCode)) {
      return { kind: 'skip', reason: 'outcome_suppressed', detail: ACTION_RUN_SAFETY_DETAIL.outcome_suppressed };
    }
    if (subject.phone === null || subject.window === null) {
      return { kind: 'skip', reason: 'call_not_found', detail: ACTION_RUN_SAFETY_DETAIL.call_not_found };
    }
    const dnc = await reads.dnc(subject.tenantId, subject.phone, { accountId: subject.accountId, campaignId: subject.campaignId });
    if (dnc === 'suppressed') return { kind: 'skip', reason: 'dnc_listed', detail: ACTION_RUN_SAFETY_DETAIL.dnc_listed };
    if (dnc === 'unverifiable') return { kind: 'skip', reason: 'number_unverifiable', detail: ACTION_RUN_SAFETY_DETAIL.number_unverifiable };
    if (dnc === 'unavailable') {
      return stage === 'enqueue'
        ? { kind: 'skip', reason: 'dnc_unavailable', detail: ACTION_RUN_SAFETY_DETAIL.dnc_unavailable_skip }
        : { kind: 'retry', reason: 'dnc_unavailable', detail: ACTION_RUN_SAFETY_DETAIL.dnc_unavailable_retry };
    }
    if (subject.cap) {
      const counted = await reads.capCount({ ...subject, cap: subject.cap }, limits.contactCapHours) + alsoCounted;
      if (counted >= limits.contactCap) {
        return { kind: 'skip', reason: 'contact_cap_reached', detail: contactCapDetail(limits.contactCapHours) };
      }
    }
    const state = callingWindowState(subject.window, now);
    if (state !== 'open') {
      const opens = state === 'closed' ? nextWindowOpen(subject.window, now) : null;
      if (!opens) return { kind: 'skip', reason: 'no_calling_window', detail: ACTION_RUN_SAFETY_DETAIL.no_calling_window };
      return { kind: 'defer', reason: 'outside_calling_hours', until: opens, detail: ACTION_RUN_SAFETY_DETAIL.outside_calling_hours };
    }
  }
  if (stage === 'send') {
    const { actionKind = 'whatsapp_template' } = subject;
    const recent = await (reads as ActionRunSendSafetyReads).recentSends(subject.tenantId, subject.accountId, actionKind);
    if (recent.sent >= pacePerMinute(limits, actionKind)) {
      const base = recent.oldest ? recent.oldest.getTime() : now.getTime();
      const until = new Date(Math.max(base + 60_000, now.getTime() + 1_000));
      return { kind: 'defer', reason: 'pace_limited', until, detail: ACTION_RUN_SAFETY_DETAIL.pace_limited };
    }
  }
  return { kind: 'clear' };
}
