import type Redis from 'ioredis';
import { carrierHoldsBusyCallerIds, carrierNumbersNeedTrunk, carrierRingFirstBatchMax } from '../telephony/carrier-catalog.js';
import { getCallerIdHolds } from '../telephony/caller-id-hold.js';
import { createChildLogger } from '@magick-agency/observability';
import { accountSettingsRepository } from '@magick-agency/db/repositories/account-settings.repository';
import {
  agencyAgentSessionRepository,
  agencyAttemptRepository,
  agencyCampaignRepository,
  agencyContactRepository,
  agencyInboundRouteRepository,
} from '../db/repositories/agency.repository.js';
import type { AgencyCampaignRecord, AgencyContactRecord } from '../db/models/agency.model.js';
import type { AgencyOwnerClaimMode } from '../db/repositories/agency.repository.js';
import type { AgencyQueueState, AgencyStationCapability, AgencyStationQueueFrame, AgencyStationServerFrame } from '@magick-agency/contracts/agency';
import { AGENCY_STATION_QUEUE_POOL_CAPABILITY } from '@magick-agency/contracts/agency';

/**
 * What pacing needs from wherever the agents' station sockets are held: whether a
 * session's station is attached where this engine can have it dialled, which replica owns
 * it, its campaign, and a frame to every station on a campaign. `StationRegistry`
 * satisfies it in a single process. With media workers (`docs/scaling.md` §3.1) the
 * primary's directory of the workers' stations does: "locally owned" then means "attached
 * to a live worker", and the broadcast goes to every worker.
 *
 * `send` is one frame to one agent's station (the contact-assignment `queue` frame): true when
 * it was handed to a station that is there. With media workers it is forwarded to the worker
 * holding the station, and true means "a live worker holds it".
 */
export interface PacingStations {
  isLocallyOwned(sessionId: string): boolean;
  ownerOf(sessionId: string): Promise<string | null>;
  /**
   * The station's campaign, and its capabilities (`StationRegistry`'s `caps`, IQ46): only a station
   * with `inbound` is held back for a waiting inbound caller (`pacing/inbound-hold-back.ts`), and
   * only one with `queue_pool` is sent a `pool` campaign's `queue` frame (AS18). The media workers'
   * directory answers the worker's report minus `inbound`: with media workers no inbound caller is
   * put through to an agent (IB8, IQ13), so holding one back is moot.
   */
  get(sessionId: string): { campaignId: string | null; caps: ReadonlySet<AgencyStationCapability> } | undefined;
  broadcast(campaignId: string, frame: AgencyStationServerFrame): number;
  /** One agent's frame (the help sweep's `help_cleared` among them). */
  send(sessionId: string, frame: AgencyStationServerFrame): boolean;
  /**
   * The sessions whose stations this process holds on the campaign, now (`StationRegistry`). Read
   * at a pooled call's answer ({@link PacingEngine.pooledCandidates}), which must not depend on the
   * campaign still being led or ticked: a paused campaign's ringing pooled calls are still answered.
   * Optional for the test doubles that predate it; absent, the last tick's sessions are used.
   */
  sessionIdsForCampaign?(campaignId: string): string[];
}

/**
 * How a reserved agent pacing could not use goes back: to the pool, or to the break they
 * queued meanwhile. In a single process the engine does it itself from the registered
 * {@link PacingEngine.registerQueuedBreakRelease}; with media workers the queued break
 * lives in the worker holding the agent, so the primary hands the whole decision there.
 */
export interface ReservedReturn {
  returnReserved(sessionId: string): Promise<void>;
}

/**
 * Told when the engine withdraws dial authority: one campaign's leadership given up
 * (`campaignId`, every grant up to `upTo`), or the engine stopping (`campaignId` null).
 * A media worker's synchronous `stillAuthorised` is built from these.
 */
export type AuthorisationRevokedListener = (campaignId: string | null, upTo: number) => void;
import { batchReadFailed, type AgentLiveState, type AgentStateMachine } from './agent-state-machine.js';
import type { DialDispatcher } from './dial-dispatcher.js';
import { campaignChangeReasonFor } from './outcome-classifier.js';
import type { AgencyCampaignChangeReason, AgencyCampaignStatus } from '@magick-agency/contracts/agency';
import type { DncRegistry } from './dnc-registry.js';
import { evaluatePreDialGates, type PreDialDecision } from './pre-dial-gates.js';
import { getDiallingPolicyReader, maxAbandonmentPctFailClosed } from '../seams/dialling-policy.js';
import type { TenantDiallingPolicy } from '../dialling-policy/policy.js';
import { callingWindowState } from './calling-hours.js';
import { PacingHistoryAccumulator } from './pacing/pacing-history.js';
import { PACING_TICK_IDLE_FIELD, type PacingHistoryField, type TickIdleReason } from './pacing/pacing-history-fields.js';
import { RESERVING_MARKER, returnReservedAgent, type QueuedBreakRelease } from './reserved-agent.js';
import {
  agencyPacingMissedWakeupsTotal,
  agencyPacingShareWithheldTotal,
  agencyPacingTicksTotal,
  agencyPredictiveSurplusDialsTotal,
  agencyPreDialGateTotal,
  agencyTickIdleTotal,
  clearAgencyCampaignSlots,
  setAgencyCampaignSlots,
} from '@magick-agency/observability/metrics/agency';
import { safeEmit } from '../utils/safe-emit.js';
import { LeaderLease, LEADER_RENEW_MS } from './pacing/leader-lease.js';
import { InFlight } from './pacing/in-flight.js';
import { resolveCallerId, usableCallerIds, type DedicatedCallerIds } from './pacing/caller-id-pool.js';
import { DedicatedCallerIdCache } from './pacing/dedicated-caller-ids.js';
import { dialableCallerIds } from './campaign-dialability.js';
import { CampaignAnnouncer } from './pacing/campaign-announcer.js';
import {
  getPacingInvalidationBus,
  publishPacingInvalidation,
  type PacingInvalidationBus,
  type PacingInvalidationEvent,
} from './pacing/invalidation-bus.js';
import { GenerationTtlCache, PACING_CACHE_TTL_MS } from './pacing/read-cache.js';
import { PACING_SHARE_WAIT_MS, PACING_SPLIT_DEADLINE_MS, PacingRound, ShareRotation, accountKeyOf } from './pacing/round.js';
import {
  carrierShareScopeKey,
  trunkScopeKey,
  credentialScopeKey,
  repositoryScopeSource,
  scopeRoom,
  tightestRoom,
  type AccountCarrierShares,
  type PacingScopeSource,
  type ScopeReading,
  type ScopeRoom,
} from './pacing/dial-scopes.js';
import { AGENCY_CAMPAIGN_COLUMN_DEFAULTS } from '@magick-agency/contracts/agency';
import { holdBackForInbound, pooledPickCandidates, type InboundHold } from './pacing/inbound-hold-back.js';
import { pacingStrategyFor, type PacingStrategyLookup } from './pacing/pacing-strategy.js';
import { getFeatureFlagService, FLAGS } from '../feature-flags/index.js';
import { auditLogger } from '../audit/audit-logger.js';
import { getTenantAccessGate } from '../seams/tenant-access-gate.js';
import { pauseCampaignForAccountHold } from './account-hold-pause.js';
import { ownerModeOf, queueStateKey, readAgentQueues, readPoolQueueState, type AgentQueueReading } from './pacing/agent-queue.js';
import { PredictivePacing } from '@magick-agency/domain/predictive/predictive-pacing';
import { agencyPredictiveBrakeRepository, type BrakeCounts } from '../db/repositories/agency.repository.js';
import type { PooledCandidates, PooledDialer } from './predictive/pooled-dialing.js';
import { campaignMaySurplusCancel, countsTowardMinimum, predictiveOneToOneReason } from './predictive/runtime-conditions.js';
import { predictiveFlagOn } from './predictive/flag.js';
import { BRAKE_ADJUST_MS, PredictivePacingState, surplusPlaced } from './pacing/predictive-pacing-state.js';
import {
  CALLBACK_FALLBACK_SWEEP_MS,
  callbackFallbackApplies,
  sweepCallbackFallback,
  sweepUnstaffedOwners,
  unstaffedOwnersSweepApplies,
} from './pacing/callback-fallback.js';

const log = createChildLogger({ component: 'agency-pacing-engine' });

/** The owner sweeps, in the order the leader runs them, each with the line its failure logs. */
const OWNER_SWEEPS = [
  {
    applies: unstaffedOwnersSweepApplies,
    run: sweepUnstaffedOwners,
    failure: 'Unstaffed-owner sweep failed — retried on a later tick',
  },
  {
    applies: callbackFallbackApplies,
    run: sweepCallbackFallback,
    failure: 'Callback fallback sweep failed — retried on a later tick',
  },
] as const;

/** How often the leader evaluates a campaign (one ROUND over every campaign it leads). */
export const TICK_INTERVAL_MS = 250;

/**
 * The longest a QUIESCENT campaign goes without a full tick. A campaign whose last
 * full tick could reserve nothing (no agent available, no account slot, no caller
 * IDs, not running) is skipped — no database, no Redis — until an invalidation
 * event wakes it (`pacing/invalidation-bus.ts`) or this much time has passed. The
 * bound on what a lost event can cost; `agency_pacing_missed_wakeups_total` counts
 * the safety ticks that found work.
 */
export const PACING_SAFETY_TICK_MS = 1_000;

/** How long a cached read may be served without an invalidation: `pacing/read-cache.ts`. */
export { PACING_CACHE_TTL_MS };
/** How often a replica tries to take leadership of campaigns it does not lead. */
const SUPERVISE_INTERVAL_MS = 2_000;

/**
 * How long `stop()` waits for completion notices still in flight. Bounded, so an
 * SMTP server that never answers cannot hold the process past its shutdown grace
 * period.
 */
export const COMPLETION_NOTICE_DRAIN_TIMEOUT_MS = 30_000;

/**
 * How long `stop()` waits for ticks still in flight before it drains the notices.
 * A healthy tick is a few round trips; one that outlives this is stuck on a dead
 * dependency, and shutdown carries on without it (logged). Its dial site still
 * re-checks `mayDial`, so a straggler cannot place a call afterwards.
 */
export const TICK_DRAIN_TIMEOUT_MS = 5_000;


/** An available agent and how long they have been waiting. */
interface AgentCandidate {
  sessionId: string;
  /**
   * The session's agent (user id), from the live session row. Contact assignment pairs a
   * contact with its owner by this; `pool` mode never reads it.
   */
  agentUserId: string;
  /** Epoch ms of their transition into `available` — the idle clock. */
  availableSince: number;
}

/** One reserved agent and the contact claimed for them. */
interface TickPair {
  sessionId: string;
  contact: AgencyContactRecord;
}

/**
 * Everything one tick decided, as a value.
 *
 * Deliberately returned rather than stashed on the instance. This used to be a
 * `candidateCache` map populated by one method and read by another, which is an
 * implicit contract between two call sites: nothing made the ordering safe, a
 * campaign that computed a target and then failed before dialing left a stale
 * candidate list behind for the next tick to act on, and the fairness ordering had
 * nowhere to live because the consumer only ever saw bare session ids.
 */
interface TickPlan {
  toDial: number;
  /** Reservation order — longest-idle first. */
  candidates: AgentCandidate[];
  /**
   * Why this tick will dial nothing, when it will.
   *
   * Recorded because the DNC gate can now also produce zero dials, and a
   * supervisor staring at a campaign placing no calls has to be able to tell a
   * compliance halt from the three states a healthy campaign spends most of its
   * day in. Absent ⇒ the tick intends to dial.
   */
  idle?: TickIdleReason;
  /** The account limit and live calls the plan used (absent when it stopped at `no_agents`). */
  accountLimit?: number;
  occupied?: number;
  /**
   * The account's split (MC1) gave this campaign fewer dials than it could have placed
   * while the account had headroom: `toDial < MIN(demand, headroom)`, the rest granted to
   * another campaign of the account; or it reported into a CLOSED split and got 0. Such a tick is never quiescent (MC5): it ticks every round until it is served, so it
   * cannot sleep through slots another campaign leaves.
   */
  shareHeld?: boolean;
  /**
   * `nothing_due` only: an agent's queue reading carried a `next_due_at`, so an open
   * (`pending`) contact existed when the probe ran.
   */
  openPendingSeen?: boolean;
  /**
   * The account was contended when this tick reached the split (two or more of its
   * campaigns in the round): the claim then feeds the claim-shortfall cap
   * ({@link PacingEngine.demandCap}).
   */
  contended?: boolean;
  /**
   * `no_slots` because a dial scope other than the account's own cap had no room, or could
   * not be read (`pacing/dial-scopes.ts`): the account's share of the campaign's carrier
   * (PL14) or the carrier account's own cap (CR13). The carrier account's id when it was that
   * cap (a call on another account of the tenant ending frees it: {@link PacingEngine.onInvalidation}).
   */
  scopeBound?: { credentialId: string | null };
  /**
   * Present when the campaign rings first this tick (predictive, docs/predictive.md stage 5): the
   * dials are pooled ({@link PacingEngine.dialPooledUpTo}), no agent reserved. `freeAgents` and
   * `ringing` as the plan read them, for the surplus count.
   */
  ring?: RingFirst;
}

/** What a ring-first tick read before its demand ({@link PacingEngine.ringFirstContext}). */
interface RingFirst {
  /** The brake's ratio now (`brakeRatio`). */
  ratio: number;
  /** The campaign's pooled dials still ringing (`PooledDialer.ringingPooled`). */
  ringing: number;
  /** Available agents after the inbound hold-back. */
  freeAgents: number;
}

/**
 * How long a campaign's `agency_predictive_enabled` reading is used by its ticks before one of
 * them reads it again. The supervise pass refreshes it every 2 s for every predictive campaign it
 * leads, so a tick normally finds it fresh and costs no round trip; this bounds a stalled pass.
 */
export const PREDICTIVE_FLAG_TTL_MS = 10_000;

/**
 * One tick's part of the pending-dial ledger ({@link PacingEngine.pendingDials}): the
 * dials its split granted that it has not yet inserted as attempt rows. Created empty by
 * every `runTick`, released in its `finally`.
 */
interface DialHold {
  /** The account the grant came from; null until the tick was granted a dial. */
  accountKey: string | null;
  /** Granted dials this tick has neither inserted nor released. */
  remaining: number;
  /**
   * Engine clock: its last progress (the grant, or the latest attempt it inserted). A hold
   * with no progress for {@link PACING_DIAL_HOLD_MAX_MS} is ignored by the ledger's read.
   */
  touchedAt: number;
  /** The read has already warned that this hold went stale (once per hold). */
  staleWarned: boolean;
  /**
   * The dial scopes its grant was charged to (`pacing/dial-scopes.ts`); empty when none. Its
   * part of each scope's ledger is `remaining + dispatching`: a dial is in no guard counter
   * until its admission, inside the dispatch.
   */
  scopeKeys: readonly string[];
  /** Attempts inserted whose dispatch has not settled yet (admitted or refused). */
  dispatching: number;
}

/**
 * How long a tick's hold in the pending-dial ledger counts without progress (its grant, or
 * an attempt insert), engine clock. A tick hung inside `dialUpTo` (a carrier call that
 * never returns) would otherwise hold its siblings' headroom down until a restart; its own
 * `finally` still releases the hold whenever it does end.
 *
 * Why 60 s: between two inserts a healthy tick runs one pair's gates (a DNC read), its
 * station-owner lookup (Redis, 2 s command timeout), the attempt insert, and the previous
 * pair's dispatch, which awaits the carrier request: VoiceLink's login (10 s) and
 * `add_lead` (15 s), each bounded by its own timeout (decisions "VoiceLink timeouts"). That
 * is about 30 s at worst, with the database statements on top; 60 s is twice it. Measured
 * from the last progress, not the grant, so a tick of several slow dials is not cut off
 * while it is still working through them. Ignoring a stale hold can only over-dial (its
 * dials may still be inserted later), and the account concurrency guard refuses that.
 *
 * VoiceLink is the only carrier adapter that places a dial today (`telephony/voicelink/`,
 * every request under `AbortSignal.timeout`). An adapter added later must bound its dial
 * request the same way, well inside this, or a slow-but-healthy tick can outlive it.
 */
export const PACING_DIAL_HOLD_MAX_MS = 60_000;

/**
 * While a campaign's dedicated caller-ID read keeps failing (a database blip), how often its
 * error is logged again. The first failure logs at once; the ones after it within this
 * interval are only counted, and the next log carries the count. The first successful read
 * logs the recovery and resets it. Without this a DB blip logged every 250 ms tick of every
 * dialling campaign. Each failed tick still counts `dedications_unavailable` in
 * `agency_tick_idle_total`, unthrottled: the metric, not the log, is the per-tick record.
 */
export const DEDICATION_READ_FAILURE_LOG_MS = 60_000;

/*
 * Why a tick dialled nothing (`TickIdleReason`, `pacing/pacing-history-fields.ts`). Closed set —
 * it is a metric label.
 *
 * The first four are the benign states a healthy campaign spends most of its day
 * in. `no_caller_ids` is **not** benign: it is a misconfiguration that cannot clear
 * without a human, and it is here rather than in a log-only path precisely because
 * "why is this campaign placing no calls" is the question this label answers.
 * `dedications_unavailable` is not benign either, for the same reason: the campaign's
 * dedicated caller IDs could not be read (a database fault), so the tick reserved nothing.
 *
 * `nothing_due` is contact assignment's (`strict` / `preferred`): agents are available but
 * none has a contact due (own, or in `preferred` mode the pool), so none was reserved. Benign,
 * and NOT quiescent: time passing makes contacts due, and no event announces that.
 *
 * `strategy_held` is the pacing strategy's (docs/predictive.md §4): agents were pickable and the
 * campaign's strategy asked for no dial (predictive, with enough calls already ringing). Power
 * never records it. Benign, out of the account's split like `no_contacts`, and NOT quiescent:
 * the strategy's inputs (its brake, its forecasts) move with time, not only with events.
 */

/** Why a scheduled tick ran in full (a metric label, see `agencyPacingTicksTotal`). */
export type PacingWakeCause = 'first' | 'event' | 'active' | 'safety' | 'forced';

/**
 * What the skip logic knows about one led campaign. Created dirty by `beginLeading`,
 * dropped by `relinquish`.
 */
interface CampaignPacingState {
  /** An invalidation event arrived since the last full tick began. */
  dirty: boolean;
  /**
   * The last full tick could reserve nothing and ended in a state only an event can
   * change (see `runTick`). False after any tick that planned a dial, failed, or
   * was cut short.
   */
  quiescent: boolean;
  /** When the last full tick began (engine clock); {@link NEVER} before the first. */
  lastFullAt: number;
  /** The idle reason the last full tick recorded, replayed by a skipped tick. */
  idle?: TickIdleReason;
  /** The campaign's account, learned from its row: account events wake it. */
  accountKey: string | null;
  /** The campaign's tenant, for the pacing history a skipped tick still counts into. */
  tenantId: string;
  /**
   * The row the last full tick found `running`, or null when it was not: a skipped tick counts
   * a running tick into the pacing history from it (`countRunningTick`).
   */
  runningRow: AgencyCampaignRecord | null;
  /**
   * The carrier account whose own cap left the last full tick no room (CR13), or null. A call
   * ending on ANY account of the tenant can free that cap, so `account_capacity_freed` for the
   * tenant wakes it, not only for its own account.
   */
  credentialBound: string | null;
}

const NEVER = Number.NEGATIVE_INFINITY;

/** Engine tunables. Production uses the defaults; tests shorten them. */
export interface PacingEngineOptions {
  /** The invalidation bus. Default: the process bus (`getPacingInvalidationBus()`). */
  bus?: PacingInvalidationBus;
  safetyTickMs?: number;
  cacheTtlMs?: number;
  /** The engine clock for the skip logic and the caches. Default `Date.now`. */
  now?: () => number;
  /** The pacing history (`pacing/pacing-history.ts`). Default: a new one over the repository. */
  history?: PacingHistoryAccumulator;
  /**
   * How long a round waits for the slowest campaign of an account before splitting the
   * account's headroom without it (MC2). Default {@link PACING_SHARE_WAIT_MS}.
   */
  shareWaitMs?: number;
  /**
   * The dedicated caller-ID maps (`pacing/dedicated-caller-ids.ts`), shared with the runtime's
   * other dial paths. Default: a new one on the engine's clock and cache TTL.
   */
  dedications?: DedicatedCallerIdCache;
  /**
   * Where the dial scopes beyond the account cap are read (`pacing/dial-scopes.ts`): the
   * carrier shares, carrier-account caps and their guards' live counters. Default: the
   * repositories admission reads and the concurrency-control seam.
   */
  scopes?: PacingScopeSource;
  /**
   * Which strategy a campaign asks for its demand by (`pacing/pacing-strategy.ts`, docs/predictive.md
   * §4) on the power path. Default {@link pacingStrategyFor}: power. A ring-first campaign's
   * demand is not asked here ({@link PacingEngine.ringFirstContext}).
   */
  strategyFor?: PacingStrategyLookup;
  /**
   * The ring-first dialler (`predictive/pooled-dialing.ts`, implemented by `AgencyDialer`). Absent:
   * no campaign rings first, a predictive one included (it dials by power, with no brake and no
   * gauge). Present: the engine registers {@link PacingEngine.pooledCandidates} with it.
   */
  pooledDialer?: PooledDialer;
  /** `MEDIA_WORKERS` (`config.processes.mediaWorkers`, PD5): above 0 no campaign rings first. Default 0. */
  mediaWorkers?: number;
  /**
   * The brake's minute counts (`agencyPredictiveBrakeRepository.counts`). Tests replace it.
   */
  predictiveCounts?: (campaigns: ReadonlyArray<{ id: string; timezone: string | null }>) => Promise<Map<string, BrakeCounts>>;
}

/** How long a ring-first batch goes on, on a carrier that takes its dials slowly (`ringFirstBatchMax`, GS9). */
const RING_FIRST_BATCH_MS = 1_000;

/** One tick, as the engine saw it. For tests and the measurement harness only. */
export type PacingTickObservation =
  | { campaignId: string; mode: 'skipped' }
  | {
      campaignId: string;
      mode: 'full';
      cause: PacingWakeCause;
      /** Present when the tick planned (a running campaign with usable caller IDs). */
      plan?: { accountLimit: number | null; occupied: number | null; toDial: number; idle?: TickIdleReason };
      quiescent: boolean;
    };

/**
 * The pacing loop: one authoritative leader per campaign, dialing to human
 * availability.
 *
 * **Two independent safety mechanisms, because either alone has a failure mode we
 * cannot accept**. The Redis leader lease is the *efficiency* mechanism —
 * it stops N replicas doing the same work. The `FOR UPDATE SKIP LOCKED` contact
 * claim plus `uq_agency_attempt_live` is the *correctness* mechanism — it means
 * that even during a split-brain window (GC pause, partition, clock skew) two
 * leaders cannot dial the same contact. Never treat the lease as the thing that
 * prevents double-dialing; it is not, and it cannot be.
 */
export class PacingEngine {
  /** Campaigns this engine leads, with their lease-renewal timer. Ticks come from the one round timer. */
  private readonly led = new Map<string, { renew: NodeJS.Timeout }>();
  private superviseTimer: NodeJS.Timeout | null = null;
  /**
   * The round timer: every `TICK_INTERVAL_MS` it starts a tick for each led campaign
   * that needs one ({@link runRound}). Armed by the first `beginLeading`, disarmed
   * when the engine leads nothing or stops.
   */
  private roundTimer: NodeJS.Timeout | null = null;
  /** The bus subscription: live from the first `beginLeading` until the engine leads nothing or stops. */
  private unsubscribeBus: (() => void) | null = null;
  /** Skip-logic state per led campaign. */
  private readonly pacingState = new Map<string, CampaignPacingState>();
  /**
   * Campaign rows between full ticks, invalidated by `campaign_changed` and re-primed
   * by every supervise pass. Read by scheduled ticks; a forced tick reads through.
   */
  private readonly campaignCache: GenerationTtlCache<AgencyCampaignRecord>;
  /** `max_concurrent_calls` per account, invalidated by `account_limit_changed`. */
  private readonly limitCache: GenerationTtlCache<number>;
  /**
   * Per account, its allocation by carrier (PL14), invalidated by `account_limit_changed`
   * (the same seam call that drops the provider guard's cache). `pacing/dial-scopes.ts`.
   */
  private readonly carrierShareCache: GenerationTtlCache<AccountCarrierShares>;
  /**
   * Per tenant carrier account, its own cap or null (CR13), invalidated by
   * `credential_limit_changed` (the same seam call that drops the credential guard's cache).
   */
  private readonly credentialCapCache: GenerationTtlCache<number | null>;
  /** Where the dial scopes are read: {@link PacingEngineOptions.scopes}. */
  private readonly scopeSource: PacingScopeSource;
  /**
   * A `pool` campaign's shared queue state (agent station BE-5, `readPoolQueueState`), read once
   * per campaign and shared by every tick within the cache's TTL; invalidated by
   * `campaign_changed` and `contacts_changed`. A forced tick reads through.
   */
  private readonly poolQueueCache: GenerationTtlCache<AgencyQueueState>;
  /**
   * The dedicated caller-ID map per campaign, invalidated by `dedications_changed`, armed and
   * disarmed with the bus subscription like the two caches above. Read through on a forced tick.
   */
  readonly dedications: DedicatedCallerIdCache;
  private readonly bus: PacingInvalidationBus;
  private readonly safetyTickMs: number;
  private readonly now: () => number;
  private tickObserver: ((o: PacingTickObservation) => void) | null = null;
  /** Whether {@link armRounds} starts the round timer. See {@link setAutoRounds}. */
  private autoRounds = true;
  private stopped = false;
  /** Guards against a slow tick overlapping the next one. */
  private readonly ticking = new Set<string>();
  /** The same guard for the supervise pass, which does per-campaign Redis I/O. */
  private supervising = false;
  /**
   * Campaigns whose leadership has been given up while a tick may still be in
   * flight. Checked at every await boundary a dial could follow, so a tick that
   * outlived its lease cannot place a call. Cleared by `beginLeading`.
   */
  private readonly revoked = new Set<string>();

  constructor(
    private readonly redis: Redis | null,
    private readonly keyPrefix: string,
    private readonly replicaId: string,
    private readonly stations: PacingStations,
    private readonly agents: AgentStateMachine,
    private readonly dispatcher: DialDispatcher,
    /**
     * The DNC registry. Required, not optional — an optional compliance gate is one
     * that is off wherever somebody forgot, which is every construction site a
     * test ever wrote.
     */
    private readonly dnc: DncRegistry,
    options: PacingEngineOptions = {},
  ) {
    this.lease = new LeaderLease(redis, keyPrefix, replicaId);
    this.announcer = new CampaignAnnouncer(stations);
    this.bus = options.bus ?? getPacingInvalidationBus();
    this.safetyTickMs = options.safetyTickMs ?? PACING_SAFETY_TICK_MS;
    this.now = options.now ?? Date.now;
    const ttl = options.cacheTtlMs ?? PACING_CACHE_TTL_MS;
    this.campaignCache = new GenerationTtlCache(ttl, this.now);
    this.limitCache = new GenerationTtlCache(ttl, this.now);
    this.carrierShareCache = new GenerationTtlCache(ttl, this.now);
    this.credentialCapCache = new GenerationTtlCache(ttl, this.now);
    this.scopeSource = options.scopes ?? repositoryScopeSource;
    this.poolQueueCache = new GenerationTtlCache(ttl, this.now);
    this.predictiveFlags = new GenerationTtlCache(PREDICTIVE_FLAG_TTL_MS, this.now);
    this.dedications = options.dedications ?? new DedicatedCallerIdCache(ttl, this.now);
    this.history = options.history ?? new PacingHistoryAccumulator();
    this.shareWaitMs = options.shareWaitMs ?? PACING_SHARE_WAIT_MS;
    this.strategyFor = options.strategyFor ?? pacingStrategyFor;
    this.pooled = options.pooledDialer ?? null;
    this.mediaWorkers = options.mediaWorkers ?? 0;
    if (this.pooled) {
      const pooled = this.pooled;
      const counts: NonNullable<PacingEngineOptions['predictiveCounts']> = options.predictiveCounts
        ?? ((c) => agencyPredictiveBrakeRepository.counts(c));
      this.predictive = new PredictivePacingState({
        now: this.now,
        counts,
        takeWaiting: (campaignId) => pooled.takeNoAgentAnswers(campaignId),
      });
      pooled.registerPooledCandidates((campaignId) => this.pooledCandidates(campaignId));
    } else {
      this.predictive = null;
    }
  }

  /** {@link PacingEngineOptions.pooledDialer}; null: nothing rings first. */
  private readonly pooled: PooledDialer | null;
  /** {@link PacingEngineOptions.mediaWorkers}. */
  private readonly mediaWorkers: number;
  /** The brake per predictive campaign led (`pacing/predictive-pacing-state.ts`); null without a pooled dialler. */
  readonly predictive: PredictivePacingState | null;
  /** The brake's cadence timer ({@link BRAKE_ADJUST_MS}), armed with the round timer. */
  private brakeTimer: NodeJS.Timeout | null = null;
  /**
   * Per predictive campaign: its `agency_predictive_enabled` reading, for {@link PREDICTIVE_FLAG_TTL_MS}
   * (engine clock). Generation-guarded: a read in flight when the campaign is forgotten
   * ({@link forgetPredictive}) is not stored.
   */
  private readonly predictiveFlags: GenerationTtlCache<boolean>;
  /**
   * Per ring-first campaign: what its last tick read, for the answer's pick ({@link pooledCandidates})
   * where the station registry cannot say: every local session, and the campaign's account (its
   * inbound hold). Never an order of who is free: the pick reads that at the answer.
   */
  private readonly pooledSessions = new Map<string, { local: readonly string[]; accountKey: string }>();
  /** Surplus cancels sent and not yet settled; `halt()` waits for them (bounded). */
  private readonly inFlightCancels = new InFlight();

  /**
   * What a pooled dial's answer may be joined to (`PooledCandidateSource`): the campaign's sessions
   * this process holds NOW (the station registry, so a campaign paused, relinquished or not ticked
   * since still has its ringing calls answered by its free agents; the last tick's list where the
   * registry cannot say), and the inbound hold-back for waiting inbound callers (IQ2,
   * `pacing/inbound-hold-back.ts` `pooledPickCandidates`): the preferred sessions left out here, the
   * `n` longest idle passed over by the pick's script among the agents `available` as it reads them,
   * never by a tick's order. Synchronous; the dialler's pick takes only an `available` one.
   */
  pooledCandidates(campaignId: string): PooledCandidates {
    const known = this.pooledSessions.get(campaignId);
    const local = this.stations.sessionIdsForCampaign?.(campaignId) ?? known?.local ?? [];
    const accountKey = known?.accountKey ?? this.pacingState.get(campaignId)?.accountKey ?? null;
    const hold = accountKey ? this.inboundHolds.get(accountKey) : undefined;
    return pooledPickCandidates(local, hold, campaignId, this.now(), (id) => this.holdableForInbound(id));
  }

  /**
   * One run of the brake's cadence (adjust, the minute check when due, publish). The engine's timer
   * calls it every {@link BRAKE_ADJUST_MS}; tests call it directly. Never rejects.
   */
  async runPredictiveCadence(): Promise<void> {
    await this.predictive?.cadence();
  }

  /** {@link PacingEngineOptions.strategyFor}. Asked once per planned tick. */
  private readonly strategyFor: PacingStrategyLookup;

  /** {@link PacingEngineOptions.shareWaitMs}. Read per round. */
  private readonly shareWaitMs: number;

  /**
   * Per account, the scheduled round that opened a split of it, and when (engine clock):
   * set by {@link runRound} at the account's first join (`pacing/round.ts` header, "one open
   * split per account"). The account is held while `round.isOpen(account)`; an entry whose
   * split has closed is pruned, and one open past the deadline closed, by
   * {@link expireOpenSplits} at the start of each round. Forced rounds (`tickOnce`) are not
   * entered: exempt, no production caller.
   */
  private readonly openSplits = new Map<string, { round: PacingRound; openedAt: number }>();

  /**
   * Per account, where the next contended split starts breaking ties (MC1: ties go
   * round-robin across rounds). Forgotten when the engine leads none of the account's campaigns.
   */
  private readonly shareRotation = new ShareRotation();

  /**
   * Per account, the tail of the claims in flight: claims for campaigns of one account
   * run one at a time ({@link withAccountClaim}, MC4). Deleted when the last one settles.
   */
  private readonly claimLocks = new Map<string, Promise<void>>();

  /**
   * The PENDING-DIAL LEDGER, per account: dials a split granted (`round.submit`) that are
   * not yet attempt rows, added to each round's account live read (`planTick`). Why it
   * exists and why it cannot over-dial: the `pacing/round.ts` header.
   *
   * Changed only through a tick's {@link DialHold}: + its grant right after `submit`
   * ({@link holdDials}), − 1 when an attempt row is inserted ({@link spendDial}), − whatever
   * the tick will not insert as soon as it knows ({@link trimDials}) and at the latest in
   * `runTick`'s `finally` ({@link releaseDials}). Kept per hold (a tick's), so that a hold
   * with no progress for {@link PACING_DIAL_HOLD_MAX_MS} can be left out of the read
   * ({@link pendingOf}); a hold at 0 leaves its account's set, and an empty set is deleted.
   */
  private readonly pendingDials = new Map<string, Set<DialHold>>();

  /**
   * The SCOPE LEDGER (`pacing/dial-scopes.ts`), per dial scope key: the holds whose grant was
   * charged to the scope and is not yet settled (each counts `remaining + dispatching`), and
   * the scope's running total of every dial ever granted on it. A scope's room reading
   * snapshots both before its Redis read; see the module note for why that cannot over-dial,
   * across accounts included. Process-wide, never per account: a carrier account's cap is
   * shared by every account of its tenant. The totals are kept for the process's life (one
   * number per carrier share and carrier account ever dialled on: a reading in flight must
   * never see one go back).
   */
  private readonly scopeHolds = new Map<string, Set<DialHold>>();
  private readonly scopeGranted = new Map<string, number>();
  /** Per campaign: when its dial scopes' unreadable warning was last logged (throttled like the dedication read's). */
  private readonly scopeReadFailing = new Map<string, number>();
  /** Per campaign: when its tenant's unreadable dialling policy (SEC12) was last logged (throttled likewise). */
  private readonly policyReadFailing = new Map<string, number>();

  /**
   * The CLAIM-SHORTFALL CAP, per campaign: under contention a campaign's demand can exceed
   * what its claim will find (an owner-mode campaign's demand counts its agents with work
   * due, not numbers busy on the account's other campaigns; a `pool` campaign's due-contact
   * count is read before its claim, which can then find fewer). Fewest-live-first would then
   * hand it slots every round that it claims nothing for, while its sibling is held back.
   *
   * After a CONTENDED tick's claim of `c` pairs against a grant `g`: `c < g` sets the cap to
   * `MAX(1, c)`; `c ≥ g` deletes it. A later contended tick states
   * `demand = MIN(demand, cap)`. Deleted on any tick that reaches the split uncontended, on
   * a tick that finds the campaign not dialling (not running, or drain-only), and by
   * `relinquish`. The floor of 1 keeps the campaign probing, so it recovers once its
   * contacts become claimable, and bounds the waste to one slot per round.
   */
  private readonly demandCap = new Map<string, number>();
  /**
   * The latest `inbound_waiting` per account key (docs/inbound.md §5.2): inbound callers waiting
   * for the account's agents, so `planTick` leaves them room (`pacing/inbound-hold-back.ts`).
   * Replaced by each event, dropped by one with nothing to hold, and ignored once it lapses.
   */
  private readonly inboundHolds = new Map<string, InboundHold>();

  /** A new round, with the engine's share settings. */
  private newRound(fresh: boolean): PacingRound {
    return new PacingRound(fresh, { shareWaitMs: this.shareWaitMs, rotation: this.shareRotation });
  }

  /**
   * Drop the {@link openSplits} entries whose split has closed, and close every split open
   * longer than the deadline (the larger of {@link PACING_SPLIT_DEADLINE_MS} and the share
   * wait), counted from its open: this bounds how long a stuck member holds back its account
   * (`pacing/round.ts` header, rule 6). Afterwards every entry left is an open split.
   */
  private expireOpenSplits(now: number): void {
    const deadline = Math.max(PACING_SPLIT_DEADLINE_MS, this.shareWaitMs);
    for (const [accountKey, open] of this.openSplits) {
      if (open.round.isOpen(accountKey)) {
        if (now - open.openedAt < deadline) continue;
        log.warn({ accountKey, openMs: now - open.openedAt }, 'Pacing split open past its deadline — closing it');
        open.round.close(accountKey);
      }
      this.openSplits.delete(accountKey);
    }
  }

  /**
   * The pacing history (IN2): per campaign per minute, counted next to every
   * `agency_tick_idle_total` / `agency_predial_gate_total` increment, every running tick and
   * every paced dial, and flushed off the tick (`pacing/pacing-history.ts`). Armed by `start()`,
   * flushed when a campaign is given up, closed (one last flush, bounded) by `halt()`.
   */
  private readonly history: PacingHistoryAccumulator;

  /**
   * Per campaign whose dedicated caller-ID read is failing: when it was last logged and how
   * many failures since ({@link DEDICATION_READ_FAILURE_LOG_MS}). Cleared by the next
   * successful read, and pruned with the other per-campaign maps.
   */
  private readonly dedicationReadFailing = new Map<string, { loggedAt: number; unlogged: number; total: number }>();

  /** Per campaign: whether its own calling window was closed, decided once a minute per row. */
  private readonly windowClosedAt = new Map<string, { minute: number; row: AgencyCampaignRecord; closed: boolean }>();

  /** See every tick the engine runs or skips (tests, the measurement harness). */
  registerTickObserver(observer: ((o: PacingTickObservation) => void) | null): void {
    this.tickObserver = observer;
  }

  /**
   * Tests and the measurement harness only: `false` keeps the round timer off (the
   * bus subscription and the skip logic stay live) so the caller drives
   * {@link runRound} itself, deterministically.
   */
  setAutoRounds(enabled: boolean): void {
    this.autoRounds = enabled;
    if (!enabled && this.roundTimer) {
      clearInterval(this.roundTimer);
      this.roundTimer = null;
      this.stopBrakeTimer();
    } else if (enabled && this.unsubscribeBus && !this.roundTimer) {
      this.startRoundTimer();
    }
  }

  private observe(o: PacingTickObservation): void {
    if (!this.tickObserver) return;
    try { this.tickObserver(o); } catch (err) { log.warn({ err }, 'Pacing tick observer threw'); }
  }

  /** The per-campaign leader lease — `pacing/leader-lease.ts`. */
  private readonly lease: LeaderLease;

  /**
   * The engine's "something may want to know a campaign finished" seam. What wants to
   * know is the supervisors' completion notice (`campaign-completion-notice.ts`, which
   * sends `sendAgencyCampaignCompletionEmail`); `maybeFinalize` calls it inside its
   * `if (updated)` block. A registration rather than a 7th positional constructor
   * parameter, and optional — an engine with nothing registered finalizes campaigns
   * exactly the same, it just tells nobody's inbox.
   */
  private completionNotifier: {
    notifyCampaignFinished(campaign: AgencyCampaignRecord, status: 'completed' | 'stopped'): Promise<void>;
  } | null = null;

  registerCompletionNotifier(notifier: {
    notifyCampaignFinished(campaign: AgencyCampaignRecord, status: 'completed' | 'stopped'): Promise<void>;
  }): void {
    this.completionNotifier = notifier;
  }

  /**
   * How a reserved agent with a QUEUED break is handed back: the dialer's
   * `releaseAgent`, which is the single place a queued break is applied (and audited,
   * for a queued switch to the soft phone). An agent who presses Break — or Switch to
   * soft phone — while pacing holds them `reserved` has the break queued
   * (`breakMustWait`); a tick that then returns them to the pool as surplus, or
   * because the contact was deferred or suppressed, used to write `available` and
   * strand the queue until their next call. A registration, as the completion
   * notifier is; without one (the unit suites) every return is the plain write.
   */
  private queuedBreakRelease: QueuedBreakRelease | null = null;

  registerQueuedBreakRelease(release: QueuedBreakRelease): void {
    this.queuedBreakRelease = release;
  }

  /**
   * Hand a reserved agent back: to the pool, unless a break was queued while they
   * were reserved, in which case `releaseAgent` applies it (`break`, mirrored, with
   * its `agent_state` frame). Only that rare case pays for a mirror write and a frame;
   * the ordinary surplus return stays the one Redis write the tick has always made
   * (see the note in {@link dialUpTo} on why reservations are not mirrored).
   */
  private reservedReturn: ReservedReturn | null = null;

  /** Hand every reserved-agent return to `r` instead (media workers: the agent's own worker). */
  registerReservedReturn(r: ReservedReturn | null): void {
    this.reservedReturn = r;
  }

  /**
   * Told of each campaign this engine no longer dials predictively (AS21): one a tick finds not
   * predictive (switched to power, only while paused), and one it stops leading (stopped,
   * completed, deleted, the lease lost or the flag gate). The team's dial activity forgets it, so
   * its agents are sent no more team frames and its entry does not outlive the campaign.
   */
  private notPredictive: ((campaignId: string) => void) | null = null;

  registerNotPredictive(listener: ((campaignId: string) => void) | null): void {
    this.notPredictive = listener;
  }

  private async returnReserved(sessionId: string): Promise<void> {
    if (this.reservedReturn) {
      await this.reservedReturn.returnReserved(sessionId);
      return;
    }
    await returnReservedAgent(sessionId, this.queuedBreakRelease, (id) => this.agents.set(id, 'available'));
  }

  /**
   * Completion notices requested but not yet settled.
   *
   * The notice is fire-and-forget at the call site (see `maybeFinalize`), so a campaign
   * finalized on the last tick before SIGTERM would otherwise lose its mail and its
   * `agency_campaign_notifications_total` increment when the process exits. `stop()`
   * drains this set, bounded by
   * {@link noticeDrainTimeoutMs}.
   */
  private readonly inFlightNotices = new InFlight();

  /** The drain bound `stop()` uses. A field only so tests can shorten it. */
  noticeDrainTimeoutMs = COMPLETION_NOTICE_DRAIN_TIMEOUT_MS;

  /** How many completion notices are still in flight. */
  pendingNoticeCount(): number {
    return this.inFlightNotices.size;
  }

  /** Settle the completion notices requested so far, bounded by {@link noticeDrainTimeoutMs}. */
  async drainNotices(): Promise<void> {
    if (await this.inFlightNotices.settle(this.noticeDrainTimeoutMs)) return;
    log.error(
      { pending: this.inFlightNotices.size, timeoutMs: this.noticeDrainTimeoutMs },
      'Campaign completion notices did not settle before shutdown — those notices are lost',
    );
  }

  /**
   * Ticks started but not yet settled, so `stop()` can wait for them.
   *
   * Clearing the tick interval stops the NEXT tick, not one already parked on an
   * await: that one would resume after the runtime came down and could reach the
   * bridge after its shutdown snapshot (a carrier leg nobody tears down), or
   * finalize a campaign and request a notice after `drainNotices` had already run.
   */
  private readonly inFlightTicks = new InFlight();

  /** The tick-drain bound `stop()` uses. A field only so tests can shorten it. */
  tickDrainTimeoutMs = TICK_DRAIN_TIMEOUT_MS;

  private async drainTicks(): Promise<void> {
    if (await this.inFlightTicks.settle(this.tickDrainTimeoutMs)) return;
    log.error(
      { pending: this.inFlightTicks.size, timeoutMs: this.tickDrainTimeoutMs },
      'Agency ticks did not settle before shutdown — continuing; their dial sites refuse to dial',
    );
  }

  /**
   * Owner sweeps started but not yet settled ({@link maybeStartOwnerSweeps}). The tick does
   * not wait for them, so `halt()` does, bounded by {@link tickDrainTimeoutMs}: a sweep is at
   * most two statements, and one that outlives the bound is abandoned (logged; each statement
   * is one transaction, so an abandoned one commits whole or not at all).
   */
  private readonly inFlightSweeps = new InFlight();

  /** Campaigns with an owner sweep in flight: never two at once for one campaign. */
  private readonly sweeping = new Set<string>();

  /** Settle the owner sweeps started so far, bounded by {@link tickDrainTimeoutMs} (tests too). */
  async drainSweeps(): Promise<void> {
    if (await this.inFlightSweeps.settle(this.tickDrainTimeoutMs)) return;
    log.error(
      { pending: this.inFlightSweeps.size, timeoutMs: this.tickDrainTimeoutMs },
      'Owner sweeps did not settle before shutdown — continuing without them; they run again under the next leader',
    );
  }

  /**
   * Pool queue reads started but not yet settled ({@link startPoolQueueFrames}). The tick does not
   * wait for them: the `queue` frame is told, never decided on, so the claim never waits on its
   * probe. `halt()` does, beside the ticks and the owner sweeps, bounded by
   * {@link tickDrainTimeoutMs}: a read is one statement, and one that outlives the bound is
   * abandoned (logged; it sends nothing once the engine is stopped).
   */
  private readonly inFlightPoolQueueReads = new InFlight();

  /** Campaigns with a pool queue read in flight: never two at once for one campaign. */
  private readonly poolQueueReading = new Set<string>();

  /** Settle the pool queue reads started so far, bounded by {@link tickDrainTimeoutMs} (tests too). */
  async drainPoolQueueReads(): Promise<void> {
    if (await this.inFlightPoolQueueReads.settle(this.tickDrainTimeoutMs)) return;
    log.error(
      { pending: this.inFlightPoolQueueReads.size, timeoutMs: this.tickDrainTimeoutMs },
      'Pool queue reads did not settle before shutdown — continuing without them; they send nothing',
    );
  }

  /** Settle the surplus cancels sent so far, bounded by {@link tickDrainTimeoutMs}. */
  private async drainCancels(): Promise<void> {
    if (await this.inFlightCancels.settle(this.tickDrainTimeoutMs)) return;
    log.error({ pending: this.inFlightCancels.size }, 'Surplus cancels did not settle before shutdown — continuing without them');
  }

  /**
   * May a tick for this campaign still place a call? False once leadership was
   * given up (`revoked`) or the engine is stopping. Asked at every await boundary
   * a dial could follow, and handed to the dispatcher so the dialer can ask it
   * once more immediately before the carrier is contacted.
   */
  private mayDial(campaignId: string): boolean {
    return !this.stopped && !this.revoked.has(campaignId);
  }

  /**
   * Leadership grants: a number per campaign, new each time leadership is taken. A dial
   * sent to another process carries the grant it was issued under, and the listeners
   * below hear every withdrawal, so that process can answer `stillAuthorised`
   * synchronously from a value it was pushed (`docs/scaling.md` §3.1). Nothing in a single
   * process reads them: `stillAuthorised` there is `mayDial` itself.
   */
  private grantSeq = 0;
  private readonly grants = new Map<string, number>();
  private readonly revokeListeners = new Set<AuthorisationRevokedListener>();

  /** The grant the campaign is led under now; null when this engine does not lead it. */
  leadershipGrant(campaignId: string): number | null {
    return this.mayDial(campaignId) ? this.grants.get(campaignId) ?? null : null;
  }

  onAuthorisationRevoked(listener: AuthorisationRevokedListener): () => void {
    this.revokeListeners.add(listener);
    return () => { this.revokeListeners.delete(listener); };
  }

  private announceRevoked(campaignId: string | null, upTo: number): void {
    for (const listener of [...this.revokeListeners]) {
      try { listener(campaignId, upTo); } catch (err) { log.warn({ err, campaignId }, 'Authorisation-revoked listener threw'); }
    }
  }

  start(): void {
    if (this.superviseTimer) return;
    this.stopped = false;
    this.halted = null;
    const supervise = (): void => {
      void this.superviseOnce().catch((err) => log.error({ err }, 'Agency supervise pass failed'));
    };
    this.superviseTimer = setInterval(supervise, SUPERVISE_INTERVAL_MS);
    this.superviseTimer.unref?.();
    this.history.start();
    supervise();
  }

  async stop(): Promise<void> {
    await this.halt();
    // Only then settle the completion notices, so a notice the final tick requested is
    // in the set being drained rather than added after it. See `inFlightNotices`.
    await this.drainNotices();
  }

  /**
   * The first half of {@link stop}: no new tick or owner sweep, every lease given up, and
   * (bounded) the ticks and owner sweeps already in flight waited for. After it no dial is
   * prepared or sent, and no sweep statement is left running against a pool about to close. With media
   * workers the primary halts pacing, then drains the notices beside the workers'
   * shutdown (`docs/scaling.md` §6.4); `stop()` afterwards finds both done. Idempotent.
   */
  async halt(): Promise<void> {
    if (this.halted) return this.halted;
    this.halted = (async () => {
      this.stopped = true;
      this.announceRevoked(null, this.grantSeq);
      if (this.superviseTimer) clearInterval(this.superviseTimer);
      this.superviseTimer = null;
      for (const campaignId of [...this.led.keys()]) await this.relinquish(campaignId);
      this.disarmRounds();
      // Wait (bounded) for any tick, owner sweep and pool queue read already in flight — see
      // `inFlightTicks`, `inFlightSweeps` and `inFlightPoolQueueReads`. Together: none waits on
      // another.
      await Promise.all([this.drainTicks(), this.drainSweeps(), this.drainPoolQueueReads(), this.drainCancels()]);
      // Last, so what the final ticks counted is in it. Bounded and never rejects.
      await this.history.close();
    })();
    return this.halted;
  }

  private halted: Promise<void> | null = null;

  /**
   * Campaigns led **to drain, never to dial**.
   *
   * A `stopping` campaign is led without consulting the dialer flag (see
   * `superviseInner`), so for these — and only these — this replica genuinely does
   * not know whether the tenant's dialer is switched on. The invariant that a
   * disabled tenant places no calls therefore cannot come from the flag read that
   * did not happen; it is enforced at the dial site instead, by this set.
   *
   * Membership currently implies `status === 'stopping'`, which `tickOnce` already
   * refuses to dial — so the guard is redundant today, deliberately. The two
   * previous attempts at this defect were both edits to a *status list*, and a
   * status list is precisely the thing a later change widens without knowing what
   * it was holding up. This makes "led without a flag decision ⇒ never dials" a
   * property of the dial branch rather than of a status happening to be excluded
   * from it.
   */
  private readonly drainOnly = new Set<string>();

  /** The campaign-state broadcasts and their latches — `pacing/campaign-announcer.ts`. */
  private readonly announcer: CampaignAnnouncer;
  private get flagGated(): Set<string> { return this.announcer.flagGated; }
  private get reportedStuck(): Set<string> { return this.announcer.reportedStuck; }
  private announceCampaignState(
    campaign: AgencyCampaignRecord,
    reason: AgencyCampaignChangeReason,
    opts: { dialing?: boolean } = {},
  ): void {
    this.announcer.announceCampaignState(campaign, reason, opts);
  }
  private announceDialingResumed(campaign: AgencyCampaignRecord, why: string): void {
    this.announcer.announceDialingResumed(campaign, why);
  }
  private noteMisconfigured(campaign: AgencyCampaignRecord, what: string): void {
    this.announcer.noteMisconfigured(campaign, what);
  }
  private clearStuck(campaign: AgencyCampaignRecord): void {
    this.announcer.clearStuck(campaign);
  }

  /**
   * Whether this campaign's tenant still has the agency dialer switched on.
   *
   * **The flag has to be re-read here, not only at the routes.** Every campaign
   * *control* is gated (`agency-campaigns.routes.ts`'s `gate`), which means turning
   * `agency_dialer_enabled` off takes the operator's stop button away and left the
   * engine dialing — the one combination where the kill switch makes the situation
   * worse. A campaign already in `running` kept placing calls, on a tenant the
   * platform believes has no dialer, until someone re-enabled the flag to press
   * stop.
   *
   * Read on the 2s supervise pass rather than the 250ms tick — an 8× reduction for
   * a value that changes about once a quarter.
   *
   * **The cost is two Redis GETs per campaign per pass, not a free cache hit.**
   * `FeatureFlagService.getSnapshot` has no in-process memo on the healthy path: it
   * issues a real `redis.get` for each of the global and per-tenant snapshots, and
   * `getValue` reads both. The 60s TTL bounds the DB, not Redis — so 100 running
   * campaigns is ~200 sequential Redis round trips every 2s, plus one DB read per
   * tenant per minute when a TTL lapses. That is affordable (Redis serves it in
   * well under the 2s budget at any plausible campaign count; an account may run several
   * campaigns at once since decision MC6, but each is still one flag read) but it
   * is not nothing, and `superviseOnce` is re-entrancy-guarded partly because of it.
   * If campaign counts grow an order of magnitude, memoise the decision here rather
   * than moving the read.
   *
   * **Fails closed onto the flag service's own default** (`false`), which is what
   * `getValue` already returns when every layer fails. That is the safe direction:
   * a campaign that stops dialing during a Redis outage resumes on the next pass,
   * whereas one that keeps dialing for a disabled tenant cannot be un-dialed.
   */
  private campaignEnabled(campaign: AgencyCampaignRecord, enabled: boolean): boolean {
    if (enabled) {
      // Same recovery problem as `clearStuck`, same fix: we announced
      // `dialing: false` when the flag went off, the status never changed, so
      // nothing else will ever tell the console dialing resumed. Leadership being
      // re-acquired is invisible to the agents.
      if (this.flagGated.delete(campaign.id)) {
        this.announceDialingResumed(campaign, 'dialer re-enabled for this account');
      }
      return true;
    }
    if (!this.flagGated.has(campaign.id)) {
      this.flagGated.add(campaign.id);
      // Warn, not info: the campaign row still reads `running` and its stats keep
      // reporting outstanding contacts, so without this line the only symptom is a
      // healthy-looking campaign that dials nothing — the same diagnostic shape the
      // DNC cold start produces, and the reason that one is logged loudly too.
      log.warn(
        { campaignId: campaign.id, tenantId: campaign.tenant_id, accountId: campaign.account_id, status: campaign.status },
        'Agency dialer is disabled for this account — not leading this campaign, and it will place no calls while it stays in this status',
      );
      // The agents are the ones left with no other signal: the row still reads
      // `running`, and once leadership is relinquished nothing else will ever tell
      // their console otherwise. `tickOnce` is dead for this campaign, so this is
      // the ONLY place the frame can come from.
      this.announceCampaignState(campaign, 'auto_paused', { dialing: false });
    }
    return false;
  }

  /** Take leadership of any running campaign we do not already lead. */
  private async superviseOnce(): Promise<void> {
    if (this.stopped) return;
    // Re-entrancy guard, matching `ticking`'s. The pass does per-campaign Redis I/O
    // (see `campaignEnabled`) on a fixed 2s `setInterval`, so a slow Redis or a
    // large roster can make one pass outlast its interval — and two overlapping
    // passes would race `tryAcquireLeadership` and `relinquish` for the same
    // campaigns.
    if (this.supervising) return;
    this.supervising = true;
    try {
      await this.superviseInner();
    } finally {
      this.supervising = false;
    }
  }

  private async superviseInner(): Promise<void> {
    // The cache generation of every campaign we lead, read BEFORE the query, so a
    // row an invalidation overtook is not primed (see `GenerationTtlCache`).
    const generations = new Map([...this.pacingState.keys()].map((id) => [id, this.campaignCache.generation(id)]));
    const all = await agencyCampaignRepository.findActive();
    for (const row of all) {
      const generation = generations.get(row.id);
      if (generation !== undefined) this.primeCampaign(row, generation);
    }
    // Filtered here rather than in `findActive`'s SQL: the flag lives in Redis and
    // the override table, not on the campaign row, so this cannot be a predicate.
    //
    // Sequential rather than `Promise.all`, and each resolve is individually
    // try/caught so one campaign's failure genuinely cannot abort the pass. Without
    // the catch a `for…of` with `await` propagates exactly as `Promise.all` would,
    // so the comment that used to sit here claimed an isolation the code did not
    // have. `isEnabled` swallows its own infra errors, but the log/announce arms
    // below can throw, and a throw here would strand every campaign after this one.
    const campaigns: AgencyCampaignRecord[] = [];
    for (const campaign of all) {
      try {
        // ── A `stopping` campaign is led WITHOUT asking the flag ──────────────
        //
        // The gate used to drop these along with everything else, and that is what
        // made the off button conditional on the feature it turns off. `stopping`
        // is left only by `maybeFinalize`; `maybeFinalize` runs only on a leader's
        // tick; a gated-out campaign has no leader. So an operator who switched the
        // dialer off and pressed Stop got a row parked in `stopping` until somebody
        // re-enabled the dialer — and the reads that would have shown them that are
        // still 403-gated, by design. Narrowing `/stop`'s source statuses (twice)
        // could never have fixed it: the gate is what withholds finalization, and
        // it does so whatever status the campaign came from.
        //
        // Leading one places no calls — see `drainOnly`, which is where that is
        // enforced rather than inferred.
        if (campaign.status === 'stopping') {
          this.drainOnly.add(campaign.id);
          campaigns.push(campaign);
          continue;
        }
        // ── The account-hold reconciler (docs/tenant-access.md TA6, TA8) ──────
        //
        // A running campaign of a tenant whose account is on hold is paused (`account_on_hold`)
        // and left out of `active`, so it is relinquished in this pass as a flag-gated one is.
        // The backstop under the hold hook, which paused the tenant's running campaigns when the
        // hold was set: this catches one the hook missed (it failed, or another host resumed
        // it inside the 30 s refresh window). Idempotent: the pause matches `running` only.
        // Read through the seam, so pacing tests can stub it; a `stopping` campaign (above)
        // drains as normal.
        if (campaign.status === 'running' && getTenantAccessGate().refusesOutbound(campaign.tenant_id)) {
          if (await pauseCampaignForAccountHold(campaign.id, campaign.tenant_id)) {
            // Told here: the campaign is relinquished below, so no tick of it may load the
            // paused row and announce it. The status is noted so a tick that does announces
            // nothing twice.
            this.announceCampaignState({ ...campaign, status: 'paused', pause_reason: 'account_on_hold' }, 'auto_paused');
            this.lastStatus.set(campaign.id, 'paused');
          }
          continue;
        }
        // A running predictive campaign's own flag (PD10) is read here too, so its ticks find it
        // fresh: both flags from one snapshot of the tenant's overrides, one round trip.
        const predictive = this.pooled !== null && campaign.status === 'running' && campaign.dialling_mode === 'predictive';
        const generation = this.predictiveFlags.generation(campaign.id);
        const flags = predictive
          ? await getFeatureFlagService().snapshot({ tenantId: campaign.tenant_id, accountId: campaign.account_id })
          : null;
        if (this.campaignEnabled(campaign, flags
          ? flags.isEnabled(FLAGS.agency_dialer_enabled)
          : await getFeatureFlagService().isEnabled(FLAGS.agency_dialer_enabled, {
            tenantId: campaign.tenant_id, accountId: campaign.account_id,
          }))) {
          this.drainOnly.delete(campaign.id);
          campaigns.push(campaign);
          if (flags) this.predictiveFlags.setIf(campaign.id, generation, flags.isEnabled(FLAGS.agency_predictive_enabled));
        }
      } catch (err) {
        // Fail closed, consistent with the flag service's own default: an
        // unresolvable campaign is not led this pass and is retried on the next.
        log.error({ err, campaignId: campaign.id }, 'Agency dialer flag check failed — not leading this campaign this pass');
      }
    }
    // A campaign gated out is absent from `active`, so the loop below relinquishes
    // it exactly as it would a campaign that had been stopped — the flag going off
    // mid-run stops the dialing within one supervise pass, not at the next restart.
    const active = new Set(campaigns.map((c) => c.id));

    // All three latches (and `revoked`, below) are keyed by campaign id and are otherwise only cleared on
    // the way back to healthy, so a campaign that is deleted, completed or stopped
    // while gated would leak its id for the life of the process. Pruned against the
    // rows that actually came back — which is also what retires a `drainOnly` mark
    // the moment the campaign reaches `stopped` and leaves `findActive`.
    const known = new Set(all.map((c) => c.id));
    for (const id of this.flagGated) if (!known.has(id)) this.flagGated.delete(id);
    for (const id of this.reportedStuck) if (!known.has(id)) this.reportedStuck.delete(id);
    for (const id of this.drainOnly) if (!known.has(id)) this.drainOnly.delete(id);
    for (const id of this.queueSent.keys()) if (!known.has(id)) this.queueSent.delete(id);
    for (const id of this.fallbackSweptAt.keys()) if (!known.has(id)) this.fallbackSweptAt.delete(id);
    for (const id of this.dedicationReadFailing.keys()) if (!known.has(id)) this.dedicationReadFailing.delete(id);
    for (const id of this.scopeReadFailing.keys()) if (!known.has(id)) this.scopeReadFailing.delete(id);
    for (const id of this.policyReadFailing.keys()) if (!known.has(id)) this.policyReadFailing.delete(id);
    // `revoked` too, which `beginLeading` alone used to clear — except under a tick
    // still in flight, whose dial sites are what the mark exists to stop. A campaign
    // absent from `findActive` is neither running nor stopping, so no later tick of
    // it can reach a dial without being led again (which clears the mark anyway).
    for (const id of this.revoked) if (!known.has(id) && !this.ticking.has(id)) this.revoked.delete(id);

    // Drop leadership of anything no longer running.
    for (const id of [...this.led.keys()]) {
      if (!active.has(id)) await this.relinquish(id);
    }

    for (const campaign of campaigns) {
      // A pass already in flight when `stop()` ran must not start leading again:
      // that would arm a tick interval nothing will ever clear.
      if (this.stopped) return;
      if (this.led.has(campaign.id)) continue;
      if (!(await this.tryAcquireLeadership(campaign.id))) continue;
      if (this.stopped) {
        await this.relinquish(campaign.id);
        return;
      }
      this.beginLeading(campaign);
    }
  }

  private async tryAcquireLeadership(campaignId: string): Promise<boolean> {
    return this.lease.tryAcquire(campaignId);
  }

  private beginLeading(campaign: AgencyCampaignRecord): void {
    log.info({ campaignId: campaign.id, name: campaign.name }, 'Took agency campaign leadership');
    // We hold the lease again, so ticks are authorised again.
    this.revoked.delete(campaign.id);
    this.grants.set(campaign.id, ++this.grantSeq);
    this.armRounds();

    // Dirty, so the first round ticks it in full whatever happened before.
    this.pacingState.set(campaign.id, {
      dirty: true, quiescent: false, lastFullAt: NEVER, accountKey: accountKeyOf(campaign.tenant_id, campaign.account_id),
      tenantId: campaign.tenant_id, runningRow: null, credentialBound: null,
    });

    const renew = setInterval(() => {
      void this.renewLeadership(campaign.id);
    }, LEADER_RENEW_MS);
    renew.unref?.();

    this.led.set(campaign.id, { renew });
  }

  /**
   * Start the round timer and the bus subscription, if they are not running. The
   * caches start empty: what they held while nothing listened for invalidations
   * cannot be trusted.
   */
  private armRounds(): void {
    if (this.unsubscribeBus) return;
    this.campaignCache.clear();
    this.limitCache.clear();
    this.carrierShareCache.clear();
    this.credentialCapCache.clear();
    this.poolQueueCache.clear();
    this.dedications.arm();
    this.unsubscribeBus = this.bus.subscribe((event) => this.onInvalidation(event));
    if (this.autoRounds) this.startRoundTimer();
  }

  private startRoundTimer(): void {
    this.roundTimer = setInterval(() => {
      void this.runRound().catch((err) => log.error({ err }, 'Agency pacing round failed'));
    }, TICK_INTERVAL_MS);
    this.roundTimer.unref?.();
    // The brake's cadence beside the rounds (only with a ring-first dialler).
    if (this.predictive && !this.brakeTimer) {
      this.brakeTimer = setInterval(() => { void this.runPredictiveCadence(); }, BRAKE_ADJUST_MS);
      this.brakeTimer.unref?.();
    }
  }

  private stopBrakeTimer(): void {
    if (this.brakeTimer) clearInterval(this.brakeTimer);
    this.brakeTimer = null;
  }

  private disarmRounds(): void {
    if (this.roundTimer) clearInterval(this.roundTimer);
    this.roundTimer = null;
    this.stopBrakeTimer();
    this.unsubscribeBus?.();
    this.unsubscribeBus = null;
    this.campaignCache.clear();
    this.limitCache.clear();
    this.carrierShareCache.clear();
    this.credentialCapCache.clear();
    this.poolQueueCache.clear();
    this.dedications.disarm();
  }

  private async renewLeadership(campaignId: string): Promise<void> {
    if ((await this.lease.renew(campaignId)) === 'lost') {
      log.warn({ campaignId }, 'Lost agency campaign leadership — stopping within one tick');
      await this.relinquish(campaignId, { alreadyLost: true });
    }
  }

  private async relinquish(campaignId: string, opts: { alreadyLost?: boolean } = {}): Promise<void> {
    // ── Stop a tick that is ALREADY RUNNING, not just the next one ─────────────
    //
    // Clearing the interval stops future ticks. It does nothing about a tick that
    // entered 200ms ago and is parked on an await: it resumes and dispatches real
    // outbound calls — after the leader lease was released, and after the flag gate
    // told every console that dialing had stopped. The kill switch is documented as
    // "dropped within one supervise pass", so a call placed for a tenant the
    // platform has just decided has no dialer is exactly what it promises not to do.
    //
    // A revocation set rather than testing `this.led`, deliberately: `tickOnce` is
    // called directly (by tests, and it is a public method), and gating it on
    // leadership would make every such call a no-op. `beginLeading` clears the mark,
    // so a re-led campaign ticks normally.
    this.revoked.add(campaignId);
    this.announceRevoked(campaignId, this.grants.get(campaignId) ?? this.grantSeq);
    const timers = this.led.get(campaignId);
    if (timers) {
      clearInterval(timers.renew);
      this.led.delete(campaignId);
    }
    const accountKey = this.pacingState.get(campaignId)?.accountKey ?? null;
    this.pacingState.delete(campaignId);
    // The tie-break counter of an account none of whose campaigns this engine leads any more.
    if (accountKey !== null) {
      let stillLed = false;
      for (const s of this.pacingState.values()) {
        if (s.accountKey === accountKey) {
          stillLed = true;
          break;
        }
      }
      if (!stillLed) this.shareRotation.forget(accountKey);
    }
    // Its slot series stop: a campaign no longer led has no share (MC7).
    this.clearSlots(campaignId);
    // A cap learnt under this leadership says nothing about the next (MC5). Its ledger
    // entries are NOT touched here: a tick still in flight holds them, and releases them
    // in its own `finally`, which a revoked tick reaches like any other.
    this.demandCap.delete(campaignId);
    this.campaignCache.invalidate(campaignId);
    this.poolQueueCache.invalidate(campaignId);
    this.queueSent.delete(campaignId);
    this.fallbackSweptAt.delete(campaignId);
    this.dedicationReadFailing.delete(campaignId);
    this.scopeReadFailing.delete(campaignId);
    this.policyReadFailing.delete(campaignId);
    this.windowClosedAt.delete(campaignId);
    // A new leader starts the brake again at 1:1 (`pacing/predictive-pacing-state.ts`).
    this.forgetPredictive(campaignId);
    // Nor its team's dial activity: no more team frames, and no entry kept for the process's life.
    this.notPredictive?.(campaignId);
    this.pooledSessions.delete(campaignId);
    // What this campaign counted goes out now rather than at the next interval (a stop, a
    // completion, a lost lease). Off the path: never awaited, never rejects.
    void this.history.flush();
    if (this.led.size === 0) this.disarmRounds();
    if (!opts.alreadyLost) await this.lease.release(campaignId);
  }

  /**
   * One pass of the closed-loop controller.
   *
   * ```
   * idle     = agents in `available` on this campaign  (busy agents excluded)
   * occupied = ALL non-terminal attempts   (a bridged call still holds a slot)
   * to_dial  = MAX(0, MIN(account max_concurrent_calls - occupied, idle))
   * ```
   *
   * **The two terms bound different quantities and must not be subtracted from
   * one another.** The account limit caps total concurrency, so `occupied`
   * counts against it; `idle` caps how many *new* dials can be placed, because
   * only an idle agent can take one. This note previously stated
   * `MIN(accountLimit, idle) - occupied`, which charged every busy agent twice —
   * once by being absent from `idle`, once as `occupied` — and stalled any
   * campaign where a single agent was on a call. See the note in `planTick`.
   *
   * With several running campaigns on the account, the account's headroom
   * (`limit − occupied`) is split between them by the round, fewest live calls first
   * (decisions MC1, MC2, `pacing/round.ts`); a campaign alone on its account gets exactly
   * the expression above.
   *
   * Bounded further by the other scopes admission takes with the account's (PL14, CR13;
   * `pacing/dial-scopes.ts`): the account's share of the campaign's carrier when the account
   * is split by carrier, and the carrier account's own cap, each `limit − live − granted and
   * not yet admitted`, read from the guards' counters. A scope that cannot be read leaves 0.
   *
   * `to_dial == 0` IS the paused state — and the same expression resumes it, so
   * there is no pause flag anywhere that can be left stale. `occupied` counts
   * answered and bridged attempts deliberately: excluding them would make the
   * engine reserve agents and claim contacts only to be refused by the concurrency
   * guard, every tick, forever, whenever agents outnumber the account limit.
   */
  async tickOnce(campaignId: string): Promise<void> {
    // A FORCED full tick: never skipped, and every read goes to the database (a
    // round of its own, `fresh`), exactly as a tick always did. The scheduled path
    // is `runRound`. Tracked so `stop()` can wait for it — see `inFlightTicks`.
    // Its own round, so the tick is that round's only participant of its account (MC2): the
    // split is the per-tick law, and it never waits for another campaign. EXEMPT from "one
    // open split per account" (`openSplits`): it neither waits for a scheduled round's open
    // split nor holds one back, so a forced tick racing a scheduled one can grant the same
    // headroom twice (the account guard refuses the excess). No production code calls it.
    await this.inFlightTicks.track(this.runTick(campaignId, this.newRound(true), 'forced'));
  }

  /**
   * One scheduled round: a tick for every led campaign that needs one, all started
   * together so campaigns of one account share their account reads
   * (`pacing/round.ts`). A campaign is SKIPPED — no database, no Redis — when its
   * last full tick was quiescent, no invalidation event has arrived since, and the
   * safety tick is not due ({@link wakeCause}).
   *
   * Every campaign it starts is registered with the round as a participant of its
   * account BEFORE any tick runs, so the round knows whom to wait for before it splits
   * the account's headroom (decisions MC1, MC2). One known not to dial
   * ({@link knownNotDialing}: led only to drain, or its last full tick found it not
   * running) joins as NOT CONTENDING: the split waits for it (it withdraws at once while
   * still not running) but it does not make the account contended unless it reports, so a
   * paused sibling that an account event (`account_capacity_freed`) wakes leaves a lone
   * running campaign uncontended (no extra reads, no slot gauges). A skipped campaign is
   * not a participant.
   *
   * NOT STARTED this round: a campaign whose account has a split still OPEN from an earlier
   * round ({@link openSplits}; why: the `pacing/round.ts` header). It is not skipped either
   * (nothing is counted, its state is left as it is, dirty included) and starts in the first
   * round after that split closes. A split open past the deadline is closed first
   * ({@link expireOpenSplits}).
   *
   * Resolves when every tick it started has settled (the timer does not wait; tests
   * and the harness do).
   */
  async runRound(): Promise<void> {
    if (this.stopped) return;
    const now = this.now();
    this.expireOpenSplits(now);
    const round = this.newRound(false);
    const toStart: Array<{ campaignId: string; cause: PacingWakeCause }> = [];
    for (const campaignId of this.led.keys()) {
      // A tick still in flight from an earlier round keeps the campaign; this round
      // passes it by, as the per-campaign guard in `runTick` always has.
      if (this.ticking.has(campaignId)) continue;
      const state = this.pacingState.get(campaignId);
      const cause = this.wakeCause(state, now);
      if (cause === null) {
        // Replay the idle reason the last full tick found, so `agency_tick_idle_total`
        // keeps counting idle ticks, not only the full ones (and the pacing history its ticks).
        if (state?.runningRow) this.countRunningTick(state.runningRow);
        if (state?.idle) this.recordIdle(campaignId, state.tenantId, state.idle);
        safeEmit('agency-pacing-ticks', () => agencyPacingTicksTotal.inc({ mode: 'skipped', cause: 'none' }));
        this.observe({ campaignId, mode: 'skipped' });
        continue;
      }
      // Its account's split from an earlier round can still grant: reading the account now
      // could hand out the same headroom twice. Next round, or the first after it closes.
      // Still a running tick for the pacing history (as a skipped one is), so its minute's
      // `ticks` do not under-count while it waits.
      if (state?.accountKey && this.openSplits.has(state.accountKey)) {
        if (state.runningRow) this.countRunningTick(state.runningRow);
        continue;
      }
      toStart.push({ campaignId, cause });
    }
    // Every participant first, then the ticks: a tick that reports before a sibling joined
    // would be split alone and take the account's whole headroom.
    for (const { campaignId } of toStart) {
      const state = this.pacingState.get(campaignId);
      if (state?.accountKey) {
        round.join(state.accountKey, campaignId, { contends: !this.knownNotDialing(campaignId, state) });
        // The account's first join opens its split in this round: held from now until it closes.
        if (this.openSplits.get(state.accountKey)?.round !== round) {
          this.openSplits.set(state.accountKey, { round, openedAt: this.now() });
        }
      }
    }
    const started: Promise<void>[] = [];
    for (const { campaignId, cause } of toStart) {
      started.push(this.inFlightTicks.track(this.runTick(campaignId, round, cause)).catch((err) => {
        log.error({ err, campaignId }, 'Agency tick failed');
      }));
    }
    await Promise.all(started);
  }

  /**
   * A campaign that joins its account's split as NOT CONTENDING (MC2): led only to drain
   * (`drainOnly`), or its last full tick found it not running (`paused`, `stopping`). Before
   * its first full tick nothing is known, and it contends.
   */
  private knownNotDialing(campaignId: string, state: CampaignPacingState): boolean {
    return this.drainOnly.has(campaignId) || (state.runningRow === null && state.lastFullAt !== NEVER);
  }

  /**
   * Whether a scheduled tick runs in full, and why; null to skip it.
   *
   * Skipping is safe only from a QUIESCENT state: one whose plan reserved nothing
   * and which no time passing can change — no agent `available`, no account slot,
   * no usable caller ID, or not `running`. Each leaves it only through an event the
   * bus carries: an agent entering `available` or attaching a station, a call on
   * the account ending, the campaign row or the account limit changing, contacts
   * arriving. A campaign that planned a dial (`active`) ticks every round, as before,
   * and so does one the account's split held back while the account had headroom
   * (MC5): no event announces another campaign of the account ceasing to use its slots.
   * The safety tick bounds what a lost event can cost.
   */
  private wakeCause(state: CampaignPacingState | undefined, now: number): PacingWakeCause | null {
    if (!state || state.lastFullAt === NEVER) return 'first';
    if (state.dirty) return 'event';
    if (!state.quiescent) return 'active';
    if (now - state.lastFullAt >= this.safetyTickMs) return 'safety';
    return null;
  }

  /** The campaign row: cached between scheduled ticks, read through on a forced one. */
  private async loadCampaign(campaignId: string, round: PacingRound): Promise<AgencyCampaignRecord | null> {
    if (!round.fresh) {
      const hit = this.campaignCache.get(campaignId);
      if (hit) return hit;
    }
    const generation = this.campaignCache.generation(campaignId);
    const row = await agencyCampaignRepository.findById(campaignId);
    if (row) this.campaignCache.setIf(campaignId, generation, row);
    else this.campaignCache.invalidate(campaignId);
    return row;
  }

  /**
   * A row the supervise pass read (fresher than any cached one, generation
   * permitting). A row that differs from the cached one is a change no event
   * announced, so the campaign is woken as an event would.
   */
  private primeCampaign(row: AgencyCampaignRecord, generation: number): void {
    const cached = this.campaignCache.get(row.id);
    if (!this.campaignCache.setIf(row.id, generation, row)) return;
    if (cached && rowVersion(cached) !== rowVersion(row)) this.markDirty(row.id);
  }

  // ─── Invalidation events ────────────────────────────────────────────────

  private onInvalidation(event: PacingInvalidationEvent): void {
    switch (event.type) {
      case 'campaign_changed':
        this.campaignCache.invalidate(event.campaignId);
        this.poolQueueCache.invalidate(event.campaignId);
        this.markDirty(event.campaignId);
        return;
      case 'contacts_changed':
        this.poolQueueCache.invalidate(event.campaignId);
        this.markDirty(event.campaignId);
        return;
      case 'dedications_changed':
        // Which number a dial uses, never whether the campaign can dial: nothing to wake.
        this.dedications.invalidate(event.campaignId);
        return;
      case 'station_ready':
        // The station's `ready` now holds its queue (or none, if the read failed), whatever
        // frame this engine sent it before, so the next tick sends it again (`queueSent`).
        this.queueSent.get(event.campaignId)?.delete(event.sessionId);
        this.markDirty(event.campaignId);
        return;
      case 'account_limit_changed': {
        const key = accountKeyOf(event.tenantId, event.accountId);
        this.limitCache.invalidate(key);
        // The carrier shares are the same allocation (PL14), written and invalidated together.
        this.carrierShareCache.invalidate(key);
        this.markAccountDirty(key);
        return;
      }
      case 'credential_limit_changed':
        // A carrier account's own cap (CR13): every campaign dialling on it may now dial more.
        this.credentialCapCache.invalidate(event.credentialId);
        for (const state of this.pacingState.values()) {
          if (state.credentialBound === event.credentialId
            || state.runningRow?.telephony_credential_id === event.credentialId) state.dirty = true;
        }
        return;
      case 'account_capacity_freed':
        this.markAccountDirty(accountKeyOf(event.tenantId, event.accountId));
        // A call on another account of the tenant may have been on a carrier account whose cap
        // held one of ours back (CR13: the cap is tenant-wide).
        for (const state of this.pacingState.values()) {
          if (state.credentialBound !== null && state.tenantId === event.tenantId) state.dirty = true;
        }
        return;
      case 'inbound_waiting': {
        const key = accountKeyOf(event.tenantId, event.accountId);
        const before = this.inboundHolds.get(key);
        if (event.n === 0 && event.preferredSessionIds.length === 0) this.inboundHolds.delete(key);
        else {
          this.inboundHolds.set(key, {
            n: event.n,
            preferredSessionIds: new Set(event.preferredSessionIds),
            poolCampaignIds: event.poolCampaignIds === null ? null : new Set(event.poolCampaignIds),
            expiresAt: this.now() + event.ttlMs,
          });
        }
        // A changed hold changes what a tick may reserve, to 0 included (the callers were taken:
        // the agents held back are dialable again). A republish of the same hold wakes nothing.
        const after = this.inboundHolds.get(key);
        if ((before?.n ?? 0) !== (after?.n ?? 0)
          || !sameIds(before?.preferredSessionIds, after?.preferredSessionIds)) this.markAccountDirty(key);
        return;
      }
      case 'agent_available': {
        const campaignId = event.campaignId ?? this.localCampaignOf(event.sessionId);
        if (campaignId) this.markDirty(campaignId);
        // Unknown: wake everything rather than guess. Rare (a session this process
        // holds no station for cannot be dialed here anyway).
        else for (const state of this.pacingState.values()) state.dirty = true;
        return;
      }
    }
  }

  private localCampaignOf(sessionId: string): string | null {
    const stations = this.stations as Partial<Pick<PacingStations, 'get'>>;
    return typeof stations.get === 'function' ? stations.get.call(this.stations, sessionId)?.campaignId ?? null : null;
  }

  /**
   * Whether the session's station may be held back for a waiting inbound caller: one that can take
   * inbound calls (see {@link PacingStations.get}).
   */
  private holdableForInbound(sessionId: string): boolean {
    return this.stations.get(sessionId)?.caps.has('inbound') === true;
  }

  private markDirty(campaignId: string): void {
    const state = this.pacingState.get(campaignId);
    if (state) state.dirty = true;
  }

  private markAccountDirty(accountKey: string): void {
    for (const state of this.pacingState.values()) if (state.accountKey === accountKey) state.dirty = true;
  }

  private async runTick(campaignId: string, round: PacingRound, cause: PacingWakeCause): Promise<void> {
    // Every path out of a tick that joined the round's split and never reported withdraws
    // from it (MC2), as early as it can (the siblings of its account wait on it), and in
    // `finally` for the paths that throw. A withdraw after a report is a no-op.
    if (this.ticking.has(campaignId)) {
      round.withdraw(campaignId);
      return;
    }
    this.ticking.add(campaignId);
    const startedAt = this.now();
    // Cleared BEFORE the reads: an event that lands while this tick runs re-arms it,
    // so the next round ticks again rather than trusting reads that predate it.
    const startState = this.pacingState.get(campaignId);
    if (startState) startState.dirty = false;
    let quiescent = false;
    let idle: TickIdleReason | undefined;
    let planned: TickPlan | undefined;
    // This tick's part of the pending-dial ledger: filled by `planTick` at the grant,
    // drained by `dialUpTo`, and whatever is left released in `finally`, on every path.
    const hold: DialHold = {
      accountKey: null, remaining: 0, touchedAt: startedAt, staleWarned: false, scopeKeys: [], dispatching: 0,
    };
    // The round for `finally`'s withdraw, dropped once the tick is out of the split, so this
    // frame does not keep the round alive across `dialUpTo`'s carrier awaits.
    let inRound: PacingRound | null = round;
    safeEmit('agency-pacing-ticks', () => agencyPacingTicksTotal.inc({ mode: 'full', cause }));
    try {
      const campaign = await this.loadCampaign(campaignId, round);
      if (!campaign) {
        round.withdraw(campaignId);
        this.lastStatus.delete(campaignId);
        await this.relinquish(campaignId);
        return;
      }
      if (startState) startState.accountKey = accountKeyOf(campaign.tenant_id, campaign.account_id);

      // A status change must reach idle agents, who are outside every per-attempt
      // frame's reach. Detected here because the tick already loads the row.
      //
      // **`paused` is two different events and the status alone cannot tell them
      // apart** — which is exactly what `AgencyCampaignChangeReason`'s own doc
      // comment predicted ("`paused` by a supervisor and `paused` by the
      // abandonment guardrail are the same status and very different messages to a
      // human, and they will coexist"). The guardrail pauses out-of-band, from the
      // abandonment refresh, and never announces anything itself; this tick is the
      // only thing that tells the floor. Reading the status alone announced every
      // compliance stop as "A supervisor paused this campaign", which is a false
      // statement to every agent on the campaign about why their calls stopped.
      //
      // `pause_reason` is the discriminator rather than a flag the guardrail sets
      // here, because the pause and the announcement happen on different replicas
      // in different processes; the column is the only thing both can see.
      const lastStatus = this.lastStatus.get(campaignId);
      if (lastStatus && lastStatus !== campaign.status) {
        this.announceCampaignState(campaign, campaignChangeReasonFor(campaign));
      }
      // A terminal status is never left, so there is no later change to detect
      // and nothing to hold: keeping it would leak one entry per campaign that
      // ended under another writer (`maybeFinalize` deletes its own).
      if (campaign.status === 'completed' || campaign.status === 'stopped') this.lastStatus.delete(campaignId);
      else this.lastStatus.set(campaignId, campaign.status);

      // The pacing history counts ticks on a RUNNING campaign only: its stall rule reads a minute
      // whose ticks mostly idled as stalled, and a paused campaign is not stalled.
      if (campaign.status === 'running') this.countRunningTick(campaign);
      if (startState) startState.runningRow = campaign.status === 'running' ? campaign : null;
      // The brake exists only while the campaign is running, predictive and dialled (paused, stopped,
      // made power, drain-only: forgotten; dialling again starts at 1:1).
      if (campaign.status !== 'running' || campaign.dialling_mode !== 'predictive' || this.drainOnly.has(campaignId)) {
        this.forgetPredictive(campaignId);
      }
      // A campaign made power: no more team frames to its agents (a map lookup when nothing is held).
      if (campaign.dialling_mode !== 'predictive') this.notPredictive?.(campaignId);

      // ── Refuse BEFORE reserving anything, not after. ────────────────────────
      //
      // An empty caller-ID pool cannot produce a dial, and it cannot clear without
      // a human editing the campaign. Discovering that inside `dialUpTo` — after
      // `planTick` reserved agents and `claimDialable` wrote N rows to `in_flight`
      // — meant `abortRemainder` unclaimed them at `now()` and the next tick did
      // the identical thing 250 ms later: exactly the 4-claims-a-second spin
      // `AgencyContactRepository.unclaim` documents as the thing to avoid. It also
      // restamped every agent's `availableSince` each tick, collapsing the
      // longest-idle fairness ordering depends on, and emitted an
      // unthrottled error log (~345k lines/day at 4 Hz).
      //
      // Checked here because `findById` has already loaded the row, so the guard
      // is free — and because a tick that reserves nothing has nothing to unwind.
      //
      // **Deliberately NOT applied to the shared `halt` gate** (`dnc_unavailable`),
      // which has the same abort-the-batch shape but a genuinely different cause:
      // that condition clears the instant the `dnc_entries` read succeeds again, and
      // the claim reads the same database, so a DNC halt from an unavailable database
      // usually cannot reach a claim in the first place. This one has a healthy
      // database, reserves fine, claims fine, and stays broken until someone edits
      // the campaign.
      // `usableCallerIds`, NOT `caller_ids.length`: a stored `['']` is length 1 and
      // dials nothing. Testing length here while the picker tested truthiness is
      // what let a junk pool past this guard and into an unlatched 4 Hz spin.
      if (campaign.status === 'running' && usableCallerIds(campaign).length === 0) {
        this.recordIdle(campaign.id, campaign.tenant_id, 'no_caller_ids');
        this.noteMisconfigured(campaign, 'has no usable caller IDs — every tick will dial nothing until one is added');
        // Only a campaign edit clears it, and an edit publishes `campaign_changed`.
        quiescent = true;
        idle = 'no_caller_ids';
        return;
      }
      // The pool the dials rotate: on a tenant's own carrier account, only the stored
      // numbers still active on it and available to the account (PL13); on the service's
      // own account, every stored number but those pinned to a credential (CR9). Cached
      // (`dialableCallerIds`). Before reserving, so a failed read here has nothing to unwind.
      let dialPool: readonly string[] = campaign.status === 'running' ? await dialableCallerIds(campaign) : [];
      if (campaign.status === 'running' && dialPool.length === 0) {
        // Same shape as the empty pool: nothing to dial until a number comes back (a sync,
        // which the safety tick picks up) or the supervisor edits the pool. The health
        // strip names it (`no_dialable_caller_ids`).
        this.recordIdle(campaign.id, campaign.tenant_id, 'no_caller_ids');
        this.noteMisconfigured(campaign, 'has no caller ID still available on its carrier account — every tick will dial nothing until one is');
        quiescent = true;
        idle = 'no_caller_ids';
        return;
      }
      // Reached only when the pool is genuinely usable, so this cannot wipe the
      // latch out from under a campaign that is still broken.
      this.clearStuck(campaign);

      // A number its trunk cannot take a dial from for now is left out until it can
      // (docs/gossip.md §5). None left: nothing is claimed, and the next tick looks again.
      // A predictive campaign is still planned: calls placed before go on ringing, and their
      // surplus is cancelled as agents fill up (GS9).
      let held = false;
      let trunk: ScopeReading | null = null;
      if (dialPool.length > 0 && carrierHoldsBusyCallerIds(campaign.telephony_provider)) {
        dialPool = await getCallerIdHolds().withoutHeld(campaign.telephony_provider, dialPool);
        if (dialPool.length > 0 && carrierNumbersNeedTrunk(campaign.telephony_provider)) {
          ({ pool: dialPool, trunk } = await this.onTrunksWithRoom(dialPool, round));
        }
        held = dialPool.length === 0;
        if (held && !(this.pooled && campaign.dialling_mode === 'predictive' && !this.drainOnly.has(campaignId))) {
          this.recordIdle(campaign.id, campaign.tenant_id, 'caller_ids_held');
          return;
        }
      }

      // `drainOnly` as well as the status, and the redundancy is the point: a
      // drain-led campaign was taken on without a flag read, so "this tenant may
      // have no dialer" has to be answered where the dial happens. Today every
      // member is `stopping` and the status alone would do — which is exactly what
      // was true of the last two fixes for this bug, right up until it wasn't.
      // Quiescent unless the plan below finds work: a campaign that is not running
      // (paused, or stopping and draining) changes only through a campaign event, or
      // — for the drain — a call on its account ending.
      let willBeQuiescent = true;
      let openPendingSeen = false;
      if (campaign.status === 'running' && !this.drainOnly.has(campaignId)) {
        // Owner-mode campaigns: hand overdue callbacks of absent owners, and the open contacts
        // of owners no longer staffed, to the pool. Started here, never awaited: the sweep
        // runs beside the dialing, and a move wakes the campaign for the next round.
        this.maybeStartOwnerSweeps(campaign);
        const plan = await this.planTick(campaign, round, hold, held, trunk);
        // Reported, or returned before it could (`no_agents`, `nothing_due`, `no_contacts`, `strategy_held`):
        // out of the split.
        round.withdraw(campaignId);
        inRound = null;
        planned = plan;
        // A slot series exists only while the latest plan was contended and reached the split
        // (MC7); `planTick` sets it there.
        if (!plan.contended) this.clearSlots(campaignId);
        if (plan.idle) this.recordIdle(campaign.id, campaign.tenant_id, plan.idle);
        if (held) return; // not quiescent: the hold ends by itself
        if (plan.toDial > 0) {
          willBeQuiescent = false;
          // `planTick` awaited on Redis and the DB; leadership may have been given
          // up in that window. Reserving and dialing past this point would place
          // calls without a lease.
          if (!this.mayDial(campaignId)) return;
          const dialed = plan.ring
            ? await this.dialPooledUpTo(campaign, plan, plan.ring, hold, dialPool, round.fresh)
            : await this.dialUpTo(campaign, plan, hold, dialPool, round.fresh);
          if (dialed > 0) return; // did work; completion is only checked on an idle tick
        } else if (plan.idle === 'nothing_due' || plan.idle === 'no_contacts') {
          // Agents are available and nothing is due for them: time passing makes contacts
          // due and nothing publishes that, so this tick is not quiescent (like a claim
          // that came back empty). `no_contacts` here is the contended round's due-contact
          // count reading 0 (MC2): the same state, found before the claim rather than by it.
          willBeQuiescent = false;
          openPendingSeen = plan.openPendingSeen === true;
        } else if (plan.idle === 'strategy_held') {
          // The strategy held back with agents free: its inputs move with time (its brake, its
          // forecasts) and nothing publishes that, so not quiescent. Nothing was claimed, so
          // completion is evaluated as on any idle tick.
          willBeQuiescent = false;
        } else if (trunk && plan.idle === 'no_slots') {
          // Another campaign took the trunk's last lines this round; when one frees up, perhaps on
          // another account, nothing wakes this one.
          willBeQuiescent = false;
        } else if (plan.shareHeld) {
          // `no_slots` only because the account's split (MC1) gave this round's slots to
          // another campaign while the account had headroom: not quiescent (MC5). No event
          // would wake it when that campaign stops using them, so it ticks every round
          // until it is served. Still counted `no_slots` (the history's column).
          willBeQuiescent = false;
        } else {
          // `no_agents` or `no_slots`: only an agent entering `available`, a call
          // ending or the limit rising can change it, and each publishes.
          idle = plan.idle;
        }
      } else {
        // Not dialling (paused, stopping, drain-only): a claim-shortfall cap is stale by the
        // time it dials again (MC5).
        this.demandCap.delete(campaignId);
        // Out of the split before `maybeFinalize`'s reads: its siblings wait on it.
        round.withdraw(campaignId);
      }

      // Idle tick (or a stopping campaign draining): the leader — and ONLY the
      // leader — evaluates completion, so there is exactly one writer of these two
      // transitions and no race with the supervisor's controls.
      // Skipped when this tick's queue probe saw an open (`pending`) contact: the running
      // campaign's `countOutstanding` counts every `pending` contact, so it is at least 1 at
      // the probe's instant, which lies within this tick before any transition just as the
      // count's own would. Completion cannot be due; the next tick (this one is not
      // quiescent) evaluates it again.
      const heldAsDefault = openPendingSeen ? false : await this.maybeFinalize(campaign);
      // A drained campaign kept running as a route's default (CL8) has nothing to dial and no
      // time passing can change that: nothing of its roster is pending or live. It is quiescent
      // whatever the plan said, or it would claim, count and ask the routes every round for as
      // long as an agent sits available on it. Contacts arriving or reopened
      // (`contacts_changed`), the campaign row changing and a route taking or dropping it as
      // its default (`campaign_changed`) wake it; the safety tick bounds a contact made
      // pending by a path that publishes nothing. Its skipped rounds replay `no_contacts`.
      if (heldAsDefault && !willBeQuiescent) idle = 'no_contacts';
      quiescent = willBeQuiescent || heldAsDefault;
    } finally {
      inRound?.withdraw(campaignId);
      // Whatever this tick was granted and did not insert leaves the ledger now, on every
      // path out: a return, a throw, a revoked lead.
      this.releaseDials(hold);
      // A tick that did not plan (not running, drain-only, no caller IDs, no row, a throw
      // before the plan) is in no split: its slot series stop (MC7).
      if (!planned) this.clearSlots(campaignId);
      this.ticking.delete(campaignId);
      const state = this.pacingState.get(campaignId);
      if (state) {
        state.lastFullAt = startedAt;
        state.quiescent = quiescent;
        state.idle = quiescent ? idle : undefined;
        state.credentialBound = planned?.scopeBound?.credentialId ?? null;
      }
      // A safety tick that found work is a wake-up the bus missed.
      if (cause === 'safety' && planned && planned.toDial > 0) {
        safeEmit('agency-pacing-missed-wakeup', () => agencyPacingMissedWakeupsTotal.inc());
        log.info({ campaignId }, 'Pacing safety tick found work no invalidation event announced');
      }
      this.observe({
        campaignId, mode: 'full', cause, quiescent,
        ...(planned ? {
          plan: {
            accountLimit: planned.accountLimit ?? null,
            occupied: planned.occupied ?? null,
            toDial: planned.toDial,
            ...(planned.idle ? { idle: planned.idle } : {}),
          },
        } : {}),
      });
    }
  }

  /** `held`: every caller ID rests (docs/gossip.md §5), so the plan is what rings already, never a dial. */
  private async planTick(campaign: AgencyCampaignRecord, round: PacingRound, hold: DialHold, held: boolean, trunk: ScopeReading | null): Promise<TickPlan> {
    // Availability is read from Redis, not the DB: presence is the heartbeat, and
    // a DB row saying `available` for an agent whose socket died would put a real
    // customer through to nobody.
    const sessions = await agencyAgentSessionRepository.findLiveForCampaign(campaign.id);
    const now = Date.now();
    const candidates: AgentCandidate[] = [];
    const local: string[] = [];
    const userOf = new Map<string, string>();
    for (const s of sessions) {
      // ── `isLocallyOwned` is CORRECT here, and is ONE of the things holding the
      //    single-replica constraint ──────────────────────────────────────────────
      //
      // Unlike `POST /sessions/:id/available` — which asked this in-process map a
      // question only Redis can answer, and 409'd agents whose stations were held
      // by a sibling replica — a candidate for dialing genuinely must be an agent
      // THIS replica can bridge. `LocalDialDispatcher` refuses a command whose
      // `ownerReplica` is not us (loudly, because dialing anyway produces an
      // abandoned call), so admitting a remote agent here would only manufacture
      // attempts that die at dispatch.
      //
      // But note what the pair implies, because it is easy to read this fix as
      // more than it is: campaign leadership is a per-campaign Redis lease, so on
      // N replicas a campaign is led by one of them and this filter narrows its
      // candidates to the agents that replica happens to hold. Agents connected
      // elsewhere would go available successfully and then never be dialed for.
      //
      // So fixing that route does not lift the "run one replica" constraint, which
      // is why it was left alone: the constraint is held here AND by the
      // replica-local wrap-up/break/live-attempt state the agent-control routes
      // read. Lifting it needs the `PubSubDialDispatcher` the `DialDispatcher` seam
      // was created for, an advertised host on the bridge webhook URLs, and those
      // three pieces of state moved out of process. Separate work, not a comment.
      if (!this.stations.isLocallyOwned(s.id)) continue;
      // SEC30: an agent removed from the organisation (or the session's account) is dialled for no
      // more. Their session may linger while a live call finishes or until the station guard ends it
      // (SEC29); the row says whether a seat still reaches it, read in this same statement. Only an
      // explicit `false` skips: a row without the column (a test double) dials as before.
      if (s.seat_active === false) continue;
      // SEC34: nor one whose agent was signed out of every device since the session began.
      if (s.signed_out === true) continue;
      local.push(s.id);
      userOf.set(s.id, s.agent_user_id);
    }
    // One pipelined round trip for every local agent, not one per agent.
    const states = await this.agents.getMany(local);
    local.forEach((sessionId, i) => {
      const live = states[i];
      if (live?.state === 'available') {
        candidates.push({ sessionId, agentUserId: userOf.get(sessionId)!, availableSince: live.since ?? now });
      }
    });
    // ── Fairness: longest-idle first. ───────────────────────────────────────
    // The requirement is that no agent's idle time diverges over a 200-call run,
    // which is a property of the ORDER, not of the count. Whatever order
    // `findLiveForCampaign` returns is a database artefact — stable across ticks
    // and unrelated to who has been waiting — so taking it as-is hands the
    // early rows most of the calls and lets a late row idle indefinitely on a pool
    // larger than the concurrency ceiling. Sorting by the Redis `since` (the last
    // transition, untouched by heartbeat renewal) makes "waited longest" the
    // selection rule, and because a released agent's `since` is restamped when
    // they return to `available`, the queue rotates on its own.
    //
    // Ties broken on session id, so the order is total and a tick is reproducible. Sorted before
    // the predictive read below, whose inbound hold-back reads this order.
    candidates.sort((a, b) =>
      a.availableSince - b.availableSince || a.sessionId.localeCompare(b.sessionId));

    // A predictive campaign: which path it dials by this tick (PD9, PD10), the brake's inputs and
    // the surplus rule, before any early return (agents dropping to none is when surplus matters
    // most). Null: the power path, exactly as for every power campaign (which does not even await
    // here, so a power tick's sequence of awaits is unchanged), or a predictive campaign dialling
    // 1:1 by it.
    const ring = this.pooled && campaign.dialling_mode === 'predictive'
      ? await this.ringFirstContext(campaign, local, states, candidates, held)
      : null;
    // Off the ring-first path, one free agent is left `available` for each pooled call still
    // ringing, so its answer finds somebody (the pick takes `available` agents only) instead of
    // power reserving every free agent for new dials and leaving those customers to the no-agent
    // action: a predictive campaign dialling 1:1 (PD9, PD10), or one switched to power while its
    // calls rang (PR31). A campaign that never rang first has nothing ringing pooled: 0, and power
    // as before.
    const heldForPooled = ring ? 0 : this.pooled?.ringingPooled(campaign.id) ?? 0;
    // The queue frames: forget those of sessions that left (before the early return below, so a
    // campaign whose agents all went away still drops them). Every mode sends them (BE-5).
    const mode = ownerModeOf(campaign);
    this.pruneQueueSent(campaign.id, sessions.map((s) => s.id));
    if (held) return { toDial: 0, candidates: [], idle: 'caller_ids_held' };
    if (candidates.length === 0) return { toDial: 0, candidates: [], idle: 'no_agents' };

    // ── Inbound callers first (docs/inbound.md §5.2, IQ2) ─────────────────────
    // While inbound callers wait for this account's agents, the agents they are sticky to and the
    // `n` longest idle are not this tick's to reserve (`pacing/inbound-hold-back.ts`). After the
    // sort, so the agents held back are the ones the inbound search would offer the callers to;
    // only stations that can take inbound calls (IQ46), so an older app build is dialled meanwhile.
    const inboundHeld = holdBackForInbound(
      candidates, this.inboundHolds.get(accountKeyOf(campaign.tenant_id, campaign.account_id)), campaign.id, this.now(),
      (sessionId) => this.holdableForInbound(sessionId));
    if (inboundHeld.length !== candidates.length) {
      candidates.splice(0, candidates.length, ...inboundHeld);
      if (candidates.length === 0) return { toDial: 0, candidates: [], idle: 'no_agents' };
    }

    // ── Contact assignment: an agent with nothing due is not reserved (CA3). ──────
    // `strict` / `preferred`: one probe of every available agent's own queue (and the pool's,
    // in `preferred`), which also sends each agent their `queue` frame when it changed. Only
    // the agents with something due go on, in the same fairness order; reserving the others
    // would only hand them back at the claim, every tick. Before the account reads, so the
    // round's split (MC1) counts only the agents that can actually be dialled.
    let pickable = candidates;
    if (mode) {
      const work = await this.agentsWithWorkDue(campaign, mode, candidates);
      pickable = work.picked;
      if (pickable.length === 0) {
        return { toDial: 0, candidates: [], idle: 'nothing_due', openPendingSeen: work.openPendingSeen };
      }
    } else {
      // `pool` (agent station BE-5): the campaign's shared queue, one reading for every available
      // agent, each sent its `queue` frame on a change. Told, never decided on: who is dialled is
      // the claim's, exactly as before, so the tick goes on to the account reads and the claim
      // without waiting for the probe (a cold cache or a forced tick reads in the background).
      this.startPoolQueueFrames(campaign, candidates, round.fresh);
    }

    // Both account reads are per ROUND, not per tick (`pacing/round.ts`): the limit
    // through the engine's invalidated cache, the live calls read once per account
    // per round and never carried into the next.
    if (heldForPooled > 0) {
      // Longest idle first is kept for the new dials; the most recently freed wait for the pooled
      // answers (the pick then takes the longest waiting of those still `available`).
      pickable = pickable.slice(0, Math.max(0, pickable.length - heldForPooled));
      if (pickable.length === 0) return { toDial: 0, candidates: [], idle: 'strategy_held' };
    }
    const accountKey = accountKeyOf(campaign.tenant_id, campaign.account_id);
    const accountLimit = await round.limit(accountKey, () => this.loadAccountLimit(campaign, round));
    // The WHOLE ACCOUNT's live calls: every campaign's attempts plus the soft
    // phone's live manual calls (docs/softphone.md §4.1). `accountLimit` is the
    // account's ceiling, and a manual call holds a carrier slot like any attempt
    // while belonging to no campaign, so no per-campaign count can see it.
    //
    // PLUS the pending-dial ledger ({@link pendingDials}; the `pacing/round.ts` header),
    // snapshotted synchronously BEFORE the query is issued (an async function runs to its
    // first `await` at once). That order errs only one way: a row inserted between the two
    // snapshots is counted twice (a one-round under-dial of one), where the reverse order
    // could miss a row entirely and grant its slot again.
    //
    // NOT the concurrency guard's Redis count, although it caps the same thing: the
    // guard counts a call from bridge admission to its release, this counts an
    // attempt from its insert (before admission) to `ended`, and the guard also
    // holds calls the dialer never made (another product's browser dial on the
    // account). The database count is the conservative one for pacing.
    const occupied = await round.liveCalls(accountKey, async () => {
      const pending = this.pendingOf(accountKey); // BEFORE the query: see above
      const live = await agencyAttemptRepository.countLiveForAccount(campaign.tenant_id, campaign.account_id);
      return live + pending;
    });

    // ── The other scopes the dial is admitted against (PL14, CR13) ──────────────
    // The account's share of the campaign's carrier when the account's concurrency is split by
    // carrier, and the carrier account's own cap: admission takes them with the account's in
    // one transaction, so a dial past either is refused at the bridge, an attempt row and a
    // popup per refusal. `pacing/dial-scopes.ts`. A scope that cannot be read leaves no room
    // (admission refuses a capped call it cannot check): 0 dials for this campaign this tick.
    const scopes = await this.dialScopes(campaign, round, trunk);
    if (scopes === null) {
      return { toDial: 0, candidates: [], accountLimit, occupied, idle: 'no_slots', scopeBound: { credentialId: null } };
    }
    const scopeRoomNow = tightestRoom(scopes.rooms);
    if (scopeRoomNow <= 0) {
      // Full: out of the split (`runTick` withdraws it), so its share goes to the others (MC1).
      return {
        toDial: 0, candidates: [], accountLimit, occupied, idle: 'no_slots',
        scopeBound: { credentialId: scopes.fullCredentialId },
      };
    }

    /**
     * **The two limits constrain different things, and subtracting one from the
     * other counts every busy agent twice.**
     *
     * `candidates` is already only the *idle* agents — a busy one failed the
     * `state === 'available'` test above and is not in the list. `occupied` is
     * every non-terminal attempt on the campaign, which is those same busy
     * agents' calls. So `min(accountLimit, candidates.length) - occupied` would
     * remove each busy agent once by omission and again by subtraction, and dial
     * `idle − busy` instead of `idle`.
     *
     * With two agents and one on a call that is `1 − 1 = 0` **for every value of
     * `accountLimit`**, so the campaign could only ever dial when every agent was
     * simultaneously idle: an agent going available while a colleague's call rang
     * would wait, undialled, until both were idle.
     *
     * The correct reading is that they bound different quantities:
     *   • `accountLimit` caps **total concurrency**, so `occupied` counts against
     *     it — which is why `countLiveForAccount` includes bridged
     *     attempts (see the note on `tickOnce`).
     *   • `candidates.length` caps **new dials**, because only an idle agent can
     *     take one. Attempts already in flight have their agent and must not be
     *     charged against this half.
     */
    // ── The campaign's demand: its pacing strategy's (docs/predictive.md §4) ─────────
    // The strategy says how many dials the campaign would like; everything below bounds it
    // exactly as before. Power (every campaign not ringing first, `pacing/pacing-strategy.ts`) asks one
    // per pickable agent, so its demand is `pickable.length` as it always was. The demand is
    // also clamped to `pickable.length`: the dial reserves one of `pickable` per call, so it
    // could not place more. Ring-first dialling (predictive, phase 2) lifts that clamp, with
    // the ringing and waiting counts power ignores.
    // A ring-first tick (predictive, stage 5) asks `PredictivePacing` at the brake's ratio (PR14:
    // the ratio alone, never the soon-free forecast), with what is ringing; a customer who answered
    // with nobody free is not queued (the no-agent action runs at once), so none waits here.
    const asked = ring
      ? new PredictivePacing(ring.ratio).demand({ idleAgents: pickable.length, ringing: ring.ringing, waiting: 0 })
      : this.strategyFor(campaign).demand({ idleAgents: pickable.length });
    if (!(asked > 0)) {
      // Agents pickable (`pickable` is never empty here) and the strategy chose not to dial:
      // its own hold, not an empty roster (`no_contacts`). Out of the split like an empty roster
      // (`runTick` withdraws it), so its share goes to the account's other campaigns (MC1): it
      // asked for none. Power asks one per pickable agent, so it never comes here.
      if (!round.contended(accountKey)) this.demandCap.delete(campaign.id);
      return { toDial: 0, candidates: [], accountLimit, occupied, idle: 'strategy_held' };
    }
    // ── The account's split (decisions MC1, MC2) ──────────────────────────────
    // `MAX(0, MIN(limit − occupied, demand))` for a campaign alone on its account this round
    // (`loneCampaignDials`), with no further statement: for power `MAX(0, MIN(limit − occupied,
    // idle))`, exactly as before. With two or more of the account's
    // campaigns in the round, the round splits the headroom: each slot to the campaign with
    // the fewest live calls that can use one (`pacing/round.ts`). Each then states:
    //   • its own live attempts (one grouped read per account per round), and
    //   • its demand, bounded in `pool` mode by the contacts actually dialable now, so a
    //     campaign with agents but nothing due does not hold slots another could use. An
    //     owner-mode campaign's `pickable` is already its agents with work due (CA3).
    //     Both can still promise more than the claim finds, so the demand is also capped
    //     by what its last contended claim fell short by ({@link demandCap}, MC5).
    const contended = round.contended(accountKey);
    // PR4's upper clamp (`pickable.length`) holds on the power path, where each dial reserves one
    // of `pickable`; ring-first reserves nobody at the dial, so the clamp is lifted there alone.
    // Some carriers take a batch slowly, and take small ones (GS9).
    let demand = ring ? Math.max(0, Math.min(asked, carrierRingFirstBatchMax(campaign.telephony_provider))) : Math.max(0, Math.min(asked, pickable.length));
    let ownLive: number | null = null;
    if (!contended) {
      // Uncontended: nobody to hold back, so no cap (and none carried into a later contention).
      this.demandCap.delete(campaign.id);
    } else {
      const cap = this.demandCap.get(campaign.id);
      if (cap !== undefined) demand = Math.min(demand, cap);
      const [byCampaign, dialable] = await Promise.all([
        round.liveByCampaign(accountKey, () =>
          agencyAttemptRepository.countLiveByCampaignForAccount(campaign.tenant_id, campaign.account_id)),
        mode ? Promise.resolve(demand) : agencyContactRepository.countDialable(campaign.id, demand),
      ]);
      ownLive = byCampaign.get(campaign.id) ?? 0;
      demand = Math.min(demand, dialable);
    }
    if (demand === 0) {
      // Agents ready and nothing to dial: `runTick` withdraws it from the split at once.
      return { toDial: 0, candidates: [], accountLimit, occupied, idle: 'no_contacts' };
    }
    // Never ask for more than its scopes leave now; the split bounds the grant by them again,
    // at the instant it is made, shared with every other claim on the same scope.
    demand = Math.min(demand, scopeRoomNow);
    const share = await round.submit(accountKey, campaign.id, {
      demand, ownLive, limit: accountLimit, live: occupied,
      ...(scopes.rooms.length > 0 ? { scopes: scopes.rooms } : {}),
      // Into the pending-dial ledger and the scope ledger at the instant the split decides
      // the grant, synchronously (the `pacing/round.ts` header: every later read of the account,
      // and every other split of a shared scope, must see it).
      onGrant: (n) => this.holdDials(hold, accountKey, n, scopes.keys),
    });
    const toDial = share.grant;
    // What the split held back while the account had room (0 for a lone campaign). The
    // round's headroom is this same `MAX(0, limit − live)`: every report of the round passes
    // the same memoised pair.
    const withheld = Math.min(demand, Math.max(0, accountLimit - occupied)) - toDial;
    if (withheld > 0) {
      safeEmit('agency-pacing-share', () => agencyPacingShareWithheldTotal.inc({ campaign_id: campaign.id }, withheld));
    }
    // Contended (it read its own live calls): its slot series (MC7). `runTick` clears it otherwise.
    if (ownLive !== null) this.recordSlots(campaign.id, ownLive, toDial);
    return {
      toDial, candidates: pickable, accountLimit, occupied,
      ...(ring ? { ring } : {}),
      ...(toDial === 0 ? { idle: 'no_slots' as const } : {}),
      // A report into a CLOSED split got 0 whatever was left: held back by the share, so not
      // quiescent, and it takes part in the next split.
      ...(withheld > 0 || share.closed ? { shareHeld: true } : {}),
      ...(contended ? { contended: true } : {}),
    };
  }

  // ─── Predictive: the path, the brake's inputs, the surplus (docs/predictive.md stage 5) ──

  /**
   * A predictive campaign's tick, before its demand: null for the power path (every power
   * campaign, and a predictive one that cannot ring first now), else what the ring-first demand
   * reads. On the way it tells the brake what the tick saw ({@link PredictivePacingState.observe})
   * and applies the surplus rule (`surplusToCancel`).
   *
   * - **The path** (`predictive/runtime-conditions.ts`): 1:1 by the power path when the flag is off,
   *   media workers run, the carrier cannot cancel a ringing call, or fewer agents than the minimum
   *   are on the campaign (PD9, PD10); never paused, refused or changed for it. A campaign that
   *   started predictive and can no longer ring first takes the power path on this tick; while its
   *   pooled calls still ring, what rings above `FLOOR(1 × (free + 1))` is cancelled where the
   *   carrier can, and the tick holds one free agent back for each that still rings (PR31).
   * - **Agents** (PD9): this process's sessions of the campaign whose Redis state is `available`,
   *   `reserved`, `on_call` or `wrapup`. Under PD5 every session is this process's.
   * - **Free agents**: `available` (`candidates`, already longest idle first), after the inbound
   *   hold-back (IQ2), as the pick at the answer sees them.
   * - **A state read that failed as a whole** (`batchReadFailed`): nothing is told and nothing
   *   decided; the tick finds no agent and dials nothing, as power does.
   * - **Owner-mode** (`strict` / `preferred`) cannot be predictive (PD4, 0096's CHECK): were one
   *   to reach here it dials by power, the agent reserved for the owner's contact.
   */
  private async ringFirstContext(
    campaign: AgencyCampaignRecord,
    local: readonly string[],
    states: ReadonlyArray<AgentLiveState | null>,
    candidates: readonly AgentCandidate[],
    held: boolean,
  ): Promise<RingFirst | null> {
    if (!this.pooled || !this.predictive || campaign.dialling_mode !== 'predictive') return null;
    if (campaign.status !== 'running' || this.drainOnly.has(campaign.id)) return null;
    if (batchReadFailed(states)) return null;
    // The flag read is this function's only await, and it comes before the guard: a tick that
    // started before the lead was given up (or a stop) must not bring the campaign's brake and
    // candidates back after `relinquish` forgot them, and nothing below the guard yields
    // (final review; review A, round 2).
    // SEC18: the tenant's maximum pause limit, read beside the flag (still before the guard).
    const [predictiveEnabled, tenantMaxAbandonmentPct] = await Promise.all([
      this.predictiveEnabled(campaign),
      this.tenantMaxAbandonmentPct(campaign),
    ]);
    if (!this.mayDial(campaign.id)) return null;
    this.predictive.track(campaign, tenantMaxAbandonmentPct);
    const agents = states.reduce((n, live) => n + (countsTowardMinimum(live?.state) ? 1 : 0), 0);
    const oneToOne = predictiveOneToOneReason({
      campaign,
      predictiveEnabled,
      mediaWorkers: this.mediaWorkers,
      agentsOnCampaign: agents,
    });
    // The free agents as the answer's pick sees them: longest idle first, less the inbound hold-back.
    const accountKey = accountKeyOf(campaign.tenant_id, campaign.account_id);
    const free = holdBackForInbound(
      candidates, this.inboundHolds.get(accountKey), campaign.id, this.now(),
      (sessionId) => this.holdableForInbound(sessionId)).length;
    // With every caller ID at rest nobody is dialled, so agents standing free say nothing: the
    // brake may fall meanwhile, never climb (GS9).
    this.predictive.observe(campaign.id, { oneToOne, freeAgents: held ? 0 : free, agents });
    // Kept on every path: pooled calls placed before a fall back to 1:1 still ring, and their
    // answers pick from these (`pooledCandidates`).
    this.pooledSessions.set(campaign.id, { local, accountKey });
    const ringing = this.pooled.ringingPooled(campaign.id);
    // 1:1 by the power path: pooled calls placed before the fall back may still ring, and what
    // rings above the free agents (with PR21's one agent of slack) is cancelled at ratio 1 where
    // the carrier can (PR31). Nothing ringing resets the surplus clock, as on the ring-first path.
    const oneToOnePath = oneToOne !== null || ownerModeOf(campaign) !== null;
    const ratio = oneToOnePath ? 1 : this.predictive.ratio(campaign.id, agents);
    // Dials still being placed count as ringing but cannot be hung up yet: the rule cancels at
    // most the placed ones and keeps its clock for the rest (PR21). Nothing ringing, nothing to
    // count: the second scan of the live calls is skipped.
    const cancel = this.predictive.surplus(campaign.id, {
      ringing, cancellable: ringing > 0 ? this.pooled.cancellablePooled(campaign.id) : 0, ratio, freeAgents: free,
      // Never on a campaign that detects machines: a dial it reads as ringing may be answered (PR21 as amended for PR44).
      cancelsRinging: campaignMaySurplusCancel(campaign),
    });
    if (cancel > 0) this.startSurplusCancel(campaign, cancel);
    return oneToOnePath ? null : { ratio, ringing, freeAgents: free };
  }

  /**
   * Hang up `n` of the campaign's ringing pooled calls (the dialler picks the most recently placed),
   * in the background: the tick goes on to its demand, which counts them as still ringing until
   * the dialler stops counting them (so it dials none in their place meanwhile). Counted
   * `cancelled` by the hangups the dialler says it sent. `halt()` waits for it, bounded.
   */
  private startSurplusCancel(campaign: AgencyCampaignRecord, n: number): void {
    const pooled = this.pooled;
    if (!pooled) return;
    void this.inFlightCancels.track((async () => {
      try {
        // Counted `cancelled` by the dialer, where each hangup is sent: not here too.
        const sent = await pooled.cancelRingingPooled(campaign.id, n);
        log.info({ campaignId: campaign.id, asked: n, sent }, 'Cancelled surplus ringing calls — the brake allows fewer now');
      } catch (err) {
        log.warn({ err, campaignId: campaign.id, asked: n }, 'Could not cancel surplus ringing calls — they ring on');
      }
    })());
  }

  /**
   * `agency_predictive_enabled` for the campaign's tenant and account (PD10), from the reading the
   * supervise pass keeps fresh; read here only when that is older than {@link PREDICTIVE_FLAG_TTL_MS}.
   */
  private predictiveEnabled(campaign: AgencyCampaignRecord): Promise<boolean> {
    return this.predictiveFlags.getOrLoad(campaign.id, async () => {
      // Fails closed (off: 1:1), as the flag service's own default.
      try {
        return await predictiveFlagOn({ tenantId: campaign.tenant_id, accountId: campaign.account_id });
      } catch (err) {
        log.warn({ err, campaignId: campaign.id }, 'Could not read the predictive flag — dialling 1:1 until it can');
        return false;
      }
    });
  }

  /**
   * The campaign is no longer dialled predictively here: its brake and flag reading go. Its
   * candidates for the answer's pick stay until the lead is given up ({@link relinquish}): a pooled
   * call still ringing on a campaign just paused is answered like any other.
   */
  private forgetPredictive(campaignId: string): void {
    this.predictive?.forget(campaignId);
    this.predictiveFlags.invalidate(campaignId);
  }

  // ─── The pending-dial ledger ({@link pendingDials}) ──────────────────────

  /**
   * Put a grant of `n` dials into the ledger under `hold`, and charge it to each of
   * `scopeKeys` (the scope ledger). Called by the split at the instant it decides the grant.
   */
  private holdDials(hold: DialHold, accountKey: string, n: number, scopeKeys: readonly string[] = []): void {
    if (n <= 0) return;
    hold.accountKey = accountKey;
    hold.remaining += n;
    hold.touchedAt = this.now();
    let set = this.pendingDials.get(accountKey);
    if (!set) {
      set = new Set();
      this.pendingDials.set(accountKey, set);
    }
    set.add(hold);
    if (scopeKeys.length === 0) return;
    hold.scopeKeys = scopeKeys;
    for (const key of scopeKeys) {
      this.scopeGranted.set(key, (this.scopeGranted.get(key) ?? 0) + n);
      let holds = this.scopeHolds.get(key);
      if (!holds) {
        holds = new Set();
        this.scopeHolds.set(key, holds);
      }
      holds.add(hold);
    }
  }

  /**
   * One attempt row was inserted: from now on the live count has it, so the account ledger does
   * not. The scope ledger keeps it until its dispatch settles ({@link settleDial}): the guards'
   * counters take it only at admission.
   */
  private spendDial(hold: DialHold): void {
    if (hold.scopeKeys.length > 0) hold.dispatching++;
    this.trimDials(hold, hold.remaining - 1);
    hold.touchedAt = this.now();
    // Progress again: a later stall of this same hold is warned about too.
    hold.staleWarned = false;
  }

  /** An inserted attempt's dispatch is over: admitted (now in its scopes' counters) or not placed. */
  private settleDial(hold: DialHold): void {
    if (hold.dispatching === 0) return;
    hold.dispatching--;
    hold.touchedAt = this.now();
    this.dropSettledScopes(hold);
  }

  /** The tick will insert at most `atMost` more attempts: release the rest of its hold now. */
  private trimDials(hold: DialHold, atMost: number): void {
    const keep = Math.max(0, Math.min(hold.remaining, atMost));
    if (hold.accountKey === null || keep === hold.remaining) return;
    hold.remaining = keep;
    this.dropSettledScopes(hold);
    if (keep > 0) return;
    const set = this.pendingDials.get(hold.accountKey);
    set?.delete(hold);
    if (set?.size === 0) this.pendingDials.delete(hold.accountKey);
  }

  /** A hold with nothing unsettled leaves every scope's ledger. */
  private dropSettledScopes(hold: DialHold): void {
    if (hold.remaining + hold.dispatching > 0) return;
    for (const key of hold.scopeKeys) {
      const holds = this.scopeHolds.get(key);
      holds?.delete(hold);
      if (holds?.size === 0) this.scopeHolds.delete(key);
    }
  }

  /** The tick is over: whatever it holds leaves the ledgers. */
  private releaseDials(hold: DialHold): void {
    hold.dispatching = 0;
    this.trimDials(hold, 0);
    this.dropSettledScopes(hold);
  }

  /**
   * A scope's unsettled grants as its reading snapshots them: every hold's
   * `remaining + dispatching`, except a hold with no progress for
   * {@link PACING_DIAL_HOLD_MAX_MS} (the account ledger's rule, and its warning). Synchronous.
   */
  private scopePendingOf(key: string): number {
    const holds = this.scopeHolds.get(key);
    if (!holds) return 0;
    const now = this.now();
    let n = 0;
    for (const hold of holds) {
      if (now - hold.touchedAt < PACING_DIAL_HOLD_MAX_MS) n += hold.remaining + hold.dispatching;
    }
    return n;
  }

  /**
   * The account's pending dials as the live read adds them: every hold's `remaining`, except
   * a hold with no progress for {@link PACING_DIAL_HOLD_MAX_MS} (a tick hung in `dialUpTo`),
   * which is left out and warned about once. Synchronous: the caller reads it before issuing
   * the live-count query.
   */
  private pendingOf(accountKey: string): number {
    const set = this.pendingDials.get(accountKey);
    if (!set) return 0;
    const now = this.now();
    let n = 0;
    for (const hold of set) {
      if (now - hold.touchedAt < PACING_DIAL_HOLD_MAX_MS) {
        n += hold.remaining;
        continue;
      }
      if (!hold.staleWarned) {
        hold.staleWarned = true;
        log.warn(
          { accountKey, held: hold.remaining, idleMs: now - hold.touchedAt },
          'A pacing tick has held granted dials with no progress past the bound — no longer counting them against the account',
        );
      }
    }
    return n;
  }

  /**
   * The claim-shortfall cap after a contended tick's claim ({@link demandCap}, MC5): `c`
   * pairs claimed against a grant of `g`.
   */
  private noteClaim(campaignId: string, claimed: number, granted: number): void {
    if (claimed < granted) this.demandCap.set(campaignId, Math.max(1, claimed));
    else this.demandCap.delete(campaignId);
  }

  /**
   * The campaign's slot gauges (MC7). A series exists only while the campaign's latest plan
   * was contended and reached the split: set there (`planTick`), cleared by `runTick` after
   * any other plan and after a tick that did not plan, and by `relinquish`. Both are map
   * writes that cannot throw, so no `safeEmit`.
   */
  private recordSlots(campaignId: string, ownLive: number, granted: number): void {
    setAgencyCampaignSlots(campaignId, ownLive, ownLive + granted);
  }

  /** Drop the campaign's slot series (a map delete; a no-op when it has none). */
  private clearSlots(campaignId: string): void {
    clearAgencyCampaignSlots(campaignId);
  }

  /**
   * The available agents worth reserving on an owner-mode campaign, in fairness order: those
   * with an own contact due, and (`preferred`) as many of the rest as the pool has due
   * contacts, longest idle first. That choice is the readings' own (`state.due`,
   * `readAgentQueues`), so each candidate's `queue` frame, sent on a change from the same read,
   * says due exactly when this tick reserves them.
   * `openPendingSeen`: a reading carried a `next_due_at` (an open contact existed at the probe).
   */
  private async agentsWithWorkDue(
    campaign: AgencyCampaignRecord,
    mode: AgencyOwnerClaimMode,
    candidates: AgentCandidate[],
  ): Promise<{ picked: AgentCandidate[]; openPendingSeen: boolean }> {
    // One live session per agent across tenants (`uq_agency_agent_live_agent`, OS1) makes this a 1:1 map;
    // a repeat, or a row with no agent, is dropped rather than paired by guesswork.
    const seen = new Set<string>();
    const agents = candidates.filter((c) => {
      if (!c.agentUserId || seen.has(c.agentUserId)) return false;
      seen.add(c.agentUserId);
      return true;
    });
    if (agents.length === 0) return { picked: [], openPendingSeen: false };
    const { agents: readings } = await readAgentQueues(
      campaign, mode, agents.map((c) => c.agentUserId), new Date(), agents.length,
    );
    this.sendQueueFrames(campaign.id, agents, readings);
    const out = agents.filter((c) => readings.get(c.agentUserId)?.state.due === true);
    let openPendingSeen = false;
    for (const reading of readings.values()) if (reading.state.next_due_at !== null) openPendingSeen = true;
    return { picked: out, openPendingSeen };
  }

  /**
   * A `pool` campaign's `queue` frames (agent station BE-5): the campaign's shared state
   * (`readPoolQueueState`, through {@link poolQueueCache}: one probe per campaign per TTL, never
   * one per agent), sent to each available agent whose station declared `queue_pool` (AS18) when it
   * differs from the last they were sent. Synchronous: a cached state is sent at once; otherwise
   * the probe runs in the BACKGROUND ({@link readAndSendPoolQueue}, tracked in
   * {@link inFlightPoolQueueReads}), at most one per campaign at a time, and the tick goes on to
   * its claim without it. A tick that finds a read already out sends nothing: that read tells the
   * agents it was started for and fills the cache the next tick sends from. Never throws.
   */
  private startPoolQueueFrames(
    campaign: AgencyCampaignRecord,
    agents: readonly AgentCandidate[],
    fresh: boolean,
  ): void {
    // AS18: only the stations that declared `queue_pool`; a build before the redesign words queue
    // state for an owner's own contacts, so it is sent none on a `pool` campaign, as before BE-5.
    // With none of them, nothing is read either.
    const declared = agents.filter((a) => this.stations.get(a.sessionId)?.caps.has(AGENCY_STATION_QUEUE_POOL_CAPABILITY) === true);
    if (declared.length === 0) return;
    const cached = fresh ? undefined : this.poolQueueCache.get(campaign.id);
    if (cached) {
      this.sendPoolQueueState(campaign.id, declared, cached);
      return;
    }
    if (!this.mayDial(campaign.id) || this.poolQueueReading.has(campaign.id)) return;
    this.poolQueueReading.add(campaign.id);
    void this.inFlightPoolQueueReads.track(this.readAndSendPoolQueue(campaign, declared));
  }

  /**
   * One background pool queue read ({@link startPoolQueueFrames}): cached (generation permitting),
   * then sent to `declared`. Best effort: a failed read sends nothing and warns; a campaign given
   * up, or an engine stopping, while the read was out tells no one. Never rejects.
   */
  private async readAndSendPoolQueue(campaign: AgencyCampaignRecord, declared: readonly AgentCandidate[]): Promise<void> {
    const generation = this.poolQueueCache.generation(campaign.id);
    let state: AgencyQueueState;
    try {
      state = await readPoolQueueState(campaign, new Date(this.now()));
    } catch (err) {
      log.warn({ err, campaignId: campaign.id }, 'Could not read a pool campaign\'s queue — sending no queue frame this tick');
      return;
    } finally {
      this.poolQueueReading.delete(campaign.id);
    }
    this.poolQueueCache.setIf(campaign.id, generation, state);
    if (!this.mayDial(campaign.id)) return;
    this.sendPoolQueueState(campaign.id, declared, state);
  }

  private sendPoolQueueState(campaignId: string, declared: readonly AgentCandidate[], state: AgencyQueueState): void {
    const reading: AgentQueueReading = { ownDue: false, state };
    this.sendQueueFrames(campaignId, declared, new Map(declared.map((a) => [a.agentUserId, reading])));
  }

  /** Send each agent's `queue` frame when it differs from the last one they were sent. */
  private sendQueueFrames(
    campaignId: string,
    agents: readonly AgentCandidate[],
    readings: ReadonlyMap<string, AgentQueueReading>,
  ): void {
    let sent = this.queueSent.get(campaignId);
    if (!sent) {
      sent = new Map();
      this.queueSent.set(campaignId, sent);
    }
    for (const agent of agents) {
      const reading = readings.get(agent.agentUserId);
      if (!reading) continue;
      const key = queueStateKey(reading.state);
      if (sent.get(agent.sessionId) === key) continue;
      const frame: AgencyStationQueueFrame = { event: 'queue', campaign_id: campaignId, ...reading.state };
      let delivered = false;
      try {
        delivered = this.stations.send(agent.sessionId, frame);
      } catch (err) {
        log.warn({ err, campaignId, sessionId: agent.sessionId }, 'Could not send a queue frame');
      }
      // Not remembered when it did not reach a station, so the next tick tries again.
      if (delivered) sent.set(agent.sessionId, key);
    }
  }

  /** Drop the `queue` frame memory of sessions no longer live; `live` null drops the campaign's. */
  private pruneQueueSent(campaignId: string, live: readonly string[] | null): void {
    const sent = this.queueSent.get(campaignId);
    if (!sent) return;
    if (live === null) {
      this.queueSent.delete(campaignId);
      return;
    }
    const keep = new Set(live);
    for (const sessionId of sent.keys()) if (!keep.has(sessionId)) sent.delete(sessionId);
  }

  /**
   * A failed dedicated caller-ID read: logged at once the first time for the campaign, then at
   * most once per {@link DEDICATION_READ_FAILURE_LOG_MS} while it keeps failing, with how many
   * reads failed since the last log. Logging only, and synchronous: the tick has reserved and
   * claimed nothing, so there is no unwind for the log to wait on.
   */
  private noteDedicationReadFailed(campaign: AgencyCampaignRecord, err: unknown): void {
    const now = this.now();
    const failing = this.dedicationReadFailing.get(campaign.id);
    if (failing && now - failing.loggedAt < DEDICATION_READ_FAILURE_LOG_MS) {
      failing.unlogged += 1;
      failing.total += 1;
      return;
    }
    const suppressed = failing?.unlogged ?? 0;
    const total = (failing?.total ?? 0) + 1;
    this.dedicationReadFailing.set(campaign.id, { loggedAt: now, unlogged: 0, total });
    log.error(
      { err, campaignId: campaign.id, tenantId: campaign.tenant_id, failedReads: total, unloggedSinceLast: suppressed },
      failing
        ? 'Still cannot read the campaign\'s dedicated caller IDs — dialling nothing until they can be read'
        : 'Could not read the campaign\'s dedicated caller IDs — dialling nothing until they can be read',
    );
  }

  /** A successful dedicated caller-ID read: the end of a failing run, logged once. */
  private noteDedicationReadOk(campaign: AgencyCampaignRecord): void {
    const failing = this.dedicationReadFailing.get(campaign.id);
    if (!failing) return;
    this.dedicationReadFailing.delete(campaign.id);
    log.info(
      { campaignId: campaign.id, tenantId: campaign.tenant_id, failedReads: failing.total },
      'The campaign\'s dedicated caller IDs can be read again — dialling resumes',
    );
  }

  /**
   * Start the owner sweeps (`pacing/callback-fallback.ts`): the unstaffed-owner return (CA6,
   * with `on_unstaff = 'return_to_pool'`) and the callback grace/fallback (CA5, with
   * `callback_fallback = 'pool'`), at most every {@link CALLBACK_FALLBACK_SWEEP_MS} per
   * campaign, in the BACKGROUND: each moves up to 1000 rows, and the tick that starts them goes
   * on to plan and dial without waiting. At most one run per campaign at a time
   * (`sweeping`), none once leadership is given up or the engine is stopping, and `halt()`
   * waits for a run in flight (`inFlightSweeps`). Never throws.
   */
  private maybeStartOwnerSweeps(campaign: AgencyCampaignRecord): void {
    if (!this.mayDial(campaign.id) || this.sweeping.has(campaign.id)) return;
    const due = OWNER_SWEEPS.filter((sweep) => sweep.applies(campaign));
    if (due.length === 0) return;
    const now = this.now();
    const last = this.fallbackSweptAt.get(campaign.id);
    if (last !== undefined && now - last < CALLBACK_FALLBACK_SWEEP_MS) return;
    this.fallbackSweptAt.set(campaign.id, now);
    this.sweeping.add(campaign.id);
    void this.inFlightSweeps.track(this.runOwnerSweeps(campaign, due));
  }

  /**
   * One background run of the owner sweeps, serial, in {@link OWNER_SWEEPS} order. A move wakes
   * the campaign (and any other replica's view of it) as new contacts would. A failure is logged
   * and does not skip the other sweep; a sweep is not started once this engine no longer leads
   * the campaign (the sweeps are the leader's work). Never rejects.
   */
  private async runOwnerSweeps(campaign: AgencyCampaignRecord, sweeps: readonly (typeof OWNER_SWEEPS)[number][]): Promise<void> {
    let moved = 0;
    try {
      for (const sweep of sweeps) {
        if (!this.mayDial(campaign.id)) break;
        try {
          moved += await sweep.run(campaign);
        } catch (err) {
          log.error({ err, campaignId: campaign.id }, sweep.failure);
        }
      }
      if (moved > 0) publishPacingInvalidation({ type: 'contacts_changed', campaignId: campaign.id });
    } finally {
      this.sweeping.delete(campaign.id);
    }
  }

  /**
   * The dial scopes beyond the account cap that this campaign's dials are admitted against
   * (`pacing/dial-scopes.ts`), each with its room as a live function of the scope ledger, and
   * their ledger keys; null when one of them cannot be read (the tick then plans 0: admission
   * refuses a capped call it cannot check). `fullCredentialId` names the carrier account when
   * its cap is the scope with no room left.
   *
   *  - The account's share of the campaign's carrier, when the account is in
   *    `provider_breakdown` (PL14). No share (no row, or 0) is no room: admission answers
   *    `provider_unallocated`.
   *  - The carrier account's own cap, when the campaign dials on one that has a cap (CR13).
   *  - The lines of the one SIP trunk its numbers are on ({@link onTrunksWithRoom}).
   *
   * Limits through the engine's invalidated caches (read through on a forced round); each
   * scope's live count once per round, however many campaigns of however many accounts dial
   * on it. A legacy account's campaign on the service's account costs one cached read.
   */
  private async dialScopes(
    campaign: AgencyCampaignRecord,
    round: PacingRound,
    trunk: ScopeReading | null,
  ): Promise<{ rooms: ScopeRoom[]; keys: string[]; fullCredentialId: string | null } | null> {
    const { tenant_id: tenantId, account_id: accountId } = campaign;
    const accountKey = accountKeyOf(tenantId, accountId);
    const provider = (campaign.telephony_provider ?? AGENCY_CAMPAIGN_COLUMN_DEFAULTS.telephony_provider).toLowerCase();
    const credentialId = campaign.telephony_credential_id ?? null;
    const readings: ScopeReading[] = trunk ? [trunk] : [];
    try {
      const shares = await round.scopeRead(`shares:${accountKey}`, () => this.carrierShareCache.getOrLoad(
        accountKey, () => this.scopeSource.carrierShares(tenantId, accountId), { fresh: round.fresh }));
      if (shares.breakdown) {
        const key = carrierShareScopeKey(accountKey, provider);
        const limit = Math.max(0, Math.floor(shares.shares.get(provider) ?? 0));
        readings.push(await round.scopeRead(`live:${key}`, () => this.readScope(key, 'carrier_share', limit,
          // No share: no room, and nothing to count.
          limit === 0 ? async () => 0 : () => this.scopeSource.carrierShareLive(tenantId, accountId, provider))));
      }
      if (credentialId) {
        const cap = await round.scopeRead(`cap:${credentialId}`, () => this.credentialCapCache.getOrLoad(
          credentialId, () => this.scopeSource.credentialCap(credentialId), { fresh: round.fresh }));
        if (cap !== null) {
          const key = credentialScopeKey(credentialId);
          readings.push(await round.scopeRead(`live:${key}`, () => this.readScope(key, 'carrier_account', cap,
            () => this.scopeSource.credentialLive(credentialId))));
        }
      }
    } catch (err) {
      this.noteScopeReadFailed(campaign, err);
      return null;
    }
    this.scopeReadFailing.delete(campaign.id);
    const rooms = readings.map((reading): ScopeRoom => ({
      key: reading.key,
      room: () => scopeRoom(reading, this.scopeGranted.get(reading.key) ?? 0),
    }));
    const full = readings.find((r) => r.kind === 'carrier_account' && scopeRoom(r, this.scopeGranted.get(r.key) ?? 0) === 0);
    return { rooms, keys: readings.map((r) => r.key), fullCredentialId: full && credentialId ? credentialId : null };
  }

  /**
   * `pool` less the numbers whose SIP trunk has no line free (docs/gossip.md §5), and the trunk's
   * reading when all that are left are on one: what its dials are then planned within. Over several
   * trunks the numbers take turns, so no one trunk bounds the campaign; a trunk that fills up in
   * the batch refuses the dial, and its numbers rest.
   */
  private async onTrunksWithRoom(
    pool: readonly string[],
    round: PacingRound,
  ): Promise<{ pool: readonly string[]; trunk: ScopeReading | null }> {
    const { trunkLines, trunkLive } = this.scopeSource;
    if (!trunkLines || !trunkLive) return { pool, trunk: null };
    const lines = await trunkLines(pool);
    const readings = await Promise.all(lines.map(({ trunkId, limit }) => {
      const key = trunkScopeKey(trunkId);
      return round.scopeRead(`live:${key}`, () => this.readScope(key, 'trunk', limit, () => trunkLive(trunkId)));
    }));
    const full = new Set<string>();
    const free: ScopeReading[] = [];
    readings.forEach((reading, i) => {
      if (scopeRoom(reading, this.scopeGranted.get(reading.key) ?? 0) > 0) free.push(reading);
      else for (const id of lines[i]!.callerIds) full.add(id);
    });
    return { pool: pool.filter((id) => !full.has(id)), trunk: free.length === 1 ? free[0]! : null };
  }

  /**
   * One scope's reading: the ledger snapshotted synchronously BEFORE the live read is issued
   * (an async function runs to its first `await` at once), then the guard's counter. Throws
   * when the counter cannot be read.
   */
  private async readScope(
    key: string,
    kind: ScopeReading['kind'],
    limit: number,
    readLive: () => Promise<number | null>,
  ): Promise<ScopeReading> {
    const pendingAtSnapshot = this.scopePendingOf(key);
    const grantedAtSnapshot = this.scopeGranted.get(key) ?? 0;
    const live = await readLive();
    if (live === null) throw new Error(`the live count of ${kind} scope ${key} could not be read`);
    return { key, kind, limit, live, pendingAtSnapshot, grantedAtSnapshot };
  }

  /** A campaign's dial scopes could not be read: logged at once, then at most once a minute while it lasts. */
  private noteScopeReadFailed(campaign: AgencyCampaignRecord, err: unknown): void {
    const now = this.now();
    const last = this.scopeReadFailing.get(campaign.id);
    if (last !== undefined && now - last < DEDICATION_READ_FAILURE_LOG_MS) return;
    this.scopeReadFailing.set(campaign.id, now);
    log.warn(
      { err, campaignId: campaign.id, tenantId: campaign.tenant_id },
      'Pacing could not read a carrier share or carrier account cap — dialling nothing for the campaign until it can',
    );
  }

  /** `max_concurrent_calls`: cached between scheduled rounds, read through on a forced one. */
  private loadAccountLimit(campaign: AgencyCampaignRecord, round: PacingRound): Promise<number> {
    return this.limitCache.getOrLoad(
      accountKeyOf(campaign.tenant_id, campaign.account_id),
      () => accountSettingsRepository.getMaxConcurrentCalls(campaign.tenant_id, campaign.account_id),
      { fresh: round.fresh },
    );
  }

  /**
   * Reserve → claim → create attempt → dispatch.
   *
   * **Agents are reserved BEFORE any contact is claimed**, so that "a lost CAS
   * never consumes a claimed contact". Claiming a batch of contacts and then
   * hunting for agents would let a lost CAS move a real contact into `in_flight`
   * and back out again — recoverable,
   * but it made the contact's state a function of a race it had nothing to do with,
   * and every such round trip is a window where a crash strands the row for the
   * reaper. Reserving first means a lost CAS costs one Redis call and touches
   * nothing durable.
   *
   * **The dedicated caller IDs are read before either** (step 0): a read that fails then
   * costs nothing to unwind. `fresh` (a forced tick) reads them through the cache.
   */
  private async dialUpTo(
    campaign: AgencyCampaignRecord,
    plan: TickPlan,
    hold: DialHold,
    dialPool: readonly string[],
    fresh: boolean,
  ): Promise<number> {
    // ── 0. The campaign's dedicated caller IDs (DN4): read ONCE per dialling batch, from the
    //       cache (`pacing/dedicated-caller-ids.ts`; invalidated by `dedications_changed`, so
    //       the read is a database round trip only after a PUT, a DELETE, an unstaff or the
    //       TTL), never per contact. Each contact's number is then its OWNER's dedicated one,
    //       else the rotation's: `resolveCallerId` per contact below (DN2), the rule the other
    //       dial paths apply through `DedicatedCallerIdCache.callerIdForContact`; pacing applies
    //       it itself because the batch shares one read and the round-robin offset moves.
    //       The pool it decides over is `dialPool`, the tick's DIALABLE caller IDs (PL13: on a
    //       tenant's own carrier account, only the stored numbers still active on it), so a
    //       dedicated number the account no longer has falls back to the rotation, and the
    //       rotation is that pool minus the dedicated numbers (DN2/DN3 over PL13).
    //
    //       BEFORE any agent is reserved or contact claimed: a failed read (a database blip)
    //       dials nothing, as dialling an owned contact from a rotation number would break the
    //       promise the dedication makes, and with nothing taken there is nothing to unwind. The
    //       tick records `dedications_unavailable` (not quiescent: the next tick reads again)
    //       and the throttled log ({@link noteDedicationReadFailed}) is written before return.
    const dedicated = await this.readDedicatedForTick(campaign, fresh);
    if (!dedicated) return 0;
    // ── 0b. The tenant's dialling policy (SEC10, SEC14): the ceiling and the countries the gates
    //        below hold every contact to. Also before any reservation or claim, for the same
    //        reason: a failed read dials nothing and leaves nothing to unwind.
    const policy = await this.readDiallingPolicyForTick(campaign);
    if (!policy) return 0;

    // ── 1. Reserve agents first, strictly before the dial and now also
    //       strictly before the claim. The agent is committed before the carrier
    //       is contacted, which is what makes an answered call with no agent
    //       unreachable under strict power dialing.
    const reserved: AgentCandidate[] = [];
    for (const candidate of plan.candidates) {
      if (reserved.length >= plan.toDial) break;
      // A placeholder, not a fake attempt id: there is no attempt yet, and
      // `executeDial` overwrites this with the real one. Marked so a human reading
      // the Redis hash mid-dial can tell "reserving" from a lost attempt id.
      const res = await this.agents.reserve(candidate.sessionId, RESERVING_MARKER);
      if (res === 'reserved') reserved.push(candidate);
      // `reserved` is deliberately NOT mirrored to `agency_agent_sessions`
      // and the reason is worth keeping: a mirror here is
      // write-only. Every release path below — surplus, suppress, defer, no
      // station, the duplicate-dial backstop, dispatch failure, `abortRemainder`
      // — returns the agent through `this.agents.set(...)`, i.e. Redis alone
      // (`returnReserved`; only a break queued meanwhile goes through
      // `releaseAgent`, which mirrors the `break` it applies). So
      // a reservation written here is never written back, and an idle agent on a
      // campaign with nothing dialable (all contacts in retry backoff, or DNC-
      // suppressed) would be reserved and released every 250ms tick while the
      // supervisor's breakdown showed them stuck at `reserved` indefinitely.
      //
      // Two further costs made this a clear no: `setState` restamps
      // `state_since = now()`, which is the anchor the supervisor floor's risk ordering sorts on
      // — the same fairness-ordering harm documented at `recordIdle` above — and
      // it is an awaited round trip per reserved agent per tick on the dial path.
      //
      // The state is sub-second-to-15s transient and Redis owns it. `on_call` IS
      // mirrored, because `releaseAgent` mirrors the return.
      // 'lost' ⇒ another tick took them; 'unavailable' ⇒ Redis is unhappy and we
      // must not dial on a guess. Both just move to the next candidate.
    }
    if (reserved.length === 0) {
      this.recordIdle(campaign.id, campaign.tenant_id, 'no_reservations');
      return 0;
    }

    // ── 2. Claim exactly as many contacts as we hold agents for. ────────────
    //       `pool`: the shared queue, paired by index. `strict` / `preferred`: each agent's
    //       own (or, preferred, the pool's) contact, paired by the agent it was claimed for.
    //       One claim at a time per ACCOUNT (MC4): see `withAccountClaim`.
    const mode = ownerModeOf(campaign);
    const pairs = await this.withAccountClaim(accountKeyOf(campaign.tenant_id, campaign.account_id), () => (mode
      ? this.claimForOwners(campaign, mode, reserved)
      : this.claimPool(campaign, reserved)));
    // A contended grant this claim could not fill caps the campaign's next contended
    // demand (MC5, `demandCap`).
    if (plan.contended) this.noteClaim(campaign.id, pairs.length, plan.toDial);

    // Any agent we reserved and cannot pair with a contact goes straight back to
    // the pool — the roster ran out, which is not their fault and must not cost
    // them their place in the idle queue any longer than this tick.
    const paired = new Set(pairs.map((p) => p.sessionId));
    for (const surplus of reserved) {
      if (!paired.has(surplus.sessionId)) await this.returnReserved(surplus.sessionId);
    }
    if (pairs.length === 0) {
      this.recordIdle(campaign.id, campaign.tenant_id, 'no_contacts');
      return 0;
    }
    const contacts = pairs.map((p) => p.contact);
    const sessions = pairs.map((p) => p.sessionId);
    // Who each reserved session is, for the panel's call-later tag (BE-4, `booked_by_me`).
    const agentOf = new Map(reserved.map((r) => [r.sessionId, r.agentUserId]));
    const rests = carrierHoldsBusyCallerIds(campaign.telephony_provider);
    let dialed = 0;

    for (const [index, { sessionId, contact }] of pairs.entries()) {
      // The pending-dial ledger: this tick can insert at most one attempt per pair left, so
      // a grant beyond the pairs (agents not reserved, contacts not claimed) and the slot of
      // every earlier pair that inserted nothing (suppressed, deferred, offline, refused by
      // the backstop) go back to the account now, not when the dispatches are done.
      this.trimDials(hold, pairs.length - index);

      // ── 3. The compliance gates, in the tick: after the claim
      //       and BEFORE the attempt exists. Suppressing here costs no attempt row
      //       to unwind, and a `dial` decision carries the clearance the dispatcher
      //       refuses to place a call without.
      const gate = await evaluatePreDialGates(
        { campaign, contact, now: new Date(), policy }, { dnc: this.dnc },
      );
      this.recordGate(campaign, gate);

      if (gate.action === 'halt') {
        // Campaign-wide, so the contacts claimed ALONGSIDE this one are abandoned
        // too: whatever stopped us answering for this number cannot answer for
        // them either, and dialing the rest of the batch is precisely the
        // "fail-open at volume" this gate exists to prevent.
        await this.abortRemainder(contacts.slice(index), sessions.slice(index));
        log.error(
          { campaignId: campaign.id, tenantId: campaign.tenant_id, gate: gate.gate, abandoned: contacts.length - index },
          'Agency pre-dial gate halted the tick — refusing to dial unchecked numbers',
        );
        return dialed;
      }

      if (gate.action === 'suppress') {
        // Terminal for the contact. No `bump_attempt`: no dial was placed, and
        // charging a retry for a call we declined to make would exhaust a contact
        // who was never called.
        this.logSkip(campaign, contact, gate);
        await this.returnReserved(sessionId);
        await agencyContactRepository.markState(contact.id, 'suppressed', {
          suppressed_reason: gate.suppressedReason,
        });
        continue;
      }

      if (gate.action === 'defer') {
        // The clock MUST move forward here. `deferUntil` is the next
        // window-open instant in the contact's own timezone, so the contact wakes
        // at the right local time with no scheduler — and does not spin.
        this.logSkip(campaign, contact, gate);
        await this.returnPair(sessionId, contact.id, gate.deferUntil);
        continue;
      }

      const ownerReplica = await this.stations.ownerOf(sessionId);
      if (!ownerReplica) {
        await this.returnPair(sessionId, contact.id, new Date(), 'offline');
        continue;
      }

      // A dial of this batch may have found the trunk full (docs/gossip.md §5): the rest are not
      // sent after it, one refused call after another.
      const usable = rests ? await getCallerIdHolds().withoutHeld(campaign.telephony_provider, dialPool) : dialPool;
      if (usable.length === 0) {
        await this.abortRemainder(contacts.slice(index), sessions.slice(index));
        this.recordIdle(campaign.id, campaign.tenant_id, 'caller_ids_held');
        return dialed;
      }

      // Leadership can be given up at ANY await in this loop — the gates, the
      // ownership lookup and the attempt insert all yield. Checked per contact
      // rather than once, because a 5-contact batch spans several round trips and
      // each dial is a real call to a real person.
      if (!this.mayDial(campaign.id)) {
        await this.abortRemainder(contacts.slice(index), sessions.slice(index));
        log.warn(
          { campaignId: campaign.id, abandoned: contacts.length - index },
          'Agency campaign leadership was given up mid-tick — returning the remainder undialed',
        );
        return dialed;
      }

      // Campaign-wide and handled exactly like a `halt` gate: an unusable caller-ID
      // pool cannot be answered for this contact and cannot be answered for the ones
      // claimed alongside it either, so the whole remainder is returned rather than
      // half of it being carried out by a throw.
      const callerId = resolveCallerId({ usable, dedicated, ownerUserId: contact.assigned_user_id, offset: dialed });
      if (!callerId) {
        await this.abortRemainder(contacts.slice(index), sessions.slice(index));
        // Latched, like the top-of-tick guard: this branch is only reachable if the
        // pool emptied between `findById` and here (a concurrent PATCH), and the
        // next tick's guard will catch it — so an unlatched log here would still
        // spin at 4 Hz for as long as the race kept losing.
        this.noteMisconfigured(campaign, 'lost its caller IDs mid-tick — returning every reserved agent');
        return dialed;
      }

      const attempt = await agencyAttemptRepository.create({
        campaignId: campaign.id,
        contactId: contact.id,
        tenantId: campaign.tenant_id,
        accountId: campaign.account_id,
        callerId,
        reservedAgentId: sessionId,
        // The first paced dial after an agent's reopen carries `agent_reopened` (IN2): the
        // insert consumes the contact's marker in the same statement.
        consumeAgentReopen: true,
      });
      // The row is in the account's live count from now on: out of the pending-dial ledger.
      if (attempt) this.spendDial(hold);

      if (!attempt) {
        // The duplicate-dial backstop refused it. Something believed this contact
        // was dialable while a live attempt existed — release and move on. This is
        // the database doing its job, not an error.
        await this.returnPair(sessionId, contact.id, new Date());
        continue;
      }

      // The insert above yields too, and it is the last await before the dispatch:
      // a stop or a lost lease inside it must not become a call. The attempt row
      // exists by now, so it is ended `orphaned` (no dial went out) alongside the
      // remainder being returned.
      if (!this.mayDial(campaign.id)) {
        await agencyAttemptRepository.setState(attempt.id, 'ended', {
          outcome: 'orphaned', ended_at: new Date(),
        }).catch((err) => log.error({ err, attemptId: attempt.id }, 'Failed to end an undialed attempt'));
        // No dial went out, so a reopen marker this attempt consumed goes back with the contact.
        if (attempt.agent_reopened) {
          await this.returnReserved(sessionId);
          await agencyContactRepository.unclaim(contact.id, new Date(), { restoreAgentReopen: true });
          await this.abortRemainder(contacts.slice(index + 1), sessions.slice(index + 1));
        } else {
          await this.abortRemainder(contacts.slice(index), sessions.slice(index));
        }
        log.warn(
          { campaignId: campaign.id, attemptId: attempt.id, abandoned: contacts.length - index },
          'Agency campaign stopped or lost its lease after the attempt insert — returning the remainder undialed',
        );
        return dialed;
      }

      try {
        await this.dispatcher.dispatch({
          attemptId: attempt.id,
          campaignId: campaign.id,
          contactId: contact.id,
          sessionId,
          ownerReplica,
          tenantId: campaign.tenant_id,
          accountId: campaign.account_id,
          callerId: attempt.caller_id,
          attemptNumber: attempt.attempt_number,
          // The grace the INSERT stamped from the campaign (AG3), the row's own value.
          bridgeGraceMs: attempt.bridge_grace_ms,
          campaign,
          contact,
          clearance: gate.clearance,
          ...(agentOf.get(sessionId) ? { agentUserId: agentOf.get(sessionId)! } : {}),
        }, {
          // The dial itself is several awaits away (flag read, priors); the dialer
          // asks this once more before it stamps the attempt dialled.
          stillAuthorised: () => this.mayDial(campaign.id),
        });
        dialed++;
        this.history.count(campaign.id, campaign.tenant_id, 'dials_placed');
      } catch (err) {
        log.error({ err, attemptId: attempt.id }, 'Dial dispatch failed');
        // No automation hook: the dial never went out, so no `call.unanswered` (docs/integrations.md MV46).
        await agencyAttemptRepository.setState(attempt.id, 'ended', {
          outcome: 'failed', ended_at: new Date(),
        });
        // The dial never went out: a reopen marker the attempt consumed goes back.
        await this.returnPair(sessionId, contact.id, new Date(), 'available', { restoreAgentReopen: attempt.agent_reopened === true });
      } finally {
        // Admitted (in its scopes' counters from now on) or not placed: out of the scope ledger.
        this.settleDial(hold);
      }
    }
    return dialed;
  }

  /**
   * Claim → gates → attempt → pooled dispatch: the ring-first dial (predictive, docs/predictive.md
   * stage 5). {@link dialUpTo} without the reservation: no agent is reserved at the dial (the
   * dialler picks one at the answer, from {@link pooledCandidates}), so there is no agent to hand
   * back on any path; every failure returns the contact exactly as the power path does.
   *
   * - The claim is `claimDialable` for the grant, inside {@link withAccountClaim}, so MC4's one live
   *   call per number across the account's campaigns holds as for power.
   * - The pre-dial gates run per contact, after the claim and before the attempt row, as power's.
   * - The caller ID is the campaign's rotation with NO owner (`resolveCallerId` with
   *   `ownerUserId: null`): never an owner's dedicated number, whoever answers; the dedicated
   *   numbers are read (as power reads them) only to keep them out of the rotation (DN2/DN3).
   * - The attempt has `reserved_agent_id` NULL (`createPooled`), and the dispatch carries
   *   `stillAuthorised` like power's.
   * - Dials placed beyond the free agents are counted `placed` (`surplusPlaced`).
   */
  private async dialPooledUpTo(
    campaign: AgencyCampaignRecord,
    plan: TickPlan,
    ring: RingFirst,
    hold: DialHold,
    dialPool: readonly string[],
    fresh: boolean,
  ): Promise<number> {
    const pooled = this.pooled;
    if (!pooled) return 0;
    const dedicated = await this.readDedicatedForTick(campaign, fresh);
    if (!dedicated) return 0;
    const policy = await this.readDiallingPolicyForTick(campaign);
    if (!policy) return 0;

    const contacts = await this.withAccountClaim(accountKeyOf(campaign.tenant_id, campaign.account_id),
      () => this.claimExactly(campaign, plan.toDial));
    if (plan.contended) this.noteClaim(campaign.id, contacts.length, plan.toDial);
    if (contacts.length === 0) {
      this.recordIdle(campaign.id, campaign.tenant_id, 'no_contacts');
      return 0;
    }

    let dialed = 0;
    const rests = carrierHoldsBusyCallerIds(campaign.telephony_provider);
    const batchMs = Number.isFinite(carrierRingFirstBatchMax(campaign.telephony_provider)) ? RING_FIRST_BATCH_MS : Infinity;
    const startedAt = this.now();
    const returnRest = (from: number): Promise<void> => this.abortRemainder(contacts.slice(from), []);
    try {
      for (const [index, contact] of contacts.entries()) {
        this.trimDials(hold, contacts.length - index);
        const gate = await evaluatePreDialGates({ campaign, contact, now: new Date(), policy }, { dnc: this.dnc });
        this.recordGate(campaign, gate);
        if (gate.action === 'halt') {
          await returnRest(index);
          log.error(
            { campaignId: campaign.id, tenantId: campaign.tenant_id, gate: gate.gate, abandoned: contacts.length - index },
            'Agency pre-dial gate halted the tick — refusing to dial unchecked numbers',
          );
          return dialed;
        }
        if (gate.action === 'suppress') {
          this.logSkip(campaign, contact, gate);
          await agencyContactRepository.markState(contact.id, 'suppressed', { suppressed_reason: gate.suppressedReason });
          continue;
        }
        if (gate.action === 'defer') {
          this.logSkip(campaign, contact, gate);
          await agencyContactRepository.unclaim(contact.id, gate.deferUntil);
          continue;
        }
        // A dial of this batch may have found the trunk full: the rest are not sent after it.
        const usable = rests ? await getCallerIdHolds().withoutHeld(campaign.telephony_provider, dialPool) : dialPool;
        if (usable.length === 0) {
          await returnRest(index);
          this.recordIdle(campaign.id, campaign.tenant_id, 'caller_ids_held');
          return dialed;
        }
        // A slow trunk: the agents free at the plan may not be now. The next tick looks again.
        if (index > 0 && this.now() - startedAt >= batchMs) {
          await returnRest(index);
          return dialed;
        }
        if (!this.mayDial(campaign.id)) {
          await returnRest(index);
          log.warn({ campaignId: campaign.id, abandoned: contacts.length - index },
            'Agency campaign leadership was given up mid-tick — returning the remainder undialed');
          return dialed;
        }
        const callerId = resolveCallerId({ usable, dedicated, ownerUserId: null, offset: dialed });
        if (!callerId) {
          await returnRest(index);
          this.noteMisconfigured(campaign, 'lost its caller IDs mid-tick — returning the claimed contacts');
          return dialed;
        }
        const attempt = await agencyAttemptRepository.createPooled({
          campaignId: campaign.id,
          contactId: contact.id,
          tenantId: campaign.tenant_id,
          accountId: campaign.account_id,
          callerId,
          consumeAgentReopen: true,
        });
        if (!attempt) {
          // The duplicate-dial backstop: back to pending, as power.
          await agencyContactRepository.unclaim(contact.id, new Date());
          continue;
        }
        this.spendDial(hold);
        if (!this.mayDial(campaign.id)) {
          await agencyAttemptRepository.setState(attempt.id, 'ended', { outcome: 'orphaned', ended_at: new Date() })
            .catch((err) => log.error({ err, attemptId: attempt.id }, 'Failed to end an undialed attempt'));
          await agencyContactRepository.unclaim(contact.id, new Date(), { restoreAgentReopen: attempt.agent_reopened === true });
          await returnRest(index + 1);
          log.warn({ campaignId: campaign.id, attemptId: attempt.id, abandoned: contacts.length - index },
            'Agency campaign stopped or lost its lease after the attempt insert — returning the remainder undialed');
          return dialed;
        }
        try {
          await pooled.dialPooled({
            pooled: true,
            attemptId: attempt.id,
            campaignId: campaign.id,
            contactId: contact.id,
            tenantId: campaign.tenant_id,
            accountId: campaign.account_id,
            callerId: attempt.caller_id,
            attemptNumber: attempt.attempt_number,
            bridgeGraceMs: attempt.bridge_grace_ms,
            campaign,
            contact,
            clearance: gate.clearance,
          }, { stillAuthorised: () => this.mayDial(campaign.id) });
          dialed++;
          this.history.count(campaign.id, campaign.tenant_id, 'dials_placed');
        } catch (err) {
          log.error({ err, attemptId: attempt.id }, 'Pooled dial dispatch failed');
          await agencyAttemptRepository.setState(attempt.id, 'ended', { outcome: 'failed', ended_at: new Date() });
          await agencyContactRepository.unclaim(contact.id, new Date(), { restoreAgentReopen: attempt.agent_reopened === true });
        } finally {
          this.settleDial(hold);
        }
      }
      return dialed;
    } finally {
      const beyond = surplusPlaced(ring.ringing, dialed, ring.freeAgents);
      if (beyond > 0) {
        safeEmit('agency-predictive-surplus', () => agencyPredictiveSurplusDialsTotal.inc(
          { tenant_id: campaign.tenant_id, campaign_id: campaign.id, event: 'placed' }, beyond));
      }
    }
  }

  /**
   * Run `claim` after every claim already in flight for a campaign of the same account,
   * and before any started after it: an async mutex per account, a promise chain keyed by
   * `accountKey`, deleted once its last claim settles.
   *
   * **Why claims of one account must not overlap (MC4).** A claim skips a contact whose
   * number is live (`in_flight` or `connected`) on ANY campaign of the account, so two
   * campaigns sharing a number (a retry child and its parent, two rosters) never ring one
   * customer twice. That busy probe is a READ inside the claim's statement, not a lock: two
   * claims running at once, for two campaigns of one account, would each read the other's
   * number as idle and both take it. Within one campaign the per-campaign tick guard
   * (`ticking`) already kept claims apart; across the account's campaigns this does. The
   * cost is a claim's few milliseconds of waiting, and only between campaigns of one
   * account. The soft phone's manual claim races it as before (decisions §5).
   *
   * A failing claim releases the next one (the chain never rejects).
   */
  private async withAccountClaim<T>(accountKey: string, claim: () => Promise<T>): Promise<T> {
    const previous = this.claimLocks.get(accountKey) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => mine);
    this.claimLocks.set(accountKey, tail);
    try {
      await previous;
      return await claim();
    } finally {
      release();
      if (this.claimLocks.get(accountKey) === tail) this.claimLocks.delete(accountKey);
    }
  }

  /**
   * `pool` mode: `claimDialable` for as many contacts as agents are reserved, paired by index
   * (the claim returns them in due order and never more than asked; a longer answer would be
   * a claim bug, and its tail is handed back rather than dialled without an agent).
   */
  private async claimPool(campaign: AgencyCampaignRecord, reserved: readonly AgentCandidate[]): Promise<TickPair[]> {
    const contacts = await this.claimExactly(campaign, reserved.length);
    return contacts.map((contact, index) => ({ sessionId: reserved[index]!.sessionId, contact }));
  }

  /**
   * Claim up to `n` dialable contacts of the shared list. A claim longer than asked would be a
   * claim bug: its tail goes back undialled, logged.
   */
  private async claimExactly(campaign: AgencyCampaignRecord, n: number): Promise<AgencyContactRecord[]> {
    const contacts = await agencyContactRepository.claimDialable(campaign.id, n);
    if (contacts.length > n) {
      log.error({ campaignId: campaign.id, asked: n, claimed: contacts.length },
        'Contact claim returned more rows than asked — returning the extra undialled');
      await agencyContactRepository.unclaimMany(contacts.slice(n).map((c) => c.id), new Date());
    }
    return contacts.slice(0, n);
  }

  /**
   * The campaign's dedicated caller IDs for one dialling batch (DN4; {@link dialUpTo} step 0), or
   * null when the read failed: the tick records `dedications_unavailable`, logs (throttled) and
   * dials nothing.
   */
  /**
   * The tenant's dialling policy for one dialling batch (SEC12), through the seam (its service
   * caches it 30 s). Null when it cannot be read: the tick dials nothing, records
   * `dialling_policy_unavailable`, and the warning is logged at most once a minute while it lasts.
   */
  /**
   * SEC18: the tenant's maximum pause limit, for the brake's target. Fails closed
   * (`maxAbandonmentPctFailClosed`): the last one read for the tenant, else the lowest limit,
   * 0.5%, never the platform's 10%. A tick whose policy read fails with nothing cached dials
   * nothing anyway (`readDiallingPolicyForTick`); the brake is simply never told a wider target.
   */
  private tenantMaxAbandonmentPct(campaign: AgencyCampaignRecord): Promise<number> {
    return maxAbandonmentPctFailClosed(campaign.tenant_id, 'pacing_brake');
  }

  private async readDiallingPolicyForTick(campaign: AgencyCampaignRecord): Promise<TenantDiallingPolicy | null> {
    try {
      const policy = await getDiallingPolicyReader().forTenant(campaign.tenant_id);
      this.policyReadFailing.delete(campaign.id);
      return policy;
    } catch (err) {
      this.recordIdle(campaign.id, campaign.tenant_id, 'dialling_policy_unavailable');
      const now = this.now();
      const last = this.policyReadFailing.get(campaign.id);
      if (last === undefined || now - last >= DEDICATION_READ_FAILURE_LOG_MS) {
        this.policyReadFailing.set(campaign.id, now);
        log.warn(
          { err, campaignId: campaign.id, tenantId: campaign.tenant_id },
          'Pacing could not read the tenant\'s dialling policy — dialling nothing for the campaign until it can',
        );
      }
      return null;
    }
  }

  private async readDedicatedForTick(campaign: AgencyCampaignRecord, fresh: boolean): Promise<DedicatedCallerIds | null> {
    let dedicated: DedicatedCallerIds;
    try {
      dedicated = await this.dedications.read(campaign.id, { fresh });
    } catch (err) {
      this.recordIdle(campaign.id, campaign.tenant_id, 'dedications_unavailable');
      this.noteDedicationReadFailed(campaign, err);
      return null;
    }
    this.noteDedicationReadOk(campaign);
    return dedicated;
  }

  /**
   * `strict` / `preferred`: one claim for every reserved agent (`claimForAgents`), each row
   * paired with the agent it was claimed FOR, never by position. The pairing is checked
   * again here, as defence in depth on the rule that matters most (a customer is never put
   * through to another agent's queue): a row whose owner is not the agent it names (strict:
   * owner = agent; preferred: owner = agent or nobody), names an agent not reserved, or names
   * one twice is handed back undialled and logged as the claim bug it would be. Pairs come
   * back in reservation order, so a tick's dial order is reproducible.
   */
  private async claimForOwners(
    campaign: AgencyCampaignRecord,
    mode: AgencyOwnerClaimMode,
    reserved: readonly AgentCandidate[],
  ): Promise<TickPair[]> {
    const claims = await agencyContactRepository.claimForAgents(
      campaign.id, reserved.map((r) => r.agentUserId), mode,
    );
    const byUser = new Map(reserved.map((r, order) => [r.agentUserId, { sessionId: r.sessionId, order }]));
    const taken = new Set<string>();
    const pairs: Array<TickPair & { order: number }> = [];
    const stray: string[] = [];
    for (const { agentUserId, contact } of claims) {
      const agent = byUser.get(agentUserId);
      const owner = contact.assigned_user_id ?? null;
      const ownerOk = owner === agentUserId || (mode === 'preferred' && owner === null);
      if (!agent || !ownerOk || taken.has(agent.sessionId)) {
        stray.push(contact.id);
        continue;
      }
      taken.add(agent.sessionId);
      pairs.push({ sessionId: agent.sessionId, contact, order: agent.order });
    }
    if (stray.length > 0) {
      log.error({ campaignId: campaign.id, mode, stray: stray.length },
        'Owner claim returned contacts it could not pair with their owner — returning them undialled');
      await agencyContactRepository.unclaimMany(stray, new Date());
    }
    pairs.sort((a, b) => a.order - b.order);
    return pairs.map(({ sessionId, contact }) => ({ sessionId, contact }));
  }

  /**
   * Hand back one reserved agent and the contact claimed for them: the agent to
   * `agentState` (the pool — or their queued break, {@link returnReserved} — or
   * `offline` when no replica owns their station) and the contact to `pending` at
   * `nextAttemptAt`. `set`'s default lease is the `available` one.
   */
  private async returnPair(
    sessionId: string,
    contactId: string,
    nextAttemptAt: Date,
    agentState: 'available' | 'offline' = 'available',
    opts: { restoreAgentReopen?: boolean } = {},
  ): Promise<void> {
    if (agentState === 'available') await this.returnReserved(sessionId);
    else await this.agents.set(sessionId, agentState);
    if (opts.restoreAgentReopen) await agencyContactRepository.unclaim(contactId, nextAttemptAt, opts);
    else await agencyContactRepository.unclaim(contactId, nextAttemptAt);
  }

  /**
   * Return every agent and contact a halted tick had already taken.
   *
   * Unclaimed at `now()`, deliberately rather than by oversight: the condition
   * that stopped us — the registry could not answer — genuinely clears the moment
   * it can, so pushing the clock forward would delay a recovered campaign for no
   * reason. It usually does not spin: a DNC read that fails because the database is
   * unavailable leaves the claim, which reads the same database, failing too, so
   * such a tick never reaches a claim.
   */
  private async abortRemainder(contacts: AgencyContactRecord[], sessions: string[]): Promise<void> {
    for (const sessionId of sessions) {
      await this.returnReserved(sessionId);
    }
    // One statement for the whole remainder, not one round trip per contact.
    await agencyContactRepository.unclaimMany(contacts.map((c) => c.id), new Date());
  }

  /**
   * Log one contact the gates declined to dial — the `suppress` and `defer` arms.
   *
   * The `halt` arm already logs (it is campaign-wide and abandons the batch); these
   * two did not, and that silence is the whole reason this exists. A campaign whose
   * every contact defers is indistinguishable from one that is working: the agent
   * console sits on "waiting for a call", no error is raised, and the only evidence
   * is `agency_predial_gate_total` — a counter with no contact on it, so it can say
   * *that* six were skipped but never *which* six or *why*. Diagnosing it meant
   * reading a campaign config out of the database by hand.
   *
   * **`info`, deliberately, not `debug`.** A debug line would not have helped: the
   * deployed log level is `info`, so the one question this answers — "the campaign
   * is running and dialing nothing, why?" — would still need a redeploy to ask.
   *
   * Volume is bounded by the dialer's own shape rather than by a sampler, which is
   * why per-contact logging is affordable here. `dialUpTo` claims exactly as many
   * contacts as it holds reserved agents, so the skip rate can never exceed the
   * agent count per tick; a deferred contact is then parked until `deferUntil`, so
   * it is not re-claimed on the next tick. The pathological case — a whole roster
   * out of hours — is self-limiting from the other side too: no agents online means
   * no reservations, which means no claims and no skips to log.
   *
   * `phone` is the field name **because that is the one pino redacts**. The logger
   * masks `phone`/`*.phone` through `maskPhone` (`REDACT_PATHS`, `src/utils/logger.ts`),
   * and `phone_e164` — the column's actual name, and the obvious thing to spread in
   * — is not on that list and would ship the customer's number to log storage in
   * cleartext. `csv_line_number` rides along so an operator can find the row in the
   * uploaded file without needing the number unmasked at all.
   */
  private logSkip(
    campaign: AgencyCampaignRecord,
    contact: AgencyContactRecord,
    decision: Extract<PreDialDecision, { action: 'suppress' | 'defer' }>,
  ): void {
    // The campaign's calling window, on the line, for the gates that turn on it.
    // Config rather than PII, and it is the answer to "why closed" — without it the
    // reader has the verdict and still has to go find the evidence in Postgres.
    const window = decision.gate === 'calling_hours' || decision.gate === 'calling_hours_unresolvable'
      ? {
          callingWindowStart: campaign.calling_window_start,
          callingWindowEnd: campaign.calling_window_end,
          callingDays: campaign.calling_days,
          campaignTimezone: campaign.default_timezone,
          contactTimezone: contact.timezone,
        }
      : {};

    log.info(
      {
        campaignId: campaign.id,
        tenantId: campaign.tenant_id,
        contactId: contact.id,
        // Masked by the logger's redaction — see the note above on the field name.
        phone: contact.phone_e164,
        csvLine: contact.csv_line_number,
        gate: decision.gate,
        action: decision.action,
        ...(decision.action === 'defer'
          ? { deferUntil: decision.deferUntil.toISOString() }
          : { suppressedReason: decision.suppressedReason }),
        ...window,
      },
      decision.action === 'defer'
        ? 'Agency pre-dial gate deferred a contact — no call placed'
        : 'Agency pre-dial gate suppressed a contact — no call placed',
    );
  }

  /**
   * Count a gate decision. **Wrapped, because it sits one line after a function
   * written specifically to be total.**
   *
   * `evaluatePreDialGates` never throws precisely so a compliance failure cannot
   * abort a tick with agents reserved and contacts claimed — the pacing engine's
   * error path would recover eventually, but the incident would read as a pacing
   * bug rather than a compliance one. An unguarded `inc()` on the very next line
   * can do exactly that damage: a throw from the metrics layer, and a telemetry
   * fault becomes a dialing outage.
   *
   * The general shape is worth remembering: care taken to make a function total
   * creates confidence that does not extend one line past it. Telemetry is what we
   * sacrifice; dialing is not.
   */
  private recordGate(campaign: Pick<AgencyCampaignRecord, 'id' | 'tenant_id'>, decision: PreDialDecision): void {
    const campaignId = campaign.id;
    // The pacing history first, and outside the metric's guard: a throwing counter must not
    // cost the history its count (the two are pinned together by `pacing-history-pin.test.ts`).
    const field = gateHistoryField(decision);
    if (field) this.history.count(campaignId, campaign.tenant_id, field);
    // `dial` is counted too, so the gate's own throughput is visible: a `gate`
    // series with no `cleared` alongside it means everything is being stopped, and
    // a reviewer should be able to see that without a second query.
    const gate = decision.action === 'dial' ? 'cleared' : decision.gate;
    // `gate="dnc_unavailable"` is the signal that distinguishes a correct
    // compliance halt from a bug; it is exported over OTLP, the only view that
    // can be alerted on.
    safeEmit('agency-predial-gate', () => agencyPreDialGateTotal.inc({
      campaign_id: campaignId, gate, action: decision.action,
    }));
  }

  private recordIdle(campaignId: string, tenantId: string, reason: TickIdleReason): void {
    // The pacing history's count beside the metric, never behind its guard (see `recordGate`).
    this.history.count(campaignId, tenantId, PACING_TICK_IDLE_FIELD[reason]);
    // Same rule. This one is called from `planTick`'s result handling, where a
    // throw would abort the tick before it reserved anything — less damaging, and
    // still not a trade worth making for a counter.
    safeEmit('agency-tick-idle', () => agencyTickIdleTotal.inc({ campaign_id: campaignId, reason }));
  }

  /**
   * One tick (full or skipped) on a running campaign, into the pacing history: `ticks`, and
   * `outside_hours_ticks` when the campaign's own calling window (its default zone) is closed.
   * The window is decided once a minute per campaign row (an Intl read, not one per tick); a
   * changed row decides again.
   */
  private countRunningTick(campaign: AgencyCampaignRecord): void {
    this.history.count(campaign.id, campaign.tenant_id, 'ticks');
    const nowMs = Date.now();
    const minute = nowMs - (nowMs % 60_000);
    let cached = this.windowClosedAt.get(campaign.id);
    if (!cached || cached.minute !== minute || cached.row !== campaign) {
      const closed = callingWindowState({
        start: campaign.calling_window_start,
        end: campaign.calling_window_end,
        days: campaign.calling_days,
        timezone: campaign.default_timezone,
      }, new Date(nowMs)) === 'closed';
      cached = { minute, row: campaign, closed };
      this.windowClosedAt.set(campaign.id, cached);
    }
    if (cached.closed) this.history.count(campaign.id, campaign.tenant_id, 'outside_hours_ticks');
  }

  /**
   * Finalize on an idle tick. `running → completed` and `stopping → stopped` have
   * exactly one writer — this — so a supervisor's pause cannot race it.
   *
   * ── Two transitions, two questions, two predicates ──────────────────────────
   *
   * `running → completed` asks **"is there any work left?"**, so it counts the
   * ROSTER: a `pending` contact whose retry is hours out is outstanding work and
   * has to hold the campaign open.
   *
   * `stopping → stopped` asks a different question — **"have the calls we already
   * placed finished?"** — and answering it with the roster count was a defect with
   * the same reach as the flag gate in `superviseInner`. Stop means stop dialing:
   * the contacts that will now never be dialed are not work in progress. A campaign
   * stopped at row 100 of a 50 000-row list still had 49 900 `pending` rows and
   * nothing ever clears them, so `countOutstanding` could not reach 0 and the row
   * could not leave `stopping` — with a leader, with the flag on, indefinitely.
   * Live ATTEMPTS are what "drain" means here, and they are what is counted.
   *
   * A wrap-up still open when the last attempt ends does NOT hold the campaign in
   * `stopping`: the attempt row is already `ended`, the disposition route works on
   * a terminal campaign, and wrap-up lives in one replica's memory where a leader
   * on another cannot see it. The observable is the attempt.
   */
  private async maybeFinalize(campaign: AgencyCampaignRecord): Promise<boolean> {
    if (campaign.status !== 'running' && campaign.status !== 'stopping') return false;
    const outstanding = campaign.status === 'stopping'
      ? await agencyAttemptRepository.countLive(campaign.id)
      : await agencyCampaignRepository.countOutstanding(campaign.id);
    if (outstanding > 0) return false;
    // A running campaign that an inbound route files its unknown callers under is not completed
    // when its list runs out (docs/call-log.md §5, CL8): it is there to be logged to, by callers
    // who ring in and by agents on the soft phone, and a completed campaign can be chosen by
    // neither. It stays running until a supervisor stops it (`stopping → stopped` below is
    // untouched). Asked only here, once nothing is outstanding: one read of a partial index on a
    // table of a few rows. A read that fails completes nothing this tick; the next one asks again.
    // Answers true only for that campaign (drained, running, held open as a default): the tick
    // that asked is then quiescent (`runTick`).
    if (campaign.status === 'running') {
      try {
        if ((await agencyInboundRouteRepository.listDefaultingTo(campaign.tenant_id, campaign.id)).length > 0) return true;
      } catch (err) {
        log.warn({ err, campaignId: campaign.id }, 'Could not check whether an inbound route files callers under the campaign — not completing it this tick');
        return false;
      }
    }
    // A stopping campaign whose in-flight attempts have drained is stopped; a
    // running one that has run out of work is completed.
    const to = campaign.status === 'stopping' ? 'stopped' : 'completed';
    // The campaign trigger (`campaign.stopped`, `campaign.completed`, docs/integrations.md MV130,
    // MV133) is enqueued by `transitionStatus` on this change's own transaction, keyed on the
    // `ended_at` it stamps: nothing to do here, and a lost race enqueues nothing.
    // No patch. `ended_at` (and its legacy twin `completed_at`) are derived from
    // the TARGET STATUS inside `transitionStatus`, so the leader carries no
    // opinion about them — and the actor is derived
    // there too: `stopping → stopped` inherits whoever pressed Stop, while
    // `running → completed` correctly clears to NULL, because nobody completed the
    // campaign, the list ran out.
    const updated = await agencyCampaignRepository.transitionStatus(
      campaign.id, [campaign.status], to,
    );
    if (updated) {
      log.info({ campaignId: campaign.id, status: to }, 'Agency campaign finalized');
      // The two terminal transitions have no HTTP actor. A NULL actor
      // reads as "attribution lost". This is the single writer of
      // running→completed and stopping→stopped, so the row is the record that
      // the campaign actually ended — not that a supervisor pressed Stop.
      auditLogger.log({
        tenantId: campaign.tenant_id,
        accountId: campaign.account_id,
        eventType: `agency_campaign.${to}`,
        eventCategory: 'call',
        severity: 'info',
        actor: 'system:pacing-leader',
        eventData: { campaign_id: campaign.id, from: campaign.status, to },
      });
      // The completion notice, inside `if (updated)` because this is where the
      // transition is known to have been WON, by the single writer of both terminal
      // transitions, so the notice is requested exactly once per campaign even if two
      // ticks race. NOT awaited: a mail fan-out to every supervisor must not hold the
      // floor announcement and the lease release below behind an SMTP round trip.
      // The notifier is total (every failure is a returned reason) and the `.catch` is
      // the backstop — a notice must never abort `relinquish`. Tracked in
      // `inFlightNotices` so `stop()` can drain it.
      if (this.completionNotifier) {
        const notice: Promise<void> = this.completionNotifier.notifyCampaignFinished(updated, to).catch((err) =>
          log.error({ err, campaignId: campaign.id }, 'Campaign completion notice failed'));
        this.inFlightNotices.track(notice);
      }
      // Tell every agent BEFORE we relinquish — after this the leader is gone and
      // nothing else knows the list drained. List exhaustion is the normal end of
      // every run, so this is the ordinary path, not an edge case.
      this.announceCampaignState(
        updated,
        to === 'completed' ? 'list_exhausted' : 'stopped_by_supervisor',
      );
      this.lastStatus.delete(campaign.id);
      await this.relinquish(campaign.id);
    }
    return false;
  }

  /** Last status we told agents about, per led campaign. */
  private readonly lastStatus = new Map<string, AgencyCampaignStatus>();

  /**
   * The last `queue` frame each agent was sent, per campaign (`queueStateKey`), so a frame
   * goes out only on a change (contact assignment, CA3). An entry is dropped when its session
   * is no longer live on the campaign (left), and the campaign's map when the campaign is
   * `pool` or its leadership is given up. The bootstrap carries the state at join, before any
   * frame. A `ready` frame carries it at every (re)connect, read before it is sent, so a frame
   * this engine sent in between is overwritten on the station by an older reading, and a
   * failed read sends none: the station attach therefore publishes `station_ready` after
   * `ready`, which drops the session's entry here, and the next tick sends the agent's queue
   * again (at most one repeated frame per reconnect).
   */
  private readonly queueSent = new Map<string, Map<string, string>>();

  /** When each led campaign was last swept for overdue callbacks (engine clock). */
  private readonly fallbackSweptAt = new Map<string, number>();

  /** Campaign ids this replica currently leads (observability + tests). */
  leading(): string[] {
    return [...this.led.keys()];
  }
}

/**
 * The pacing history column a gate decision counts into (`agency_predial_gate_total`'s
 * non-`dial` decisions), or null for a cleared dial (counted as `dials_placed` once dispatched).
 */
export function gateHistoryField(decision: PreDialDecision): PacingHistoryField | null {
  switch (decision.action) {
    case 'dial':
      return null;
    case 'suppress':
      return decision.suppressedReason === 'dnc' ? 'predial_dnc_suppressed' : 'predial_invalid_suppressed';
    case 'defer':
      return 'calling_hours_deferrals';
    case 'halt':
      return 'dnc_unavailable_halts';
  }
}

/** What tells two reads of a campaign row apart: its `updated_at`, which every write stamps. */
function rowVersion(row: AgencyCampaignRecord): string {
  const at = (row as { updated_at?: Date | string | null }).updated_at;
  return at instanceof Date ? at.toISOString() : String(at ?? '');
}

/** Two id sets with the same members (either may be absent: empty). */
function sameIds(a: ReadonlySet<string> | undefined, b: ReadonlySet<string> | undefined): boolean {
  const x = a ?? new Set<string>();
  const y = b ?? new Set<string>();
  if (x.size !== y.size) return false;
  for (const id of x) if (!y.has(id)) return false;
  return true;
}
