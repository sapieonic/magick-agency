import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/*
 * `bootstrap/analysis.ts` wires the dialer analysis worker. Pins: nothing is wired unless dialer analysis is
 * enabled AND a transcriber AND the analysis service can be built; when wired the
 * worker is woken once, the seam hooks are registered, and stop() shuts the worker down
 * and puts the seam back to its no-op; the retention timer is always scheduled (the parsed
 * default config has a 180-day retention period, docs/security.md SEC100, and transcripts at 30 days).
 */
vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
  createChildLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const mocks = vi.hoisted(() => ({
  worker: { wake: vi.fn(), gracefulShutdown: vi.fn().mockResolvedValue(undefined) },
  initWorker: vi.fn(),
  setHandle: vi.fn(),
  createTranscriber: vi.fn(),
  createAnalysisService: vi.fn(),
  runPurge: vi.fn().mockResolvedValue({}),
  children: { start: vi.fn().mockResolvedValue(undefined), broadcast: vi.fn(), stop: vi.fn().mockResolvedValue(undefined) },
  createChildren: vi.fn(),
}));
vi.mock('../../../src/cluster/analysis-children.js', () => ({ createAnalysisChildren: mocks.createChildren }));
vi.mock('../../../src/core/dialer-analysis-worker.js', () => ({ initDialerAnalysisWorker: mocks.initWorker }));
vi.mock('../../../src/core/dialer-analysis-worker-handle.js', () => ({ setDialerAnalysisWorker: mocks.setHandle }));
vi.mock('../../../src/transcription/index.js', () => ({ createTranscriber: mocks.createTranscriber }));
vi.mock('../../../src/analysis/index.js', () => ({ createAnalysisService: mocks.createAnalysisService }));
vi.mock('../../../src/maintenance/retention-purge.js', () => ({ runRetentionPurge: mocks.runPurge }));

import { BOOT_PURGE_DELAY_MS, plannedAnalysisWorkers, startAnalysis } from '../../../src/bootstrap/analysis.js';
import { getBridgeAnalysisHooks, resetBridgeAnalysisHooks } from '../../../src/seams/bridge-analysis-hooks.js';
import type { AppContext } from '../../../src/app-context.js';
import { parseConfig } from '../../../src/config/load.js';

function ctx(over: Record<string, unknown> = {}): AppContext {
  return {
    config: {
      dialerAnalysis: { enabled: true, pollIntervalMs: 60000 },
      voicelinkRecording: { allowedHosts: ['voicelink.test'] },
      plivoRecording: { redirectHosts: ['files.plivo.test'] },
      twilioRecording: { redirectHosts: ['files.twilio.test'] },
      telephony: { twilio: { accountSid: 'sid', authToken: 'token' } },
      talkingStyle: { minTalkSeconds: 30, maxMoments: 12 },
      postCallAnalysis: { timeoutMs: 900_000 },
      retention: { purgeIntervalMs: 1000 },
      ...over,
    },
  } as unknown as AppContext;
}

beforeEach(() => {
  vi.clearAllMocks();
  resetBridgeAnalysisHooks();
  mocks.initWorker.mockReturnValue(mocks.worker);
  mocks.createTranscriber.mockReturnValue({ provider: 'gemini' });
  mocks.createAnalysisService.mockReturnValue({});
  mocks.createChildren.mockReturnValue(mocks.children);
  mocks.children.start.mockResolvedValue(undefined);
});
afterEach(() => { vi.useRealTimers(); resetBridgeAnalysisHooks(); });

describe('startAnalysis', () => {
  it('wires nothing when dialer analysis is not configured', async () => {
    const stop = await startAnalysis(ctx({ dialerAnalysis: undefined }));
    expect(mocks.initWorker).not.toHaveBeenCalled();
    await stop();
  });

  it.each([
    ['disabled', { dialerAnalysis: { enabled: false } }, () => {}],
    ['no transcriber', {}, () => mocks.createTranscriber.mockReturnValue(null)],
    ['no analysis service', {}, () => mocks.createAnalysisService.mockReturnValue(null)],
  ])('wires nothing when %s', async (_l, over, arm) => {
    arm();
    const before = getBridgeAnalysisHooks();
    const stop = await startAnalysis(ctx(over));
    expect(mocks.initWorker).not.toHaveBeenCalled();
    expect(getBridgeAnalysisHooks()).toBe(before);
    await stop();
  });

  it('wires the worker with the recording allow-list, wakes it once, registers the seam; stop undoes it', async () => {
    const before = getBridgeAnalysisHooks();
    const stop = await startAnalysis(ctx());
    expect(mocks.initWorker).toHaveBeenCalledWith(expect.objectContaining({
      recordingHosts: ['voicelink.test'],
      plivoRedirectHosts: ['files.plivo.test'],
      // docs/twilio.md: the service's Twilio account and Twilio's redirect hosts, for its recordings.
      twilioService: { accountSid: 'sid', authToken: 'token' },
      twilioRedirectHosts: ['files.twilio.test'],
      styleMaxMoments: 12,
      analysisTimeoutMs: 900_000,
      config: expect.objectContaining({ enabled: true }),
    }));
    expect(mocks.worker.wake).toHaveBeenCalledOnce();
    expect(getBridgeAnalysisHooks()).not.toBe(before);

    await stop();
    expect(mocks.worker.gracefulShutdown).toHaveBeenCalledOnce();
    expect(mocks.setHandle).toHaveBeenCalledWith(null);
    expect(getBridgeAnalysisHooks()).toBe(before);
  });

  it('ANALYSIS_WORKERS=0 is the in-process worker, exactly as without the key', async () => {
    const stop = await startAnalysis(ctx({ dialerAnalysis: { enabled: true, pollIntervalMs: 60000, processes: 0 } }));
    expect(mocks.initWorker).toHaveBeenCalledOnce();
    expect(mocks.createChildren).not.toHaveBeenCalled();
    await stop();
  });

  it('ANALYSIS_WORKERS > 0 forks the children and runs NO in-process worker; wake reaches every child; stop stops them', async () => {
    const before = getBridgeAnalysisHooks();
    const fork = vi.fn();
    const stop = await startAnalysis(
      ctx({ dialerAnalysis: { enabled: true, pollIntervalMs: 60000, processes: 2, memoryBudgetBytes: 512 * 1024 * 1024 } }),
      { forkChild: fork },
    );
    expect(mocks.initWorker).not.toHaveBeenCalled();
    expect(mocks.createChildren).toHaveBeenCalledWith(expect.objectContaining({ count: 2, fork }));
    expect(mocks.children.start).toHaveBeenCalledOnce();
    // The bridge's hooks still run here (they enqueue beside the bridge) and wake the children.
    expect(getBridgeAnalysisHooks()).not.toBe(before);
    const handle = mocks.setHandle.mock.calls.at(-1)![0] as { wake(): void };
    handle.wake();
    expect(mocks.children.broadcast).toHaveBeenCalledWith('analysis.wake', {});

    await stop();
    expect(mocks.setHandle).toHaveBeenLastCalledWith(null);
    expect(mocks.children.stop).toHaveBeenCalledOnce();
    expect(getBridgeAnalysisHooks()).toBe(before);
  });

  it('a child that never comes up fails the boot, after stopping the ones that did', async () => {
    mocks.children.start.mockRejectedValueOnce(new Error('analysis worker 1 not ready within 30000 ms'));
    await expect(startAnalysis(ctx({ dialerAnalysis: { enabled: true, pollIntervalMs: 60000, processes: 2, memoryBudgetBytes: 1 } }), { forkChild: vi.fn() }))
      .rejects.toThrow(/not ready/);
    expect(mocks.children.stop).toHaveBeenCalledOnce();
    expect(mocks.initWorker).not.toHaveBeenCalled();
  });

  it.each([
    ['disabled', { dialerAnalysis: { enabled: false, processes: 2 } }, () => {}],
    ['no transcriber', { dialerAnalysis: { enabled: true, processes: 2 } }, () => mocks.createTranscriber.mockReturnValue(null)],
  ])('ANALYSIS_WORKERS > 0 forks nothing when %s', async (_l, over, arm) => {
    arm();
    const stop = await startAnalysis(ctx(over), { forkChild: vi.fn() });
    expect(mocks.createChildren).not.toHaveBeenCalled();
    expect(mocks.initWorker).not.toHaveBeenCalled();
    await stop();
  });

  it('always schedules the retention purge (SEC100: there is always a period) and runs it on the interval', async () => {
    vi.useFakeTimers();
    const stop = await startAnalysis(ctx({ dialerAnalysis: undefined, retention: { agencyRetentionDays: 400, purgeIntervalMs: 1000 } }));
    await vi.advanceTimersByTimeAsync(2500);
    expect(mocks.runPurge).toHaveBeenCalledTimes(2);
    expect(mocks.runPurge).toHaveBeenCalledWith({ requestedBy: 'scheduler', dryRun: undefined });
    await stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(mocks.runPurge).toHaveBeenCalledTimes(2);
  });

  // The retention period defaults to 180 days (SEC100) and the transcript window to 30, so a
  // deploy that sets no retention env runs the whole purge.
  it('with the DEFAULT parsed config (no retention env) the purge is scheduled: transcripts 30 days, rows 180 days', async () => {
    vi.useFakeTimers();
    const parsed = parseConfig({ DATABASE_URL: 'postgresql://u:p@localhost:5436/x', REDIS_URL: 'redis://localhost:6383/0' });
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
    expect(parsed.config.retention.agencyTranscriptRetentionDays).toBe(30);
    expect(parsed.config.retention.agencyRetentionDays).toBe(180);
    expect(parsed.config.retention.purgeDryRun).toBe(false);
    const stop = await startAnalysis(ctx({
      dialerAnalysis: undefined,
      retention: { ...parsed.config.retention, purgeIntervalMs: 1000 },
    }));
    await vi.advanceTimersByTimeAsync(1500);
    expect(mocks.runPurge).toHaveBeenCalledWith({ requestedBy: 'scheduler', dryRun: false });
    await stop();
  });

  it('RETENTION_PURGE_DRY_RUN=true makes every scheduled run a dry run, for a first deploy (SEC103)', async () => {
    vi.useFakeTimers();
    const parsed = parseConfig({
      DATABASE_URL: 'postgresql://u:p@localhost:5436/x', REDIS_URL: 'redis://localhost:6383/0', RETENTION_PURGE_DRY_RUN: 'true',
    });
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
    expect(parsed.config.retention.purgeDryRun).toBe(true);
    const stop = await startAnalysis(ctx({ dialerAnalysis: undefined, retention: { ...parsed.config.retention, purgeIntervalMs: 1000 } }));
    await vi.advanceTimersByTimeAsync(1500);
    expect(mocks.runPurge).toHaveBeenCalledWith({ requestedBy: 'scheduler', dryRun: true });
    await stop();
  });

  it('also runs the purge once BOOT_PURGE_DELAY_MS after boot, so a restart shorter than the interval still purges (lead)', async () => {
    vi.useFakeTimers();
    const stop = await startAnalysis(ctx({ dialerAnalysis: undefined, retention: { agencyRetentionDays: 400, purgeIntervalMs: 24 * 60 * 60 * 1000 } }));
    await vi.advanceTimersByTimeAsync(BOOT_PURGE_DELAY_MS - 1);
    expect(mocks.runPurge).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.runPurge).toHaveBeenCalledTimes(1);
    expect(mocks.runPurge).toHaveBeenCalledWith({ requestedBy: 'scheduler' });
    await stop();
  });

  it('stopping before the boot run cancels it (lead)', async () => {
    vi.useFakeTimers();
    const stop = await startAnalysis(ctx({ dialerAnalysis: undefined, retention: { agencyRetentionDays: 400, purgeIntervalMs: 24 * 60 * 60 * 1000 } }));
    await stop();
    await vi.advanceTimersByTimeAsync(BOOT_PURGE_DELAY_MS * 2);
    expect(mocks.runPurge).not.toHaveBeenCalled();
  });

  it('a purge that rejects (already running) is logged, not unhandled', async () => {
    vi.useFakeTimers();
    mocks.runPurge.mockRejectedValueOnce(new Error('already running'));
    const stop = await startAnalysis(ctx({ dialerAnalysis: undefined, retention: { agencyTranscriptRetentionDays: 30, purgeIntervalMs: 1000 } }));
    await expect(vi.advanceTimersByTimeAsync(1500)).resolves.toBeDefined();
    await stop();
  });
});

describe('plannedAnalysisWorkers (the children the D12 budget counts)', () => {
  const withProcesses = (over: Record<string, unknown> = {}) =>
    ctx({ dialerAnalysis: { enabled: true, pollIntervalMs: 60000, processes: 2 }, ...over }).config;

  it('counts ANALYSIS_WORKERS only when analysis is on and its transcriber and service can be built', () => {
    expect(plannedAnalysisWorkers(withProcesses())).toBe(2);
    expect(plannedAnalysisWorkers(ctx({ dialerAnalysis: { enabled: false, processes: 2 } }).config)).toBe(0);
    mocks.createTranscriber.mockReturnValueOnce(null);
    expect(plannedAnalysisWorkers(withProcesses())).toBe(0);
    mocks.createAnalysisService.mockReturnValueOnce(null);
    expect(plannedAnalysisWorkers(withProcesses())).toBe(0);
  });

  it('the factories run once per boot: startAnalysis reuses what the plan built', async () => {
    const config = withProcesses();
    expect(plannedAnalysisWorkers(config)).toBe(2);
    const stop = await startAnalysis({ config } as unknown as AppContext);
    expect(mocks.createTranscriber).toHaveBeenCalledTimes(1);
    expect(mocks.createAnalysisService).toHaveBeenCalledTimes(1);
    expect(mocks.createChildren).toHaveBeenCalledWith(expect.objectContaining({ count: 2 }));
    await stop();
  });
});

