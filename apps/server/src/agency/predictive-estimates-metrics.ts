import { createChildLogger } from '@magick-agency/observability';
import { AGENCY_LIVE_CONCURRENCY_REFRESH_MS } from '@magick-agency/domain/timers';
import {
  estimateCampaign,
  type BusyAgent,
  type CampaignEstimates,
} from '@magick-agency/domain/predictive/estimates';
import {
  agencyPredictiveWindowRepository,
  type PredictiveWindowRow,
} from '../db/repositories/agency.repository.js';
import {
  setAgencyPredictiveEstimates,
  resetAgencyPredictiveEstimates,
  type AgencyPredictiveEstimateSample,
} from '@magick-agency/observability/metrics/agency';
import { batchReadFailed, type AgentLiveState, type AgentStateMachine } from './agent-state-machine.js';

const log = createChildLogger({ component: 'agency-predictive-estimates' });

/**
 * ─── PREDICTIVE DIALLING, STAGE 1: MEASURE ──────────────────────────────────
 *
 * docs/predictive.md §6, stage 1 (PD11: measure before changing anything). Every running
 * campaign's rolling estimates, published as the `agency_predictive_*` gauges
 * (`@magick-agency/observability/metrics/agency`): the chance a dial is answered, the time to
 * answer, the handle time, and when its busy agents will be free. The definitions are the pure
 * estimators' (`@magick-agency/domain/predictive/estimates`); this module only reads and publishes.
 *
 * **Nothing reads these in process, and nothing may come to.** No dial, pause or pacing decision
 * depends on them; the brake gets its own inputs from the pacing tick and its counts read
 * (`pacing/predictive-pacing-state.ts`), not from a metrics read that can fail on a timer.
 *
 * The sibling of `live-concurrency-metrics.ts` and the same shape: a timer, one read, a whole
 * snapshot replaced, expiry at collection. Per interval it costs ONE statement for every running
 * campaign (`AgencyPredictiveWindowRepository.windows`, which carries each campaign's live
 * sessions) and ONE pipelined Redis read of those sessions' states (`AgentStateMachine.getMany`).
 */

/** How often the estimates are refreshed: the live-concurrency cadence, also the brake's 15 s (PD8). */
export const PREDICTIVE_ESTIMATES_REFRESH_MS = AGENCY_LIVE_CONCURRENCY_REFRESH_MS;

/**
 * The agents a forecast waits on: those `on_call` (talk left, then a whole wrap-up) or in
 * `wrapup` (only wrap-up left), with how long they have been in that state. `since` is restamped
 * on each transition, so an agent's `on_call` clock starts at the bridge and its `wrapup` clock at
 * the wrap-up's start. A pre-`since` key reads as 0 s elapsed.
 *
 * Not busy, deliberately: `reserved` (a power campaign's agent waiting on a dial: the call has not
 * connected, so there is no handle time to forecast; it comes back when the dial ends unanswered,
 * or goes `on_call`), `available`, `break` (the soft phone's calls included), `offline`, and a
 * session whose key has lapsed (null). An agent on an inbound call is `on_call` and is counted,
 * forecast from the campaign's outbound calls: the nearest samples there are.
 */
export function busyAgentsOf(states: ReadonlyArray<AgentLiveState | null>, nowMs: number): BusyAgent[] {
  const busy: BusyAgent[] = [];
  for (const live of states) {
    if (live?.state !== 'on_call' && live?.state !== 'wrapup') continue;
    const elapsedSec = live.since === null ? 0 : Math.max(0, (nowMs - live.since) / 1000);
    busy.push({ phase: live.state === 'on_call' ? 'call' : 'wrapup', elapsedSec });
  }
  return busy;
}

/**
 * One campaign's estimates as the gauges' sample. With the agents' states unread (`statesRead`
 * false: the batch read failed as a whole) the three figures made from them are left out for this
 * interval: busy as NaN (the family skips a non-finite value: absent, never 0) and the two
 * forecasts null. Reading every agent as unknown would publish "0 busy, 0 free within 15 s", a
 * reading of a floor nobody read (phase 1's known gap, closed in phase 2).
 */
function toSample(row: PredictiveWindowRow, e: CampaignEstimates, statesRead: boolean): AgencyPredictiveEstimateSample {
  const sample: AgencyPredictiveEstimateSample = { tenant_id: row.tenant_id, campaign_id: row.campaign_id, ...e };
  if (statesRead) return sample;
  return { ...sample, busyAgents: Number.NaN, agentsFreeWithinSec: null, nextFreeSec: null };
}

/**
 * The estimates of every campaign in `windows`, given every session's live state (in the order
 * of the campaigns' `session_ids`, flattened). It runs on the main process, which also carries
 * call audio, so it gives the event loop back between campaigns: one campaign's estimate is a few
 * milliseconds, about 15 for 200 busy agents (`estimateCampaign`), never all of them in one go.
 */
async function estimatesOf(
  windows: readonly PredictiveWindowRow[],
  states: ReadonlyArray<AgentLiveState | null>,
  nowMs: number,
  statesRead: boolean,
): Promise<AgencyPredictiveEstimateSample[]> {
  let at = 0;
  const out: AgencyPredictiveEstimateSample[] = [];
  for (const row of windows) {
    if (out.length > 0) await new Promise<void>((resolve) => setImmediate(resolve));
    const own = states.slice(at, at + row.session_ids.length);
    at += row.session_ids.length;
    out.push(toSample(row, estimateCampaign(row, busyAgentsOf(own, nowMs)), statesRead));
  }
  return out;
}

/** The reader the refresher needs: the state machine's one pipelined batch read. */
export type PredictiveAgentReader = Pick<AgentStateMachine, 'getMany'>;

/**
 * Read, estimate, publish. Throws when the window read fails, leaving the last snapshot to its
 * TTL (the timer logs it); `getMany` never throws (an agent it cannot read is null, not busy). A
 * batch read that failed as a whole (`batchReadFailed`) still publishes the window's figures, but
 * none of the three made from the agents' states ({@link toSample}).
 */
export async function refreshPredictiveEstimates(agents: PredictiveAgentReader): Promise<void> {
  const windows = await agencyPredictiveWindowRepository.windows();
  const states = await agents.getMany(windows.flatMap((w) => w.session_ids));
  const statesRead = !batchReadFailed(states);
  if (!statesRead) log.warn({ campaigns: windows.length }, 'Could not read the agents\' states — publishing no busy or free-agent figures this interval');
  const samples = await estimatesOf(windows, states, Date.now(), statesRead);
  setAgencyPredictiveEstimates(samples);
  log.debug({ campaigns: samples.length }, 'Refreshed predictive estimates');
}

/** Test seam — the module-level snapshot in `metrics/agency.ts` leaks between cases. */
export function resetPredictiveEstimatesMetricsState(): void {
  resetAgencyPredictiveEstimates();
}

/**
 * Refresh once now, then periodically. The returned handle stops it; `unref` so it never holds the
 * process open. A failure is logged and the snapshot left untouched: its own TTL decides how long
 * the last good reading may still be believed.
 *
 * The boot refresh is the first run here, not a separate call beside the timer: series absent for
 * an interval after every deploy look like the staleness this family exists to show, and a boot
 * read outside the one-at-a-time guard could be joined by the first interval's, the older of the
 * two then published last and stamped fresh.
 */
export function startPredictiveEstimatesRefresh(
  agents: PredictiveAgentReader,
  intervalMs: number = PREDICTIVE_ESTIMATES_REFRESH_MS,
): { stop: () => void } {
  // One refresh at a time: a read slower than the interval (Postgres under load) is not joined by
  // another every 15 s, each holding a pool connection the dial path shares. The interval it
  // overran is skipped, and the snapshot's TTL says how long the last reading may be believed.
  let running = false;
  const run = (): void => {
    if (running) {
      log.warn('Predictive estimates refresh still running — skipping this interval');
      return;
    }
    running = true;
    void refreshPredictiveEstimates(agents)
      .catch((err) => log.error({ err }, 'Failed to refresh predictive estimates'))
      .finally(() => { running = false; });
  };
  run();
  const timer = setInterval(run, intervalMs);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}
