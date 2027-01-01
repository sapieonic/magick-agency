/**
 * The primary process with media workers (`MEDIA_WORKERS > 0`, `docs/scaling.md`): what
 * `index.ts` does around its single-process start when workers are configured.
 *
 * Before `buildApp`: {@link prepareMediaPrimary} probes the Node internal the handoff
 * needs (`socket-pause.ts`; without it the server runs as one process and says so), builds
 * the {@link MediaCluster}, and installs its adapters where the single-process code looks
 * them up: the agency runtime's stations, dispatcher, reserved-agent return and reaper
 * inputs; `callCore`'s injector; the carrier webhook forwarders (VoiceLink, Plivo).
 *
 * After the bootstraps (the startup reap has run, with no worker alive, so its "every
 * non-terminal row is dead" premise holds): {@link startMediaWorkers} binds what only
 * exists then (pacing's grants and revocations, the guard host's wake and live calls,
 * the concurrency invalidations) and forks the workers.
 */
import type { ChildProcess } from 'node:child_process';
import os from 'node:os';
import { logger } from '@magick-agency/observability';
import type Redis from 'ioredis';
import type { AppContext } from '../app-context.js';
import { StationRegistry } from '../agency/station-registry.js';
import { AgentStateMachine } from '../agency/agent-state-machine.js';
import { onDialableCallerIdsInvalidated } from '../agency/campaign-dialability.js';
import { configureAgencyRuntime, getAgencyRuntime } from '../bootstrap/agency.js';
import { getVoiceEngine } from '../bootstrap/voice.js';
import { setCoreInjector } from '../api/core-dispatch.js';
import { setGossipCallbackForwarder, setGossipRestartAnnouncer, setPlivoCallbackForwarder, setTwilioCallbackForwarder, setVoicelinkWebhookForwarder } from '../api/routes/webhooks.routes.js';
import { getConcurrencyControl, setConcurrencyControl, type ConcurrencyControl } from '../seams/concurrency-control.js';
import { releaseTelephonyLease } from '../core/telephony-release.js';
import { agencyCallRepository } from '@magick-agency/db/repositories/agency-call.repository';
import { MediaCluster } from './media-cluster.js';
import type { CallLease, ReaperSnapshotBody } from './ipc-protocol.js';
import { forkServerChild } from './fork.js';
import { probeSocketReadStop } from './socket-pause.js';
import { slotFor } from './roles.js';
import { onMembershipChanged } from '../rbac/membership-changed.js';
import { getTenantAccessService } from '../tenant-access/index.js';

export interface PrepareMediaPrimaryOptions {
  /** Tests: how a media child is forked. */
  forkChild?: (slot: number) => ChildProcess;
  /** Called on a crash loop; `index.ts` passes its shutdown with exit code 1. */
  onFatal: (why: string) => void;
  readyTimeoutMs?: number;
}

/** Stop grace for media workers: inside the 45 s container grace with the primary's own stops. */
export const MEDIA_WORKER_STOP_GRACE_MS = 30_000;

/**
 * Build the media cluster and install its adapters, or null when the server must run as
 * one process (no workers configured, no Redis, or this Node lacks the internal the
 * handoff needs).
 */
export async function prepareMediaPrimary(ctx: AppContext, opts: PrepareMediaPrimaryOptions): Promise<MediaCluster | null> {
  const { config } = ctx;
  const count = config.processes.mediaWorkers;
  warnIfMoreProcessesThanCores(count, config.dialerAnalysis?.enabled ? config.dialerAnalysis.processes : 0);
  if (count === 0) return null;
  if (!(await probeSocketReadStop())) {
    logger.warn({ mediaWorkers: count, node: process.version },
      'MEDIA_WORKERS is set but this Node cannot stop a socket reading (socket-pause.ts) — running as one process');
    return null;
  }
  const redis: Redis = ctx.redis;
  const keyPrefix = config.redis.keyPrefix;
  // Only the Redis ownership key is read through this registry; it holds no sockets.
  const ownership = new StationRegistry(redis, keyPrefix, 'primary-reader');
  const agents = new AgentStateMachine(redis, keyPrefix);
  let latest: ReaperSnapshotBody = { activeAttemptIds: [], unrecordedEnds: [], manualActiveIds: [], activeCallIds: [], leases: [] };

  const cluster: MediaCluster = new MediaCluster({
    count,
    fork: opts.forkChild ?? ((slot) => forkServerChild({ role: 'media', slot, heapMb: config.processes.mediaWorkerHeapMb })),
    readOwner: (sessionId) => ownership.ownerOf(sessionId),
    setAgentOffline: async (sessionId) => { await agents.set(sessionId, 'offline'); },
    onWorkerExit: (slot, last, held) => reapSlot(cluster, slot, last, held),
    crashLoop: {
      max: config.processes.crashLoopMax,
      onCrashLoop: (slot) => opts.onFatal(`media worker ${slot} crash loop`),
    },
    ...(opts.readyTimeoutMs !== undefined ? { readyTimeoutMs: opts.readyTimeoutMs } : {}),
    snapshotRefreshMs: config.processes.mediaSnapshotRefreshMs,
    maxDialsInFlight: config.concurrency.maxConcurrentCalls,
  });

  configureAgencyRuntime({
    // The workers dial; each counts its own agents' refusals (`carrier-refusal-breaker.ts`).
    refusalCountShared: true,
    pacingStations: cluster.directory,
    // Agent station (BE-11): the workers' station detaches, for the floor and the alerts read.
    stationDisconnects: cluster.directory,
    dispatcher: cluster.dispatcher,
    reservedReturn: cluster.reservedReturn,
    reaper: {
      beforeSweep: async () => {
        const fresh = await cluster.freshSnapshots();
        if (!fresh) return false;
        latest = fresh;
        return true;
      },
      activeAttemptIds: () => latest.activeAttemptIds,
      ownerOf: (sessionId) => cluster.directory.ownerOf(sessionId),
      unrecordedEnds: { entries: () => latest.unrecordedEnds, forget: (ids) => cluster.forgetUnrecorded(ids) },
      manual: { activeIds: () => latest.manualActiveIds, onClosed: (rows) => cluster.manualCallsClosed(rows) },
    },
    // The workers' listen rows are theirs: the dead processes' close keeps them (LS22 r).
    listenLiveReplicaIds: () => cluster.directory.liveReplicaIds(),
  });
  setCoreInjector(cluster.coreInjector);
  setVoicelinkWebhookForwarder(cluster.webhookForwarder);
  setPlivoCallbackForwarder(cluster.plivoCallbackForwarder);
  setTwilioCallbackForwarder(cluster.twilioCallbackForwarder);
  setGossipCallbackForwarder(cluster.gossipCallbackForwarder);
  setGossipRestartAnnouncer(cluster.announceGossipRestart);
  return cluster;
}

/**
 * Not refused (the config does not depend on the host), but said once at boot: more
 * processes than cores share the cores, and a media worker that waits for a core delays
 * its calls' audio (`docs/operations.md`, "Sizing the media workers").
 */
export function warnIfMoreProcessesThanCores(
  mediaWorkers: number,
  analysisWorkers: number,
  cores: number = os.availableParallelism(),
  warn: (fields: Record<string, number>, msg: string) => void = (f, m) => logger.warn(f, m),
): boolean {
  if (mediaWorkers + analysisWorkers === 0) return false;
  const processes = 1 + mediaWorkers + analysisWorkers;
  if (processes <= cores) return false;
  warn({ cores, processes, mediaWorkers, analysisWorkers, primary: 1 },
    'More server processes than CPU cores: they will share cores (MEDIA_WORKERS + ANALYSIS_WORKERS + the primary)');
  return true;
}

/**
 * Relay this process's dialable caller-ID invalidations (`invalidateDialableCallerIds`, PL13)
 * to every media worker, whose dials read their own cache. Returns the unsubscribe.
 */
export function relayDialableInvalidations(cluster: Pick<MediaCluster, 'invalidateDialableCallerIds'>): () => void {
  return onDialableCallerIdsInvalidated(() => cluster.invalidateDialableCallerIds());
}

/** After the bootstraps: bind what exists only now, then fork the workers and wait for them. */
export async function startMediaWorkers(cluster: MediaCluster): Promise<() => Promise<void>> {
  const runtime = getAgencyRuntime();
  const voice = getVoiceEngine();
  if (!runtime || !voice) throw new Error('media workers need the agency runtime and the voice engine started first');
  cluster.bind({
    grantFor: (campaignId) => runtime.pacing.leadershipGrant(campaignId),
    wakeSelfHeal: () => voice.guardHost.wakeSelfHeal(),
  });
  const offRevoke = runtime.pacing.onAuthorisationRevoked((campaignId, upTo) => cluster.revoke(campaignId, upTo));
  // The stale-call sweep must never fail a call a worker is bridging; B13: the self-heal
  // poll stays armed while any worker holds a call.
  voice.guardHost.registerWebrtcActiveIdsProvider(() => [...voice.bridge.getActiveCallIds(), ...cluster.activeCallIds()]);
  // A super-admin limit change drops every worker's cached limit too.
  const inner = getConcurrencyControl();
  const broadcasting: ConcurrencyControl = {
    async invalidateAccountLimit(tenantId, accountId) {
      try { await inner.invalidateAccountLimit(tenantId, accountId); } finally { cluster.invalidateLimits(tenantId, accountId); }
    },
    async invalidateProviderLimits(tenantId, accountId) {
      try { await inner.invalidateProviderLimits(tenantId, accountId); } finally { cluster.invalidateLimits(tenantId, accountId); }
    },
    getAccountProviderCounts: (tenantId, accountId) => inner.getAccountProviderCounts(tenantId, accountId),
    getProviderCount: (tenantId, accountId, provider) => inner.getProviderCount(tenantId, accountId, provider),
    getAccountCount: (tenantId, accountId) => inner.getAccountCount(tenantId, accountId),
    getDistributedAccountCount: (tenantId, accountId) => inner.getDistributedAccountCount(tenantId, accountId),
    async invalidateCredentialLimit(credentialId) {
      try { await inner.invalidateCredentialLimit(credentialId); } finally { cluster.invalidateCredentialLimit(credentialId); }
    },
    getCredentialCounts: (credentialIds) => inner.getCredentialCounts(credentialIds),
  };
  setConcurrencyControl(broadcasting);
  // A number change made here (the super-admin routes) clears every worker's dialable caller-ID cache.
  const offDialable = relayDialableInvalidations(cluster);
  // A membership change re-checks the supervisor's listens in every worker (LS10).
  const offListen = onMembershipChanged((tenantId, userId, change) => cluster.revokeListens(tenantId, userId, change));
  // A tenant's access change made here (the super-admin routes, or this process's reload) is
  // applied in every worker at once (docs/tenant-access.md TA15). Workers never broadcast.
  const offTenantAccess = getTenantAccessService().onChange((tenantId, state) => cluster.broadcastTenantAccess(tenantId, state));

  await cluster.start();
  logger.info({ mediaWorkers: cluster.count }, 'Media worker processes started');

  return async () => {
    // Pacing first (no dial is prepared or sent once it has halted), then the workers
    // drain beside the completion-notice drain: the order of one process, overlapped so
    // the 45 s grace holds (docs/scaling.md §6.4).
    await runtime.pacing.halt();
    await Promise.all([
      runtime.pacing.drainNotices(),
      cluster.stop(MEDIA_WORKER_STOP_GRACE_MS),
    ]);
    offRevoke();
    offDialable();
    offListen();
    offTenantAccess();
    if (getConcurrencyControl() === broadcasting) setConcurrencyControl(inner);
  };
}

/**
 * A media worker exited: close what it owned before the slot is re-forked
 * (`docs/scaling.md` §6.1). Its process is dead, so every non-terminal attempt and
 * soft-phone call of a session in its slot is dead by definition (the startup reap's
 * rule, narrowed to one slot), and nothing new can be owned by the slot until this ends.
 */
export async function reapSlot(
  cluster: MediaCluster,
  slot: number,
  last: ReaperSnapshotBody | null,
  held: readonly CallLease[] = last?.leases ?? [],
): Promise<void> {
  const runtime = getAgencyRuntime();
  const voice = getVoiceEngine();
  const isDead = (sessionId: string): boolean => slotFor(sessionId, cluster.count) === slot;
  // Capacity back now, not when the 330 s locks lapse: exactly the slots the worker held,
  // from its `call.lease` deltas (a call admitted a moment before the crash included).
  if (voice) {
    for (const lease of held) {
      await releaseTelephonyLease(voice.guardHost, {
        concurrencyKey: lease.concurrencyKey, tenantId: lease.tenantId, accountId: lease.accountId,
        provider: lease.provider, source: 'webrtc', callId: lease.callId,
        ...(lease.credentialId ? { credentialId: lease.credentialId } : {}),
      }).catch(() => 'failure');
    }
  }
  if (runtime) {
    const report = await runtime.reaper.reapSessions(isDead)
      .catch((err) => { logger.error({ err, slot }, 'Slot reap failed'); return null; });
    // Their call rows: what the worker last reported live, and the calls of the attempts
    // the reap just ended (a call placed after that report included).
    const callIds = [...new Set([...(last?.activeCallIds ?? []), ...(report?.callIds ?? [])])];
    if (callIds.length > 0) {
      await agencyCallRepository.failActiveByIds(callIds, 'worker_exited')
        .catch((err) => logger.error({ err, slot }, 'Could not fail the dead media worker\'s call rows'));
    }
    logger.warn({ slot, report, slotsReleased: held.length, callRowsFailed: callIds.length },
      'Reaped a dead media worker\'s calls, attempts and agents');
    // Its listens (docs/listening.md §4): every open row of a process not alive now closes
    // `server_restarted` (the dead worker's incarnation is no longer among the live ones). A
    // close that fails is run again by the primary's next re-check tick (LS22 r).
    const listens = await runtime.listenRows.closeDeadProcesses();
    if (listens) logger.warn({ slot, closed: listens }, 'Closed a dead media worker\'s listen sessions');
  }
  voice?.guardHost.wakeSelfHeal();
}
