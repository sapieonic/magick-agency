import { describe, expect, it, vi } from 'vitest';
import { STYLE_CAP_TIMEZONE, STYLE_RUBRIC_VERSION } from '@magick-agency/contracts/api/agency/coaching';
import type { CallStyleSubject } from '../../../src/db/repositories/agency.repository.js';
import * as analysisMetrics from '@magick-agency/observability/metrics/analysis';
import {
  decideTalkingStyle,
  styleCapReason,
  styleCapTerms,
  styleSampleBucket,
  type StyleGateDeps,
  type StyleTenantFlags,
} from '../../../src/analysis/talking-style-gate.js';

/*
 * The talking style gate at enqueue (docs/talking-style.md §3.2, TS13, TS22, TS25, D7, D8), with its
 * reads and writes faked: the flag (store unreadable is off), the subject (inbound and campaignless
 * legs get nothing), too short, the sample by a stable hash, the spread cap. The cap's race-safety is
 * the repository's, on real Postgres (`test/integration/agency/talking-style-cap.test.ts`).
 */
const SUBJECT: CallStyleSubject = {
  call_id: '6d1f3e1c-1111-4aaa-8bbb-000000000001',
  tenant_id: 't1', account_id: 'a1', campaign_id: 'c1', agent_user_id: 'u1',
  call_kind: 'campaign', attempt_id: 'at1', attempt_number: 1,
  call_started_at: new Date('2026-11-24T06:00:00Z'),
};

function deps(over: Omit<Partial<StyleGateDeps>, 'flags'> & { flags?: StyleTenantFlags | Error } = {}) {
  const { flags = { enabled: true, samplePercent: 100, dailyCap: 200 }, ...rest } = over;
  return {
    flags: vi.fn(async () => { if (flags instanceof Error) throw flags; return flags; }),
    subject: vi.fn(async () => SUBJECT),
    decide: vi.fn(async (_s, _t, status) => ({ status, inserted: true })),
    takeOrCap: vi.fn(async () => ({ status: 'queued' as const, inserted: true })),
    minTalkSeconds: () => 30,
    // 12:00 noon in Kolkata: a little over a quarter of the calling day gone.
    now: () => new Date('2026-11-24T06:30:00Z'),
    flagsUnreadable: vi.fn(),
    ...rest,
  } satisfies StyleGateDeps;
}

const facts = { callId: SUBJECT.call_id, tenantId: 't1', talkTimeSeconds: 120 };

describe('decideTalkingStyle', () => {
  it('flag off: nothing is read or written and no checklist (TS22)', async () => {
    const d = deps({ flags: { enabled: false, samplePercent: 100, dailyCap: 200 } });
    expect(await decideTalkingStyle(facts, d)).toEqual({ status: null, rubricVersion: null });
    expect(d.subject).not.toHaveBeenCalled();
    expect(d.decide).not.toHaveBeenCalled();
    expect(d.takeOrCap).not.toHaveBeenCalled();
  });

  it('a flag store that cannot be read is off, logged, never thrown (§3.2)', async () => {
    const d = deps({ flags: new Error('redis down') });
    expect(await decideTalkingStyle(facts, d)).toEqual({ status: null, rubricVersion: null });
    expect(d.flagsUnreadable).toHaveBeenCalledOnce();
    expect(d.subject).not.toHaveBeenCalled();
  });

  it('not a subject (an inbound leg, no campaign, another tenant): no row (D7)', async () => {
    for (const subject of [null, { ...SUBJECT, tenant_id: 'other' }]) {
      const d = deps({ subject: vi.fn(async () => subject) });
      expect(await decideTalkingStyle(facts, d)).toEqual({ status: null, rubricVersion: null });
      expect(d.decide).not.toHaveBeenCalled();
      expect(d.takeOrCap).not.toHaveBeenCalled();
    }
  });

  it('under the minimum talk: too_short, no checklist (TS13)', async () => {
    const d = deps();
    expect(await decideTalkingStyle({ ...facts, talkTimeSeconds: 29 }, d)).toEqual({ status: 'too_short', rubricVersion: null });
    expect(d.decide).toHaveBeenCalledWith(SUBJECT, 29, 'too_short');
    expect(await decideTalkingStyle({ ...facts, talkTimeSeconds: 30 }, deps())).toEqual({ status: 'queued', rubricVersion: STYLE_RUBRIC_VERSION });
  });

  it('outside the sample: not_sampled; inside it, taken against the cap', async () => {
    const bucket = styleSampleBucket(SUBJECT.call_id);
    const out = deps({ flags: { enabled: true, samplePercent: bucket, dailyCap: 200 } });
    expect(await decideTalkingStyle(facts, out)).toEqual({ status: 'not_sampled', rubricVersion: null });
    expect(out.takeOrCap).not.toHaveBeenCalled();
    const inside = deps({ flags: { enabled: true, samplePercent: bucket + 1, dailyCap: 200 } });
    expect(await decideTalkingStyle(facts, inside)).toEqual({ status: 'queued', rubricVersion: STYLE_RUBRIC_VERSION });
  });

  it('the cap is spread through the calling day on the tenant\'s one clock, from local midnight there (TS25)', async () => {
    const d = deps();
    await decideTalkingStyle(facts, d);
    const terms = vi.mocked(d.takeOrCap).mock.calls[0]![2];
    // 12:00 noon in Kolkata: 4 of the 13 calling hours gone, ⌊200 × 4/13⌋ = 61.
    expect(terms).toEqual({ dayStart: new Date('2026-11-23T18:30:00Z'), allowance: 61 });
  });

  it('a capped call is counted with why: only a day whose whole cap was taken is `full` (the alert\'s); a cap of 0 is never counted', async () => {
    const counted = vi.spyOn(analysisMetrics.agencyStyleCapReachedTotal, 'inc');
    const capped = { takeOrCap: vi.fn(async () => ({ status: 'capped' as const, inserted: true })) };
    // Noon: the spread allowance (61 of 200).
    await decideTalkingStyle(facts, deps(capped));
    // 10:00 PM in Kolkata: the calling day is over, the allowance is the whole cap.
    await decideTalkingStyle(facts, deps({ ...capped, now: () => new Date('2026-11-24T16:30:00Z') }));
    // 7:00 AM: the day's allowance has not opened.
    await decideTalkingStyle(facts, deps({ ...capped, now: () => new Date('2026-11-24T01:30:00Z') }));
    await decideTalkingStyle(facts, deps({ ...capped, flags: { enabled: true, samplePercent: 100, dailyCap: 0 } }));
    expect(counted.mock.calls.map((c) => c[0])).toEqual([
      { tenant_id: 't1', reason: 'spread' },
      { tenant_id: 't1', reason: 'full' },
      { tenant_id: 't1', reason: 'before_day' },
    ]);
    counted.mockRestore();
    expect([styleCapReason(0, 200), styleCapReason(61, 200), styleCapReason(200, 200)]).toEqual(['before_day', 'spread', 'full']);
  });

  it('GUARD a repeated finalisation counts nothing: the first decision\'s row is answered, no status, no cap reached', async () => {
    const calls = vi.spyOn(analysisMetrics.agencyStyleCallsTotal, 'inc');
    const capReached = vi.spyOn(analysisMetrics.agencyStyleCapReachedTotal, 'inc');
    // 10:00 PM: a fresh decision would count a `full` cap reached, the alert's reason.
    const late = () => new Date('2026-11-24T16:30:00Z');
    const again = (status: 'capped' | 'queued') => vi.fn(async () => ({ status, inserted: false }));
    expect(await decideTalkingStyle(facts, deps({ takeOrCap: again('capped'), now: late }))).toEqual({ status: 'capped', rubricVersion: null });
    expect(await decideTalkingStyle(facts, deps({ takeOrCap: again('queued') }))).toEqual({ status: 'queued', rubricVersion: STYLE_RUBRIC_VERSION });
    const decideAgain = vi.fn(async () => ({ status: 'too_short' as const, inserted: false }));
    expect(await decideTalkingStyle({ ...facts, talkTimeSeconds: 10 }, deps({ decide: decideAgain }))).toEqual({ status: 'too_short', rubricVersion: null });
    expect(calls).not.toHaveBeenCalled();
    expect(capReached).not.toHaveBeenCalled();
    // The first finalisation of the same call counts once.
    await decideTalkingStyle(facts, deps({ takeOrCap: vi.fn(async () => ({ status: 'capped' as const, inserted: true })), now: late }));
    expect(calls.mock.calls.map((c) => c[0])).toEqual([{ status: 'capped' }]);
    expect(capReached.mock.calls.map((c) => c[0])).toEqual([{ tenant_id: 't1', reason: 'full' }]);
    calls.mockRestore();
    capReached.mockRestore();
  });

  it('capped: no checklist', async () => {
    const d = deps({ takeOrCap: vi.fn(async () => ({ status: 'capped' as const, inserted: true })) });
    expect(await decideTalkingStyle(facts, d)).toEqual({ status: 'capped', rubricVersion: null });
  });

  it('one clock per tenant: the cap\'s day is STYLE_CAP_TIMEZONE\'s whatever campaign took the call', async () => {
    expect(STYLE_CAP_TIMEZONE).toBe('Asia/Kolkata');
    const d = deps({ subject: vi.fn(async () => ({ ...SUBJECT, campaign_id: 'c-new-york' })) });
    await decideTalkingStyle(facts, d);
    expect(vi.mocked(d.takeOrCap).mock.calls[0]![2]).toEqual(styleCapTerms(200, new Date('2026-11-24T06:30:00Z'), STYLE_CAP_TIMEZONE));
  });
});

describe('styleSampleBucket (TS25: a stable, even hash of the call id)', () => {
  it('is stable and ignores case', () => {
    expect(styleSampleBucket(SUBJECT.call_id)).toBe(styleSampleBucket(SUBJECT.call_id.toUpperCase()));
  });

  it('is even: 20,000 ids spread over the hundred buckets within a few per cent', () => {
    const counts = new Array<number>(100).fill(0);
    for (let i = 0; i < 20_000; i++) counts[styleSampleBucket(`00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`)]! += 1;
    expect(Math.min(...counts)).toBeGreaterThan(140);
    expect(Math.max(...counts)).toBeLessThan(260);
    // Half the sample is about half the calls.
    const half = counts.slice(0, 50).reduce((a, b) => a + b, 0) / 20_000;
    expect(half).toBeGreaterThan(0.48);
    expect(half).toBeLessThan(0.52);
  });
});

describe('styleCapTerms', () => {
  it('nothing before 8:00 AM local, the whole cap from 9:00 PM', () => {
    expect(styleCapTerms(200, new Date('2026-11-24T02:00:00Z'), 'Asia/Kolkata')!.allowance).toBe(0);
    expect(styleCapTerms(200, new Date('2026-11-24T16:00:00Z'), 'Asia/Kolkata')!.allowance).toBe(200);
  });

  it('null for a zone it cannot read', () => {
    expect(styleCapTerms(200, new Date(), 'not a zone')).toBeNull();
  });
});
