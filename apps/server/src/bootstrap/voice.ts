import type Redis from 'ioredis';
import { logger } from '@magick-agency/observability';
import {
  primeTelephonyCredentialSweeps,
  setDecodeGateStatsProvider,
  trackTelephonyCredentialMissingKeyIds,
  trackTelephonyCredentialSweep,
  trackTelephonyLeaseRelease,
  trackTtsClipCacheSweep,
} from '@magick-agency/observability/metrics/voice';
import type { AppContext } from '../app-context.js';
import { TelephonyGuardHost } from '../core/telephony-guard-host.js';
import { WebRtcBridgeManager } from '../core/webrtc-bridge-manager.js';
import { RECORDING_RECOVERY_INTERVAL_MS } from '../core/bridge/recording-recovery.js';
import { createConcurrencyControl } from '../core/voice-concurrency-control.js';
import { setTelephonyReleaseObserver } from '../core/telephony-release.js';
import { setConcurrencyControl } from '../seams/concurrency-control.js';
import { initS3Client } from '../storage/s3.js';
import { initTtsFileCache, sweepTtsCache, setTtsCacheSweepObserver } from '../tts/tts-file-cache.js';
import { reapDecodeScratchDirs } from '../audio/decode.js';
import { getDecodeGateStats } from '../utils/decode-gate.js';
import { shutdownAnalytics } from '../analytics/posthog.js';
import { getTelephonyCredentialService, getTelephonyInboundService } from '../telephony/credentials/index.js';
import { startInboundMonitor } from '../telephony/credentials/inbound-monitor.js';
import { inboundFallbackOf } from '../telephony/inbound/inbound-carriers.js';
import { telephonyCredentialRepository } from '@magick-agency/db/repositories/telephony-credential.repository';
import { agencyIntegrationLinkRepository } from '../db/repositories/agency.repository.js';
import type { TelephonyCredentialService } from '../telephony/credentials/credential-service.js';
import { RedisPlivoDialRateLimiter, setPlivoDialRateLimiter } from '../telephony/plivo/plivo-dial-rate.js';
import { primeGossipEdge } from '../telephony/gossip/gossip.adapter.js';
import { RedisDialRateLimiter, setDialRateLimiter } from '../telephony/dial-rate.js';
import { SharedCallerIdHolds, setCallerIdHolds } from '../telephony/caller-id-hold.js';
import { gossipTrunkRepository } from '@magick-agency/db/repositories/gossip-trunk.repository';
import { buildSealerFromConfig } from '../telephony/credentials/configured-sealer.js';
import { gossipClient, gossipConfigured, sendsTokenInTheClear } from '../telephony/gossip/gossip-edge.js';
import { startGossipRecordingSweep } from '../telephony/gossip/gossip-recording-sweep.js';
import { startGossipTrunkSync } from '../telephony/gossip/gossip-trunk-sync.js';

/**
 * The voice engine's background work and process-wide singletons.
 *
 * Order: S3 → clip cache (+ sweeper) → decode scratch reap → decode-gate gauges →
 * lease-release metric seam → guard host + bridge → startup self-heal → arm the poll.
 *
 * The engine is created on first use by {@link ensureVoiceEngine}, because the HTTP
 * plugin registers before `startVoice` runs (`src/index.ts`: `buildApp` then the
 * bootstraps) and its routes need the bridge. The agency runtime takes the bridge from
 * the same engine (`new AgencyRuntime(bridge, …)`).
 */
export interface VoiceEngine {
  guardHost: TelephonyGuardHost;
  bridge: WebRtcBridgeManager;
}

let engine: VoiceEngine | null = null;

/** How often revoked credentials are shredded and expired secret versions dropped. */
const CREDENTIAL_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

export function ensureVoiceEngine(redis: Redis | null, opts: { carrierRouteHint?: string } = {}): VoiceEngine {
  if (engine) return engine;
  const guardHost = new TelephonyGuardHost(redis);
  // A media worker's slot rides in the carrier's URLs (`core/bridge/carrier-urls.ts`).
  const bridge = new WebRtcBridgeManager(guardHost, redis, opts.carrierRouteHint ? { carrierRouteHint: opts.carrierRouteHint } : {});
  // The stale sweep must never fail a call this replica is bridging.
  guardHost.registerWebrtcActiveIdsProvider(() => bridge.getActiveCallIds());
  // The super-admin concurrency writes reach the guards through this seam.
  setConcurrencyControl(createConcurrencyControl(guardHost));
  // The per-account calls-per-second gates count in Redis, so every process that dials (the
  // primary and each media worker) shares one window per account: Plivo's, keyed by auth_id
  // (`plivo:dial_rate:<auth_id>`, as before), and the carrier-neutral one later carriers use,
  // keyed `<carrier>:<account>` (`telephony/dial-rate.ts`). The client applies the key prefix.
  // Without Redis they stay in-memory, per process.
  if (redis) {
    setPlivoDialRateLimiter(new RedisPlivoDialRateLimiter(redis, ''));
    setDialRateLimiter(new RedisDialRateLimiter(redis, ''));
    // The numbers a busy trunk cannot take a dial from yet (docs/gossip.md §5): dialled here, paced in the primary.
    setCallerIdHolds(new SharedCallerIdHolds(redis));
  }
  engine = { guardHost, bridge };
  return engine;
}

/** The running voice engine, or null before `ensureVoiceEngine` / `startVoice`. */
export function getVoiceEngine(): VoiceEngine | null {
  return engine;
}

/** Tests only. */
export function resetVoiceEngineForTests(): void {
  engine = null;
}

/** What the credential housekeeping needs of the credential service. */
export type CredentialHousekeepingService = Pick<TelephonyCredentialService, 'missingKeyIds' | 'sweep'>;

/**
 * Tenant carrier credentials' housekeeping (B19–B20): a keyring check and a sweep at boot,
 * then both again every {@link CREDENTIAL_SWEEP_INTERVAL_MS}. Main process only.
 *
 * The keyring check: a stored secret wrapped under a key id the keyring no longer holds can
 * never be opened, so say so loudly (ERROR, and `telephony_credential_missing_key_ids` for
 * `agy-credential-keyring-missing-keys`). Boot carries on (the service's own VoiceLink account
 * is unaffected); calls on those credentials fail closed until the key is restored. A check
 * that throws leaves the gauge at its last value.
 *
 * The sweep shreds revoked credentials once their calls have ended and drops secret versions
 * past the rotation grace window; each pass counts in `telephony_credential_sweeps_total`
 * (`agy-credential-sweep-failing`). A pass never starts while the previous one runs.
 *
 * Resolves once the boot keyring check has answered; the boot sweep runs on in the background.
 * Returns the stop function.
 */
export async function startCredentialHousekeeping(
  credentials: CredentialHousekeepingService,
  intervalMs = CREDENTIAL_SWEEP_INTERVAL_MS,
): Promise<() => void> {
  const checkKeyring = async (): Promise<void> => {
    try {
      const missing = await credentials.missingKeyIds();
      trackTelephonyCredentialMissingKeyIds(missing.length);
      if (missing.length > 0) {
        logger.error({ kekIds: missing }, 'Telephony credential secrets, MagickVoice keys or SIP trunk passwords are sealed under keys missing from TELEPHONY_CREDENTIAL_KEYS — those credentials cannot dial, those links cannot be checked and those trunks cannot be sent to the edge');
      }
    } catch (err) {
      logger.warn({ err }, 'Telephony credential keyring check failed');
    }
  };
  const sweep = async (): Promise<void> => {
    try {
      const r = await credentials.sweep();
      trackTelephonyCredentialSweep('ok', r.shredded);
      if (r.shredded || r.pruned) logger.info(r, 'Telephony credential sweep');
    } catch (err) {
      trackTelephonyCredentialSweep('failed');
      logger.warn({ err }, 'Telephony credential sweep failed');
    }
  };

  primeTelephonyCredentialSweeps();
  await checkKeyring();
  let running: Promise<void> | null = sweep().finally(() => { running = null; });
  const timer = setInterval(() => {
    if (running) return;
    running = sweep().then(checkKeyring).finally(() => { running = null; });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

/**
 * The sweep that fetches recordings whose callback never came (docs/twilio.md TW31,
 * `WebRtcBridgeManager.recoverMissingRecordings`): every `intervalMs`, a pass never starting
 * while the previous one runs. Main process only: calls ended in a media worker are noted in
 * Redis and recovered here. Returns the stop function: no pass starts after it, a pass that is
 * running is told to stop after the call it is on, and the stop resolves once that pass has
 * ended, so none runs on after the pool and Redis close.
 */
export function startRecordingRecovery(
  bridge: Pick<WebRtcBridgeManager, 'recoverMissingRecordings'>,
  intervalMs = RECORDING_RECOVERY_INTERVAL_MS,
): () => Promise<void> {
  let running: Promise<void> | null = null;
  const stopping = new AbortController();
  const timer = setInterval(() => {
    if (running || stopping.signal.aborted) return;
    running = bridge.recoverMissingRecordings({ signal: stopping.signal })
      .then(() => undefined, (err: unknown) => logger.warn({ err }, 'Missing recording recovery pass failed'))
      .finally(() => { running = null; });
  }, intervalMs);
  timer.unref();
  return async () => {
    clearInterval(timer);
    stopping.abort();
    await running;
  };
}

/**
 * The keys that seal what the credential store does not hold: the MagickVoice links' keys (MV5) and
 * the SIP trunks' passwords (GS6). The same keyring seals them, so the boot check covers them too.
 */
export async function otherSealedKeyIds(): Promise<string[]> {
  return [
    ...await agencyIntegrationLinkRepository.distinctKekIds(),
    ...await gossipTrunkRepository.distinctKekIds(),
  ];
}

/**
 * The SIP trunk sync (docs/gossip.md GS8), where the carrier is configured (GS1): main process
 * only. Its callbacks keep their nonces in Redis (GS13), so without Redis the server does not start.
 * Does not wait for the edge: one that is down at boot is tried again until it answers. Returns the
 * stop function.
 */
export function startGossipSync(ctx: { config: Pick<AppContext['config'], 'telephony' | 'telephonyCredentials'>; redis: Redis | null }): () => Promise<void> {
  const { telephony, telephonyCredentials } = ctx.config;
  if (!gossipConfigured(telephony)) return async () => {};
  if (!ctx.redis) throw new Error('GosSIP is configured (GOSSIP_BASE_URL) but Redis is not: its callbacks cannot be checked without it');
  if (sendsTokenInTheClear(telephony.gossip.baseUrl)) {
    logger.warn({ host: new URL(telephony.gossip.baseUrl).hostname },
      'GOSSIP_BASE_URL is plain http to a host that does not look private: our token and the trunk passwords cross the network unencrypted. Use the edge`s private address, or https');
  }
  return startGossipTrunkSync({
    client: gossipClient(telephony.gossip),
    consumer: telephony.gossip.consumer,
    repo: gossipTrunkRepository,
    sealer: buildSealerFromConfig(telephonyCredentials),
  });
}

/**
 * Returns a stop function the process awaits on shutdown.
 */
export async function startVoice(ctx: AppContext): Promise<() => Promise<void>> {
  const { config } = ctx;

  // Initialize S3 client (optional — only if S3 config provided)
  if (config.s3) {
    initS3Client(config.s3);
    logger.info('S3 client initialized');
  }

  // Initialize TTS file cache directory
  initTtsFileCache();

  // No `setEvictableClipFilter` is registered: there are no static calls holding a clip
  // reference, and abandon clips are re-materialised by `ensurePcmClip` from the
  // uploaded file when missing, so the sweeper runs unguarded (its documented
  // behaviour with no filter registered).
  setTtsCacheSweepObserver(trackTtsClipCacheSweep);

  const sweepTts = (): Promise<void> =>
    sweepTtsCache({
      maxAgeMs: config.staticCallTts.cacheTtlMs,
      maxBytes: config.staticCallTts.cacheMaxBytes,
    }).then(
      () => undefined,
      (err: unknown) => {
        // Belt-and-braces: sweepTtsCache is contractually infallible.
        logger.warn({ err }, 'TTS cache sweep failed');
      },
    );
  const startupSweep = sweepTts();
  let ttsCacheSweepTimer: NodeJS.Timeout | null = null;
  if (config.staticCallTts.cacheSweepIntervalMs > 0) {
    ttsCacheSweepTimer = setInterval(() => void sweepTts(), config.staticCallTts.cacheSweepIntervalMs);
    ttsCacheSweepTimer.unref();
  }

  // Reap audio-decode scratch dirs orphaned by a crash mid-decode. Fire-and-forget.
  void reapDecodeScratchDirs().catch((err) => {
    logger.warn({ err }, 'Audio decode scratch reap failed');
  });

  // Expose decode-gate occupancy on the metrics surface.
  setDecodeGateStatsProvider(getDecodeGateStats);

  // PostHog is initialised in `index.ts`, before `app.listen`. Shutdown stays here, in
  // this stop function.

  // `telephony_lease_release_total` through the release seam.
  setTelephonyReleaseObserver(trackTelephonyLeaseRelease);

  const { guardHost, bridge } = ensureVoiceEngine(ctx.redis);
  // Learnt before the first dial, so a lost answer can be asked about (docs/gossip.md §5). Never
  // waited for and never throws: an edge that is away must not hold the boot up.
  void primeGossipEdge(config.telephony.gossip);

  // Settle the startup clip sweep before admitting work: the first dial is the next
  // thing that can read a clip.
  await startupSweep;

  // Self-heal first: reconcile concurrency counters drifted by any prior crash
  // and fail calls left dangling in a non-terminal state, so we boot with an
  // accurate capacity picture before admitting new work. Then arm the demand-
  // driven self-heal poll (disarms itself when idle, re-arms on call activity).
  await guardHost.runSelfHealSweep('startup');
  guardHost.wakeSelfHeal();

  const stopGossipSync = startGossipSync(ctx);

  const credentials = getTelephonyCredentialService();
  const stopCredentialHousekeeping = await startCredentialHousekeeping({
    missingKeyIds: async () => credentials.missingKeyIds(await otherSealedKeyIds()),
    sweep: () => credentials.sweep(),
  });
  // Inbound operations (docs/inbound.md §3.2, §3.3): the connect gauge, the boot warnings
  // (media workers on, no off-deployment fallback), and the Application health check every 15 min.
  const stopInboundMonitor = await startInboundMonitor({
    credentials: telephonyCredentialRepository,
    inbound: getTelephonyInboundService(),
    mediaWorkers: config.processes.mediaWorkers,
    production: config.server.env === 'production',
    fallbackOf: inboundFallbackOf(config.telephony),
  });
  const stopRecordingRecovery = startRecordingRecovery(bridge);
  // Whether or not recording is on now: a call recorded earlier still takes its file with it (GS11).
  const stopRecordingSweep = gossipConfigured(config.telephony) ? startGossipRecordingSweep(config.s3) : async () => {};

  return async () => {
    if (ttsCacheSweepTimer) clearInterval(ttsCacheSweepTimer);
    // A recovery pass still running ends after the call it is on; awaited below, beside the
    // bridge's own shutdown rather than ahead of it, and before the pool closes.
    const recoveryStopped = stopRecordingRecovery();
    const recordingSweepStopped = stopRecordingSweep();
    const gossipSyncStopped = stopGossipSync();
    stopCredentialHousekeeping();
    stopInboundMonitor();
    // End active WebRTC bridge calls (hang up carrier leg, release slots) before
    // tearing down shared infra — they live in their own session map.
    await bridge.gracefulShutdown().catch((err) => logger.error({ err }, 'webrtc-bridge shutdown failed'));
    await guardHost.gracefulShutdown().catch((err) => logger.error({ err }, 'guard host shutdown failed'));
    await shutdownAnalytics().catch((err) => logger.error({ err }, 'analytics flush failed'));
    await recoveryStopped;
    await gossipSyncStopped;
    await recordingSweepStopped;
  };
}
