// How a GosSIP call ended, in the bridge's words (docs/gossip.md §5): the callback, the refused dial
// and the state read all go through this table, and what it may never do is retire a good contact.
import { describe, expect, it } from 'vitest';
import { classifyGossipEnding, gossipCallEvent, readGossipEnding, readGossipEvent, type GossipEnding } from '../../../../src/telephony/gossip/gossip.ending.js';
import { isInvalidNumberCause } from '../../../../src/telephony/invalid-number.js';

const ending = (over: Partial<GossipEnding>): GossipEnding =>
  ({ status: 'failed', reason: '', sipStatus: null, q850: null, endedBy: 'remote', answered: false, ...over });

describe('classifyGossipEnding: a call nobody answered', () => {
  it.each([
    ['busy', ending({ status: 'busy', sipStatus: 486, q850: 17 }), 'busy', 'busy'],
    ['our ring timeout', ending({ status: 'no_answer', reason: 'ring_timeout', endedBy: 'system' }), 'no_answer', 'no_answer'],
    ['no answer from the network', ending({ status: 'no_answer', sipStatus: 480, q850: 19 }), 'no_answer', 'no_answer'],
    ['switched off', ending({ status: 'no_answer', sipStatus: 480, q850: 20 }), 'unreachable', 'unreachable'],
    ['cancelled by us', ending({ status: 'canceled', endedBy: 'local' }), 'canceled', 'canceled'],
    ['declined', ending({ reason: 'declined', sipStatus: 603, q850: 21 }), 'failed', 'declined'],
    ['congestion', ending({ reason: 'carrier_congestion', sipStatus: 503 }), 'failed', 'carrier_congestion'],
    ['no detail at all', ending({}), 'failed', 'telephony_error'],
    ['the edge stopping', ending({ reason: 'system_shutdown', endedBy: 'system' }), 'failed', 'service_shutdown'],
    ['the edge restarting', ending({ reason: 'edge_restart', endedBy: 'system' }), 'failed', 'service_shutdown'],
  ])('%s', (_name, e, status, outcome) => {
    expect(classifyGossipEnding(e, false)).toMatchObject({ status, outcome });
  });

  it('carries the SIP status and the raw cause, for the row', () => {
    expect(classifyGossipEnding(ending({ status: 'busy', sipStatus: 486, q850: 17 }), false))
      .toMatchObject({ sipCode: '486', rawCause: 'busy|486|q850 17' });
  });
});

describe('classifyGossipEnding: whose fault an unanswered end was', () => {
  it.each([
    ['auth_rejected', 'trunk'], ['transport_error', 'trunk'], ['not_sent', 'trunk'], ['media_not_acceptable', 'trunk'], ['rate_limited', 'busy'],
    ['carrier_congestion', 'busy'], ['system_shutdown', 'edge'], ['edge_restart', 'edge'],
    ['refused', undefined], ['declined', undefined], ['invalid_number', undefined], ['', undefined],
  ])('%s: %s', (reason, fault) => {
    expect(classifyGossipEnding(ending({ reason }), false).fault).toBe(fault);
    // Nobody's once the call was answered.
    expect(classifyGossipEnding(ending({ reason }), true).fault).toBeUndefined();
  });

  it('busy and no answer are the contact`s, whatever reason comes with them', () => {
    expect(classifyGossipEnding(ending({ status: 'busy', reason: 'carrier_congestion' }), false).fault).toBeUndefined();
    expect(classifyGossipEnding(ending({ status: 'no_answer', reason: 'carrier_congestion' }), false).fault).toBeUndefined();
  });
});

describe('classifyGossipEnding: a dead number is retired only on the network`s own word for it', () => {
  const retires = (e: GossipEnding) => {
    const v = classifyGossipEnding(e, false);
    expect(v.status).toBe('failed');
    return isInvalidNumberCause(v.outcome) || isInvalidNumberCause(v.rawCause);
  };

  it.each([
    ['unallocated', { q850: 1, sipStatus: 404 }],
    ['number changed', { q850: 22, sipStatus: 410 }],
    ['404 with no cause', { sipStatus: 404 }],
    ['604', { sipStatus: 604 }],
    ['an unrelated cause beside a 404', { sipStatus: 404, q850: 127 }],
  ])('%s: retired', (_n, over) => {
    const e = ending({ reason: 'invalid_number', ...over });
    expect(retires(e)).toBe(true);
    // A trunk sent the wrong format says it of every number: it counts toward the pause.
    expect(classifyGossipEnding(e, false)).toMatchObject({ trunkRefusal: 'refused' });
    expect(classifyGossipEnding(e, false).fault).toBeUndefined();
  });

  it.each([
    ['no route to the network', { q850: 2, sipStatus: 404 }],
    ['no route to the destination', { q850: 3, sipStatus: 404 }],
    ['wrong number format', { q850: 28, sipStatus: 484 }],
    ['484 with no cause', { sipStatus: 484 }],
    ['485', { sipStatus: 485 }],
    ['nothing but the reason', {}],
  ])('%s: a badly set-up trunk says this of every number, so the contact is kept', (_n, over) => {
    const e = ending({ reason: 'invalid_number', ...over });
    expect(retires(e)).toBe(false);
    expect(classifyGossipEnding(e, false).outcome).toBe('number_refused');
  });

  it.each(['declined', 'carrier_congestion', 'media_not_acceptable', 'auth_rejected', 'refused', 'transport_error', 'internal_error', 'not_sent'])(
    '%s never retires a contact', (reason) => {
      expect(retires(ending({ reason, sipStatus: 500 }))).toBe(false);
    });
});

describe('classifyGossipEnding: an answered call completed, whatever ended it', () => {
  it.each([
    ['the customer', { status: 'completed', endedBy: 'remote' }, 'remote_hangup'],
    ['us', { status: 'completed', endedBy: 'local' }, 'remote_hangup'],
    ['the time limit', { status: 'completed', reason: 'max_duration', endedBy: 'system' }, 'max_duration_reached'],
    ['a lost stream', { status: 'completed', reason: 'stream_lost', endedBy: 'system' }, 'stream_lost'],
    ['the edge stopping', { status: 'completed', reason: 'system_shutdown', endedBy: 'system' }, 'edge_lost'],
    ['a status that says failed', { status: 'failed', reason: 'internal_error', endedBy: 'system' }, 'internal_error'],
  ])('%s', (_n, over, outcome) => {
    expect(classifyGossipEnding(ending(over), true)).toMatchObject({ status: 'completed', outcome });
  });
});

describe('the callback, read into an event and back', () => {
  const base = { event_id: 'evt_1', consumer: 'c', call_id: 'call_01ARZ3NDEKTSV4RRFFQ69G5FAV', client_ref: null, sequence: 1, occurred_at: '2026-12-01T10:00:00.000Z' };

  it('ringing and answer carry the edge`s id; only the answer is an answer', () => {
    const ringing = gossipCallEvent({ ...base, event: 'ringing' } as never, 'c1')!;
    const answer = gossipCallEvent({ ...base, event: 'answer' } as never, 'c1')!;
    expect(ringing).toMatchObject({ provider: 'gossip', eventType: 'ringing', callId: 'c1', providerCallId: base.call_id });
    expect(readGossipEvent(ringing).wasAnswered).toBe(false);
    expect(readGossipEvent(answer)).toMatchObject({ wasAnswered: true, carrierCallId: base.call_id });
  });

  it('a hangup is classified by the table, with the edge`s own answered flag', () => {
    const event = gossipCallEvent({ ...base, event: 'hangup', status: 'busy', reason: null, sip_status: 486, q850: 17, ended_by: 'remote', answered: false } as never, 'c1')!;
    const facts = readGossipEvent(event);
    expect(facts.wasAnswered).toBe(false);
    expect(facts.classify(false)).toEqual(classifyGossipEnding(ending({ status: 'busy', sipStatus: 486, q850: 17 }), false));
  });

  it('drives nothing for an event of no use here', () => {
    expect(gossipCallEvent({ event: 'unknown', event_id: 'e' } as never, 'c1')).toBeNull();
    expect(gossipCallEvent({ event: 'edge-started', event_id: 'e' } as never, 'c1')).toBeNull();
  });

  it('reads junk without throwing', () => {
    for (const junk of [null, undefined, 7, 'x', [], { status: 7, q850: 'a', answered: 'yes' }]) {
      expect(readGossipEnding(junk)).toEqual({ status: '', reason: '', sipStatus: null, q850: null, endedBy: '', answered: false });
    }
  });
});
