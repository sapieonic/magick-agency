/**
 * ─── THE BRAKE, LIVE: PER PREDICTIVE CAMPAIGN THIS PROCESS LEADS (docs/predictive.md PD8, PD9, PD10) ─
 *
 * The pure brake (`@magick-agency/domain/predictive/brake`) run on its cadence for every predictive
 * campaign the pacing engine leads and finds running, held in memory and never shared: a new
 * leader (a failover, a restart, a resume) starts at `initialBrakeState()`, 1:1, and climbs from
 * there, as a campaign starting predictive does.
 *
 * What the pacing tick tells it ({@link PredictivePacingState.observe}, every full tick of a
 * predictive campaign whose agents' states were read): the path the tick took (ring first, or 1:1
 * and why, `predictive/runtime-conditions.ts`), the free agents (`available`, after the inbound
 * hold-back: the agents a pooled answer could be joined to) and the agents on the campaign (PD9's
 * count). A tick whose state read failed as a whole tells it nothing.
 *
 * Its cadence ({@link PredictivePacingState.cadence}, every {@link BRAKE_ADJUST_MS}, the engine's
 * timer):
 *  - **adjust** (PD8's 15 s rule): `adjustBrake` with the last observation's free agents, the
 *    customers who waited (`PooledDialer.takeNoAgentAnswers`: the answers that found nobody since
 *    the last adjustment; the live system does not queue a customer, so these are the customers who
 *    waited) and the agents (PD9). On a 1:1 path for a PD10 reason the agents are given as 0, so
 *    the ratio is held at 1 (`agents_below_minimum`) and climbs from 1 once predictive can run
 *    again, PR10's rule for PD9 applied to PD10 too. A campaign with no observation since the last
 *    adjustment is not adjusted (its waiting customers stay counted for the next).
 *  - **check** (PD8's minute rules), at the first cadence and then every {@link BRAKE_CHECK_MS}:
 *    one statement for every campaign (`agencyPredictiveBrakeRepository.counts`); a failure reads
 *    as NaN counts, which `checkBrake` turns into no change (`counts_unreadable`), so a failed read
 *    never releases a 1:1 hold.
 *  - **publish**: `setAgencyPredictivePacing`, the whole snapshot.
 *
 * Forgotten when the campaign is no longer led, running or predictive (the engine's call).
 */
import { effectiveAbandonmentLimits } from '../../dialling-policy/abandonment.js';
import {
  adjustBrake,
  brakeRatio,
  brakeSettings,
  checkBrake,
  initialBrakeState,
  type AbandonCounts,
  type BrakeSettings,
  type BrakeState,
} from '@magick-agency/domain/predictive/brake';
import { abandonmentRatePct } from '@magick-agency/domain/abandonment-predicate';
import type { AgencyPredictiveHoldReason, AgencyPredictiveOneToOneReason } from '@magick-agency/contracts/agency';
import {
  setAgencyPredictivePacing,
  type AgencyPredictivePacingSample,
} from '@magick-agency/observability/metrics/agency';
import { createChildLogger } from '@magick-agency/observability';
import type { AgencyCampaignRecord } from '../../db/models/agency.model.js';
import type { BrakeCounts } from '../../db/repositories/agency.repository.js';

const log = createChildLogger({ component: 'agency-predictive-brake' });

/** PD8: the 15 s adjustment, also the cadence the snapshot is published on. */
export const BRAKE_ADJUST_MS = 15_000;
/** PD8: the minute check. */
export const BRAKE_CHECK_MS = 60_000;

/**
 * How long ringing calls must stay over the allowance before the surplus is cancelled (the
 * surplus rule's time half, {@link surplusToCancel}). Proposed, pending Manas.
 */
export const SURPLUS_CANCEL_HOLD_MS = 2_000;

/** Float error (1.15 × 100) must not cost a call: as `PredictivePacing`. */
const FLOAT_EPSILON = 1e-9;

/** What a tick saw of a predictive campaign. */
export interface PredictiveObservation {
  /** Why it dials 1:1 now, or null: it rings first. */
  oneToOne: AgencyPredictiveOneToOneReason | null;
  /** Available agents after the inbound hold-back. */
  freeAgents: number;
  /** Agents on the campaign and not on a break (PD9). */
  agents: number;
}

interface Entry {
  tenantId: string;
  campaignId: string;
  timezone: string | null;
  settings: BrakeSettings;
  brake: BrakeState;
  /** The latest observation, and whether one arrived since the last adjustment. */
  observed: PredictiveObservation | null;
  fresh: boolean;
  /** Today's abandoned rate from the last check, percent; null with nothing answered or unread. */
  dayPct: number | null;
  /** Engine clock: since when ringing has been over the allowance (surplus rule), or null. */
  excessSince: number | null;
  /**
   * A tick has seen the campaign at 1:1 (PD9 or PD10) since the last adjustment: the next
   * adjustment sets the ratio to 1 whatever the latest tick saw, so a spell shorter than the 15 s
   * cadence still restarts the climb from 1 (PR10, PR20).
   */
  fellBack: boolean;
  /** Whether a minute check has judged this campaign yet: a new one is checked at its first cadence. */
  checked: boolean;
  /**
   * The last minute check halved the ratio by the burst rule (PD8): held until the next check
   * judges the minute again (the 15 s rule overwrites the brake's own `reason` in between).
   */
  burst: boolean;
}

/** What the state reads from outside: the clock, the counts statement, the waiting customers. */
export interface PredictivePacingDeps {
  now: () => number;
  counts: (campaigns: ReadonlyArray<{ id: string; timezone: string | null }>) => Promise<Map<string, BrakeCounts>>;
  /** `PooledDialer.takeNoAgentAnswers`. */
  takeWaiting: (campaignId: string) => number;
}

/**
 * The brake's settings from the campaign's columns (§5); a missing one reads as its default.
 *
 * `tenantMaxAbandonmentPct` (SEC18): the tenant's maximum pause limit. When the campaign's own
 * pause limit is above it, the campaign runs at the maximum, and its target is kept under that
 * (`effectiveAbandonmentLimits`): a target the clipped limit no longer sits above is put at two
 * thirds of it. Absent (the stats reads), the campaign's own target.
 */
export function brakeSettingsOf(
  campaign: Pick<AgencyCampaignRecord, 'predictive_ceiling' | 'predictive_target_abandoned_pct' | 'predictive_min_agents'>
    & Partial<Pick<AgencyCampaignRecord, 'abandonment_ceiling_pct'>>,
  tenantMaxAbandonmentPct?: number,
): BrakeSettings {
  let targetAbandonedPct = num(campaign.predictive_target_abandoned_pct);
  const pauseLimit = num(campaign.abandonment_ceiling_pct);
  if (tenantMaxAbandonmentPct !== undefined && pauseLimit !== undefined && targetAbandonedPct !== undefined) {
    targetAbandonedPct = effectiveAbandonmentLimits(pauseLimit, targetAbandonedPct, tenantMaxAbandonmentPct).targetPct;
  }
  return brakeSettings({
    ceiling: num(campaign.predictive_ceiling),
    targetAbandonedPct,
    minimumAgents: num(campaign.predictive_min_agents),
  });
}

function num(v: unknown): number | undefined {
  // `double precision` and `numeric` columns can arrive as strings from pg.
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
}

const UNREAD: AbandonCounts = Object.freeze({ answered: Number.NaN, abandoned: Number.NaN });

/** What a tick tells the surplus rule ({@link surplusToCancel}, {@link PredictivePacingState.surplus}). */
export interface SurplusInput {
  ringing: number;
  /** Of `ringing`, the dials placed: those the dialler may hang up now. */
  cancellable: number;
  ratio: number;
  freeAgents: number;
  cancelsRinging: boolean;
}

/**
 * The surplus rule (stage 5): how many ringing pooled calls to cancel now.
 *
 *   allowed = FLOOR(ratio × (free + 1))
 *
 * one free agent's worth of calls above the brake's own `FLOOR(ratio × free)` (PR11), so the
 * ordinary wobble (an answer takes one free agent and leaves the calls ringing for it a moment
 * over the allowance) cancels nothing; and only once ringing has stayed over `allowed` for
 * {@link SURPLUS_CANCEL_HOLD_MS}, so an agent who drops for a moment and comes back does not cost
 * a cancel and a redial. Then everything over `allowed` is cancelled, the most recently placed
 * first (the dialler's order). Never on a carrier that cannot cancel a ringing call
 * (`cancelsRinging` false): there the calls ring out. Pure.
 *
 * `ringing` counts the dials still being placed (pacing's sum does, PR11), but those cannot be
 * hung up yet (the carrier's call id is not known): at most `cancellable` (the ringing dials
 * placed) go now. An excess that outlasted the hold and could not all be cancelled keeps its
 * clock, so the rest goes at the first tick that finds it placed and still over `allowed`, not
 * after another full hold (PR21). Only an excess cancelled in full, or one gone, restarts it.
 */
export function surplusToCancel(input: SurplusInput & {
  excessSince: number | null;
  now: number;
}): { cancel: number; excessSince: number | null } {
  if (!input.cancelsRinging) return { cancel: 0, excessSince: null };
  const allowed = Math.floor(input.ratio * (Math.max(0, input.freeAgents) + 1) + FLOAT_EPSILON);
  const excess = input.ringing - allowed;
  if (!(excess > 0)) return { cancel: 0, excessSince: null };
  if (input.excessSince === null) return { cancel: 0, excessSince: input.now };
  if (input.now - input.excessSince < SURPLUS_CANCEL_HOLD_MS) {
    return { cancel: 0, excessSince: input.excessSince };
  }
  const cancel = Math.min(excess, Math.max(0, input.cancellable));
  return { cancel, excessSince: cancel < excess ? input.excessSince : null };
}

/**
 * Pooled dials one tick placed beyond the free agents: the calls in flight above the free agents
 * after the tick, less those above them before it. With `r` ringing and `f` free at the plan and
 * `d` dials placed, `MAX(0, r + d − f) − MAX(0, r − f)`. Summed over ticks, every call in flight
 * above the free agents is counted once, by the tick that placed it.
 */
export function surplusPlaced(ringing: number, placed: number, freeAgents: number): number {
  return Math.max(0, ringing + placed - freeAgents) - Math.max(0, ringing - freeAgents);
}

export class PredictivePacingState {
  private readonly entries = new Map<string, Entry>();
  private lastCheckAt = Number.NEGATIVE_INFINITY;
  /** One cadence at a time: a slow counts read is not joined by the next interval's. */
  private running = false;

  constructor(private readonly deps: PredictivePacingDeps) {}

  /** Start a campaign at 1:1, or refresh its settings and zone from its row (and its tenant's maximum pause limit, SEC18). */
  track(campaign: AgencyCampaignRecord, tenantMaxAbandonmentPct?: number): void {
    const settings = brakeSettingsOf(campaign, tenantMaxAbandonmentPct);
    const entry = this.entries.get(campaign.id);
    if (entry) {
      entry.settings = settings;
      entry.timezone = campaign.default_timezone ?? null;
      return;
    }
    this.entries.set(campaign.id, {
      tenantId: campaign.tenant_id, campaignId: campaign.id, timezone: campaign.default_timezone ?? null,
      settings, brake: initialBrakeState(), observed: null, fresh: false, dayPct: null, excessSince: null,
      fellBack: false, checked: false, burst: false,
    });
  }

  forget(campaignId: string): void {
    // Published at once without it: a campaign paused, stopped or given up stops reporting now,
    // not when the snapshot's 90 s expiry or the next cadence comes round (final review).
    if (this.entries.delete(campaignId)) this.publish();
  }

  /** The tick's observation (see the module note). */
  observe(campaignId: string, observation: PredictiveObservation): void {
    const entry = this.entries.get(campaignId);
    if (!entry) return;
    entry.observed = observation;
    entry.fresh = true;
    if (observation.oneToOne !== null) entry.fellBack = true;
  }

  /** The ratio pacing rings by now: `brakeRatio` (1 while held, or under the minimum, PD9). */
  ratio(campaignId: string, agents: number): number {
    const entry = this.entries.get(campaignId);
    if (!entry) return 1;
    return brakeRatio(entry.brake, agents, entry.settings);
  }

  /** The surplus rule for this tick ({@link surplusToCancel}), remembering its clock. */
  surplus(campaignId: string, input: SurplusInput): number {
    const entry = this.entries.get(campaignId);
    if (!entry) return 0;
    const decided = surplusToCancel({ ...input, excessSince: entry.excessSince, now: this.deps.now() });
    entry.excessSince = decided.excessSince;
    return decided.cancel;
  }

  /**
   * The campaign's calls per free agent as published ({@link samples}: 1 on a 1:1 path), for the
   * campaign stats' `predictive.ratio`; null when this process does not track it (not led here, not
   * running, not predictive: PR18, the brake is the leader's alone).
   */
  ratioNow(campaignId: string): number | null {
    const entry = this.entries.get(campaignId);
    if (!entry) return null;
    return this.sampleOf(entry).ratio;
  }

  /**
   * Why the brake itself holds the campaign back now, for the campaign stats'
   * `predictive.hold_reason`: `day_over_target` while today's abandoned rate is over the target
   * (held at 1:1 until it is back under, PD8), else `burst` when the last minute check halved the
   * ratio (more than half of the last minute's answers abandoned), else null. Null too where this
   * process does not track the campaign (PR18).
   */
  holdReasonNow(campaignId: string): AgencyPredictiveHoldReason | null {
    const entry = this.entries.get(campaignId);
    if (!entry) return null;
    if (entry.brake.heldAtOne) return 'day_over_target';
    return entry.burst ? 'burst' : null;
  }

  /** Tests and the diagnostics: a campaign's brake state. */
  brakeOf(campaignId: string): BrakeState | null {
    return this.entries.get(campaignId)?.brake ?? null;
  }

  /** One cadence: adjust, check when due, publish. Never rejects. */
  async cadence(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const now = this.deps.now();
      for (const entry of this.entries.values()) this.adjust(entry, now);
      if (now - this.lastCheckAt >= BRAKE_CHECK_MS) {
        this.lastCheckAt = now;
        await this.check([...this.entries.values()]);
      } else {
        // A campaign started (or re-led, PR18) since the last check is judged now, not up to a
        // minute later: a day already over its target holds it at 1:1 from its first cadence. Only
        // those: a second check inside the minute would apply the burst rule twice to one minute.
        const unchecked = [...this.entries.values()].filter((e) => !e.checked);
        if (unchecked.length > 0) await this.check(unchecked);
      }
      this.publish();
    } catch (err) {
      log.error({ err }, 'Predictive brake cadence failed');
    } finally {
      this.running = false;
    }
  }

  private adjust(entry: Entry, now: number): void {
    if (!entry.fresh || !entry.observed) return;
    entry.fresh = false;
    let waiting = 0;
    try {
      waiting = this.deps.takeWaiting(entry.campaignId);
    } catch (err) {
      log.warn({ err, campaignId: entry.campaignId }, 'Could not read the answers that found no agent — counting none');
    }
    const { freeAgents, agents } = entry.observed;
    // Any 1:1 seen since the last adjustment (PD9 or PD10, even one tick of it) holds the ratio at 1
    // for this adjustment: 0 agents is under every minimum (0096 keeps it at 1 or more), which is
    // `adjustBrake`'s own PD9 rule. Ring first again, it climbs from 1 (PR10, PR20).
    const fellBack = entry.fellBack;
    entry.fellBack = false;
    entry.brake = adjustBrake(entry.brake, { atMs: now, freeAgents, waiting, agents: fellBack ? 0 : agents }, entry.settings);
  }

  private async check(entries: readonly Entry[]): Promise<void> {
    if (entries.length === 0) return;
    for (const entry of entries) entry.checked = true;
    let counts: Map<string, BrakeCounts> | null = null;
    try {
      counts = await this.deps.counts(entries.map((e) => ({ id: e.campaignId, timezone: e.timezone })));
    } catch (err) {
      log.warn({ err, campaigns: entries.length }, 'Could not read the brake\'s abandoned counts — the brake holds where it is');
    }
    for (const entry of entries) {
      // A campaign forgotten while the read was out is not brought back.
      if (this.entries.get(entry.campaignId) !== entry) continue;
      const own = counts?.get(entry.campaignId);
      const today = own?.today ?? UNREAD;
      const lastMinute = own?.lastMinute ?? UNREAD;
      entry.brake = checkBrake(entry.brake, today, lastMinute, entry.settings);
      // Counts not read judge nothing: the last burst reading stands until a check can read them.
      if (entry.brake.reason !== 'counts_unreadable') entry.burst = entry.brake.reason === 'burst_halved';
      // Published only from the brake's own gate (50 answered today, PD8): a rate over a handful of
      // answers (1 abandoned of 3) is noise the brake ignores, and the near-target alert must too.
      entry.dayPct = own && own.today.answered >= entry.settings.enforceFromAnswered ? abandonmentRatePct(own.today) : null;
    }
  }

  /** The snapshot as published (also what tests read). */
  samples(): AgencyPredictivePacingSample[] {
    return [...this.entries.values()].map((entry) => this.sampleOf(entry));
  }

  private sampleOf(entry: Entry): AgencyPredictivePacingSample {
    const oneToOne = entry.observed?.oneToOne ?? null;
    return {
      tenant_id: entry.tenantId,
      campaign_id: entry.campaignId,
      ratio: oneToOne === null ? brakeRatio(entry.brake, entry.observed?.agents ?? 0, entry.settings) : 1,
      oneToOneReason: oneToOne,
      dayAbandonedPct: entry.dayPct,
      targetAbandonedPct: entry.settings.targetAbandonedPct,
    };
  }

  private publish(): void {
    setAgencyPredictivePacing(this.samples());
  }
}
