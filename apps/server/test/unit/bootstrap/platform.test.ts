import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** The platform background work wiring. */

const mocks = vi.hoisted(() => ({
  run: vi.fn(),
  attach: vi.fn(),
}));

vi.mock('../../../src/audit/audit-partition-maintenance.js', () => ({
  runAuditPartitionMaintenance: mocks.run,
}));
vi.mock('../../../src/cache/redis-cache.js', () => ({
  redisCache: { attachInvalidationSubscriber: mocks.attach, clearLocal: vi.fn() },
}));
const seatPause = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('../../../src/auth/seat-pause.js', () => ({ pauseUnusedSeats: seatPause.run }));
const tenantAccess = vi.hoisted(() => ({
  load: vi.fn(async () => {}),
  start: vi.fn(),
  stop: vi.fn(),
  refusesOutbound: vi.fn(() => false),
  refusesInbound: vi.fn(() => false),
  allowsBackground: vi.fn(() => true),
}));
vi.mock('../../../src/tenant-access/index.js', () => ({ initTenantAccessService: vi.fn(() => tenantAccess) }));

import { logger } from '@magick-agency/observability';
import { SEAT_PAUSE_INTERVAL_MS, startPlatform } from '../../../src/bootstrap/platform.js';
import type { AppContext } from '../../../src/app-context.js';
import { getPushSender, resetPushSender, setPushSender, type PushSender } from '../../../src/seams/push-sender.js';
import type { PushConfig } from '../../../src/notifications/push/push-sender.js';
import { MockPushCarrier } from '../../mocks/push/index.js';
import { getTenantAccessGate, resetTenantAccessGate } from '../../../src/seams/tenant-access-gate.js';

const GOOD_SUPER_ADMIN = { jwtSecret: 'a-super-admin-jwt-secret-of-forty-characters' };
const GOOD_KEYRING = { keyring: `v1:${Buffer.alloc(32, 1).toString('base64')}`, activeKeyId: 'v1' };

function ctx(overrides: {
  enabled?: boolean; localCache?: boolean; push?: PushConfig;
  superAdmin?: { jwtSecret: string } | undefined; keyring?: string; kmsKeyId?: string;
} = {}): AppContext {
  const sub = { on: vi.fn(), quit: vi.fn().mockResolvedValue('OK') };
  return {
    config: {
      auditPartitions: { enabled: overrides.enabled ?? true, retentionDays: 85, monthsAhead: 3, intervalMs: 60_000 },
      localCache: { enabled: overrides.localCache ?? false, ttlMs: 5000, maxEntries: 10 },
      push: overrides.push ?? {},
      phoneSignIn: { pauseAfterDays: 45 },
      superAdmin: 'superAdmin' in overrides ? overrides.superAdmin : GOOD_SUPER_ADMIN,
      telephonyCredentials: {
        ...GOOD_KEYRING,
        ...(overrides.keyring !== undefined ? { keyring: overrides.keyring } : {}),
        ...(overrides.kmsKeyId !== undefined ? { kmsKeyId: overrides.kmsKeyId } : {}),
      },
    },
    redis: { duplicate: vi.fn(() => sub) },
    pool: {},
  } as unknown as AppContext;
}

describe('startPlatform', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.run.mockReset().mockResolvedValue({ created: {}, dropped: {}, defaultRowsDeleted: {}, errors: {} });
    mocks.attach.mockReset();
    seatPause.run.mockReset().mockResolvedValue(0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs audit partition maintenance at boot and on every interval, with the configured window', async () => {
    const stop = await startPlatform(ctx());
    expect(mocks.run).toHaveBeenCalledTimes(1);
    expect(mocks.run).toHaveBeenCalledWith({ retentionDays: 85, monthsAhead: 3 });

    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.run).toHaveBeenCalledTimes(2);

    await stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(mocks.run).toHaveBeenCalledTimes(2);
  });

  it('pauses unused seats at boot and every hour, one run at a time; a failed run does not end it (MN12)', async () => {
    let release!: (n: number) => void;
    seatPause.run.mockImplementationOnce(() => new Promise<number>((r) => { release = r; }));
    seatPause.run.mockRejectedValueOnce(new Error('db away'));
    const stop = await startPlatform(ctx());
    expect(seatPause.run).toHaveBeenCalledExactlyOnceWith(45);
    await vi.advanceTimersByTimeAsync(SEAT_PAUSE_INTERVAL_MS);
    expect(seatPause.run).toHaveBeenCalledTimes(1);
    release(0);
    await vi.advanceTimersByTimeAsync(SEAT_PAUSE_INTERVAL_MS * 2);
    expect(seatPause.run).toHaveBeenCalledTimes(3);

    await stop();
    await vi.advanceTimersByTimeAsync(SEAT_PAUSE_INTERVAL_MS * 2);
    expect(seatPause.run).toHaveBeenCalledTimes(3);
  });

  it('never stacks a slow pass behind itself', async () => {
    let release!: () => void;
    mocks.run.mockImplementationOnce(() => new Promise<void>((r) => { release = r; }));
    const stop = await startPlatform(ctx());
    await vi.advanceTimersByTimeAsync(180_000);
    expect(mocks.run).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.run).toHaveBeenCalledTimes(2);
    await stop();
  });

  it('loads tenant access, starts its reload and puts it on the seam before returning; stop stops the reload (TA15)', async () => {
    resetTenantAccessGate();
    tenantAccess.load.mockClear(); tenantAccess.start.mockClear(); tenantAccess.stop.mockClear();
    const stop = await startPlatform(ctx({ enabled: false }));
    expect(tenantAccess.load).toHaveBeenCalledTimes(1);
    expect(tenantAccess.start).toHaveBeenCalledTimes(1);
    expect(getTenantAccessGate()).toBe(tenantAccess);
    await stop();
    expect(tenantAccess.stop).toHaveBeenCalledTimes(1);
    resetTenantAccessGate();
  });

  it('a boot whose tenant access load fails does not start (fail closed)', async () => {
    tenantAccess.load.mockRejectedValueOnce(new Error('relation "tenant_access" does not exist'));
    await expect(startPlatform(ctx({ enabled: false }))).rejects.toThrow('tenant_access');
  });

  it('does nothing when the job is disabled', async () => {
    const stop = await startPlatform(ctx({ enabled: false }));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(mocks.run).not.toHaveBeenCalled();
    await stop();
  });

  it('attaches the cache invalidation subscriber only when the local cache is enabled', async () => {
    await (await startPlatform(ctx({ enabled: false }))).call(null);
    expect(mocks.attach).not.toHaveBeenCalled();
    const stop = await startPlatform(ctx({ enabled: false, localCache: true }));
    expect(mocks.attach).toHaveBeenCalledTimes(1);
    await stop();
  });

  describe('the push senders (seams/push-sender.ts, docs/seams.md §3.6)', () => {
    let carrier: MockPushCarrier;
    beforeEach(async () => {
      vi.useRealTimers();
      carrier = await MockPushCarrier.start();
      // The bootstrap starts FCM's token refresh: it reaches this carrier, never Google.
      carrier.install();
    });
    afterEach(async () => {
      resetPushSender();
      await carrier.stop();
    });

    it('unconfigured: the seam is left unwired and boot says no phone can be rung', async () => {
      const info = vi.spyOn(logger, 'info');
      const unwired = getPushSender();
      const stop = await startPlatform(ctx({ enabled: false }));
      expect(getPushSender()).toBe(unwired);
      expect(getPushSender().configured('android')).toBe(false);
      expect(info).toHaveBeenCalledWith({ android: false, ios: false }, 'Push senders not configured: no phone can be rung while away');
      await stop();
      expect(getPushSender()).toBe(unwired);
      info.mockRestore();
    });

    it('configured: registered at start with what each platform can do, logged without secrets, cleared at stop', async () => {
      const info = vi.spyOn(logger, 'info');
      const unwired = getPushSender();
      carrier.install();
      const stop = await startPlatform(ctx({ enabled: false, push: carrier.config }));
      const wired = getPushSender();
      expect(wired).not.toBe(unwired);
      expect(wired.configured('android')).toBe(true);
      expect(wired.configured('ios')).toBe(true);
      expect(await wired.send(MockPushCarrier.device('android'), { type: 'test_ring' }, { ttlMs: 30_000 })).toEqual({ ok: true });
      expect(info).toHaveBeenCalledWith({ android: true, ios: true, apns_env: 'production' }, 'Push senders configured');
      expect(JSON.stringify(info.mock.calls)).not.toContain('PRIVATE KEY');
      await stop();
      expect(getPushSender()).toBe(unwired);
      info.mockRestore();
    });

    it('Android only: iOS is not configured', async () => {
      const stop = await startPlatform(ctx({ enabled: false, push: { fcm: carrier.config.fcm } }));
      expect(getPushSender().configured('android')).toBe(true);
      expect(getPushSender().configured('ios')).toBe(false);
      await stop();
    });

    it('stop leaves a sender registered after its own alone', async () => {
      const stop = await startPlatform(ctx({ enabled: false, push: carrier.config }));
      const other: PushSender = { send: async () => ({ ok: true }), configured: () => true };
      setPushSender(other);
      await stop();
      expect(getPushSender()).toBe(other);
    });
  });
});

describe('startPlatform: super-admin sign-in problems at boot (docs/security.md SEC50, SEC52)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.run.mockReset().mockResolvedValue({ created: {}, dropped: {}, defaultRowsDeleted: {}, errors: {} });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const superAdminErrors = (spy: { mock: { calls: unknown[][] } }): string[] =>
    spy.mock.calls
      .filter((call) => (call[0] as { component?: string } | undefined)?.component === 'super-admin-auth')
      .map((call) => String(call[1]));

  it('logs an error for a JWT secret under 32 characters and for no keyring, and still starts', async () => {
    const error = vi.spyOn(logger, 'error');
    const stop = await startPlatform(ctx({ superAdmin: { jwtSecret: 'only-twenty-chars-xx' }, keyring: ' , ' }));
    const lines = superAdminErrors(error);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/SUPER_ADMIN_JWT_SECRET is shorter than 32 characters/);
    expect(lines[1]).toMatch(/Neither TELEPHONY_CREDENTIAL_KMS_KEY_ID nor TELEPHONY_CREDENTIAL_KEYS is set/);
    await stop();
  });

  it('a KMS key with no keyring is not reported (SEC53: two-step sign-in seals under KMS)', async () => {
    const error = vi.spyOn(logger, 'error');
    await (await startPlatform(ctx({ keyring: '', kmsKeyId: 'arn:aws:kms:ap-south-1:123456789012:key/0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0' })))();
    expect(superAdminErrors(error)).toEqual([]);
  });

  it('logs nothing when both are right, or when the super-admin API is off', async () => {
    const error = vi.spyOn(logger, 'error');
    await (await startPlatform(ctx()))();
    await (await startPlatform(ctx({ superAdmin: undefined, keyring: '' })))();
    expect(superAdminErrors(error)).toEqual([]);
  });
});
