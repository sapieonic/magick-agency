/**
 * The automation messages' status check (`docs/integrations.md` §8, MV70–MV75): a bounded,
 * backed-off poll of `GET /integrations/v1/messages/{id}` for the runs MagickVoice accepted, moving
 * them through `delivered`, `read` or `failed`. Phase 3 replaces it with MagickVoice's signed
 * delivery events.
 *
 * Started beside the outbox worker, by the same call (`startAutomationWorker`, `bootstrap/agency.ts`),
 * so in the primary process only (once per deployment), with the worker's own injections: the
 * port, the account's key, the `agency_automations_enabled` gate.
 *
 * ── One pass (every {@link STATUS_CHECK_INTERVAL_MS}) ─────────────────────────
 * Claims at most {@link STATUS_CHECK_BATCH} due runs, at most {@link STATUS_CHECK_PER_ACCOUNT} of
 * one linked account (its own pace: at most 200 reads a minute per account, above the 140 a full
 * sending pace needs, MV82), each account's oldest due first over all its due runs, so one
 * account's backlog never hides another's (`claimStatusChecks`: the claim moves `next_check_at` on
 * by a lease and bumps `checks`, the write's fence, MV74). Then, one by one:
 *  1. Past the ceiling (48 h after `sent_at`, MV73): the checks stop; a run still `sent` keeps
 *     `sent` with `delivery_status_unchecked` and a line saying so. Nothing is asked.
 *  2. The automations off for the account, or a link that cannot be used now (its last check
 *     failed, its key does not open here): held, asked again after the next wait, nothing asked of
 *     MagickVoice. No live link: the checks stop (as 1).
 *  3. `retrieveMessage`: the run moves to the run status of MagickVoice's word, forward only
 *     (`movesForward`, MV72: read beats delivered beats sent; `failed` from `sent` only, its reason
 *     `message_<code>`); a final status ends the checks, otherwise the next look is due after the
 *     schedule (`nextCheckAt`, MV73). A message MagickVoice does not
 *     have (`not_found`): the checks stop. Any other failure: asked again after the next wait.
 * Every write is fenced on the claim's `checks`, and the SQL refuses a move backwards too.
 *
 * Never throws out of a pass; metrics go through `safeEmit` with bounded labels only.
 */
import { createChildLogger } from '@magick-agency/observability';
import {
  trackActionRunStatusCheck,
  trackActionRunStatusMoved,
  type ActionRunStatusCheckResult,
} from '@magick-agency/observability/metrics/agency';
import { ACTION_RUN_CHECKS_STOP_AT, actionRunRepository, type ActionRunStatusMove, type ClaimedStatusCheck } from '../../db/repositories/agency.repository.js';
import { safeEmit } from '../../utils/safe-emit.js';
import { withTimeoutOr } from '../../utils/with-timeout.js';
import {
  MESSAGE_FAILURE_DETAIL,
  STATUS_CHECK_CEILING_MS,
  STATUS_UNCHECKED_DETAIL,
  failureReasonOf,
  isStillTracked,
  movesForward,
  nextCheckAt,
  runStatusOf,
  type TrackedRunStatus,
} from './action-run-status.js';
import { IntegrationTransportError, MAGICKVOICE_MESSAGE_STATUSES, type IntegrationMessage } from './integration-transport.js';
import type { ActionRunWorkerDeps } from './action-run-worker.js';
import type { OpenedIntegrationKey } from './integration-link-service.js';

const log = createChildLogger({ component: 'agency-action-run-status-check' });

/** How often a pass runs. */
export const STATUS_CHECK_INTERVAL_MS = 15_000;
/** At most this many runs per pass. */
export const STATUS_CHECK_BATCH = 200;
/**
 * At most this many runs of one linked account per pass: 200 reads a minute at the pass interval,
 * above the 140 an account sending at its full pace needs (MV82), so no account falls behind.
 */
export const STATUS_CHECK_PER_ACCOUNT = 50;
/** How long a claimed check holds its run (`next_check_at` moved on by it). */
export const STATUS_CHECK_LEASE_MS = 120_000;
/** One read's deadline. */
export const STATUS_CHECK_TIMEOUT_MS = 30_000;
/** How long `stop()` waits for the pass in flight. */
export const STATUS_CHECK_STOP_WAIT_MS = 10_000;

/** The statements the check runs (the repository; a double in unit tests). */
export interface ActionRunStatusCheckRepo {
  claimStatusChecks(limit: number, perAccount: number, leaseMs: number): Promise<ClaimedStatusCheck[]>;
  recordStatusCheck(id: string, checks: number, move: ActionRunStatusMove): Promise<boolean>;
}

export interface ActionRunStatusCheckDeps extends Pick<ActionRunWorkerDeps, 'transport' | 'resolveApiKey' | 'isEnabled'> {
  repo?: ActionRunStatusCheckRepo;
  now?: () => number;
}

export interface ActionRunStatusCheckOptions {
  batch?: number;
  perAccount?: number;
  leaseMs?: number;
  timeoutMs?: number;
  stopWaitMs?: number;
}

/** What one pass did. */
export type StatusCheckPassSummary = Record<ActionRunStatusCheckResult | 'claimed' | 'fenced', number>;

const TIMED_OUT: unique symbol = Symbol('timed out');

function emit(fn: () => void): void {
  safeEmit('agency-action-run-status-check', fn);
}

function dateOrNull(iso: string | null | undefined): Date | null {
  if (typeof iso !== 'string') return null;
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d : null;
}

export class ActionRunStatusCheck {
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<StatusCheckPassSummary> | null = null;
  private readonly repo: ActionRunStatusCheckRepo;
  private readonly now: () => number;
  private readonly batch: number;
  private readonly perAccount: number;
  private readonly leaseMs: number;
  private readonly timeoutMs: number;
  private readonly stopWaitMs: number;

  constructor(private readonly deps: ActionRunStatusCheckDeps, options: ActionRunStatusCheckOptions = {}) {
    this.repo = deps.repo ?? actionRunRepository;
    this.now = deps.now ?? Date.now;
    this.batch = options.batch ?? STATUS_CHECK_BATCH;
    this.perAccount = options.perAccount ?? STATUS_CHECK_PER_ACCOUNT;
    this.leaseMs = options.leaseMs ?? STATUS_CHECK_LEASE_MS;
    this.timeoutMs = options.timeoutMs ?? STATUS_CHECK_TIMEOUT_MS;
    this.stopWaitMs = options.stopWaitMs ?? STATUS_CHECK_STOP_WAIT_MS;
  }

  /** One pass; a pass already running is answered by that pass. Never throws. */
  tick(): Promise<StatusCheckPassSummary> {
    this.inFlight ??= this.pass().finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  start(intervalMs: number = STATUS_CHECK_INTERVAL_MS): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick().catch((err: unknown) => log.error({ err }, 'Automation status check pass threw; the next pass runs as usual'));
    }, intervalMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const inFlight = this.inFlight;
    if (!inFlight) return;
    await withTimeoutOr(inFlight.then(() => 'done' as const), this.stopWaitMs, 'waited' as const);
  }

  private async pass(): Promise<StatusCheckPassSummary> {
    const summary: StatusCheckPassSummary = { claimed: 0, moved: 0, unchanged: 0, held: 0, error: 0, stopped: 0, fenced: 0 };
    let runs: ClaimedStatusCheck[];
    try {
      runs = await this.repo.claimStatusChecks(this.batch, this.perAccount, this.leaseMs);
    } catch (err) {
      log.warn({ err }, 'Automation status check could not claim runs; the next pass will retry');
      return summary;
    }
    summary.claimed = runs.length;
    const enabled = new Map<string, Promise<boolean>>();
    const keys = new Map<string, Promise<OpenedIntegrationKey>>();
    for (const run of runs) {
      let result: ActionRunStatusCheckResult | 'fenced';
      try {
        result = await this.check(run, enabled, keys);
      } catch (err) {
        // A gate, key or write that threw: the claim's lease brings the run back.
        log.warn({ err, runId: run.id }, 'Automation status check failed on a run; it is checked again when its lease lapses');
        result = 'error';
      }
      summary[result] += 1;
      if (result !== 'fenced') emit(() => trackActionRunStatusCheck(result as ActionRunStatusCheckResult));
    }
    if (runs.length > 0) log.info(summary, 'Automation status check pass');
    return summary;
  }

  private async check(
    run: ClaimedStatusCheck,
    enabled: Map<string, Promise<boolean>>,
    keys: Map<string, Promise<OpenedIntegrationKey>>,
  ): Promise<ActionRunStatusCheckResult | 'fenced'> {
    const now = this.now();
    const sentAt = new Date(run.sent_at).getTime();
    // MV73: the ceiling. Nothing is asked past it. Nor past the claims' cap (a run claimed again and
    // again, its checks never landing): stopped before the cap, so the fence on `checks` always moves.
    if (now >= sentAt + STATUS_CHECK_CEILING_MS || run.checks >= ACTION_RUN_CHECKS_STOP_AT) return this.stopChecks(run, null);

    const account = `${run.tenant_id}:${run.account_id}`;
    const on = await cached(enabled, account, () => this.deps.isEnabled(run.tenant_id, run.account_id));
    if (!on) return this.hold(run, now, sentAt);
    const opened = await cached(keys, account, () => this.deps.resolveApiKey(run.tenant_id, run.account_id));
    if (opened.kind === 'not_linked') return this.stopChecks(run, null);
    if (opened.kind !== 'key') return this.hold(run, now, sentAt);

    let message: IntegrationMessage;
    let requestId: string | null;
    try {
      const answer = await withTimeoutOr(this.deps.transport.retrieveMessage(opened.apiKey, run.external_id), this.timeoutMs, TIMED_OUT);
      if (answer === TIMED_OUT) throw new IntegrationTransportError({ code: 'timeout', message: 'the status read took too long', retryable: true });
      message = answer.data;
      requestId = answer.requestId;
    } catch (err) {
      // MagickVoice does not have the message (another account's key now, or gone): stop.
      if (err instanceof IntegrationTransportError && err.code === 'not_found') return this.stopChecks(run, err.requestId);
      const written = await this.repo.recordStatusCheck(run.id, run.checks, this.unchanged(run, now, sentAt, null));
      return written ? 'error' : 'fenced';
    }

    const remote = runStatusOf(message.status);
    // MV72: forward only. A word this build does not know, or one behind the run's, moves nothing.
    const target: TrackedRunStatus = remote !== null && movesForward(run.status, remote) ? remote : run.status;
    const moved = target !== run.status;
    const external = (MAGICKVOICE_MESSAGE_STATUSES as readonly string[]).includes(message.status) ? message.status : null;
    const followed = isStillTracked(target);
    const next = followed ? nextCheckAt(run.checks, sentAt, now) : null;
    let reason: string | null = null;
    let detail: string | null = null;
    if (target === 'failed') {
      reason = failureReasonOf(message.failure?.code);
      detail = MESSAGE_FAILURE_DETAIL[reason as keyof typeof MESSAGE_FAILURE_DETAIL];
    } else if (followed && next === null && target === 'sent') {
      reason = 'delivery_status_unchecked';
      detail = STATUS_UNCHECKED_DETAIL;
    }
    const written = await this.repo.recordStatusCheck(run.id, run.checks, {
      status: target,
      externalStatus: external,
      reason,
      detail,
      deliveredAt: dateOrNull(message.delivered_at),
      readAt: dateOrNull(message.read_at),
      nextCheckAt: next,
      requestId,
    });
    if (!written) return 'fenced';
    if (moved) emit(() => trackActionRunStatusMoved(target as 'delivered' | 'read' | 'failed'));
    return moved ? 'moved' : next === null ? 'stopped' : 'unchanged';
  }

  /** The run as it stands, looked at again after the next wait (or not, past the ceiling). */
  private unchanged(run: ClaimedStatusCheck, now: number, sentAt: number, requestId: string | null): ActionRunStatusMove {
    const next = nextCheckAt(run.checks, sentAt, now);
    const unchecked = next === null && run.status === 'sent';
    return {
      status: run.status, externalStatus: null,
      reason: unchecked ? 'delivery_status_unchecked' : null, detail: unchecked ? STATUS_UNCHECKED_DETAIL : null,
      deliveredAt: null, readAt: null, nextCheckAt: next, requestId,
    };
  }

  /** Nothing asked now: looked at again after the next wait. */
  private async hold(run: ClaimedStatusCheck, now: number, sentAt: number): Promise<ActionRunStatusCheckResult | 'fenced'> {
    const move = this.unchanged(run, now, sentAt, null);
    const written = await this.repo.recordStatusCheck(run.id, run.checks, move);
    if (!written) return 'fenced';
    return move.nextCheckAt === null ? 'stopped' : 'held';
  }

  /** The checks end here; a run still `sent` says so (MV73). */
  private async stopChecks(run: ClaimedStatusCheck, requestId: string | null): Promise<'stopped' | 'fenced'> {
    const sent = run.status === 'sent';
    const written = await this.repo.recordStatusCheck(run.id, run.checks, {
      status: run.status, externalStatus: null,
      reason: sent ? 'delivery_status_unchecked' : null, detail: sent ? STATUS_UNCHECKED_DETAIL : null,
      deliveredAt: null, readAt: null, nextCheckAt: null, requestId,
    });
    return written ? 'stopped' : 'fenced';
  }
}

/** `ask()` once per key in a pass; one that rejects is dropped so the next run asks again. */
function cached<T>(cache: Map<string, Promise<T>>, key: string, ask: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit) return hit;
  const asked = ask();
  cache.set(key, asked);
  asked.catch(() => { if (cache.get(key) === asked) cache.delete(key); });
  return asked;
}
