import type { WebSocket } from 'ws';
import { AGENCY_STATION_CLOSE } from '@magick-agency/contracts/agency';
import { createChildLogger } from '@magick-agency/observability';
import {
  agencyAgentSessionRepository,
  type AgencySessionWithSeat,
} from '../db/repositories/agency.repository.js';
import type { AgencyAgentSessionRecord } from '../db/models/agency.model.js';
import { platformAuditLogger } from '../audit/platform/audit-logger.js';
import { SYSTEM_AUDIT_ACTOR } from '../audit/platform/audit-actor.js';
import { afterSessionLeft, type SessionEndRuntime } from './session-end.js';

const log = createChildLogger({ component: 'agency-station-seat-guard' });

/*
 * SEC29: a person removed from an organisation (or from the account their session is on) stops
 * working there at once, not when they next press Leave.
 *
 * ── Before ───────────────────────────────────────────────────────────────────
 * A removal dropped the cached membership, so every HTTP request of theirs answered 403, but an
 * open station socket is not an HTTP request: pacing kept reserving the agent and putting customers
 * through to them, and the station's presence renewal re-checked only `left_at`. AX9 said so ("a
 * call already live finishes: nothing touches a station session") as a default pending Manas.
 *
 * ── Now ──────────────────────────────────────────────────────────────────────
 *  1. **Pacing** offers them nothing from the next tick (SEC30, `findLiveForCampaign`'s
 *     `seat_active`), whatever happens below.
 *  2. **On the change**: the membership-change subscriber (`bootstrap/agency.ts`; with media workers
 *     each worker, through the primary's `listen.revoke` relay) calls {@link recheckUser}: the agent's
 *     live session in that organisation is read with whether a seat still reaches it
 *     (`findByIdWithSeat`). Still reached (another seat covers the account): nothing. Otherwise
 *     {@link StationSeatGuard.seatGone}.
 *  3. **The backstop**: the station's presence renewal (every app `ping`, a console's throttled pong:
 *     about every 10 s) reads the same row in place of its plain read, so a change whose
 *     notification was lost (a failed subscriber, a worker restarting) is caught within one renewal.
 *
 * ── Ending it: a live call finishes first ────────────────────────────────────
 * A customer on the line is never dropped by an admin's click. While the session holds anything in
 * flight (a live campaign attempt, a wrap-up redial being placed, a soft-phone call, an inbound call
 * offered or connected: the same things the agent's own Leave waits for; and, read from the shared
 * lease so a media worker sees them too, a lease `reserved` or `on_call` or an inbound call claimed
 * by the session) the end is deferred and
 * looked at again every {@link SEAT_GONE_RETRY_MS}, and pacing offers nothing new meanwhile. Once
 * nothing is in flight the session is ended as Leave ends it: the lease cleared, the row left (an
 * open wrap-up is settled by its own lapse, as after a Leave), Need help closed, the station
 * detached; an away phone is told (`ring_off`, `left`); then the station socket is closed 4404
 * (`access_removed`), which both clients already read as "this session is over, do not retry".
 * The end is audited as `agency_session.left` by the system, with `reason: access_removed`.
 *
 * A session with no station attached here: in one process (or the primary) it is ended only when no
 * station is attached anywhere and nothing is in flight (OS7's rule, `nothingInFlight`); otherwise
 * the process holding the station ends it. A media worker never ends a station it does not hold.
 *
 * ── Signed out of every device (SEC34) ──────────────────────────────────────
 * "Sign out of all devices" (the person's own, or an admin's for someone they manage) ends the
 * person's stations the same way, through the same three paths: the routes tell the subscribers for
 * each organisation the person holds a seat in (`signInsRevoked`), pacing skips a session whose
 * agent was signed out since it began (`signed_out`), and the presence renewal reads the same
 * column. The close is 4404 with reason `signed_out`, the audit row's reason the same.
 *
 * Total: never throws; a failure is logged and the next renewal tries again.
 */

/** How often a deferred end (something in flight) is looked at again. */
export const SEAT_GONE_RETRY_MS = 2_000;

/** The close reason sent with 4404 when a station is ended because its seat went (SEC29). */
export const ACCESS_REMOVED_CLOSE_REASON = 'access_removed';

/**
 * The close reason sent with 4404 when a station is ended because its agent was signed out of every
 * device (SEC34). Both clients stop on 4404 whatever the reason; their next request is refused
 * `401 session_revoked`, which signs them out with "You have been signed out. Please sign in again."
 */
export const SIGNED_OUT_CLOSE_REASON = 'signed_out';

/** Why the guard ends a station: also the 4404's reason and the audit row's. */
export type StationEndReason = typeof ACCESS_REMOVED_CLOSE_REASON | typeof SIGNED_OUT_CLOSE_REASON;

/**
 * Why a live session may no longer go on (null: it may): its seat gone (SEC29), else its agent
 * signed out everywhere since it began (SEC34). Only an explicit value counts, so a row read
 * without the columns (a test double, the plain read) is never ended.
 */
export function stationAccessGone(
  session: { seat_active?: boolean; signed_out?: boolean },
): StationEndReason | null {
  if (session.seat_active === false) return ACCESS_REMOVED_CLOSE_REASON;
  if (session.signed_out === true) return SIGNED_OUT_CLOSE_REASON;
  return null;
}

/** What the guard reads of the runtime: ending a session (as Leave does) and the local station's socket. */
export interface StationSeatRuntime extends SessionEndRuntime {
  stations: SessionEndRuntime['stations'] & {
    socketFor(sessionId: string): WebSocket | undefined;
  };
  agents: SessionEndRuntime['agents'] & {
    /** The inbound call the session holds (Redis, so a media worker sees what the primary connected). */
    inboundCallOf?(sessionId: string): Promise<string | null>;
  };
}

/** Lease states in which a call is being placed, ringing or talking: the end waits. */
const BUSY_LEASE_STATES: ReadonlySet<string> = new Set(['reserved', 'on_call']);

/** The statements the guard runs. */
export interface StationSeatRepo {
  findLiveForAgent(tenantId: string, agentUserId: string): Promise<AgencyAgentSessionRecord | null>;
  findByIdWithSeat(id: string): Promise<AgencySessionWithSeat | null>;
  leave(id: string): Promise<void>;
}

export interface StationSeatGuardOptions {
  /**
   * Whether this process may end a session whose station it does not hold (when none is attached
   * anywhere and nothing is in flight). True in one process and in the primary; false in a media
   * worker, which only ever ends its own stations.
   */
  endDetached: boolean;
  retryMs?: number;
  repo?: StationSeatRepo;
}

export type SeatGoneOutcome = 'ended' | 'deferred' | 'kept';

export class StationSeatGuard {
  private readonly retryMs: number;
  private readonly repo: StationSeatRepo;
  private readonly retries = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly inProgress = new Map<string, Promise<SeatGoneOutcome>>();
  private stopped = false;

  constructor(private readonly runtime: StationSeatRuntime, private readonly options: StationSeatGuardOptions) {
    this.retryMs = options.retryMs ?? SEAT_GONE_RETRY_MS;
    this.repo = options.repo ?? agencyAgentSessionRepository;
  }

  /**
   * A person's membership in `tenantId` was revoked or narrowed, or their sign-ins were revoked
   * (SEC34): end their live session there if no seat reaches it any more, or it began before they
   * were signed out everywhere. Never throws.
   */
  async recheckUser(tenantId: string, userId: string): Promise<SeatGoneOutcome> {
    try {
      const live = await this.repo.findLiveForAgent(tenantId, userId);
      if (!live) return 'kept';
      const session = await this.repo.findByIdWithSeat(live.id);
      const reason = session && !session.left_at ? stationAccessGone(session) : null;
      if (!session || !reason) return 'kept';
      return await this.seatGone(session, reason);
    } catch (err) {
      log.warn({ err, tenantId, userId }, 'Could not re-check an agent\'s station after a membership change — the presence renewal will');
      return 'kept';
    }
  }

  /**
   * The session's seat is gone (the caller read `seat_active: false`), or its agent was signed out
   * everywhere (`signed_out`, `reason` {@link SIGNED_OUT_CLOSE_REASON}): end it now when nothing is
   * in flight, else look again shortly. One end at a time per session. Never throws.
   */
  seatGone(session: AgencyAgentSessionRecord, reason: StationEndReason = ACCESS_REMOVED_CLOSE_REASON): Promise<SeatGoneOutcome> {
    const running = this.inProgress.get(session.id);
    if (running) return running;
    const run = this.end(session, reason)
      .catch((err: unknown) => {
        log.warn({ err, sessionId: session.id }, 'Could not end a station whose seat was removed — the next renewal tries again');
        return 'kept' as const;
      })
      .finally(() => this.inProgress.delete(session.id));
    this.inProgress.set(session.id, run);
    return run;
  }

  /** No more retries (shutdown, tests). */
  stop(): void {
    this.stopped = true;
    for (const t of this.retries.values()) clearTimeout(t);
    this.retries.clear();
  }

  private inFlight(sessionId: string): boolean {
    const { runtime } = this;
    return runtime.dialer.hasLiveAttempt(sessionId)
      || runtime.dialer.hasRedialInFlight(sessionId)
      || runtime.softphone.hasLiveCall(sessionId)
      || Boolean(runtime.inbound?.findCallForSession(sessionId));
  }

  /**
   * {@link inFlight}, plus what only the shared lease shows: a media worker holds the station but
   * not the inbound connector (the primary's), so an inbound call put through to it is seen here as
   * the lease's `on_call` and its inbound claim.
   */
  private async busy(sessionId: string, lease: { state: string } | null): Promise<boolean> {
    if (this.inFlight(sessionId)) return true;
    if (lease && BUSY_LEASE_STATES.has(lease.state)) return true;
    return Boolean(await this.runtime.agents.inboundCallOf?.(sessionId));
  }

  private async end(session: AgencyAgentSessionRecord, reason: StationEndReason): Promise<SeatGoneOutcome> {
    const { runtime } = this;
    const id = session.id;
    const socket = runtime.stations.socketFor(id);
    if (!socket && !this.options.endDetached) return 'kept';
    const lease = await runtime.agents.get(id);
    if (!socket) {
      // OS7's rule: no station anywhere and nothing in flight (`unknown` presence keeps it); a lease
      // beyond `offline` / `break` (a ring in flight to an away phone included) holds it too.
      if (this.inFlight(id) || (await runtime.stations.stationPresence(id)) !== 'absent') return 'kept';
      if (lease && lease.state !== 'offline' && lease.state !== 'break') return 'kept';
    } else if (await this.busy(id, lease)) {
      this.retryLater(id);
      log.info({ sessionId: id, reason }, 'Seat removed or signed out while a call is live: the station ends once the call is over (SEC29)');
      return 'deferred';
    }
    this.clearRetry(id);

    const awaySince = session.away_ring_since ?? null;
    const awayRinging = lease?.ring === true || awaySince !== null;
    await runtime.agents.clear(id);
    await this.repo.leave(id);
    await afterSessionLeft(runtime, id);
    if (awayRinging && session.agent_user_id) {
      runtime.awayRing?.sendRingOff(session.agent_user_id, session.station_device_id ?? null, id, 'left', awaySince);
    }
    if (socket) {
      try { socket.close(AGENCY_STATION_CLOSE.SESSION_GONE, reason); } catch { /* already gone */ }
    }
    platformAuditLogger.log({
      tenant_id: session.tenant_id,
      account_id: session.account_id,
      ...SYSTEM_AUDIT_ACTOR,
      action: 'agency_session.left',
      resource_type: 'agency_session',
      resource_id: id,
      ...(session.campaign_id ? { campaign_id: session.campaign_id } : {}),
      details: {
        reason,
        agent_user_id: session.agent_user_id,
        ...(session.campaign_id ? { campaign_id: session.campaign_id } : {}),
      },
    });
    log.info({ sessionId: id, tenantId: session.tenant_id, agentUserId: session.agent_user_id, reason },
      'Ended the session of an agent whose seat was removed or who was signed out everywhere (SEC29, SEC34)');
    return 'ended';
  }

  private retryLater(sessionId: string): void {
    if (this.stopped || this.retries.has(sessionId)) return;
    const timer = setTimeout(() => {
      this.retries.delete(sessionId);
      void this.retry(sessionId);
    }, this.retryMs);
    timer.unref?.();
    this.retries.set(sessionId, timer);
  }

  private clearRetry(sessionId: string): void {
    const t = this.retries.get(sessionId);
    if (t) clearTimeout(t);
    this.retries.delete(sessionId);
  }

  private async retry(sessionId: string): Promise<void> {
    if (this.stopped) return;
    try {
      const session = await this.repo.findByIdWithSeat(sessionId);
      // Left meanwhile, or a seat reaches it again (and its agent was not signed out): nothing to do.
      const reason = session && !session.left_at ? stationAccessGone(session) : null;
      if (!session || !reason) return;
      // The station went from this process meanwhile: whoever holds it (or the sweep) decides.
      if (!this.runtime.stations.socketFor(sessionId)) return;
      await this.seatGone(session, reason);
    } catch (err) {
      log.warn({ err, sessionId }, 'Could not look again at a station whose seat was removed — the presence renewal will');
    }
  }
}
