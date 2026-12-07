import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// Predictive dialling, stage 1 (docs/predictive.md §6): the refresher that publishes every
// running campaign's rolling estimates as the `agency_predictive_*` gauges. Asserted against a
// real OTel collection (what an OTLP export carries), as the live-concurrency family is:
//
//   1. it publishes what the domain estimators compute from the window read and the agents'
//      Redis states, labelled by tenant and campaign;
//   2. a null estimate is ABSENT, never 0, while a real 0 (nobody busy) is published;
//   3. only the campaigns the read returns are published (the read is the running-only filter:
//      its SQL is held to it by the integration test), and a campaign that stops running leaves;
//   4. the agents' states come from ONE batch read, in the order of the campaigns' sessions;
//   5. a failing read is logged, never thrown out of the timer, and leaves the snapshot;
//   6. the refresher runs its first refresh at once (the boot refresh), inside the same
//      one-at-a-time guard as the interval's, so a slow boot read is never joined by another.
// ---------------------------------------------------------------------------

const { reader } = await vi.hoisted(async () => {
  const { installMetricReader } = await import('../../helpers/otel-metric-reader.js');
  return { reader: installMetricReader() };
});

const { logged } = vi.hoisted(() => ({
  logged: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('@magick-agency/observability', () => ({
  logger: logged,
  createChildLogger: () => logged,
}));

const { windows } = vi.hoisted(() => ({ windows: vi.fn() }));
vi.mock('../../../src/db/repositories/agency.repository.js', () => ({
  agencyPredictiveWindowRepository: { windows },
}));

const {
  busyAgentsOf, refreshPredictiveEstimates, resetPredictiveEstimatesMetricsState, startPredictiveEstimatesRefresh,
  PREDICTIVE_ESTIMATES_REFRESH_MS,
} = await import('../../../src/agency/predictive-estimates-metrics.js');
const { collectMetric } = await import('../../helpers/otel-metric-reader.js');
const { MIN_ESTIMATE_SAMPLES } = await import('@magick-agency/domain/predictive/estimates');
type PredictiveWindowRow = import('../../../src/db/repositories/agency.repository.js').PredictiveWindowRow;
type AgentLiveState = import('../../../src/agency/agent-state-machine.js').AgentLiveState;

const NOW = Date.parse('2026-12-06T10:00:00Z');
const HANDLES = Array.from({ length: MIN_ESTIMATE_SAMPLES }, (_, i) => (i + 1) * 10); // 10..200 s

function windowRow(over: Partial<PredictiveWindowRow> = {}): PredictiveWindowRow {
  return {
    tenant_id: 't1', campaign_id: 'c1',
    resolvedDials: 80, answeredDials: 20, unresolvedDials: 0,
    timeToAnswerSec: Array.from({ length: 20 }, (_, i) => i + 1),
    handleSec: HANDLES, wrapupSec: HANDLES.map(() => 10),
    session_ids: [],
    ...over,
  };
}

function live(state: AgentLiveState['state'], sinceAgoSec: number | null): AgentLiveState {
  return {
    state, attemptId: null, since: sinceAgoSec === null ? null : NOW - sinceAgoSec * 1000,
    manualCallId: null, softphone: false, inboundCallId: null, ring: false, pushOffer: false,
  };
}

async function series(name: string): Promise<Array<{ value: number; attrs: Record<string, string> }>> {
  return (await collectMetric(reader, name)).map((p) => ({ value: p.value, attrs: p.attributes as Record<string, string> }));
}

describe('predictive estimates refresher', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(NOW);
    windows.mockReset();
    logged.error.mockClear();
    logged.warn.mockClear();
    resetPredictiveEstimatesMetricsState();
  });
  afterEach(() => {
    vi.useRealTimers();
    resetPredictiveEstimatesMetricsState();
  });

  it('publishes each running campaign\'s estimates, labelled by tenant and campaign', async () => {
    windows.mockResolvedValue([windowRow({ session_ids: ['s1', 's2', 's3'] })]);
    const getMany = vi.fn().mockResolvedValue([
      live('on_call', 150), // talk over 150 s (handles 170..200 less a 10 s wrap-up): residuals 20..50, none within 15 s
      live('available', 5),
      live('wrapup', 4), // every wrap-up 10 s → 6 s left, certainly within 15 s
    ]);
    await refreshPredictiveEstimates({ getMany });

    expect(getMany).toHaveBeenCalledTimes(1);
    expect(getMany).toHaveBeenCalledWith(['s1', 's2', 's3']);
    const attrs = { tenant_id: 't1', campaign_id: 'c1' };
    expect(await series('agency_predictive_answer_probability')).toEqual([{ value: 0.25, attrs }]);
    expect(await series('agency_predictive_resolved_dials')).toEqual([{ value: 80, attrs }]);
    expect(await series('agency_predictive_time_to_answer_p50_seconds')).toEqual([{ value: 10, attrs }]);
    expect(await series('agency_predictive_time_to_answer_p90_seconds')).toEqual([{ value: 18, attrs }]);
    expect(await series('agency_predictive_answered_dials')).toEqual([{ value: 20, attrs }]);
    expect(await series('agency_predictive_handle_mean_seconds')).toEqual([{ value: 105, attrs }]);
    expect(await series('agency_predictive_handle_p50_seconds')).toEqual([{ value: 100, attrs }]);
    expect(await series('agency_predictive_handled_calls')).toEqual([{ value: 20, attrs }]);
    expect(await series('agency_predictive_busy_agents')).toEqual([{ value: 2, attrs }]);
    const free = await series('agency_predictive_agents_free_within_15s');
    expect(free).toHaveLength(1);
    expect(free[0]!.value).toBeCloseTo(1, 10);
    const next = await series('agency_predictive_next_free_seconds');
    expect(next).toHaveLength(1);
    expect(next[0]!.value).toBeCloseTo(6, 10);
  });

  it('publishes a null estimate as absent, never 0, and a real 0 as 0', async () => {
    windows.mockResolvedValue([windowRow({
      resolvedDials: MIN_ESTIMATE_SAMPLES - 1, answeredDials: 3, timeToAnswerSec: [1, 2, 3],
      handleSec: [60], wrapupSec: [0], session_ids: [],
    })]);
    await refreshPredictiveEstimates({ getMany: vi.fn().mockResolvedValue([]) });
    for (const name of [
      'agency_predictive_answer_probability', 'agency_predictive_time_to_answer_p50_seconds',
      'agency_predictive_time_to_answer_p90_seconds', 'agency_predictive_handle_mean_seconds',
      'agency_predictive_handle_p50_seconds', 'agency_predictive_next_free_seconds',
    ]) expect(await series(name), name).toEqual([]);
    const attrs = { tenant_id: 't1', campaign_id: 'c1' };
    expect(await series('agency_predictive_resolved_dials')).toEqual([{ value: MIN_ESTIMATE_SAMPLES - 1, attrs }]);
    expect(await series('agency_predictive_handled_calls')).toEqual([{ value: 1, attrs }]);
    expect(await series('agency_predictive_busy_agents')).toEqual([{ value: 0, attrs }]);
    expect(await series('agency_predictive_agents_free_within_15s')).toEqual([{ value: 0, attrs }]);
  });

  it('with busy agents and too few handled calls, the agents-freeing forecast is absent', async () => {
    windows.mockResolvedValue([windowRow({ handleSec: [60], wrapupSec: [0], session_ids: ['s1'] })]);
    await refreshPredictiveEstimates({ getMany: vi.fn().mockResolvedValue([live('on_call', 5)]) });
    expect(await series('agency_predictive_busy_agents')).toHaveLength(1);
    expect(await series('agency_predictive_agents_free_within_15s')).toEqual([]);
    expect(await series('agency_predictive_next_free_seconds')).toEqual([]);
  });

  it('a state read that failed as a whole publishes no busy or free-agent figures, never 0 busy', async () => {
    const { failedBatchRead } = await import('../../../src/agency/agent-state-machine.js');
    windows.mockResolvedValue([windowRow({ session_ids: ['s1', 's2'] })]);
    await refreshPredictiveEstimates({ getMany: vi.fn().mockResolvedValue(failedBatchRead(2)) });
    for (const name of [
      'agency_predictive_busy_agents', 'agency_predictive_agents_free_within_15s', 'agency_predictive_next_free_seconds',
    ]) expect(await series(name), name).toEqual([]);
    // The window's own figures are still published.
    expect(await series('agency_predictive_answer_probability')).toHaveLength(1);
    expect(await series('agency_predictive_handled_calls')).toHaveLength(1);
    // Agents all unknown (lapsed keys) is a reading: 0 busy, published.
    await refreshPredictiveEstimates({ getMany: vi.fn().mockResolvedValue([null, null]) });
    expect(await series('agency_predictive_busy_agents')).toEqual([{ value: 0, attrs: { tenant_id: 't1', campaign_id: 'c1' } }]);
  });

  it('publishes only the campaigns the read returns, and a campaign that stops running leaves', async () => {
    windows.mockResolvedValue([windowRow(), windowRow({ tenant_id: 't2', campaign_id: 'c2' })]);
    await refreshPredictiveEstimates({ getMany: vi.fn().mockResolvedValue([]) });
    expect((await series('agency_predictive_busy_agents')).map((s) => s.attrs.campaign_id).sort()).toEqual(['c1', 'c2']);
    windows.mockResolvedValue([windowRow({ tenant_id: 't2', campaign_id: 'c2' })]);
    await refreshPredictiveEstimates({ getMany: vi.fn().mockResolvedValue([]) });
    expect(await series('agency_predictive_busy_agents')).toEqual([{ value: 0, attrs: { tenant_id: 't2', campaign_id: 'c2' } }]);
  });

  it('reads every campaign\'s agents in one batch and hands each campaign its own', async () => {
    windows.mockResolvedValue([
      windowRow({ campaign_id: 'c1', session_ids: ['a', 'b'] }),
      windowRow({ campaign_id: 'c2', session_ids: [] }),
      windowRow({ campaign_id: 'c3', session_ids: ['c'] }),
    ]);
    // c1's two agents are free and c3's one is busy: a split that handed c3 the batch's head
    // (c1's agents) would publish c1: 0 and c3: 0.
    const getMany = vi.fn().mockResolvedValue([live('available', 1), live('available', 1), live('on_call', 1)]);
    await refreshPredictiveEstimates({ getMany });
    expect(getMany).toHaveBeenCalledTimes(1);
    expect(getMany).toHaveBeenCalledWith(['a', 'b', 'c']);
    const busy = Object.fromEntries((await series('agency_predictive_busy_agents')).map((s) => [s.attrs.campaign_id, s.value]));
    expect(busy).toEqual({ c1: 0, c2: 0, c3: 1 });
  });

  it('a failing read is logged, never thrown out of the timer, and leaves the snapshot to its TTL', async () => {
    windows.mockResolvedValue([windowRow()]);
    const getMany = vi.fn().mockResolvedValue([]);
    await refreshPredictiveEstimates({ getMany });
    windows.mockRejectedValue(new Error('pool down'));
    await expect(refreshPredictiveEstimates({ getMany })).rejects.toThrow('pool down');

    const handle = startPredictiveEstimatesRefresh({ getMany });
    try {
      // The boot run and the first interval's both fail.
      await vi.advanceTimersByTimeAsync(PREDICTIVE_ESTIMATES_REFRESH_MS);
      expect(logged.error).toHaveBeenCalledTimes(2);
      // The last good snapshot is still exported...
      expect(await series('agency_predictive_busy_agents')).toHaveLength(1);
      // ...until its 90 s TTL runs out.
      await vi.advanceTimersByTimeAsync(90_000);
      expect(await series('agency_predictive_busy_agents')).toEqual([]);
    } finally {
      handle.stop();
    }
  });

  it('never runs two refreshes at once: an interval that finds one still running is skipped', async () => {
    let finish!: (rows: never[]) => void;
    windows.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    windows.mockResolvedValue([]);
    const handle = startPredictiveEstimatesRefresh({ getMany: vi.fn().mockResolvedValue([]) });
    try {
      await vi.advanceTimersByTimeAsync(PREDICTIVE_ESTIMATES_REFRESH_MS * 3);
      // The boot read hangs: the next three intervals start nothing.
      expect(windows).toHaveBeenCalledTimes(1);
      expect(logged.warn).toHaveBeenCalledTimes(3);
      finish([]);
      await vi.advanceTimersByTimeAsync(PREDICTIVE_ESTIMATES_REFRESH_MS);
      expect(windows).toHaveBeenCalledTimes(2);
    } finally {
      handle.stop();
    }
  });

  it('a slow boot refresh is not joined by the first interval\'s, so an older read never lands last', async () => {
    // The boot read is slower than the interval. Were the first interval's read started beside
    // it, the newer read (c-new) would land first and the older boot read (c-boot) after it,
    // published last and stamped fresh.
    let finishBoot!: (rows: PredictiveWindowRow[]) => void;
    windows.mockImplementationOnce(() => new Promise((resolve) => { finishBoot = resolve; }));
    windows.mockResolvedValue([windowRow({ campaign_id: 'c-new' })]);
    const handle = startPredictiveEstimatesRefresh({ getMany: vi.fn().mockResolvedValue([]) });
    try {
      // The boot refresh starts at once, before any interval.
      expect(windows).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(PREDICTIVE_ESTIMATES_REFRESH_MS);
      // The first interval finds the boot read still running and starts nothing.
      expect(windows).toHaveBeenCalledTimes(1);
      expect(logged.warn).toHaveBeenCalledTimes(1);
      finishBoot([windowRow({ campaign_id: 'c-boot' })]);
      await vi.advanceTimersByTimeAsync(0);
      expect((await series('agency_predictive_busy_agents')).map((s) => s.attrs.campaign_id)).toEqual(['c-boot']);
      // The next interval reads afresh, and its reading replaces the boot one.
      await vi.advanceTimersByTimeAsync(PREDICTIVE_ESTIMATES_REFRESH_MS);
      expect(windows).toHaveBeenCalledTimes(2);
      expect((await series('agency_predictive_busy_agents')).map((s) => s.attrs.campaign_id)).toEqual(['c-new']);
    } finally {
      handle.stop();
    }
  });

  it('refreshes at once, then on its interval until stopped', async () => {
    windows.mockResolvedValue([]);
    const handle = startPredictiveEstimatesRefresh({ getMany: vi.fn().mockResolvedValue([]) });
    expect(windows).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(PREDICTIVE_ESTIMATES_REFRESH_MS * 2);
    expect(windows).toHaveBeenCalledTimes(3);
    handle.stop();
    await vi.advanceTimersByTimeAsync(PREDICTIVE_ESTIMATES_REFRESH_MS * 2);
    expect(windows).toHaveBeenCalledTimes(3);
  });
});

describe('busyAgentsOf', () => {
  it('counts on_call as a call and wrapup as a wrap-up, with the seconds since the transition', () => {
    expect(busyAgentsOf([live('on_call', 30), live('wrapup', 4)], NOW)).toEqual([
      { phase: 'call', elapsedSec: 30 }, { phase: 'wrapup', elapsedSec: 4 },
    ]);
  });

  it('leaves out reserved, available, break, offline and lapsed keys', () => {
    expect(busyAgentsOf([
      live('reserved', 3), live('available', 3), live('break', 3), live('offline', 3), null,
    ], NOW)).toEqual([]);
  });

  it('reads a missing since as 0 s, and a since in the future as 0 s', () => {
    expect(busyAgentsOf([live('on_call', null), live('wrapup', -20)], NOW)).toEqual([
      { phase: 'call', elapsedSec: 0 }, { phase: 'wrapup', elapsedSec: 0 },
    ]);
  });
});
