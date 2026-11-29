/**
 * The automation rules' outbox worker (`docs/integrations.md` §8, MV36–MV41): claims due runs of
 * `agency_action_runs` and sends each through the IntegrationTransport port.
 *
 * Once per deployment, in the primary process (`bootstrap/agency.ts`), as the other sweeps run.
 * One pass at a time ({@link ActionRunWorker.tick}); each claims at most `batch` runs
 * (`FOR UPDATE SKIP LOCKED`, so a second worker, a second process by mistake, or a pass that
 * overlaps a slow one, takes other rows), and sends them one by one.
 *
 * ── One run ──────────────────────────────────────────────────────────────────
 *  1. A run claimed past {@link ACTION_RUN_MAX_TRIES} (its last send's worker died mid-send, the
 *     lease lapsed) is `failed` without a send. A `run_automation` run is `skipped`
 *     (`automations_not_available`, MV75): starting a MagickVoice automation is phase 3's, so the
 *     model keeps the action valid and the console does not offer it, and a run of one is never sent.
 *  2. The tenant's automations off (`isEnabled`: the `agency_automations_enabled` flag for the
 *     run's tenant and account, `defaultAutomationWorkerDeps` in `index.ts`) → `cancelled`
 *     (`automations_disabled`, MV39): switching them off is a stop, never a pause that sends a
 *     backlog of stale messages when it is switched on again.
 *  3. The safety checks (`safety.beforeSend`, MV49–MV55, `action-run-send-safety.ts`), judged again
 *     just before the send by the enqueue's definition: the campaign stopped → `cancelled`
 *     (`campaign_stopped`); a suppress outcome, Do Not Call, the per-contact cap, a calling window
 *     with no opening → `skipped`; outside the contact's calling hours, or past the account's pace →
 *     back to `pending`, due later, the claim's try given back (`defer`); the DNC list unreadable →
 *     back to `pending` after the backoff, a try counted, `failed` after the last (fail closed).
 *  4. The account's key (`resolveApiKey`: the MagickVoice link's sealed key, opened, MV41). No live
 *     link → `failed` (`integration_not_linked`). A link whose last check failed, or a key that
 *     does not open here, is not the run's fault and is fixed outside it (a re-check in Settings ›
 *     Integrations; the keyring): back to `pending` after the backoff, and on the last try `failed`
 *     (`integration_link_failed`, `integration_key_unreadable`).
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
import type { ActionRunAccepted, ActionRunTransportAnswer, ClaimedActionRun } from '../../db/repositories/agency.repository.js';
import { ACTION_RUN_LEASE_MS, actionRunRepository } from '../../db/repositories/agency.repository.js';
import type { ActionRunSendSafety } from './action-run-send-safety.js';
import { ACTION_RUN_MAX_TRIES, classifySendError, retryDelayMs, type ActionRunFailure } from './action-run-backoff.js';
import { MESSAGE_FAILURE_DETAIL, STATUS_CHECK_FIRST_S, failureReasonOf, runStatusOf } from './action-run-status.js';
import { safeEmit } from '../../utils/safe-emit.js';
import { withTimeoutOr } from '../../utils/with-timeout.js';
import {
  IntegrationTransportError,
  MAGICKVOICE_MESSAGE_STATUSES,
  type IntegrationSendMessageRequest,
  type IntegrationSendMessageResult,
  type IntegrationTransport,
} from './integration-transport.js';
import type { OpenedIntegrationKey } from './integration-link-service.js';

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

/**
 * The message a WhatsApp run's payload asks for (the domain's rendered action, stored at the
 * enqueue and never re-rendered, MV32), with the run's idempotency key; null when the payload is
 * not one (a hand fix). Only the action's own fields are read, so nothing else in the payload is sent.
 */
export function messageRequestOf(run: Pick<ClaimedActionRun, 'payload' | 'idempotency_key'>): IntegrationSendMessageRequest | null {
  const p = run.payload as Record<string, unknown>;
  const str = (v: unknown): v is string => typeof v === 'string' && v !== '';
  if (p['kind'] !== 'whatsapp_template' || !str(p['connectionId']) || !str(p['to']) || !str(p['templateName']) || !str(p['language'])) return null;
  const raw = p['variables'];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const variables: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw)) {
    // MV27: never blank. The enqueue skips a run with an empty value; a stored one is refused here too.
    if (typeof value !== 'string' || value.trim() === '') return null;
    variables[name] = value;
  }
  return {
    idempotencyKey: run.idempotency_key,
    connectionId: p['connectionId'],
    to: p['to'],
    template: { name: p['templateName'], language: p['language'], variables },
  };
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

/** The line of a run whose key was replaced while its send was unclear (MV81). */
export const KEY_ROTATED_DETAIL =
  "The MagickVoice key was replaced while this message's send was unclear, so it was not sent again to avoid a duplicate";

function dateOrNull(iso: string | null | undefined): Date | null {
  if (typeof iso !== 'string') return null;
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d : null;
}

/** What a bounded send answers once its bound has passed (`withTimeoutOr`). */
const TIMED_OUT: unique symbol = Symbol('timed out');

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

/**
 * `ask()` once per `key` in a pass, its promise shared by every run of that key. One that rejects
 * is dropped, so the next run asks again rather than being answered from the cache (MV36).
 */
function askOnce<T>(cache: Map<string, Promise<T>>, key: string, ask: () => Promise<T>): Promise<T> {
  const cached = cache.get(key);
  if (cached) return cached;
  const asked = ask();
  cache.set(key, asked);
  asked.catch(() => { if (cache.get(key) === asked) cache.delete(key); });
  return asked;
}

/** How often a pass runs. */
export const ACTION_RUN_WORKER_INTERVAL_MS = 5_000;
/** At most this many runs per pass; the rest wait for the next. */
export const ACTION_RUN_WORKER_BATCH = 25;
/**
 * How long a claim holds a run (the repository's, where the campaign's Stop reads it too). A send is
 * bounded well under it (the port's timeout); past it, the run is claimed again and sent again under
 * the same idempotency key.
 */
export { ACTION_RUN_LEASE_MS };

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

/** The statements the worker runs (the repository; a double in unit tests). */
export interface ActionRunWorkerRepo {
  /** `paceLimit`: the sends per account per minute; an account at it has none claimed (MV54). */
  claimDue(limit: number, leaseMs: number, opts?: { paceLimit?: number | null }): Promise<ClaimedActionRun[]>;
  /** Renew the claim (`claimed_at = now()`), fenced; false when the run was claimed again. */
  /** `keyRef`: the key the send goes under (MV81), recorded with `send_unclear` set. */
  renewLease(id: string, tries: number, keyRef: string): Promise<boolean>;
  markSent(id: string, tries: number, externalId: string, accepted?: ActionRunAccepted): Promise<boolean>;
  scheduleRetry(id: string, tries: number, nextAttemptAt: Date, reason: string, detail: string | null, answer?: ActionRunTransportAnswer): Promise<boolean>;
  markFailed(id: string, tries: number, reason: string, detail: string | null, answer?: ActionRunTransportAnswer): Promise<boolean>;
  markCancelled(id: string, tries: number, reason: string, detail: string | null): Promise<boolean>;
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
   * The sends per linked account per minute the claim keeps to (MV54: an account at its pace has
   * no runs claimed), read per pass. Absent: the claim keeps no pace and the check before each send
   * is the only one.
   */
  paceLimit?: () => number;
  repo?: ActionRunWorkerRepo;
  /** `Math.random`'s, for the backoff's jitter. */
  random?: () => number;
  now?: () => number;
}

export interface ActionRunWorkerOptions {
  batch?: number;
  leaseMs?: number;
  maxTries?: number;
  /** {@link ACTION_RUN_SEND_TIMEOUT_MS}. */
  sendTimeoutMs?: number;
  /** {@link ACTION_RUN_STOP_WAIT_MS}. */
  stopWaitMs?: number;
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
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<ActionRunPassSummary> | null = null;
  private readonly repo: ActionRunWorkerRepo;
  private readonly random: () => number;
  private readonly now: () => number;
  private readonly batch: number;
  private readonly leaseMs: number;
  private readonly maxTries: number;
  private readonly sendTimeoutMs: number;
  private readonly stopWaitMs: number;

  constructor(private readonly deps: ActionRunWorkerDeps, options: ActionRunWorkerOptions = {}) {
    this.repo = deps.repo ?? actionRunRepository;
    this.random = deps.random ?? Math.random;
    this.now = deps.now ?? Date.now;
    this.batch = options.batch ?? ACTION_RUN_WORKER_BATCH;
    this.leaseMs = options.leaseMs ?? ACTION_RUN_LEASE_MS;
    this.maxTries = options.maxTries ?? ACTION_RUN_MAX_TRIES;
    this.sendTimeoutMs = options.sendTimeoutMs ?? ACTION_RUN_SEND_TIMEOUT_MS;
    this.stopWaitMs = options.stopWaitMs ?? ACTION_RUN_STOP_WAIT_MS;
  }

  /** One pass. A pass already running is answered by that pass, so two never overlap. Never throws. */
  tick(): Promise<ActionRunPassSummary> {
    this.inFlight ??= this.pass().finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  start(intervalMs: number = ACTION_RUN_WORKER_INTERVAL_MS): void {
    if (this.timer) return;
    // A pass never throws; the catch is the last resort, so a bug can never be an unhandled rejection.
    this.timer = setInterval(() => {
      this.tick().catch((err: unknown) => log.error({ err }, 'Automation worker pass threw; the next pass runs as usual'));
    }, intervalMs);
    this.timer.unref?.();
  }

  /**
   * No new pass from here; resolves when the pass in flight has finished, or after `stopWaitMs`
   * (each send is bounded by `sendTimeoutMs`, but a batch of them is not): a run the pass had not
   * finished stays `sending` and is claimed again when its lease lapses.
   */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const inFlight = this.inFlight;
    if (!inFlight) return;
    const how = await withTimeoutOr(inFlight.then(() => 'done' as const), this.stopWaitMs, 'waited' as const);
    if (how === 'waited') log.warn({ waitedMs: this.stopWaitMs }, 'Automation worker stopped with a pass still in flight; its unfinished runs lapse to their lease');
  }

  private async pass(): Promise<ActionRunPassSummary> {
    const summary: ActionRunPassSummary = { claimed: 0, sent: 0, retried: 0, failed: 0, cancelled: 0, skipped: 0, deferred: 0, fenced: 0 };
    let runs: ClaimedActionRun[];
    try {
      runs = await this.repo.claimDue(this.batch, this.leaseMs, { paceLimit: this.deps.paceLimit?.() ?? null });
    } catch (err) {
      log.warn({ err }, 'Automation worker could not claim runs; the next pass will retry');
      return summary;
    }
    summary.claimed = runs.length;
    // Asked once per tenant and per account in a pass, however many runs share them.
    const enabled = new Map<string, Promise<boolean>>();
    const keys = new Map<string, Promise<OpenedIntegrationKey>>();
    for (const run of runs) {
      emit(() => trackActionRunClaimed(Number(run.due_lag_seconds) || 0));
      try {
        const outcome = await this.handle(run, enabled, keys);
        if (outcome === 'fenced') summary.fenced += 1;
        else summary[outcome] += 1;
      } catch (err) {
        // MV36: the gate, the key or a write threw. Not the send's fault, so the run goes back to
        // `pending` after the backoff (fenced, class `internal`) rather than waiting out its lease;
        // when even that write fails, the lease is the last resort.
        const outcome = await this.retryAfterInternal(run, err);
        if (outcome === 'fenced') summary.fenced += 1;
        else summary[outcome] += 1;
      }
    }
    if (runs.length > 0) log.info(summary, 'Automation worker pass');
    return summary;
  }

  private async handle(
    run: ClaimedActionRun,
    enabled: Map<string, Promise<boolean>>,
    keys: Map<string, Promise<OpenedIntegrationKey>>,
  ): Promise<RunOutcome | 'fenced'> {
    const action = run.action_kind as ActionRunActionLabel;

    if (run.tries > this.maxTries) {
      return counted(await this.repo.markFailed(run.id, run.tries, run.reason ?? 'tries_exhausted',
        `claimed again after its last send (${this.maxTries}) did not finish`), 'failed', () => trackActionRunFailed(action, 'tries_exhausted'));
    }

    // MV75: starting a MagickVoice automation is phase 3's. The model keeps the action valid, the
    // console does not offer it, and a run of one is never sent: skipped, whatever the gate says.
    if (run.action_kind === 'run_automation') {
      return counted(await this.repo.markSkipped(run.id, run.tries, 'automations_not_available', 'Automations are not available yet'), 'skipped',
        () => trackActionRunSkipped('send', 'automations_not_available'));
    }

    // The key is read only once the gate is on: no key is opened for an account whose automations are off.
    const account = `${run.tenant_id}:${run.account_id}`;
    if (!(await askOnce(enabled, account, () => this.deps.isEnabled(run.tenant_id, run.account_id)))) {
      return counted(await this.repo.markCancelled(run.id, run.tries, 'automations_disabled',
        'automations are switched off for this account'), 'cancelled', () => trackActionRunCancelled('automations_disabled'));
    }

    // MV49–MV55: judged again just before the send, by the enqueue's definition. A read that throws
    // is the worker's own failure (`internal`, the pass's catch); the DNC list unreadable is the
    // check's answer (`retry`), so a send is never made on a list that could not be read.
    const verdict = await this.deps.safety.beforeSend(run, new Date(this.now()));
    if (verdict.kind === 'skip') {
      return counted(await this.repo.markSkipped(run.id, run.tries, verdict.reason, verdict.detail), 'skipped',
        () => trackActionRunSkipped('send', verdict.reason));
    }
    // MV48 (amended): a run whose last send is unclear (it may have landed) is not cancelled by the
    // Stop; it is sent again under the same key, which MagickVoice answers with the original message
    // when it did land, so the log says what happened rather than "cancelled" over a sent message.
    if (verdict.kind === 'cancel' && !(run.send_unclear && verdict.reason === 'campaign_stopped')) {
      return counted(await this.repo.markCancelled(run.id, run.tries, verdict.reason, verdict.detail), 'cancelled',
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
      return counted(await this.repo.markFailed(run.id, run.tries, 'key_rotated_after_unclear_send', KEY_ROTATED_DETAIL), 'failed',
        () => trackActionRunFailed(action, 'key_rotated'));
    }

    const request = messageRequestOf(run);
    if (request === null) {
      // A payload the enqueue would never write (a hand fix): nothing to send, and no try cures it.
      return counted(await this.repo.markFailed(run.id, run.tries, 'rule_invalid', 'the stored message is not a WhatsApp template message'), 'failed',
        () => trackActionRunFailed(action, 'client_error'));
    }
    // MV36: the claim is renewed right before the send, so the lease covers this send, not the
    // whole batch before it; a run claimed again meanwhile is left to its new claimer.
    if (!(await this.repo.renewLease(run.id, run.tries, opened.keyRef))) return 'fenced';
    let result: IntegrationSendMessageResult;
    try {
      result = await this.sendWithin(apiKey, request);
    } catch (err) {
      const failure = classifySendError(err);
      const answer = answerOf(err, failure);
      const delay = failure.retryable ? retryDelayMs(run.tries, failure.retryAfterSeconds, this.random, this.maxTries) : null;
      if (delay === null && acceptedButUnread(err)) {
        // MV96: accepted on every try that answered, its answer never read: sent, its id unknown, not followed.
        return counted(await this.repo.markAcceptedUnread(run.id, run.tries, err.requestId, ACCEPTED_UNREAD_DETAIL), 'sent',
          () => trackActionRunSent(action));
      }
      if (delay === null) {
        return counted(await this.repo.markFailed(run.id, run.tries, failure.reason, failure.detail, answer), 'failed',
          () => trackActionRunFailed(action, failure.retryable ? 'tries_exhausted' : failure.class));
      }
      return counted(await this.repo.scheduleRetry(run.id, run.tries, new Date(this.now() + delay), failure.reason, failure.detail, answer), 'retried',
        () => trackActionRunRetried(action, failure.class));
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
      externalStatus: (MAGICKVOICE_MESSAGE_STATUSES as readonly string[]).includes(message.status) ? message.status : null,
      status,
      // MV73: the first status check about a minute after the send; a read message is not followed.
      nextCheckAt: status === 'read' ? null : new Date(this.now() + STATUS_CHECK_FIRST_S * 1000),
      deliveredAt: dateOrNull(message.delivered_at),
      readAt: dateOrNull(message.read_at),
    });
    return counted(written, 'sent', () => trackActionRunSent(action));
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

  /** The send, given up on after `sendTimeoutMs` as a retryable `timeout` (the port's own code). */
  private async sendWithin(apiKey: string, request: IntegrationSendMessageRequest): Promise<IntegrationSendMessageResult> {
    const result = await withTimeoutOr(this.deps.transport.sendMessage(apiKey, request), this.sendTimeoutMs, TIMED_OUT);
    if (result === TIMED_OUT) {
      throw new IntegrationTransportError({
        code: 'timeout', message: `the send took longer than ${this.sendTimeoutMs} ms`, retryable: true,
      });
    }
    return result;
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
