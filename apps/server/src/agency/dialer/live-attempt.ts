/**
 * The record the dialer keeps for an attempt it is driving, and the two pure
 * questions asked of it: what the agent's panel shows, and whether the agent has
 * ever been shown the call. Split out of `agency-dialer.ts`, which re-exports
 * nothing from here: these are the dialer's own internals.
 */
import type {
  AgencyAbandonReason,
  AgencyAttemptState,
  AgencyPriorAttempt,
  AgencyReservedAttempt,
} from '@magick-agency/contracts/agency';
import type { DialCommand } from '../dial-dispatcher.js';
import { AGENCY_WRAPUP_REDIAL_LIMIT } from '@magick-agency/contracts/agency';
import { contactPromise } from '../../db/repositories/agency/projections.js';
import { attemptCallbackOf } from '../call-later.js';
import { customerFacts } from '../customer-facts.js';

/** An attempt this replica is currently driving, and what a reconnect needs to know. */
export interface LiveAttempt {
  cmd: DialCommand;
  /**
   * When the dial went out — the start of the interval that matters for pacing.
   *
   * Held here rather than read back from `agency_call_attempts.dialed_at` because
   * every consumer is on a hot path that must not take a DB round trip: the answer
   * arm has the attempt's grace as its compliance budget, and the settle site is the one place that
   * knows both this instant and the outcome the seat time should be attributed to.
   * The column stays the durable record; this is the in-process twin, on the same
   * pattern as `answeredAt` above it.
   */
  dialedAt: Date;
  /**
   * Why this attempt reached no agent, decided at the ANSWER and read at the
   * settle site.
   *
   * Set here rather than re-derived below because the three causes are only
   * distinguishable in the instant they happen: by the time the attempt settles,
   * "the station was gone before we reached for it", "the send was refused" and
   * "the bridge refused the bind" all look identical — no socket and no bridge.
   * That collapse is exactly what made a bind failure indistinguishable from a
   * genuine no-agent abandonment in the one series that counts them.
   *
   * Null means no cause has been observed, NOT "not abandoned" — the settle site
   * still has to ask the predicate, and falls back to `bridge_late` (a bridge
   * timestamp exists, so it did connect, merely late) or `unattributed` (no
   * timestamp and no arm claimed a cause) there.
   *
   * ⚠️ These two names must stay in step with the settle site. An earlier version
   * named `no_agent_available` as the second fallback, which is now documented as
   * unproducible — and a reader matching this comment to the code would
   * "restore" the pacing residual onto the default path, which is exactly how
   * station losses came to be mislabelled in the first place.
   */
  abandonReason: AgencyAbandonReason | null;
  /** Mirrors the attempt row, so a reconnect is answered without a DB read. */
  state: AgencyAttemptState;
  /** Non-null ⇒ media is live and the customer may already be speaking. */
  bridgedAt: Date | null;
  /**
   * Mirrors the `answered_at` column — **the value we wrote**, not a second
   * derivation of it, so the settle site's abandonment predicate reads the same
   * instant the table does. Null until the carrier answers.
   */
  answeredAt: Date | null;
  /** Fetched once at dial; replayed unchanged so a resumed panel is identical. */
  priors: AgencyPriorAttempt[];
  /**
   * `FLAGS.agency_late_binding` as **this replica resolved it at the moment it
   * dialed** (`executeDial`), not as it reads now.
   *
   * Carried on the record rather than re-read at the answer because every arm
   * below has to agree with the arm that placed the call: a flag flipped mid-ring
   * would otherwise have the `answered` arm binding a socket the dial never
   * withheld, or the `ended` arm suppressing a `released` for a panel the agent is
   * looking at. It is also not on {@link DialCommand} — see `executeDial`'s
   * header for why the dialing replica is the one entitled to the decision.
   */
  lateBinding: boolean;
  /**
   * The agent's panel, built at dial time and sent at dial (early binding) or at
   * the carrier answer (late binding).
   *
   * Held here rather than rebuilt at the answer because the bind has a budget of
   * the attempt's abandonment grace (`cmd.bridgeGraceMs`, 1–5 s, 3 s by default, AG3)
   * measured from the answer, and the
   * priors read behind this panel is two joins over a contact lineage. Building
   * it at dial time is what makes late binding affordable at all.
   */
  panel: AgencyReservedAttempt;
  /**
   * Has the agent actually SEEN this call — i.e. did a `reserved` frame reach
   * their socket?
   *
   * True from before the dial under early binding, and only from a successful
   * bind under late binding. Every frame that refers to the call reads it: an
   * agent who was never shown a call must not be told it ended (see the `ended`
   * arm and {@link isUnannounced}).
   */
  panelDelivered: boolean;
  /**
   * Was the agent told that this hidden dial is ringing (a `dial_activity` frame with
   * `ringing: true`)? Late binding only, set once the carrier has taken the dial (never for a
   * dial refused before or by the carrier), and cleared by the bind or once the closing
   * `dial_activity` has gone out, so the dial is closed exactly once. Every path that drops the
   * attempt before the agent is shown it closes it (`AgencyDialer.endDialActivity`); a dial
   * that never set it has nothing to close.
   */
  dialActivityShown: boolean;
  /**
   * Set when the answered call found no agent and took the abandoned path.
   *
   * Recorded so the `ended` handler can tell an abandoned teardown from an
   * ordinary one without re-deriving it from the outcome string — and so a
   * reconnecting socket is never offered an attempt that is already being
   * apologised to.
   */
  abandoned?: boolean;
  /**
   * True while `executeDial` awaits the bridge's dial (`createBridgedCall` /
   * `createUnboundBridgedCall`).
   *
   * Every end the `ended` arm sees while this is true and nothing answered waits for the
   * dial's result before its contact is settled ({@link dialSettled}).
   *
   * A dial the carrier refused is ended by the bridge BEFORE the dial call rejects:
   * the bridge's `endCall` emits `ended` (`telephony_init_failed`) and only then
   * throws. When that end is outcome-unknown (`DIAL_OUTCOME_UNKNOWN_ERROR_CODE`) the
   * `ended` arm leaves the attempt to the dial's own failure path, which is the one
   * that holds the contact back for `DIAL_OUTCOME_UNKNOWN_REDIAL_DELAY_MS`
   * (`AgencyDialer.onEnded`). Settling it in both places charged the contact the
   * `failed` retry policy and then made the hold a no-op.
   */
  placing: boolean;
  /**
   * Set when the `ended` arm saw an outcome-unknown end while {@link placing} and left
   * the settlement to the dial's failure path, so that path applies the redial hold
   * whatever error the dial call rejected with.
   */
  outcomeUnknownEnd: boolean;
  /**
   * Resolves once the bridge's dial call has returned: `true` when it rejected with an
   * outcome-unknown error (the carrier may have queued the lead), `false` otherwise.
   * Never rejects; pending until the dial is placed.
   *
   * The `ended` arm awaits it before settling the contact of an attempt that ended
   * while {@link placing} and unanswered (an agent hang-up, a station teardown or any
   * other end racing `add_lead`): only the dial knows whether the carrier may still ring
   * that customer, and the contact is held `in_flight` (claimed, so no tick can take
   * it) until it says (`AgencyDialer.settleContactAfterDial`).
   */
  dialSettled: Promise<boolean>;
  /**
   * The inbound call that superseded this ringing dial (the in-flight clash, docs/inbound.md
   * §5.4): set by `AgencyDialer.supersedeForInbound` just before the dial is cancelled, so the
   * `ended` arm settles it as the clash (`canceled`, the system code `inbound_call`, the contact
   * back uncharged, released `inbound_call`). `settled` is called once the attempt is settled
   * and its agent released, whichever way it ended (`cancelled`: settled as the clash; false: the
   * carrier answered first, or no live call was found to cancel): it drops the connector's
   * handover if the release did not take it. Absent on every other dial.
   */
  supersededByInbound?: { inboundCallId: string; settled: (cancelled: boolean) => void };
  /**
   * A POOLED dial (ring first, pick the agent at the answer; docs/predictive.md §6 stage 4,
   * `AgencyDialer.dialPooled`): placed with no agent reserved. Until the answer's pick its
   * {@link cmd} carries {@link UNBOUND_POOLED_SESSION} for a session ({@link isPooledUnbound});
   * the pick writes the picked session into a fresh `cmd`, and from there it is a late-bound
   * reserved call in every respect. Absent on every power dial.
   */
  pooled?: true;
  /**
   * Set when pacing cancelled this ringing pooled dial as surplus (`cancelRingingPooled`), just
   * before the hangup is sent, so the `ended` arm settles it `canceled` with its contact back at
   * once, uncharged. Dropped when the carrier answered first: a customer on the line is a call,
   * settled as any call is.
   */
  surplusCancel?: boolean;
}

/**
 * Is this attempt one the agent has never been told about?
 *
 * Only reachable under late binding, where a dial that rings out, is busy, fails
 * or finds an unreachable handset must reach the console as **nothing about the
 * call** — no `reserved`, no `released`, no state change. That silence is the
 * product ask behind `FF_AGENCY_LATE_BINDING`: a ringing popup is one agents
 * dismiss (and, on VoiceLink, dismiss without cancelling anything). The agent is
 * told only that a dial is ringing for them and how many before it went
 * unanswered (`dial_activity`, `LiveAttempt.dialActivityShown`), which names no
 * contact, so an idle screen can tell a ringing dial from a stuck station.
 *
 * ⚠️ **The question is "has the agent SEEN this call", not "did this call
 * bridge".** Those come apart in exactly one place — the `answered` arm, where
 * the `reserved` frame can reach the console and the bind can then be refused —
 * and conflating them there orphans the panel: the agent is shown a contact card
 * for a call they never hear and, because this predicate reported them
 * un-announced, are never told ended. The console is stuck. That is why
 * `panelDelivered` is set from the SEND rather than the bind; see the site.
 *
 * ONE function, because three sites have to give the same answer and all three
 * are asking the seen-it question, not the bridged one: the `ended` arm (send
 * `released`, or say nothing), `reattachStation` (resume the panel, or report no
 * live call) and `hasUnannouncedAttempt` (which message
 * `POST /sessions/:id/leave` refuses with). Two spellings of "has the agent seen
 * this" is how a console that shows no call and a route that talks about "your
 * current call" end up in one build.
 *
 * Inert under early binding by construction: `panelDelivered` is set before the
 * dial there, and `executeDial` abandons the attempt outright if that send fails,
 * so no live early-binding attempt can be unannounced. The `lateBinding` half is
 * kept anyway so the predicate reads as the fact it is rather than as an
 * invariant of another branch.
 */
export function isUnannounced(live: LiveAttempt): boolean {
  return live.lateBinding && !live.panelDelivered;
}

/**
 * The session a pooled dial's command carries until the answer picks its agent. Empty, which no
 * session id (a UUID) can be: a lookup by it finds no station, no lease and no live attempt. Read
 * through {@link isPooledUnbound}, never compared directly.
 */
export const UNBOUND_POOLED_SESSION = '';

/**
 * Is this the command of a pooled dial with no agent yet (ringing, or answered and not bound)?
 * Every path that would reach an agent through `cmd.sessionId` (the release, the frames, the
 * lease, the session-keyed lookups) asks this first: there is nobody to release or tell.
 */
export function isPooledUnbound(cmd: Pick<DialCommand, 'sessionId'>): boolean {
  return cmd.sessionId === UNBOUND_POOLED_SESSION;
}

/**
 * The agent's panel for an attempt: everything the console shows about the call.
 * Built once at dial time (see `LiveAttempt.panel`) and reused for the resume.
 * `columnOrder` is the campaign's imports' column order (AS20: More details follows it after
 * `context_display.order`, since the database keeps no key order in a row; the card's tiles never
 * read it); null when unknown.
 */
export function buildPanel(
  cmd: DialCommand,
  priors: AgencyPriorAttempt[],
  columnOrder: readonly string[] | null = null,
): AgencyReservedAttempt {
  const promise = contactPromise(cmd.contact);
  // Agent station (BE-4): a call-later coming due says so ("You said you will call at 3:00 PM"),
  // read from the contact as claimed. Absent on every other dial and on a wrap-up redial. An
  // optional field on the existing frames, so no capability: old builds read named keys only.
  const callback = attemptCallbackOf({
    contact: cmd.contact,
    catalog: cmd.campaign.disposition_catalog,
    agentUserId: cmd.agentUserId,
    redial: cmd.redial !== undefined,
  });
  return {
    attempt_id: cmd.attemptId,
    campaign_id: cmd.campaignId,
    campaign_name: cmd.campaign.name,
    contact_id: cmd.contactId,
    phone_e164: cmd.contact.phone_e164,
    caller_id: cmd.callerId,
    attempt_number: cmd.attemptNumber,
    context: cmd.contact.context,
    // BE-6: the customer's name, place and fact tiles, parsed once here for both clients.
    facts: customerFacts(cmd.contact.context, cmd.campaign.context_display, columnOrder),
    prior_attempts: priors,
    // PT9: the contact's latest promise, so the agent sees it as they reach the customer. Only
    // when there is one: a panel without a promise is what it was before.
    ...(promise ? { promise } : {}),
    ...(cmd.redial
      ? {
          redial: {
            of_attempt_id: cmd.redial.ofAttemptId,
            number: cmd.redial.number,
            remaining: Math.max(0, AGENCY_WRAPUP_REDIAL_LIMIT - cmd.redial.number),
          },
        }
      : {}),
    ...(callback ? { callback } : {}),
  };
}
