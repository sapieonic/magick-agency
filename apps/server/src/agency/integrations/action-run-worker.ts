/**
 * The automation rules' outbox worker (`docs/integrations.md` §8, MV36–MV39): claims due runs of
 * `agency_action_runs` and sends each through the IntegrationTransport port.
 *
 * Once per deployment, in the primary process (`bootstrap/agency.ts`), as the other sweeps run.
 * One pass at a time ({@link ActionRunWorker.tick}); each claims at most `batch` runs
 * (`FOR UPDATE SKIP LOCKED`, so a second worker, a second process by mistake, or a pass that
 * overlaps a slow one, takes other rows), and sends them one by one.
 *
 * ── One run ──────────────────────────────────────────────────────────────────
 *  1. A run claimed past {@link ACTION_RUN_MAX_TRIES} (its last send's worker died mid-send, the
 *     lease lapsed) is `failed` without a send.
 *  2. The tenant's automations off (`isEnabled`, the lead wires it to `agency_automations_enabled`)
 *     → `cancelled` (`automations_disabled`, MV39): switching them off is a stop, never a pause
 *     that sends a backlog of stale messages when it is switched on again.
 *  3. No key linked for the account (`resolveApiKey`, the lead wires it to the MagickVoice link's
 *     sealed key) → `failed` (`integration_not_linked`).
 *  4. The send, with the run's `idempotency_key` (`run_<id>`, the same on every try): accepted →
 *     `sent` with MagickVoice's id; a failure → classified (`classifySendError`): final, or the
 *     last try → `failed`; else back to `pending` after the backoff (`retryDelayMs`).
 *  Every write is fenced on the claim's `tries`: a write refused means the run was claimed again
 *  (this pass stalled past its lease), and this pass leaves it alone.
 *
 * Never throws out of a pass: a run whose handling fails is logged and is claimed again when its
 * lease lapses.
 */
import { createChildLogger } from '@magick-agency/observability';
import {
  trackActionRunCancelled,
  trackActionRunClaimed,
  trackActionRunFailed,
  trackActionRunRetried,
  trackActionRunSent,
  type ActionRunActionLabel,
} from '@magick-agency/observability/metrics/agency';
import type { ClaimedActionRun } from '../../db/repositories/agency.repository.js';
import { actionRunRepository } from '../../db/repositories/agency.repository.js';
import { ACTION_RUN_MAX_TRIES, classifySendError, retryDelayMs } from './action-run-backoff.js';
import type { IntegrationSendRequest, IntegrationTransport } from './integration-transport.js';

const log = createChildLogger({ component: 'agency-action-run-worker' });

/** How often a pass runs. */
export const ACTION_RUN_WORKER_INTERVAL_MS = 5_000;
/** At most this many runs per pass; the rest wait for the next. */
export const ACTION_RUN_WORKER_BATCH = 25;
/**
 * How long a claim holds a run. A send is bounded well under it (the port's timeout); past it, the
 * run is claimed again and sent again under the same idempotency key.
 */
export const ACTION_RUN_LEASE_MS = 2 * 60_000;

/** The statements the worker runs (the repository; a double in unit tests). */
export interface ActionRunWorkerRepo {
  claimDue(limit: number, leaseMs: number): Promise<ClaimedActionRun[]>;
  markSent(id: string, tries: number, externalId: string): Promise<boolean>;
  scheduleRetry(id: string, tries: number, nextAttemptAt: Date, reason: string, detail: string | null): Promise<boolean>;
  markFailed(id: string, tries: number, reason: string, detail: string | null): Promise<boolean>;
  markCancelled(id: string, tries: number, reason: string, detail: string | null): Promise<boolean>;
}

/** What the worker is given (MV36): the port, the key and the gate are the lead's to wire. */
export interface ActionRunWorkerDeps {
  transport: IntegrationTransport;
  /** The account's MagickVoice API key, unsealed, or null when none is linked. */
  resolveApiKey(tenantId: string, accountId: string): Promise<string | null>;
  /** Whether the tenant's automations are on (`agency_automations_enabled`). */
  isEnabled(tenantId: string): Promise<boolean>;
  repo?: ActionRunWorkerRepo;
  /** `Math.random`'s, for the backoff's jitter. */
  random?: () => number;
  now?: () => number;
}

export interface ActionRunWorkerOptions {
  batch?: number;
  leaseMs?: number;
  maxTries?: number;
}

/** What one pass did, for its log line and the tests. */
export interface ActionRunPassSummary {
  claimed: number;
  sent: number;
  retried: number;
  failed: number;
  cancelled: number;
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

  constructor(private readonly deps: ActionRunWorkerDeps, options: ActionRunWorkerOptions = {}) {
    this.repo = deps.repo ?? actionRunRepository;
    this.random = deps.random ?? Math.random;
    this.now = deps.now ?? Date.now;
    this.batch = options.batch ?? ACTION_RUN_WORKER_BATCH;
    this.leaseMs = options.leaseMs ?? ACTION_RUN_LEASE_MS;
    this.maxTries = options.maxTries ?? ACTION_RUN_MAX_TRIES;
  }

  /** One pass. A pass already running is answered by that pass, so two never overlap. Never throws. */
  tick(): Promise<ActionRunPassSummary> {
    this.inFlight ??= this.pass().finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  start(intervalMs: number = ACTION_RUN_WORKER_INTERVAL_MS): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, intervalMs);
    this.timer.unref?.();
  }

  /** No new pass from here; resolves when the pass in flight, if any, has finished. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.inFlight;
  }

  private async pass(): Promise<ActionRunPassSummary> {
    const summary: ActionRunPassSummary = { claimed: 0, sent: 0, retried: 0, failed: 0, cancelled: 0, fenced: 0 };
    let runs: ClaimedActionRun[];
    try {
      runs = await this.repo.claimDue(this.batch, this.leaseMs);
    } catch (err) {
      log.warn({ err }, 'Automation worker could not claim runs; the next pass will retry');
      return summary;
    }
    summary.claimed = runs.length;
    // Asked once per tenant and per account in a pass, however many runs share them.
    const enabled = new Map<string, Promise<boolean>>();
    const keys = new Map<string, Promise<string | null>>();
    for (const run of runs) {
      trackActionRunClaimed(Number(run.due_lag_seconds) || 0);
      try {
        const outcome = await this.handle(run, enabled, keys);
        if (outcome === 'fenced') summary.fenced += 1;
        else summary[outcome] += 1;
      } catch (err) {
        log.warn({ err, runId: run.id }, 'Automation worker could not handle a run; it is claimed again when its lease lapses');
      }
    }
    if (runs.length > 0) log.info(summary, 'Automation worker pass');
    return summary;
  }

  private async handle(
    run: ClaimedActionRun,
    enabled: Map<string, Promise<boolean>>,
    keys: Map<string, Promise<string | null>>,
  ): Promise<'sent' | 'retried' | 'failed' | 'cancelled' | 'fenced'> {
    const action = run.action_kind as ActionRunActionLabel;
    const fenced = (written: boolean, as: 'sent' | 'retried' | 'failed' | 'cancelled') => (written ? as : 'fenced');

    if (run.tries > this.maxTries) {
      trackActionRunFailed(action, 'tries_exhausted');
      return fenced(await this.repo.markFailed(run.id, run.tries, run.reason ?? 'tries_exhausted',
        `claimed again after its last send (${this.maxTries}) did not finish`), 'failed');
    }

    if (!enabled.has(run.tenant_id)) enabled.set(run.tenant_id, this.deps.isEnabled(run.tenant_id));
    if (!(await enabled.get(run.tenant_id))) {
      trackActionRunCancelled('automations_disabled');
      return fenced(await this.repo.markCancelled(run.id, run.tries, 'automations_disabled',
        'automations are switched off for this organisation'), 'cancelled');
    }

    const keyOf = `${run.tenant_id}:${run.account_id}`;
    if (!keys.has(keyOf)) keys.set(keyOf, this.deps.resolveApiKey(run.tenant_id, run.account_id));
    const apiKey = await keys.get(keyOf);
    if (!apiKey) {
      trackActionRunFailed(action, 'not_linked');
      return fenced(await this.repo.markFailed(run.id, run.tries, 'integration_not_linked',
        'no integration key is linked for this account'), 'failed');
    }

    const request: IntegrationSendRequest = {
      idempotencyKey: run.idempotency_key,
      action: run.payload as unknown as IntegrationSendRequest['action'],
    };
    try {
      const result = await this.deps.transport.send(apiKey, request);
      trackActionRunSent(action);
      return fenced(await this.repo.markSent(run.id, run.tries, result.externalId), 'sent');
    } catch (err) {
      const failure = classifySendError(err);
      const delay = failure.retryable ? retryDelayMs(Math.min(run.tries, this.maxTries), failure.retryAfterSeconds, this.random) : null;
      if (delay === null || run.tries >= this.maxTries) {
        trackActionRunFailed(action, failure.retryable ? 'tries_exhausted' : failure.class);
        return fenced(await this.repo.markFailed(run.id, run.tries, failure.reason, failure.detail), 'failed');
      }
      trackActionRunRetried(action, failure.class);
      return fenced(await this.repo.scheduleRetry(run.id, run.tries, new Date(this.now() + delay), failure.reason, failure.detail), 'retried');
    }
  }
}
