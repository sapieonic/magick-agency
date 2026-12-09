import { describe, expect, it } from 'vitest';
import {
  buildMyDay,
  callLaterCustomerName,
  callLaterRouting,
  campaignRecordsPromises,
  myDayTarget,
  myDayWindow,
  parseMyDayQuery,
} from '../../../src/agency/my-day.js';
import { localDayStart } from '../../../src/agency/calling-hours.js';

/**
 * My day's pure rules (agent station BE-1, BE-2, BE-3; AS6, AS7, AS8; `src/agency/my-day.ts`):
 * the query, the campaign's day, `will_pay`'s null, the target, where the call-laters go, and the
 * customer's name on a row. The reads are pinned on Postgres in
 * `test/integration/api/agent-station-my-day.test.ts`.
 */

const CAMPAIGN = '11111111-1111-4111-8111-111111111111';

describe('parseMyDayQuery', () => {
  it('takes one campaign id, lower-cased', () => {
    expect(parseMyDayQuery({ campaign_id: CAMPAIGN.toUpperCase() })).toEqual({ ok: true, campaignId: CAMPAIGN });
  });

  it.each([
    ['nothing', {}],
    ['a malformed id', { campaign_id: 'abc' }],
    ['a repeated id', { campaign_id: [CAMPAIGN, CAMPAIGN] }],
    ['another key (no other agent, no window)', { campaign_id: CAMPAIGN, agent_user_id: CAMPAIGN }],
    ['a client clock', { campaign_id: CAMPAIGN, from: '2026-11-20T00:00:00Z' }],
  ])('refuses %s', (_label, query) => {
    expect(parseMyDayQuery(query as Record<string, unknown>).ok).toBe(false);
  });
});

describe('myDayWindow: the campaign\'s own day, by the server\'s clock', () => {
  it('Asia/Kolkata: 18:30 UTC the evening before to 18:30 UTC today', () => {
    const w = myDayWindow('Asia/Kolkata', new Date('2026-11-20T10:00:00Z'));
    expect(w).toEqual({
      timezone: 'Asia/Kolkata',
      start: new Date('2026-11-19T18:30:00Z'),
      end: new Date('2026-11-20T18:30:00Z'),
    });
  });

  it('Asia/Kolkata just after its midnight is already the next day', () => {
    const w = myDayWindow('Asia/Kolkata', new Date('2026-11-20T19:00:00Z'));
    expect(w.start).toEqual(new Date('2026-11-20T18:30:00Z'));
    expect(w.end).toEqual(new Date('2026-11-21T18:30:00Z'));
  });

  it('a zone behind UTC: America/New_York in November is UTC-5', () => {
    const w = myDayWindow('America/New_York', new Date('2026-11-20T03:00:00Z'));
    expect(w.start).toEqual(new Date('2026-11-19T05:00:00Z'));
    expect(w.end).toEqual(new Date('2026-11-20T05:00:00Z'));
  });

  it('a day with a clock change is 25 hours long (New York, 1 Nov 2026)', () => {
    const w = myDayWindow('America/New_York', new Date('2026-11-01T15:00:00Z'));
    expect(w.end.getTime() - w.start.getTime()).toBe(25 * 3_600_000);
  });

  it('an unreadable zone is cut at UTC midnight, and says so', () => {
    const w = myDayWindow('EST', new Date('2026-11-20T10:00:00Z'));
    expect(w).toEqual({ timezone: 'UTC', start: new Date('2026-11-20T00:00:00Z'), end: new Date('2026-11-21T00:00:00Z') });
  });

  it('America/Santiago, whose clocks skip midnight (6 Sep 2026, 00:00 → 01:00): the day holding now ends at the jump', () => {
    // 03:59Z is 23:59 on the 5th (UTC-4); 04:00Z is 01:00 on the 6th (UTC-3). There is no
    // midnight on the 6th, so the 5th ends, and the 6th begins, at 04:00Z.
    const before = new Date('2026-09-06T03:59:00Z');
    const w = myDayWindow('America/Santiago', before);
    expect(w).toEqual({
      timezone: 'America/Santiago',
      start: new Date('2026-09-05T04:00:00Z'),
      end: new Date('2026-09-06T04:00:00Z'),
    });
    expect(w.start.getTime()).toBeLessThanOrEqual(before.getTime());
    expect(w.end.getTime()).toBeGreaterThan(before.getTime());

    const after = new Date('2026-09-06T04:30:00Z');
    const next = myDayWindow('America/Santiago', after);
    expect(next.start).toEqual(new Date('2026-09-06T04:00:00Z'));
    expect(next.end).toEqual(new Date('2026-09-07T03:00:00Z'));
    // A 23-hour day.
    expect(next.end.getTime() - next.start.getTime()).toBe(23 * 3_600_000);
  });

  it('start ≤ now < end, every 15 minutes across both of Santiago\'s and New York\'s 2026 clock changes', () => {
    const spans: Array<[string, string, string]> = [
      ['America/Santiago', '2026-09-04T00:00:00Z', '2026-09-08T00:00:00Z'],
      ['America/Santiago', '2026-04-03T00:00:00Z', '2026-04-07T00:00:00Z'],
      ['America/New_York', '2026-03-07T00:00:00Z', '2026-03-10T00:00:00Z'],
      ['America/New_York', '2026-10-31T00:00:00Z', '2026-11-03T00:00:00Z'],
    ];
    for (const [zone, from, to] of spans) {
      for (let t = Date.parse(from); t < Date.parse(to); t += 15 * 60_000) {
        const w = myDayWindow(zone, new Date(t));
        expect(w.timezone, `${zone} ${new Date(t).toISOString()}`).toBe(zone);
        expect(w.start.getTime() <= t && t < w.end.getTime(), `${zone} ${new Date(t).toISOString()}`).toBe(true);
      }
    }
  });

  it('localDayStart is null for an unusable zone', () => {
    expect(localDayStart('Not/AZone', new Date())).toBeNull();
  });
});

describe('will_pay (AS7): only where the outcomes can record a pay date', () => {
  it('a catalog with a promise outcome counts', () => {
    expect(campaignRecordsPromises([{ code: 'ptp', label: 'Will pay', requires_promise: true }])).toBe(true);
  });

  it('no promise outcome, and the default catalog (an empty one), is null', () => {
    expect(campaignRecordsPromises([{ code: 'sale', label: 'Sale', is_success: true }])).toBe(false);
    expect(campaignRecordsPromises([])).toBe(false);
    expect(campaignRecordsPromises(null)).toBe(false);
  });

  it('buildMyDay serves the count or null by it', () => {
    const base = {
      id: CAMPAIGN, assignment_mode: 'pool' as const, callback_fallback: 'pool' as const,
      context_display: {}, daily_target_calls: null,
    };
    const window = myDayWindow('UTC', new Date('2026-11-20T10:00:00Z'));
    const counts = { dialed: 9, calls_taken: 5, calls: 4, talk_seconds: 600.4, successes: 2, promises: 3 };
    const read = { rows: [], today: 0, overdue: 0 };
    const now = new Date('2026-11-20T10:00:00Z');
    const withPromise = buildMyDay({ ...base, disposition_catalog: [{ code: 'ptp', label: 'Will pay', requires_promise: true }] }, window, counts, read, now);
    expect(withPromise).toMatchObject({ will_pay: 3, calls: 4, dialed: 9, calls_taken: 5, talk_seconds: 600, successes: 2, target: null });
    const without = buildMyDay({ ...base, disposition_catalog: [{ code: 'sale', label: 'Sale' }] }, window, counts, read, now);
    expect(without.will_pay).toBeNull();
    expect(without).toMatchObject({
      campaign_id: CAMPAIGN, timezone: 'UTC', day_start: '2026-11-20T00:00:00.000Z', day_end: '2026-11-21T00:00:00.000Z',
      as_of: '2026-11-20T10:00:00.000Z',
    });
  });
});

describe('myDayTarget (BE-2, AS6)', () => {
  it('a set target is a calls target; none is null, never zero', () => {
    expect(myDayTarget(80)).toEqual({ metric: 'calls', value: 80 });
    expect(myDayTarget(null)).toBeNull();
    expect(myDayTarget(undefined)).toBeNull();
    expect(myDayTarget(0)).toBeNull();
    expect(myDayTarget(2001)).toBeNull();
  });
});

describe('callLaterRouting (AS8): routing decides, the copy follows', () => {
  it('pool: another agent may get the call, and one left today goes to the pool', () => {
    expect(callLaterRouting({ assignment_mode: 'pool', callback_fallback: 'wait' })).toEqual({ comes_to_me: false, left_today_goes_to: 'pool' });
  });

  it.each(['strict', 'preferred'] as const)('%s: they come to the agent; left today waits only with fallback wait', (mode) => {
    expect(callLaterRouting({ assignment_mode: mode, callback_fallback: 'wait' })).toEqual({ comes_to_me: true, left_today_goes_to: 'waits_for_me' });
    expect(callLaterRouting({ assignment_mode: mode, callback_fallback: 'pool' })).toEqual({ comes_to_me: true, left_today_goes_to: 'pool' });
  });
});

describe('callLaterCustomerName: the name, never the number', () => {
  it('the campaign\'s name role first', () => {
    expect(callLaterCustomerName({ borrower: '  Asha Rao ', name: 'Other' }, { roles: { name: 'borrower' } })).toBe('Asha Rao');
  });

  it('else the guess, the card\'s one reading (AS19 S1): a name role that is blank on the row is no name (S16)', () => {
    expect(callLaterCustomerName({ customer_name: 'Ravi K' }, {})).toBe('Ravi K');
    expect(callLaterCustomerName({ 'Customer Name': 'Ravi K' }, {})).toBe('Ravi K');
    expect(callLaterCustomerName({ borrower: '' , full_name: 'Meena S' }, { roles: { name: 'borrower' } })).toBeNull();
    // never a fact's column
    expect(callLaterCustomerName({ name: 'Branch Name', full_name: 'Meena S' }, { facts: [{ column: 'name', label: 'Branch', key: 'branch' }] }))
      .toBe('Meena S');
  });

  it('never a column the campaign hides from agents, by the role or by the guess (case ignored)', () => {
    // The role names a hidden column: no name (the role is set, so no guess either, AS19 S1).
    expect(callLaterCustomerName({ borrower: 'Asha Rao', name: 'Shown Name' }, { roles: { name: 'borrower' }, hidden: ['Borrower'] }))
      .toBeNull();
    // The guess's column is hidden: the next visible guess, else nothing.
    expect(callLaterCustomerName({ name: 'Hidden', full_name: 'Meena S' }, { hidden: ['NAME'] })).toBe('Meena S');
    expect(callLaterCustomerName({ customer_name: 'Ravi K' }, { hidden: ['customer_name'] })).toBeNull();
    expect(callLaterCustomerName({ borrower: 'Asha Rao' }, { roles: { name: 'borrower' }, hidden: [' borrower '] })).toBeNull();
  });

  it('null without one', () => {
    expect(callLaterCustomerName({ phone: '+919811122233' }, {})).toBeNull();
    expect(callLaterCustomerName(null, null)).toBeNull();
  });

  it('rows say overdue by the read\'s clock', () => {
    const now = new Date('2026-11-20T10:00:00Z');
    const day = buildMyDay(
      { id: CAMPAIGN, assignment_mode: 'strict', callback_fallback: 'wait', context_display: {}, disposition_catalog: [], daily_target_calls: 50 },
      myDayWindow('UTC', now),
      { dialed: 0, calls_taken: 0, calls: 0, talk_seconds: 0, successes: 0, promises: 0 },
      {
        rows: [
          { contact_id: 'a', context: { name: 'Asha' }, due_at: new Date('2026-11-20T09:00:00Z') },
          { contact_id: 'b', context: {}, due_at: new Date('2026-11-20T15:00:00Z') },
        ],
        today: 1, overdue: 1,
      },
      now,
    );
    expect(day.target).toEqual({ metric: 'calls', value: 50 });
    expect(day.call_later).toEqual({
      rows: [
        { contact_id: 'a', customer_name: 'Asha', due_at: '2026-11-20T09:00:00.000Z', overdue: true },
        { contact_id: 'b', customer_name: null, due_at: '2026-11-20T15:00:00.000Z', overdue: false },
      ],
      today: 1, overdue: 1, comes_to_me: true, left_today_goes_to: 'waits_for_me',
    });
  });
});
