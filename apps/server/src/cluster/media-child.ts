/**
 * A media worker (`MA_PROCESS_ROLE=media`, `docs/scaling.md` §1): a dialer-runtime shard.
 * It holds the station sockets of the sessions `slotFor` gives its slot, their in-process
 * runtime state (live attempts, wrap-up, breaks, the soft phone's live call) and both legs
 * of their calls, and relays every audio frame of those calls itself. Nothing per frame
 * crosses IPC.
 *
 * What it does NOT run (the primary does, once for the host): pacing, the reaper and its
 * sweeps, the guard self-heal, the abandonment and live-concurrency refreshes, audit
 * partitions, retention, the clip cache sweep, the credential shred, the analysis slots.
 *
 * Its IPC surface (`ipc-protocol.ts`): it serves `dial.execute`, `core.inject`,
 * `carrier.webhook`, `carrier.plivo_callback`, `carrier.twilio_callback`,
 * `carrier.gossip_callback`, `agent.return_reserved`, `reaper.snapshot`,
 * `softphone.closed_by_sweep`, `health.ping` and `shutdown`, applies `pacing.revoke`, `station.broadcast`, `station.send`,
 * `concurrency.invalidate`, `concurrency.invalidate_credential`, `dialable.invalidate`, `gossip.edge_restarted`, `reaper.forget_unrecorded`, `listen.revoke` and
 * `tenant_access.changed` (applied to this process's `TenantAccessService`, docs/tenant-access.md TA15), and tells the primary
 * `ready`, `station.attached` / `.detached` / `.ended` / `.snapshot`, `pacing.invalidate`,
 * `cache.invalidate`, `voice.wake_self_heal`, `analysis.wake` and `listen.revoke` (a supersede).
 */
import type net from 'node:net';
import type { FastifyInstance } from 'fastify';
import { createChildLogger } from '@magick-agency/observability';
import type { AgencyRuntime } from '../agency/runtime.js';
import { StationSeatGuard } from '../agency/station-seat-guard.js';
import type { WebRtcBridgeManager } from '../core/webrtc-bridge-manager.js';
import type { TelephonyGuardHost } from '../core/telephony-guard-host.js';
import { setPacingInvalidationBus, type PacingInvalidationBus } from '../agency/pacing/invalidation-bus.js';
import { clearDialableCallerIdCache } from '../agency/campaign-dialability.js';
import { setCacheInvalidationForwarder } from '../cache/cache-invalidation.js';
import { queuedBreakReleaseOf, returnReservedAgent } from '../agency/reserved-agent.js';
import { injectLocal, type CoreInjectArgs } from '../api/core-dispatch.js';
import { handleVoicelinkStatusWebhook } from '../api/routes/webhooks.routes.js';
import { handlePlivoCallback } from '../api/routes/webhooks/plivo.js';
import { handleTwilioCallback } from '../api/routes/webhooks/twilio.js';
import { handleGossipCallback } from '../api/routes/webhooks/gossip.js';
import { GOSSIP_PROVIDER } from '../telephony/gossip/gossip-edge.js';
import { setGossipSync } from '../telephony/gossip/gossip-sync-seam.js';
import type { IpcChannel } from './ipc-channel.js';
import type { HealthBody } from './ipc-protocol.js';
import { DialGrants } from './ipc-dial-dispatcher.js';
import { adoptUpgrade } from './ws-adopt.js';
import { createLoopSampler } from './loop-sampler.js';
import { supersedeTargets } from '../agency/listen/listen-revocation.js';
import { getTenantAccessService, peekTenantAccessService } from '../tenant-access/index.js';

const log = createChildLogger({ component: 'media-child' });

export interface MediaChildDeps {
  slot: number;
  channel: IpcChannel;
  runtime: AgencyRuntime;
  bridge: WebRtcBridgeManager;
  guardHost: TelephonyGuardHost;
  /** The worker's Fastify instance (`worker-app.ts`): handed-off upgrades are adopted on its server. */
  app: FastifyInstance;
  /** This worker's internal handler instance (`buildCoreHandlers`), for forwarded `core.inject`. */
  core: FastifyInstance;
}

export interface MediaChild {
  /** Close the sockets, stop the shard's timers, end live calls. Idempotent. */
  shutdown(): Promise<void>;
  health(): HealthBody;
}

/**
 * The pacing invalidation bus in a worker: every event this process publishes (an agent
 * entering `available`, a station attaching, a call ending) goes to the primary, where the
 * one pacing engine is. Nothing subscribes here.
 */
export class IpcPacingInvalidationBus implements PacingInvalidationBus {
  constructor(private readonly channel: IpcChannel) {}
  publish(event: Parameters<PacingInvalidationBus['publish']>[0]): void {
    this.channel.emit('pacing.invalidate', event);
  }
  subscribe(): () => void {
    return () => {};
  }
}

export function installIpcPacingBus(channel: IpcChannel): void {
  setPacingInvalidationBus(new IpcPacingInvalidationBus(channel));
}

/**
 * A worker's cache invalidations (`cache/cache-invalidation.ts`) go to the primary as well, where
 * the caches they name live (a force-available served here drops the primary's shared stats read).
 */
export function installIpcCacheInvalidation(channel: IpcChannel): void {
  setCacheInvalidationForwarder((event) => { channel.emit('cache.invalidate', event); });
}

/**
 * A dial in a worker that finds the GosSIP edge without our trunks asks the primary, where the
 * trunk sync runs, to push them (docs/gossip.md GS8). Callbacks reach the sync in the primary.
 */
export function installIpcGossipSync(channel: IpcChannel): void {
  setGossipSync({
    handleCallback: () => false,
    requestSync: (reason) => { channel.emit('gossip.request_sync', { reason: reason.slice(0, 128) }); },
  });
}

export function startMediaChild(deps: MediaChildDeps): MediaChild {
  const { slot, channel, runtime, bridge, guardHost, app, core } = deps;
  const grants = new DialGrants();
  let draining = false;
  let shuttingDown: Promise<void> | null = null;
  // Its own window timer, read (never reset) by `health.ping`; stopped when shutdown ends.
  const loop = createLoopSampler();

  // ── Upgrades handed over by the primary ──────────────────────────────────
  channel.onHandoff((msg, socket) => {
    if (draining) {
      (socket as net.Socket).destroy();
      return;
    }
    adoptUpgrade(app.server, msg, socket as net.Socket);
  });

  // ── Stations: tell the primary where they are ────────────────────────────
  runtime.stations.onAttached(({ sessionId, campaignId, tenantId, accountId, caps }) => {
    channel.emit('station.attached', { sessionId, campaignId, tenantId, accountId, caps: [...caps], replicaId: runtime.replicaId });
  });
  runtime.stations.onDetached((sessionId) => {
    channel.emit('station.detached', { sessionId });
  });
  // Agent station (BE-11): a session that ended here; the primary forgets when its station went.
  runtime.stations.onSessionEnded((sessionId) => {
    channel.emit('station.ended', { sessionId });
  });
  const snapshot = (): void => {
    channel.emit('station.snapshot', {
      replicaId: runtime.replicaId,
      sessions: runtime.stations.all().map((e) => ({
        sessionId: e.sessionId, campaignId: e.campaignId, tenantId: e.tenantId, accountId: e.accountId, caps: [...e.caps],
      })),
    });
  };
  channel.onEvent('station.broadcast', ({ campaignId, frame }) => {
    runtime.stations.broadcast(campaignId, frame);
  });
  channel.onEvent('station.send', ({ sessionId, frame }) => {
    runtime.stations.send(sessionId, frame);
  });

  // ── Telephony slots: every take and give-back, as it happens ──────────────
  bridge.observeLeases((change) => { channel.emit('call.lease', change); });

  // ── Dials ────────────────────────────────────────────────────────────────
  channel.onEvent('pacing.revoke', ({ campaignId, upTo }) => grants.revoke(campaignId, upTo));
  channel.handle('dial.execute', async ({ cmd, grant }) => {
    if (cmd.ownerReplica !== runtime.replicaId) {
      // As `LocalDialDispatcher`: loud, because dialing anyway would produce an abandoned call.
      log.error({ attemptId: cmd.attemptId, owner: cmd.ownerReplica, self: runtime.replicaId }, 'Dial command for an agent owned by another replica — refusing');
      throw new Error(`Dial for non-owned agent session ${cmd.sessionId}`);
    }
    await runtime.dialer.executeDial(cmd, { stillAuthorised: grants.checker(cmd.campaignId, grant) });
    return {};
  });
  channel.handle('agent.return_reserved', async ({ sessionId }) => {
    // The single-process `returnReserved`, run where the queued break lives.
    await returnReservedAgent(sessionId, queuedBreakReleaseOf(runtime), (id) => runtime.agents.set(id, 'available'));
    return {};
  });

  // ── Internal handlers and carrier posts forwarded by the primary ─────────
  channel.handle('core.inject', async (args: CoreInjectArgs) => {
    const res = await injectLocal(core, args);
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(res.headers)) {
      if (v === undefined) continue;
      headers[k] = Array.isArray(v) ? v.map(String) : String(v);
    }
    return { statusCode: res.statusCode, headers, body: res.rawPayload.toString('base64') };
  });
  channel.handle('carrier.webhook', async ({ callId, token, body }) =>
    handleVoicelinkStatusWebhook(bridge, callId, token ?? undefined, body));
  // The same checks as in one process (token, then signature over the URL Plivo called).
  channel.handle('carrier.plivo_callback', async ({ token, ...input }) =>
    handlePlivoCallback(bridge, { ...input, token: token ?? undefined }));
  // Twilio's, the same way (docs/twilio.md §2.7: token, then `X-Twilio-Signature`).
  channel.handle('carrier.twilio_callback', async ({ token, ...input }) =>
    handleTwilioCallback(bridge, { ...input, token: token ?? undefined }));
  // GosSIP's, its signature and event id already checked by the primary (docs/gossip.md §6).
  channel.handle('carrier.gossip_callback', async (input) => handleGossipCallback(bridge, input));

  // ── What the primary's sweeps need to know ───────────────────────────────
  // Synchronous on purpose: answered in the turn it is computed, so the primary's lease
  // reconcile can replace its map with `leases` (`media-cluster.ts`, `ipc-channel.ts`).
  channel.handle('reaper.snapshot', () => ({
    activeAttemptIds: runtime.dialer.activeAttemptIds(),
    unrecordedEnds: runtime.dialer.unrecordedEndedAttempts(),
    manualActiveIds: runtime.manualDialer.activeManualCallIds(),
    activeCallIds: bridge.getActiveCallIds(),
    leases: bridge.heldLeases(),
  }));
  channel.onEvent('reaper.forget_unrecorded', ({ attemptIds }) => runtime.dialer.forgetUnrecordedEnds(attemptIds));
  channel.handle('softphone.closed_by_sweep', async ({ rows }) => {
    await runtime.manualDialer.onCallsClosedBySweep(rows);
    return {};
  });
  channel.onEvent('concurrency.invalidate', ({ tenantId, accountId }) => {
    void guardHost.accountConcurrencyGuard.invalidateLimit(tenantId, accountId).catch(() => {});
    void guardHost.providerConcurrencyGuard.invalidateLimits(tenantId, accountId).catch(() => {});
  });
  channel.onEvent('concurrency.invalidate_credential', ({ credentialId }) => {
    guardHost.credentialConcurrencyGuard.invalidateCap(credentialId);
  });
  // SEC29: a worker ends only the stations it holds (`endDetached: false`); the primary ends the rest.
  runtime.seats = new StationSeatGuard(runtime, { endDetached: false });
  // ── Live call listening (docs/listening.md, LS10, LS5) ──────────────────────
  // A supervisor's membership changed: re-check their sessions here against the database, failing
  // closed on a revocation, not on a seat added (LS22 w). Or their newer listen elsewhere
  // supersedes these: end exactly those.
  channel.onEvent('listen.revoke', ({ tenantId, userId, reason, listenIds, change }) => {
    if (reason === 'superseded') void runtime.listen.endSessions(listenIds ?? [], 'superseded');
    else {
      void runtime.listen.revokeUser(tenantId, userId, change ?? 'revoked');
      // SEC29: the same relay ends a removed agent's station if this worker holds it.
      if ((change ?? 'revoked') === 'revoked') void runtime.seats?.recheckUser(tenantId, userId);
    }
  });
  // A listen admitted here ends the supervisor's older listens past the cap, ranked across every
  // worker (LS22 v): those this worker holds here, the others' through the primary.
  runtime.supersedeListensElsewhere = (session) => {
    void supersedeTargets(session, runtime.listen, runtime.replicaId).then(({ here, elsewhere }) => {
      if (here.length > 0) void runtime.listen.endSessions(here, 'superseded');
      if (elsewhere.length === 0) return;
      channel.emit('listen.revoke', { tenantId: session.tenantId, userId: session.listenerUserId, reason: 'superseded', listenIds: elsewhere });
    }).catch((err) => log.warn({ err, listenId: session.listenId }, 'Could not look for the supervisor\'s listens elsewhere'));
  };

  // A number synced, retired or unassigned in the primary: the dials that run here (the
  // agent's own call, the wrap-up redial, the tagged soft phone) must not use it from this
  // process's cache (PL13).
  channel.onEvent('dialable.invalidate', () => clearDialableCallerIdCache());

  // The GosSIP edge restarted (its `edge-started` came to the primary): end this worker's calls it lost.
  channel.onEvent('gossip.edge_restarted', () => { void bridge.endCallsLostByCarrier(GOSSIP_PROVIDER); });

  // A tenant's account went on hold, changed or was restored in the primary (TA15): applied here
  // at once, so this worker's bridge, station sockets and requests read it before the next
  // 30 s reload. The decoder already checked the state's shape and revived it.
  channel.onEvent('tenant_access.changed', ({ tenant_id, state }) => {
    getTenantAccessService().apply(tenant_id, state);
  });

  const health = (): HealthBody => {
    return {
      role: 'media', slot, pid: process.pid,
      ...loop.latest(),
      inFlight: bridge.getActiveCallIds().length,
      pausedForMs: 0,
      draining,
    };
  };
  channel.handle('health.ping', health);

  const shutdown = (): Promise<void> => {
    if (shuttingDown) return shuttingDown;
    draining = true;
    shuttingDown = (async () => {
      // As one process stops (HTTP first, then agency, then voice): the sockets close,
      // the shard's timers stop, the bridge ends the live calls and releases their slots.
      // The listens first, while their sockets are open: each gets `ended { server_shutdown }`
      // and 1001, and its row is closed.
      await runtime.listen.shutdown().catch((err) => log.error({ err, slot }, 'listen shutdown failed'));
      await app.close().catch((err) => log.error({ err, slot }, 'worker app close failed'));
      await runtime.stopShard();
      await bridge.gracefulShutdown().catch((err) => log.error({ err, slot }, 'webrtc-bridge shutdown failed'));
      await guardHost.gracefulShutdown().catch((err) => log.error({ err, slot }, 'guard host shutdown failed'));
      await core.close().catch(() => {});
    })().finally(() => loop.stop());
    return shuttingDown;
  };

  channel.emit('ready', { role: 'media', slot, pid: process.pid, replicaId: runtime.replicaId });
  // Tenant access (TA15): the primary broadcasts `tenant_access.changed` to READY slots only, so a
  // change committed between this worker's boot load and its `ready` reached nobody here. One more
  // load, started after `ready` (its read begins now, synchronously), reads every change committed
  // before it; every change after `ready` is broadcast here, and a broadcast applied while this
  // read is in flight wins over it. A failed reload keeps the boot load (the 30 s reload retries).
  const tenantAccess = peekTenantAccessService();
  if (tenantAccess) {
    void tenantAccess.load().catch((err: unknown) => {
      log.warn({ err, slot }, 'Tenant access reload after ready failed; keeping the boot load');
    });
  }
  snapshot();
  log.info({ slot, replicaId: runtime.replicaId }, 'Media worker process ready');
  return { shutdown, health };
}
