/**
 * The automation messages' status check (`docs/integrations.md` §8, MV70–MV75): a bounded,
 * backed-off poll of `GET /integrations/v1/messages/{id}` for the runs MagickVoice accepted, moving
 * them through `delivered`, `read` or `failed`. From phase 3 a fallback under MagickVoice's events
 * (the receiver's pushes and the events sweep, MV120–MV126): while events flow for the account it
 * looks on a thinned schedule, and it also follows a started automation through
 * `GET /integrations/v1/automation-runs/{id}` on that schedule (MV127).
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
 *  1. Past the ceiling (48 h after `sent_at`, MV73), or a claim past the most looks a run is given
 *     (`STATUS_CHECK_MAX_LOOKS`, MV126): the checks stop; a message still `sent` keeps `sent` with
 *     `delivery_status_unchecked` and a line saying so (a started automation stays "Started").
 *     Nothing is asked.
 *  2. The automations off for the account, or a link that cannot be used now (its last check
 *     failed, its key does not open here): held, asked again after the next wait, nothing asked of
 *     MagickVoice. No live link: the checks stop (as 1).
 *  3. `getMessage`: the run moves to the run status of MagickVoice's word, forward only
 *     (`movesForward`, MV72: read beats delivered beats sent; `failed` from `sent` only, its reason
 *     `message_<code>`); a final status ends the checks, otherwise the next look is due after the
 *     schedule: MV73's (`nextCheckAt`) when events are not flowing for the account, the thinned
 *     fallback (`nextFallbackCheckAt`, MV126) when they are (`eventsFlowing`, read once per account
 *     per pass; a read that fails is "not flowing"). A message MagickVoice does not have
 *     (`not_found`): the checks stop. Any other failure: asked again after the next wait. The look
 *     that reaches the bound is the last.
 *  3a. A started automation (MV127): `getAutomationRun`; finished, its outcome as its event would
 *     write it (MV116); still running, looked at again on the thinned schedule, or just after the wait
 *     it says it is at (MV170, `nextAutomationLook`), its steps kept as it reports them (MV169).
 *  3a. A started automation's early look (MV172): not asked, and put off to the schedule's first look,
 *     when the account's reads in this pass are near its bound.
 *  3b. A finished automation's one later look (MV170): its steps as they stand now, then no more.
 *     Not asked, and the look dropped, when the account's reads in this pass are near its bound
 *     ({@link LATE_LOOK_READS_SHARE}); a failure of any kind drops it too.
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
import { actionRunRepository, type ActionRunStatusMove, type AutomationRunCheckWrite, type ClaimedStatusCheck } from '../../db/repositories/agency.repository.js';
import { safeEmit } from '../../utils/safe-emit.js';
import { askOnce, dateOrNull, eachByGroup, eventsFlowingOnce, PeriodicPass, withinOrThrow } from './pass-kit.js';
import {
  MESSAGE_FAILURE_DETAIL,
  STATUS_CHECK_CEILING_MS,
  STATUS_CHECK_MAX_LOOKS,
  STATUS_UNCHECKED_DETAIL,
  automationLookTooLate,
  automationRunOutcomeOf,
  failureReasonOf,
  firstFallbackCheckAt,
  isEarlyLook,
  isStillTracked,
  lateLookAt,
  movesForward,
  nextAutomationLook,
  nextCheckAt,
  nextFallbackCheckAt,
  runStatusOf,
  type NextLook,
  type TrackedRunStatus,
} from './action-run-status.js';
import { storedSteps, type StoredRunStep } from './automation-run-line.js';
import { IntegrationTransportError, type IntegrationAutomationRun, type IntegrationMessage } from './integration-transport.js';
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
/**
 * The share of `perAccount` an account's claimed looks may reach before its later looks (MV170) are
 * dropped and its early ones (MV172) put off: MV82's room is for the looks nothing else makes.
 */
export const LATE_LOOK_READS_SHARE = 0.8;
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
  /** A started automation's look (MV127). */
  recordAutomationRunCheck(id: string, checks: number, look: AutomationRunCheckWrite): Promise<boolean>;
}

export interface ActionRunStatusCheckDeps extends Pick<ActionRunWorkerDeps, 'transport' | 'resolveApiKey' | 'isEnabled' | 'eventsFlowing'> {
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

function emit(fn: () => void): void {
  safeEmit('agency-action-run-status-check', fn);
}


export class ActionRunStatusCheck {
  private readonly loop: PeriodicPass<StatusCheckPassSummary>;
  private readonly repo: ActionRunStatusCheckRepo;
  private readonly now: () => number;
  private readonly batch: number;
  private readonly perAccount: number;
  private readonly leaseMs: number;
  private readonly timeoutMs: number;

  constructor(private readonly deps: ActionRunStatusCheckDeps, options: ActionRunStatusCheckOptions = {}) {
    this.repo = deps.repo ?? actionRunRepository;
    this.now = deps.now ?? Date.now;
    this.batch = options.batch ?? STATUS_CHECK_BATCH;
    this.perAccount = options.perAccount ?? STATUS_CHECK_PER_ACCOUNT;
    this.leaseMs = options.leaseMs ?? STATUS_CHECK_LEASE_MS;
    this.timeoutMs = options.timeoutMs ?? STATUS_CHECK_TIMEOUT_MS;
    this.loop = new PeriodicPass(() => this.pass(), {
      name: 'Automation status check', log, stopWaitMs: options.stopWaitMs ?? STATUS_CHECK_STOP_WAIT_MS,
    });
  }

  /** One pass; a pass already running is answered by that pass. Never throws. */
  tick(): Promise<StatusCheckPassSummary> {
    return this.loop.tick();
  }

  start(intervalMs: number = STATUS_CHECK_INTERVAL_MS): void {
    this.loop.start(intervalMs);
  }

  stop(): Promise<void> {
    return this.loop.stop();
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
    const flowing = new Map<string, Promise<boolean>>();
    const claimed = new Map<string, number>();
    for (const run of runs) claimed.set(accountOf(run), (claimed.get(accountOf(run)) ?? 0) + 1);
    // The accounts side by side, each account's runs one after another (its read pace, its fences).
    await eachByGroup(runs, accountOf, async (run) => {
      let result: ActionRunStatusCheckResult | 'fenced';
      try {
        const nearCap = claimed.get(accountOf(run))! >= this.perAccount * LATE_LOOK_READS_SHARE;
        result = isLateLook(run) ? await this.lateLook(run, enabled, keys, nearCap) : await this.check(run, enabled, keys, flowing, nearCap);
      } catch (err) {
        // A gate, key or write that threw: the claim's lease brings the run back.
        log.warn({ err, runId: run.id }, 'Automation status check failed on a run; it is checked again when its lease lapses');
        result = 'error';
      }
      summary[result] += 1;
      if (result !== 'fenced') emit(() => trackActionRunStatusCheck(result as ActionRunStatusCheckResult));
    });
    if (runs.length > 0) log.info(summary, 'Automation status check pass');
    return summary;
  }

  private async check(
    run: ClaimedStatusCheck,
    enabled: Map<string, Promise<boolean>>,
    keys: Map<string, Promise<OpenedIntegrationKey>>,
    flowing: Map<string, Promise<boolean>>,
    nearCap: boolean,
  ): Promise<ActionRunStatusCheckResult | 'fenced'> {
    const now = this.now();
    const sentAt = new Date(run.sent_at).getTime();
    // MV73, MV126: the ceiling, and the most looks a run is given. Nothing is asked past either (a
    // claim past the looks' bound is a check whose process died and whose lease lapsed).
    // A started automation that waited has bounds of its own (MV170).
    const tooLate = run.action_kind === 'run_automation'
      ? automationLookTooLate(run, now, sentAt)
      : now >= sentAt + STATUS_CHECK_CEILING_MS || run.checks > STATUS_CHECK_MAX_LOOKS;
    if (tooLate) return this.stopChecks(run, null);
    // MV172: an early look only makes the log sooner, so it never takes the read of another look.
    if (nearCap && run.action_kind === 'run_automation' && isEarlyLook(run, now, sentAt)) {
      return this.hold(run, { at: firstFallbackCheckAt(sentAt), waitLooks: 0 });
    }

    const account = accountOf(run);
    // MV125, MV126: the schedule this look's next wait is on. A read that fails is the full one: the
    // poll looks more, never less, when it cannot tell that events flow.
    const nextLook = async (waitingUntil: Date | null = run.waiting_until): Promise<NextLook> => {
      if (run.action_kind === 'run_automation') return nextAutomationLook(run, now, sentAt, waitingUntil);
      const flows = await eventsFlowingOnce(flowing, run, this.deps.eventsFlowing?.bind(this.deps));
      return { at: nextLookAt(run, now, sentAt, flows ? 'fallback' : 'full'), waitLooks: 0 };
    };
    const on = await askOnce(enabled, account, () => this.deps.isEnabled(run.tenant_id, run.account_id));
    if (!on) return this.hold(run, await nextLook());
    const opened = await askOnce(keys, account, () => this.deps.resolveApiKey(run.tenant_id, run.account_id));
    if (opened.kind === 'not_linked') return this.stopChecks(run, null);
    if (opened.kind !== 'key') return this.hold(run, await nextLook());
    const kind = LOOKS[run.action_kind];
    let read: LookRead;
    try {
      const answer = await withinOrThrow(kind.read(this.deps.transport, opened.apiKey, run.external_id), this.timeoutMs,
        () => new IntegrationTransportError({ code: 'timeout', message: kind.timeoutMessage, retryable: true }));
      read = kind.judge(run, answer.data, answer.requestId, this.repo, now);
    } catch (err) {
      // MagickVoice does not have it (another account's key now, or gone): stop. A started
      // automation stays "Started" (MV127).
      if (err instanceof IntegrationTransportError && err.code === 'not_found') return this.stopChecks(run, err.requestId);
      // Any other failure (a 5xx, a 429, a timeout): looked at again later, MagickVoice's request id kept (MV69).
      const requestId = err instanceof IntegrationTransportError ? err.requestId : null;
      const written = await kind.unchanged(this.repo, run, await nextLook(), requestId);
      return written ? 'error' : 'fenced';
    }
    const next = read.followed ? await nextLook(read.waitingUntil) : { at: null, waitLooks: run.wait_looks };
    if (!(await read.write(next))) return 'fenced';
    const moved = read.moved;
    if (moved !== null) emit(() => trackActionRunStatusMoved(moved));
    return moved !== null ? 'moved' : next.at === null ? 'stopped' : 'unchanged';
  }

  /**
   * A finished automation's one later look (MV170, module note 3b): its steps as they stand now, its
   * outcome and times untouched, and no look after it whatever happens. Only a process that dies in
   * it leaves it to its lease.
   */
  private async lateLook(
    run: ClaimedStatusCheck, enabled: Map<string, Promise<boolean>>, keys: Map<string, Promise<OpenedIntegrationKey>>, nearCap: boolean,
  ): Promise<ActionRunStatusCheckResult | 'fenced'> {
    let steps: IntegrationAutomationRun['steps'] = null;
    let requestId: string | null = null;
    let failed = false;
    try {
      if (!nearCap && await askOnce(enabled, accountOf(run), () => this.deps.isEnabled(run.tenant_id, run.account_id))) {
        const opened = await askOnce(keys, accountOf(run), () => this.deps.resolveApiKey(run.tenant_id, run.account_id));
        if (opened.kind === 'key') {
          const kind = LOOKS.run_automation;
          const answer = await withinOrThrow(this.deps.transport.getAutomationRun(opened.apiKey, run.external_id), this.timeoutMs,
            () => new IntegrationTransportError({ code: 'timeout', message: kind.timeoutMessage, retryable: true }));
          ({ requestId, data: { steps } } = answer);
        }
      }
    } catch (err) {
      failed = true;
      if (err instanceof IntegrationTransportError) requestId = err.requestId;
      else log.warn({ err, runId: run.id }, 'A finished automation could not be looked at again; it keeps the steps it reported');
    }
    const written = await this.repo.recordAutomationRunCheck(run.id, run.checks, {
      status: 'delivered', reason: null, detail: null, nextCheckAt: null, requestId,
      progress: { steps: storedSteps(steps), waitingUntil: null, waitLooks: run.wait_looks },
    });
    return !written ? 'fenced' : failed ? 'error' : 'stopped';
  }

  /** Nothing asked now: the run as it stands, looked at again at `next` (or not, past the ceiling or the bound). */
  private async hold(run: ClaimedStatusCheck, next: NextLook): Promise<ActionRunStatusCheckResult | 'fenced'> {
    if (!(await LOOKS[run.action_kind].unchanged(this.repo, run, next, null))) return 'fenced';
    return next.at === null ? 'stopped' : 'held';
  }

  /** The checks end here; a message still `sent` says so (MV73), a started automation stays "Started" (MV127). */
  private async stopChecks(run: ClaimedStatusCheck, requestId: string | null): Promise<'stopped' | 'fenced'> {
    return (await this.repo.recordStatusCheck(run.id, run.checks, lookedAt(run, run.status, null, requestId))) ? 'stopped' : 'fenced';
  }
}

/** Which schedule a look's next wait is on (MV126): MV73's seven looks, or the thinned fallback. */
type Schedule = 'full' | 'fallback';

/**
 * When to look at `run` again after this look (its `checks`-th) at `now`, or null: the checks stop.
 * MV126's bound first (the look that reaches {@link STATUS_CHECK_MAX_LOOKS} is the last), then the
 * schedule's own next look, each ending at the 48-hour ceiling.
 */
export function nextLookAt(run: Pick<ClaimedStatusCheck, 'checks'>, now: number, sentAt: number, schedule: Schedule): Date | null {
  if (run.checks >= STATUS_CHECK_MAX_LOOKS) return null;
  return schedule === 'fallback' ? nextFallbackCheckAt(sentAt, now) : nextCheckAt(sentAt, now);
}

/**
 * A look's write with nothing new read: the run left at `status`, looked at again at `next`. The
 * one place the MV73 rule is written: a message still `sent` whose checks end (`next` null) says its
 * delivery was not checked (`delivery_status_unchecked`); a started automation has no such line
 * (MV127: it stays "Started").
 */
function lookedAt(run: Pick<ClaimedStatusCheck, 'action_kind'>, status: TrackedRunStatus, next: Date | null, requestId: string | null): ActionRunStatusMove {
  const unchecked = next === null && status === 'sent' && run.action_kind !== 'run_automation';
  return {
    status,
    reason: unchecked ? 'delivery_status_unchecked' : null, detail: unchecked ? STATUS_UNCHECKED_DETAIL : null,
    deliveredAt: null, readAt: null, nextCheckAt: next, requestId,
  };
}

/**
 * What one look read, judged: the status it moves the run to (null: none), whether the run is still
 * followed after it, and its write given the next look (`next`, decided by the schedule).
 */
interface LookRead {
  moved: 'delivered' | 'read' | 'failed' | 'cancelled' | null;
  followed: boolean;
  /** The wait a started automation says it is at (MV170). */
  waitingUntil?: Date | null;
  write(next: NextLook): Promise<boolean>;
}

const accountOf = (run: Pick<ClaimedStatusCheck, 'tenant_id' | 'account_id'>): string => `${run.tenant_id}:${run.account_id}`;
/** Whether a claimed look is a finished automation's one later look (MV170): its only look while `delivered`. */
const isLateLook = (run: Pick<ClaimedStatusCheck, 'action_kind' | 'status'>): boolean => run.action_kind === 'run_automation' && run.status === 'delivered';

/**
 * The status check's look, by the run's action (MV70–MV74, MV127): what it reads at MagickVoice,
 * how the answer is judged, and the write when nothing new could be read. One path for both in
 * {@link ActionRunStatusCheck}; only this data differs.
 */
const LOOKS: Record<ClaimedStatusCheck['action_kind'], {
  timeoutMessage: string;
  read(transport: ActionRunStatusCheckDeps['transport'], apiKey: string, id: string): Promise<{ data: unknown; requestId: string | null }>;
  judge(run: ClaimedStatusCheck, data: unknown, requestId: string | null, repo: ActionRunStatusCheckRepo, now: number): LookRead;
  unchanged(repo: ActionRunStatusCheckRepo, run: ClaimedStatusCheck, next: NextLook, requestId: string | null): Promise<boolean>;
}> = {
  // A message (MV70–MV74): forward only (MV72); a word this build does not know, or one behind the
  // run's, moves nothing.
  whatsapp_template: {
    timeoutMessage: 'the status read took too long',
    read: (transport, apiKey, id) => transport.getMessage(apiKey, id),
    judge(run, data, requestId, repo) {
      const message = data as IntegrationMessage;
      const remote = runStatusOf(message.status);
      const target: TrackedRunStatus = remote !== null && movesForward(run.status, remote) ? remote : run.status;
      const failure = target === 'failed' ? failureReasonOf(message.failure?.code) : null;
      return {
        moved: target !== run.status ? target as 'delivered' | 'read' | 'failed' : null,
        followed: isStillTracked(target),
        write: (next) => repo.recordStatusCheck(run.id, run.checks, {
          ...lookedAt(run, target, next.at, requestId),
          ...(failure ? { reason: failure, detail: MESSAGE_FAILURE_DETAIL[failure as keyof typeof MESSAGE_FAILURE_DETAIL] } : {}),
          deliveredAt: dateOrNull(message.delivered_at),
          readAt: dateOrNull(message.read_at),
        }),
      };
    },
    unchanged: (repo, run, next, requestId) => repo.recordStatusCheck(run.id, run.checks, lookedAt(run, run.status, next.at, requestId)),
  },
  // A started automation (MV127): finished, its outcome as its `automation_run.finished` would write
  // it (MV116); queued, running or a word this build does not know, still started.
  run_automation: {
    timeoutMessage: 'the automation run read took too long',
    read: (transport, apiKey, id) => transport.getAutomationRun(apiKey, id),
    judge(run, data, requestId, repo, now) {
      const started = data as IntegrationAutomationRun;
      const steps = storedSteps(started.steps);
      if (started.status === 'succeeded' || started.status === 'failed' || started.status === 'cancelled') {
        const outcome = automationRunOutcomeOf(started.status, started.error?.code ?? null);
        return {
          moved: outcome.status, followed: false,
          write: (next) => repo.recordAutomationRunCheck(run.id, run.checks, {
            ...outcome, requestId,
            nextCheckAt: outcome.status === 'delivered' ? lateLookAt(started.steps, dateOrNull(started.finished_at), now, 'read') : null,
            progress: { steps, waitingUntil: null, waitLooks: next.waitLooks },
          }),
        };
      }
      const waitingUntil = dateOrNull(started.waiting_until);
      return { moved: null, followed: true, waitingUntil, write: (next) => stillStarted(repo, run, next, requestId, steps, waitingUntil) };
    },
    unchanged: (repo, run, next, requestId) => stillStarted(repo, run, next, requestId),
  },
};

/** A started automation still "Started", looked at again at `next` (MV127), with what it reported; not read, what it last did (MV169). */
function stillStarted(
  repo: ActionRunStatusCheckRepo, run: ClaimedStatusCheck, next: NextLook, requestId: string | null,
  steps: StoredRunStep[] | null = null, waitingUntil: Date | null = run.waiting_until,
): Promise<boolean> {
  return repo.recordAutomationRunCheck(run.id, run.checks, {
    status: 'sent', reason: null, detail: null, nextCheckAt: next.at, requestId, progress: { steps, waitingUntil, waitLooks: next.waitLooks },
  });
}
