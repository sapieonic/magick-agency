/**
 * `ManualDialer`: places a soft-phone call and owns it until it ends
 * (docs/softphone.md §4.1 steps 4–6, 9). Owned by `AgencyRuntime`, started and
 * stopped with it. The checks before the dial, the row insert and the Redis claim
 * are `SoftphoneService.placeCall`'s; this takes a committed, claimed row and
 * dials it.
 *
 * - **Agent first.** `createBridgedCall` with the session's station socket and the
 *   correlation `{ kind: 'manual', manualCallId }`, so the agent's leg is attached
 *   before the carrier is contacted, and the bridge hangs up at once if the
 *   station closes before the answer (`browserCloseGraceMs` is answer-anchored for
 *   a manual leg; after the answer the deferred-hangup window applies, so a wifi
 *   blip mid-conversation survives through {@link reattachStation}).
 * - **Lifecycle → rows → frames.** Every bridge event for the call is applied to
 *   the row (`advanceState`, forward-only; `end`) in arrival order — one promise
 *   chain per call — and every change sends the `manual_call` frame with the whole
 *   wire row (contact `context` and `prior_attempts` included).
 * - **Ended.** The classified outcome (`classifyAttemptOutcome`, the attempt's
 *   classifier) and why; a call that never bridged owes no outcome and settles at
 *   once — the row, the roster contact (`manual-settlement.ts`: the tag's retry
 *   policy on the charged attempt, as a campaign call's no-answer gets, so pacing
 *   does not ring the customer straight back) and then the Redis claim. A bridged
 *   call waits for its outcome; its claim is kept.
 * - **A dial the bridge refused before the carrier** (concurrency, a dead socket, or
 *   a failure inside the bridge before the carrier was asked: `dial_failed`), or the
 *   carrier refused outright, is ended `failed` and UNPLACED (`dialed_at`
 *   cleared: it is no dial in the usage counts), its contact claim RELEASED (no
 *   attempt charged: nothing was dialled) and the Redis claim cleared; the caller
 *   answers the refusal.
 * - **A dial whose outcome is unknown** (`add_lead` timed out or answered unreadably:
 *   the carrier may still ring the customer) is NOT unplaced: it is ended `failed`
 *   with `dialed_at` kept, and its contact is held back as the campaign path holds
 *   one (`manualNoOutcomeSettlement`: the our-fault ledger, no redial for
 *   `DIAL_OUTCOME_UNKNOWN_REDIAL_DELAY_MS`). So is the contact of a call that ended
 *   while such a dial was still in flight (the agent hung up during `add_lead`):
 *   `onEnded` waits for the dial's answer (`dialSettled`) before settling the contact.
 */
import type WebSocket from 'ws';
import { createChildLogger } from '@magick-agency/observability';
import { getPool } from '@magick-agency/db';
import type {
  AgencyManualCall,
  AgencyManualCallEndReason,
  AgencyManualCallOutcome,
} from '@magick-agency/contracts/agency';
import { WebRtcCallError } from '../../core/webrtc-bridge-manager.js';
import type { CarrierFault } from '../../telephony/carrier-module.js';
import { DIAL_OUTCOME_UNKNOWN_ERROR_CODE, isDialOutcomeUnknown } from '../../telephony/carrier-errors.js';
import { classifyDialRefusal } from '../../core/bridge/dial-refusals.js';
import type { WebRtcBridgeManager, WebRtcLifecycleEvent } from '../../core/webrtc-bridge-manager.js';
import {
  agencyManualCallRepository,
} from '../../db/repositories/agency.repository.js';
import type { PriorAttemptRow } from '../visibility/strip.js';
import { manualCallPriors, manualCallWire } from './manual-call-wire.js';
import type { AgencyManualCallRecord } from '../../db/models/agency.model.js';
import { DEFERRED_HANGUP_MS } from '@magick-agency/domain/timers';
import type { StationRegistry } from '../station-registry.js';
import type { AgentStateMachine } from '../agent-state-machine.js';
import { classifyAttemptOutcome } from '../outcome-classifier.js';
import { applyNoOutcomeSettlement, noOutcomeSettlementFor } from './manual-settlement.js';
import type { DialLockHandle } from '../dial-lock.js';

const log = createChildLogger({ component: 'agency-softphone' });

/**
 * What a dial the bridge rejected before the carrier placed anything answers the agent
 * (`classifyDialRefusal`). Anything this does not name is the platform's (`dial_failed`,
 * 503, retry): not a missing station, which would tell them to check a connection that is
 * fine.
 */
export function manualDialFailureFor(err: unknown): ManualDialFailure {
  const refusal = classifyDialRefusal(err);
  switch (refusal.kind) {
    case 'station_unavailable':
      return 'station_unavailable';
    // "No line free, try again in a moment": the concurrency guards, and the carrier
    // account's calls-per-second limit (nothing was placed; back-pressure, PL7).
    case 'capacity':
      return 'concurrency_limit';
    // The caller ID's carrier account cannot dial: the credential is no longer active (PL3)
    // or the carrier refused it (401, PL2). Retrying cannot help until it is fixed, so these
    // are not the retryable `dial_failed`.
    case 'carrier_account':
      return 'carrier_account_unavailable';
    // A dial the carrier adapter would not send for the carrier's configuration (no webhook
    // base, a caller ID the carrier cannot take): every retry would be refused the same way,
    // as for an account that cannot dial. Not sent for the contact's number or the network:
    // the platform's `dial_failed`.
    case 'not_sent':
      return refusal.reason === 'configuration' ? 'carrier_account_unavailable' : 'dial_failed';
    // The tenant's account is on hold (the bridge's bottom guard, docs/tenant-access.md TA6):
    // the route answers 423 with the refusal body every other held write gets.
    case 'tenant_read_only':
      return 'tenant_read_only';
    // SEC12: the bridge's bottom guard on where and when. The pre-dial answers both first, with
    // their fields; a policy a super admin changed between the two is refused here.
    case 'dial_policy':
      return refusal.code === 'destination_not_allowed' ? 'destination_not_allowed' : 'outside_calling_hours';
    default:
      return 'dial_failed';
  }
}

/** Bridge outcomes that are not a hang-up by either party: the call was ended FOR them. */
const SYSTEM_ENDS = new Set(['service_shutdown', 'edge_lost', 'system_rebooted', 'stuck_active_call', 'max_duration_reached']);

/** Tries at settling a call that owes no outcome before leaving it to the lapse sweep. */
const SETTLE_ATTEMPTS = 3;
/** The pause before the second try; the third waits twice as long. */
const SETTLE_RETRY_MS = 250;

/** Who asked for the end, when someone did (`hangup`). */
type EndRequester = 'agent' | 'supervisor';

/**
 * Why a manual call ended (`agency_manual_calls.end_reason`), from its classified
 * outcome and who, if anyone, hung it up.
 */
export function manualEndReasonFor(
  outcome: AgencyManualCallOutcome,
  bridgeOutcome: string | null | undefined,
  requestedBy: EndRequester | null,
): AgencyManualCallEndReason {
  if (requestedBy === 'supervisor') return 'supervisor_released';
  if (requestedBy === 'agent') return 'agent_hangup';
  switch (outcome) {
    case 'connected':
      return bridgeOutcome && SYSTEM_ENDS.has(bridgeOutcome) ? 'completed' : 'remote_hangup';
    case 'no_answer': return 'no_answer';
    case 'busy': return 'busy';
    case 'unreachable': return 'unreachable';
    case 'invalid': return 'invalid';
    case 'agent_disconnected': return 'agent_disconnected';
    case 'orphaned': return 'orphaned';
    case 'canceled': return 'agent_hangup';
    default: return 'failed';
  }
}

interface LiveManualCall {
  id: string;
  sessionId: string;
  tenantId: string;
  accountId: string;
  /** Filled at the dial; the frames carry them. */
  /** The contact's earlier dials as read (`wireFor` shows them per the campaign's policy, AV). */
  priors: PriorAttemptRow[];
  /** Set by a hang-up that arrived before the bridge held the call. */
  endRequestedBy: EndRequester | null;
  /** True while `createBridgedCall` is in flight (the carrier's `add_lead` among it). */
  placing: boolean;
  /**
   * Resolves once `createBridgedCall` has returned: true when it rejected with an
   * outcome-unknown error. `onEnded` awaits it for a call that ended unanswered, since
   * an end can race the dial (a hang-up during `add_lead`) and only the dial knows
   * whether the carrier may still ring the customer. Never rejects.
   */
  dialSettled: Promise<boolean>;
  /**
   * The customer's number, held for this call (SEC7, `dial-lock.ts`): taken by the service before
   * the row was written, handed to the dial, let go by {@link ManualDialer.untrack}.
   */
  dialLock: DialLockHandle | null;
}

export type ManualDialFailure =
  | 'concurrency_limit'
  | 'station_unavailable'
  | 'carrier_account_unavailable'
  | 'dial_failed'
  | 'tenant_read_only'
  // The bridge's bottom guard on where and when (docs/security.md SEC12): the pre-dial refuses
  // these first, so only a policy changed between the two lands here.
  | 'destination_not_allowed'
  | 'outside_calling_hours';

export class ManualDialer {
  /** manualCallId → the call, from the dial until its `ended` is handled. */
  private readonly live = new Map<string, LiveManualCall>();
  /**
   * sessionId → its call in {@link live}, so the per-session reads (the station sweep's
   * once per station, every close and leave) are a lookup, not a scan. A session has at
   * most one live call (`uq_agency_manual_call_unsettled`). Written only by
   * {@link track} and {@link untrack}, beside `live`.
   */
  private readonly liveBySession = new Map<string, string>();
  /** manualCallId → the tail of its event chain (events applied in arrival order). */
  private readonly chains = new Map<string, Promise<void>>();
  private unsubscribe: (() => void) | null = null;

  constructor(
    private readonly bridge: WebRtcBridgeManager,
    private readonly stations: StationRegistry,
    private readonly agents: AgentStateMachine,
  ) {}

  start(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.bridge.onLifecycle((ev) => {
      const entry = ev.correlationId ? this.live.get(ev.correlationId) : undefined;
      if (!entry) return; // not a soft-phone call of this process
      this.serial(entry.id, () => this.onLifecycle(entry, ev));
    });
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    for (const entry of this.live.values()) if (entry.dialLock) void entry.dialLock.release();
    this.live.clear();
    this.liveBySession.clear();
    this.chains.clear();
  }

  /** The live manual calls of this process — the orphan sweep's live set. */
  activeManualCallIds(): string[] {
    return [...this.live.keys()];
  }

  /** Whether this session has a call this process is driving (dialling through ended). */
  hasLiveCall(sessionId: string): boolean {
    return this.liveFor(sessionId) !== undefined;
  }

  private liveFor(sessionId: string): LiveManualCall | undefined {
    const id = this.liveBySession.get(sessionId);
    return id === undefined ? undefined : this.live.get(id);
  }

  private track(entry: LiveManualCall): void {
    this.live.set(entry.id, entry);
    this.liveBySession.set(entry.sessionId, entry.id);
  }

  private untrack(manualCallId: string): void {
    const entry = this.live.get(manualCallId);
    this.live.delete(manualCallId);
    // The call has left this process: its number is free for the next dial (SEC7).
    if (entry?.dialLock) void entry.dialLock.release();
    // Only while it still names this call, so a removal can never drop a newer one's.
    if (entry && this.liveBySession.get(entry.sessionId) === manualCallId) this.liveBySession.delete(entry.sessionId);
  }

  /** Run `fn` after every earlier event of this call. Never rejects. */
  private serial(callId: string, fn: () => Promise<void>): Promise<void> {
    const prev = this.chains.get(callId) ?? Promise.resolve();
    const next = prev.then(fn).catch((err) => log.error({ err, manualCallId: callId }, 'Soft-phone call event handling failed'));
    this.chains.set(callId, next);
    void next.then(() => { if (this.chains.get(callId) === next) this.chains.delete(callId); });
    return next;
  }

  /** Wait for every event queued on this call so far (tests, and the dial's own result). */
  async settled(callId: string): Promise<void> {
    await (this.chains.get(callId) ?? Promise.resolve());
  }

  // ─── Frames ───────────────────────────────────────────────────────────────

  /** The wire row of a call (`manualCallWire`, `./manual-call-wire.ts`: for its agent unless `forAgent: false`). */
  wireFor(
    call: Pick<AgencyManualCallRecord, 'id' | 'tenant_id' | 'account_id' | 'contact_id'>,
    priors?: readonly PriorAttemptRow[],
    opts: { forAgent?: boolean } = {},
  ): Promise<AgencyManualCall | null> {
    return manualCallWire(call, priors, opts);
  }

  /** The matched contact's earlier dials, as read (`manualCallPriors`). Never throws. */
  priorsFor(contactId: string | null, manualCallId: string): Promise<PriorAttemptRow[]> {
    return manualCallPriors(contactId, manualCallId);
  }

  /** Send the `manual_call` frame for this call to its session. Never throws. */
  async sendFrame(call: AgencyManualCallRecord, ws?: WebSocket): Promise<AgencyManualCall | null> {
    try {
      const wire = await this.wireFor(call, this.live.get(call.id)?.priors);
      if (wire) this.stations.send(call.session_id, { event: 'manual_call', call: wire }, ws);
      return wire;
    } catch (err) {
      log.warn({ err, manualCallId: call.id }, 'Could not send the manual_call frame');
      return null;
    }
  }

  // ─── The dial ─────────────────────────────────────────────────────────────

  /**
   * Dial a committed, Redis-claimed `queued` row on the session's open station
   * socket. Resolves once the bridge has accepted (or refused) the dial: `ok` means
   * the call is in the bridge's hands (or the carrier refused it and it has
   * already ended `failed`, settled by its own `ended`).
   *
   * `provider` and `telephonyCredentialId` name the carrier account the call is placed
   * on (`softphone-service.ts` decides them: the tag's, else the caller ID's number's).
   * Absent: the service's own account.
   */
  async dial(
    call: AgencyManualCallRecord,
    opts: {
      socket: WebSocket;
      provider?: string;
      telephonyCredentialId?: string | null;
      /** SEC12: the zone the pre-dial read the call's window in, for the bridge's own ceiling check. */
      customerTimezone?: string | null;
      dialLock?: DialLockHandle;
    },
  ): Promise<{ ok: true } | { ok: false; failure: ManualDialFailure }> {
    // Registered before the first await: a hang-up (or the reconnect, or the orphan
    // sweep's live set) arriving while the priors load must find the call.
    let dialReturned!: (outcomeUnknown: boolean) => void;
    const entry: LiveManualCall = {
      id: call.id,
      sessionId: call.session_id,
      tenantId: call.tenant_id,
      accountId: call.account_id,
      priors: [],
      endRequestedBy: null,
      placing: false,
      // Lifecycle events exist only once the bridge has the call, so nothing awaits this
      // before the dial below; it is resolved on every way out of that dial.
      dialSettled: new Promise<boolean>((resolve) => { dialReturned = resolve; }),
      dialLock: opts.dialLock ?? null,
    };
    this.track(entry);
    // ── Everything between the registration and the bridge is guarded ──────────
    // A throw here (a DB fault on the `dialing` write) would otherwise strand the
    // call until a restart: the row `queued`, the Redis claim held, the contact
    // `in_flight`, and the live entry kept — so the orphan sweep spares it, a
    // hang-up finds no bridge call, and every later dial or `available` answers
    // `manual_call_live`. It is abandoned unplaced (ended `failed`, contact and
    // claim released, no attempt charged) and the error goes on to the caller.
    try {
      entry.priors = await this.priorsFor(call.contact_id, call.id);
      await this.sendFrame(call);

      // Hung up before the carrier was ever contacted: nothing to ring.
      if (entry.endRequestedBy) {
        const requestedBy = entry.endRequestedBy;
        await this.serial(call.id, () => this.abandonUnplaced(call.id, {
          outcome: 'canceled', endReason: requestedBy === 'supervisor' ? 'supervisor_released' : 'agent_hangup',
        }));
        return { ok: true };
      }
      const dialing = await agencyManualCallRepository.advanceState(call.id, 'dialing');
      if (dialing?.changed) await this.sendFrame(dialing.call);
    } catch (err) {
      log.error({ err, manualCallId: call.id }, 'Soft-phone dial failed before the bridge');
      await this.serial(call.id, () => this.abandonUnplaced(call.id));
      throw err;
    }

    let webrtcCallId: string;
    entry.placing = true;
    try {
      const record = await this.bridge.createBridgedCall({
        tenantId: call.tenant_id,
        accountId: call.account_id,
        callerId: call.caller_id,
        destinationPhone: call.destination_e164,
        ...(opts.provider ? { provider: opts.provider } : {}),
        ...(opts.telephonyCredentialId ? { telephonyCredentialId: opts.telephonyCredentialId } : {}),
        record: call.recording_requested,
        analysisProfileId: call.analysis_profile_id,
        initiatedBy: call.session_id,
        browserSocket: opts.socket,
        correlation: { kind: 'manual', manualCallId: call.id },
        ...(opts.customerTimezone ? { customerTimezone: opts.customerTimezone } : {}),
        // Answer-anchored for a manual leg (the bridge's rule): 0 while ringing, the
        // deferred-hangup window once the customer is on the line.
        browserCloseGraceMs: DEFERRED_HANGUP_MS,
      });
      webrtcCallId = record.id;
      entry.placing = false;
      dialReturned(false);
    } catch (err) {
      entry.placing = false;
      // Before anything below waits on this call's chain: its `onEnded` may be waiting on it.
      dialReturned(isDialOutcomeUnknown(err));
      if (err instanceof WebRtcCallError && err.code === 'telephony_init_failed') {
        // The carrier refused the dial (or its outcome is unknown). The bridge already
        // ended the leg (awaited before it threw), so its `ended` event is queued on this
        // call's chain: wait for it, so the caller's answer is the row as it ended and
        // settled, not a `dialing` one. An outcome-unknown dial answers 201 with that row
        // too (`failed`, "didn't go through"); its contact is held, not released.
        log.warn({ err, manualCallId: call.id }, 'Soft-phone dial refused by the carrier');
        await this.settled(call.id);
        return { ok: true };
      }
      // A refusal this code does not name is the platform's, not the agent's: not a
      // missing station (which would tell them to check a connection that is fine).
      // So is any other error: every one the bridge rejects with that is not a carrier
      // refusal (`telephony_init_failed`, above) was thrown before the carrier was asked
      // (the row INSERT, the carrier tokens, the carrier request's own inputs: the
      // bridge's `abortUnplacedLeg`, no `ended`), so nothing was dialled and the
      // reviewed `dial_failed` (503, retry) is the true answer, not a masked 500.
      const failure = manualDialFailureFor(err);
      if (!(err instanceof WebRtcCallError)) {
        log.error({ err, manualCallId: call.id }, 'Soft-phone dial failed in the bridge before the carrier');
      } else {
        log.warn({ err, manualCallId: call.id, failure }, 'Soft-phone dial refused before the carrier');
      }
      await this.serial(call.id, () => this.abandonUnplaced(call.id));
      return { ok: false, failure };
    }

    // Id only, then `ringing` — forward-only, so an answer that already landed wins.
    await this.serial(call.id, async () => {
      await agencyManualCallRepository.attachWebrtcCall(call.id, webrtcCallId).catch((err) =>
        log.error({ err, manualCallId: call.id, webrtcCallId }, 'Could not attach the media leg to the soft-phone call'));
      const ringing = await agencyManualCallRepository.advanceState(call.id, 'ringing');
      if (ringing?.changed) await this.sendFrame(ringing.call);
    });
    if (entry.endRequestedBy) {
      await this.bridge.forceEndWithOutcome(call.id, 'agent_hangup');
    }
    return { ok: true };
  }

  /**
   * Hang up a live call (SP3: a ringing VoiceLink call may keep ringing at the
   * customer's end; the console says so unless the call's `can_cancel_ringing` is
   * true). `false` when this process holds no such live call.
   */
  async hangup(manualCallId: string, requestedBy: EndRequester): Promise<boolean> {
    const entry = this.live.get(manualCallId);
    if (!entry) return false;
    entry.endRequestedBy = requestedBy;
    // Before the bridge holds the call this is false, and `dial` ends it the moment
    // the bridge returns it.
    await this.bridge.forceEndWithOutcome(manualCallId, 'agent_hangup');
    return true;
  }

  /**
   * End, release and settle a `queued` call that will not be dialled (its Redis
   * claim could not be taken): canceled, no attempt charged.
   */
  async abandonUndialled(manualCallId: string): Promise<void> {
    await this.serial(manualCallId, () => this.abandonUnplaced(manualCallId, { outcome: 'canceled', endReason: 'failed' }));
  }

  /**
   * End, release and settle a call the carrier never saw (on its chain): `unplaced`,
   * so `dialed_at` is cleared and the contact's claim is given back uncharged.
   *
   * The call stays in {@link live} until its `ended` row is written (the `finally`),
   * so the periodic orphan sweep, which spares this process's live calls, cannot end
   * it `orphaned` in between.
   */
  private async abandonUnplaced(
    manualCallId: string,
    how: { outcome: AgencyManualCallOutcome; endReason: AgencyManualCallEndReason } = { outcome: 'failed', endReason: 'failed' },
  ): Promise<void> {
    let ended: AgencyManualCallRecord | null;
    try {
      ended = await agencyManualCallRepository.end(manualCallId, { ...how, talkSeconds: null, unplaced: true });
    } finally {
      this.untrack(manualCallId);
    }
    if (!ended) return;
    await this.closeWithoutOutcome(ended, { dialOutcomeUnknown: false });
    const fresh = await agencyManualCallRepository.findById(manualCallId, { tenantId: ended.tenant_id, accountId: ended.account_id });
    if (fresh) await this.sendFrame(fresh);
  }

  // ─── Lifecycle ────────────────────────────────────────────────────────────

  private async onLifecycle(entry: LiveManualCall, ev: WebRtcLifecycleEvent): Promise<void> {
    if (ev.phase === 'answered') {
      const r = await agencyManualCallRepository.advanceState(entry.id, 'answered', ev.answeredAt ?? new Date());
      if (r?.changed) await this.sendFrame(r.call);
      return;
    }
    if (ev.phase === 'bridged') {
      const r = await agencyManualCallRepository.advanceState(entry.id, 'bridged', new Date());
      if (r?.changed) await this.sendFrame(r.call);
      return;
    }
    await this.onEnded(entry, ev);
  }

  private async onEnded(entry: LiveManualCall, ev: WebRtcLifecycleEvent): Promise<void> {
    const scope = { tenantId: entry.tenantId, accountId: entry.accountId };
    let before: AgencyManualCallRecord | null = null;
    let ended: AgencyManualCallRecord | null = null;
    let outcome: AgencyManualCallOutcome | null = null;
    // The call leaves `live` only once its `ended` row is written. Until then it is
    // this process's live call, and the periodic orphan sweep (which spares those)
    // cannot end a long call `orphaned` mid-teardown and lose its real outcome and
    // talk time. `finally`, so a read or write that throws does not keep it there
    // forever: the orphan sweep then closes the row.
    try {
      before = await agencyManualCallRepository.findById(entry.id, scope);
      if (!before) return;
      outcome = classifyAttemptOutcome({
        status: ev.status ?? 'failed',
        outcome: ev.outcome,
        errorCode: ev.errorCode,
        errorMessage: ev.errorMessage,
        answered: ev.answered,
        bridged: before.bridged_at !== null,
      });
      ended = await agencyManualCallRepository.end(entry.id, {
        outcome,
        endReason: manualEndReasonFor(outcome, ev.outcome, entry.endRequestedBy),
        talkSeconds: typeof ev.talkTimeSeconds === 'number' ? Math.max(0, Math.round(ev.talkTimeSeconds)) : null,
        // The carrier refused the dial outright: it was never placed (SP5 meters
        // nothing for it, and no attempt is charged). Not when its outcome is unknown:
        // the carrier may have queued it, so it keeps `dialed_at`.
        unplaced: ev.outcome === 'telephony_init_failed' && ev.errorCode !== DIAL_OUTCOME_UNKNOWN_ERROR_CODE
          && !ev.answered && before.bridged_at === null,
      });
    } finally {
      this.untrack(entry.id);
    }
    // Already ended (the orphan sweep got there first): report what is there.
    const row = ended ?? before;
    if (ended && ended.bridged_at === null) {
      // Unanswered: was the dial's outcome unknown? The bridge's own end says so; an end
      // that raced the dial (a hang-up during `add_lead`) is answered by the dial, so
      // wait for it, telling the agent the call ended meanwhile.
      let dialOutcomeUnknown = ev.errorCode === DIAL_OUTCOME_UNKNOWN_ERROR_CODE;
      if (!dialOutcomeUnknown && !ev.answered) {
        if (entry.placing) await this.sendFrame(ended);
        dialOutcomeUnknown = await entry.dialSettled;
      }
      await this.closeWithoutOutcome(ended, { dialOutcomeUnknown, fault: ev.fault });
    }
    log.info({ manualCallId: entry.id, outcome, bridged: before.bridged_at !== null, owesOutcome: ended?.bridged_at != null }, 'Soft-phone call ended');
    const fresh = await agencyManualCallRepository.findById(entry.id, scope);
    await this.sendFrame(fresh ?? row);
  }

  /**
   * Close an ended call that owes no outcome (§4.1 steps 4 and 6): settle the row and
   * its claimed contact in one transaction — the claim given back for a dial that was
   * never placed, the tag's retry policy for one that was (`manual-settlement.ts`) —
   * then clear the Redis claim.
   *
   * Tried {@link SETTLE_ATTEMPTS} times: until it lands the session refuses every
   * dial `outcome_pending` with no outcome pad to clear it. If every try fails the
   * lapse sweep closes it within `MANUAL_UNANSWERED_SETTLE_GRACE_MS` plus a sweep.
   */
  private async closeWithoutOutcome(
    row: AgencyManualCallRecord,
    opts: { dialOutcomeUnknown: boolean; fault?: CarrierFault | undefined },
  ): Promise<void> {
    for (let attempt = 1; attempt <= SETTLE_ATTEMPTS; attempt++) {
      const client = await getPool().connect().catch((err: unknown) => {
        log.warn({ err, manualCallId: row.id, attempt }, 'Could not reach the database to settle a soft-phone call');
        return null;
      });
      if (client) {
        let settled: boolean | null = null;
        try {
          const settlement = await noOutcomeSettlementFor(row, new Date(), opts);
          await client.query('BEGIN');
          const done = await agencyManualCallRepository.settleWithoutDisposition(row.id, { client });
          if (done && settlement) await applyNoOutcomeSettlement(done, settlement, { client });
          await client.query('COMMIT');
          settled = done !== null;
        } catch (err) {
          await client.query('ROLLBACK').catch(() => undefined);
          log.warn({ err, manualCallId: row.id, attempt }, 'Could not settle a soft-phone call that owes no outcome');
        } finally {
          client.release();
        }
        // Settled here, or by someone else (the lapse sweep): either way it is done.
        if (settled !== null) {
          if (settled) await this.agents.releaseManual(row.session_id, row.id);
          return;
        }
      }
      if (attempt < SETTLE_ATTEMPTS) await new Promise((r) => setTimeout(r, SETTLE_RETRY_MS * attempt));
    }
    log.error({ manualCallId: row.id }, 'Could not settle a soft-phone call that owes no outcome — the lapse sweep closes it');
  }

  // ─── Reconnect and sweeps ─────────────────────────────────────────────────

  /**
   * A station socket (re)attached (§4.1 step 9): re-adopt a live call's browser leg
   * onto it — the bridge refuses one that never bound or has ended, which is
   * correct — and answer the session's unsettled call (live, or awaiting its
   * outcome) for the `manual_call` frame that follows `ready`.
   */
  async reattachStation(sessionId: string, ws: WebSocket): Promise<AgencyManualCall | null> {
    const entry = this.liveFor(sessionId);
    if (entry) {
      const resumed = this.bridge.reattachBorrowedBrowserLeg(entry.id, ws);
      log.info({ sessionId, manualCallId: entry.id, resumed }, 'Station reconnected during a soft-phone call');
    }
    const unsettled = await agencyManualCallRepository.findUnsettledForSession(sessionId).catch((err) => {
      log.warn({ err, sessionId }, 'Could not read the session\'s soft-phone call on reconnect');
      return null;
    });
    return unsettled ? this.wireFor(unsettled, entry?.priors) : null;
  }

  /**
   * The reaper closed these calls (lapse, or an orphan that never bridged). Clear
   * each settled call's Redis claim — by its own id only — and tell its session.
   * The contact claims are the reaper's (database) half.
   */
  async onCallsClosedBySweep(rows: readonly AgencyManualCallRecord[]): Promise<void> {
    for (const row of rows) {
      if (row.settled_at !== null) await this.agents.releaseManual(row.session_id, row.id);
      await this.sendFrame(row);
    }
  }
}
