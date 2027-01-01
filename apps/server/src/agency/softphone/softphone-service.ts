/**
 * `SoftphoneService` — `AgencyRuntime.softphone`, the soft phone's runtime surface
 * (docs/softphone.md §4, §5; rulings SP1–SP7). The public API layer's soft-phone
 * routes call these methods and map each refusal 1:1 onto its
 * `AgencySoftphoneErrorCode` (`./types.ts`).
 *
 * **What is NOT in here, deliberately:** request parsing (the API layer validates
 * shapes and passes typed values), RBAC (it vouches for `actor.supervise`),
 * `platform_audit_log` writes (it audits from each result: placed, the two
 * overrides, dispositioned, hung up, DNC marked, the two session actions) and
 * enrichment (`agent_name`). Station frames ARE sent here: they are the runtime's.
 *
 * Ownership: a session is the actor's own live session in the actor's tenant and
 * account, else `session_not_found`. A call is visible to the agent who placed it,
 * and to an `actor.supervise` caller for any call in the account (`on_behalf`),
 * else `call_not_found`.
 */
import type WebSocket from 'ws';
import type { PoolClient } from 'pg';
import { createChildLogger } from '@magick-agency/observability';
import { getPool } from '@magick-agency/db';
import {
  SOFTPHONE_BREAK_REASON,
  SOFTPHONE_BREAK_REASON_LABEL,
  SOFTPHONE_DNC_OVERRIDE_DAILY_MAX,
  SOFTPHONE_DNC_OVERRIDE_WINDOW_HOURS,
  SOFTPHONE_TAGGABLE_CAMPAIGN_STATUSES,
  type AgencyAgentState,
  type AgencyCallFieldValues,
  type AgencyManualCall,
  type AgencyManualCallDispositionResponse,
  type AgencyManualCallDncResponse,
  type AgencySessionStateResponse,
} from '@magick-agency/contracts/agency';
import { accountSettingsRepository } from '@magick-agency/db/repositories/account-settings.repository';
import { agencyCampaignAgentRepository } from '@magick-agency/db/repositories/agency-campaign-agent.repository';
import { tenantPhoneAssignmentRepository } from '@magick-agency/db/repositories/tenant-phone-assignment.repository';
import { breakMustWait, type BreakRegistry } from '@magick-agency/domain/break-manager';
import {
  agencyAgentSessionRepository,
  agencyCallSettingsRepository,
  agencyCampaignRepository,
  agencyContactRepository,
  agencyInboundCallRepository,
  agencyManualCallRepository,
  agencySoftphoneSettingsRepository,
  promiseDateText,
} from '../../db/repositories/agency.repository.js';
import {
  isCampaignSession,
  type AgencyAgentSessionRecord,
  type AgencyCampaignRecord,
  type AgencyManualCallRecord,
} from '../../db/models/agency.model.js';
import { defaultPhoneCountryCode } from '../../utils/phone-normalizer.js';
import { UUID_RE } from '../../utils/uuid.js';
import { AGENT_LEASE_MS, type AgentStateMachine } from '../agent-state-machine.js';
import type { DedicatedCallerIdCache } from '../pacing/dedicated-caller-ids.js';
import type { AgencyDialer } from '../agency-dialer.js';
import type { DncRegistry } from '../dnc-registry.js';
import { markDnc } from '../dnc-mark.js';
import type { StationRegistry } from '../station-registry.js';
import { submittedCallFields, validateCallFieldValues } from './call-fields.js';
import { runManualPredial, softphoneCarrier, type ManualDialPlan } from './manual-predial.js';
import { manualDispositionDecision, prepareManualDisposition, resolveManualCatalog } from './manual-disposition.js';
import { untaggedOutcomesTemplate } from './untagged-outcomes.js';
import { auditManualCallOverrides, softphoneDncEntryCreated } from './softphone-audit.js';
import { promiseZoneFor, resolveDisposition } from '../disposition.js';
import { contactPromiseWrite, promiseFollowUpAt } from '../promise-to-pay.js';
import { todayIn } from '@magick-agency/domain/promise-to-pay';
import type { ManualDialer } from './manual-dialer.js';
import { onSoftphoneBreak, setAvailableGuarded } from './session-guard.js';
import { isUuid } from '../../utils/uuid.js';
import { withDialableCallerIds } from '../campaign-dialability.js';
import type { SoftphoneActor, SoftphoneRefusal, SoftphoneResult } from './types.js';
import { callbackBookerOf } from '../call-later.js';
import { findTaggableCampaign } from './taggable-campaign.js';
import { getTenantAccessGate } from '../../seams/tenant-access-gate.js';
import { callingCeilingForDisplay, getDiallingPolicyReader } from '../../seams/dialling-policy.js';
import { ACCOUNT_CALLING_WINDOW_DEFAULTS } from '../../db/repositories/agency/call-settings.repository.js';
import { destinationOf } from '../../dialling-policy/destinations.js';
import { reportDestinationRefused } from '../../dialling-policy/events.js';
import { DialLocks, type DialLockHandle } from '../dial-lock.js';
import { carrierRecordsCalls } from '../../telephony/carrier-recording.js';

const log = createChildLogger({ component: 'agency-softphone' });

// ─── Inputs ─────────────────────────────────────────────────────────────────

/** `placeCall`'s request: `AgencyManualCallCreateRequest` without the actor, already shape-checked. */
export interface PlaceCallRequest {
  sessionId: string;
  /** As typed; normalised to E.164 in the default region. */
  to: string;
  callerId?: string | null;
  /** The tag. Absent or null: untagged. */
  campaignId?: string | null;
  fields?: AgencyCallFieldValues;
  overrides?: { dnc_note?: string; hours_note?: string } | null;
  /**
   * The Missed inbound call this call rings back (its Call back; `docs/call-log.md`, CL1). Kept
   * only when it is a Missed row of the actor's account from the number dialled; otherwise the
   * call is placed without the link (a marker never refuses a dial).
   */
  callbackOfInboundCallId?: string | null;
}

/** `submitDisposition`'s request: `AgencyManualCallDispositionRequest` without the actor. */
export interface SubmitDispositionRequest {
  code: string;
  notes?: string;
  /** ISO-8601. */
  callbackAt?: string;
  /** Promise to pay (PT1): `YYYY-MM-DD` and the amount, as the wire sends them; validated here. */
  promiseDate?: unknown;
  promiseAmount?: unknown;
  fields?: AgencyCallFieldValues;
}

// ─── Results (the success halves; every method may also answer a refusal) ──

export interface PlaceCallSuccess {
  call: AgencyManualCall;
  /** SP1: the override used to place it, for `agency_manual_call.dnc_overridden` (`by`: SEC1). */
  dncOverride: ManualDialPlan['dncOverride'];
  /** SP2: the override used to place it, for `agency_manual_call.hours_overridden`. */
  hoursOverrideNote: string | null;
}

export interface CallActionSuccess {
  call: AgencyManualCall;
  /** The actor is not the agent who placed the call (a supervisor). */
  onBehalf: boolean;
}

export interface HangupSuccess extends CallActionSuccess {
  /** A hang-up was issued: false when the call had already ended (an idempotent no-op, not audited). */
  hungUp: boolean;
}

/**
 * The `dnc_entries` row a soft-phone mark landed on, for the `dnc_entry.created` audit
 * row: `created` false when the number was already listed at that scope (nothing new
 * was recorded, so nothing is audited as created).
 */
export interface DncEntryWritten {
  id: string;
  created: boolean;
}

export interface DispositionSuccess {
  response: AgencyManualCallDispositionResponse;
  onBehalf: boolean;
  /** The same code again: notes/callback updated, nothing settled a second time. */
  replay: boolean;
  /**
   * A suppress code's DNC row, with the scope it was written at ({@link manualDncScope}, the
   * one rule the write and its audit share); null when the code does not suppress, or on a replay.
   */
  dncEntry: (DncEntryWritten & { scope: 'campaign' | 'account' }) | null;
}

export interface DncSuccess {
  response: AgencyManualCallDncResponse;
  onBehalf: boolean;
  /** Null when nothing was recorded (an unusable number). */
  dncEntry: DncEntryWritten | null;
}

export interface SessionSwitchSuccess {
  response: AgencySessionStateResponse;
  /**
   * The state the answer was decided from (audit's from-state): for the switch, the
   * read of the pass that decided, so a re-read after a lost CAS, not the first read.
   */
  fromState: AgencyAgentState | null;
  campaignId: string;
  /** `switchToSoftphone` only: deferred behind a reservation, call or wrap-up. */
  queued: boolean;
  /**
   * `switchToSoftphone` only: the session was already on the soft phone, or the switch
   * already queued — an idempotent repeat that changed nothing, and is not audited again.
   */
  unchanged: boolean;
}

export interface SoftphoneServiceDeps {
  agents: AgentStateMachine;
  stations: StationRegistry;
  breaks: BreakRegistry;
  dialer: Pick<AgencyDialer, 'hasUnannouncedAttempt'>;
  dnc: Pick<DncRegistry, 'checkEntry'>;
  manual: ManualDialer;
  /** The tag's dedicated caller IDs (DN4), cached: `pacing/dedicated-caller-ids.ts`. */
  dedications: Pick<DedicatedCallerIdCache, 'read'>;
  /**
   * One number, one dial at a time (SEC7): the runtime's, shared with the dialer. Absent (a
   * harness): a lock of this service's own, in this process.
   */
  dialLocks?: Pick<DialLocks, 'acquire'>;
}

const refuse = (refusal: SoftphoneRefusal): { ok: false; refusal: SoftphoneRefusal } => ({ ok: false, refusal });

export class SoftphoneService {
  private readonly dialLocks: Pick<DialLocks, 'acquire'>;

  constructor(private readonly deps: SoftphoneServiceDeps) {
    this.dialLocks = deps.dialLocks ?? new DialLocks(null, '');
  }

  // ─── Lookups ──────────────────────────────────────────────────────────────

  /** The actor's own live session in their tenant and account. */
  private async ownSession(sessionId: string, actor: SoftphoneActor): Promise<AgencyAgentSessionRecord | null> {
    if (!isUuid(sessionId)) return null;
    const session = await agencyAgentSessionRepository.findById(sessionId);
    if (!session || session.left_at) return null;
    if (session.tenant_id !== actor.tenantId || session.account_id !== actor.accountId) return null;
    return session.agent_user_id === actor.userId ? session : null;
  }

  /** A call the actor may act on: their own, or any in the account for a supervisor. */
  private async visibleCall(
    callId: string,
    actor: SoftphoneActor,
  ): Promise<{ call: AgencyManualCallRecord; onBehalf: boolean } | null> {
    const call = await agencyManualCallRepository.findById(callId, { tenantId: actor.tenantId, accountId: actor.accountId });
    if (!call) return null;
    const onBehalf = call.agent_user_id !== actor.userId;
    if (onBehalf && !actor.supervise) return null;
    return { call, onBehalf };
  }

  private async wire(call: AgencyManualCallRecord): Promise<AgencyManualCall> {
    const wire = await this.deps.manual.wireFor(call);
    if (!wire) throw new Error(`manual call ${call.id} vanished between its write and its read`);
    return wire;
  }

  /**
   * The tag, when the actor may log to it (`taggable-campaign.ts`): in the account, `running`
   * or `paused`, and staffed unless a supervisor — the rule bootstrap's `taggable_campaigns`
   * lists by.
   */
  private taggable(campaignId: string, actor: SoftphoneActor): Promise<AgencyCampaignRecord | null> {
    return findTaggableCampaign(campaignId, actor);
  }

  // ─── Reads ────────────────────────────────────────────────────────────────

  /**
   * The session's unsettled call — live, or ended and awaiting its outcome — as the
   * live wire row (contact context and prior attempts), or null. For bootstrap's
   * `call` and the `manual_call_live` / `outcome_pending` bodies.
   */
  async getLiveForSession(sessionId: string): Promise<AgencyManualCall | null> {
    if (!isUuid(sessionId)) return null;
    const unsettled = await agencyManualCallRepository.findUnsettledForSession(sessionId);
    return unsettled ? this.deps.manual.wireFor(unsettled) : null;
  }

  /** Whether this process is driving a live soft-phone call on the session. */
  hasLiveCall(sessionId: string): boolean {
    return this.deps.manual.hasLiveCall(sessionId);
  }

  // ─── Place a call (§4.1 steps 1–4) ────────────────────────────────────────

  /**
   * Dial from the actor's session on the soft phone.
   *
   * Refusals, in the order checked: `session_not_found`; `manual_call_live` /
   * `outcome_pending` (the session's unsettled call); `not_on_softphone` (not on the
   * `soft_phone` break); `station_unavailable` (no open station socket on this
   * replica); `campaign_required` (no campaign while the account's setting asks for one);
   * `campaign_not_taggable`; `fields_invalid`; then the pre-dial's
   * `override_note_invalid`, `invalid_number`, `caller_id_not_allowed`,
   * `contact_in_flight`, `outside_calling_hours`, `dnc_override_not_allowed`, `dnc_listed`,
   * `dnc_unavailable` (`manual-predial.ts`); `dnc_override_limit_reached` (SEC3, counted in the
   * insert's transaction; `dial_failed` when the count cannot be read); `dial_failed` when Redis
   * cannot answer the session claim;
   * and from the dial, `concurrency_limit`, `station_unavailable` or `dial_failed` (a
   * bridge refusal this code does not name).
   *
   * On success the call is in the bridge's hands and the answer is the row as it is
   * now (usually `dialing` or `ringing`); the `manual_call` frames carry the rest. A
   * dial the carrier refused outright is a success too, answered as the row it
   * ended and settled as (`failed`).
   */
  async placeCall(actor: SoftphoneActor, req: PlaceCallRequest): Promise<SoftphoneResult<PlaceCallSuccess>> {
    const session = await this.ownSession(req.sessionId, actor);
    if (!session) return refuse({ code: 'session_not_found' });

    const pending = await this.pendingRefusal(session.id);
    if (pending) return refuse(pending);

    const live = await this.deps.agents.get(session.id);
    if (!onSoftphoneBreak(live, session)) {
      return refuse({ code: 'not_on_softphone' });
    }
    const socket = this.deps.stations.socketFor(session.id);
    if (!socket || socket.readyState !== 1 /* OPEN */ || !this.deps.stations.isLocallyOwned(session.id)) {
      return refuse({ code: 'station_unavailable' });
    }

    // "Every call must belong to a campaign" (docs/call-log.md §5): with the account's setting
    // on, a dial that names no campaign is refused, whoever dials (a supervisor is not exempt,
    // CL5), and before the fields are judged. Read fresh for each such dial; a read that fails
    // throws, so a dial is never let through on a setting that could not be read.
    if (!req.campaignId && (await agencyCallSettingsRepository.requireCampaign(actor.tenantId, actor.accountId)).on) {
      return refuse({ code: 'campaign_required' });
    }

    let tag: AgencyCampaignRecord | null = null;
    if (req.campaignId) {
      tag = await this.taggable(req.campaignId, actor);
      if (!tag) return refuse({ code: 'campaign_not_taggable' });
      // A tagged call dials from the campaign's pool: only the numbers still dialable on
      // its carrier account (PL13, CR9).
      tag = await withDialableCallerIds(tag);
    }

    const settings = await agencySoftphoneSettingsRepository.get(actor.tenantId, actor.accountId);
    const fields = validateCallFieldValues(settings.call_fields, req.fields, { requireFilled: false });
    if (!fields.ok) return refuse({ code: 'fields_invalid', details: fields.details });

    // Untagged: any number available to the account, on any carrier. The chosen caller
    // ID's number then decides the carrier account the call is placed on (a number synced
    // from a tenant's own carrier account dials on that account's credential).
    const available = tag ? [] : await tenantPhoneAssignmentRepository.findAvailableForAccount(actor.tenantId, actor.accountId);
    const accountNumbers = available
      .map((n) => n.phone_number)
      .filter((n): n is string => typeof n === 'string');

    // The account's recording ceiling, applied to the call's own `recording_requested` as the
    // bridge applies it to the media leg; NULL or a failed read records nothing (as inbound).
    const allowRecording = (await accountSettingsRepository.getAllowRecording(actor.tenantId, actor.accountId)
      .catch((err: unknown) => {
        log.warn({ err, accountId: actor.accountId }, 'Could not read allow_recording — the soft-phone call is not recorded');
        return null;
      })) === true;

    // The tenant's dialling policy (SEC10, SEC14) and, untagged, the account's own calling window
    // (SEC13). Either read failing throws: no dial on a policy or a window that could not be read.
    const [policy, accountWindow] = await Promise.all([
      getDiallingPolicyReader().forTenant(actor.tenantId),
      tag ? Promise.resolve(ACCOUNT_CALLING_WINDOW_DEFAULTS) : agencyCallSettingsRepository.callingWindow(actor.tenantId, actor.accountId),
    ]);

    const predial = await runManualPredial({
      tenantId: actor.tenantId,
      accountId: actor.accountId,
      to: req.to,
      defaultCountryCode: defaultPhoneCountryCode(),
      requestedCallerId: req.callerId,
      tag,
      accountNumbers,
      settings,
      allowRecording,
      overrides: req.overrides ?? null,
      now: new Date(),
      actor: { userId: actor.userId, supervise: actor.supervise },
      policy,
      accountWindow,
    }, {
      dnc: this.deps.dnc,
      findRosterMatches: (campaignId, phone) => agencyContactRepository.findForManualMatch(campaignId, phone),
      findInFlightInAccount: (phone) => agencyContactRepository.findInFlightForAccount(actor.tenantId, actor.accountId, phone),
      findBusyInboundInAccount: (phone) => agencyInboundCallRepository.findBusyForNumber(actor.tenantId, actor.accountId, phone),
      // The cached map, fed to the pure `selectCallerId`: it applies `resolveCallerId` with the
      // requested number as the sticky and refuses one outside the tag's set, which the
      // one-contact helper (`callerIdForContact`) does not.
      findDedicatedCallerIds: (campaignId) => this.deps.dedications.read(campaignId),
    });
    if (!predial.ok) {
      // A refused destination is reported however the refusal is finally answered (SEC16).
      if (predial.refusal.code === 'destination_not_allowed') {
        reportDestinationRefused(
          { tenantId: actor.tenantId, accountId: actor.accountId, path: 'softphone', userId: actor.userId },
          { reason: predial.refusal.reason, callingCode: predial.refusal.calling_code },
        );
      }
      // The session's unsettled call comes first in the order of refusals, but it was
      // read above, before the pre-dial's awaits and outside the session lock. A second
      // dial from this session that committed meanwhile has claimed the roster contact,
      // so the pre-dial sees it `in_flight` and would answer `contact_in_flight` for the
      // agent's OWN call. Asked again here, the session's call wins, as it does inside
      // step 3's lock.
      const own = await this.pendingRefusal(session.id);
      return own ? refuse(own) : predial;
    }
    const plan = predial.plan;
    const carrier = softphoneCarrier(tag, available, plan.callerId);

    // The number's lock (SEC7), taken in step 3 below: released on every way out, unless the
    // dial took it over.
    let numberLock: DialLockHandle | null = null;
    let numberHandedOver = false;
    try {

      // The call back's link (CL1): only to a Missed row of this account whose caller is the
      // number being dialled, so "Call back · to the 3:12 PM missed call" is never said of a call
      // to someone else (the agent may have changed the number on the pad). A link that does not
      // hold, or cannot be read, is dropped: it is a marker, and never a reason to refuse a dial.
      const callbackOfInboundCallId = req.callbackOfInboundCallId && UUID_RE.test(req.callbackOfInboundCallId)
        && await agencyInboundCallRepository
          .isMissedCallFrom(actor.tenantId, actor.accountId, req.callbackOfInboundCallId, plan.destinationE164)
          .catch((err: unknown) => {
            log.warn({ err, accountId: actor.accountId }, 'Could not check a call back\'s missed call — the call is placed without the link');
            return false;
          })
        ? req.callbackOfInboundCallId
        : null;

      // ── Step 3: the row and the contact claim, in ONE transaction ────────────
      // The session row is locked first, so two dials from one session serialise here
      // and the second meets the first's committed row (manual_call_live), never a
      // half-claimed contact.
      const client = await getPool().connect();
      let call: AgencyManualCallRecord;
      try {
        await client.query('BEGIN');
        const locked = await client.query<{ break_reason: string | null }>(
          'SELECT break_reason FROM agency_agent_sessions WHERE id = $1 FOR UPDATE', [session.id],
        );
        // Under the lock: a `/break` to another reason that committed after the read
        // above has left the soft phone (`setBreakLeavingSoftphone`, the other side of
        // this lock), and no call may start on the break it left.
        if (locked.rows[0]?.break_reason !== SOFTPHONE_BREAK_REASON) {
          await client.query('ROLLBACK');
          return refuse({ code: 'not_on_softphone' });
        }
        const existing = await agencyManualCallRepository.findUnsettledForSession(session.id, { client });
        if (existing) {
          await client.query('ROLLBACK');
          return refuse(await this.unsettledRefusal(existing));
        }
        // ── One number, one dial at a time (SEC7, docs/security.md §1.1) ─────────
        // Another call is ringing or talking to this customer in this account (another agent's
        // soft phone, a paced dial): refused before anything is written. Taken under the session
        // lock, so a second dial from THIS session meets the first's row just above
        // (`manual_call_live`, with the call), never the first's lock. A Redis error takes
        // nothing and lets the dial go (SEC8).
        const taken = await this.dialLocks.acquire(
          { tenantId: actor.tenantId, accountId: actor.accountId, phone: plan.destinationE164 },
          `manual:${session.id}`,
        );
        if (!taken.ok) {
          await client.query('ROLLBACK');
          return refuse({ code: 'customer_being_called' });
        }
        numberLock = taken.handle;
        // SEC3: a DNC override is capped per person per account over a rolling window, counted
        // here under a per-person advisory lock so two overriding dials cannot both pass the cap.
        // A count that cannot be read refuses the dial (fail closed): nothing has been written.
        if (plan.dncOverride) {
          const cap = await this.dncOverrideCap(actor, client);
          if (cap !== null) {
            await client.query('ROLLBACK');
            return refuse(cap);
          }
        }
        let contact: { contactId: string; claimed: boolean; priorState: AgencyManualCallRecord['contact_prior_state'] } | null = null;
        if (tag && plan.contact) {
          const claim = await agencyContactRepository.claimForManual(tag.id, plan.contact.id, { client });
          if (claim.outcome === 'busy' || (claim.outcome === 'linked' && claim.state === 'in_flight')) {
            await client.query('ROLLBACK');
            return refuse({ code: 'contact_in_flight', campaign_id: tag.id, contact_id: plan.contact.id });
          }
          if (claim.outcome === 'claimed') contact = { contactId: plan.contact.id, claimed: true, priorState: claim.priorState };
          else if (claim.outcome === 'linked') contact = { contactId: plan.contact.id, claimed: false, priorState: null };
        }
        const created = await agencyManualCallRepository.create({
          tenantId: actor.tenantId,
          accountId: actor.accountId,
          sessionId: session.id,
          agentUserId: actor.userId,
          campaignId: tag?.id ?? null,
          contact,
          destinationE164: plan.destinationE164,
          callerId: plan.callerId,
          fields: fields.values,
          // Never on a carrier whose calls are not recorded, so the agent is not told they are (GS11).
          recordingRequested: plan.recordingRequested && carrierRecordsCalls(carrier.provider),
          analysisProfileId: plan.analysisProfileId,
          dncOverride: plan.dncOverride,
          hoursOverrideNote: plan.hoursOverrideNote,
          callbackOfInboundCallId,
        }, { client });
        if (!created.ok) {
          await client.query('ROLLBACK');
          return created.existing
            ? refuse(await this.unsettledRefusal(created.existing))
            : refuse({ code: 'not_on_softphone' });
        }
        // SEC104: a DNC or calling-hours override's audit row in this transaction, so the call
        // and the row saying it went through a block commit or roll back together.
        await auditManualCallOverrides(client, {
          tenantId: actor.tenantId, accountId: actor.accountId, userId: actor.userId,
          callId: created.call.id, campaignId: tag?.id ?? null,
          dncOverride: plan.dncOverride, hoursOverrideNote: plan.hoursOverrideNote,
        });
        await client.query('COMMIT');
        call = created.call;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }

      // ── Step 1: the session claim in Redis ───────────────────────────────────
      // After the commit, so the claim names a row that exists. An end-break that won
      // the race leaves the session `available`: the row is closed undialled.
      let claim = await this.deps.agents.claimManual(session.id, call.id);
      if (!claim.ok && claim.reason === 'held') {
        // This row is the session's only unsettled call (the insert proved it), so
        // another id in the field is stale: clear it by its id and try once more.
        log.warn({ sessionId: session.id, heldBy: claim.heldBy }, 'Stale soft-phone claim found at dial — clearing it');
        await this.deps.agents.releaseManual(session.id, claim.heldBy);
        claim = await this.deps.agents.claimManual(session.id, call.id);
      }
      if (!claim.ok) {
        await this.deps.manual.abandonUndialled(call.id);
        // Redis did not answer: nothing says the agent is off the soft phone, so say what
        // happened (retry) rather than send them to a switch they already made.
        return refuse({ code: claim.reason === 'unavailable' ? 'dial_failed' : 'not_on_softphone' });
      }

      // ── Step 4: dial, agent first ─────────────────────────────────────────────
      // From here the manual dialer owns the number's lock: it lets it go when the call leaves it
      // (`ManualDialer.untrack`), on every way out of the dial.
      numberHandedOver = true;
      const dialed = await this.deps.manual.dial(call, {
        dialLock: numberLock ?? undefined, socket, ...carrier, customerTimezone: plan.windowTimezone,
      });
      if (!dialed.ok) {
        // The bridge's bottom guard (SEC12) refused the leg after the pre-dial let it through: the
        // tenant's policy changed between the two. Answered as the pre-dial would have, never
        // overridable.
        if (dialed.failure === 'destination_not_allowed') {
          return refuse({ code: 'destination_not_allowed', reason: 'country_not_allowed', calling_code: destinationOf(plan.destinationE164) });
        }
        if (dialed.failure === 'outside_calling_hours') {
          return refuse({ code: 'outside_calling_hours', ...plan.window, next_open_at: null, limit: 'ceiling', overridable: false });
        }
        return refuse({ code: dialed.failure });
      }

      const fresh = await agencyManualCallRepository.findById(call.id, { tenantId: actor.tenantId, accountId: actor.accountId });
      return {
        ok: true,
        call: await this.wire(fresh ?? call),
        dncOverride: plan.dncOverride,
        hoursOverrideNote: plan.hoursOverrideNote,
      };
    } finally {
      if (!numberHandedOver) await numberLock?.release();
    }
  }

  /**
   * SEC3: the refusal for a DNC override past the per-person cap, or null when it is within it.
   * In `placeCall`'s transaction, before the row is written; a fault reading the count is
   * `dial_failed` (nothing dialled; the caller rolls back).
   */
  private async dncOverrideCap(actor: SoftphoneActor, client: PoolClient): Promise<SoftphoneRefusal | null> {
    let used: number;
    try {
      used = await agencyManualCallRepository.lockAndCountDncOverrides({
        tenantId: actor.tenantId,
        accountId: actor.accountId,
        agentUserId: actor.userId,
        since: new Date(Date.now() - SOFTPHONE_DNC_OVERRIDE_WINDOW_HOURS * 3_600_000),
      }, { client });
    } catch (err) {
      log.error({ err, accountId: actor.accountId }, 'Could not count DNC overrides — the override dial is refused');
      return { code: 'dial_failed' };
    }
    if (used < SOFTPHONE_DNC_OVERRIDE_DAILY_MAX) return null;
    log.warn({ accountId: actor.accountId, used }, 'DNC override refused: the person has reached the cap');
    return {
      code: 'dnc_override_limit_reached',
      limit: SOFTPHONE_DNC_OVERRIDE_DAILY_MAX,
      window_hours: SOFTPHONE_DNC_OVERRIDE_WINDOW_HOURS,
    };
  }

  /** `manual_call_live` (still live) or `outcome_pending` (ended, awaiting its outcome). */
  private async unsettledRefusal(existing: AgencyManualCallRecord): Promise<SoftphoneRefusal> {
    const call = await this.wire(existing);
    return existing.state === 'ended' ? { code: 'outcome_pending', call } : { code: 'manual_call_live', call };
  }

  private async pendingRefusal(sessionId: string): Promise<SoftphoneRefusal | null> {
    const existing = await agencyManualCallRepository.findUnsettledForSession(sessionId);
    return existing ? this.unsettledRefusal(existing) : null;
  }

  // ─── Hang up (SP3) ────────────────────────────────────────────────────────

  /**
   * Hang up the call, while ringing too (SP3: VoiceLink cannot stop the customer's
   * phone ringing, Plivo can; the call's `can_cancel_ringing` tells the agent). Idempotent: a call that already ended answers its row. Answers
   * the row as read right after the hangup was issued — the `manual_call` frame is
   * the authority for "over". A live call this process does not hold (a crash's
   * leftover) answers its row unchanged; the orphan sweep ends it. `hungUp` is true
   * only when a hang-up was actually issued (A11): false for a call that had already
   * ended and for that leftover, so the caller audits only a real hang-up.
   */
  async hangup(actor: SoftphoneActor, callId: string): Promise<SoftphoneResult<HangupSuccess>> {
    const found = await this.visibleCall(callId, actor);
    if (!found) return refuse({ code: 'call_not_found' });
    let hungUp = false;
    if (found.call.state !== 'ended') {
      hungUp = await this.deps.manual.hangup(found.call.id, found.onBehalf ? 'supervisor' : 'agent');
      if (hungUp) await this.deps.manual.settled(found.call.id);
    }
    const fresh = await agencyManualCallRepository.findById(found.call.id, { tenantId: actor.tenantId, accountId: actor.accountId });
    return { ok: true, call: await this.wire(fresh ?? found.call), onBehalf: found.onBehalf, hungUp };
  }

  // ─── Details (PATCH /calls/:id) ───────────────────────────────────────────

  /**
   * Replace the call's field values and/or notes while it is live or awaiting its
   * outcome (last write wins; `notes: ''` clears). Fields are validated against the
   * set in force, `required` not enforced (`fields_invalid`), and replace the stored
   * values wholesale; omitted `fields`, or `{}` while no call fields are in force, leave
   * them unchanged (`submittedCallFields`). A settled call is `call_settled`.
   */
  async updateDetails(
    actor: SoftphoneActor,
    callId: string,
    patch: { fields?: AgencyCallFieldValues; notes?: string },
  ): Promise<SoftphoneResult<CallActionSuccess>> {
    const found = await this.visibleCall(callId, actor);
    if (!found) return refuse({ code: 'call_not_found' });
    if (found.call.settled_at !== null) return refuse({ code: 'call_settled', call: await this.wire(found.call) });
    let fields: AgencyCallFieldValues | undefined;
    if (patch.fields !== undefined) {
      const settings = await agencySoftphoneSettingsRepository.get(actor.tenantId, actor.accountId);
      // `{}` with no call fields in force is no change (see `submittedCallFields`).
      const submitted = submittedCallFields(settings.call_fields, patch.fields);
      if (submitted !== undefined) {
        const valid = validateCallFieldValues(settings.call_fields, submitted, { requireFilled: false });
        if (!valid.ok) return refuse({ code: 'fields_invalid', details: valid.details });
        fields = valid.values;
      }
    }
    const updated = await agencyManualCallRepository.updateDetails(found.call.id, {
      ...(fields !== undefined ? { fields } : {}),
      ...(patch.notes !== undefined ? { notes: patch.notes } : {}),
    });
    if (!updated) {
      const now = await agencyManualCallRepository.findById(found.call.id, { tenantId: actor.tenantId, accountId: actor.accountId });
      return refuse({ code: 'call_settled', call: await this.wire(now ?? found.call) });
    }
    const call = await this.deps.manual.sendFrame(updated) ?? await this.wire(updated);
    return { ok: true, call, onBehalf: found.onBehalf };
  }

  // ─── The outcome (§4.1 step 7, §5) ────────────────────────────────────────

  /**
   * Save the call's outcome and settle it: the code against the call's catalog (the
   * tag's, else the settings', else the built-in), its note / callback, the fields
   * with `required` enforced; then ONE transaction — `recordDisposition`, the DNC
   * mark for a suppress code (campaign scope when tagged to a campaign whose list holds
   * the number, else the call's account, CL6;
   * B8, `dnc-mark.ts`), the
   * roster contact (`settleFromManual`, §5) — and after the commit the Redis claim
   * is released. The same code again is an idempotent replay (notes and callback
   * last-write-wins; nothing settles twice): a corrected callback time also moves the
   * contact this call settled (`rescheduleFromManualReplay`), and nothing else repeats
   * — no DNC mark, no settlement, no claim release.
   *
   * Refusals: `call_not_found`; `manual_call_live` (not ended yet);
   * `disposition_invalid`; `fields_invalid`; `call_settled` (another code saved,
   * lapsed, or the call never bridged so there was nothing to write up).
   */
  async submitDisposition(
    actor: SoftphoneActor,
    callId: string,
    req: SubmitDispositionRequest,
  ): Promise<SoftphoneResult<DispositionSuccess>> {
    const found = await this.visibleCall(callId, actor);
    if (!found) return refuse({ code: 'call_not_found' });
    const row = found.call;
    if (row.state !== 'ended') return refuse({ code: 'manual_call_live', call: await this.wire(row) });

    const tag = row.campaign_id ? await agencyCampaignRepository.findById(row.campaign_id) : null;
    const settings = await agencySoftphoneSettingsRepository.get(actor.tenantId, actor.accountId);
    // Untagged: the soft phone's own outcomes, else the account's template chain's, read now (CT11).
    const tagged = row.campaign_id !== null;
    const follow = tagged ? null : await untaggedOutcomesTemplate({ tenantId: actor.tenantId, accountId: actor.accountId }, settings);
    const { catalog, source } = resolveManualCatalog(tag, tagged, settings, follow?.disposition_catalog ?? []);
    // A promise needs a contact this call settles (PT13): one it CLAIMED from the tag's roster.
    // With no contact there is nowhere to keep it, and a contact the call only linked (one
    // already closed, exhausted or suppressed) is not settled by it, so a follow-up would never
    // be booked though the pad promised one. Refused before the fields, so the agent is told
    // this rather than asked for a date; the pads hide such entries on these calls.
    const asked = resolveDisposition(catalog, req.code);
    if (asked.ok && asked.entry.requires_promise === true && !(row.contact_id && row.contact_claimed)) {
      return refuse({ code: 'disposition_invalid', reason: 'promise_needs_contact' });
    }
    const now = new Date();
    // The contact up front: a promise's "today" is the customer's (PT4).
    const contact = row.contact_id ? await agencyContactRepository.findById(row.contact_id) : null;
    const promiseZone = promiseZoneFor(contact?.timezone, tag?.default_timezone);
    const prepared = prepareManualDisposition({
      catalog,
      code: req.code,
      notes: req.notes,
      callbackAt: req.callbackAt,
      promiseDate: req.promiseDate,
      promiseAmount: req.promiseAmount,
      promiseToday: todayIn(promiseZone, now) ?? undefined,
      recorded: { code: row.disposition_code, promiseDate: promiseDateText(row.promise_date ?? null) },
      callFields: settings.call_fields,
      submittedFields: req.fields,
      storedFields: row.fields ?? {},
      now,
    });
    if (!prepared.ok) return prepared;
    const { entry, notes, callbackAt, promise } = prepared.prepared;
    // A promise is only ever asked by a campaign catalogue (the soft phone's own refuses
    // `requires_promise`, and the template catalogue it follows is passed through the same rules,
    // `asSoftphoneCatalog`), and only on a call that claimed its contact (above). Its follow-up
    // (PT2) takes the callback arm; without one a promise books nothing (PT3).
    const followUpAt = promiseFollowUpAt(entry, promise, promiseZone);
    const { decision, nextAttemptAt } = manualDispositionDecision({
      entry, now, callbackAt: callbackAt ?? followUpAt, placed: row.dialed_at !== null, contact, tag,
      ceiling: await callingCeilingForDisplay(row.tenant_id),
    });
    // Agent station (BE-3): a call-later the agent books on their own soft-phone call is theirs, as
    // on the station; a supervisor's on-behalf save records no booker (`callbackBookerOf`).
    const callbackBooker = callbackBookerOf({
      decisionReason: decision.reason,
      entry,
      followUpBooked: followUpAt !== null,
      onBehalf: found.onBehalf,
      reservedUserId: row.agent_user_id,
    });

    const client = await getPool().connect();
    let recorded: { call: AgencyManualCallRecord; replay: boolean };
    let dncEntry: DispositionSuccess['dncEntry'] = null;
    let contactState: AgencyManualCallDispositionResponse['contact_state'] = contact?.state ?? null;
    let nextAt: Date | null = null;
    try {
      await client.query('BEGIN');
      // No automation hook: a soft-phone call is not a campaign call type yet (docs/integrations.md MV46).
      const result = await agencyManualCallRepository.recordDisposition({
        id: row.id,
        code: entry.code,
        source,
        notes,
        callbackAt,
        promiseDate: promise?.date ?? null,
        promiseAmount: promise?.amount ?? null,
        ...(prepared.prepared.fields !== undefined ? { fields: prepared.prepared.fields } : {}),
        actorUserId: actor.userId,
        onBehalf: found.onBehalf,
      }, { client });
      if (!result.ok) {
        await client.query('ROLLBACK');
        if (result.reason === 'not_found') return refuse({ code: 'call_not_found' });
        const current = result.call ?? row;
        if (result.reason === 'live') return refuse({ code: 'manual_call_live', call: await this.wire(current) });
        return refuse({ code: 'call_settled', call: await this.wire(current) });
      }
      if (!result.replay) {
        if (entry.suppress === true) {
          const marked = await markDnc({
            tenantId: row.tenant_id,
            ...dncMarkScope(row),
            phoneE164: row.destination_e164,
            reason: `disposition:${entry.code}`,
            addedBy: actor.userId,
          }, {
            client,
            auditCreated: softphoneDncEntryCreated({
              tenantId: actor.tenantId, accountId: actor.accountId, userId: actor.userId, callId: row.id,
              scope: manualDncScope(row), campaignId: row.campaign_id, onBehalf: found.onBehalf, dispositionCode: entry.code,
            }),
          });
          if (marked.written) dncEntry = { id: marked.written.id, created: !marked.alreadyPresent, scope: manualDncScope(row) };
        }
        const settled = await agencyContactRepository.settleFromManual({
          manualCallId: row.id,
          decision: { contactState: decision.contactState, nextAttemptAt, suppressedReason: decision.suppressedReason },
          charge: row.dialed_at !== null ? 'attempt' : 'none',
          lastOutcome: row.outcome,
          lastDisposition: entry.code,
          callbackBooker,
        }, { client });
        if (settled) {
          contactState = settled.state;
          nextAt = settled.applied === 'settled' && settled.state === 'pending' ? settled.nextAttemptAt : null;
        }
        // A suppress outcome on a tagged call takes the number off the tag's roster, as
        // Mark DNC does (`markDnc` below): every other row of that campaign carrying it
        // (a household landline listed twice) leaves too, in this transaction, rather
        // than staying `pending` until pacing claims each one and its DNC gate
        // suppresses it. After the settlement, so the call's own contact is settled by
        // its decision first; a swept row keeps any reason it was already suppressed for.
        if (entry.suppress === true && row.campaign_id) {
          await agencyContactRepository.suppressByPhone(
            row.campaign_id, row.destination_e164, decision.suppressedReason ?? 'dnc', {}, { client },
          );
        }
      } else if ((callbackAt || followUpAt) && nextAttemptAt && decision.contactState === 'pending') {
        // A replay that corrected the callback time: the call row took the new
        // `callback_at` above, and the contact this call settled moves with it, as the
        // station's replay does through `releaseFromDisposition` (only while the contact
        // is still `pending` on this code). Nothing else runs twice — no DNC mark,
        // no settlement, no attempt charged, no claim released.
        const moved = await agencyContactRepository.rescheduleFromManualReplay({
          manualCallId: row.id, dispositionCode: entry.code, nextAttemptAt, callbackBooker,
        }, { client });
        if (moved) {
          contactState = moved.state;
          nextAt = moved.nextAttemptAt;
        }
      }
      // The contact's latest promise, or an earlier one followed up (PT6, PT7), in this
      // transaction; on a replay too, so a corrected promise reaches the contact.
      if (row.contact_id) {
        const callAt = new Date(row.created_at);
        const write = promise ? contactPromiseWrite(promise, promiseZone, callAt) : null;
        if (write) await agencyContactRepository.recordContactPromise({ contactId: row.contact_id, promise: write }, { client });
        else await agencyContactRepository.notePromiseFollowUp({ contactId: row.contact_id, callAt }, { client });
      }
      await client.query('COMMIT');
      recorded = { call: result.call, replay: result.replay };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }

    if (!recorded.replay) await this.deps.agents.releaseManual(row.session_id, row.id);
    else if (contact && nextAt === null) {
      contactState = (await agencyContactRepository.findById(contact.id).catch(() => null))?.state ?? contactState;
    }
    const call = await this.deps.manual.sendFrame(recorded.call) ?? await this.wire(recorded.call);
    return {
      ok: true,
      onBehalf: found.onBehalf,
      replay: recorded.replay,
      dncEntry,
      response: {
        call,
        contact_state: contactState,
        next_attempt_at: nextAt ? nextAt.toISOString() : null,
        callback_requested_at: callbackAt ? callbackAt.toISOString() : null,
      },
    };
  }

  // ─── Mark DNC (POST /calls/:id/dnc) ───────────────────────────────────────

  /**
   * Mark the dialled number Do Not Call for the call's ACCOUNT (SEC5; every roster row of a
   * tagged call's campaign carrying the number also leaves the roster, as the station's mark
   * does) — never tenant-wide,
   * which is the station's `agency.dnc.manage` escalation (`dnc-mark.ts`) — one
   * transaction (B8). Allowed on any call the actor can see, live or settled.
   */
  async markDnc(
    actor: SoftphoneActor,
    callId: string,
    req: { reason?: string } = {},
  ): Promise<SoftphoneResult<DncSuccess>> {
    const found = await this.visibleCall(callId, actor);
    if (!found) return refuse({ code: 'call_not_found' });
    const row = found.call;
    const client = await getPool().connect();
    let recorded: Awaited<ReturnType<typeof markDnc>>;
    try {
      await client.query('BEGIN');
      if (row.campaign_id) {
        await agencyContactRepository.suppressByPhone(
          row.campaign_id, row.destination_e164, 'dnc',
          row.contact_id ? { alwaysContactId: row.contact_id } : {},
          { client },
        );
      }
      recorded = await markDnc({
        tenantId: row.tenant_id,
        ...dncMarkScope(row),
        phoneE164: row.destination_e164,
        ...(req.reason !== undefined ? { reason: req.reason } : {}),
        addedBy: actor.userId,
      }, {
        client,
        auditCreated: softphoneDncEntryCreated({
          tenantId: actor.tenantId, accountId: actor.accountId, userId: actor.userId, callId: row.id,
          scope: manualDncScope(row), campaignId: row.campaign_id, onBehalf: found.onBehalf,
        }),
      });
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    const contact = row.contact_id ? await agencyContactRepository.findById(row.contact_id).catch(() => null) : null;
    await this.deps.manual.sendFrame(row);
    return {
      ok: true,
      onBehalf: found.onBehalf,
      dncEntry: recorded.written ? { id: recorded.written.id, created: !recorded.alreadyPresent } : null,
      response: {
        call_id: row.id,
        phone_e164: recorded.phoneE164 ?? row.destination_e164,
        scope: manualDncScope(row),
        dnc_recorded: recorded.recorded,
        contact_state: contact?.state ?? null,
      },
    };
  }

  // ─── Switching a campaign session (SP7, §4.2) ─────────────────────────────

  /**
   * Put the actor's campaign session on the soft phone: `break` with
   * `soft_phone`, QUEUED exactly like a break while the agent is reserved, on a call
   * or in wrap-up (`breakMustWait`), and applied by `releaseAgent` at its end. The
   * `agent_state` frame announces it (suppressed for an unannounced dial, as the
   * break route does). Already on the soft phone, or the switch already queued: an
   * idempotent success marked `unchanged` (not audited a second time).
   *
   * The immediate switch is a CAS from the state just read (`transition`), never an
   * unconditional set: a pacing tick that reserved the agent between the read and the
   * write must not have its fresh `reserved` overwritten (the dial would ring with no
   * agent). A lost CAS re-reads once — now reserved, the switch is queued like any
   * break, and `fromState` is that re-read — and a write Redis cannot answer is
   * `dial_failed` (503, nothing changed).
   *
   * Refusals: `session_not_found`; `wrong_session_kind` (a soft-phone session);
   * `dial_failed` (the agent state store did not answer, or the state kept moving).
   */
  async switchToSoftphone(sessionId: string, actor: SoftphoneActor): Promise<SoftphoneResult<SessionSwitchSuccess>> {
    const session = await this.ownSession(sessionId, actor);
    if (!session) return refuse({ code: 'session_not_found' });
    if (!isCampaignSession(session)) return refuse({ code: 'wrong_session_kind' });
    const base = { session_id: session.id, campaign_id: session.campaign_id, kind: session.kind } as const;
    let live = await this.deps.agents.get(session.id);
    // What the decision was made from, for the audit's `from_state`: the state read on
    // the pass that decided, which after a lost CAS is the re-read (`reserved`, say),
    // not the first read the CAS lost on.
    const fromState = () => live?.state ?? null;
    const since = new Date().toISOString();

    for (let pass = 0; pass < 2; pass++) {
      if (onSoftphoneBreak(live, session)) {
        return {
          ok: true, fromState: fromState(), campaignId: session.campaign_id, queued: false, unchanged: true,
          response: { ...base, state: 'break', since, break_reason: SOFTPHONE_BREAK_REASON },
        };
      }
      if (breakMustWait(live?.state)) {
        const busy = live!.state;
        const alreadyQueued = this.deps.breaks.peek(session.id)?.code === SOFTPHONE_BREAK_REASON;
        this.deps.breaks.queue(session.id, { code: SOFTPHONE_BREAK_REASON, label: SOFTPHONE_BREAK_REASON_LABEL });
        if (!this.deps.dialer.hasUnannouncedAttempt(session.id)) {
          this.deps.stations.send(session.id, {
            event: 'agent_state', state: busy, since,
            pending_state: 'break', pending_break_reason: SOFTPHONE_BREAK_REASON,
          });
        }
        return {
          ok: true, fromState: fromState(), campaignId: session.campaign_id, queued: true, unchanged: alreadyQueued,
          response: { ...base, state: busy, since, pending_state: 'break', break_reason: SOFTPHONE_BREAK_REASON },
        };
      }
      // No lease at all: there is no state to race (a reservation CASes from a live
      // `available`), so the write creates it.
      const moved = live
        ? await this.deps.agents.transition(session.id, live.state, 'break', { leaseMs: AGENT_LEASE_MS.break, breakReason: SOFTPHONE_BREAK_REASON })
        : (await this.deps.agents.set(session.id, 'break', { leaseMs: AGENT_LEASE_MS.break, breakReason: SOFTPHONE_BREAK_REASON })) === 'ok';
      if (moved) break;
      if (pass === 1 || !live) return refuse({ code: 'dial_failed' });
      live = await this.deps.agents.get(session.id);
      if (!live) return refuse({ code: 'dial_failed' });
    }
    await agencyAgentSessionRepository.setState(session.id, 'break', SOFTPHONE_BREAK_REASON);
    this.deps.stations.send(session.id, { event: 'agent_state', state: 'break', since, break_reason: SOFTPHONE_BREAK_REASON });
    return {
      ok: true, fromState: fromState(), campaignId: session.campaign_id, queued: false, unchanged: false,
      response: { ...base, state: 'break', since, break_reason: SOFTPHONE_BREAK_REASON },
    };
  }

  /**
   * Return the actor's campaign session from the soft phone: end the `soft_phone`
   * break (`available`). A switch still QUEUED is simply withdrawn (the session
   * stays in its current state). Refusals: `session_not_found`; `wrong_session_kind`
   * (a soft-phone session); `manual_call_live` while a call is live or awaiting its
   * outcome; `not_on_softphone`; `station_unavailable` (no station socket here —
   * going available needs one, as `POST /sessions/:id/available` does); `dial_failed`
   * when the agent state store cannot answer the write (nothing is written to the
   * session row and no frame is sent: the agent is still on the soft phone);
   * `tenant_read_only` when the break has started and the tenant's account is on hold
   * (docs/tenant-access.md TA51): ending it would make the agent `available`, which asks
   * pacing for calls, the transition `POST /sessions/:id/available` is refused for. Nothing
   * is written; the agent stays on the soft-phone break. Withdrawing a switch still queued
   * changes no state, so it is answered on hold as ever.
   */
  async returnFromSoftphone(sessionId: string, actor: SoftphoneActor): Promise<SoftphoneResult<SessionSwitchSuccess>> {
    const session = await this.ownSession(sessionId, actor);
    if (!session) return refuse({ code: 'session_not_found' });
    if (!isCampaignSession(session)) return refuse({ code: 'wrong_session_kind' });
    const live = await this.deps.agents.get(session.id);
    const fromState = live?.state ?? null;
    const since = new Date().toISOString();
    const base = { session_id: session.id, campaign_id: session.campaign_id, kind: session.kind } as const;

    if (this.deps.breaks.peek(session.id)?.code === SOFTPHONE_BREAK_REASON) {
      this.deps.breaks.cancel(session.id);
      const state = live?.state ?? session.state;
      if (!this.deps.dialer.hasUnannouncedAttempt(session.id)) {
        this.deps.stations.send(session.id, { event: 'agent_state', state, since });
      }
      return { ok: true, fromState, campaignId: session.campaign_id, queued: false, unchanged: false, response: { ...base, state, since } };
    }

    const pending = await this.pendingRefusal(session.id);
    if (pending) return refuse({ code: 'manual_call_live', call: (pending as { call: AgencyManualCall }).call });
    if (!onSoftphoneBreak(live, session)) {
      return refuse({ code: 'not_on_softphone' });
    }
    // TA51: the break has started (decided from the same reads as the write below), so the
    // return would land on `available`. On hold no new call may start, so it is refused before
    // anything is written, and the agent stays on the soft-phone break.
    if (getTenantAccessGate().refusesOutbound(session.tenant_id)) return refuse({ code: 'tenant_read_only' });
    if (!this.deps.stations.isLocallyOwned(session.id)) return refuse({ code: 'station_unavailable' });

    const set = await setAvailableGuarded(this.deps.agents, session.id);
    if (!set.ok) {
      // Redis did not take the write: reporting `available` here would put the agent
      // in the DB and on the console as ready while pacing (which reads Redis) never
      // sees them. Nothing changed; retry.
      // So did a `manual` claim that would not clear (`claim_not_released`).
      if (set.refusal.code === 'unavailable' || set.refusal.code === 'claim_not_released') return refuse({ code: 'dial_failed' });
      if (set.refusal.code === 'inbound_call_live') {
        return refuse({ code: 'inbound_call_live', inbound_call_id: set.refusal.inboundCallId });
      }
      return refuse(set.refusal);
    }
    await agencyAgentSessionRepository.setState(session.id, 'available');
    this.deps.stations.send(session.id, { event: 'agent_state', state: 'available', since });
    return { ok: true, fromState, campaignId: session.campaign_id, queued: false, unchanged: false, response: { ...base, state: 'available', since } };
  }

  // ─── Station reconnect (§4.1 step 9) ──────────────────────────────────────

  /** Re-adopt a live call onto a reconnected station socket; the call to restore, or null. */
  reattachStation(sessionId: string, ws: WebSocket): Promise<AgencyManualCall | null> {
    return this.deps.manual.reattachStation(sessionId, ws);
  }
}

/**
 * The scope of a soft-phone DNC mark ({@link manualDncScope}): the account the call belongs to
 * (`dnc-mark.ts`, `accountScope`), so an agent's mark never writes a tenant-wide row. A tagged call
 * whose number is on the tag's list (the case B8 and CL6 wrote as the campaign's) names the tag as
 * the mark's origin, so Insights still counts it under that campaign (SEC5, 0106).
 */
export function dncMarkScope(
  row: Pick<AgencyManualCallRecord, 'campaign_id' | 'contact_id' | 'account_id'>,
): { accountScope: string; originCampaignId?: string } {
  return {
    accountScope: row.account_id,
    ...(row.campaign_id && row.contact_id ? { originCampaignId: row.campaign_id } : {}),
  };
}

/**
 * How far a soft-phone call's Do Not Call mark reaches: the call's account, always (SEC5,
 * docs/security.md §1.1). Until SEC5 a call that matched a roster contact of its campaign marked
 * that campaign only (CL6); a customer who asks not to be called means every campaign of the
 * account, so the mark covers all of them, whatever the call was logged to. The tag's roster
 * rows carrying the number still leave its roster in the same transaction.
 */
export function manualDncScope(
  _row: Pick<AgencyManualCallRecord, 'campaign_id' | 'contact_id'>,
): 'campaign' | 'account' {
  return 'account';
}
