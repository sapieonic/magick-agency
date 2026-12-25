import { describe, expect, it, vi } from 'vitest';
import { createActionRunSendSafety } from '../../../../src/agency/integrations/action-run-send-safety.js';
import type { ActionRunSendFacts, ClaimedActionRun } from '../../../../src/db/repositories/agency.repository.js';

/**
 * The safety checks before a send, per pass (docs/integrations.md MV49–MV55): the batch's facts in
 * one read, one DNC read per scope with every number of it, the pace's read once per account with
 * the pass's own sends counted on. The judgement itself: action-run-safety.test.ts.
 */

const NOW = new Date('2026-11-30T06:00:00.000Z');
const LIMITS = { contactCap: 5, contactCapHours: 24, sendsPerMinute: 2, startsPerMinute: 4, unclearAfterStopHours: 24 };

function run(id: string, account = 'a1'): ClaimedActionRun {
  return {
    id, tenant_id: 't1', account_id: account, action_kind: 'whatsapp_template', payload: {}, status: 'sending', reason: null,
    tries: 1, idempotency_key: `run_${id}`, key_ref: null, send_unclear: false, due_lag_seconds: 0,
  };
}

function facts(id: string, to: string, account = 'a1', campaign = 'c1'): ActionRunSendFacts {
  return {
    run_id: id, tenant_id: 't1', account_id: account, campaign_id: campaign, trigger: 'call.dispositioned', action_kind: 'whatsapp_template',
    attempt_id: `att_${id}`, payload_to: to, payload_template: 'thanks', campaign_status: 'running',
    disposition_catalog: [{ code: 'will_pay', label: 'Will pay' }], calling_window_start: '00:00', calling_window_end: '23:59',
    calling_days: [1, 2, 3, 4, 5, 6, 7], default_timezone: 'Asia/Kolkata', contact_id: `ct_${id}`, phone_e164: to,
    contact_timezone: null, disposition_code: 'will_pay', auto_disposition_code: null, campaign_stopped_at: null, db_now: NOW,
  };
}

function doubles(rows: ActionRunSendFacts[], o: { suppressed?: string[]; sent?: number; dncFails?: boolean } = {}) {
  const repo = {
    readSendFactsMany: vi.fn(async () => new Map(rows.map((r) => [r.run_id, r]))),
    countContactCap: vi.fn(async () => 0),
    recentSends: vi.fn(async () => ({ sent: o.sent ?? 0, oldest: new Date(NOW.getTime() - 10_000) })),
  };
  const dnc = {
    findSuppressed: vi.fn(async (_scope: unknown, phones: readonly string[]) => {
      if (o.dncFails) throw new Error('db down');
      return new Set(phones.filter((p) => (o.suppressed ?? []).includes(p)));
    }),
  };
  return { repo, dnc, safety: createActionRunSendSafety({ repo, dnc, limits: () => LIMITS }) };
}

describe('the send\'s safety checks, per pass', () => {
  it('reads the batch\'s facts once and makes one DNC read per scope with all its numbers', async () => {
    const rows = [facts('r1', '+919800000001'), facts('r2', '+919800000002'), facts('r3', '+919800000003', 'a1', 'c2')];
    const { repo, dnc, safety } = doubles(rows, { suppressed: ['+919800000002'] });
    const pass = await safety.forPass!(rows.map((r) => run(r.run_id)));
    expect(await pass.beforeSend(run('r1'), NOW)).toEqual({ kind: 'clear' });
    expect((await pass.beforeSend(run('r2'), NOW)).kind).toBe('skip');
    expect(await pass.beforeSend(run('r3'), NOW)).toEqual({ kind: 'clear' });
    expect(repo.readSendFactsMany).toHaveBeenCalledTimes(1);
    expect(dnc.findSuppressed).toHaveBeenCalledTimes(2);
    expect(dnc.findSuppressed).toHaveBeenCalledWith({ tenantId: 't1', accountId: 'a1', campaignId: 'c1' }, ['+919800000001', '+919800000002']);
  });

  it('a DNC read that throws fails closed for its scope: the run is put back, never cleared', async () => {
    const rows = [facts('r1', '+919800000001')];
    const { safety } = doubles(rows, { dncFails: true });
    const pass = await safety.forPass!([run('r1')]);
    expect((await pass.beforeSend(run('r1'), NOW)).kind).toBe('retry');
  });

  it('reads the account\'s recent sends once a pass and counts the pass\'s own sends on (the pace\'s backstop)', async () => {
    const rows = [facts('r1', '+919800000001'), facts('r2', '+919800000002'), facts('r3', '+919800000003')];
    const { repo, safety } = doubles(rows, { sent: 1 });
    const pass = await safety.forPass!(rows.map((r) => run(r.run_id)));
    expect(await pass.beforeSend(run('r1'), NOW)).toEqual({ kind: 'clear' });
    pass.noteSent!(run('r1'));
    expect((await pass.beforeSend(run('r2'), NOW)).kind).toBe('defer');
    expect(repo.recentSends).toHaveBeenCalledTimes(1);
  });

  it('the run\'s send_unclear reaches the judge: such a run passes the Stop and meets the other checks (MV48)', async () => {
    const stopped = { ...facts('r1', '+919800000001'), campaign_status: 'stopped', campaign_stopped_at: new Date(NOW.getTime() - 60_000) };
    const { safety } = doubles([stopped], { suppressed: ['+919800000001'] });
    expect(await safety.beforeSend(run('r1'), NOW)).toMatchObject({ kind: 'cancel', reason: 'campaign_stopped' });
    expect(await safety.beforeSend({ ...run('r1'), send_unclear: true }, NOW)).toMatchObject({ kind: 'skip', reason: 'dnc_listed' });
    const { safety: clear } = doubles([stopped]);
    expect(await clear.beforeSend({ ...run('r1'), send_unclear: true }, NOW)).toEqual({ kind: 'clear' });
  });

  it('the campaign\'s Stop time reaches the judge: an unclear send past the limit is cancelled (MV98)', async () => {
    const H = 3_600_000;
    const at = (ms: number) => ({ ...facts('r1', '+919800000001'), campaign_status: 'stopped', campaign_stopped_at: new Date(NOW.getTime() - ms) });
    const unclear = { ...run('r1'), send_unclear: true };
    expect(await doubles([at(24 * H)]).safety.beforeSend(unclear, NOW)).toMatchObject({ kind: 'cancel', reason: 'unclear_send_after_stop' });
    expect(await doubles([at(23 * H)]).safety.beforeSend(unclear, NOW)).toEqual({ kind: 'clear' });
    // Judged by the database's clock (the facts' `db_now`), not the app's.
    expect(await doubles([{ ...at(23 * H), db_now: new Date(NOW.getTime() + H) }]).safety.beforeSend(unclear, NOW))
      .toMatchObject({ kind: 'cancel', reason: 'unclear_send_after_stop' });
  });

  it('a run whose row is gone is clear (its fenced writes find nothing)', async () => {
    const { safety } = doubles([]);
    expect(await safety.beforeSend(run('gone'), NOW)).toEqual({ kind: 'clear' });
  });
});
