/**
 * Metric declarations for the agency dialer runtime, declared through
 * ../metric-instruments.js and ../meter.js.
 */
import { meter } from '../meter.js';
import { counter, gauge, histogram, observableGauge, type GaugeObserver } from '../metric-instruments.js';

// ── S3 metrics ────────────────────────────────────────────
// Names, labels and buckets are charted by the platform overview dashboard. Read by
// `getFileStream` / `headFile`, the two S3 functions in `apps/server/src/storage/s3.ts`
// (decision B14). The histogram is `unit: 's'` like the other duration histograms here;
// these instruments have no `startTimer` wrapper, so the one timed caller (`headFile`)
// measures and `observe`s.
export const s3OperationsTotal = counter<'operation' | 'status'>(meter, 's3_operations_total', {
  description: 'Total S3 operations',
});

export const s3OperationDurationSeconds = histogram<'operation'>(meter, 's3_operation_duration_seconds', {
  description: 'S3 operation duration in seconds',
  unit: 's',
  buckets: [0.05, 0.1, 0.5, 1, 2, 5],
});

// ── Agency runtime metrics ───────────────────────────────────────────────
// Deliberately absent: an hourly attempt-batch billing series (there is no attempt
// batcher), and `agency_dnc_synced` plus the DNC outbox series (there is no Redis DNC
// set or outbox — decision B8).

// ─── Agency dialer: the compliance abandonment metric ────────────────────────
//
// Two counters and a three-gauge window, and the split is the point.
//
// The COUNTERS are process-local and event-driven: incremented where the dialer
// observes the carrier answering and where it settles an attempt `abandoned`.
// They reset on restart, as every in-process counter does.
//
// The WINDOW gauges are derived from `agency_call_attempts` by SQL and survive a
// restart, because a rolling 24h regulatory number cannot be reconstructed from
// a process that has just started. **That is not an implementation detail — it is
// what makes an independent cross-check meaningful.** A counter audited against a table
// number derived from the same write agrees perfectly and proves nothing, which
// is exactly how an abandonment metric once went unnoticed returning 0 for
// months. Do not re-point either side at the other's source.

/**
 * The compliance denominator. Read it with the first-increment arm, never a plain
 * `rate()`/`increase()`: a series is born at 1 on each campaign's first answer after each
 * release (`service_version` is a label too), and those functions drop that first sample
 * ({@link agencyAbandonedReasonTotal} says why, and why the series are not pre-created at 0).
 */
export const agencyAnsweredTotal = counter<'tenant_id' | 'campaign_id'>(meter, 'agency_answered_total', {
  description: 'Agency dialer attempts the carrier reported answered',
});

/**
 * The compliance numerator. Read it with the first-increment arm, never a plain
 * `rate()`/`increase()`, for the same reason as {@link agencyAnsweredTotal}.
 */
export const agencyAbandonedTotal = counter<'tenant_id' | 'campaign_id'>(meter, 'agency_abandoned_total', {
  description: 'Agency dialer attempts a customer answered that reached no agent',
});

/**
 * ─── THE 24h WINDOW: the rate AND both of its terms ─────────────────────────────
 *
 * Deliberately three series rather than one. A rate alone cannot distinguish
 * 1-abandoned-of-1 from 30-of-3000, and the auto-pause guardrail
 * reads this: pausing a campaign because its first call of the day was
 * abandoned would be a self-inflicted outage. Same lesson as `no_balance_row` —
 * facts that are distinguishable in the data must not be collapsed into one
 * series on the way out.
 *
 * These three must be exported over OTLP, because Grafana Cloud is fed by OTLP and
 * not by scraping :9090; a series visible only on the scrape is invisible there,
 * and these are the numbers a compliance reviewer asks for. Be exact about the
 * exposure: the auto-pause guardrail is NOT blinded by that (it reads the same SQL rows
 * `publishAbandonmentMetrics` is handed), and there is at present **no dashboard
 * panel and no alert rule on any of these three names** — grep the repo,
 * `grafana/` included. The series are reachable by one; somebody still has to
 * build it.
 *
 * **A snapshot setter, not three per-label setters, and that is the whole
 * shape.** The window is republished in full on every refresh, so "which
 * campaigns are still in the window" is a property of the array, not something a
 * caller has to remember to unwind — replacing it wholesale drops a campaign that
 * aged out for free. Per-label setters would need every caller to remove the
 * labels it no longer publishes, and would fail silently when one forgot: a
 * gauge whose backing state is never pruned keeps reporting a campaign's last
 * rate forever, the stale-number-pauses-the-wrong-campaign failure.
 */
export type AgencyAbandonmentSample = {
  tenant_id: string;
  campaign_id: string;
  answered: number;
  abandoned: number;
  /**
   * `null` means NOT PUBLISHABLE, and the callback below omits it rather than
   * observing 0. "No answered calls yet" and "0% abandoned" are different
   * answers, and an alert rule can only tell them apart if we decline to invent
   * the second.
   */
  ratePct: number | null;
};

/**
 * How long a published window stays exportable without a refresh.
 *
 * ── Why a compliance gauge needs an expiry at all ───────────────────────────
 *
 * `publishAbandonmentMetrics` is only reached after `window24h()` SUCCEEDS. If
 * that query starts failing — a permission change, a timeout, a degraded replica
 * — the refresh loop logs and returns, `enforceAbandonmentCeiling` correctly
 * goes inert on the same rows, and without an expiry these three gauges would go
 * on exporting the last good snapshot on every collection, indefinitely.
 *
 * That is the dangerous direction. A campaign at 2.1% when the snapshot landed
 * climbs past its ceiling; the guardrail is silent; the metric keeps asserting
 * compliance; and nothing distinguishes it from a healthy quiet system. Absence
 * does distinguish it — `no_data` is a state a rule can fire on, a stale
 * reassuring number is not.
 *
 * Same reasoning and same mechanism as `DNC_SYNCED_TTL_MS` below, which spells
 * out that a stale sample is still a sample. The first version of this fix
 * omitted it and copied only the shape of that precedent, not its lesson.
 *
 * Sized well above the refresh cadence so an ordinary blip does not blank the
 * series: several missed refreshes have to accumulate before the window drops.
 */
const ABANDONMENT_WINDOW_TTL_MS = 20 * 60_000;

let _agencyAbandonmentWindow: readonly AgencyAbandonmentSample[] = [];
let _agencyAbandonmentWindowAt = 0;

/**
 * Replace the exported 24h window.
 *
 * Deliberately a whole-array replace: see the block comment above. Cannot throw
 * (a plain assignment).
 *
 * The array is COPIED. The one caller today builds a fresh array and never
 * mutates it, so this fixes no live bug; it is that this module is the most
 * widely imported in the repo, `readonly` constrains only our view of the
 * caller's array rather than the caller's own handle on it, and a future caller
 * retaining and mutating one would corrupt the exported compliance window with
 * nothing failing anywhere. The DNC precedent sidesteps aliasing the same way,
 * by copying into a map.
 */
export function setAgencyAbandonmentWindow(samples: readonly AgencyAbandonmentSample[]): void {
  _agencyAbandonmentWindow = [...samples];
  _agencyAbandonmentWindowAt = Date.now();
}

/** Test seam — the module-level snapshot would otherwise leak between cases. */
export function resetAgencyAbandonmentWindow(): void {
  _agencyAbandonmentWindow = [];
  _agencyAbandonmentWindowAt = 0;
}

/**
 * The window to export right now, or empty once it has gone stale.
 *
 * Expiry is applied at collection rather than on a timer of its own, exactly as
 * `agency_dnc_synced` does it: collection is already periodic, so this is the
 * one place that is free. All three callbacks read through here, so the rate and
 * its two terms can never disagree about whether the window is still valid.
 */
function liveAbandonmentWindow(): readonly AgencyAbandonmentSample[] {
  if (_agencyAbandonmentWindowAt === 0) return [];
  if (Date.now() - _agencyAbandonmentWindowAt > ABANDONMENT_WINDOW_TTL_MS) return [];
  return _agencyAbandonmentWindow;
}

observableGauge<'tenant_id' | 'campaign_id'>(meter, 'agency_abandonment_rate_24h', {
  description: 'Rolling 24h abandonment rate, percent (numerator/denominator also exported)',
}, (observe) => {
  for (const s of liveAbandonmentWindow()) {
    // Absent, not zero. See `ratePct` above.
    if (s.ratePct === null) continue;
    observe(s.ratePct, { tenant_id: s.tenant_id, campaign_id: s.campaign_id });
  }
});

observableGauge<'tenant_id' | 'campaign_id'>(meter, 'agency_abandonment_window_answered_24h', {
  description: 'Answered attempts in the rolling 24h window (the rate denominator)',
}, (observe) => {
  for (const s of liveAbandonmentWindow()) {
    observe(s.answered, { tenant_id: s.tenant_id, campaign_id: s.campaign_id });
  }
});

observableGauge<'tenant_id' | 'campaign_id'>(meter, 'agency_abandonment_window_abandoned_24h', {
  description: 'Abandoned attempts in the rolling 24h window (the rate numerator)',
}, (observe) => {
  for (const s of liveAbandonmentWindow()) {
    observe(s.abandoned, { tenant_id: s.tenant_id, campaign_id: s.campaign_id });
  }
});

// ─── Agency dialer: LIVE CONCURRENCY (pilot finding 4 — `calls_active_current`
//     is NOT this, and cannot be made into it) ─────────────────────────────────
//
// `calls_active_current` (top of this file) is set from `CallManager`'s AI
// `activeSessions` map. An agency dial is a WebRTC bridge session and never
// enters that map, so **the dialer reads flat 0 there** — the 2026-09-08 pilot
// ran 100+ calls with the platform's only live-concurrency number pinned at
// zero, and nothing looked wrong.
//
// Three ways of "fixing" that were rejected, and the reasons are the design:
//
// 1. **Add a `call_type` label to `calls_active_current`.** Adding a label to a
//    live Prometheus series terminates it: every `rate()`/`increase()` window
//    spanning the deploy under-reports and pinned recording rules go empty. The
//    file already records this for `static_calls_total`, which was terminated
//    deliberately and knowingly.
// 2. **Add a second writer to it.** Its value is one module's map length
//    (`callsActiveCurrent.set`), so a second writer does not add — it
//    overwrites, and the two paths race on every scrape.
// 3. **Count in process.** A gauge kept in memory is per-replica and per-process
//    lifetime, and the dialer's authority on attempt state is Redis-plus-a-row,
//    not a local map. It would read 0 on the replica an operator happened to
//    scrape and lose everything on a restart.
//
// So this is a **separate family, derived from `agency_call_attempts` by SQL**,
// on the `agency_abandonment_window_*` pattern: a whole-snapshot publish on a
// timer, exported through both pipelines, expiring at collection. The SQL uses
// the identical `state <> 'ended'` predicate as the pacing tick's `occupied`
// term, so this family reconciles with the number the tick actually subtracted
// from the account concurrency limit rather than being a second opinion about it
// — see `AgencyLiveConcurrencyRepository.liveByState`.
//
// ⚠️ **AGGREGATE WITH `max`, NEVER `sum`.** The SQL is FLEET-WIDE and every
// replica runs its own refresh timer, so all R replicas publish the identical
// series and Prometheus keeps them as R distinct targets. `sum()` therefore
// reports R times the truth — silently, and worse the more you scale out.
// `max by (campaign_id, state)` is the correct reduction, and it is the same rule
// the pre-existing `agency_abandonment_rate_24h` already follows: the platform
// dashboard queries that one `max by (campaign_id)` for precisely this reason.
// The distinction to hold on to is per-metric-kind, not per-metric: fleet-wide
// SQL-derived GAUGES take `max`; per-replica COUNTERS (`agency_answered_total`,
// `agency_abandoned_total`) are summed, because their increments are genuinely
// disjoint: `sum(...)` over the first-increment arm (`rate(x[w]) and x offset w`, or
// the series born inside the window at its whole value; grafana/README.md, "Counting a
// sparse counter's first increment"), never a plain `sum(rate(...))`. A leader gate would remove the hazard but is deliberately
// NOT used — it would make the export go dark whenever leadership moved, and an
// operator gauge that vanishes during a failover is worse than one with a
// documented aggregator.
//
// Two consequences of `max` worth knowing before building on it. (1) Replicas poll
// on independent 15s phases, so on a FALLING edge `max` picks the stalest snapshot
// and over-reports committed capacity for up to one refresh interval — the safe
// direction for a concurrency signal, but not a zero. (2) **A derived ratio must
// apply `max by` to each TERM, never to the ratio** — `max by (…) (bridged) / max
// by (…) (dialing + bridged)` and not `max by (…) (bridged / (dialing + bridged))`.
// Reduce the ratio and the numerator and denominator can come from different
// replicas' snapshots, which lets a share exceed 1.
//
// **`state` is what makes this worth having.** Flat concurrency answers "is the
// dialer busy"; the pacing work needs "busy doing what". `dialing` is a **dial in
// flight** — capacity committed to a phone that may never be answered, which is
// the quantity any future over-dial factor is applied to — while
// `bridged` is **conversations in progress**, capacity that is actually earning.
// (`ringing` is a legal member of the state union and is folded into the export,
// but NOTHING IN THE CODEBASE EVER WRITES IT — see `agency-dialer.ts`. A panel
// keyed on `state="ringing"` will be permanently empty; key dials-in-flight on
// `dialing`.)
// Those two were indistinguishable in the pilot (the 33 "bridged" / 32% figure
// turned out to be an overstatement in both directions), and collapsing them into
// one series would rebuild exactly that blind spot on the way out. Same lesson as
// `no_balance_row`: facts that are distinguishable in the data must not be
// collapsed into one series at the export.
//
// `campaign_id` is an acceptable label here for the same reason it is on the
// abandonment gauges and refused on the hourly billing counters: these are
// **gauges re-derived from a fresh SQL read every pass**, so a campaign that goes
// quiet leaves the export (the gauge observes only the live snapshot) instead of
// accreting a permanent series the way a counter's child would.

/**
 * One published sample: a campaign's live attempt count in one state.
 *
 * `state` is `string` rather than `AgencyAttemptState`, and it reaches this
 * module **already narrowed**: `src/agency/live-concurrency-metrics.ts` folds
 * anything outside `AGENCY_ATTEMPT_LIVE_STATES` into a single `unknown` bucket.
 * That fold is the label-cardinality guard (**label values are bounded by source
 * code, never by anything outside it** — the column's CHECK constraint included,
 * since a migration can widen that without touching TypeScript), and it lives at
 * the publisher rather than here because this module is imported by ~200 files
 * and must not take a dependency on the agency model to do it.
 */
export type AgencyLiveAttemptSample = {
  tenant_id: string;
  campaign_id: string;
  state: string;
  live: number;
};

/**
 * How long a published live-concurrency snapshot stays exportable.
 *
 * ── Why this is 90s where `ABANDONMENT_WINDOW_TTL_MS` is 20 minutes ─────────
 *
 * Same mechanism, same failure mode — a failing query leaving a reassuring
 * number on the wire forever — but the budget has to be scaled to the thing
 * being measured, not copied from the precedent. The abandonment gauges describe
 * a **24 hour** regulatory window, so twenty minutes of staleness is a rounding
 * error in the number itself. These describe **right now**: an attempt lives in
 * `dialing`/`ringing` for a handful of seconds, so a snapshot minutes old is not
 * a slightly-late reading of live concurrency, it is a reading of something else.
 *
 * 90s is six missed refreshes at `AGENCY_LIVE_CONCURRENCY_REFRESH_MS` (15s) —
 * enough to ride out a Postgres failover or a rolling restart without blanking
 * the series on an ordinary blip, and short enough that "the floor is busy"
 * cannot outlive the evidence for it by long. The dangerous direction is the
 * reassuring one: a stalled dialer whose last good snapshot said 40 in flight
 * looks healthier than one exporting nothing, and `absent()` is a condition an
 * alert can fire on where a stale number is not.
 */
const AGENCY_LIVE_ATTEMPTS_TTL_MS = 90_000;

let _agencyLiveAttempts: readonly AgencyLiveAttemptSample[] = [];
let _agencyLiveAttemptsAt = 0;

/**
 * Replace the exported live-concurrency snapshot.
 *
 * A whole-array replace, not per-label setters, and that IS the pruning
 * mechanism: "which campaigns still have calls up" is a property of the array,
 * so a campaign that went quiet is gone for free rather than being something a
 * caller has to remember to unwind.
 *
 * The array is COPIED for the reason `setAgencyAbandonmentWindow` copies:
 * `readonly` constrains our view of the caller's array, not the caller's own
 * handle on it, and this module is the most widely imported in the repo.
 */
export function setAgencyLiveAttempts(samples: readonly AgencyLiveAttemptSample[]): void {
  _agencyLiveAttempts = [...samples];
  _agencyLiveAttemptsAt = Date.now();
}

/** Test seam — the module-level snapshot would otherwise leak between cases. */
export function resetAgencyLiveAttempts(): void {
  _agencyLiveAttempts = [];
  _agencyLiveAttemptsAt = 0;
}

/**
 * The snapshot to export right now, or empty once it has gone stale.
 *
 * Expiry is applied here — at collection — rather than on a timer
 * of its own, exactly as `expireStaleQueuedBacklog` and `liveAbandonmentWindow`
 * do it: collection is already periodic, so it is the one tick that is free and
 * the one tick that keeps happening after the publisher has gone quiet.
 */
function liveAgencyAttempts(): readonly AgencyLiveAttemptSample[] {
  if (_agencyLiveAttemptsAt === 0) return [];
  if (Date.now() - _agencyLiveAttemptsAt > AGENCY_LIVE_ATTEMPTS_TTL_MS) return [];
  return _agencyLiveAttempts;
}

/**
 * Observed at collection, from the snapshot alone — `setAgencyLiveAttempts` is
 * the only way in. That gets three things with no bookkeeping: the TTL applies
 * to the OTLP export and the `:9090` scrape alike (both collect through here);
 * pruning is structural (a campaign absent from the snapshot is not observed,
 * so it is not exported); and nothing can leave the series half-built.
 *
 * Side-effect free, unlike the DNC callback which prunes as it observes:
 * observables re-report on every collection, so a callback that consumed the
 * snapshot would empty it on the first collection after a refresh and report
 * nothing on every one after that.
 *
 * This is the dialer's first live-concurrency signal, and it is exported to
 * OTLP from day one: Grafana Cloud is the only place an operator looks.
 */
observableGauge<'tenant_id' | 'campaign_id' | 'state'>(meter, 'agency_live_attempts_current', {
  description: 'Agency dialer attempts that have not reached `ended`, by attempt state',
}, (observe) => {
  for (const s of liveAgencyAttempts()) {
    observe(s.live, { tenant_id: s.tenant_id, campaign_id: s.campaign_id, state: s.state });
  }
});

// ─── Live soft-phone calls ───────────────────────────────────
//
// The soft phone's calls (`agency_manual_calls`, docs/softphone.md) hold carrier slots
// exactly like attempts — pacing's headroom subtracts them (`countLiveForAccount`) —
// but they are no campaign's, so `agency_live_attempts_current` cannot see them, and a
// capacity panel built on it alone showed headroom that pacing did not have. Their own
// family rather than an `origin` label on that one, for the reason the top of this
// block gives for `calls_active_current`: a label added to a live series terminates it.
//
// The same shape and the same rules as the attempts family: a fleet-wide SQL snapshot
// (`AgencyLiveConcurrencyRepository.liveManualByState`, the `state <> 'ended'` predicate
// pacing counts with), published whole by `live-concurrency-metrics.ts` on the same
// timer, expired at collection after {@link AGENCY_LIVE_ATTEMPTS_TTL_MS}, and **reduced
// with `max` across replicas, never `sum`**. Labelled by tenant and state only: a manual
// call's campaign is a tag, not a campaign whose concurrency it consumes.

/** One published sample: a tenant's live soft-phone calls in one state. `state` arrives narrowed. */
export type AgencyLiveManualCallSample = {
  tenant_id: string;
  state: string;
  live: number;
};

let _agencyLiveManualCalls: readonly AgencyLiveManualCallSample[] = [];
let _agencyLiveManualCallsAt = 0;

/** Replace the exported live soft-phone snapshot (a whole-array replace, copied, as the attempts'). */
export function setAgencyLiveManualCalls(samples: readonly AgencyLiveManualCallSample[]): void {
  _agencyLiveManualCalls = [...samples];
  _agencyLiveManualCallsAt = Date.now();
}

/** Test seam — the module-level snapshot would otherwise leak between cases. */
export function resetAgencyLiveManualCalls(): void {
  _agencyLiveManualCalls = [];
  _agencyLiveManualCallsAt = 0;
}

function liveAgencyManualCalls(): readonly AgencyLiveManualCallSample[] {
  if (_agencyLiveManualCallsAt === 0) return [];
  if (Date.now() - _agencyLiveManualCallsAt > AGENCY_LIVE_ATTEMPTS_TTL_MS) return [];
  return _agencyLiveManualCalls;
}

observableGauge<'tenant_id' | 'state'>(meter, 'agency_live_manual_calls_current', {
  description: 'Agency soft-phone calls that have not reached `ended`, by call state',
}, (observe) => {
  for (const s of liveAgencyManualCalls()) {
    observe(s.live, { tenant_id: s.tenant_id, state: s.state });
  }
});

// ─── Predictive dialling, stage 1: what a running campaign measures ──────────
//
// docs/predictive.md §6, stage 1 ("measure before changing anything", PD11). Per running
// campaign, over the last 10 minutes: the chance a dial is answered, how long an answer takes,
// how long a call holds its agent (talk + wrap-up), and of the agents busy right now how many
// are expected free within the brake's 15 s and how soon the first. Computed by the pure
// estimators in `@magick-agency/domain/predictive/estimates` (the definitions, the minimum sample
// and the residual's fallback are there) and published by
// `apps/server/src/agency/predictive-estimates-metrics.ts`. **Nothing reads them in process**:
// they are what the go/no-go and the brake's tuning are judged on, nothing dials on them.
//
// The same shape and rules as the live-concurrency family above, for the same reasons:
//
// - **One snapshot, replaced whole** on a 15 s timer from one fleet-wide SQL read plus one
//   pipelined Redis read; a campaign that stopped running is absent from the next snapshot, so
//   no label set outlives it. Labels are `tenant_id` and `campaign_id` only, and only for
//   RUNNING campaigns (the read's own filter): the cardinality is the running campaigns, a
//   handful per account. Two quantiles are two gauges, not a `quantile` label.
// - **Expired at collection** after {@link AGENCY_LIVE_ATTEMPTS_TTL_MS} (the same refresh cadence): these describe
//   the floor right now, so a snapshot minutes old is a reading of something else.
// - **`null` is absent, never 0.** Below the minimum sample (20) an estimate is not published;
//   "too few calls to say" and "nobody answers" are different findings. The sample counts are
//   always published, so a panel can show why a series is missing.
// - ⚠️ **Fleet-wide and unleadered: aggregate with `max by (campaign_id)`, never `sum`**, and
//   reduce each term before any ratio (see the live-concurrency note above).

/** One running campaign's estimates. Each `null` is published as an absent series. */
export type AgencyPredictiveEstimateSample = {
  tenant_id: string;
  campaign_id: string;
  /** Dials in the window that resolved (answered, or ended unanswered): the probability's sample. */
  resolvedDials: number;
  /** Answered over resolved, 0..1. */
  answerProbability: number | null;
  /** Answered dials in the window: the time-to-answer sample. */
  answeredDials: number;
  timeToAnswerP50Sec: number | null;
  timeToAnswerP90Sec: number | null;
  /** Calls whose agent was freed in the window: the handle-time sample. */
  handledCalls: number;
  handleMeanSec: number | null;
  handleP50Sec: number | null;
  /** Agents on a call or in wrap-up right now. A real count: 0 is published. */
  busyAgents: number;
  /** Expected busy agents free within 15 s (0 with nobody busy). */
  agentsFreeWithinSec: number | null;
  /** Expected seconds until the first busy agent is free. */
  nextFreeSec: number | null;
};


let _agencyPredictiveEstimates: readonly AgencyPredictiveEstimateSample[] = [];
let _agencyPredictiveEstimatesAt = 0;

/** Replace the exported snapshot (a whole-array replace, copied, as the live attempts'). */
export function setAgencyPredictiveEstimates(samples: readonly AgencyPredictiveEstimateSample[]): void {
  _agencyPredictiveEstimates = [...samples];
  _agencyPredictiveEstimatesAt = Date.now();
}

/** Test seam — the module-level snapshot would otherwise leak between cases. */
export function resetAgencyPredictiveEstimates(): void {
  _agencyPredictiveEstimates = [];
  _agencyPredictiveEstimatesAt = 0;
}

/** The snapshot to export right now, or empty once it has gone stale. */
function livePredictiveEstimates(): readonly AgencyPredictiveEstimateSample[] {
  if (_agencyPredictiveEstimatesAt === 0) return [];
  if (Date.now() - _agencyPredictiveEstimatesAt > AGENCY_LIVE_ATTEMPTS_TTL_MS) return [];
  return _agencyPredictiveEstimates;
}

/**
 * The callback every gauge of the family shares: each reads the one snapshot through
 * {@link livePredictiveEstimates}, so the figures and their sample counts can never disagree
 * about whether it is still valid. A null is skipped (absent, never 0), and so is a non-finite
 * value: a NaN on the wire is not a measurement. Each gauge is still declared by its own literal
 * `observableGauge` call, which is what the instrument snapshot and the Grafana validators read.
 */
function observePredictive(
  read: (s: AgencyPredictiveEstimateSample) => number | null,
): (observe: GaugeObserver<'tenant_id' | 'campaign_id'>) => void {
  return (observe) => {
    for (const s of livePredictiveEstimates()) {
      const v = read(s);
      if (v === null || !Number.isFinite(v)) continue;
      observe(v, { tenant_id: s.tenant_id, campaign_id: s.campaign_id });
    }
  };
}

observableGauge<'tenant_id' | 'campaign_id'>(meter, 'agency_predictive_answer_probability', {
  description: 'Running campaign: share of resolved dials answered in the last 10 minutes, 0..1 (absent below 20 dials)',
}, observePredictive((s) => s.answerProbability));

observableGauge<'tenant_id' | 'campaign_id'>(meter, 'agency_predictive_resolved_dials', {
  description: 'Running campaign: dials in the last 10 minutes that resolved, the sample behind the answer probability',
}, observePredictive((s) => s.resolvedDials));

observableGauge<'tenant_id' | 'campaign_id'>(meter, 'agency_predictive_time_to_answer_p50_seconds', {
  description: 'Running campaign: median seconds from dial to answer in the last 10 minutes (absent below 20 answers)',
  unit: 's',
}, observePredictive((s) => s.timeToAnswerP50Sec));

observableGauge<'tenant_id' | 'campaign_id'>(meter, 'agency_predictive_time_to_answer_p90_seconds', {
  description: 'Running campaign: 90th percentile seconds from dial to answer in the last 10 minutes (absent below 20 answers)',
  unit: 's',
}, observePredictive((s) => s.timeToAnswerP90Sec));

observableGauge<'tenant_id' | 'campaign_id'>(meter, 'agency_predictive_answered_dials', {
  description: 'Running campaign: answered dials in the last 10 minutes, the sample behind the time to answer',
}, observePredictive((s) => s.answeredDials));

observableGauge<'tenant_id' | 'campaign_id'>(meter, 'agency_predictive_handle_mean_seconds', {
  description: 'Running campaign: mean talk plus wrap-up seconds of calls freed in the last 10 minutes (absent below 20 calls)',
  unit: 's',
}, observePredictive((s) => s.handleMeanSec));

observableGauge<'tenant_id' | 'campaign_id'>(meter, 'agency_predictive_handle_p50_seconds', {
  description: 'Running campaign: median talk plus wrap-up seconds of calls freed in the last 10 minutes (absent below 20 calls)',
  unit: 's',
}, observePredictive((s) => s.handleP50Sec));

observableGauge<'tenant_id' | 'campaign_id'>(meter, 'agency_predictive_handled_calls', {
  description: 'Running campaign: calls whose agent was freed in the last 10 minutes, the sample behind the handle time',
}, observePredictive((s) => s.handledCalls));

observableGauge<'tenant_id' | 'campaign_id'>(meter, 'agency_predictive_busy_agents', {
  description: 'Running campaign: agents on a call or in wrap-up now',
}, observePredictive((s) => s.busyAgents));

observableGauge<'tenant_id' | 'campaign_id'>(meter, 'agency_predictive_agents_free_within_15s', {
  description: 'Running campaign: expected busy agents free within 15 seconds (absent with too few calls to forecast)',
}, observePredictive((s) => s.agentsFreeWithinSec));

observableGauge<'tenant_id' | 'campaign_id'>(meter, 'agency_predictive_next_free_seconds', {
  description: 'Running campaign: expected seconds until the first busy agent is free (absent with nobody busy or too few calls)',
  unit: 's',
}, observePredictive((s) => s.nextFreeSec));

// ─── Pre-dial compliance gates ─────────────────
//
// **These exist because a fail-closed gate makes "nothing dialed" ambiguous.** Once
// the DNC gate can halt a campaign, a supervisor looking at zero calls cannot tell
// a compliance halt from "no agents are on shift", "the account's concurrency is
// full", or "the roster has nothing due" — and the last three are the normal state
// of a healthy campaign most of the day. Without these two series, every future
// incident starts with an hour spent on a pacing red herring.
//
// So the four causes are four distinguishable series, and the split follows the same
// rule as the abandonment window above: facts that are distinguishable in the data
// must not be collapsed on the way out.
//
// **Alert on `gate="dnc_unavailable"`.** It is the only one that means the platform
// is refusing to work — a tenant whose DNC set is not authoritative places no calls,
// and the refusal is correct but nobody is coming to fix it on their own.
export const agencyPreDialGateTotal = counter<'campaign_id' | 'gate' | 'action'>(meter, 'agency_predial_gate_total', {
  description: 'Pre-dial gate decisions, by gate and what the tick did about it',
});

// The benign reasons a tick dials nothing, so they are subtractable from the above
// rather than being guessed at. `no_contacts` is the ordinary end of every campaign
// and should be the busiest series here; a campaign showing none of these AND no
// gate decisions is not idle, it is broken. It was prom-client only once, so the
// idle reasons — the thing that distinguishes "no agents on shift" from "the
// roster is exhausted" from "the tick is broken" — were invisible in Grafana Cloud.
// `reason="nothing_due"` is contact assignment's (strict / preferred campaigns): agents
// are available but none has a contact due, so none was reserved.
// Two reasons are NOT benign: `no_caller_ids` (a campaign with no usable caller ID, until a
// human edits it) and `dedications_unavailable` (the campaign's dedicated caller IDs could not
// be read, a database fault: the tick reserved and claimed nothing). The label set is
// `TICK_IDLE_REASONS` (`apps/server/src/agency/pacing/pacing-history-fields.ts`).
export const agencyTickIdleTotal = counter<'campaign_id' | 'reason'>(meter, 'agency_tick_idle_total', {
  description: 'Ticks that dialed nothing, by benign reason (no agents, no slots, no contacts)',
});

// ─── Agency dialer: pacing ticks skipped and woken ──────────────────────────
//
// A scheduled tick on a campaign whose last full tick could reserve nothing (no
// agent available, no account slot, no caller IDs, not running) is SKIPPED, with
// no database or Redis work, until an event wakes it or the safety tick comes due
// (`pacing-engine.ts`, `PACING_SAFETY_TICK_MS`). `mode` is `full` or `skipped`;
// `cause` says why a full tick ran: `event` (an invalidation woke it), `active` (its
// last tick had work), `safety` (the bounded backstop), `first` (newly led), `forced`
// (`tickOnce`); a skipped tick is `none`. No campaign label: the ratio is a property of the floor. A skipped
// tick still counts in `agency_tick_idle_total` with the reason its last full tick
// found, so that series keeps meaning "idle ticks".
export const agencyPacingTicksTotal = counter<'mode' | 'cause'>(meter, 'agency_pacing_ticks_total', {
  description: 'Scheduled pacing ticks, full or skipped, by the cause of a full tick',
});

// A SAFETY tick that found work: a campaign was skipped as having nothing to do, no
// event woke it, and the periodic backstop found an agent and a slot. Each one is a
// wake-up the invalidation bus missed (an unpublished write, a lost event, Redis
// recovering) and cost up to one safety interval of dialing. Should stay at or near
// zero; a steady rate means a writer that does not publish.
export const agencyPacingMissedWakeupsTotal = counter(meter, 'agency_pacing_missed_wakeups_total', {
  description: 'Pacing safety ticks that found work no invalidation event announced',
});

// ─── Agency dialer: the account's headroom split between its campaigns (MC1, MC7) ──
//
// An account may run several campaigns at once; the pacing round splits the account's
// free slots between them, each slot to the campaign with the fewest live calls
// (`apps/server/src/agency/pacing/round.ts`). Per campaign, set by the round:
//
//  - `agency_campaign_slots_in_use`: the campaign's own live attempts as the round read
//    them;
//  - `agency_campaign_slots_allocated`: those plus the new dials the round granted it.
//
// Both are set only in a CONTENDED round (two or more of the account's campaigns
// ticking): only then does the round read per-campaign live attempts, and a lone
// campaign's round issues exactly the statements it always has. A campaign whose round
// is uncontended has no series (it is cleared), and so does one whose leadership is
// given up; a lone campaign's live calls are `agency_live_attempts_current`. Unitless,
// no tenant label (the campaign id is unique), and process-local like every in-memory
// gauge: reduce with `max` across replicas.
//
// `agency_pacing_share_withheld_total` counts the dials the split held back from a
// campaign while the account had headroom: `MIN(demand, headroom) − granted`, when
// positive. A steady rate on one campaign means another campaign of its account is
// taking the slots it could use; zero whenever one campaign runs alone.

/** One campaign's slots, as its last contended round saw them. */
const _campaignSlots = new Map<string, { inUse: number; allocated: number }>();

/** Record a campaign's slots for this round (both gauges). Cannot throw. */
export function setAgencyCampaignSlots(campaignId: string, inUse: number, allocated: number): void {
  _campaignSlots.set(campaignId, { inUse, allocated });
}

/** Stop reporting a campaign's slot series (uncontended round, leadership given up). */
export function clearAgencyCampaignSlots(campaignId: string): void {
  _campaignSlots.delete(campaignId);
}

/** Test seam — the module-level map would otherwise leak between cases. */
export function resetAgencyCampaignSlots(): void {
  _campaignSlots.clear();
}

/** What the two slot series report now (tests). */
export function agencyCampaignSlotsSnapshot(): ReadonlyMap<string, { inUse: number; allocated: number }> {
  return new Map(_campaignSlots);
}

observableGauge<'campaign_id'>(meter, 'agency_campaign_slots_in_use', {
  description: 'Live attempts of a running campaign as the pacing round read them (contended accounts only)',
}, (observe) => {
  for (const [campaignId, s] of _campaignSlots) observe(s.inUse, { campaign_id: campaignId });
});

observableGauge<'campaign_id'>(meter, 'agency_campaign_slots_allocated', {
  description: 'Live attempts of a running campaign plus the new dials the pacing round granted it (contended accounts only)',
}, (observe) => {
  for (const [campaignId, s] of _campaignSlots) observe(s.allocated, { campaign_id: campaignId });
});

export const agencyPacingShareWithheldTotal = counter<'campaign_id'>(meter, 'agency_pacing_share_withheld_total', {
  description: 'Dials the per-account share rule held back from a campaign while its account had headroom',
});

// ─── Agency dialer: pacing history writes (IN2) ─────────────────────────────
//
// The pacing history (`agency_campaign_pacing_minutes`) is best effort: the leader counts per
// campaign per minute in memory and flushes every ~15 s (`path="batch"`), and the writes outside
// the tick are one upsert each (`path="direct"`). A failed write never fails a tick or a request;
// it counts here. A failed batch is kept for the next flush, and beyond the cap its oldest
// minutes are dropped and counted in `..._dropped_total`: a steady rate there means the
// insights page's stall history has holes.
export const agencyPacingHistoryWriteFailuresTotal = counter<'path'>(meter, 'agency_pacing_history_write_failures_total', {
  description: 'Pacing history writes that failed (batch: kept for the next flush; direct: lost)',
});

export const agencyPacingHistoryDroppedTotal = counter(meter, 'agency_pacing_history_dropped_total', {
  description: 'Campaign minutes of pacing history dropped unwritten (oldest first, beyond the pending cap)',
});

// ─── Agency dialer: SEAT TIME, so pacing decisions stop being arguments ──────
//
// Added 2026-09-10. Every number in the pacing recommendation — the 5-agent
// over-dial floor, the 29% talk share, "a busy signal costs 37s on VoiceLink" —
// came from ONE 39-minute pilot, hand-decomposed from a debrief. Two independent
// analyses of the same question then disagreed on the single largest term (whether
// an unanswered dial holds an agent for ~31s or ~55s) and neither could settle it,
// because **nothing in the platform measures how long an agent is held per
// attempt.** These series exist so the next pacing decision reads a dashboard
// instead of re-deriving a model.
//
// The five questions they answer, and nothing else:
//
//  1. Where does seat time actually go?          `agency_attempt_hold_seconds`
//  2. How long does a dial take to answer?       `agency_answer_latency_seconds`
//  3. Is the late bind inside its 3s budget?     `agency_bind_latency_seconds`
//  4. Does the audio connect inside the grace?   `agency_answer_to_bridge_seconds`
//  5. When we abandon, why?                      `agency_abandoned_reason_total`
//
// **All of these are per-replica COUNTERS and HISTOGRAMS, not SQL-derived gauges.**
// So they aggregate with `sum(...)` / `histogram_quantile(...)` over the
// fleet, NOT with `max` — the opposite of `agency_abandonment_rate_24h` and
// `agency_live_attempts_current`, which every replica publishes identically. The
// distinction is already written up at length above; it is repeated here only
// because these two families now sit next to each other on the same dashboard and
// the wrong aggregator on either is silent. What is summed is a `rate()` on most of
// them, but `agency_abandoned_reason_total` takes the first-increment arm (its own
// comment below), and every series here, histograms included, starts afresh at each
// release (`service_version`), so a plain `rate()` misses each label set's first export
// after one (grafana/README.md, "Counting a sparse counter's first increment").
//
// **The HISTOGRAMS here carry `tenant_id` but NOT `campaign_id`** (removed
// 2026-09-29). Each histogram costs `buckets + 3` series per label set — 18 for
// the hold series — and campaigns are created continuously, so `campaign_id`
// minted a fresh block of never-expiring series (cumulative OTLP temporality) per
// campaign on a Grafana Cloud stack already at its active-series cap. These are
// fleet/tenant pacing distributions; a per-campaign quantile is answered from
// `agency_call_attempts` in SQL. The agency COUNTERS keep `campaign_id` — in
// particular the compliance numerator/denominator and the abandonment-window
// gauges above, whose label sets are deliberately frozen — so a join on
// `campaign_id` between a histogram and a counter is no longer possible; join on
// `tenant_id`.

/**
 * Agent-held seconds per attempt, by how the attempt ended.
 *
 * **This is the pivotal series and the reason this block exists.** `outcome` is the
 * split that matters: the pilot's largest single block of dead time was 32 busy
 * signals at ~37s each, and a busy phone never rings — so no ring timeout can
 * touch it, and an aggregate "average wait" would have hidden that completely. The
 * lever a number here implies depends entirely on which bucket it lands in:
 *
 *   • `busy` / `failed` high     ⇒ carrier signalling latency. Nothing we can tune.
 *   • `no_answer` high           ⇒ a ring timeout would pay (needs a cancel-capable
 *                                  carrier).
 *   • `connected` high           ⇒ ring + talk, NOT talk. See the warning below.
 *   • `canceled` high            ⇒ our own teardown latency.
 *
 * ⚠️ **`connected` is ring + talk + the ending wait, and reading it as talk time
 * is a real analytical error** (corrected by review; an earlier version of this
 * list said "talk time. Not waste."). The observation is
 * `Date.now() - live.dialedAt`, and `dialedAt` is stamped before the carrier is
 * called — so a 25s ring followed by a 40s conversation lands here as 65s. An
 * operator who reads the connected bucket as conversation will treat pickup delay
 * as productive time and will never open {@link agencyAnswerLatencySeconds},
 * which is the series that separates them. The three intervals this block spans,
 * named once so they are not conflated again:
 *
 *   1. dial → carrier answer  — ring. {@link agencyAnswerLatencySeconds} measures
 *                                it on its own, and it IS waste.
 *   2. answer → attempt settle — the conversation plus the `ending` wait for the
 *                                carrier's confirmation. Not waste.
 *   3. wrap-up                 — after the settle. {@link agencyWrapupSeconds},
 *                                deliberately not in this series at all.
 *
 * So `connected` here is (1) + (2). To get talk time, subtract
 * `agency_answer_latency_seconds` — or read `call_duration_seconds`, which starts
 * at the answer.
 *
 * ⚠️ **Measured from the dial to the attempt SETTLING, not to the agent being
 * released** — the help string said "to release" and was wrong (corrected by
 * review). It is still seat time rather than call duration, and it still captures
 * the gap that matters most: an answered call the agent hung up sits in `ending`
 * awaiting the carrier's confirmation with the agent held throughout, and that is
 * invisible in `call_duration_seconds`.
 *
 * The settle point is deliberate, not convenient. Releasing is not one event: a
 * `connected` attempt goes settle → wrap-up → release, so measuring to release
 * would fold wrap-up into this histogram's `connected` bucket, double-count it
 * against {@link agencyWrapupSeconds}, and make the one bucket an operator must
 * NOT try to shrink look like the biggest opportunity on the chart.
 *
 * **Known residual:** the contact-policy writes and `releaseAgent` that follow the
 * settle are real seat time and are counted by neither series. In-process that is
 * a few awaited statements; on a degraded pool it is unbounded, and it would show
 * up here as nothing at all. The pool now has its own series for that
 * (`db_pool_acquire_seconds`, `db_pool_clients_waiting`, `metrics/shared.ts`); this
 * one does not pretend to cover it.
 *
 * **Buckets.** The lower range is sized for the unanswered outcomes, whose upper
 * bound is the carrier's own terminal report — the two candidate figures for it
 * are 31s and 75s, and if the 90s bucket ever dominates for `busy`/`no_answer`
 * then the bound is not what either analysis thought.
 *
 * They now run to 600s, and that extension was NOT cosmetic (added by review).
 * The set stopped at 90s, which is right for every waste outcome and wrong for
 * the one bucket an operator must not try to shrink: a `connected` attempt
 * routinely runs minutes, so **every connected observation sat in `+Inf` and the
 * distribution was unreadable** — `_sum/_count` still yielded a mean, which is
 * exactly the one-pilot number this series exists to replace. Prometheus cannot
 * vary buckets by label, so covering both ranges in one set is the only option
 * and the cost is four extra series per label combination. That is the right
 * trade: the alternative is a pivotal series that cannot answer "are calls
 * getting longer" for the half of seat time that is productive.
 */
export const agencyAttemptHoldSeconds = histogram<'tenant_id' | 'outcome'>(meter, 'agency_attempt_hold_seconds', {
  description: 'Seconds an agent was held for one attempt, from dial to attempt settle, by outcome (wrap-up is separate)',
  unit: 's',
  // Past 90s on purpose: a lower top bucket would keep every `connected`
  // observation in `+Inf`, which is where the quantiles an operator reads live.
  buckets: [1, 5, 10, 15, 20, 25, 30, 40, 50, 60, 90, 120, 180, 300, 600],
});

/**
 * Dial → carrier answer, for attempts that answered.
 *
 * Sets the ring timeout worth configuring (where the curve flattens) and prices
 * what a given timeout would forgo (the tail beyond it). It is also half of the
 * over-dial arithmetic: the marginal abandonment of a surplus dial depends on how
 * tightly two answers can cluster, and that is this distribution's shape rather
 * than a flat `p` would assume.
 *
 * Deliberately NOT labelled by outcome. Answering-machine detection is out of scope, so a voicemail pickup is an answer
 * like any other, so this measures the carrier's view, which is the same view the
 * abandonment predicate takes.
 */
export const agencyAnswerLatencySeconds = histogram<'tenant_id'>(meter, 'agency_answer_latency_seconds', {
  description: 'Seconds from dial to the carrier answer, for attempts that answered',
  unit: 's',
  buckets: [2, 4, 6, 8, 10, 15, 20, 25, 30, 45],
});

/**
 * Carrier answer → the agent's station socket attached, under late binding.
 *
 * ⚠️ **The whole budget is the attempt's abandonment grace: 3000ms by default
 * (`DEFAULT_ABANDONMENT_GRACE_MS`), as little as 1000ms on a campaign set to 1 s (AG2).** Everything
 * this measures is time the compliance predicate counts as abandonment, so the
 * buckets are deliberately sub-second and crowd the region that matters: p99 above
 * 150ms is the documented abort criterion for the late-binding rollout, and until
 * now that criterion has been **not instrumented**. This is the instrument.
 *
 * A refused bind was previously a WARN line and nothing else. Pair this with
 * `agencyBindTotal` below — latency alone cannot distinguish "fast" from "never
 * attempted".
 */
export const agencyBindLatencySeconds = histogram<'tenant_id'>(meter, 'agency_bind_latency_seconds', {
  description: 'Seconds from the carrier answer to the agent station socket attaching (budget: 3s)',
  unit: 's',
  buckets: [0.01, 0.025, 0.05, 0.1, 0.15, 0.25, 0.5, 0.75, 1, 2],
});

/**
 * Carrier answer → the bridge (audio connected both ways): `bridged_at − answered_at`,
 * the interval the abandonment predicate compares with the attempt's grace (`bridge_grace_ms`:
 * the campaign's setting when the call was placed, whole seconds 1–5, 3 s by default;
 * AG1–AG3). Observed where the dialer records `bridged_at` (`onBridged`), from the same two
 * instants the settle site's `isAbandonedAttempt` reads, so an observation above the
 * attempt's grace (3 s on a campaign left at the default) is a call the compliance rate
 * counts as abandoned (`bridge_late`).
 *
 * **Why it exists beside {@link agencyBindLatencySeconds}.** The bind (answer → the
 * agent's socket attached) is our own share of this interval and was under 25 ms on every
 * call of 23 Nov; the carrier's media stream connecting is the rest, and on VoiceLink it
 * came 1.06–1.25 s or ~5 s after the answer on ~8% of answered calls, which took the
 * abandonment rate to ~10%. Nothing measured it: it was rebuilt from log timestamps.
 *
 * **Only calls that bridged are observed**: one that never bridged has no value. Those are
 * the abandonments with any reason but `bridge_late` on `agency_abandoned_reason_total`,
 * so "the share of bridges over 3 s" here is a share of bridged calls, not of answered ones.
 *
 * Labels: `tenant_id`, not `campaign_id` (the series-cost rule at the head of this block),
 * and `provider`, because the lag is the carrier's. `provider` is the campaign's
 * `telephony_provider` the dial was placed on, folded by the dialer to the carriers the
 * code declares (`carrierRingingDeclarations()`) or `other`: the column is free text, and
 * label values are bounded by source code, never by data.
 *
 * Only the pacing dialler's attempts are observed (`onBridged`); the soft phone's and
 * inbound calls' bridges are not.
 *
 * Buckets crowd the 3 s default grace and split the two clusters seen on 23 Nov (~1.1 s,
 * ~5 s). Every grace a campaign may hold (1, 2, 3, 4 and 5 s, AG2) is a boundary on purpose,
 * so `le="<grace>"` reads the share over any campaign's grace exactly; the panel draws the
 * default's (`le="3"`). The server's unit test pins every allowed grace as a boundary, so a
 * change to the range or the buckets cannot leave one between two buckets, and
 * `pnpm test:grafana` pins the panel's `le` bucket, threshold and text to the default.
 *
 * Each release starts every tenant × provider series afresh (`service_version`), and a
 * `rate()` misses a new series' first export, so the panel's quantiles miss the first
 * bridge(s) of each tenant and carrier after a release: small. Its share over the grace
 * reads a rolling hour with the first-increment arm and misses none.
 */
export const agencyAnswerToBridgeSeconds = histogram<'tenant_id' | 'provider'>(meter, 'agency_answer_to_bridge_seconds', {
  description: 'Seconds from the carrier answer to the bridge (audio connected both ways), for attempts that bridged (grace: 3s)',
  unit: 's',
  buckets: [0.1, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 7.5, 10],
});

/**
 * Every late-bind attempt and how it resolved.
 *
 * The denominator `agencyBindLatencySeconds` cannot supply — a bind that never
 * happened records no latency, so a rollout watching only the histogram sees a
 * *faster* p99 as binds start failing.
 *
 * `result` is exactly `bound`, `station_lost` or `bind_failed` — nothing else is
 * emitted, and the two failures are {@link AgencyAbandonReason} values. Sharing
 * the vocabulary is deliberate rather than incidental: it makes this series join
 * to `agency_abandoned_reason_total` on the label value, so "binds that failed"
 * and "abandonments caused by a failed bind" are the same number rather than two
 * numbers an operator has to trust are related.
 *
 * Two reasons cannot appear here, and both absences are load-bearing rather than
 * accidental: `bridge_late` means the bind SUCCEEDED and was merely slow, and
 * `unattributed`/`no_agent_available` are settle-site values that describe a call
 * this counter never saw a bind attempt for. An earlier version of this comment
 * listed `no_agent_available` as a possible result; it never was.
 */
export const agencyBindTotal = counter<'tenant_id' | 'campaign_id' | 'result'>(meter, 'agency_bind_total', {
  description: 'Binds of a picked agent (late binding, and a pooled call at its answer) by result: bound, or the AgencyAbandonReason that stopped it',
});

/**
 * Abandonments split by cause.
 *
 * ⚠️ **A SEPARATE SERIES, not a `reason` label on `agency_abandoned_total`.**
 * A `reason` label would be tempting, but adding one terminates the live
 * series, which is the compliance numerator and is read by the auto-pause
 * guardrail's own cross-check. `static_calls_total` got a deliberate migration for
 * exactly this; a diagnostic label does not earn one. So this rides alongside, and
 * `agency_abandoned_total` keeps its shape and its history.
 *
 * The discrimination is the point: during a staged rollout a bind failure and a
 * genuine no-agent-free abandonment are the same increment in the counting series,
 * and they call for opposite responses — roll back, or slow the pacing down.
 *
 * Summed over reasons it should track `agency_abandoned_total`. A persistent gap
 * means an abandon path that reaches the compliance counter without declaring a
 * reason — provided both are read with the first-increment arm below, or the gap
 * is an artefact: plain `rate()` loses one per new series, and this counter has a
 * series per campaign AND reason where the compliance counter has one per campaign.
 *
 * ⚠️ **A plain `rate()` / `increase()` over this, `agency_abandoned_total` or
 * `agency_answered_total` undercounts by one per new series.** Each series is
 * born at its first increment with its first sample already 1, and those
 * functions count growth after their first sample. A series is new for each new
 * campaign (and reason), and again for every one at each release, since every
 * series also carries `service_version`. On 23 Nov on Staging
 * `increase(…[16h])` read 7 abandonments where the counters held 11. The dashboard
 * adds a series born inside the window at its whole value
 * (`max_over_time(x[w]) unless x offset w`), and `pnpm test:grafana` holds every
 * panel over these three to it; grafana/README.md, "Counting a sparse counter's
 * first increment", has the arm for ad-hoc queries and the stack setting that
 * would make it unnecessary.
 *
 * Pre-creating the series at 0 here (`inc(labels, 0)` when a campaign is first
 * led) was weighed and NOT done. A zero recorded within the same 60 s export as
 * the first increment never reaches Grafana (the export carries the sum), and a
 * campaign's first abandonment often lands inside its first minute of dialling,
 * so it would narrow the loss rather than end it. It would also mint a series
 * per campaign for every reason, `no_agent_available` included, which cannot
 * occur, on a stack at its active-series cap. Holding the first increment back
 * until a zero has been exported
 * would delay the compliance numerator in process, which the counter-versus-SQL
 * cross-checks read.
 */
export const agencyAbandonedReasonTotal = counter<
  'tenant_id' | 'campaign_id' | 'reason'
>(meter, 'agency_abandoned_reason_total', {
  description: 'Abandoned attempts by cause',
});

/**
 * How long wrap-up actually takes, by how it ended.
 *
 * The supervisor view already averages this in SQL for the supervisor view, but there is
 * no time series — so "wrap-up is 18.5s mean against a 30s window" is a pilot
 * artefact nobody can re-check. `resolution` keeps it honest for the same reason
 * the wrap-up row records it: a `forced` or `agent_left` wrap-up is not evidence
 * about how long write-up work takes, and only `disposition_submitted`,
 * `auto_return` and `agent_returned` are.
 *
 * It is also the series that prices the keyboard/hotkey work: the pilot filed zero
 * of 32 dispositions by keyboard, so any drop here after that ships is the whole
 * measurement of it.
 */
export const agencyWrapupSeconds = histogram<'tenant_id' | 'resolution'>(meter, 'agency_wrapup_seconds', {
  description: 'Wrap-up duration in seconds, by resolution',
  unit: 's',
  buckets: [2, 5, 8, 12, 18, 25, 35, 50, 75, 120],
});

/**
 * Contacts retired because of OUR fault, not their unavailability.
 *
 * The shared 3-strike our-fault ledger has an unresearched bound
 * and **no surface at all** — a contact retired by our own dropped sockets and
 * cancelled dials is invisible everywhere. That was already true with two
 * producers. It is a blocker for adding a third, so this is the surface, and it
 * ships in the same change that adds one.
 *
 * Alert on any sustained non-zero: it means we are permanently retiring people we
 * failed to call, which is a revenue loss and a list-quality lie at the same time.
 */
export const agencyOurFaultRetirementTotal = counter<
  'tenant_id' | 'campaign_id' | 'outcome'
>(meter, 'agency_our_fault_retirement_total', {
  description: 'Contacts permanently retired by exhausting the our-fault redial ledger',
});

// ─── Insights rollup (migration 0012, docs/insights.md "Shape") ───────────────
//
// The job in `apps/server/src/agency/insights-rollup-job.ts` recomputes the 15-minute buckets
// the dirty-marking triggers name. The backlog is what makes the page's "as of" honest: a
// growing count or an old oldest mark means the range sections are behind the attempts table.
// Unlabelled: there is one job per deployment, and a per-campaign label would be one series
// per campaign ever dialled.

export const agencyInsightsRollupDirtyBuckets = gauge(meter, 'agency_insights_rollup_dirty_buckets', {
  description: 'Insights rollup buckets marked dirty and not yet recomputed, after the last pass',
});

export const agencyInsightsRollupOldestDirtySeconds = gauge(meter, 'agency_insights_rollup_oldest_dirty_seconds', {
  description: 'Age of the oldest insights rollup dirty mark after the last pass, seconds (0 when none)',
  unit: 's',
});

export const agencyInsightsRollupRecomputeSeconds = histogram(meter, 'agency_insights_rollup_recompute_seconds', {
  description: 'Seconds one insights rollup batch took: claim, recompute and commit',
  unit: 's',
  buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
});

export const agencyInsightsRollupBucketsTotal = counter(meter, 'agency_insights_rollup_buckets_total', {
  description: 'Insights rollup buckets recomputed',
});

export const agencyInsightsRollupFailuresTotal = counter(meter, 'agency_insights_rollup_failures_total', {
  description: 'Insights rollup batches that failed and were rolled back (their marks stay dirty)',
});

// ─── Campaign stats reads (`apps/server/src/agency/campaign-stats-reads.ts`) ────────
//
// Every `GET …/campaigns/:id/stats` that reached its campaign's two SQL reads, by whether it ran
// them (`scanned`) or took a read another request ran: one in flight or one settled less than
// `AGENCY_CAMPAIGN_STATS_CACHE_MS` ago (`shared`). `scanned` is the database's share of the
// supervisor polls; `shared / (scanned + shared)` is what the sharing saves. Unlabelled beyond the
// result: a campaign label would be one series per campaign ever watched.

export const agencyCampaignStatsReadsTotal = counter<'result'>(meter, 'agency_campaign_stats_reads_total', {
  description: 'Campaign stats requests by whether they ran the campaign reads (scanned) or shared another request\'s (shared)',
});

// ─── Reports (docs/reports.md) ────────────────────────────────────────────────
//
// The report pipeline in `apps/server/src/agency/reports/`: the assembler builds a run's dataset,
// the renderer (a Lambda, or in process) builds its files and calls back, and the reports tick
// notifies, reconciles lost sends, turns subscriptions into runs and expires files. Labels are
// small closed vocabularies (kind, status, result), never a tenant, run or subscription id. The
// histograms run from seconds to tens of minutes: an assembly reads a month of one account, a
// render is a headless browser and a workbook, and RP13 re-sends after 15 minutes.

/** Seconds-to-minutes buckets shared by the two report duration histograms. */
const REPORT_DURATION_BUCKETS = [1, 2, 5, 10, 20, 30, 60, 120, 300, 600, 900, 1800];

export const agencyReportsRunsTotal = counter<'kind' | 'status'>(meter, 'agency_reports_runs_total', {
  description: 'Report runs that reached a terminal status (ready or failed), by kind',
});

export const agencyReportsAssembleSeconds = histogram<'kind'>(meter, 'agency_reports_assemble_seconds', {
  description: 'Seconds the assembler took to build and upload one report dataset, claim to recorded',
  unit: 's',
  buckets: REPORT_DURATION_BUCKETS,
});

export const agencyReportsRenderSeconds = histogram<'kind'>(meter, 'agency_reports_render_seconds', {
  description: 'Seconds from sending a report run to the renderer to applying its callback',
  unit: 's',
  buckets: REPORT_DURATION_BUCKETS,
});

export const agencyReportsPendingRuns = gauge<'status'>(meter, 'agency_reports_pending_runs', {
  description: 'Report runs queued, assembling or rendering, set by the reports tick',
});

export const agencyReportsOldestPendingSeconds = gauge(meter, 'agency_reports_oldest_pending_seconds', {
  description: 'Age of the oldest pending report run at the last tick, seconds (0 when none)',
  unit: 's',
});

export const agencyReportsCallbacksTotal = counter<'result'>(meter, 'agency_reports_callbacks_total', {
  description: 'Render callbacks received, by result: applied, stale, bad_signature or invalid',
});

export const agencyReportsEmailsTotal = counter<'result'>(meter, 'agency_reports_emails_total', {
  description: 'Report-ready emails, by result: sent, skipped or failed',
});

export const agencyReportsSubscriptionRunsTotal = counter<'result'>(meter, 'agency_reports_subscription_runs_total', {
  description: 'Subscription periods turned into runs, by result: created, duplicate (the period already had one), or flag_off (skipped: agency_reports_enabled off for the account)',
});

// ─── Compare agents (docs/compare-agents.md §7) ───────────────────────────────
//
// The read runs in the primary against the live database (CP6), under a statement timeout and a
// whole-read deadline, a per-tenant and a process-wide limit, and a 30 s cache
// (`apps/server/src/agency/compare/read.ts`). These two are the
// trigger §7 names for moving it to an analytics child (its p95 above 1.5 s for a day). Only reads
// that ran are timed: an answer from the cache is not. Labels are closed vocabularies.

/** Which compare read ran. */
export type CompareReadKind = 'query' | 'options';
/** How a compare read that ran ended. */
export type CompareReadResult = 'ok' | 'timed_out' | 'aborted' | 'failed';
/** Why a compare read was refused by its guards. */
export type CompareReadRefusal = 'busy' | 'timed_out';

export const agencyCompareReadSeconds = histogram<'read' | 'result'>(meter, 'agency_compare_read_seconds', {
  description: 'Seconds one Compare agents read took against the database, by read (query or options) and result (ok, timed_out, aborted (the client went away) or failed); cached answers are not timed',
  unit: 's',
  // To 8 s. A read normally ends by its 3 s budget (Postgres's statement_timeout, set to what is left
  // of it). The client's cancel path adds the cancel's own connection (bounded by 2 s for the
  // connect and 2 s for the statement) and the grace a cancelled statement gets (1 s); a cancel that
  // could not be sent waits out the statement's own timeout as well. So a read that has to be
  // cancelled can pass 8 s and land in +Inf: rare, and the count of such reads is the point.
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 1.5, 2, 3, 4, 6, 8],
});

export const agencyCompareReadsRefusedTotal = counter<'reason'>(meter, 'agency_compare_reads_refused_total', {
  description: 'Compare agents reads refused by their guards, by reason: busy (the tenant, or the whole process, already runs its limit of reads) or timed_out (the read passed its 3 s budget: Postgres\'s statement_timeout ended a statement, or the whole-read deadline cancelled it)',
});

// ─── Talking style coaching (docs/talking-style.md §10.5, §10.7) ──────────────
//
// The Coaching page's read runs under Compare's guards and its limiter, counted together with
// Compare's reads (TS31, `apps/server/src/agency/coaching/read.ts`). Only reads that ran are timed;
// the results and refusal reasons are Compare's vocabularies. Plans are counted by what happened to
// them (created, reviewed, completed, cancelled).

/** What a coaching read reads: the comparison's snapshot, its evidence calls, the options' cohort, a plan's progress, the settings' counts. */
export type CoachingReadKind = 'query' | 'evidence' | 'options' | 'plan' | 'settings';
/** What happened to a coaching plan. */
export type CoachingPlanEvent = 'created' | 'reviewed' | 'completed' | 'cancelled';

export const agencyCoachingReadSeconds = histogram<'read' | 'result'>(meter, 'agency_coaching_read_seconds', {
  description: 'Seconds one Coaching read took against the database, by read (query, evidence, options, plan or settings) and result (ok, timed_out, aborted or failed); cached answers are not timed',
  unit: 's',
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 1.5, 2, 3, 4, 6, 8],
});

export const agencyCoachingReadsRefusedTotal = counter<'reason'>(meter, 'agency_coaching_reads_refused_total', {
  description: 'Coaching reads refused by their guards, by reason: busy (the tenant, or the whole process, already runs its limit of Compare and Coaching reads together) or timed_out (the read passed its 3 s budget)',
});

export const agencyCoachingPlansTotal = counter<'event'>(meter, 'agency_coaching_plans_total', {
  description: 'Coaching plans by event: created, reviewed (kept going or focus changed), completed or cancelled',
});

// ─── Team performance (docs/team-performance.md §4) ───────────────────────────
//
// Compare's guards on the whole cohort, on one campaign or across the account
// (`apps/server/src/agency/team-performance/read.ts`, TP20): a statement timeout and a whole-read
// deadline of 8 s, a per-tenant and a process-wide limit, and a 30 s cache. Only reads that ran are
// timed: an answer from the cache, or one joined in flight, is not. The results and refusal reasons
// are Compare's vocabularies (`CompareReadResult`, `CompareReadRefusal`).

export const agencyTeamPerformanceReadSeconds = histogram<'result'>(meter, 'agency_team_performance_read_seconds', {
  description: 'Seconds one Team performance read took against the database, by result (ok, timed_out, aborted (the client went away) or failed); cached and joined answers are not timed',
  unit: 's',
  // To 12 s. A read normally ends by its 8 s budget; a read that has to be cancelled adds the
  // cancel's own connection and its grace, and lands past 8 s.
  buckets: [0.1, 0.25, 0.5, 1, 2, 3, 4, 6, 8, 12],
});

export const agencyTeamPerformanceReadsRefusedTotal = counter<'reason'>(meter, 'agency_team_performance_reads_refused_total', {
  description: 'Team performance reads refused by their guards, by reason: busy (the tenant, or the whole process, already runs its limit of reads) or timed_out (the read passed its 8 s budget: Postgres\'s statement_timeout ended a statement, or the whole-read deadline cancelled it)',
});

// ─── Inbound calls (docs/inbound.md; apps/server/src/agency/inbound/) ──────────────────────

/** What the inbound answer webhook answered: the router's decision, or why it never decided. */
export type InboundAnswerResult = 'stream' | 'spoken' | 'hangup' | 'fallback' | 'refused' | 'timed_out';

export const agencyInboundCallsTotal = counter<'outcome'>(meter, 'agency_inbound_calls_total', {
  description: 'Inbound calls ended, by outcome: answered, abandoned_in_queue, overflow, overflow_no_capacity, closed, voicemail, rejected or failed',
});

export const agencyInboundAnswerSeconds = histogram<'result'>(meter, 'agency_inbound_answer_seconds', {
  description: 'Seconds the inbound answer webhook took to answer the carrier, by result: stream, spoken (a message the carrier speaks), hangup, fallback, refused or timed_out',
  unit: 's',
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 4, 8],
});

/** One inbound answer webhook answered (the carrier's answer-URL timeout bounds it). */
export function trackInboundAnswer(result: InboundAnswerResult, seconds: number): void {
  agencyInboundAnswerSeconds.observe({ result }, seconds);
}

/** One inbound call ended (its spine row's outcome), once per call. */
export function trackInboundCallEnded(outcome: string): void {
  agencyInboundCallsTotal.inc({ outcome });
}

/** How an inbound caller's wait ended (`agency_inbound_wait_seconds`). */
export type InboundWaitResult = 'connected' | 'abandoned' | 'overflow' | 'failed';

/** How one offer of an inbound caller to an agent ended (`agency_inbound_offers_total`). */
export type InboundOfferResult =
  | 'connected' | 'caller_left' | 'station_lost' | 'lease_lost' | 'refused' | 'declined' | 'bind_refused'
  // Mode B, a push offer (a ring) only: not answered in time (`expired`, `accept_lapsed`, `push_failed`),
  // a station agent took the caller first (IQ73), or ended for any other reason (the absence ended).
  | 'unanswered' | 'answered_elsewhere' | 'cancelled';

/** How an inbound caller was offered (`agency_inbound_offers_total{channel}`): the station socket, or a ring to an away phone (Mode B). */
export type InboundOfferChannel = 'station' | 'push';

/** How one ring to an away agent's phone ended (`agency_inbound_rings_total`): the contract's `AgencyInboundRingResult`. */
export type InboundRingMetricResult =
  | 'answered' | 'declined' | 'expired' | 'accept_lapsed' | 'busy_on_phone' | 'push_failed' | 'caller_left'
  | 'answered_elsewhere' | 'cancelled';

/**
 * Why a waiting inbound caller was overflowed from the queue (`agency_inbound_overflows_total`):
 * `max_wait` (waited the route's maximum), `over_cap` (over `max_waiting` with nobody free at
 * once), `no_agents` (nobody in the pool could take them, now or once their current work ended:
 * everyone on a break, offline, on the phone app or outside the pool). Each is written `overflow`
 * on the spine.
 */
export type InboundOverflowReason = 'max_wait' | 'over_cap' | 'no_agents';

export const agencyInboundQueueWaiting = gauge<'route_id'>(meter, 'agency_inbound_queue_waiting', {
  description: 'Inbound callers waiting for an agent on a route right now (on offer excluded), set as the queue changes',
});

export const agencyInboundWaitSeconds = histogram<'result'>(meter, 'agency_inbound_wait_seconds', {
  description: 'Seconds an inbound caller waited in the queue (from first queueing), by how the wait ended: connected, abandoned, overflow or failed',
  unit: 's',
  buckets: [1, 5, 10, 20, 30, 60, 120, 300, 600],
});

export const agencyInboundOffersTotal = counter<'result' | 'client' | 'channel'>(meter, 'agency_inbound_offers_total', {
  description: 'Offers of an inbound caller to an agent, by how each ended: connected, caller_left (hung up while offered), station_lost, lease_lost, refused (the call or the session was no longer free, or the station could no longer take inbound calls), declined (the agent hung up the offer, or declined the ring), bind_refused (the bridge would not bind the agent\'s socket), unanswered (a ring expired, lapsed after the answer, or its push failed), answered_elsewhere (a station agent took the caller mid-ring) or cancelled (a ring ended with its away break); by the station\'s client (web: the console, mobile: a phone) and by channel (station: the station socket, push: a ring to an away phone)',
});

export const agencyInboundRingsTotal = counter<'result'>(meter, 'agency_inbound_rings_total', {
  description: 'Rings of an away agent\'s phone for an inbound caller (Mode B), by how each ended: answered, declined, expired, accept_lapsed, busy_on_phone, push_failed, caller_left, answered_elsewhere or cancelled',
});

export const agencyInboundRingAnswerSeconds = histogram(meter, 'agency_inbound_ring_answer_seconds', {
  description: 'Seconds from the start of a ring to the agent answering it on the phone (Mode B; the ring window is 20 s)',
  unit: 's',
  buckets: [1, 2, 4, 6, 8, 10, 12, 15, 20],
});

export const agencyInboundRingBindSeconds = histogram(meter, 'agency_inbound_ring_bind_seconds', {
  description: 'Seconds from the agent answering a ring on the phone to the call binding to the app\'s station (Mode B; the accept grace is 15 s): the cold start\'s headroom',
  unit: 's',
  buckets: [0.5, 1, 2, 3, 4, 6, 8, 10, 12, 15],
});

export const agencyInboundAnsweredWaitSeconds = histogram<'channel'>(meter, 'agency_inbound_answered_wait_seconds', {
  description: 'Seconds a connected inbound caller waited in the queue (from first queueing), by the channel of the offer that connected them: station (the station socket) or push (a ring to an away phone)',
  unit: 's',
  buckets: [1, 5, 10, 20, 30, 60, 120, 300, 600],
});

/**
 * Why an away agent's `away_ring` ended (`agency_away_ring_ended_total`): the server's reasons
 * (the contract's `AgencyRingOffReason`, the `ring_off` push's), or `returned`, the agent back in
 * the app (a station attaching) or the app's own `device_away` (the away notification's "Stop
 * ringing", a ring then declined if it was ringing). An end no label says truly (a session that was
 * never ringable, a stale call row) is not counted.
 */
export type AwayRingEndedReason =
  | 'ring_missed' | 'revoked' | 'opted_out' | 'flag_off' | 'max_age' | 'taken_over' | 'left' | 'returned';

export const agencyAwayRingEndedTotal = counter<'reason'>(meter, 'agency_away_ring_ended_total', {
  description: 'Absences on away_ring (an away agent\'s phone rung for inbound callers, Mode B) that ended, by why: ring_missed, revoked, opted_out, flag_off, max_age, taken_over (another device took the station), left (the session was left with the phone parked on it: Leave from another device, or ended as idle by a join in another tenant) or returned (the agent came back to the app, or the app paused itself as away)',
});

export const agencyInboundOverflowsTotal = counter<'reason'>(meter, 'agency_inbound_overflows_total', {
  description: 'Inbound callers overflowed from the queue (the route\'s overflow action), by why: max_wait (waited the route\'s maximum), over_cap (over max_waiting with nobody free) or no_agents (nobody in the pool could take them)',
});

/**
 * One inbound route's waiting callers now. A route nobody waits on any more reports 0 at the next
 * export and its series then goes (a deleted route keeps no series for the process's life).
 */
export function trackInboundQueueWaiting(routeId: string, waiting: number): void {
  if (waiting === 0) agencyInboundQueueWaiting.retire({ route_id: routeId }, 0);
  else agencyInboundQueueWaiting.set({ route_id: routeId }, waiting);
}

/** One waiting caller overflowed from the queue. */
export function trackInboundOverflow(reason: InboundOverflowReason): void {
  agencyInboundOverflowsTotal.inc({ reason });
}

/** One inbound caller's wait ended (once per call that queued). */
export function trackInboundWait(result: InboundWaitResult, seconds: number): void {
  agencyInboundWaitSeconds.observe({ result }, Math.max(0, seconds));
}

/**
 * One offer's end, with the client of the station it went to (`web` or `mobile`): how many callers
 * go to phones, beside the consoles (an app build without `caps=inbound` is never offered one).
 */
export function trackInboundOffer(result: InboundOfferResult, client: 'web' | 'mobile', channel: InboundOfferChannel = 'station'): void {
  agencyInboundOffersTotal.inc({ result, client, channel });
}

/** One ring of an away agent's phone ended (Mode B), once per ring. */
export function trackInboundRing(result: InboundRingMetricResult): void {
  agencyInboundRingsTotal.inc({ result });
}

/** A ring was answered on the phone (`…/ring/answering`, or an attach mid-ring): seconds since it started. */
export function trackInboundRingAnswer(seconds: number): void {
  agencyInboundRingAnswerSeconds.observe(Math.max(0, seconds));
}

/** An answered ring bound to the app's station: seconds since it was answered (the grace's headroom). */
export function trackInboundRingBind(seconds: number): void {
  agencyInboundRingBindSeconds.observe(Math.max(0, seconds));
}

/** A queued inbound caller was connected: their wait, by the channel of the offer that connected them. */
export function trackInboundAnsweredWait(channel: InboundOfferChannel, seconds: number): void {
  agencyInboundAnsweredWaitSeconds.observe({ channel }, Math.max(0, seconds));
}

/** One `away_ring` absence ended, once per absence. */
export function trackAwayRingEnded(reason: AwayRingEndedReason): void {
  agencyAwayRingEndedTotal.inc({ reason });
}

// ─── Inbound operations (docs/inbound.md §3.2, §8.1; `telephony/credentials/inbound-monitor.ts`) ─

/**
 * What the scheduled health check found for one inbound-enabled credential's carrier Application:
 * the health check's own answers (`ok`, `url_mismatch`, `app_missing`, `unreachable`), or
 * `failed` when it could not run (the carrier refused the credential, its secret cannot be opened).
 */
export type InboundApplicationHealth = 'ok' | 'url_mismatch' | 'app_missing' | 'unreachable' | 'failed';

/** Every {@link InboundApplicationHealth}, so each pass sets every series (zeros included). */
export const INBOUND_APPLICATION_HEALTHS: readonly InboundApplicationHealth[] = ['ok', 'url_mismatch', 'app_missing', 'unreachable', 'failed'];

export const agencyInboundConnectAvailable = gauge(meter, 'agency_inbound_connect_available', {
  description: '1 when this deployment puts inbound callers through to agents (MEDIA_WORKERS=0), 0 when it cannot (media workers on: every open route answers with the call-back message, IB8); set at boot',
});

export const agencyInboundApplications = gauge<'health'>(meter, 'agency_inbound_applications', {
  description: 'Credentials with inbound enabled, by the last scheduled health check of their carrier Application: ok, url_mismatch, app_missing, unreachable or failed (the check could not run)',
});

export const agencyInboundNumbersOnTrunk = gauge(meter, 'agency_inbound_numbers_on_trunk', {
  description: 'Numbers linked to inbound that the last scheduled health check found attached to a SIP trunk on their carrier account: their calls go to the trunk, not here (docs/twilio.md TW33); 0 when none, or when no check could ask',
});

export const agencyInboundNumbersOffApp = gauge(meter, 'agency_inbound_numbers_off_app', {
  description: 'Numbers linked to inbound that the last scheduled health check found on no inbound app or another one at their carrier, and not on a SIP trunk: their calls do not reach here until a Re-point puts them back; 0 when none, or when no check could ask',
});

/** Whether inbound callers can be put through to agents on this deployment (set once, at boot). */
export function trackInboundConnectAvailable(available: boolean): void {
  agencyInboundConnectAvailable.set(available ? 1 : 0);
}

/** One scheduled health pass: how many inbound-enabled credentials ended in each result. */
export function trackInboundApplicationHealth(counts: Readonly<Record<InboundApplicationHealth, number>>): void {
  for (const health of INBOUND_APPLICATION_HEALTHS) agencyInboundApplications.set({ health }, counts[health]);
}

/** One scheduled health pass: how many linked numbers, across every credential checked, are on a SIP trunk now. */
export function trackInboundNumbersOnTrunk(count: number): void {
  agencyInboundNumbersOnTrunk.set(count);
}

/** One scheduled health pass: how many linked numbers, across every credential checked, are off the inbound app (not on a trunk). */
export function trackInboundNumbersOffApp(count: number): void {
  agencyInboundNumbersOffApp.set(count);
}

// ─── Live call listening (docs/listening.md) ─────────────────────────────────
//
// A supervisor listening in silently to a call in progress. Set and counted by the process that
// owns the call (the primary, or a media worker), so with workers on every series is per process:
// sum them. No tenant, account, call, listen or user ids as labels: the logs and the session rows
// (`agency_listen_sessions`) name them; these say how many and why.

/**
 * How a listen grant (`POST /proxy/agency/live-calls/:callId/listen`) ended
 * (`agency_listen_grants_total`): `granted`, or the refusal's code (the contract's
 * `AgencyListenErrorCode`).
 */
export type ListenGrantResult =
  | 'granted'
  | 'listen_call_not_live' | 'listen_recording_off' | 'listen_limit_call' | 'listen_limit_server'
  | 'listen_own_call' | 'listen_unavailable';

/** Why a listen session ended (`agency_listen_sessions_ended_total`): the contract's `AgencyListenEndReason`. */
export type ListenEndMetricReason =
  | 'call_ended' | 'listener_stopped' | 'listener_disconnected' | 'permission_revoked' | 'superseded'
  | 'send_backlog' | 'tap_error' | 'server_shutdown' | 'server_restarted' | 'access_unverified';

/**
 * Where the listener tap failed a frame or a send (`agency_listen_tap_errors_total`): `decode`
 * (the carrier's audio to PCM16), `encode` (PCM16 to A-law), `frame` (cutting an agent's A-law
 * into 20 ms frames, or building the tagged message), `send` (one listener's socket threw), `open`
 * (opening the tap for a listener threw: that listen is refused). Each failure drops that frame for
 * its listeners (or that listener, or that listen), never the call's audio.
 */
export type ListenTapErrorStage = 'decode' | 'encode' | 'frame' | 'send' | 'open';

export const agencyListenSessionsActive = gauge(meter, 'agency_listen_sessions_active', {
  description: 'Listen sessions open in this process now (a supervisor listening to a call it owns)',
}, 0);

export const agencyListenGrantsTotal = counter<'result'>(meter, 'agency_listen_grants_total', {
  description: 'Listen grants asked for, by result: granted, or the refusal (listen_call_not_live, listen_recording_off, listen_limit_call, listen_limit_server, listen_own_call, listen_unavailable)',
});

export const agencyListenSessionsEndedTotal = counter<'reason'>(meter, 'agency_listen_sessions_ended_total', {
  description: 'Listen sessions ended, by why: call_ended, listener_stopped, listener_disconnected, permission_revoked, superseded, send_backlog, tap_error, server_shutdown, server_restarted (closed by the reap after a process died) or access_unverified (the access re-check could not be made for too long)',
});

export const agencyListenSessionSeconds = histogram(meter, 'agency_listen_session_seconds', {
  description: 'How long one listen session lasted, from its row written to its end (server_restarted sessions excluded: their end is the reap, not the listen)',
  unit: 's',
  buckets: [5, 15, 30, 60, 120, 300, 600, 1200, 1800, 3600],
});

export const agencyListenTapErrorsTotal = counter<'stage'>(meter, 'agency_listen_tap_errors_total', {
  description: 'Frames or sends the listener tap failed and dropped, by stage: decode, encode, frame, send, or open (opening the tap for a listener threw; that listen is refused). The call\'s own audio is never affected',
});

/** The listen sessions this process holds now (set as they open and close). */
export function trackListenSessionsActive(count: number): void {
  agencyListenSessionsActive.set(Math.max(0, count));
}

/** One grant answered. */
export function trackListenGrant(result: ListenGrantResult): void {
  agencyListenGrantsTotal.inc({ result });
}

/** One session ended, once per session: why, and how long it lasted (not for a reaped session). */
export function trackListenSessionEnded(reason: ListenEndMetricReason, seconds?: number): void {
  agencyListenSessionsEndedTotal.inc({ reason });
  if (seconds !== undefined && reason !== 'server_restarted') agencyListenSessionSeconds.observe(Math.max(0, seconds));
}

/** One failed tap step (a frame dropped, or one listener's send). */
export function trackListenTapError(stage: ListenTapErrorStage): void {
  agencyListenTapErrorsTotal.inc({ stage });
}

// ─── Floor assist: Need help and supervisor messages (LF4, LF5) ──────────────
//
// An agent's Need help request and a supervisor's message to an agent's station. Counted by the
// process that made the transition (the one that holds the agent's station; the primary for the
// expiry sweep and for a session ended from another tenant's join), so with media workers every
// series is per process: sum them. No tenant, account, session or user ids as labels: the audit
// rows and `agency_supervisor_messages` name them.

/** Why a Need help request ended (`agency_help_requests_cleared_total`): the contract's `AgencyHelpClearedReason`. */
export type HelpClearedMetricReason = 'answered' | 'cancelled' | 'expired' | 'session_ended';

/**
 * The agent's state when they raised Need help (`agency_help_requests_raised_total`'s `state`; agent
 * station BE-9): the contract's `AgencyAgentState`, six values.
 */
export type HelpRaisedMetricState = 'offline' | 'available' | 'reserved' | 'on_call' | 'wrapup' | 'break';

/** How a message to an agent's station went (`agency_supervisor_messages_total`). */
export type SupervisorMessageResult = 'delivered' | 'agent_not_live';

export const agencyHelpRequestsRaisedTotal = counter<'state'>(meter, 'agency_help_requests_raised_total', {
  description: 'Need help requests raised by agents, by the agent\'s state when they raised it: offline, available, reserved, on_call, wrapup or break (a repeated raise while one is open is not counted)',
});

export const agencyHelpRequestsClearedTotal = counter<'reason'>(meter, 'agency_help_requests_cleared_total', {
  description: 'Need help requests ended, by why: answered (a supervisor listened or sent a message), cancelled (by the agent), expired (15 minutes unanswered) or session_ended (the agent left). Each request is counted once',
});

export const agencyHelpAnswerSeconds = histogram(meter, 'agency_help_answer_seconds', {
  description: 'How long an answered Need help request waited, from the raise to the supervisor\'s answer',
  unit: 's',
  buckets: [5, 15, 30, 60, 120, 300, 600, 900],
});

export const agencySupervisorMessagesTotal = counter<'result'>(meter, 'agency_supervisor_messages_total', {
  description: 'Supervisor messages to an agent\'s station (Talk to agent, Send reminder), by result: delivered, or agent_not_live (no live station could receive it)',
});

export const agencySupervisorMessageMarkFailuresTotal = counter(meter, 'agency_supervisor_message_mark_failures_total', {
  description: 'Supervisor messages a station took whose row could not be marked delivered (tried twice): the supervisor was told it was delivered, the audit row says so, and the stored row still reads delivered = false',
});

/** One request raised, in the agent's state at the raise. */
export function trackHelpRaised(state: HelpRaisedMetricState): void {
  agencyHelpRequestsRaisedTotal.inc({ state });
}

/** One request ended, once per request; an answer with how long it waited. */
export function trackHelpCleared(reason: HelpClearedMetricReason, answerSeconds?: number): void {
  agencyHelpRequestsClearedTotal.inc({ reason });
  if (reason === 'answered' && answerSeconds !== undefined) agencyHelpAnswerSeconds.observe(Math.max(0, answerSeconds));
}

/** One message sent, or refused for want of a station. */
export function trackSupervisorMessage(result: SupervisorMessageResult): void {
  agencySupervisorMessagesTotal.inc({ result });
}

/** A delivered message whose row could not be marked delivered. */
export function trackSupervisorMessageMarkFailed(): void {
  agencySupervisorMessageMarkFailuresTotal.inc();
}

// ─── Breaks over their limit (agent station BE-12, AS12) ─────────────────────
//
// A break that ran past its reason's `limit_minutes`, counted once when the event that ends it is
// written (`agency_agent_session_events.break_overrun_seconds`, 0060), by the process that wrote the
// transition (sum across processes). By tenant, as the dialer's per-tenant counters are; the agent
// report and the event rows name the agent and the account.

export const agencyBreakOverrunsTotal = counter<'tenant_id'>(meter, 'agency_break_overruns_total', {
  description: 'Breaks that ran past their reason\'s limit, counted when the break ended (a reserved break, a reason with no limit and a break cut by a restart never count)',
});

/** One break ended past its limit. */
export function trackBreakOverrun(tenantId: string): void {
  agencyBreakOverrunsTotal.inc({ tenant_id: tenantId });
}

// ─── A working agent's station going away (agent station BE-11, AS16) ────────
//
// Counted by the process that held the station socket, for a socket that closed while the agent
// was working: available, reserved, on a call or in wrap-up, or on a soft-phone call (a soft-phone
// agent sits on `break`/`soft_phone`, so `state` reads `break` for that one). A break, a
// superseded socket (another device took the station) and the agent's own leave (the lease is
// cleared first, or the session ends before the verdict) never count. By tenant, as the dialer's
// per-tenant counters are; the account is in the floor's alerts (`GET /proxy/agency/floor/alerts`),
// not a label. `outcome` is the verdict, and the count lands when it is in: `returned` when a
// station attached again to the same session within 20 s (the floor's "gone",
// `AGENCY_FLOOR_DISCONNECTED_ALERT_AFTER_MS`), at that attach; `lost` when none had, 20 s after the
// drop (`StationRegistry.noteWorkingDrop`). A drop whose 20 s straddle a restart is not counted.
// The reconnect histogram is how long a station that went was away before one attached again to
// the same session, in that same process (memory only, so a restart in between is not seen), by app.

/** Which app's station went. */
export type StationDropClientKind = 'web' | 'mobile';

/** What the agent was doing when their station went (the working states, and `break` for a live soft-phone call). */
export type StationDropState = 'available' | 'reserved' | 'on_call' | 'wrapup' | 'break';

/** A drop's verdict: the station came back within 20 s (`returned`), or it did not (`lost`). */
export const STATION_DROP_OUTCOMES = ['lost', 'returned'] as const;
export type StationDropOutcome = (typeof STATION_DROP_OUTCOMES)[number];

export const agencyStationDisconnectsTotal = counter<'tenant_id' | 'client_kind' | 'state' | 'outcome'>(meter, 'agency_station_disconnects_total', {
  description: 'Station sockets that closed while their agent was working (available, reserved, on_call, wrapup, or break on a live soft-phone call), by app, state and outcome (returned: a station attached again within 20 s; lost: none did), counted when the outcome is known; never a break, a supersede or a leave',
});

export const agencyStationReconnectSeconds = histogram<'client_kind'>(meter, 'agency_station_reconnect_seconds', {
  description: 'How long a station that went was away before a station attached again to the same session in the same process, by app',
  unit: 's',
  buckets: [1, 2, 5, 10, 20, 30, 60, 120, 300, 900, 3600],
});

/** A working agent's station went, and came back within 20 s (`returned`) or did not (`lost`). */
export function trackStationDisconnect(
  tenantId: string,
  clientKind: StationDropClientKind,
  state: StationDropState,
  outcome: StationDropOutcome,
): void {
  agencyStationDisconnectsTotal.inc({ tenant_id: tenantId, client_kind: clientKind, state, outcome });
}

/** A station came back after `seconds` away. */
export function trackStationReconnect(clientKind: StationDropClientKind, seconds: number): void {
  agencyStationReconnectSeconds.observe({ client_kind: clientKind }, Math.max(0, seconds));
}

// ─── The MagickVoice link (docs/integrations.md §2, MV14) ─────────────────────
//
// One check of a MagickVoice integration key through the transport port: a connect, a re-check or
// a replace. Both labels are closed sets, so the series stay bounded whatever MagickVoice answers.

/** Which check. */
export type IntegrationCheckKind = 'connect' | 'verify' | 'rotate';
/**
 * Its outcome: ok; refused (MagickVoice said no: a final transport code); unavailable (unreachable,
 * too slow, busy or an unreadable reply); mismatch (the key is for another integration or account);
 * unreadable (the sealed key did not open here).
 */
export type IntegrationCheckOutcome = 'ok' | 'refused' | 'unavailable' | 'mismatch' | 'unreadable';

export const agencyIntegrationChecksTotal = counter<'kind' | 'outcome'>(meter, 'agency_integration_checks_total', {
  description: 'MagickVoice key checks (GET /integrations/v1/me through the transport port), by kind (connect, verify, rotate) and outcome (ok, refused, unavailable, mismatch, unreadable)',
});

/** One key check finished. */
export function trackIntegrationCheck(kind: IntegrationCheckKind, outcome: IntegrationCheckOutcome): void {
  agencyIntegrationChecksTotal.inc({ kind, outcome });
}

// ─── MagickVoice's signed events (docs/integrations.md MV106–MV116) ──────────

/** A signing-secret write (MV108–MV110): the first save, a replace (the old one kept in its grace), a removal. */
export type IntegrationSigningSecretWrite = 'set' | 'replace' | 'clear';

export const agencyIntegrationSigningSecretWritesTotal = counter<'kind'>(meter, 'agency_integration_signing_secret_writes_total', {
  description: 'MagickVoice signing-secret writes on Settings › Integrations, by kind (set, replace, clear)',
});

export function trackIntegrationSigningSecretWrite(kind: IntegrationSigningSecretWrite): void {
  agencyIntegrationSigningSecretWritesTotal.inc({ kind });
}

/** An event's type: MagickVoice's five, `other` (a type or version this build does not know), `none` (refused before it was read). */
export type IntegrationEventTypeLabel =
  | 'message.sent' | 'message.delivered' | 'message.read' | 'message.failed' | 'automation_run.finished' | 'other' | 'none';
/**
 * What the receiver did with one delivery: `applied` (a run moved), `unchanged` (the run stands:
 * behind it or final), `duplicate` (an event id seen before), `unknown_run` (no run of this link's
 * account by that key), `ignored` (an `other` event), `not_ready` (the run not yet recorded sent:
 * 503, delivered again); refusals: `not_found` (no live link), `no_secret`, `store_unavailable`
 * (the secret will not open here), `missing_headers`, `malformed`, `expired`, `mismatch`,
 * `invalid_payload` (the signature error's reasons), `account_mismatch`, `error` (the apply threw).
 */
export type IntegrationEventResultLabel =
  | 'applied' | 'unchanged' | 'duplicate' | 'unknown_run' | 'ignored' | 'not_ready'
  | 'not_found' | 'no_secret' | 'store_unavailable'
  | 'missing_headers' | 'malformed' | 'expired' | 'mismatch' | 'invalid_payload'
  | 'account_mismatch' | 'error';

export const agencyIntegrationEventsTotal = counter<'type' | 'result'>(meter, 'agency_integration_events_total', {
  description: 'MagickVoice webhook deliveries to a link\'s receiver, by event type (five, other, none) and result (applied, unchanged, duplicate, unknown_run, ignored, not_ready, or the refusal)',
});

export function trackIntegrationEvent(type: IntegrationEventTypeLabel, result: IntegrationEventResultLabel): void {
  agencyIntegrationEventsTotal.inc({ type, result });
}

/**
 * What the events sweep (MV120–MV124) did with one event it read from `GET /events`: the receiver's
 * results (`applied`, `unchanged`, `duplicate`: a pushed copy came first, `unknown_run`, `ignored`,
 * `not_ready`: the run's send in flight, the cursor kept before it), `account_mismatch` (an event of
 * another MagickVoice account; never expected), `error` (the apply threw), `unreadable` (an entry
 * this build cannot read; type `none`) and `unapplied` (an apply that kept throwing, gone past,
 * MV121 amended).
 */
export type IntegrationEventPolledResultLabel =
  | 'applied' | 'unchanged' | 'duplicate' | 'unknown_run' | 'ignored' | 'not_ready' | 'account_mismatch' | 'error'
  | 'unreadable' | 'unapplied';

export const agencyIntegrationEventsPolledTotal = counter<'type' | 'result'>(meter, 'agency_integration_events_polled_total', {
  description: 'MagickVoice events the events sweep read and applied through the receiver\'s path, by event type (five, other, none) and result',
});

export function trackIntegrationEventPolled(type: IntegrationEventTypeLabel, result: IntegrationEventPolledResultLabel): void {
  agencyIntegrationEventsPolledTotal.inc({ type, result });
}

/**
 * How one link's pass of the events sweep ended (MV120–MV124): `caught_up` (MagickVoice had no
 * more), `bounded` (the pass's page bound reached; the next pass goes on), `stalled` (an event about
 * a send in flight: the cursor kept before its page), `held` (the automations off, the link or its
 * key not usable now: nothing asked), `cursor_expired` (MagickVoice no longer had the cursor: the
 * sweep starts again from its oldest event, MV122), `error` (MagickVoice did not answer usefully, or
 * an apply threw), `fenced` (another pass moved the cursor or took the link).
 */
export type IntegrationEventSweepResult = 'caught_up' | 'bounded' | 'stalled' | 'held' | 'cursor_expired' | 'error' | 'fenced';

export const agencyIntegrationEventSweepsTotal = counter<'result'>(meter, 'agency_integration_event_sweeps_total', {
  description: 'Events sweep passes over a link, by how they ended (caught_up, bounded, stalled, held, cursor_expired, error, fenced)',
});

export function trackIntegrationEventSweep(result: IntegrationEventSweepResult): void {
  agencyIntegrationEventSweepsTotal.inc({ result });
}

// ─── Automation rules' outbox (docs/integrations.md §8, MV36–MV41) ───────────
//
// The run log the automation worker sends (`agency_action_runs`, 0080), counted by the primary
// process that runs the worker (once per deployment) and by whoever enqueues (phase 2's save sites).
// Bounded labels only: the trigger and the action kind are closed lists, `reason` is the worker's
// failure class (`ActionRunFailureClass`), never an error message, a tenant or a campaign.

/** A rule's trigger (`AGENCY_AUTOMATION_TRIGGER_KINDS`). */
export type ActionRunTriggerLabel =
  | 'call.dispositioned' | 'call.unanswered' | 'call.finished' | 'campaign.paused' | 'campaign.stopped' | 'campaign.completed';
/** What an enqueue did with one firing rule. */
export type ActionRunEnqueueResult = 'pending' | 'skipped' | 'duplicate';
/** A rule's action (`AGENCY_AUTOMATION_ACTION_KINDS`). */
export type ActionRunActionLabel = 'whatsapp_template' | 'run_automation';
/**
 * Why a send did not land: the transport's error class, or the worker's own (`not_linked`: no live
 * link; `link_failed`: the link's last check failed; `key_unreadable`: its key does not open here).
 */
export type ActionRunFailureClass =
  | 'client_error' | 'rate_limited' | 'server_error' | 'conflict' | 'network' | 'timeout' | 'unexpected'
  | 'not_linked' | 'link_failed' | 'key_unreadable' | 'tries_exhausted' | 'internal' | 'dnc_unavailable'
  // MV76: a 402, tried again under the same key.
  | 'insufficient_credits'
  // MV81: the key replaced while a send's outcome was unclear.
  | 'key_rotated';
/**
 * Why a run was dropped before a send: the account's automations switched off (MV39), its
 * campaign stopped (MV48, MV55), or its campaign stopped and its unclear send was not confirmed
 * within `AGENCY_AUTOMATION_UNCLEAR_AFTER_STOP_HOURS` (MV98), or the tenant's account on hold
 * (docs/tenant-access.md TA10).
 */
export type ActionRunCancelReason = 'automations_disabled' | 'campaign_stopped' | 'unclear_send_after_stop' | 'account_on_hold';
/** Where a safety check stopped or held a run (MV49): as it was written, or just before its send. */
export type ActionRunSafetyStage = 'enqueue' | 'send';
/** Why a safety check skipped a run (MV49–MV55): a closed list, the run's `reason`. */
export type ActionRunSkipReason =
  | 'dnc_listed' | 'dnc_unavailable' | 'number_unverifiable' | 'outcome_suppressed' | 'contact_cap_reached'
  | 'no_calling_window' | 'campaign_stopped' | 'call_not_found'
  // MV75: a `run_automation` run, never sent in phase 2.
  | 'automations_not_available'
  // MV150: a `run_automation` run whose rule holds a value name MagickVoice refuses.
  | 'rule_invalid'
  // MV162: the rule already ran for this contact, or is waiting to.
  | 'already_ran_for_contact';
/**
 * What one status check did (MV70–MV74): `moved` (the run's status went forward), `unchanged`
 * (asked, no move), `held` (not asked: the automations off, a link or key that cannot be used now),
 * `error` (MagickVoice did not answer usefully; asked again later), `stopped` (the checks ended:
 * the ceiling, a message MagickVoice no longer has, or no live link).
 */
export type ActionRunStatusCheckResult = 'moved' | 'unchanged' | 'held' | 'error' | 'stopped';
/** The status a check moved a run to; `cancelled` an automation's (MV127). */
export type ActionRunStatusMoveLabel = 'delivered' | 'read' | 'failed' | 'cancelled';
/** Why a safety check held a run for later without counting a try (MV52, MV54). */
export type ActionRunDeferReason = 'outside_calling_hours' | 'pace_limited';
/** The outcome-save site whose enqueue failed and was rolled back to its savepoint (MV47). */
/**
 * Where an automation enqueue ran under its savepoint: the outcome-save sites (MV42–MV45), the
 * settle of a connected call whose outcome was saved while it was still live (`call_ended`, MV160),
 * and the campaign's transitions by the trigger they fire (MV130): `campaign_paused` (every pause: a
 * supervisor's, the abandonment guardrail's, the carrier account's), `campaign_stopped`,
 * `campaign_completed`. A closed list, so the label stays bounded.
 */
export type ActionRunHookSite =
  | 'disposition' | 'dnc_mark' | 'lapsed_wrapup' | 'unanswered' | 'call_ended'
  | 'campaign_paused' | 'campaign_stopped' | 'campaign_completed';

export const agencyActionRunsEnqueuedTotal = counter<'trigger' | 'result'>(meter, 'agency_action_runs_enqueued_total', {
  description: 'Automation rules that fired, by trigger and what the enqueue did: pending (to send), skipped (a variable had no value) or duplicate (the de-dup key already held a run)',
});

export const agencyActionRunsClaimedTotal = counter(meter, 'agency_action_runs_claimed_total', {
  description: 'Automation runs the worker claimed to send (FOR UPDATE SKIP LOCKED), a lease re-claim included',
});

export const agencyActionRunsSentTotal = counter<'action'>(meter, 'agency_action_runs_sent_total', {
  description: 'Automation runs the integration accepted, by action',
});

export const agencyActionRunsFailedTotal = counter<'action' | 'reason'>(meter, 'agency_action_runs_failed_total', {
  description: 'Automation runs that failed for good, by action and failure class (a refusal, no linked key, or every try used)',
});

export const agencyActionRunsRetriedTotal = counter<'action' | 'reason'>(meter, 'agency_action_runs_retried_total', {
  description: 'Automation runs scheduled to try again, by action and failure class (a send that failed, or a link or key that could not be used yet)',
});

export const agencyActionRunsCancelledTotal = counter<'reason'>(meter, 'agency_action_runs_cancelled_total', {
  description: 'Automation runs dropped before a send, by reason (the tenant\'s automations switched off, the campaign stopped, the campaign stopped and an unclear send was not confirmed in time, or the tenant\'s account on hold)',
});

export const agencyActionRunsSkippedTotal = counter<'stage' | 'reason'>(meter, 'agency_action_runs_skipped_total', {
  description: 'Automation runs a safety check skipped, by stage (enqueue, send) and reason (DNC, a suppress outcome, the per-contact cap, no calling window, the campaign stopped)',
});

export const agencyActionRunsDeferredTotal = counter<'stage' | 'reason'>(meter, 'agency_action_runs_deferred_total', {
  description: 'Automation runs a safety check held for later without counting a try, by stage (enqueue, send) and reason (outside the contact\'s calling hours, the account\'s sending pace)',
});

export const agencyActionRunHookFailuresTotal = counter<'site'>(meter, 'agency_action_run_hook_failures_total', {
  description: 'Outcome saves and campaign transitions whose automation enqueue failed and was rolled back to its savepoint (the outcome or the transition kept, the runs not written), by site',
});

export const agencyActionRunClaimLagSeconds = histogram(meter, 'agency_action_run_claim_lag_seconds', {
  description: 'Seconds from when an automation run was due to when the worker claimed it',
  unit: 's',
  buckets: [1, 2, 5, 10, 30, 60, 120, 300, 900, 3600],
});

/** One firing rule enqueued. */
export function trackActionRunEnqueued(trigger: ActionRunTriggerLabel, result: ActionRunEnqueueResult): void {
  agencyActionRunsEnqueuedTotal.inc({ trigger, result });
}

/** One run claimed, `lagSeconds` after it was due. */
export function trackActionRunClaimed(lagSeconds: number): void {
  agencyActionRunsClaimedTotal.inc();
  agencyActionRunClaimLagSeconds.observe(Math.max(0, lagSeconds));
}

/** One run accepted by MagickVoice. */
export function trackActionRunSent(action: ActionRunActionLabel): void {
  agencyActionRunsSentTotal.inc({ action });
}

/** One run failed for good. */
export function trackActionRunFailed(action: ActionRunActionLabel, reason: ActionRunFailureClass): void {
  agencyActionRunsFailedTotal.inc({ action, reason });
}

/** One send to try again. */
export function trackActionRunRetried(action: ActionRunActionLabel, reason: ActionRunFailureClass): void {
  agencyActionRunsRetriedTotal.inc({ action, reason });
}

/** `count` runs dropped before a send. */
export function trackActionRunCancelled(reason: ActionRunCancelReason, count = 1): void {
  if (count > 0) agencyActionRunsCancelledTotal.inc({ reason }, count);
}

/** One run skipped by a safety check. */
export function trackActionRunSkipped(stage: ActionRunSafetyStage, reason: ActionRunSkipReason): void {
  agencyActionRunsSkippedTotal.inc({ stage, reason });
}

/** One run held for later by a safety check. */
export function trackActionRunDeferred(stage: ActionRunSafetyStage, reason: ActionRunDeferReason): void {
  agencyActionRunsDeferredTotal.inc({ stage, reason });
}

/** One outcome save whose enqueue failed (the outcome kept). */
export function trackActionRunHookFailure(site: ActionRunHookSite): void {
  agencyActionRunHookFailuresTotal.inc({ site });
}

export const agencyActionRunStatusChecksTotal = counter<'result'>(meter, 'agency_action_run_status_checks_total', {
  description: 'Status checks of automation messages MagickVoice accepted, by result (moved, unchanged, held, error, stopped)',
});

export const agencyActionRunsStatusMovedTotal = counter<'status'>(meter, 'agency_action_runs_status_moved_total', {
  description: 'Automation runs a status check moved forward, by the status reached (delivered, read, failed, cancelled)',
});

/** One status check made (or held). */
export function trackActionRunStatusCheck(result: ActionRunStatusCheckResult): void {
  agencyActionRunStatusChecksTotal.inc({ result });
}

/** One run moved forward by a status check. */
export function trackActionRunStatusMoved(status: ActionRunStatusMoveLabel): void {
  agencyActionRunsStatusMovedTotal.inc({ status });
}

// ─── Predictive dialling, phase 2: the engine (docs/predictive.md §6) ─────────
//
// What the predictive engine does, per running predictive campaign, beside phase 1's measured
// estimates above. Two halves:
//
// - **The pacing half** (the leader's, `apps/server/src/agency/pacing/predictive-pacing-state.ts`):
//   one snapshot of every predictive campaign the process leads, replaced whole by the brake's
//   15 s adjustment and expired at collection after {@link AGENCY_LIVE_ATTEMPTS_TTL_MS}, as the
//   estimates are. Labels `tenant_id` and `campaign_id` (and `reason` on the 1:1 gauge), predictive
//   campaigns only. One leader per campaign, but a failover can publish two for a minute:
//   aggregate with `max by (campaign_id)`.
// - **The dialler half**: counters and histograms observed on each pooled dial, at the answer and
//   when surplus ringing is cancelled. Histograms carry `tenant_id` only (the series-cost rule).

/** One predictive campaign as its leader paces it. */
export type AgencyPredictivePacingSample = {
  tenant_id: string;
  campaign_id: string;
  /** Calls in flight per free agent the brake allows now (1 while dialling 1:1). */
  ratio: number;
  /** Why it dials 1:1 (PD9, PD10), or null when predictive runs. */
  oneToOneReason: string | null;
  /** Abandoned over answered today on the campaign, percent, or null under 50 answered today (the brake's gate). */
  dayAbandonedPct: number | null;
  /** The campaign's target abandoned rate, percent. */
  targetAbandonedPct: number;
};

let _agencyPredictivePacing: readonly AgencyPredictivePacingSample[] = [];
let _agencyPredictivePacingAt = 0;

/** Replace the exported snapshot (whole-array replace, copied). */
export function setAgencyPredictivePacing(samples: readonly AgencyPredictivePacingSample[]): void {
  _agencyPredictivePacing = [...samples];
  _agencyPredictivePacingAt = Date.now();
}

/** Test seam. */
export function resetAgencyPredictivePacing(): void {
  _agencyPredictivePacing = [];
  _agencyPredictivePacingAt = 0;
}

function livePredictivePacing(): readonly AgencyPredictivePacingSample[] {
  if (_agencyPredictivePacingAt === 0) return [];
  if (Date.now() - _agencyPredictivePacingAt > AGENCY_LIVE_ATTEMPTS_TTL_MS) return [];
  return _agencyPredictivePacing;
}

observableGauge<'tenant_id' | 'campaign_id'>(meter, 'agency_predictive_ratio', {
  description: 'Predictive campaign: calls in flight per free agent the brake allows now (1 while dialling 1:1)',
}, (observe) => {
  for (const s of livePredictivePacing()) {
    if (Number.isFinite(s.ratio)) observe(s.ratio, { tenant_id: s.tenant_id, campaign_id: s.campaign_id });
  }
});

observableGauge<'tenant_id' | 'campaign_id' | 'reason'>(meter, 'agency_predictive_one_to_one', {
  description: 'Predictive campaign dialling 1:1, 1 with the reason (flag_off, media_workers, carrier_not_capable, agents_below_minimum); absent while predictive runs',
}, (observe) => {
  for (const s of livePredictivePacing()) {
    if (s.oneToOneReason) observe(1, { tenant_id: s.tenant_id, campaign_id: s.campaign_id, reason: s.oneToOneReason });
  }
});

observableGauge<'tenant_id' | 'campaign_id'>(meter, 'agency_predictive_day_abandoned_pct', {
  description: 'Predictive campaign: abandoned over answered calls today, percent (absent under 50 answered today, as the brake gates it); the brake holds it under the target',
}, (observe) => {
  for (const s of livePredictivePacing()) {
    if (s.dayAbandonedPct !== null && Number.isFinite(s.dayAbandonedPct)) {
      observe(s.dayAbandonedPct, { tenant_id: s.tenant_id, campaign_id: s.campaign_id });
    }
  }
});

observableGauge<'tenant_id' | 'campaign_id'>(meter, 'agency_predictive_target_abandoned_pct', {
  description: 'Predictive campaign: its target abandoned rate, percent (the setting the brake aims for)',
}, (observe) => {
  for (const s of livePredictivePacing()) {
    if (Number.isFinite(s.targetAbandonedPct)) {
      observe(s.targetAbandonedPct, { tenant_id: s.tenant_id, campaign_id: s.campaign_id });
    }
  }
});

/**
 * Pooled (ring-first) dials beyond the campaign's free agents: `placed` when a tick dials more
 * calls than it has free agents, by the excess; `cancelled` when ringing calls are hung up
 * because the brake's allowance dropped under what was ringing (only on a carrier that declares
 * `cancelsRinging`).
 */
export const agencyPredictiveSurplusDialsTotal = counter<'tenant_id' | 'campaign_id' | 'event'>(
  meter, 'agency_predictive_surplus_dials_total', {
    description: 'Predictive dials beyond the free agents: placed (by the excess) and cancelled while ringing',
  },
);

/**
 * The agent pick at a pooled dial's answer: `reserved` (the longest-waiting free agent taken),
 * `none_free` (nobody available: the no-agent action, `no_agent_available`), `error` (the
 * reservation could not be asked: treated as none free).
 */
export const agencyPooledReserveTotal = counter<'tenant_id' | 'campaign_id' | 'result'>(
  meter, 'agency_pooled_reserve_total', {
    description: 'Agent picks at a predictive dial’s answer, by result (reserved, none_free, error)',
  },
);

/** Carrier answer → an agent reserved for a pooled dial (the answer-to-agent wait). */
export const agencyPredictiveAnswerToAgentSeconds = histogram<'tenant_id'>(
  meter, 'agency_predictive_answer_to_agent_seconds', {
    description: 'Predictive: seconds from the carrier answer to an agent reserved for the call',
    unit: 's',
    buckets: [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.15, 0.25, 0.5, 1],
  },
);

/**
 * Carrier answer → the agent's socket bound, for a pooled dial: the late-binding criterion
 * (p99 under 150 ms) on the ring-first path, where the bind waits for the agent's pick too.
 * Power's bind is {@link agencyBindLatencySeconds}.
 */
export const agencyPooledBindLatencySeconds = histogram<'tenant_id'>(meter, 'agency_pooled_bind_latency_seconds', {
  description: 'Predictive: seconds from the carrier answer to the picked agent’s socket bound (criterion: p99 under 150 ms)',
  unit: 's',
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.15, 0.25, 0.5, 0.75, 1, 2],
});
