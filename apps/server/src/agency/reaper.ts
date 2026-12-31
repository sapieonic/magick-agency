import { createChildLogger } from '@magick-agency/observability';
import {
  agencyAgentSessionRepository,
  agencyAttemptRepository,
  agencyCampaignRepository,
  agencyContactRepository,
  agencyManualCallRepository,
} from '../db/repositories/agency.repository.js';
import type { AgencyCallAttemptRecord, AgencyCampaignRecord, AgencyManualCallRecord } from '../db/models/agency.model.js';
import { DIAL_OUTCOME_UNKNOWN_REDIAL_DELAY_MS, dialOutcomeUnknownNotBefore } from '../telephony/carrier-errors.js';
import { auditLogger } from '../audit/audit-logger.js';
import { AUTO_DISPOSITION_CODE } from './disposition.js';
import { enqueueOutcomeRuns, readAutomationGate } from './integrations/outcome-hook.js';
import { requiresDisposition } from './outcome-classifier.js';
import { OUR_FAULT_RETIRED_STATE, ourFaultRedialBound, resolveRetryDecision, unknownDialCharge, type UnknownDialCharge } from './retry-policy.js';
import { carrierChargesUnknownDials } from '../telephony/carrier-catalog.js';
import {
  applyNoOutcomeSettlement,
  noOutcomeSettlementFor,
  type NoOutcomeSettled,
} from './softphone/manual-settlement.js';
import { countOurFaultRetirement } from './pacing/pacing-history.js';

const log = createChildLogger({ component: 'agency-reaper' });

/** How often the periodic sweep runs. */
const SWEEP_INTERVAL_MS = 60_000;

/**
 * How long a non-terminal attempt must have existed before the periodic sweep
 * will even consider it.
 *
 * **5 minutes, and this number guards exactly one window: attempt row INSERT →
 * the dialer's in-process registration.** `PacingEngine` creates the row, then
 * dispatches; `AgencyDialer.executeDial` puts it in `liveByAttempt`. Between
 * those two an attempt is genuinely owned by nobody observable, so a sweep
 * running in that instant would reap a dial that is about to happen. In-process
 * that gap is sub-millisecond; 5 minutes is slack for a dispatcher that is one
 * day not in-process, and it also means a dispatch that threw leaves a `queued`
 * row recoverable within two cycles rather than at the next restart.
 *
 * **It is emphatically NOT a proxy for "longer than a call could last".** There is
 * no `max_ring` or `max_call_duration` column on any agency table to build such a
 * bound from, and agency calls inherit `webrtc_max_duration_seconds`, whose
 * declared ceiling is 14400s (4h) — so an age-only guard would sweep healthy calls
 * mid-sentence on any tenant configured above it. Liveness is decided by asking who
 * owns the attempt (see {@link AgencyReaper.sweepOnce}), which is the question the
 * reaper's rule actually specifies, and the age floor is short *because* it is not
 * load-bearing. Do not grow it back to compensate for
 * something; if the ownership check is not enough, fix the ownership check.
 */
const LEAK_THRESHOLD_MS = 5 * 60 * 1000;

/**
 * How long past a lapsed wrap-up before the auto-disposition sweep closes it.
 *
 * The window the agent was promised is per-attempt (`wrapup_seconds` on the row),
 * so this is only the margin on top: enough that an agent submitting at the very
 * end of a legitimate countdown is never beaten to it by a sweep tick, and enough
 * to absorb one missed tick. It must exceed {@link SWEEP_INTERVAL_MS} or a
 * disposition landing in the same minute as expiry races the sweep for the row —
 * a race the guarded UPDATE makes safe, but which would still cost the agent
 * their write-up half the time.
 */
const WRAPUP_LAPSE_GRACE_MS = 120_000;

/**
 * How long an agent whose station dropped keeps a wrap-up they are still in, past its
 * lapse (`findLapsedWrapups`' `stationGoneSeconds`).
 *
 * A required outcome holds the wrap-up with no time limit, and the sweep spares it while
 * the agent's session reads `wrapup`: they are on the "What happened?" screen and the
 * outcome is theirs to save. A station that drops is written `offline` at once, and a
 * reconnect finds the wrap-up as it left it (`rehydrateAgent`), so a Wi-Fi blip, a phone
 * changing networks or a lid closed for a moment must not cost the agent their write-up.
 * Past this the agent is gone, and the wrap-up is closed as an abandoned one: the
 * 5pm-laptop case. One who comes back after that is let go, not trapped
 * (`attempt_auto_closed` on the disposition route, and `/available`).
 */
export const WRAPUP_HOLD_STATION_GONE_MS = 5 * 60 * 1000;

/**
 * How long a contact must have sat `in_flight`, with no live attempt and no write
 * to it or its attempts, before the stranded-contact sweep requeues it.
 *
 * Guards the two legitimate windows in which a contact is `in_flight` with no live
 * attempt: claim → attempt INSERT in the pacing tick, and the attempt row's
 * `ended` write → the contact settlement in the dialer. Both are milliseconds in
 * process; the margin is the same as {@link LEAK_THRESHOLD_MS}'s, for the same
 * reason.
 */
const STRANDED_CONTACT_THRESHOLD_MS = 5 * 60 * 1000;

/** How the reaper learns what is still alive. Injected, never imported. */
export interface AgencyReaperDeps {
  /**
   * Attempt ids this replica is actively driving. `AgencyDialer.liveByAttempt`'s
   * key set — populated before the dial and deleted only when the attempt
   * settles, so it spans `dialing`/`ringing`/`answered`/`bridged` **and** the
   * whole deferred-hangup grace window.
   */
  activeAttemptIds: () => string[];
  /**
   * Which replica holds this agent's station socket, or null when none does.
   * `StationRegistry.ownerOf` — the Redis ownership key, 30s TTL, renewed from
   * the station socket's own ping.
   */
  ownerOf: (sessionId: string) => Promise<string | null>;
  /**
   * Attempts this replica stopped driving without managing to write them `ended`
   * (`AgencyDialer.unrecordedEndedAttempts` / `forgetUnrecordedEnds`).
   *
   * Neither ownership question can clear these: the dialer has dropped them from
   * `liveByAttempt`, and their agent is back in the pool with the station still
   * connected, so the `ownerOf` arm reads them as live for as long as the agent
   * stays. Absent ⇒ none (the reaper-only tests).
   */
  unrecordedEnds?: {
    entries: () => UnrecordedEnd[];
    forget: (attemptIds: readonly string[]) => void;
  };
  /**
   * The soft phone's half (docs/softphone.md §4.1 steps 8 and 10): this process's
   * live manual calls (the periodic orphan sweep spares them), and what to do with
   * calls the sweeps closed — clear each settled one's Redis claim and tell its
   * session. Absent, the periodic orphan sweep is skipped (it could not tell a
   * live call from an orphan); the startup sweep and the lapse still run.
   */
  manual?: {
    activeIds: () => string[];
    onClosed: (rows: readonly AgencyManualCallRecord[]) => Promise<void>;
  };
  /**
   * Run before each periodic pass; false skips the pass. With media workers the primary
   * refreshes the workers' liveness here (`reaper.snapshot`), and a worker that does not
   * answer skips the pass: its live calls must not look orphaned (`docs/scaling.md` §5.5).
   * Absent (one process): every pass runs.
   */
  beforeSweep?: () => Promise<boolean>;
  /** Clear an agent's Redis lease, so they rehydrate into `break` ({@link AgencyReaper.reapSessions}). */
  clearAgent?: (sessionId: string) => Promise<void>;
  /**
   * Mode B: whether the session is on `away_ring` (Redis: `break`, `ring = 1`). Such a session has
   * no station and no media in any worker (the app parked its socket), so a worker's death owns
   * nothing of it and {@link AgencyReaper.reapSessions} leaves it alone. A read that fails is false.
   */
  onAwayRing?: (sessionId: string) => Promise<boolean>;
}

/**
 * An attempt the dialer saw end (or abandoned) but could not write `ended`.
 *
 * `dialOutcomeUnknown` is true only when the dial failed in a way that may have queued it
 * at the carrier (an `add_lead` that timed out, or a 2xx whose body could not be read):
 * the one end after which the carrier may still ring the customer. Every other end is
 * known (the bridge saw the call end, or the dial was never placed), so its contact is
 * requeued without the carrier rule's delay, as the dialer would have done had its write
 * succeeded.
 */
export interface UnrecordedEnd {
  attemptId: string;
  dialOutcomeUnknown: boolean;
}

/** What {@link AgencyReaper.reapSessions} closed. */
export interface SessionReapReport {
  attempts: number;
  manualCalls: number;
  sessions: number;
  /** The bridge calls of the attempts it ended, for the caller to fail their rows. */
  callIds: string[];
}

/**
 * When a reaped attempt's contact may be dialled again, when nothing saw the attempt end.
 *
 * An attempt stamped `dialing` (`dialed_at` set) that never recorded an answer or a bridge
 * died with its dial's outcome unknown: the process (a media worker, or the whole server)
 * may have been killed with `add_lead` in flight or the customer's phone ringing, and the
 * carrier may still place that call. That is the rule the dial path applies to an
 * outcome-unknown `add_lead` ({@link DIAL_OUTCOME_UNKNOWN_REDIAL_DELAY_MS}): no redial until
 * that long after the dial was sent. Every other reaped attempt (never sent, or answered:
 * the carrier's call is over with its media socket) is dialable at once, as before.
 *
 * For the startup reap, the slot reap and the leak sweep: the rows they end are ones no
 * live owner saw end. The dialer's unrecorded ends are not (the dialer saw them end), and
 * {@link AgencyReaper.sweepOnce} applies this only to those it reports outcome-unknown.
 * A soft-phone call the orphan sweep ends gets the same rule (`dialOutcomeUnknownNotBefore`,
 * shared with `manualNoOutcomeSettlement`).
 */
export function reapedRedialNotBefore(
  attempt: Pick<AgencyCallAttemptRecord, 'dialed_at' | 'answered_at' | 'bridged_at'>,
  now: Date = new Date(),
): Date {
  return dialOutcomeUnknownNotBefore(attempt, now);
}

/** The campaigns one pass has read, null for one that is gone. */
type CampaignsRead = Map<string, AgencyCampaignRecord | null>;

/**
 * Crash recovery.
 *
 * `gracefulShutdown()` handles SIGTERM. It does not handle SIGKILL, OOM, or a hard
 * crash, and those strand rows in states that are invisible to the pacing loop:
 * contacts in `in_flight` (not `pending`, so never re-claimed) and attempts in
 * `queued`/`dialing`/`ringing` (counted against the tick's occupied total, so they
 * permanently shrink the dialing target). Left alone a campaign silently loses
 * contacts and can never reach `completed`, which requires zero outstanding.
 *
 * **A single replica makes the startup case trivial and it should be exploited:** with one
 * replica, ANY non-terminal attempt found at boot is dead by definition — there is
 * no other process that could own it. When the server goes multi-replica only this rule
 * changes, narrowing to "non-terminal and owned by a replica whose heartbeat is
 * gone".
 *
 * **The periodic case is a different problem and must not borrow that argument**
 * — it runs inside a live process, where plenty of non-terminal attempts are
 * perfectly healthy. See {@link sweepOnce}.
 */
export class AgencyReaper {
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: AgencyReaperDeps) {}

  /**
   * Reap everything stranded by the previous process, then mark every agent
   * offline. Must run BEFORE the pacing supervisor starts, or the first tick sees
   * a fabricated occupied count and dials nothing.
   */
  async reapOnStartup(): Promise<{ attempts: number; agents: number }> {
    // `null` threshold = every non-terminal row, regardless of age. No
    // ownership check, and none is needed: nothing can be alive yet in a process
    // that has not finished starting. This is the one caller for which
    // `reapNonTerminal`'s "dead by definition" is true.
    const attempts = await agencyAttemptRepository.reapNonTerminal(null);
    await this.requeueReaped(attempts, 'startup');

    // Every station socket died with the process, so no agent is really available.
    // They rehydrate into `break` on reconnect, never `available`.
    // Soft-phone calls nothing can own any more (step 10): ended `orphaned`; one
    // that never bridged is settled and its contact claim released, one that bridged
    // is left awaiting its outcome. Before pacing starts, as the attempts are: a
    // live manual row holds an account concurrency slot in pacing's headroom.
    const manual = await this.sweepManualCalls({ startup: true });

    const agents = await agencyAgentSessionRepository.markAllOffline();

    if (attempts.length > 0 || agents > 0 || manual.orphaned > 0 || manual.lapsed > 0) {
      log.warn({ attempts: attempts.length, agents, manualCalls: manual }, 'Agency startup reaper recovered stranded rows');
    }
    return { attempts: attempts.length, agents };
  }

  /**
   * A media worker exited (`docs/scaling.md` §6.1, §5.7): close everything its sessions
   * owned. The startup rule narrowed to one slot: its process is dead, so every
   * non-terminal attempt reserved to one of `isDead`'s sessions, and every live soft-phone
   * call of one, is dead by definition, whatever its age. Agents are written `offline`
   * and their leases cleared, so a reconnect rehydrates them into `break`, as after a
   * restart. The caller re-forks the slot only after this resolves, so nothing new can be
   * owned by it meanwhile. Every write is state-guarded, so a racing path cannot
   * double-settle.
   */
  async reapSessions(isDead: (sessionId: string) => boolean): Promise<SessionReapReport> {
    const live = await agencyAttemptRepository.findNonTerminalOlderThan(new Date(Date.now() + 60_000));
    const ids = live.filter((a) => a.reserved_agent_id && isDead(a.reserved_agent_id)).map((a) => a.id);
    const reaped = ids.length > 0 ? await agencyAttemptRepository.reapByIds(ids) : [];
    await this.requeueReaped(reaped, 'startup');
    const sessionIds: string[] = [];
    for (const sessionId of (await agencyAgentSessionRepository.findLiveIds()).filter(isDead)) {
      // On `away_ring`: nothing of it was the dead worker's (no station, no media). Cleared and
      // written `offline`, its phone stopped ringing with no `ring_off` until the reconcile re-seeded it.
      const away = await (this.deps.onAwayRing?.(sessionId) ?? Promise.resolve(false)).catch(() => false);
      if (away) {
        log.info({ sessionId }, 'Slot reap: session on away-ring has no station or media there; left as it is');
        continue;
      }
      sessionIds.push(sessionId);
    }
    let manual: AgencyManualCallRecord[] = [];
    if (sessionIds.length > 0) {
      manual = await agencyManualCallRepository.reapOrphaned({ liveIds: [], sessionIds });
      await this.closeManualRows(manual, 'orphaned');
    }
    for (const sessionId of sessionIds) {
      await this.deps.clearAgent?.(sessionId).catch((err) => log.warn({ err, sessionId }, 'Could not clear a dead worker\'s agent lease'));
      await agencyAgentSessionRepository.setState(sessionId, 'offline')
        .catch((err) => log.warn({ err, sessionId }, 'Could not write a dead worker\'s agent offline'));
    }
    const callIds = reaped.map((a) => a.webrtc_call_id).filter((id): id is string => typeof id === 'string');
    return { attempts: reaped.length, manualCalls: manual.length, sessions: sessionIds.length, callIds };
  }

  /** Periodic sweeps: leaked attempts, lapsed wrap-ups and stranded contacts. */
  start(): void {
    if (this.timer) return;
    const pass = (): void => {
      // Independently caught. One sweep throwing must not skip the other — they
      // repair unrelated damage, and a failing leak sweep silently disabling the
      // auto-disposition sweep is how the 5pm-laptop case comes back.
      void this.sweepOnce().catch((err) => log.error({ err }, 'Agency reaper sweep failed'));
      void this.sweepLapsedWrapups().catch((err) =>
        log.error({ err }, 'Agency auto-disposition sweep failed'));
      void this.sweepStrandedContacts().catch((err) =>
        log.error({ err }, 'Agency stranded-contact sweep failed'));
      void this.sweepManualCalls().catch((err) =>
        log.error({ err }, 'Agency soft-phone sweep failed'));
    };
    this.timer = setInterval(() => {
      const before = this.deps.beforeSweep;
      if (!before) {
        pass();
        return;
      }
      void before().then(
        (ok) => {
          if (ok) pass();
          else log.warn('Agency reaper pass skipped: not every media worker reported what it is driving');
        },
        (err: unknown) => log.error({ err }, 'Agency reaper pre-sweep failed — pass skipped'),
      );
    }, SWEEP_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Sweep attempts that leaked in-process.
   *
   * **Age is a filter, not the decision.** An attempt is leaked when nothing owns
   * it, and there are two owners to ask, because there are two ways an attempt can
   * be legitimately alive:
   *
   * 1. **This replica is driving it** — `liveByAttempt`. Authoritative and free
   *    locally, and it is what makes a call inside the deferred-hangup grace
   *    window survive: the deferred hangup drops the agent's socket and keeps the carrier
   *    leg, so such a call has no browser leg attached and would look bridgeless
   *    to any check that asked about media instead of about ownership. The entry is
   *    removed only when the attempt settles, so the grace window is covered
   *    without a special case for it.
   * 2. **Some replica still holds the agent's station socket** — the Redis
   *    ownership key, via `ownerOf`. This is the arm that survives scale-out:
   *    `liveByAttempt` is per-process, so on the day there are two replicas a
   *    map-only check would have replica A reap replica B's live conversations.
   *    The reaper's rule is "non-terminal and owned by a replica whose heartbeat is
   *    gone", and this is that clause.
   *
   * Redis is asked rather than `agency_agent_sessions.last_heartbeat` **because
   * that column is never renewed** — `AgencyAgentSessionRepository.heartbeat()`
   * exists and has no callers; the station ping renews the Redis key and the Redis
   * lease and never touches the row: liveness does not come from that table, the
   * authority is the Redis ownership key. A sweep
   * built on that column would have excluded almost nothing while looking exactly
   * like a working guard.
   *
   * The owned set is snapshotted **before** the query on purpose. Anything that
   * stops being owned between the snapshot and the write survives one more cycle,
   * which is the harmless direction; the reverse ordering would let an attempt
   * registered in that instant be reaped.
   *
   * First, and outside both arms, the attempts the dialer reported it could not
   * end ({@link AgencyReaperDeps.unrecordedEnds}).
   */
  async sweepOnce(): Promise<number> {
    const unrecorded = await this.reapUnrecordedEnds();
    const owned = new Set(this.deps.activeAttemptIds());
    const cutoff = new Date(Date.now() - LEAK_THRESHOLD_MS);
    const candidates = await agencyAttemptRepository.findNonTerminalOlderThan(cutoff);
    if (candidates.length === 0) return unrecorded;

    const leaked: string[] = [];
    for (const attempt of candidates) {
      if (owned.has(attempt.id)) continue;
      if (attempt.reserved_agent_id && (await this.isAgentHeldSomewhere(attempt.reserved_agent_id))) {
        continue;
      }
      leaked.push(attempt.id);
    }
    if (leaked.length === 0) return unrecorded;

    // Re-guarded on `state` inside the UPDATE, so an attempt that settled between
    // the SELECT above and this write is left alone (the bridge lifecycle's
    // `ended` handler is the single writer of a terminal row, and this must never
    // be a second one).
    const reaped = await agencyAttemptRepository.reapByIds(leaked);
    await this.requeueReaped(reaped, 'leak');
    if (reaped.length > 0) {
      log.warn(
        { count: reaped.length, candidates: candidates.length, skippedAsLive: candidates.length - leaked.length },
        'Agency reaper swept leaked attempts',
      );
    }
    return unrecorded + reaped.length;
  }

  /**
   * End the attempts the dialer could not write `ended`, whatever their age and
   * whoever holds their agent's station: the dialer saw them end, so nothing is
   * driving them. `reapByIds`' live-state guard leaves alone any that was written
   * terminal meanwhile. The ids are forgotten only once the write succeeded, so a
   * database still failing keeps them for the next sweep.
   *
   * The contact is dialable at once: the end is known, so the outcome-unknown rule that
   * the other reaps take from the row ({@link reapedRedialNotBefore}: dialled, never
   * answered) does not fit here. A no-answer attempt matches that shape, and holding its
   * contact for 15 minutes after a transient write failure would stall a campaign near
   * the end of its list on a call that is over. The one exception is a dial the dialer
   * itself reported outcome-unknown: the carrier may still place it, so it keeps the rule.
   */
  private async reapUnrecordedEnds(): Promise<number> {
    const ends = this.deps.unrecordedEnds?.entries() ?? [];
    if (ends.length === 0) return 0;
    const ids = ends.map((e) => e.attemptId);
    const outcomeUnknown = new Set(ends.filter((e) => e.dialOutcomeUnknown).map((e) => e.attemptId));
    const reaped = await agencyAttemptRepository.reapByIds(ids);
    this.deps.unrecordedEnds?.forget(ids);
    await this.requeueReaped(reaped, 'leak', (id) => outcomeUnknown.has(id));
    if (reaped.length > 0) {
      log.warn({ count: reaped.length }, 'Agency reaper ended attempts the dialer could not record');
    }
    return reaped.length;
  }

  /**
   * Is this agent's station socket held by *any* replica?
   *
   * Fails **closed** — a Redis error is reported as "held", so the attempt is not
   * reaped. The cost of that is a leaked attempt surviving until Redis recovers;
   * the cost of the other choice is hanging up on live customers whenever Redis
   * hiccups, and returning their contacts to the roster to be called again.
   */
  private async isAgentHeldSomewhere(sessionId: string): Promise<boolean> {
    try {
      return (await this.deps.ownerOf(sessionId)) !== null;
    } catch (err) {
      log.warn({ err, sessionId }, 'Could not resolve station ownership — treating agent as live');
      return true;
    }
  }

  /**
   * Close conversations whose wrap-up lapsed with nothing written up.
   *
   * **Otherwise one agent closing their laptop at 5pm strands a contact forever**,
   * and nothing else in the system releases a contact from `connected`: the
   * disposition route is the only path out, so an un-dispositioned contact is
   * parked permanently and the campaign can never reach `completed`.
   *
   * **Lapsed is not abandoned while the agent is still there.** A wrap-up held for a
   * required outcome has no time limit, so its clock runs out with the agent still on
   * the outcome screen; the query spares it while their session reads `wrapup` (or
   * `offline` for less than {@link WRAPUP_HOLD_STATION_GONE_MS}) and has not left. Closed
   * under them, every Save was refused and the agent could neither save, take the next
   * call nor leave.
   *
   * Two arms, and the distinction between them is the point:
   *
   * - **A disposition was owed and never came** ⇒ stamp `no_disposition`. It is an
   *   admission of absence, which is why `dispositionRefusal` treats it as
   *   "auto-closed" rather than "already dispositioned" and tells the agent a
   *   different thing.
   * - **A disposition was never owed** ⇒ release the contact and write **no**
   *   code. `requiresDisposition` returns false for a campaign with an empty
   *   catalog, and stamping such a contact `no_disposition` would record an
   *   agent's failure to do something nobody asked of them, and would poison the
   *   retry decision that reads it.
   *
   *   This arm is mostly a **safety net rather than a rescue**, and
   *   the difference is worth knowing before trusting it: an empty-catalog
   *   campaign does not park its contacts in `connected` at bridge time, so by
   *   the time a wrap-up lapses the `ended` handler's outcome policy has normally
   *   released the contact already and the read does not find it. What it still
   *   genuinely rescues is the contact stranded by a catalog that changed
   *   mid-flight — parked `connected` under the old one, owed nothing under the
   *   new — which no other path would ever release.
   *
   * Every write is conditional on the row still being what the read found
   * (`closeLapsedWrapup`, one statement for the stamp and the release), and only a
   * write that landed is counted: a contact that moved on in between belongs to
   * whatever moved it.
   *
   * The catalog comes off the joined campaign row and is **never defaulted**:
   * `requiresDisposition(outcome, undefined)` returns *true*, so passing nothing
   * would auto-disposition every campaign including those that never wanted one.
   */
  async sweepLapsedWrapups(): Promise<number> {
    const rows = await agencyAttemptRepository.findLapsedWrapups(
      WRAPUP_LAPSE_GRACE_MS / 1000, undefined, WRAPUP_HOLD_STATION_GONE_MS / 1000);
    if (rows.length === 0) return 0;
    const now = new Date();
    let closed = 0;
    const gates = new Map<string, Promise<boolean>>();

    for (const row of rows) {
      // Explicitly the campaign's own catalog. `?? undefined` would flip an
      // unconfigured campaign from "never owed one" to "owed one".
      // A wrap-up redial owes the conversation's outcome whatever its own, so it is
      // asked, and routed, as the `connected` call it continues.
      const conversationOutcome = row.redial_number > 0 ? 'connected' : row.outcome;
      const owed = requiresDisposition(conversationOutcome, row.campaign_disposition_catalog ?? []);

      // With no disposition recorded, the OUTCOME policy decides. The auto-close is
      // one of exactly two cases the precedence rule names as falling to the outcome
      // policy, which is why it routes here rather than hard-coding a state.
      //
      // `contact_attempt_count` is passed WITHOUT adding one: this path does not
      // bump (see below), so the stored budget is already the post-attempt count the
      // policy is defined on. The dial path is the opposite — it bumps, and passes
      // the post-bump value.
      const decision = resolveRetryDecision(
        row.campaign_retry_policy, conversationOutcome, now, row.contact_attempt_count,
      );
      // The stamp and the release are ONE guarded statement, and it writes only while
      // the attempt and the contact are still what the read above found (no write-up
      // yet, the contact still parked `connected` for THIS attempt). The read and this
      // write were once a SELECT and two unconditional writes: a contact the agent's
      // disposition released, and pacing re-claimed, in between was pulled out from
      // under its new call and given this attempt's outcome. No `bump_attempt`: the
      // attempt was counted when it ended, and bumping here would charge a contact
      // twice for one dial (the disposition route does not bump either).
      //
      // ── The automation hook (docs/integrations.md MV44) ──────────────────────────
      // The automatic close is an outcome a `call.dispositioned` rule may name (MV24): with the
      // flag on (read first, failing open, MV47) the close and the call's runs are one transaction
      // (`onClosed`, behind a savepoint), so a close that rolls back leaves no run and the next
      // sweep, finding the row unchanged, closes and enqueues again. Only when a code is stamped:
      // a close that owed nothing writes no outcome and fires nothing.
      const close = {
        attemptId: row.id,
        contactId: row.contact_id,
        dispositionCode: owed ? AUTO_DISPOSITION_CODE : null,
        contactState: decision.contactState,
        lastOutcome: row.outcome,
        nextAttemptAt: decision.nextAttemptAt ?? null,
        suppressedReason: decision.suppressedReason ?? null,
        // The close re-checks the hold the read applied, with the same grace.
        stationGoneSeconds: WRAPUP_HOLD_STATION_GONE_MS / 1000,
      };
      // The flag is read once per account in a sweep, however many of its wrap-ups lapsed.
      const account = `${row.tenant_id}:${row.account_id}`;
      const automationGate = owed && row.campaign_has_rules
        ? await (gates.get(account) ?? gates.set(account, readAutomationGate(row.tenant_id, row.account_id)).get(account)!)
        : false;
      const landed = await (automationGate
        ? agencyAttemptRepository.closeLapsedWrapup(close, {
          onClosed: async (client) => { await enqueueOutcomeRuns(client, row.id, 'lapsed_wrapup'); },
        })
        : agencyAttemptRepository.closeLapsedWrapup(close))
        .catch((err) => {
          log.error({ err, attemptId: row.id, contactId: row.contact_id }, 'Failed to close a lapsed wrap-up — the next sweep retries it');
          return undefined;
        });
      if (landed === undefined) continue;
      // Null: the row moved on since the read (an agent's real write-up, a contact
      // released and claimed again, a newer call parked on it). Whatever moved it owns
      // it now; nothing was written and nothing is counted.
      if (landed === null) {
        log.info({ attemptId: row.id, contactId: row.contact_id }, 'Lapsed wrap-up moved on before it was closed — left as it is');
        continue;
      }
      if (landed.state !== decision.contactState) {
        log.warn(
          { contactId: row.contact_id, requestedState: decision.contactState, state: landed.state, suppressedReason: landed.suppressed_reason },
          'Refused a state transition on a DNC-suppressed contact — the row stays suppressed',
        );
      }
      closed++;
      log.info(
        {
          attemptId: row.id,
          contactId: row.contact_id,
          dispositionOwed: owed,
          contactState: landed.state,
          retryReason: decision.reason,
        },
        owed ? 'Wrap-up lapsed — auto-dispositioned' : 'Wrap-up lapsed with no disposition owed — contact released',
      );
    }

    if (closed > 0) log.warn({ count: closed }, 'Agency reaper closed lapsed wrap-ups');
    return closed;
  }

  /**
   * Requeue contacts stranded `in_flight` behind terminal attempts.
   *
   * The attempt sweeps start from an attempt: a non-terminal one (`sweepOnce`) or
   * an ended `connected` one whose wrap-up lapsed. A contact whose attempt WAS
   * ended but whose own settlement never landed — the dialer's contact write
   * throwing after the attempt row was written, or a process dying in between —
   * is visible to neither, and stays `in_flight` forever: `claimDialable` never
   * re-claims it and the campaign can never reach zero outstanding. So this sweep
   * starts from the contact (`findStrandedInFlight`).
   *
   * Requeued exactly as a reaped attempt's contact is ({@link requeueOrphanedContact}):
   * on the our-fault ledger, never the customer's allowance, because whether the
   * failed settlement had already charged it is not knowable from here, and the
   * our-fault bound is what keeps a repeatedly failing write from redialling
   * someone without limit.
   *
   * ── Not dialable early: the outcome-unknown hold survives a failed write ──
   *
   * The contact of a dial whose outcome is unknown is held 15 minutes
   * (`holdOutcomeUnknownContact`, the soft phone's settle); when that write fails the
   * contact stays `in_flight` and lands here after only {@link STRANDED_CONTACT_THRESHOLD_MS}.
   * There is no attempt to ask, so the requeue reads the contact's dials itself
   * (`holdUnknownDialsMs`, in the same statement): any sent, never answered and not ended by
   * a carrier answer keeps it until `dialed_at` + {@link DIAL_OUTCOME_UNKNOWN_REDIAL_DELAY_MS}.
   * Requeuing at once cut that hold to about five minutes, inside which the carrier may
   * still ring the customer.
   */
  async sweepStrandedContacts(): Promise<number> {
    const cutoff = new Date(Date.now() - STRANDED_CONTACT_THRESHOLD_MS);
    const stranded = await agencyContactRepository.findStrandedInFlight(cutoff);
    for (const contact of stranded) {
      await this.requeueOrphanedContact(contact.id, null, 'stranded', {
        tenantId: contact.tenant_id, campaignId: contact.campaign_id,
      }, new Date(), DIAL_OUTCOME_UNKNOWN_REDIAL_DELAY_MS);
    }
    if (stranded.length > 0) {
      log.warn({ count: stranded.length }, 'Agency reaper requeued contacts stranded in_flight');
    }
    return stranded.length;
  }

  /**
   * The soft phone's two sweeps (docs/softphone.md §4.1 steps 8 and 10).
   *
   * - **Orphans** (`reapOrphaned`): at startup every non-terminal manual call (no
   *   process can own one); periodically the ones this process is not driving
   *   (`manual.activeIds()`) and older than {@link LEAK_THRESHOLD_MS}, so a call
   *   being placed right now is never reaped. One that never bridged is settled in
   *   the same statement; one that bridged stays awaiting its outcome (the agent
   *   can still write it up after reconnecting), its contact claim KEPT.
   * - **Lapses** (`lapseUnsettled`): an ended call with no outcome after
   *   `SOFTPHONE_OUTCOME_LAPSE_MS`, or whose session left, is closed (a bridged one
   *   `no_disposition`); one that never bridged, after only
   *   `MANUAL_UNANSWERED_SETTLE_GRACE_MS` (the dialer's own settle failed).
   *
   * Both return rows and release nothing; here, for every row that is now settled,
   * its claimed contact is settled as any call closed without an outcome is
   * (`manual-settlement.ts`): a dial the carrier never saw gives the claim back
   * uncharged; a placed one is charged and the tag's retry policy decides — a lapsed
   * `connected` call `completed` by the default policy, an unbridged orphan back on
   * the roster on the our-fault ledger, as {@link requeueOrphanedContact} does for an
   * attempt. `manual.onClosed` clears the Redis claim. Each closed
   * row gets an `audit_logs` system event (`agency_manual_call.orphaned` /
   * `.lapsed`, actor `system:agency-reaper`): nobody pressed anything, and the
   * record of why a call ended or a contact was given back is the audit question.
   *
   * Never throws: a failing half is logged and the other half still runs.
   */
  async sweepManualCalls(opts: { startup?: boolean } = {}): Promise<{ orphaned: number; lapsed: number }> {
    let orphaned: AgencyManualCallRecord[] = [];
    let lapsed: AgencyManualCallRecord[] = [];
    try {
      if (opts.startup) {
        orphaned = await agencyManualCallRepository.reapOrphaned({ liveIds: [] });
      } else if (this.deps.manual) {
        orphaned = await agencyManualCallRepository.reapOrphaned({
          liveIds: this.deps.manual.activeIds(),
          createdBefore: new Date(Date.now() - LEAK_THRESHOLD_MS),
        });
      }
    } catch (err) {
      log.error({ err }, 'Soft-phone orphan sweep failed');
    }
    try {
      lapsed = await agencyManualCallRepository.lapseUnsettled();
    } catch (err) {
      log.error({ err }, 'Soft-phone lapse sweep failed');
    }
    await this.closeManualRows(orphaned, 'orphaned');
    await this.closeManualRows(lapsed, 'lapsed');
    if (orphaned.length > 0 || lapsed.length > 0) {
      log.warn({ orphaned: orphaned.length, lapsed: lapsed.length }, 'Agency reaper closed soft-phone calls');
    }
    return { orphaned: orphaned.length, lapsed: lapsed.length };
  }

  private async closeManualRows(rows: readonly AgencyManualCallRecord[], why: 'orphaned' | 'lapsed'): Promise<void> {
    if (rows.length === 0) return;
    for (const row of rows) {
      let settled: NoOutcomeSettled | null = null;
      if (row.settled_at !== null && row.contact_claimed) {
        settled = await noOutcomeSettlementFor(row)
          .then((settlement) => (settlement ? applyNoOutcomeSettlement(row, settlement) : null))
          .catch((err) => {
            log.error({ err, manualCallId: row.id }, 'Failed to settle a soft-phone contact claim — the stranded-contact sweep requeues it');
            return null;
          });
      }
      auditLogger.log({
        ...(row.webrtc_call_id ? { callId: row.webrtc_call_id } : {}),
        tenantId: row.tenant_id,
        accountId: row.account_id,
        eventType: `agency_manual_call.${why}`,
        eventCategory: 'call',
        severity: 'warn',
        actor: 'system:agency-reaper',
        eventData: {
          manual_call_id: row.id,
          session_id: row.session_id,
          agent_user_id: row.agent_user_id,
          campaign_id: row.campaign_id,
          contact_id: row.contact_id,
          settled: row.settled_at !== null,
          bridged: row.bridged_at !== null,
          disposition_code: row.disposition_code,
          // Where the claimed contact went, and which ledger paid: `none` for a dial
          // the carrier never saw (claim given back), else the retry policy's answer.
          contact_state: settled?.state ?? null,
          contact_charged: settled?.charge ?? null,
        },
      });
    }
    await this.deps.manual?.onClosed(rows).catch((err) =>
      log.error({ err, count: rows.length }, 'Failed to release the Redis claims of swept soft-phone calls'));
  }

  /**
   * Return reaped attempts' contacts to the roster. Unless `endUnknown` says that an attempt's end
   * is known, a dial that was never answered may still ring: it keeps its hold
   * ({@link reapedRedialNotBefore}) and its charge ({@link unknownDialChargeOf}).
   */
  private async requeueReaped(
    attempts: readonly AgencyCallAttemptRecord[],
    source: 'startup' | 'leak',
    endUnknown: (attemptId: string) => boolean = () => true,
  ): Promise<void> {
    // Read once for all of them: this is the crash recovery path, and they belong to few campaigns.
    const campaigns: CampaignsRead = new Map();
    for (const attempt of attempts) {
      const unknown = endUnknown(attempt.id);
      await this.requeueOrphanedContact(attempt.contact_id, attempt.id, source, {
        tenantId: attempt.tenant_id, campaignId: attempt.campaign_id,
      }, unknown ? reapedRedialNotBefore(attempt) : new Date(), null,
      unknown ? await this.unknownDialChargeOf(attempt, campaigns) : null);
    }
  }

  /**
   * What a reaped attempt's dial costs the contact when it died with its outcome unknown on a
   * carrier that counts such a dial as an attempt (docs/gossip.md §5: the process may have been
   * killed with the person's phone ringing). Null for any other attempt or carrier, and when the
   * campaign cannot be read: the our-fault ledger, with the same hold.
   */
  private async unknownDialChargeOf(
    attempt: Pick<AgencyCallAttemptRecord, 'id' | 'campaign_id' | 'dialed_at' | 'answered_at' | 'bridged_at'>,
    campaigns: CampaignsRead,
  ): Promise<UnknownDialCharge | null> {
    if (!attempt.dialed_at || attempt.answered_at || attempt.bridged_at) return null;
    try {
      let campaign = campaigns.get(attempt.campaign_id);
      if (campaign === undefined) {
        campaign = await agencyCampaignRepository.findById(attempt.campaign_id);
        campaigns.set(attempt.campaign_id, campaign);
      }
      return campaign && carrierChargesUnknownDials(campaign.telephony_provider) ? unknownDialCharge(campaign.retry_policy) : null;
    } catch (err) {
      log.warn({ err, attemptId: attempt.id }, 'Could not read the campaign of a reaped dial, charging the our-fault ledger');
      return null;
    }
  }

  /**
   * Return a reaped attempt's contact to the roster, if it is still that attempt's.
   *
   * Shared by every reap path (and the stranded-contact sweep) so the
   * retry-allowance rule below cannot be true in one and quietly absent in another.
   *
   * ── Only a contact the reaped attempt still holds ────────────────────────
   *
   * The check and the write are ONE statement
   * (`AgencyContactRepository.requeueOrphaned`), never a read here and a write after.
   * A reap lands a while after the attempt stopped being driven (the sweeps up to a
   * minute later), and by then the contact may be someone else's: the dialer's abandon
   * path ends the attempt and unclaims the contact as two writes, so when only the
   * first fails the contact is back on the roster, and pacing or a soft-phone call can
   * claim and dial it before the sweep. Writing `pending` regardless pulled that contact
   * out from under its new live attempt (claimable again mid-call), or reopened one the
   * new attempt had already settled. Now a contact that has moved on (a newer attempt, a
   * soft-phone claim, `pending` already, or settled) is left exactly as it is, and
   * nothing is charged to it.
   */
  private async requeueOrphanedContact(
    contactId: string,
    /** The attempt the caller just reaped; null for the stranded-contact sweep, which has none. */
    reapedAttemptId: string | null,
    source: 'startup' | 'leak' | 'stranded',
    /**
     * Label set for `agency_our_fault_retirement_total` ({@link countOurFaultRetirement}), taken from the attempt
     * (or, for the stranded-contact sweep, contact) row the caller is already
     * holding.
     *
     * Threaded rather than looked up: this runs in a loop over reaped attempts,
     * and a per-contact query to label a counter would put a read on the crash
     * recovery path to serve telemetry.
     *
     * **Required, and it was briefly optional for a reason that did not survive
     * review.** The first version declared it `scope?` and fell back to
     * `'unknown'` labels, on the argument that an unlabelled increment beats a
     * missing one. That fallback was unreachable: this method is private, and
     * every call site iterates rows that carry both fields. So the option only
     * bought a dead branch and a
     * commit message describing behaviour that cannot occur. If a future caller
     * genuinely cannot supply the scope, make that a deliberate decision here
     * rather than inheriting a silent `'unknown'` series.
     */
    scope: { tenantId: string; campaignId: string },
    /**
     * When the contact may be dialled again: now, unless the reaped attempt's dial outcome
     * is unknown ({@link reapedRedialNotBefore}). The stranded-contact sweep has no attempt
     * to ask and passes now.
     */
    notBefore: Date = new Date(),
    /**
     * The stranded-contact sweep's: the requeue reads the contact's own dials and holds it
     * this long after any that may still be placed (`requeueOrphaned`'s `holdUnknownDialsMs`).
     */
    holdUnknownDialsMs: number | null = null,
    /** Set: the dial may have rung the person and spends one of their attempts ({@link unknownDialChargeOf}). */
    charge: UnknownDialCharge | null = null,
  ): Promise<void> {
    // ── The our-fault ledger, and its bound ──────────────────────────────────
    //
    // NOT `attempt_count`, and that is a product decision rather than an
    // oversight: **our crash must not consume the customer's retry allowance.**
    // With `max_attempts: 3`, three server restarts would otherwise exhaust a
    // contact and mark them `exhausted` having never been spoken to — silent
    // contact loss behind a plausible-looking audit trail. (`attempt_number` is
    // derived from the attempts table, so `attempt_count` is purely the retry
    // budget; do not "fix" a future numbering problem by bumping here.)
    //
    // The other half is the bound: if our crashes cost the contact NOTHING, a
    // replica crash-looping on one contact requeues that number without limit —
    // the same unbounded repeat-dial exposure the dial path's agent-drop skip
    // opens, and it is regulated regardless of which of our faults caused it.
    // ONE principle applies in both places, and `resolveOurFaultRedial`'s bound
    // (`ourFaultRedialBound`) is the one ceiling both obey; only the BOUND is
    // taken from it. The requeue deliberately does not take the dial path's
    // cool-off: crash recovery wants the contact dialable as soon as the roster
    // reaches it. The one exception is `notBefore`, and it is not a cool-off but
    // the carrier rule: a dial sent and never answered may still be placed by
    // the carrier, so it waits out DIAL_OUTCOME_UNKNOWN_REDIAL_DELAY_MS from its
    // `dialed_at`.
    //
    // Note for the disposition policy: an orphaned attempt is not uniformly "never
    // happened". The reaper sweeps `ringing`/`answered`/`bridged` too, and those
    // customers' phones did ring. Reaping overwrites `state`, but `dialed_at`,
    // `answered_at` and `bridged_at` survive — so the retry policy can charge
    // for an attempt that reached the customer and spare one that never left.
    //
    // A contact marked DNC before the replica died stays `suppressed`: the
    // statement keeps it, as `markState` does.
    const landed = await agencyContactRepository
      .requeueOrphaned(contactId, {
        reapedAttemptId,
        notBefore: charge ? new Date(Math.max(notBefore.getTime(), Date.now() + charge.delayMs)) : notBefore,
        outcome: 'orphaned',
        ...(charge
          ? { bound: charge.bound, retiredState: charge.retiredState, spendsAttempt: true }
          : { bound: ourFaultRedialBound(null, 'orphaned'), retiredState: OUR_FAULT_RETIRED_STATE }),
        holdUnknownDialsMs,
      })
      .catch((err) => {
        // Nothing was written. A contact still `in_flight` is the stranded-contact
        // sweep's on a later pass.
        log.error({ err, contactId, reapedAttemptId, source }, 'Failed to requeue orphaned contact');
        return undefined;
      });
    if (landed === undefined) return;
    if (landed === null) {
      log.info(
        { contactId, reapedAttemptId, source },
        'Orphaned contact has moved on since its attempt (requeued, re-claimed or settled) — left as it is',
      );
      return;
    }

    if (landed.state === 'suppressed') {
      log.warn({ contactId, source }, 'Refused to requeue a DNC-suppressed contact — the row stays suppressed');
      return;
    }
    if (landed.state === OUR_FAULT_RETIRED_STATE) {
      /**
       * ── The SECOND producer of our-fault retirements ──────────────────────
       *
       * `agency_our_fault_retirement_total` shipped with the dialer as its only
       * producer, and its help claimed to count every contact retired by this
       * ledger. It did not: **this path retires them too**, after a crash or a
       * leaked attempt, and those were invisible — so the series undercounted
       * exactly the population it named. That is the same defect class the
       * counter was added to fix, reintroduced one module over.
       *
       * `outcome: 'orphaned'` is what separates the two causes on the dashboard:
       * `agent_disconnected`/`canceled` point at agent workstations and our
       * teardown paths, `orphaned` points at replica crashes and leaks. Both
       * retire a real person we never reached.
       *
       * Counted only when the retirement actually LANDED: the statement returns
       * the state it wrote, so a DNC-suppressed row (kept `suppressed`), a
       * contact that had moved on (nothing written) and a rejected write all
       * count nothing.
       */
      // The counter and the campaign's pacing history (`our_fault_retired`), together.
      await countOurFaultRetirement({
        tenant_id: scope.tenantId,
        campaign_id: scope.campaignId,
        outcome: 'orphaned',
      });
      log.warn(
        { contactId, source, ourFaultUsed: landed.our_fault_attempts },
        'Our-fault redial bound reached — orphaned contact retired without spending its retry allowance',
      );
    }
  }
}
