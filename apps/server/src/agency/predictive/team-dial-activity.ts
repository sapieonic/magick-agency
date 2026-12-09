/**
 * ─── RING FIRST: THE TEAM'S DIAL ACTIVITY (docs/agent-station.md AS21, docs/predictive.md §6 stage 7) ─
 *
 * A predictive campaign's dials ring with no agent (`AgencyDialer.dialPooled`): the agent is picked
 * at the answer, so nobody is sent a per-agent `dial_activity` while they ring, and an available
 * agent would see a bare "Waiting for a call". This tells the campaign's waiting agents, as a team,
 * whether any of its ring-first dials is ringing now (`team_dial_activity`, a yes or no).
 *
 * **When it sends.** Only on a change of the yes or no, at most once a second per campaign:
 *  - a dial placed ({@link noteRinging}, from the dialer once the carrier has taken it) asks for a
 *    check, at once when the last frame for the campaign went out a second ago or more, else when
 *    the second is up;
 *  - while the campaign's value is `true` it is checked again every second, which is how an answer,
 *    an unanswered end or a surplus hangup turns it back to `false`. Nothing in the answer path
 *    calls here: the poll keeps this off the answer's grace;
 *  - a change and its reversal between two checks send nothing.
 *
 * **Who is sent it.** The campaign's stations this process holds (single process, PD5), whose
 * agent is `available` at the send (one pipelined Redis read of their states): an agent on a call,
 * in wrap-up or on a break is not sent it. An agent entering `available` is sent the campaign's
 * current value once ({@link onAgentAvailable}), so one who missed a change while busy does not
 * come back to a stale screen. When the state read fails as a whole, every station of the campaign
 * is sent it (a client keeps the value and shows it only while the agent waits; a stale "ringing"
 * would be worse than a frame to a busy screen). The `ready` frame carries the value at reconnect
 * ({@link stateFor}).
 *
 * **Cost.** Per predictive campaign with a call ringing: one count over the dialer's live attempts a
 * second. Per change: one Redis pipeline of N `HGETALL`s and at most N socket writes of about 80
 * bytes (N: the campaign's stations here). At most one change a second, so at most N frames a second
 * per campaign, in practice far fewer: on a busy campaign something is nearly always ringing and the
 * value seldom changes. Plus one frame per agent entering `available`.
 *
 * Memory: one small entry per campaign that has placed a ring-first dial in this process, kept
 * while pacing leads it predictively (so an agent becoming available can be told the last value)
 * and forgotten ({@link forget}) when a tick finds it made power or pacing stops leading it (a
 * pause, a stop, a completion, a deletion, a lost lease); forgetting a campaign last said to be
 * ringing sends its stations a closing `false` (at most N socket writes, once).
 *
 * **What counts as ringing.** Ring-first dials the carrier has taken that are not answered, ended
 * or being cancelled (`AgencyDialer.placedRingingPooled`), whether or not pacing may cancel them: a
 * campaign that detects answering machines rings for the team too (PR55 only stops the cancel).
 */
import type { AgencyStationTeamDialActivityFrame, AgencyTeamDialActivity } from '@magick-agency/contracts/agency';
import { createChildLogger } from '@magick-agency/observability';
import type { AgentStateMachine } from '../agent-state-machine.js';
import { batchReadFailed } from '../agent-state-machine.js';
import type { StationRegistry } from '../station-registry.js';

const log = createChildLogger({ component: 'team-dial-activity' });

/** The least time between two checks (and so two frames) for one campaign. */
export const TEAM_DIAL_ACTIVITY_INTERVAL_MS = 1_000;

export interface TeamDialActivityDeps {
  /**
   * The campaign's ring-first dials ringing now: taken by the carrier (not being placed), not
   * answered, ended or being cancelled; cancellable or not.
   */
  ringing(campaignId: string): number;
  stations: Pick<StationRegistry, 'sessionIdsForCampaign' | 'send' | 'get'>;
  agents: Pick<AgentStateMachine, 'getMany'>;
  /** Default {@link TEAM_DIAL_ACTIVITY_INTERVAL_MS}. */
  intervalMs?: number;
  now?: () => number;
}

interface CampaignEntry {
  /** The value last sent (or, before any frame, `false`: what `ready` said). */
  sent: boolean;
  /** Epoch ms of the last check that sent a frame; -Infinity before the first. */
  sentAt: number;
  /** The next check, when one is due. */
  timer: NodeJS.Timeout | null;
}

export class TeamDialActivity {
  private readonly campaigns = new Map<string, CampaignEntry>();
  private readonly intervalMs: number;
  private readonly now: () => number;
  private stopped = false;

  constructor(private readonly deps: TeamDialActivityDeps) {
    this.intervalMs = deps.intervalMs ?? TEAM_DIAL_ACTIVITY_INTERVAL_MS;
    this.now = deps.now ?? Date.now;
  }

  /** A ring-first dial of `campaignId` was placed: check the campaign's value (coalesced). */
  noteRinging(campaignId: string): void {
    if (this.stopped) return;
    let entry = this.campaigns.get(campaignId);
    if (!entry) {
      entry = { sent: false, sentAt: -Infinity, timer: null };
      this.campaigns.set(campaignId, entry);
    }
    // A check is already due: it will read this dial too.
    if (entry.timer) return;
    this.schedule(campaignId, entry, Math.max(0, entry.sentAt + this.intervalMs - this.now()));
  }

  /** The value for the `ready` frame of a predictive campaign's station: the one last sent. */
  stateFor(campaignId: string): AgencyTeamDialActivity {
    return { ringing: this.campaigns.get(campaignId)?.sent ?? false };
  }

  /**
   * `sessionId` entered `available`: send it its campaign's last value, when the campaign has one
   * here (it placed a ring-first dial in this process). Synchronous, one socket write.
   */
  onAgentAvailable(sessionId: string): void {
    if (this.stopped) return;
    const campaignId = this.deps.stations.get(sessionId)?.campaignId;
    if (!campaignId) return;
    const entry = this.campaigns.get(campaignId);
    if (!entry) return;
    this.deps.stations.send(sessionId, frameOf(campaignId, entry.sent));
  }

  /**
   * `campaignId` is no longer dialled predictively here (a switch to power while paused, seen by
   * the pacing tick, or pacing stopped leading it: paused, stopped, completed, deleted, lease
   * lost): its value goes and its check is cancelled. When the last value sent was `true`, a
   * closing `false` goes first to **every** station of the campaign here, whatever its agent's
   * state and with no state read: an agent busy now holds the `true` too, and with the entry gone
   * nothing would tell them on entering `available` (a client shows the value only while its agent
   * waits, so a frame to a busy screen costs nothing). Without it a campaign paused while a call
   * rang kept "Calls are ringing for your team…" on its waiting screens after the resume (AS21,
   * amended 2026-12-09). Nothing more is sent after: a ring-first call still ringing sends no
   * `true`, and a ring-first dial placed later starts afresh. A send of `true` still reading the
   * agents' states finds the entry gone and sends nothing, so it cannot land after this `false`.
   */
  forget(campaignId: string): void {
    const entry = this.campaigns.get(campaignId);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    this.campaigns.delete(campaignId);
    if (entry.sent && !this.stopped) {
      const frame = frameOf(campaignId, false);
      for (const sessionId of this.deps.stations.sessionIdsForCampaign(campaignId)) {
        this.deps.stations.send(sessionId, frame);
      }
    }
  }

  /** Clear every timer; nothing is sent after. */
  stop(): void {
    this.stopped = true;
    for (const entry of this.campaigns.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    this.campaigns.clear();
  }

  private schedule(campaignId: string, entry: CampaignEntry, delayMs: number): void {
    entry.timer = setTimeout(() => {
      entry.timer = null;
      this.check(campaignId, entry);
    }, delayMs);
    entry.timer.unref?.();
  }

  private check(campaignId: string, entry: CampaignEntry): void {
    if (this.stopped || this.campaigns.get(campaignId) !== entry) return;
    let ringing: boolean;
    try {
      ringing = this.deps.ringing(campaignId) > 0;
    } catch (err) {
      log.warn({ err, campaignId }, 'Could not count the ring-first dials ringing; the team is told nothing');
      ringing = entry.sent;
    }
    if (ringing !== entry.sent) {
      entry.sent = ringing;
      entry.sentAt = this.now();
      void this.send(campaignId, ringing);
    }
    // While something rings, look again in a second: the answer and the end are seen this way.
    if (entry.sent && !entry.timer) this.schedule(campaignId, entry, this.intervalMs);
  }

  /** The frame to the campaign's stations here whose agent is `available` now. */
  private async send(campaignId: string, ringing: boolean): Promise<void> {
    const sessionIds = this.deps.stations.sessionIdsForCampaign(campaignId);
    if (sessionIds.length === 0) return;
    const frame = frameOf(campaignId, ringing);
    let states: Awaited<ReturnType<TeamDialActivityDeps['agents']['getMany']>>;
    try {
      states = await this.deps.agents.getMany(sessionIds);
    } catch (err) {
      log.warn({ err, campaignId }, 'Agent states not read for the team dial activity; sending to every station');
      states = [];
    }
    if (this.stopped) return;
    // A later check may have changed the value meanwhile: its own send carries it, so this one,
    // landing after, must not undo it.
    if (this.campaigns.get(campaignId)?.sent !== ringing) return;
    const failed = states.length !== sessionIds.length || batchReadFailed(states);
    sessionIds.forEach((sessionId, i) => {
      if (failed || states[i]?.state === 'available') this.deps.stations.send(sessionId, frame);
    });
  }
}

function frameOf(campaignId: string, ringing: boolean): AgencyStationTeamDialActivityFrame {
  return { event: 'team_dial_activity', campaign_id: campaignId, ringing };
}
