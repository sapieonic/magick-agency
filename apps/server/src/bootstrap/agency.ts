import type Redis from 'ioredis';
import { logger } from '@magick-agency/observability';
import type { AppContext } from '../app-context.js';
import { AgencyRuntime, type AgencyRuntimeOptions } from '../agency/runtime.js';
import { ensureVoiceEngine } from './voice.js';
import { agencyIngestJobRepository } from '../agency/agency-ingest-job.repository.js';
import { startAgencyIngestReaper } from '../agency/agency-ingest.service.js';
import { getConcurrencyControl, setConcurrencyControl } from '../seams/concurrency-control.js';
import { withPacingInvalidation } from '../agency/pacing/limit-invalidation.js';
import { startInsightsRollupJob } from '../agency/insights-rollup-job.js';
import { startReportPipeline, type ReportPipeline } from '../agency/reports/pipeline.js';
import { startInboundCalls } from '../agency/inbound/start.js';
import { DncRegistry } from '../agency/dnc-registry.js';
import { FLAGS, getFeatureFlagService } from '../feature-flags/index.js';
import { AWAY_RING_RECONCILE_MS } from '../agency/away-ring.js';
import { IdleSessionSweep } from '../agency/idle-session-sweep.js';
import { onMembershipChanged } from '../rbac/membership-changed.js';
import { StationSeatGuard } from '../agency/station-seat-guard.js';
import { ActionRunWorker, deadlineAboveBudgetMs, type ActionRunWorkerDeps } from '../agency/integrations/action-run-worker.js';
import { ActionRunStatusCheck } from '../agency/integrations/action-run-status-check.js';
import { IntegrationEventSweep } from '../agency/integrations/integration-event-sweep.js';
import { campaignTransitionHook } from '../agency/integrations/transition-hook.js';
import { setCampaignTransitionHook } from '../db/repositories/agency/campaign.repository.js';
import { setTenantHoldHook } from '../tenant-access/index.js';
import { pauseCampaignsForAccountHold } from '../agency/account-hold-pause.js';
import { ensureTenantAccessStationRelay } from '../agency/station-registry.js';

/**
 * The agency background work, and the agency runtime's process-wide singleton.
 *
 * Ordering:
 *   - the runtime (`new AgencyRuntime(bridge, redis, keyPrefix)`) exists before the routes,
 *     so `agencyRoutes(a, agencyRuntime)` can close over it;
 *   - `await agencyRuntime.start()` — the startup reaper runs BEFORE the pacing supervisor
 *     (`AgencyRuntime.start` does the ordering itself);
 *   - `agencyRuntime.stop()` on shutdown, BEFORE the bridge's graceful shutdown (stops run
 *     in reverse start order, and voice starts before agency).
 *
 * Like the voice engine (`bootstrap/voice.ts`), the runtime is created on first use by
 * {@link ensureAgencyRuntime}: `agencyPlugin` registers the station socket before
 * `startAgency` runs (`buildApp` then the bootstraps) and needs the runtime to hand it.
 * The bridge comes from {@link ensureVoiceEngine} — the same instance the voice plugin and
 * `startVoice` use.
 *
 * Also the agency ingest reaper: the immediate boot-time `reapStaleJobs()` plus the
 * periodic `startAgencyIngestReaper()`, whose handle is kept and cleared on shutdown; and
 * the insights rollup job (`agency/insights-rollup-job.ts`, migration 0012), started after
 * the runtime (the startup reap settles attempts first, and those writes mark their buckets)
 * and stopped first; and the report pipeline (`agency/reports/pipeline.ts`: the assembler and the
 * reports tick, docs/reports.md RP10), started last. Its stop is bounded as a whole (20 s) and
 * overlaps the completion-notice drain wherever that runs: with media workers the shutdown plan
 * runs it among the concurrent drains ({@link getReportPipeline}, `index.ts`); in one process this
 * stop runs it beside the rollup job's and the runtime's (idempotent: the same promise). Both report loops start whatever the `agency_reports_enabled` flag says: the flag
 * gates requests.
 *
 * Also the automation rules' outbox worker (`agency/integrations/action-run-worker.ts`, MV36), its
 * runs' status check (`action-run-status-check.ts`, MV74, MV126) and the events sweep
 * (`integration-event-sweep.ts`, MV120), started once their injections are configured
 * ({@link configureAutomationWorker}) and stopped with the sweeps.
 */

let runtime: AgencyRuntime | null = null;
let runtimeOptions: AgencyRuntimeOptions = {};

/**
 * How the runtime is assembled, set before it is first built: the primary of a
 * multi-process server installs its media-worker adapters here (`cluster/primary.ts`).
 * Unset (one process): the runtime is built as it always was.
 */
export function configureAgencyRuntime(options: AgencyRuntimeOptions): void {
  if (runtime) throw new Error('configureAgencyRuntime must run before the agency runtime is built');
  runtimeOptions = options;
}
/**
 * The automation worker's injections (`docs/integrations.md` §8, MV36): the IntegrationTransport,
 * the account's key and the tenant's gate. Unset, {@link startAgency} does not start the worker.
 *
 * `index.ts` sets them from `defaultAutomationWorkerDeps()` (`agency/integrations/index.ts`) before
 * `startAgency` runs, on the process that runs `startAgency` only (the primary, or the one process):
 * the configured transport, the link table's unsealed key for the run's tenant and account, and the
 * `agency_automations_enabled` flag for that tenant and account. The outcome-save hooks enqueue the
 * runs (MV42–MV48); the worker sends them and the status check follows what MagickVoice accepted.
 */
let automationWorkerDeps: ActionRunWorkerDeps | null = null;

/** Set the automation worker's injections (above); `null` leaves it unstarted. */
export function configureAutomationWorker(deps: ActionRunWorkerDeps | null): void {
  automationWorkerDeps = deps;
}

/**
 * The automation worker {@link startAgency} starts when it has its injections, its first pass now
 * (runs left due by a restart go out), then every few seconds. Returns its stop.
 */
export function startAutomationWorker(
  deps: ActionRunWorkerDeps | null,
  budgets: { sendTimeoutMs: number; readTimeoutMs: number } | null = null,
  automations: { statusFirstCheckSeconds: number; eventsSweepSeconds?: number; eventsPageSize?: number; eventsMaxPages?: number } | null = null,
): () => Promise<void> {
  if (!deps) {
    logger.info('Automation worker not started: no IntegrationTransport is configured');
    return async () => {};
  }
  // MV84: each deadline sits above the transport's own budget for that call, so the transport answers first.
  // MV164: one worker for the WhatsApp messages, one for the automation starts, so neither waits for the other.
  const workers = (['whatsapp_template', 'run_automation'] as const).map((actionKind) => new ActionRunWorker(deps, {
    actionKind,
    ...(budgets ? { sendTimeoutMs: deadlineAboveBudgetMs(budgets.sendTimeoutMs) } : {}),
    // MV99: the status check's first look after a send, from the agency block's `automations` keys.
    ...(automations ? { statusFirstCheckS: automations.statusFirstCheckSeconds } : {}),
    // MV98's limit is not passed: the worker reads the key the send's judge reads (one source).
  }));
  for (const worker of workers) {
    void worker.tick();
    worker.start();
  }
  const stopWorkers = () => Promise.all(workers.map((worker) => worker.stop()));
  // MV74: the messages' status check, beside the worker with its injections (the port, the key, the
  // gate), so in the primary only. Its first pass waits for its interval: nothing it reads is urgent.
  const statusCheck = new ActionRunStatusCheck(
    { transport: deps.transport, resolveApiKey: deps.resolveApiKey, isEnabled: deps.isEnabled,
      ...(deps.eventsFlowing ? { eventsFlowing: deps.eventsFlowing } : {}) },
    budgets ? { timeoutMs: deadlineAboveBudgetMs(budgets.readTimeoutMs) } : {},
  );
  statusCheck.start();
  // MV120: the events sweep, the safety net under the webhook receiver, beside them with the same
  // injections (the port, the key, the gate), so in the primary only. Its first pass waits for its
  // interval. `eventsSweepSeconds` 0 is off (MV128): not started (the e2e stack, MV129).
  if (automations?.eventsSweepSeconds === 0) {
    logger.info('Events sweep not started: AGENCY_AUTOMATION_EVENTS_SWEEP_SECONDS is 0');
    return async () => {
      await Promise.all([stopWorkers(), statusCheck.stop()]);
    };
  }
  const eventSweep = new IntegrationEventSweep(
    { transport: deps.transport, resolveApiKey: deps.resolveApiKey, isEnabled: deps.isEnabled },
    {
      ...(budgets ? { timeoutMs: deadlineAboveBudgetMs(budgets.readTimeoutMs) } : {}),
      ...(automations?.eventsSweepSeconds ? { intervalS: automations.eventsSweepSeconds } : {}),
      ...(automations?.eventsPageSize ? { pageSize: automations.eventsPageSize } : {}),
      ...(automations?.eventsMaxPages ? { maxPages: automations.eventsMaxPages } : {}),
    },
  );
  eventSweep.start();
  return async () => {
    await Promise.all([stopWorkers(), statusCheck.stop(), eventSweep.stop()]);
  };
}

/** The stop {@link startAgency} returned while it has not yet run; null otherwise. */
let activeStop: (() => Promise<void>) | null = null;
/** The report pipeline {@link startAgency} started, until its stop has run. */
let activeReports: ReportPipeline | null = null;

/**
 * The report pipeline, or null before `startAgency` and after its stop. The shutdown plan drains
 * it with the other drains (`index.ts`), so its bounded wait overlaps theirs.
 */
export function getReportPipeline(): ReportPipeline | null {
  return activeReports;
}

export function ensureAgencyRuntime(redis: Redis | null, keyPrefix: string): AgencyRuntime {
  if (runtime) return runtime;
  const { bridge } = ensureVoiceEngine(redis);
  runtime = new AgencyRuntime(bridge, redis, keyPrefix, runtimeOptions);
  return runtime;
}

/** The agency runtime, or null before `ensureAgencyRuntime` / `startAgency`. The agency routes read it. */
export function getAgencyRuntime(): AgencyRuntime | null {
  return runtime;
}

/**
 * Tests only. Stops a runtime `startAgency` started and nobody stopped (its timers — the
 * pacing supervisor and ticks, the reaper, the ingest reaper — would otherwise outlive
 * the singleton and fire into the next file's torn-down pool), then forgets it.
 */
export async function resetAgencyRuntimeForTests(): Promise<void> {
  if (activeStop) await activeStop();
  runtime = null;
  runtimeOptions = {};
  automationWorkerDeps = null;
}

/**
 * Returns a stop function the process awaits on shutdown.
 */
export async function startAgency(ctx: AppContext): Promise<() => Promise<void>> {
  const agencyRuntime = ensureAgencyRuntime(ctx.redis, ctx.config.redis.keyPrefix);
  // The campaign triggers (MV130): every status change that reaches paused, stopped or completed
  // asks this hook, registered before anything can change a campaign's status.
  setCampaignTransitionHook(campaignTransitionHook);
  // Tenant access (docs/tenant-access.md TA7): putting an account on hold pauses the tenant's
  // running campaigns through this hook (the service in `bootstrap/platform.ts` is built before
  // this runs; it calls the hook only on active → on hold). The stop clears it.
  setTenantHoldHook(pauseCampaignsForAccountHold);
  // TA14: every change of a tenant's access reaches its stations in this process as the
  // `tenant_access` frame (a media worker's stations register it at attach).
  ensureTenantAccessStationRelay(agencyRuntime.stations);

  // Fail every agency ingest actually orphaned by a restart,
  // BEFORE accepting new ones — plus keep sweeping for the same thing periodically. The
  // two are complementary: the boot reap catches jobs orphaned by a PRIOR outage, the
  // interval catches jobs orphaned AFTER this process booted. Non-fatal: a reaper that
  // cannot run is not a reason to refuse to boot.
  let agencyIngestReapInterval: ReturnType<typeof setInterval> | null = null;
  try {
    const reaped = await agencyIngestJobRepository.reapStaleJobs();
    if (reaped > 0) logger.warn({ reaped }, 'Failed agency ingest jobs orphaned by a restart');
  } catch (err) {
    logger.error({ err }, 'Could not reap stale agency ingest jobs');
  }
  agencyIngestReapInterval = startAgencyIngestReaper();

  // A concurrency-limit write invalidates the pacing engine's cached limit as well as
  // the guards' (`agency/pacing/limit-invalidation.ts`). Voice starts first and has
  // registered the seam's implementation; this wraps it, and the stop unwraps it.
  const undecorated = getConcurrencyControl();
  const decorated = withPacingInvalidation(undecorated);
  setConcurrencyControl(decorated);

  // The startup reaper runs BEFORE the pacing supervisor. A crash leaves attempts non-terminal and contacts `in_flight`, and those count
  // against the tick's occupancy — a supervisor started first would compute a fabricated
  // occupancy from dead rows and quietly dial nothing forever.
  await agencyRuntime.start();
  // Live call listening (LS10): a membership change (a seat added, a role changed, a member
  // removed) re-checks the supervisor's listens in this process's registry now, failing closed on a
  // revocation, not on a seat added (LS22 w); with media workers it holds none (the primary's relay
  // to the workers is registered by `startMediaWorkers`).
  const offListenRevocation = onMembershipChanged((tenantId, userId, change) => agencyRuntime.listen.revokeUser(tenantId, userId, change));
  // SEC29: a member removed (or narrowed off the account their session is on) stops working there:
  // their station here ends once nothing is in flight; a station no process holds is ended here
  // (OS7's rule). With media workers the primary holds none: each worker ends its own, told
  // through the same `listen.revoke` relay (`media-child.ts`).
  agencyRuntime.seats = new StationSeatGuard(agencyRuntime, { endDetached: true });
  const offSeatRevocation = onMembershipChanged((tenantId, userId, change) =>
    change === 'revoked' ? agencyRuntime.seats?.recheckUser(tenantId, userId) : undefined);

  // Inbound calls (docs/inbound.md): the startup sweep ends calls a restart left open, then
  // the router takes the inbound answer and hangup webhooks (`seams/inbound-call-router.ts`).
  // Not gated on `agency_inbound_enabled`: a call on a linked number is always answered (§8.1).
  // P2 (docs/inbound.md §2): the connector puts waiting callers through to agents, gated on the
  // account's `agency_inbound_enabled` and on one process (IB8); the outcome-lapse sweep with it.
  const inbound = await startInboundCalls({
    bridge: ensureVoiceEngine(ctx.redis).bridge,
    dnc: new DncRegistry(),
    connect: {
      runtime: agencyRuntime,
      enabled: (tenantId, accountId) => getFeatureFlagService().isEnabled(FLAGS.agency_inbound_enabled, { tenantId, accountId }),
      mediaWorkers: ctx.config.processes.mediaWorkers,
    },
  });

  // Mode B (IQ67, N1): the away-ring reconcile, at boot (after the startup reaper's `markAllOffline`
  // and the inbound startup sweep: it restores the mirror of every session still on `away_ring`,
  // re-seeds a key that lapsed, and ends an absence past its age, the flags or its device) and then
  // every minute. Non-fatal: a pass that fails is logged and the next one tries again.
  agencyRuntime.awayRing.configure({ maxAgeMs: ctx.config.agency.awayRingMaxMs });
  await agencyRuntime.awayRing.reconcile().catch((err: unknown) =>
    logger.warn({ err }, 'Away-ring reconcile at boot failed — the next pass will retry'));
  agencyRuntime.awayRing.startReconcile(AWAY_RING_RECONCILE_MS);

  // Floor assist (LF4): the Need help expiry sweep, here in the primary only (once per deployment).
  // Every read already treats an expired request as cleared; the sweep sends `help_cleared` and
  // writes the audit row. A pass now catches what expired while the server was down.
  void agencyRuntime.floorAssist.sweep();
  agencyRuntime.floorAssist.startSweep();

  // OS9: a session forgotten offline (no station, nothing in flight) is ended as Leave ends it, here
  // in the primary only, as OS7 runs. On its timer only: nothing about a forgotten session is
  // urgent, and a session the startup reaper just moved to `offline` is dated to the reap, so the
  // restart itself never makes one look idle.
  const idleSessions = new IdleSessionSweep(agencyRuntime);
  idleSessions.start();

  // The automation rules' outbox (MV36): claims due runs and sends them through the
  // IntegrationTransport, here in the primary only (once per deployment), as the sweeps above run.
  // The claim is SKIP LOCKED, so a second sender would take other rows, never the same one.
  const stopAutomationWorker = startAutomationWorker(automationWorkerDeps, ctx.config.agency.magickvoice, ctx.config.agency.automations);

  // Main process only (this bootstrap never runs in a worker), so once per deployment.
  const insightsRollup = startInsightsRollupJob(ctx.config.agency.insightsRollup);
  // Main process only, like the rollup job: one assembler and one tick per deployment.
  const reports = startReportPipeline(ctx.config);
  activeReports = reports;

  const stop = async (): Promise<void> => {
    if (activeStop === stop) activeStop = null;
    setTenantHoldHook(null);
    offListenRevocation();
    offSeatRevocation();
    if (agencyIngestReapInterval) clearInterval(agencyIngestReapInterval);
    // Mode B: no new reconcile pass from here (its timer stops before any await).
    const awayRingStopped = agencyRuntime.awayRing.stop();
    // Floor assist: no new expiry pass from here; the one in flight finishes before the runtime stops.
    const helpSweepStopped = agencyRuntime.floorAssist.stopSweep();
    // OS9: no new idle-session pass from here; the one in flight finishes before the runtime stops.
    const idleSweepStopped = idleSessions.stop();
    // The automation worker: no new pass from here; the sends in flight finish (each is bounded).
    const automationStopped = stopAutomationWorker();
    // First, synchronously: an arriving call now hears the fallback message rather than reaching
    // a stopping runtime. Its calls still held are then ended and settled (bounded) while the
    // runtime and the database are still up, before the runtime stops below.
    const inboundStopped = inbound.stop();
    // The report pipeline stops beside the rest (it needs none of it), so its bounded wait
    // overlaps the runtime's completion-notice drain, which in one process runs in
    // `agencyRuntime.stop()`. With media workers it already stopped as a shutdown drain
    // (`index.ts`), and this is the same, settled promise.
    const reportsStopped = reports.stop();
    const rest = (async () => {
      await inboundStopped;
      // The reconcile pass in flight, then every `ring_off` still in flight (the connector's stop
      // above may have ended absences), while the push sender and the pool are still up.
      await awayRingStopped;
      await agencyRuntime.awayRing.drain();
      await helpSweepStopped;
      await idleSweepStopped;
      await automationStopped;
      // The batch in flight commits or rolls back; marks left over are the next boot's.
      await insightsRollup.stop();
      // Stops pacing first, then the reaper, sweeps, dialer and wrap-up timers. Agents
      // are NOT returned to the pool: they rehydrate into `break`.
      await agencyRuntime.stop();
    })();
    await Promise.all([reportsStopped, rest]);
    if (activeReports === reports) activeReports = null;
    if (getConcurrencyControl() === decorated) setConcurrencyControl(undecorated);
  };
  activeStop = stop;
  return stop;
}
