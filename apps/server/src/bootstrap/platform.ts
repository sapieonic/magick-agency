import type Redis from 'ioredis';
import { logger } from '@magick-agency/observability';
import type { AppContext } from '../app-context.js';
import { redisCache } from '../cache/redis-cache.js';
import { runAuditPartitionMaintenance } from '../audit/audit-partition-maintenance.js';
import { platformAuditLogger } from '../audit/platform/audit-logger.js';
import { auditLogger } from '../audit/audit-logger.js';
import { createPushSender } from '../notifications/push/push-sender.js';
import { getPushSender, setPushSender } from '../seams/push-sender.js';
import { warnOfEnvDefaultsPastPolicy } from '../feature-flags/flag-policies.js';
import { TenantAccessRepository } from '@magick-agency/db/repositories/tenant-access.repository';
import { initTenantAccessService } from '../tenant-access/index.js';
import { setTenantAccessGate } from '../seams/tenant-access-gate.js';
import { superAdminBootProblems } from '../auth/super-admin-session.js';
import { setDiallingPolicyReader } from '../seams/dialling-policy.js';
import { getDiallingPolicyService } from '../dialling-policy/dialling-policy.service.js';
import { pauseUnusedSeats } from '../auth/seat-pause.js';

/** How often the seats of unused mobile numbers are paused (docs/mobile-number-sign-in.md MN12). */
export const SEAT_PAUSE_INTERVAL_MS = 60 * 60 * 1000;

/**
 * The platform's background work:
 *
 *  1. The cross-instance cache-invalidation subscriber. Only when the in-process cache layer
 *     is enabled; the cache itself was initialised by the platform plugin before any route ran.
 *  2. Audit partition maintenance for `audit_logs` and `platform_audit_log`
 *     (`audit/audit-partition-maintenance.ts`): once at boot, then every
 *     `config.auditPartitions.intervalMs` (default daily). Single replica, so there is no
 *     cross-process lock; every step is idempotent anyway.
 *  3. The two buffered audit writers (decision B7): `platformAuditLogger` (→
 *     `platform_audit_log`) and `auditLogger` (→ `audit_logs`). Both buffer rows and flush
 *     every 500 ms (`audit-buffer.ts`), at 100 rows, or at once for an `error` row — but only
 *     once `start()` has armed the timer, and the tail of the buffer reaches the table only
 *     through `shutdown()`. Without both calls a quiet process would hold its audit rows until
 *     100 had accumulated and lose them on stop. They start here, at boot before `listen`, and
 *     are flushed in this stop. `index.ts` closes HTTP first and then runs the background
 *     stops in reverse start order; platform starts first, so this stop runs last: every other
 *     area's background writes are in the buffer by then, and no request can buffer a row
 *     after the flush.
 *  4. The push senders (Mode B; `seams/push-sender.ts`, `docs/seams.md` §3.6): registered when
 *     `PUSH_*` configures FCM, APNs or both; with neither the seam stays unwired (every send
 *     `unconfigured`, `away_ring` refused). Boot logs which platforms can be rung (no secrets), and
 *     starts FCM's access token refresh (not awaited).
 *     Cleared and closed in this stop, after every other area has stopped ringing.
 *  5. A warning line for a flag's env default that turns it on for every tenant past its handling
 *     policy (`FF_AGENCY_LIVE_LISTEN=true`, dev and staging only: `feature-flags/flag-policies.ts`).
 *  6. Super-admin sign-in problems (docs/security.md SEC50, SEC52), one ERROR line each: a
 *     `SUPER_ADMIN_JWT_SECRET` under 32 characters, and no `TELEPHONY_CREDENTIAL_KEYS` to seal
 *     two-step sign-in secrets with. Boot goes on: the dialler must not stop over the admin console.
 *  7. Tenant access (docs/tenant-access.md TA15): the process's `TenantAccessService` is built,
 *     loaded from `tenant_access` and registered on the seam `seams/tenant-access-gate.ts`, here,
 *     before `startVoice` and `startAgency` and before `listen`, so no call, request or socket is
 *     served before the holds are known. The boot load is allowed to throw: a process that cannot
 *     read the holds does not start. It then reloads every 30 s; its timer stops in this stop.
 *
 *  7. The tenants' dialling policies (docs/security.md SEC12): the process's
 *     `DiallingPolicyService` is registered on `seams/dialling-policy.ts` right after the holds.
 *
 *  8. The pause of seats whose person has not proved their mobile number for
 *     `PHONE_SIGN_IN_PAUSE_AFTER_DAYS` (docs/mobile-number-sign-in.md MN12, `auth/seat-pause.ts`):
 *     once at boot, then every hour, with the switch off too. A run that fails is logged and the next
 *     one does its work; a sign-in checks the same rule itself, so nobody slips in between two.
 *
 * Returns a stop function the process awaits on shutdown.
 */
export async function startPlatform(ctx: AppContext): Promise<() => Promise<void>> {
  const { config } = ctx;
  platformAuditLogger.start();
  auditLogger.start();
  warnOfEnvDefaultsPastPolicy();
  for (const problem of superAdminBootProblems({
    superAdmin: config.superAdmin,
    telephonyCredentials: config.telephonyCredentials,
  })) {
    logger.error({ component: 'super-admin-auth' }, problem);
  }

  const tenantAccess = initTenantAccessService({ repo: new TenantAccessRepository(ctx.pool), pool: ctx.pool, logger });
  await tenantAccess.load();
  tenantAccess.start();
  setTenantAccessGate(tenantAccess);
  // The tenants' dialling policies (docs/security.md SEC12): registered before any dial path can
  // ask, as the holds are. Read on demand and cached per tenant; nothing to load or stop.
  setDiallingPolicyReader(getDiallingPolicyService());

  let subscriber: Redis | null = null;

  const push = createPushSender(config.push);
  if (push) {
    setPushSender(push);
    // FCM's access token is traded now and kept fresh, so no ring waits on the exchange.
    push.start();
  }
  logger.info({
    android: push?.configured('android') ?? false,
    ios: push?.configured('ios') ?? false,
    ...(config.push.apns ? { apns_env: config.push.apns.env } : {}),
  }, push ? 'Push senders configured' : 'Push senders not configured: no phone can be rung while away');

  if (config.localCache.enabled) {
    // A dedicated connection: once a client subscribes, ioredis puts it in
    // subscriber mode where ordinary commands are rejected. NOT a plain
    // `duplicate()` of a client that gives up after N retries — the subscriber
    // going away silently removes the invalidation guarantee while the local cache
    // keeps serving, so retry forever, capped at 2s.
    subscriber = ctx.redis.duplicate({
      retryStrategy: (times: number) => Math.min(times * 200, 2000),
    });
    subscriber.on('error', (err: Error) => {
      logger.warn({ err }, 'Cache invalidation subscriber error');
    });
    // Pub/sub has no replay: messages published while disconnected are gone, so
    // drop every local entry rather than trusting copies that may be stale.
    subscriber.on('ready', () => redisCache.clearLocal());
    await redisCache.attachInvalidationSubscriber(subscriber);
  }

  let timer: NodeJS.Timeout | null = null;
  let running: Promise<unknown> | null = null;
  const maintain = (): void => {
    if (running) return; // a slow pass is never stacked behind itself
    running = runAuditPartitionMaintenance({
      retentionDays: config.auditPartitions.retentionDays,
      monthsAhead: config.auditPartitions.monthsAhead,
    })
      .then((report) => logger.info({ report }, 'Audit partition maintenance complete'))
      .catch((err) => logger.error({ err }, 'Audit partition maintenance failed'))
      .finally(() => { running = null; });
  };
  if (config.auditPartitions.enabled) {
    maintain();
    timer = setInterval(maintain, config.auditPartitions.intervalMs);
    timer.unref();
  }

  let pausing: Promise<unknown> | null = null;
  const pauseSeats = (): void => {
    if (pausing) return;
    pausing = pauseUnusedSeats(config.phoneSignIn.pauseAfterDays)
      .catch((err) => logger.error({ err }, 'Pausing the seats of unused mobile numbers failed'))
      .finally(() => { pausing = null; });
  };
  pauseSeats();
  const pauseTimer = setInterval(pauseSeats, SEAT_PAUSE_INTERVAL_MS);
  pauseTimer.unref();

  return async () => {
    tenantAccess.stop();
    if (timer) clearInterval(timer);
    clearInterval(pauseTimer);
    await running?.catch(() => {});
    await pausing;
    // Flush both audit buffers (HTTP is already closed; see the header).
    await platformAuditLogger.shutdown().catch((err) => logger.error({ err }, 'platform audit flush failed'));
    await auditLogger.shutdown().catch((err) => logger.error({ err }, 'audit flush failed'));
    if (subscriber) await subscriber.quit().catch(() => {});
    if (push) {
      if (getPushSender() === push) setPushSender(null);
      await push.close();
    }
  };
}
