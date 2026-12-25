import { describe, expect, it, vi } from 'vitest';
import {
  ACTION_RUN_SAFETY_DETAIL,
  contactCapDetail,
  judgeActionRun,
  unclearAfterStopDetail,
  unclearAfterStopPassed,
  type ActionRunSendSafetyReads,
  type ActionRunSafetySubject,
} from '../../../../src/agency/integrations/action-run-safety.js';
import type { DncCheck } from '../../../../src/agency/dnc-registry.js';

// The automation runs' safety checks as one pure judgement over doubles (docs/integrations.md
// MV49–MV55): the order (the first that holds decides), what each stage answers, the lines, the
// pace's next slot. Their reads on real Postgres: test/integration/agency/action-run-safety.test.ts.

const NOW = new Date('2026-11-30T06:00:00.000Z'); // a Monday, 11:30 in Kolkata
const LIMITS = { contactCap: 1, contactCapHours: 24, sendsPerMinute: 2, startsPerMinute: 4, unclearAfterStopHours: 24 };
const OPEN = { start: '00:00:00', end: '24:00:00', days: [1, 2, 3, 4, 5, 6, 7], timezone: 'Asia/Kolkata' };

function subject(over: Partial<ActionRunSafetySubject> = {}): ActionRunSafetySubject {
  return {
    tenantId: 't1', accountId: 'a1', campaignId: 'c1', isCall: true, campaignStatus: 'running',
    catalog: [{ code: 'will_pay', label: 'Will pay' }, { code: 'do_not_call', label: 'Do not call', suppress: true }],
    outcomeCode: 'will_pay', phone: '+919800000001', cap: { to: '+919800000001', templateName: 'thanks' }, window: OPEN,
    ...over,
  };
}

function reads(o: { dnc?: DncCheck; cap?: number; sent?: number; oldest?: Date | null } = {}) {
  return {
    dnc: vi.fn(async () => o.dnc ?? 'clear'),
    capCount: vi.fn(async () => o.cap ?? 0),
    recentSends: vi.fn(async () => ({ sent: o.sent ?? 0, oldest: o.oldest ?? null })),
  } satisfies ActionRunSendSafetyReads;
}

describe('judgeActionRun (MV49)', () => {
  it('clear when nothing holds, the DNC read naming the campaign\'s account and campaign', async () => {
    const r = reads();
    expect(await judgeActionRun('send', subject(), r, LIMITS, NOW)).toEqual({ kind: 'clear' });
    expect(r.dnc).toHaveBeenCalledWith('t1', '+919800000001', { accountId: 'a1', campaignId: 'c1' });
  });

  it('the campaign stopped: skipped at the enqueue, cancelled at the send, before anything is read', async () => {
    for (const status of ['stopping', 'stopped']) {
      const r = reads({ dnc: 'suppressed' });
      expect(await judgeActionRun('enqueue', subject({ campaignStatus: status }), r, LIMITS, NOW))
        .toEqual({ kind: 'skip', reason: 'campaign_stopped', detail: 'Campaign stopped' });
      expect(await judgeActionRun('send', subject({ campaignStatus: status }), r, LIMITS, NOW))
        .toEqual({ kind: 'cancel', reason: 'campaign_stopped', detail: 'Campaign stopped' });
      expect(r.dnc).not.toHaveBeenCalled();
    }
    expect((await judgeActionRun('send', subject({ campaignStatus: 'paused' }), reads(), LIMITS, NOW)).kind).toBe('clear');
  });

  it('a run whose last send is unclear passes the Stop at the send, and only the Stop: every other check still holds (MV48)', async () => {
    const stopped = (over: Partial<ActionRunSafetySubject> = {}) =>
      subject({ campaignStatus: 'stopped', sendUnclear: true, stoppedAt: new Date(NOW.getTime() - 3_600_000), ...over });
    expect(await judgeActionRun('send', stopped(), reads(), LIMITS, NOW)).toEqual({ kind: 'clear' });
    expect(await judgeActionRun('send', stopped(), reads({ dnc: 'suppressed' }), LIMITS, NOW))
      .toEqual({ kind: 'skip', reason: 'dnc_listed', detail: ACTION_RUN_SAFETY_DETAIL.dnc_listed });
    expect((await judgeActionRun('send', stopped({ outcomeCode: 'do_not_call' }), reads(), LIMITS, NOW)).kind).toBe('skip');
    expect((await judgeActionRun('send', stopped(), reads({ cap: 1 }), LIMITS, NOW)).kind).toBe('skip');
    expect((await judgeActionRun('send', stopped(), reads({ dnc: 'unavailable' }), LIMITS, NOW)).kind).toBe('retry');
    const night = { ...OPEN, start: '09:00:00', end: '10:00:00' };
    expect(await judgeActionRun('send', stopped({ window: night }), reads(), LIMITS, NOW)).toMatchObject({ kind: 'defer', reason: 'outside_calling_hours' });
    expect(await judgeActionRun('send', stopped(), reads({ sent: 2, oldest: new Date(NOW.getTime() - 10_000) }), LIMITS, NOW))
      .toMatchObject({ kind: 'defer', reason: 'pace_limited' });
    // The enqueue is never about an unclear send: a call saved after Stop is skipped whatever the flag says.
    expect(await judgeActionRun('enqueue', stopped(), reads(), LIMITS, NOW))
      .toEqual({ kind: 'skip', reason: 'campaign_stopped', detail: 'Campaign stopped' });
    expect(await judgeActionRun('send', subject({ campaignStatus: 'stopped', sendUnclear: false }), reads(), LIMITS, NOW))
      .toEqual({ kind: 'cancel', reason: 'campaign_stopped', detail: 'Campaign stopped' });
  });

  it('the unclear send\'s pass of the Stop ends at the limit, counted from the Stop (MV98)', async () => {
    const H = 3_600_000;
    const unclear = (stoppedAt: Date | null | undefined, campaignStatus = 'stopped') =>
      subject({ campaignStatus, sendUnclear: true, ...(stoppedAt === undefined ? {} : { stoppedAt }) });
    const cancel = { kind: 'cancel', reason: 'unclear_send_after_stop', detail: unclearAfterStopDetail(24) };
    // Inside the limit: judged as if running. At it, and past it: cancelled, before any read.
    expect(await judgeActionRun('send', unclear(new Date(NOW.getTime() - 24 * H + 1)), reads(), LIMITS, NOW)).toEqual({ kind: 'clear' });
    const r = reads();
    expect(await judgeActionRun('send', unclear(new Date(NOW.getTime() - 24 * H)), r, LIMITS, NOW)).toEqual(cancel);
    expect(r.dnc).not.toHaveBeenCalled();
    expect(await judgeActionRun('send', unclear(new Date(NOW.getTime() - 30 * H), 'stopping'), reads(), LIMITS, NOW)).toEqual(cancel);
    // Past the limit even a run that would wait (closed hours) or be skipped is cancelled: the limit decides first.
    expect(await judgeActionRun('send', subject({ campaignStatus: 'stopped', sendUnclear: true, stoppedAt: new Date(NOW.getTime() - 25 * H),
      window: { ...OPEN, start: '09:00:00', end: '10:00:00' } }), reads({ dnc: 'suppressed' }), LIMITS, NOW)).toEqual(cancel);
    // No Stop time on record: the limit counts as passed (towards not messaging).
    expect(await judgeActionRun('send', unclear(null), reads(), LIMITS, NOW)).toEqual(cancel);
    expect(await judgeActionRun('send', unclear(undefined), reads(), LIMITS, NOW)).toEqual(cancel);
    // The configured limit, and its line.
    expect(await judgeActionRun('send', unclear(new Date(NOW.getTime() - 2 * H)), reads(), { ...LIMITS, unclearAfterStopHours: 1 }, NOW))
      .toEqual({ kind: 'cancel', reason: 'unclear_send_after_stop', detail: unclearAfterStopDetail(1) });
    // An automation's start is said in its own words.
    expect(await judgeActionRun('send', { ...unclear(null), actionKind: 'run_automation' }, reads(), LIMITS, NOW))
      .toEqual({ kind: 'cancel', reason: 'unclear_send_after_stop', detail: unclearAfterStopDetail(24, 'run_automation') });
    // Never for a running campaign, a clear send, or at the enqueue.
    expect(await judgeActionRun('send', unclear(new Date(NOW.getTime() - 30 * H), 'running'), reads(), LIMITS, NOW)).toEqual({ kind: 'clear' });
    expect((await judgeActionRun('send', subject({ campaignStatus: 'stopped', sendUnclear: false, stoppedAt: null }), reads(), LIMITS, NOW)))
      .toMatchObject({ reason: 'campaign_stopped' });
    expect((await judgeActionRun('enqueue', unclear(null), reads(), LIMITS, NOW))).toMatchObject({ kind: 'skip', reason: 'campaign_stopped' });
  });

  it('the limit\'s line and its clock (MV98)', () => {
    expect(unclearAfterStopDetail(24)).toBe("Campaign stopped and this message's earlier send could not be confirmed within 24 hours, so it was not sent again");
    expect(unclearAfterStopDetail(1)).toBe("Campaign stopped and this message's earlier send could not be confirmed within an hour, so it was not sent again");
    expect(unclearAfterStopDetail(24, 'run_automation')).toBe("Campaign stopped and this automation's earlier start could not be confirmed within 24 hours, so it was not started again");
    expect(unclearAfterStopPassed(new Date(0), 1, new Date(3_599_999))).toBe(false);
    expect(unclearAfterStopPassed(new Date(0), 1, new Date(3_600_000))).toBe(true);
    expect(unclearAfterStopPassed(null, 1, new Date(0))).toBe(true);
  });

  it('a suppress outcome is skipped before the DNC read', async () => {
    const r = reads();
    expect(await judgeActionRun('send', subject({ outcomeCode: 'do_not_call' }), r, LIMITS, NOW))
      .toEqual({ kind: 'skip', reason: 'outcome_suppressed', detail: 'This outcome is set to suppress the contact' });
    expect(r.dnc).not.toHaveBeenCalled();
  });

  it('DNC: listed and unverifiable skip at both stages; unreadable skips at the enqueue and retries at the send', async () => {
    for (const stage of ['enqueue', 'send'] as const) {
      expect(await judgeActionRun(stage, subject(), reads({ dnc: 'suppressed' }), LIMITS, NOW))
        .toEqual({ kind: 'skip', reason: 'dnc_listed', detail: 'The number is on the do-not-call list' });
      expect(await judgeActionRun(stage, subject(), reads({ dnc: 'unverifiable' }), LIMITS, NOW))
        .toMatchObject({ kind: 'skip', reason: 'number_unverifiable' });
    }
    expect(await judgeActionRun('enqueue', subject(), reads({ dnc: 'unavailable' }), LIMITS, NOW))
      .toEqual({ kind: 'skip', reason: 'dnc_unavailable', detail: ACTION_RUN_SAFETY_DETAIL.dnc_unavailable_skip });
    expect(await judgeActionRun('send', subject(), reads({ dnc: 'unavailable' }), LIMITS, NOW))
      .toEqual({ kind: 'retry', reason: 'dnc_unavailable', detail: ACTION_RUN_SAFETY_DETAIL.dnc_unavailable_retry });
  });

  it('a call whose contact is gone is skipped (nothing to check it against)', async () => {
    expect(await judgeActionRun('send', subject({ phone: null, window: null }), reads(), LIMITS, NOW))
      .toMatchObject({ kind: 'skip', reason: 'call_not_found' });
  });

  it('the cap: the database\'s count and this enqueue\'s own, against the limit; only a WhatsApp run has one', async () => {
    expect(await judgeActionRun('enqueue', subject(), reads({ cap: 1 }), LIMITS, NOW))
      .toEqual({ kind: 'skip', reason: 'contact_cap_reached', detail: 'Already sent this template to this contact in the last 24 hours' });
    expect((await judgeActionRun('enqueue', subject(), reads({ cap: 0 }), LIMITS, NOW, 1)).kind).toBe('skip');
    expect((await judgeActionRun('enqueue', subject(), reads({ cap: 1 }), { ...LIMITS, contactCap: 2 }, NOW)).kind).toBe('clear');
    const r = reads({ cap: 5 });
    expect((await judgeActionRun('enqueue', subject({ cap: null }), r, LIMITS, NOW)).kind).toBe('clear');
    expect(r.capCount).not.toHaveBeenCalled();
    expect(contactCapDetail(1)).toBe('Already sent this template to this contact in the last hour');
  });

  it('quiet hours: closed defers to the next opening in the contact\'s zone; no opening skips', async () => {
    const window = { ...OPEN, start: '13:00:00', end: '20:00:00' };
    expect(await judgeActionRun('enqueue', subject({ window }), reads(), LIMITS, NOW)).toEqual({
      kind: 'defer', reason: 'outside_calling_hours', detail: "Waiting for the contact's calling hours to open",
      until: new Date('2026-11-30T07:30:00.000Z'),
    });
    expect(await judgeActionRun('send', subject({ window: { ...OPEN, days: [] } }), reads(), LIMITS, NOW))
      .toMatchObject({ kind: 'skip', reason: 'no_calling_window' });
    expect(await judgeActionRun('send', subject({ window: { ...OPEN, timezone: 'Not/AZone' } }), reads(), LIMITS, NOW))
      .toMatchObject({ kind: 'skip', reason: 'no_calling_window' });
  });

  it('the pace: at the send only, deferred until the oldest send is a minute old', async () => {
    const oldest = new Date(NOW.getTime() - 20_000);
    expect(await judgeActionRun('send', subject(), reads({ sent: 2, oldest }), LIMITS, NOW)).toEqual({
      kind: 'defer', reason: 'pace_limited', detail: "Waiting to keep this account's steady sending pace",
      until: new Date(oldest.getTime() + 60_000),
    });
    expect((await judgeActionRun('send', subject(), reads({ sent: 1, oldest }), LIMITS, NOW)).kind).toBe('clear');
    const r = reads({ sent: 99 });
    expect((await judgeActionRun('enqueue', subject(), r, LIMITS, NOW)).kind).toBe('clear');
    expect(r.recentSends).not.toHaveBeenCalled();
  });

  it('a campaign trigger\'s run has no customer: only the pace applies', async () => {
    const r = reads({ dnc: 'suppressed', sent: 2, oldest: NOW });
    expect(await judgeActionRun('send', subject({ isCall: false, campaignStatus: 'stopped', phone: null, cap: null, window: null }), r, LIMITS, NOW))
      .toMatchObject({ kind: 'defer', reason: 'pace_limited' });
    expect(r.dnc).not.toHaveBeenCalled();
  });

  it('a stopped or completed campaign\'s own run is never skipped or cancelled for the Stop (MV134)', async () => {
    for (const campaignStatus of ['stopping', 'stopped', 'completed']) {
      for (const stage of ['enqueue', 'send'] as const) {
        const verdict = await judgeActionRun(stage, subject({ isCall: false, campaignStatus, phone: null, cap: null, window: null }), reads({ sent: 0 }), LIMITS, NOW);
        expect(verdict, `${campaignStatus} at ${stage}`).toEqual({ kind: 'clear' });
      }
    }
  });
});
