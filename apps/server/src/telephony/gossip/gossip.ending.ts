// How a GosSIP call ended, in the bridge's vocabulary (docs/gossip.md §5, §6). One table for the
// three ways we learn it: the `hangup` callback, the refusal in the answer to a dial (GS12) and
// the call's state read at the ring deadline. So a call settles the same whichever comes first.
import type { CallEvent } from '../types.js';
import type { CarrierEventFacts, CarrierTerminalOutcome } from '../carrier-module.js';
import type { ParsedCallback } from '@magick-comms/gossip-sdk';
import type { GossipDialRefusalCause } from '@magick-agency/observability/metrics/voice';

/** What the edge says about a call that has ended. */
export interface GossipEnding {
  /** `completed`, `busy`, `no_answer`, `canceled` or `failed`. */
  status: string;
  /** The edge's detail, '' when it has none. */
  reason: string;
  /** Final SIP status of a call nobody answered. */
  sipStatus: number | null;
  /** The Q.850 cause the trunk sent. */
  q850: number | null;
  /** `remote`, `local` or `system`. */
  endedBy: string;
  answered: boolean;
}

const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const integer = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : null);

/** Read an ending off any object that carries the edge's fields. Never throws. */
export function readGossipEnding(raw: unknown): GossipEnding {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    status: text(r['status']),
    reason: text(r['reason']),
    sipStatus: integer(r['sip_status']),
    q850: integer(r['q850']),
    endedBy: text(r['ended_by']),
    answered: r['answered'] === true,
  };
}

/** Q.850 20: the phone is switched off or out of coverage (docs/decisions.md SO1). */
const SUBSCRIBER_ABSENT = 20;

/**
 * Whether the trunk said the NUMBER is dead, not merely that it could not take it. `invalid`
 * retires a contact for good (`telephony/invalid-number.ts`), and the edge's `invalid_number`
 * also covers causes a badly set-up trunk gives for every number it is sent (no route, an
 * incomplete or ambiguous address, a wrong number format): those are a failed call, not a dead
 * number. The Q.850 cause wins over the SIP status, as at the edge.
 */
function numberIsDead(e: GossipEnding): boolean {
  if (e.reason !== 'invalid_number') return false;
  // 1 unallocated, 22 number changed. (2, 3 no route; 28 wrong format.)
  if (e.q850 !== null && [1, 2, 3, 22, 28].includes(e.q850)) return e.q850 === 1 || e.q850 === 22;
  // 404 no such user, 410 gone, 604 does not exist anywhere. (484 incomplete, 485 ambiguous.)
  return e.sipStatus === 404 || e.sipStatus === 410 || e.sipStatus === 604;
}

/**
 * The reasons that are the trunk's own, or our set-up of it, with the cause each is counted under
 * (GS15). They come as the answer to a dial or, when the trunk had sent `100 Trying`, as a
 * `hangup`: the same fact either way, and never the contact's.
 */
const TRUNK_FAULTS: ReadonlyMap<string, GossipDialRefusalCause> = new Map<string, GossipDialRefusalCause>([
  ['auth_rejected', 'trunk_login'],
  ['transport_error', 'trunk_unreachable'],
  ['not_sent', 'trunk_unreachable'],
  ['media_not_acceptable', 'trunk_refused'],
  ['rate_limited', 'busy'],
  ['carrier_congestion', 'busy'],
]);

/** The cause an unanswered `failed` end is counted under, by its outcome. */
export function trunkFaultCause(outcome: string): GossipDialRefusalCause {
  if (outcome === 'internal_error') return 'edge_error';
  // Only a dead one is still called so here ({@link classifyGossipEnding}).
  if (outcome === 'invalid_number') return 'bad_number';
  return TRUNK_FAULTS.get(outcome) ?? 'trunk_refused';
}

/** A call the edge does not know: it restarted under it, and nothing else will be said of it. */
export const LOST_BY_THE_EDGE: CarrierTerminalOutcome = {
  status: 'failed', outcome: 'service_shutdown', rawCause: 'not_found', sipCode: '', fault: 'edge',
};

/**
 * Classify an ending. `answered` is the edge's own answer or the bridge's anchor.
 *
 * `rawCause` is diagnostics only, but a `failed` call's is also its error text, which the outcome
 * classifier reads for a dead number: so the edge's `invalid_number` is written as such only when
 * {@link numberIsDead}, else as `number_refused`.
 */
export function classifyGossipEnding(e: GossipEnding, answered: boolean): CarrierTerminalOutcome {
  const dead = numberIsDead(e);
  const reason = e.reason === 'invalid_number' && !dead ? 'number_refused' : e.reason;
  const sipCode = e.sipStatus === null ? '' : String(e.sipStatus);
  const rawCause = [e.status, reason, sipCode, e.q850 === null ? '' : `q850 ${e.q850}`].filter(Boolean).join('|');
  const out = (status: CarrierTerminalOutcome['status'], outcome: string): CarrierTerminalOutcome =>
    ({ status, outcome, rawCause, sipCode });

  // Our own edge went down under the call. Before an answer, the same fact as a restart of this
  // server, which never spends the contact's allowance (`classifyAttemptOutcome`). After one, a
  // person had picked up: `edge_lost` is an abandoned call when no agent was on yet.
  if (e.reason === 'system_shutdown' || e.reason === 'edge_restart') {
    return answered ? { ...out('completed', 'edge_lost'), answered: true } : { ...out('failed', 'service_shutdown'), fault: 'edge' };
  }
  if (answered) {
    const outcome = e.reason === 'max_duration' ? 'max_duration_reached'
      : e.endedBy === 'system' && reason !== '' ? reason : 'remote_hangup';
    return { ...out('completed', outcome), answered: true };
  }
  switch (e.status) {
    case 'busy':
      return out('busy', 'busy');
    case 'no_answer':
      // The ring timeout is ours, and nobody picked up: no answer (never `canceled`).
      return e.q850 === SUBSCRIBER_ABSENT && e.endedBy !== 'system'
        ? out('unreachable', 'unreachable')
        : out('no_answer', 'no_answer');
    case 'canceled':
      return out('canceled', 'canceled');
    default: {
      const failed = out('failed', reason || 'telephony_error');
      const cause = TRUNK_FAULTS.get(reason);
      // A dead number too: a trunk sent the wrong format says it of every number it is given.
      if (dead || !cause) return { ...failed, trunkRefusal: 'refused' };
      return cause === 'busy' ? { ...failed, fault: 'busy', trunkRefusal: 'busy' } : { ...failed, fault: 'trunk', trunkRefusal: 'refused' };
    }
  }
}

/** The reasons of a media `stop` that are the call's own ending, by who ended it (`hangup`'s `ended_by`). */
const STOP_ENDED_BY: ReadonlyMap<string, string> = new Map([
  ['remote_hangup', 'remote'], ['consumer_hangup', 'local'],
  ...['max_duration', 'media_timeout', 'system_shutdown', 'ring_timeout', 'session_expired', 'stream_lost', 'stream_unavailable',
    'transport_error', 'media_not_acceptable', 'internal_error'].map((reason) => [reason, 'system'] as const),
]);

/** A media `stop` read as the `hangup` that follows it, or null for a reason we do not know. A stream is only ever an answered call's. */
export function classifyGossipStop(frame: unknown): CarrierTerminalOutcome | null {
  const reason = text((frame as { reason?: unknown } | null)?.reason);
  const endedBy = STOP_ENDED_BY.get(reason);
  if (endedBy === undefined) return null;
  return classifyGossipEnding(readGossipEnding({ status: 'completed', reason: endedBy === 'system' ? reason : null, ended_by: endedBy, answered: true }), true);
}

/** The lifecycle event a verified callback drives, or null when it drives none. */
export function gossipCallEvent(callback: ParsedCallback, callId: string): CallEvent | null {
  if (callback.event !== 'ringing' && callback.event !== 'answer' && callback.event !== 'hangup') return null;
  return {
    providerCallId: callback.call_id,
    callId,
    provider: 'gossip',
    eventType: callback.event,
    timestamp: new Date(callback.occurred_at),
    direction: 'outbound',
    metadata: callback.event === 'hangup' ? { ending: readGossipEnding(callback) } : {},
  };
}

/** Read a {@link gossipCallEvent} event back for the bridge. Never throws. */
export function readGossipEvent(event: CallEvent): CarrierEventFacts {
  const ending = (event.metadata as { ending?: GossipEnding } | undefined)?.ending ?? readGossipEnding(null);
  return {
    carrierCallId: typeof event.providerCallId === 'string' ? event.providerCallId : '',
    wasAnswered: event.eventType === 'answer' || ending.answered,
    classify: (answered) => classifyGossipEnding(ending, answered),
  };
}
