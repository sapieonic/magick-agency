/**
 * The automation rules' outbox worker (`docs/integrations.md` §8, MV36–MV41): claims due runs of
 * `agency_action_runs` and sends each through the IntegrationTransport port.
 *
 * Once per deployment, in the primary process (`bootstrap/agency.ts`), as the other sweeps run.
 * One pass at a time ({@link ActionRunWorker.tick}); each claims at most `batch` runs, at most each
 * account's room under its pace (`FOR UPDATE SKIP LOCKED`, so a second worker, a second process by
 * mistake, or a pass that overlaps a slow one, takes other rows), reads their safety facts once
 * for the batch (`safety.forPass`), and sends them account by account side by side, each account's
 * runs of one kind one after another in their claimed order.
 *
 * Two workers run, one per kind of run (MV164): one sends the WhatsApp messages, one starts the
 * automations, each with its own pace, batch and pass, so neither's backlog or slow answers ever
 * hold up the other. A worker given no kind (a test's) takes both.
 *
 * ── One run ──────────────────────────────────────────────────────────────────
 *  1. A run claimed past {@link ACTION_RUN_MAX_TRIES} (its last send's worker died mid-send, the
 *     lease lapsed) is `failed` without a send, always `tries_exhausted` (never the reason an earlier
 *     try left, such as a deferral's), its line saying that last send may have gone through.
 *  1b. The tenant's account on hold (`seams/tenant-access-gate.ts`, docs/tenant-access.md TA10) →
 *     `cancelled` (`account_on_hold`): as with the flag off, a stop; nothing is replayed on restore.
 *  2. The tenant's automations off (`isEnabled`: the `agency_automations_enabled` flag for the
 *     run's tenant and account, `defaultAutomationWorkerDeps` in `index.ts`) → `cancelled`
 *     (`automations_disabled`, MV39): switching them off is a stop, never a pause that sends a
 *     backlog of stale messages when it is switched on again.
 *  3. The safety checks (`safety.beforeSend`, MV49–MV55, `action-run-send-safety.ts`), judged again
 *     just before the send by the enqueue's definition: the campaign stopped → `cancelled`
 *     (`campaign_stopped`); a suppress outcome, Do Not Call, the per-contact cap, a calling window
 *     with no opening → `skipped`; outside the contact's calling hours, or past the account's pace →
 *     back to `pending`, due later, the claim's try given back (`defer`, every run: a deferral
 *     never sends); the DNC list unreadable →
 *     back to `pending` after the backoff, a try counted, `failed` after the last (fail closed).
 *  4. The account's key (`resolveApiKey`: the MagickVoice link's sealed key, opened, MV41). No live
 *     link → `failed` (`integration_not_linked`). A link whose last check failed, or a key that
 *     does not open here, is not the run's fault and is fixed outside it (a re-check in Settings ›
 *     Integrations; the keyring): back to `pending` after the backoff, and on the last try `failed`
 *     (`integration_link_failed`, `integration_key_unreadable`).
 *  A run whose last send is unclear (`send_unclear`) passes the Stop, and only the Stop (MV48
 *  amended, the send's judge): it meets every other check. Closed `skipped` or `cancelled` without
 *  a resend (Do Not Call, automations off, ...), its line says the earlier send may have gone through
 *  ({@link closingDetail}).
 *  4b. MV81: a run whose previous send's outcome is unclear (`send_unclear`: a timeout, no
 *     connection, a 5xx, a 409 `conflict`, a crash mid-send) and whose link's key has been replaced
 *     since (`key_ref`) is `failed` (`key_rotated_after_unclear_send`), never sent under the new key:
 *     MagickVoice keys idempotency to the API key, so that send could be a second message.
 *  5. The send (`sendMessage`, `POST /integrations/v1/messages`), with the run's
 *     `idempotency_key` (`run_<id>`, the same on every try) as its `Idempotency-Key` and the payload
 *     rendered at the enqueue, sent as stored: accepted → `sent` (MagickVoice's `queued` or `sent`;
 *     its `delivered` or `read` as such, MV70) with MagickVoice's id, the answer's request id and
 *     the first status check due in a minute; a failure → classified (`classifySendError`): final
 *     (a `422`'s `details.reason` the run's reason, MV68), or the last try → `failed`; else back to
 *     `pending` after the backoff (`retryDelayMs`). Each failure keeps its request id, code and
 *     `retryable` on the run (MV69).
 *  5b. A `run_automation` run (MV117, phase 3) goes through every step above and then
 *     `runAutomation` (`POST /integrations/v1/automations/{id}/runs`), with the same idempotency key,
 *     the variables rendered at the enqueue, the rule's trigger kind as `event_name` and the stored
 *     `data`; its failures are classified as a send's (MV37, MV38, MV68–MV76, MV81). Accepted → `sent`
 *     (the console's "Started") with MagickVoice's run id. Its outcome arrives as
 *     `automation_run.finished`, pushed to the webhook receiver or read back by the events sweep
 *     (MV116, MV120); the status check follows it too as a fallback (MV127, amending MV118): its first
 *     look 15 minutes after the start, `getAutomationRun` on the thinned schedule, at most 7 looks,
 *     none after 48 hours. A run MagickVoice answers as already finished is written as that event
 *     would write it, and not followed.
 *  The lease is renewed (fenced) right before the send, and the send has a deadline
 *  (`sendTimeoutMs`, a retryable `timeout` past it).
 *  Every write is fenced on the claim's `tries`: a write refused means the run was claimed again
 *  (this pass stalled past its lease), and this pass leaves it alone. When the gate, the key or a
 *  write throws, the run goes back to `pending` after the backoff (class `internal`).
 *
 * Never throws out of a pass: every metric goes through `safeEmit` (a metrics fault loses a count,
 * never a run), and every outcome is counted only once its fenced write has landed (`counted`). `stop()` waits a
 * bounded time (`stopWaitMs`) for the pass in flight.
 */
import { createChildLogger } from '@magick-agency/observability';
import { AGENCY_AUTOMATION_VALUE_NAME_RE } from '@magick-agency/contracts/agency';
import {
  trackActionRunCancelled,
  trackActionRunClaimed,
  trackActionRunDeferred,
  trackActionRunFailed,
  trackActionRunRetried,
  trackActionRunSent,
  trackActionRunSkipped,
  type ActionRunActionLabel,
  type ActionRunFailureClass,
} from '@magick-agency/observability/metrics/agency';
import type { ActionRunAccepted, ActionRunClaimOptions, ActionRunTransportAnswer, ClaimedActionRun } from '../../db/repositories/agency.repository.js';
import { ACTION_RUN_LEASE_MS, actionRunRepository } from '../../db/repositories/agency.repository.js';
import type { ActionRunPassSafety, ActionRunSendSafety } from './action-run-send-safety.js';
import { ACTION_RUN_MAX_TRIES, classifySendError, retryDelayMs, type ActionRunFailure } from './action-run-backoff.js';
import { EARLY_LOOK_AFTER_MS, MESSAGE_FAILURE_DETAIL, STATUS_CHECK_FIRST_S, automationRunOutcomeOf, failureReasonOf, firstFallbackCheckAt, lateLookAt, nextAutomationLook, runStatusOf } from './action-run-status.js';
import { storedSteps } from './automation-run-line.js';
import { safeEmit } from '../../utils/safe-emit.js';
import { askOnce, dateOrNull, eachByGroup, eventsFlowingOnce, PeriodicPass, withinOrThrow } from './pass-kit.js';
import { actionRunSafetyLimits, unclearAfterStopDetail, type ActionRunSafetyLimits } from './action-run-safety.js';
import {
  IntegrationTransportError,
  type IntegrationRunAutomationRequest,
  type IntegrationRunAutomationResult,
  type IntegrationSendMessageRequest,
  type IntegrationSendMessageResult,
  type IntegrationTransport,
} from './integration-transport.js';
import type { OpenedIntegrationKey } from './integration-link-service.js';
import { getTenantAccessGate } from '../../seams/tenant-access-gate.js';

const log = createChildLogger({ component: 'agency-action-run-worker' });

/** A status of MagickVoice's this build does not know, on an accepted message, reads as the run's `sent` (MV70). */
const ACCEPTED_STATUS = 'sent' as const;

/**
 * A metric, best-effort (`safeEmit`): a throw from the metrics layer is logged once and dropped, so
 * it can never reject a pass, leave the runs claimed after it `sending` until their lease lapses,
 * or send an accepted run down the retry path.
 */
function emit(fn: () => void): void {
  safeEmit('agency-action-run-worker', fn);
}

/** A non-empty string, as a stored payload's required fields must be. */
const filled = (v: unknown): v is string => typeof v === 'string' && v !== '';

/**
 * A stored payload's rendered variables, or null when they are not a map of non-blank strings.
 * MV27: never blank. The enqueue skips a run with an empty value; a stored one is refused here too.
 */
function storedVariables(raw: unknown): Record<string, string> | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const variables: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (typeof value !== 'string' || value.trim() === '') return null;
    variables[name] = value;
  }
  return variables;
}

/**
 * The message a WhatsApp run's payload asks for (the domain's rendered action, stored at the
 * enqueue and never re-rendered, MV32), with the run's idempotency key; null when the payload is
 * not one (a hand fix). Only the action's own fields are read, so nothing else in the payload is sent.
 */
function messageRequestOf(run: Pick<ClaimedActionRun, 'payload' | 'idempotency_key'>): IntegrationSendMessageRequest | null {
  const p = run.payload as Record<string, unknown>;
  if (p['kind'] !== 'whatsapp_template' || !filled(p['connectionId']) || !filled(p['to']) || !filled(p['templateName']) || !filled(p['language'])) return null;
  const variables = storedVariables(p['variables']);
  if (variables === null) return null;
  return {
    idempotencyKey: run.idempotency_key,
    connectionId: p['connectionId'],
    to: p['to'],
    template: { name: p['templateName'], language: p['language'], variables },
  };
}

/**
 * The automation run a `run_automation` run's payload asks for (MV117): the rendered action and
 * the event's `data`, stored at the enqueue, with the run's idempotency key; null when the payload
 * is not one (a hand fix). Only the action's own fields are read.
 */
export function automationRequestOf(run: Pick<ClaimedActionRun, 'payload' | 'idempotency_key'>): IntegrationRunAutomationRequest | null {
  const p = run.payload as Record<string, unknown>;
  if (p['kind'] !== 'run_automation' || !filled(p['automationId']) || !filled(p['eventName'])) return null;
  const data = p['data'];
  if (data !== undefined && (data === null || typeof data !== 'object' || Array.isArray(data))) return null;
  const variables = storedVariables(p['variables']);
  if (variables === null) return null;
  return {
    idempotencyKey: run.idempotency_key,
    automationId: p['automationId'],
    eventName: p['eventName'],
    variables,
    data: (data ?? {}) as Record<string, unknown>,
  };
}

/**
 * MV150: the value names of an automation start that MagickVoice would refuse (`400`: it takes
 * `[A-Za-z0-9_]{1,64}` only), in order; none for a start it takes. A stored rule may keep a dotted
 * name phase 2 allowed (MV142 amended), so the save is never refused for it; its run is.
 */
export function automationNamesRefused(request: Pick<IntegrationRunAutomationRequest, 'variables'>): string[] {
  return Object.keys(request.variables).filter((name) => !AGENCY_AUTOMATION_VALUE_NAME_RE.test(name));
}

/** MV150: the most names the line shows, and the most characters of each (an ellipsis past it). */
const NAMES_SHOWN = 3;
const NAME_SHOWN_CHARS = 24;

/**
 * MV150's line: why, then what to do, then the names (never a value), at most
 * {@link NAMES_SHOWN}, each cut to {@link NAME_SHOWN_CHARS} characters, so the line stays well
 * inside the run log's `AGENCY_ACTION_RUN_DETAIL_MAX` and the instruction is never cut off.
 */
export function automationNamesRefusedDetail(names: readonly string[]): string {
  const cut = (n: string) => (n.length > NAME_SHOWN_CHARS ? `${n.slice(0, NAME_SHOWN_CHARS - 1)}…` : n);
  const shown = names.slice(0, NAMES_SHOWN).map((n) => `'${cut(n)}'`).join(', ');
  const more = names.length > NAMES_SHOWN ? ` and ${names.length - NAMES_SHOWN} more` : '';
  const what = names.length === 1 ? 'Give the value a new name in the rule' : 'Give each value a new name in the rule';
  return `MagickVoice takes value names of letters, numbers and _ only, so the automation was not started. ${what}: ${shown}${more}`;
}

/** The answer a failed try leaves on the run (MV69): the port error's request id, code and the worker's `retryable`. */
function answerOf(err: unknown, failure: ActionRunFailure): ActionRunTransportAnswer {
  return err instanceof IntegrationTransportError
    ? { requestId: err.requestId, code: err.code, retryable: failure.retryable, unclear: sendMayHaveLanded(err) }
    : { requestId: null, code: null, retryable: failure.retryable, unclear: true };
}

/**
 * Whether MagickVoice may have sent the message although this try did not hear it accepted (MV81):
 * no answer (a timeout, no connection), a 5xx or an answer that could not be read, or a 409
 * `conflict` (the same key still in flight there). Any other 4xx (a 402, 429, 422, 404, ...) is a
 * definite answer: MagickVoice sent nothing for it.
 */
export function sendMayHaveLanded(err: IntegrationTransportError): boolean {
  // MV97: the connection was never made (DNS, refused, unreachable, TLS): nothing left here.
  if (err.requestSent === false) return false;
  if (err.code === 'conflict') return true;
  if (err.status === null) return true;
  return err.status >= 500 || err.code === 'unexpected_response';
}

/**
 * MagickVoice answered the send 2xx, but its body could not be read (MV96): accepted, its id lost
 * here. Tried again under the same `Idempotency-Key`, which MagickVoice answers with the original
 * message; never `failed`.
 */
export function acceptedButUnread(err: unknown): err is IntegrationTransportError {
  return err instanceof IntegrationTransportError && err.code === 'unexpected_response'
    && err.status !== null && err.status >= 200 && err.status < 300;
}

/** The line of a run MagickVoice accepted whose answer could not be read on any try (MV96). */
export const ACCEPTED_UNREAD_DETAIL =
  'MagickVoice accepted the message, but its answer could not be read, so its delivery is not followed';
/** {@link ACCEPTED_UNREAD_DETAIL} for a `run_automation` run's start (MV117). */
export const ACCEPTED_UNREAD_AUTOMATION_DETAIL =
  'MagickVoice accepted the automation start, but its answer could not be read, so how it ran is known only from its finish';

/** The lines a run's own action is said in, one record per kind (MV96, MV27). */
const ACCEPTED_UNREAD_DETAILS: Record<ClaimedActionRun['action_kind'], string> = {
  whatsapp_template: ACCEPTED_UNREAD_DETAIL,
  run_automation: ACCEPTED_UNREAD_AUTOMATION_DETAIL,
};
const RULE_INVALID_DETAILS: Record<ClaimedActionRun['action_kind'], string> = {
  whatsapp_template: 'the stored message is not a WhatsApp template message',
  run_automation: 'the stored run is not a MagickVoice automation start',
};

/** What a run's line adds when it is closed without a resend while its last send is unclear (MV48, MV81). */
export const EARLIER_SEND_MAY_HAVE_GONE = 'An earlier try may already have sent this message.';
/** {@link EARLIER_SEND_MAY_HAVE_GONE} for a `run_automation` run's start. */
export const EARLIER_START_MAY_HAVE_GONE = 'An earlier try may already have started this automation.';

/**
 * The line of a run closed `skipped` or `cancelled` without a send: `detail`, and, when its last
 * send is unclear (`send_unclear`), that the earlier send may have reached the customer, so the log
 * never says nothing was sent over a message that may have been.
 */
export function closingDetail(run: Pick<ClaimedActionRun, 'send_unclear'> & { action_kind?: ClaimedActionRun['action_kind'] }, detail: string): string {
  if (!run.send_unclear) return detail;
  const line = detail.trim().replace(/[.\s]+$/, '');
  const mayHaveGone = run.action_kind === 'run_automation' ? EARLIER_START_MAY_HAVE_GONE : EARLIER_SEND_MAY_HAVE_GONE;
  return `${line.charAt(0).toUpperCase()}${line.slice(1)}. ${mayHaveGone}`;
}

/** The line of a run cancelled because the tenant's account is on hold (TA10). */
export const ACCOUNT_ON_HOLD_DETAIL = 'the account is on hold';

/** The line of a run claimed past its last try (MV37): that send's worker died mid-send. */
export function triesExhaustedDetail(maxTries: number): string {
  return `Its last send (${maxTries}) did not finish, so it may or may not have gone through; it is not sent again`;
}

/** The line of a run whose key was replaced while its send was unclear (MV81), by its action. */
export const KEY_ROTATED_DETAIL: Record<ClaimedActionRun['action_kind'], string> = {
  whatsapp_template: "The MagickVoice key was replaced while this message's send was unclear, so it was not sent again to avoid a duplicate",
  run_automation: "The MagickVoice key was replaced while this automation's start was unclear, so it was not started again to avoid a duplicate",
};



type RunOutcome = 'sent' | 'retried' | 'failed' | 'cancelled' | 'skipped' | 'deferred';

/** A write's outcome: `as` when it was written, `fenced` when the run was claimed again meanwhile. */
const fenced = <T extends RunOutcome>(written: boolean, as: T): T | 'fenced' => (written ? as : 'fenced');

/**
 * {@link fenced}, with the outcome's metric emitted only once the write has landed: a run claimed
 * again meanwhile is the new claimer's to count, so nothing is counted twice or for a write that
 * did not happen.
 */
const counted = <T extends RunOutcome>(written: boolean, as: T, metric: () => void): T | 'fenced' => {
  if (written) emit(metric);
  return fenced(written, as);
};

/**
 * A key the account has but cannot use now (MV41): the run's reason, its metric class and its line
 * for people. Tried again after the backoff, so a fix in time sends the run; failed on the last try.
 */
const KEY_UNAVAILABLE = {
  link_failed: {
    reason: 'integration_link_failed',
    class: 'link_failed',
    detail: 'the MagickVoice link is not working; fix it on MagickVoice, then re-check it in Settings › Integrations',
  },
  key_unreadable: {
    reason: 'integration_key_unreadable',
    class: 'key_unreadable',
    detail: 'the saved MagickVoice key could not be read on this server',
  },
} as const satisfies Record<Exclude<OpenedIntegrationKey['kind'], 'key' | 'not_linked'>, { reason: string; class: ActionRunFailureClass; detail: string }>;


/** How often a pass runs. */
export const ACTION_RUN_WORKER_INTERVAL_MS = 5_000;
/** At most this many runs per pass; the rest wait for the next. */
export const ACTION_RUN_WORKER_BATCH = 25;

/** At most this many automation starts per pass, over every account (MV164). */
export const ACTION_RUN_STARTS_BATCH = 100;
/**
 * MV164: at most this many starts of one account per pass, sent one after another: enough for its
 * pace at a pass every {@link ACTION_RUN_WORKER_INTERVAL_MS}, never fewer than the messages' batch,
 * so one account with many due neither fills the batch nor makes the pass long for the others.
 */
export const startsPerAccountPerPass = (startsPerMinute: number): number =>
  Math.max(ACTION_RUN_WORKER_BATCH, Math.ceil((startsPerMinute * ACTION_RUN_WORKER_INTERVAL_MS) / 60_000));

/** How far the worker's per-send deadline sits above the transport's send budget (MV84). */
export const ACTION_RUN_SEND_DEADLINE_MARGIN_MS = 5_000;

/**
 * How long one send may take before the worker gives up on it (MV36, MV84), from the transport's
 * send budget (`AGENCY_MAGICKVOICE_TIMEOUT_MS`): that plus {@link ACTION_RUN_SEND_DEADLINE_MARGIN_MS},
 * so the transport always answers first, whatever the budget is set to. The run is then a `timeout`,
 * tried again after the backoff under the same idempotency key. At most 65 s, well under the
 * 2-minute lease, which is renewed right before each send, so a send still running is never claimed
 * by another pass.
 */
export function deadlineAboveBudgetMs(sendBudgetMs: number): number {
  return sendBudgetMs + ACTION_RUN_SEND_DEADLINE_MARGIN_MS;
}

/** The deadline for the default 25 s send budget: the worker's when it is given none. */
export const ACTION_RUN_SEND_TIMEOUT_MS = deadlineAboveBudgetMs(25_000);
/** How long `stop()` waits for the pass in flight before it returns; a run left `sending` lapses to its lease. */
export const ACTION_RUN_STOP_WAIT_MS = 10_000;

/** Whether a started run's steps leave room for one not among them: they are its sends and webhooks alone, numbered as the automation's. */
function stepsBetween(steps: readonly { index: number }[] | null | undefined): boolean {
  return steps != null && steps.some((s) => s.index >= steps.length);
}

/** The statements the worker runs (the repository; a double in unit tests). */
export interface ActionRunWorkerRepo {
  /** An account at a kind's pace has none of that kind claimed (MV54, MV164). */
  claimDue(limit: number, leaseMs: number, opts?: ActionRunClaimOptions): Promise<ClaimedActionRun[]>;
  /**
   * Renew the claim (`claimed_at = now()`), fenced: `fenced` when the run was claimed again.
   * `keyRef`: the key the send goes under (MV81), recorded with `send_unclear` set. With
   * `afterStop`, a run whose last send is unclear on a campaign stopped that long ago is cancelled
   * instead (`unclear_send_after_stop`, MV98), and nothing may be sent.
   */
  renewLease(id: string, tries: number, keyRef: string, afterStop?: { hours: number; detail: string }): Promise<'renewed' | 'fenced' | 'unclear_send_after_stop'>;
  /**
   * A started automation's first look, still to come, brought forward to `at` (MV172); a run looked at, moved
   * on, or due sooner already is left alone.
   */
  bringFirstLookForward(id: string, at: Date): Promise<boolean>;
  /**
   * MV98's sweep: cancel the waiting runs (pending, or sending with a lapsed lease) whose last send
   * is unclear and whose campaign stopped `hours` or more ago, a lease being `leaseMs` (the
   * claim's), each closed with its action's line. Answers how many.
   */
  cancelUnclearAfterStop(hours: number, detail: Record<ClaimedActionRun['action_kind'], string>, leaseMs: number): Promise<number>;
  markSent(id: string, tries: number, externalId: string, accepted?: ActionRunAccepted): Promise<boolean>;
  scheduleRetry(id: string, tries: number, nextAttemptAt: Date, reason: string, detail: string | null, answer?: ActionRunTransportAnswer): Promise<boolean>;
  markFailed(id: string, tries: number, reason: string, detail: string | null, answer?: ActionRunTransportAnswer): Promise<boolean>;
  markCancelled(id: string, tries: number, reason: string, detail: string | null, answer?: ActionRunTransportAnswer): Promise<boolean>;
  /**
   * MagickVoice accepted the send but no try could read its answer (MV96): `sent` with no id, not
   * followed, `reason` `unexpected_response`; fenced.
   */
  markAcceptedUnread(id: string, tries: number, requestId: string | null, detail: string): Promise<boolean>;
  /** A safety check said never (MV49): `skipped`, fenced. */
  markSkipped(id: string, tries: number, reason: string, detail: string | null): Promise<boolean>;
  /** A safety check said later (MV52, MV54): `pending` at `until`, the claim's try given back, fenced. */
  defer(id: string, tries: number, until: Date, reason: string, detail: string | null): Promise<boolean>;
}

/** What the worker is given (MV36): the port, the key and the gate (`defaultAutomationWorkerDeps`, `index.ts`). */
export interface ActionRunWorkerDeps {
  transport: IntegrationTransport;
  /** The account's MagickVoice API key, unsealed, or why there is none (`openKey`, MV41). */
  resolveApiKey(tenantId: string, accountId: string): Promise<OpenedIntegrationKey>;
  /** Whether automations are on for the run's tenant and account (`agency_automations_enabled`). */
  isEnabled(tenantId: string, accountId: string): Promise<boolean>;
  /** The safety checks just before each send (MV49–MV55, `createActionRunSendSafety`). Required: no send skips them. */
  safety: ActionRunSendSafety;
  /**
   * The sends and the starts per linked account per minute the claim keeps to (MV54, MV164: an
   * account at a kind's pace has no runs of it claimed), read per pass. Absent: the claim keeps no
   * pace and the check before each send is the only one.
   */
  paceLimit?: () => Pick<ActionRunSafetyLimits, 'sendsPerMinute' | 'startsPerMinute'>;
  /**
   * Whether MagickVoice's events are flowing for the account (MV125: its link's events sweep
   * finishing passes), read once per account per pass. True: a message's first status look is the
   * thinned fallback's (MV126, about 15 minutes after the send); false, absent or a read that
   * fails: the full schedule's (`statusFirstCheckS`).
   */
  eventsFlowing?(tenantId: string, accountId: string): Promise<boolean>;
  /**
   * Whether an automation has a wait step (MV172, `IntegrationCatalog.hasWait` and `learnWait`): its
   * first look is then about a minute after the start. `known` never asks MagickVoice (null: not
   * known); `learn` may, once, and is only called once the start is written, with nothing waiting
   * for it. False or absent: the thinned fallback's first look.
   */
  automationWaits?: {
    known(tenantId: string, accountId: string, automationId: string): boolean | null;
    learn(tenantId: string, accountId: string, automationId: string): Promise<boolean>;
  };
  repo?: ActionRunWorkerRepo;
  /** `Math.random`'s, for the backoff's jitter. */
  random?: () => number;
  now?: () => number;
}

export interface ActionRunWorkerOptions {
  /** The one kind of run this worker takes (MV164); absent: both. */
  actionKind?: ClaimedActionRun['action_kind'];
  batch?: number;
  leaseMs?: number;
  maxTries?: number;
  /** {@link ACTION_RUN_SEND_TIMEOUT_MS}. */
  sendTimeoutMs?: number;
  /** {@link ACTION_RUN_STOP_WAIT_MS}. */
  stopWaitMs?: number;
  /** The status check's first look after a send, in seconds ({@link STATUS_CHECK_FIRST_S}; `AGENCY_AUTOMATION_STATUS_FIRST_CHECK_SECONDS`, MV99). */
  statusFirstCheckS?: number;
  /**
   * MV98: hours after a campaign's Stop past which an unclear send is not made again. A test's
   * override only: left out, the worker reads the one key the send's judge reads,
   * `actionRunSafetyLimits().unclearAfterStopHours` (`AGENCY_AUTOMATION_UNCLEAR_AFTER_STOP_HOURS`), per use.
   */
  unclearAfterStopHours?: number;
}

/** What one pass did, for its log line and the tests. */
export interface ActionRunPassSummary {
  claimed: number;
  sent: number;
  retried: number;
  failed: number;
  cancelled: number;
  /** A safety check said never (MV49). */
  skipped: number;
  /** A safety check said later: calling hours, the pace (MV52, MV54). */
  deferred: number;
  /** Writes refused by the fence: the run was claimed again meanwhile. */
  fenced: number;
}

export class ActionRunWorker {
  private readonly loop: PeriodicPass<ActionRunPassSummary>;
  private readonly repo: ActionRunWorkerRepo;
  private readonly random: () => number;
  private readonly now: () => number;
  private readonly actionKind: ClaimedActionRun['action_kind'] | undefined;
  private readonly batch: number;
  private readonly leaseMs: number;
  private readonly maxTries: number;
  private readonly sendTimeoutMs: number;
  private readonly statusFirstCheckS: number;
  /** This pass's reads of whether events flow, per account (MV125); a pass never overlaps another. */
  private flowing = new Map<string, Promise<boolean>>();
  private readonly unclearAfterStopHoursOverride: number | undefined;

  constructor(private readonly deps: ActionRunWorkerDeps, options: ActionRunWorkerOptions = {}) {
    this.repo = deps.repo ?? actionRunRepository;
    this.random = deps.random ?? Math.random;
    this.now = deps.now ?? Date.now;
    this.actionKind = options.actionKind;
    this.batch = options.batch ?? (options.actionKind === 'run_automation' ? ACTION_RUN_STARTS_BATCH : ACTION_RUN_WORKER_BATCH);
    this.leaseMs = options.leaseMs ?? ACTION_RUN_LEASE_MS;
    this.maxTries = options.maxTries ?? ACTION_RUN_MAX_TRIES;
    this.sendTimeoutMs = options.sendTimeoutMs ?? ACTION_RUN_SEND_TIMEOUT_MS;
    this.statusFirstCheckS = options.statusFirstCheckS ?? STATUS_CHECK_FIRST_S;
    this.unclearAfterStopHoursOverride = options.unclearAfterStopHours;
    // Each send is bounded by `sendTimeoutMs`, but a batch of them is not: `stop()` waits a bound,
    // and a run the pass had not finished stays `sending` until its lease lapses.
    this.loop = new PeriodicPass(() => this.pass(), {
      name: 'Automation worker', log, stopWaitMs: options.stopWaitMs ?? ACTION_RUN_STOP_WAIT_MS,
    });
  }

  /** One pass. A pass already running is answered by that pass, so two never overlap. Never throws. */
  tick(): Promise<ActionRunPassSummary> {
    return this.loop.tick();
  }

  start(intervalMs: number = ACTION_RUN_WORKER_INTERVAL_MS): void {
    this.loop.start(intervalMs);
  }

  /** No new pass from here; resolves when the pass in flight has finished, or after `stopWaitMs`. */
  stop(): Promise<void> {
    return this.loop.stop();
  }

  private async pass(): Promise<ActionRunPassSummary> {
    const summary: ActionRunPassSummary = { claimed: 0, sent: 0, retried: 0, failed: 0, cancelled: 0, skipped: 0, deferred: 0, fenced: 0 };
    // MV98: first, the runs whose unclear send has waited past the limit since their campaign's
    // Stop (a backoff, a deferral, a lapsed lease) are closed, so none is left waiting in the log.
    // Not counted in the pass's summary (none of them was claimed); counted on the metric.
    try {
      const swept = await this.repo.cancelUnclearAfterStop(this.unclearAfterStopHours(), {
        whatsapp_template: this.unclearAfterStopLine('whatsapp_template'), run_automation: this.unclearAfterStopLine('run_automation'),
      }, this.leaseMs);
      if (swept > 0) emit(() => trackActionRunCancelled('unclear_send_after_stop', swept));
    } catch (err) {
      log.warn({ err }, 'Automation worker could not close the unclear sends past the Stop limit; the next pass will retry');
    }
    let runs: ClaimedActionRun[];
    try {
      runs = await this.repo.claimDue(this.batch, this.leaseMs, this.claimOptions());
    } catch (err) {
      log.warn({ err }, 'Automation worker could not claim runs; the next pass will retry');
      return summary;
    }
    summary.claimed = runs.length;
    if (runs.length === 0) return summary;
    // The safety checks' reads, once for the batch (one facts read, one DNC read per scope, the
    // pace's read per account). A batch read that throws falls back to each run's own reads.
    let safety: ActionRunPassSafety = this.deps.safety;
    if (this.deps.safety.forPass) {
      try {
        safety = await this.deps.safety.forPass(runs);
      } catch (err) {
        log.warn({ err }, 'Automation worker could not read the batch\'s safety facts; each run reads its own');
      }
    }
    // Asked once per tenant and per account in a pass, however many runs share them.
    const enabled = new Map<string, Promise<boolean>>();
    const keys = new Map<string, Promise<OpenedIntegrationKey>>();
    this.flowing = new Map();
    // The accounts side by side, each account's runs of a kind in their claimed order (its pace, its fences).
    await eachByGroup(runs, (run) => `${run.tenant_id}:${run.account_id}:${run.action_kind}`, async (run) => {
      emit(() => trackActionRunClaimed(Number(run.due_lag_seconds) || 0));
      let outcome: RunOutcome | 'fenced';
      try {
        outcome = await this.handle(run, safety, enabled, keys);
      } catch (err) {
        // MV36: the gate, the key or a write threw. Not the send's fault, so the run goes back to
        // `pending` after the backoff (fenced, class `internal`) rather than waiting out its lease;
        // when even that write fails, the lease is the last resort.
        outcome = await this.retryAfterInternal(run, err);
      }
      if (outcome === 'fenced') summary.fenced += 1;
      else summary[outcome] += 1;
      if (outcome === 'sent') safety.noteSent?.(run);
    });
    if (runs.length > 0) log.info({ ...summary, ...(this.actionKind ? { action: this.actionKind } : {}) }, 'Automation worker pass');
    return summary;
  }

  /** What this pass may claim: its kind, and the paces as they are set now. */
  private claimOptions(): ActionRunClaimOptions {
    const pace = this.deps.paceLimit?.();
    return {
      sendsPerMinute: pace?.sendsPerMinute ?? null,
      startsPerMinute: pace?.startsPerMinute ?? null,
      ...(this.actionKind ? { actionKind: this.actionKind } : {}),
      ...(this.actionKind === 'run_automation' && pace ? { perAccount: startsPerAccountPerPass(pace.startsPerMinute) } : {}),
    };
  }

  private async handle(
    run: ClaimedActionRun,
    safety: ActionRunPassSafety,
    enabled: Map<string, Promise<boolean>>,
    keys: Map<string, Promise<OpenedIntegrationKey>>,
  ): Promise<RunOutcome | 'fenced'> {
    const action = run.action_kind as ActionRunActionLabel;

    if (run.tries > this.maxTries) {
      // Always `tries_exhausted`: `run.reason` is whatever the try before left, a deferral's included.
      return counted(await this.repo.markFailed(run.id, run.tries, 'tries_exhausted', triesExhaustedDetail(this.maxTries)), 'failed',
        () => trackActionRunFailed(action, 'tries_exhausted'));
    }


    // The tenant's account on hold (docs/tenant-access.md TA10): a queued run is cancelled, never
    // deferred, so nothing stale is sent after the restore (TA10, R5 in docs/tenant-access.md §2.3). Before the flag: no flag read and no
    // key opened for a held tenant. An in-memory read through the seam.
    if (!getTenantAccessGate().allowsBackground(run.tenant_id)) {
      return counted(await this.repo.markCancelled(run.id, run.tries, 'account_on_hold',
        closingDetail(run, ACCOUNT_ON_HOLD_DETAIL)), 'cancelled', () => trackActionRunCancelled('account_on_hold'));
    }

    // The key is read only once the gate is on: no key is opened for an account whose automations are off.
    const account = `${run.tenant_id}:${run.account_id}`;
    if (!(await askOnce(enabled, account, () => this.deps.isEnabled(run.tenant_id, run.account_id)))) {
      return counted(await this.repo.markCancelled(run.id, run.tries, 'automations_disabled',
        closingDetail(run, 'automations are switched off for this account')), 'cancelled', () => trackActionRunCancelled('automations_disabled'));
    }

    // MV49–MV55: judged again just before the send, by the enqueue's definition. A read that throws
    // is the worker's own failure (`internal`, the pass's catch); the DNC list unreadable is the
    // check's answer (`retry`), so a send is never made on a list that could not be read. A run whose
    // last send is unclear passes the Stop there and meets every other check (MV48 amended).
    const verdict = await safety.beforeSend(run, new Date(this.now()));
    if (verdict.kind === 'skip') {
      return counted(await this.repo.markSkipped(run.id, run.tries, verdict.reason, closingDetail(run, verdict.detail)), 'skipped',
        () => trackActionRunSkipped('send', verdict.reason));
    }
    if (verdict.kind === 'cancel') {
      return counted(await this.repo.markCancelled(run.id, run.tries, verdict.reason, closingDetail(run, verdict.detail)), 'cancelled',
        () => trackActionRunCancelled(verdict.reason));
    }
    if (verdict.kind === 'defer') {
      return counted(await this.repo.defer(run.id, run.tries, verdict.until, verdict.reason, verdict.detail), 'deferred',
        () => trackActionRunDeferred('send', verdict.reason));
    }
    if (verdict.kind === 'retry') {
      return this.retryWithoutSend(run, action, { reason: verdict.reason, class: 'dnc_unavailable', detail: verdict.detail });
    }

    const opened = await askOnce(keys, account, () => this.deps.resolveApiKey(run.tenant_id, run.account_id));
    if (opened.kind === 'not_linked') {
      return counted(await this.repo.markFailed(run.id, run.tries, 'integration_not_linked',
        'this account is not connected to MagickVoice'), 'failed', () => trackActionRunFailed(action, 'not_linked'));
    }
    if (opened.kind !== 'key') return this.retryWithoutSend(run, action, KEY_UNAVAILABLE[opened.kind]);
    const apiKey = opened.apiKey;

    // MV81: MagickVoice scopes an Idempotency-Key to the API key, so the same run under a replaced
    // key would be a fresh send. A previous try whose outcome is still unclear (it may have sent)
    // is never followed by one under another key: failed, final, nothing sent.
    if (run.send_unclear && run.key_ref !== null && run.key_ref !== opened.keyRef) {
      return counted(await this.repo.markFailed(run.id, run.tries, 'key_rotated_after_unclear_send', KEY_ROTATED_DETAIL[run.action_kind]), 'failed',
        () => trackActionRunFailed(action, 'key_rotated'));
    }

    // A payload the enqueue would never write (a hand fix): nothing to send, and no try cures it.
    const request = run.action_kind === 'run_automation' ? automationRequestOf(run) : messageRequestOf(run);
    if (request === null) {
      return counted(await this.repo.markFailed(run.id, run.tries, 'rule_invalid', RULE_INVALID_DETAILS[run.action_kind]), 'failed',
        () => trackActionRunFailed(action, 'client_error'));
    }
    // MV150: a value name MagickVoice refuses (a dotted one a stored rule kept, MV142) is never sent:
    // the start would be a 400, final, on every try. Skipped, the rule named as the problem.
    if ('automationId' in request) {
      const refused = automationNamesRefused(request);
      if (refused.length > 0) {
        return counted(await this.repo.markSkipped(run.id, run.tries, 'rule_invalid', automationNamesRefusedDetail(refused)), 'skipped',
          () => trackActionRunSkipped('send', 'rule_invalid'));
      }
    }
    const renewed = await this.renewBeforeSend(run, opened.keyRef);
    if (renewed !== 'renewed') return renewed;
    if ('automationId' in request) return this.startAutomation(run, action, apiKey, request);

    let result: IntegrationSendMessageResult;
    try {
      result = await this.sendWithin(apiKey, request);
    } catch (err) {
      // MV96 inside: accepted on every try that answered, its answer never read: sent, its id unknown, not followed.
      return this.sendFailed(run, action, err);
    }
    // Outside the send's try: a write that throws here is the worker's, not the send's (internal).
    // Counted once the write has landed, so a run that is not recorded sent is never counted sent.
    const message = result.data;
    const status = runStatusOf(message.status) ?? ACCEPTED_STATUS;
    if (status === 'failed') {
      // Accepted and failed at once (MV71): what MagickVoice says the failure was, final.
      const reason = failureReasonOf(message.failure?.code);
      return counted(await this.repo.markFailed(run.id, run.tries, reason, MESSAGE_FAILURE_DETAIL[reason],
        { requestId: result.requestId, code: null, retryable: false, externalId: message.id }), 'failed',
        () => trackActionRunFailed(action, 'client_error'));
    }
    const written = await this.repo.markSent(run.id, run.tries, message.id, {
      requestId: result.requestId,
      status,
      // MV73, MV99: the first status check `statusFirstCheckS` after the send (about a minute by
      // default), or the thinned fallback's first while events flow (MV126); a read message is not followed.
      nextCheckAt: status === 'read' ? null : await this.firstLookAt(run),
      deliveredAt: dateOrNull(message.delivered_at),
      readAt: dateOrNull(message.read_at),
    });
    return counted(written, 'sent', () => trackActionRunSent(action));
  }

  /**
   * When a message MagickVoice accepted is first looked at (MV73, MV99, MV126): the thinned
   * fallback's first look while events flow for the account, else `statusFirstCheckS` after the send.
   */
  private async firstLookAt(run: ClaimedActionRun): Promise<Date> {
    const now = this.now();
    const on = await eventsFlowingOnce(this.flowing, run, this.deps.eventsFlowing?.bind(this.deps));
    return on ? firstFallbackCheckAt(now) : new Date(now + this.statusFirstCheckS * 1000);
  }

  /**
   * MV36: the claim is renewed right before the send or start, so the lease covers it, not the
   * whole batch before it; a run claimed again meanwhile is left to its new claimer (`fenced`).
   * MV98: the same statement cancels an unclear send whose campaign stopped longer ago than the
   * limit (by the database's clock, however long this pass has run since its safety read), and
   * nothing is sent (`cancelled`, counted).
   */
  private async renewBeforeSend(run: ClaimedActionRun, keyRef: string): Promise<'renewed' | 'fenced' | 'cancelled'> {
    const renewed = await this.repo.renewLease(run.id, run.tries, keyRef,
      { hours: this.unclearAfterStopHours(), detail: this.unclearAfterStopLine(run.action_kind) });
    if (renewed === 'unclear_send_after_stop') {
      emit(() => trackActionRunCancelled('unclear_send_after_stop'));
      return 'cancelled';
    }
    return renewed;
  }

  /**
   * A `run_automation` run's start (MV117), its request read and its lease renewed: `runAutomation`
   * under the run's key, its failure classified as a send's ({@link sendFailed}). Accepted: `sent`
   * with MagickVoice's run id, followed by the fallback look (MV127); a run answered already
   * finished is written as its event would write it.
   */
  private async startAutomation(
    run: ClaimedActionRun, action: ActionRunActionLabel, apiKey: string, request: IntegrationRunAutomationRequest,
  ): Promise<RunOutcome | 'fenced'> {
    let result: IntegrationRunAutomationResult;
    try {
      result = await this.startWithin(apiKey, request);
    } catch (err) {
      return this.sendFailed(run, action, err);
    }
    const started = result.data;
    const answer = { requestId: result.requestId, code: null, retryable: false, externalId: started.id };
    if (started.status === 'failed' || started.status === 'cancelled') {
      const outcome = automationRunOutcomeOf(started.status, started.error?.code ?? null);
      const write = started.status === 'failed'
        ? this.repo.markFailed(run.id, run.tries, outcome.reason!, outcome.detail, answer)
        : this.repo.markCancelled(run.id, run.tries, outcome.reason!, outcome.detail, answer);
      // Started, then ended at once on MagickVoice's side. Failed is counted failed (`client_error`), as a
      // message accepted and failed at once is (MV71); cancelled there is counted as the start it was.
      return counted(await write, started.status === 'failed' ? 'failed' : 'cancelled',
        () => (started.status === 'failed' ? trackActionRunFailed(action, 'client_error') : trackActionRunSent(action)));
    }
    const now = this.now();
    const finished = started.status === 'succeeded';
    const waitingUntil = finished ? null : dateOrNull(started.waiting_until);
    const look = finished
      // MV170: one more look, when it already said it sent something.
      ? { at: lateLookAt(started.steps, dateOrNull(started.finished_at), now, 'read'), waitLooks: 0 }
      // MV127, MV170: followed on the thinned fallback, or just after the wait it is at, in case its finish never comes.
      : nextAutomationLook({ checks: 0, wait_looks: 0 }, now, now, waitingUntil);
    // MV172: it has a wait and is not at it yet: look once it should be, so the log says what went before it.
    const early = new Date(now + EARLY_LOOK_AFTER_MS);
    const mayWait = !finished && look.waitLooks === 0;
    const waits = mayWait ? this.deps.automationWaits?.known(run.tenant_id, run.account_id, request.automationId) ?? null : false;
    if (waits) look.at = early;
    const written = await this.repo.markSent(run.id, run.tries, started.id, {
      requestId: result.requestId,
      // `succeeded` at once is the run's completed (`delivered`, MV116); otherwise started (`sent`).
      status: finished ? 'delivered' : 'sent',
      nextCheckAt: look.at,
      deliveredAt: finished ? new Date(now) : null,
      readAt: null,
      progress: { steps: storedSteps(started.steps), waitingUntil, waitLooks: look.waitLooks },
    });
    // Not known: learned beside the pass, never before the start is written. Its own steps rule it
    // out without a read when nothing stands between them (a wait or a branch is not among them).
    if (written && waits === null && stepsBetween(started.steps)) void this.learnWait(run, request.automationId, early);
    return counted(written, 'sent', () => trackActionRunSent(action));
  }

  /** Brings the run's first look forward once its automation is found to have a wait (MV172). Any failure keeps the look it has. */
  private async learnWait(run: ClaimedActionRun, automationId: string, early: Date): Promise<void> {
    try {
      if (await this.deps.automationWaits?.learn(run.tenant_id, run.account_id, automationId)) await this.repo.bringFirstLookForward(run.id, early);
    } catch (err) {
      log.warn({ err, runId: run.id }, 'Could not learn whether an automation waits; its run is looked at when it would have been');
    }
  }

  /** A send or start that failed (MV37, MV38, MV68, MV76, MV81, MV96): classified, then retried, failed or (accepted unread) sent. */
  private async sendFailed(run: ClaimedActionRun, action: ActionRunActionLabel, err: unknown): Promise<RunOutcome | 'fenced'> {
    const failure = classifySendError(err);
    const answer = answerOf(err, failure);
    const delay = failure.retryable ? retryDelayMs(run.tries, failure.retryAfterSeconds, this.random, this.maxTries) : null;
    if (delay === null && acceptedButUnread(err)) {
      return counted(await this.repo.markAcceptedUnread(run.id, run.tries, err.requestId, ACCEPTED_UNREAD_DETAILS[run.action_kind]), 'sent',
        () => trackActionRunSent(action));
    }
    if (delay === null) {
      return counted(await this.repo.markFailed(run.id, run.tries, failure.reason, failure.detail, answer), 'failed',
        () => trackActionRunFailed(action, failure.retryable ? 'tries_exhausted' : failure.class));
    }
    return counted(await this.repo.scheduleRetry(run.id, run.tries, new Date(this.now() + delay), failure.reason, failure.detail, answer), 'retried',
      () => trackActionRunRetried(action, failure.class));
  }

  /**
   * A run whose key cannot be used now (MV41): back to `pending` after the backoff, nothing sent;
   * `failed` with `why.reason` once its tries are used.
   */
  private async retryWithoutSend(
    run: ClaimedActionRun,
    action: ActionRunActionLabel,
    why: { reason: string; class: ActionRunFailureClass; detail: string },
  ): Promise<'retried' | 'failed' | 'fenced'> {
    const delay = retryDelayMs(run.tries, null, this.random, this.maxTries);
    if (delay === null) {
      return counted(await this.repo.markFailed(run.id, run.tries, why.reason, why.detail), 'failed', () => trackActionRunFailed(action, why.class));
    }
    return counted(await this.repo.scheduleRetry(run.id, run.tries, new Date(this.now() + delay), why.reason, why.detail), 'retried',
      () => trackActionRunRetried(action, why.class));
  }

  /** MV98's limit: the test's override, else the key the send's judge reads (one source). */
  private unclearAfterStopHours(): number {
    return this.unclearAfterStopHoursOverride ?? actionRunSafetyLimits().unclearAfterStopHours;
  }

  /** MV98's whole line on a run it closes, in its action's words: the limit's, then that an earlier try may have sent or started it. */
  private unclearAfterStopLine(actionKind: ClaimedActionRun['action_kind']): string {
    return closingDetail({ send_unclear: true, action_kind: actionKind }, unclearAfterStopDetail(this.unclearAfterStopHours(), actionKind));
  }

  /** The send, given up on after `sendTimeoutMs` as a retryable `timeout` (the port's own code). */
  private sendWithin(apiKey: string, request: IntegrationSendMessageRequest): Promise<IntegrationSendMessageResult> {
    return withinOrThrow(this.deps.transport.sendMessage(apiKey, request), this.sendTimeoutMs, () => new IntegrationTransportError({
      code: 'timeout', message: `the send took longer than ${this.sendTimeoutMs} ms`, retryable: true,
    }));
  }

  /** The start, given up on after `sendTimeoutMs` as a retryable `timeout`, as {@link sendWithin}. */
  private startWithin(apiKey: string, request: IntegrationRunAutomationRequest): Promise<IntegrationRunAutomationResult> {
    return withinOrThrow(this.deps.transport.runAutomation(apiKey, request), this.sendTimeoutMs, () => new IntegrationTransportError({
      code: 'timeout', message: `the start took longer than ${this.sendTimeoutMs} ms`, retryable: true,
    }));
  }

  /** A run whose handling threw (module note): back to `pending` after the backoff, fenced; or failed on its last try. */
  private async retryAfterInternal(run: ClaimedActionRun, err: unknown): Promise<'retried' | 'failed' | 'fenced'> {
    const action = run.action_kind as ActionRunActionLabel;
    const detail = err instanceof Error ? err.message : String(err);
    try {
      const delay = retryDelayMs(run.tries, null, this.random, this.maxTries);
      if (delay === null) {
        return counted(await this.repo.markFailed(run.id, run.tries, 'internal_error', detail), 'failed', () => trackActionRunFailed(action, 'internal'));
      }
      return counted(await this.repo.scheduleRetry(run.id, run.tries, new Date(this.now() + delay), 'internal_error', detail), 'retried',
        () => trackActionRunRetried(action, 'internal'));
    } catch (writeErr) {
      log.warn({ err, writeErr, runId: run.id }, 'Automation worker could not handle a run nor put it back; it is claimed again when its lease lapses');
      return 'fenced';
    }
  }
}
