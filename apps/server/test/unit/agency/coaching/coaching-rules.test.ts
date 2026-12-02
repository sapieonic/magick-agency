import { describe, expect, it } from 'vitest';
import {
  STYLE_DEMOTE_MIN_REVIEWED,
  type AgencyStyleFacetValue,
} from '@magick-agency/contracts/api/agency/coaching';
import type { AgencyCompareOutcomeCode } from '@magick-agency/contracts/api/agency/compare';
import {
  checkCoachingResult,
  checkEvidenceShape,
  checkFeedback,
  checkFocus,
  checkNote,
  checkReviewOn,
  coachingAgentIds,
  resultSource,
} from '../../../../src/agency/coaching/validate.js';
import { coachingSnapshotKey, demotedFacets } from '../../../../src/agency/coaching/read.js';
import { chooseEvidence, excerptOf, momentOf } from '../../../../src/agency/coaching/evidence.js';
import { changeFocusAims, progressCode } from '../../../../src/agency/coaching/plans.js';
import type { StyleEvidenceRow } from '../../../../src/db/repositories/agency.repository.js';

/*
 * Talking style coaching's pure request and answer rules (docs/talking-style.md §5, §7.4, §8.8,
 * §10.1, TS6, TS24, TS28): the refusals the routes answer before any read, the demotion, the
 * snapshot's cache key, the evidence's day rule and excerpt, a plan week's progress code.
 */
const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
const CODES: AgencyCompareOutcomeCode[] = [
  { code: 'interested', label: 'Interested', is_success: true, requires_promise: false },
  { code: 'will_pay', label: 'Will pay', is_success: false, requires_promise: true },
];

describe('the request rules', () => {
  it('agent_ids: exactly two distinct UUIDs, lower-cased (TS1, D6)', () => {
    expect(coachingAgentIds([A.toUpperCase(), B])).toEqual([A, B]);
    for (const bad of [[A], [A, A], [A, B, A], [A, 'nope'], 'x', undefined, [A, A.toUpperCase()]]) expect(coachingAgentIds(bad)).toBeNull();
  });

  it('the result: promises, success or a higher-is-better outcome set of the catalog (TS6, D4)', () => {
    expect(checkCoachingResult({ kind: 'builtin', key: 'promises_rate' }, CODES)?.id).toBeDefined();
    expect(resultSource(checkCoachingResult({ kind: 'builtin', key: 'success_rate' }, CODES)!)).toEqual({ kind: 'success' });
    expect(resultSource(checkCoachingResult({ kind: 'outcomes', codes: ['will_pay'], better: 'higher' }, CODES)!)).toEqual({ kind: 'outcomes', codes: ['will_pay'] });
    for (const bad of [
      undefined, 'promises', { kind: 'builtin', key: 'calls_handled' }, { kind: 'outcomes', codes: ['will_pay'], better: 'neutral' },
      { kind: 'outcomes', codes: ['nope'], better: 'higher' }, { kind: 'outcomes', codes: [], better: 'higher' },
    ]) expect(checkCoachingResult(bad, CODES)).toBeNull();
    // Promises on a catalog that records none.
    expect(checkCoachingResult({ kind: 'builtin', key: 'promises_rate' }, [CODES[0]!])).toBeNull();
  });

  it('feedback: a model facet, a turn of 0 or more, a verdict of the list (TS24)', () => {
    expect(checkFeedback({ facet: 'acknowledged', turn_index: 3, verdict: 'looks_right' })).toEqual({ facet: 'acknowledged', turnIndex: 3, verdict: 'looks_right' });
    expect(checkFeedback({ facet: 'talk_share', turn_index: 3, verdict: 'wrong_line' })).toBeNull();
    expect(checkFeedback({ facet: 'acknowledged', turn_index: -1, verdict: 'wrong_line' })).toBeNull();
    expect(checkFeedback({ facet: 'acknowledged', turn_index: 1.5, verdict: 'wrong_line' })).toBeNull();
    expect(checkFeedback({ facet: 'acknowledged', turn_index: 1, verdict: 'maybe' })).toBeNull();
  });

  it('a plan\'s focus: 1 to 3 distinct judged facets, aims in their unit (TS28)', () => {
    const ok = {};
    expect(checkFocus(['open_question_early', 'longest_stretch'], [{ facet: 'open_question_early', target: 0.6 }, { facet: 'longest_stretch', target: 45 }], ok).focus).toHaveLength(2);
    expect(ok).toEqual({});
    const cases: Array<[string[], Array<{ facet: string; target: number }>, string]> = [
      [[], [], 'focus_facets'],
      [['acknowledged', 'acknowledged'], [], 'focus_facets'],
      [['pace_wpm'], [], 'focus_facets'],
      [['a', 'b', 'c', 'd'], [], 'focus_facets'],
      [['acknowledged'], [{ facet: 'right_party', target: 0.5 }], 'aims'],
      [['acknowledged'], [{ facet: 'acknowledged', target: 1.5 }], 'aims'],
      [['longest_stretch'], [{ facet: 'longest_stretch', target: 0 }], 'aims'],
    ];
    for (const [focus, aims, field] of cases) {
      const problems: Record<string, string> = {};
      checkFocus(focus, aims, problems);
      expect(Object.keys(problems), JSON.stringify(focus)).toEqual([field]);
    }
  });

  it('a note is trimmed, empty is none, at most 500 characters; a review date a real date, not in the past', () => {
    const p: Record<string, string> = {};
    expect(checkNote('  hi  ', 'note', p)).toBe('hi');
    expect(checkNote('   ', 'note', p)).toBeNull();
    checkNote('x'.repeat(501), 'note', p);
    expect(p).toEqual({ note: 'at most 500 characters' });
    const r: Record<string, string> = {};
    expect(checkReviewOn('2026-12-16', '2026-12-02', 'review_on', r)).toBe('2026-12-16');
    expect(checkReviewOn(undefined, '2026-12-02', 'review_on', r)).toBeNull();
    checkReviewOn('2026-02-30', '2026-12-02', 'review_on', r);
    expect(r).toEqual({ review_on: 'not a date' });
    const s: Record<string, string> = {};
    checkReviewOn('2026-12-01', '2026-12-02', 'review_on', s);
    expect(s).toEqual({ review_on: 'in the past' });
  });

  it('evidence: at most 12 well-formed items; the kind and attempt are never taken from the body', () => {
    const p: Record<string, string> = {};
    const out = checkEvidenceShape([{ call_id: A.toUpperCase(), facet: 'acknowledged', turn_index: 2, kind: 'missed' }], p);
    expect(out).toEqual([{ call_id: A, facet: 'acknowledged', turn_index: 2, start_seconds: null, kind: 'missed' }]);
    checkEvidenceShape([{ call_id: 'x', facet: 'acknowledged', turn_index: 2, kind: 'missed' }], p);
    expect(p).toEqual({ evidence: 'a call is not valid' });
  });
});

describe('the demotion (TS24): more than 20% of at least 30 answers disagree, judged facets only', () => {
  it.each([
    [STYLE_DEMOTE_MIN_REVIEWED, 7, ['acknowledged']],
    [STYLE_DEMOTE_MIN_REVIEWED, 6, []],
    [STYLE_DEMOTE_MIN_REVIEWED - 1, 29, []],
  ] as const)('%i answers, %i disagreeing', (answers, disagreements, out) => {
    expect(demotedFacets([{ facet: 'acknowledged', answers, disagreements }])).toEqual(out);
  });

  it('a recorded demotion stays when the answers are gone or have fallen back under the line', () => {
    expect(demotedFacets([], ['acknowledged'])).toEqual(['acknowledged']);
    expect(demotedFacets([{ facet: 'acknowledged', answers: 100, disagreements: 0 }], ['acknowledged'])).toEqual(['acknowledged']);
    expect(demotedFacets([{ facet: 'right_party', answers: 30, disagreements: 7 }], ['acknowledged'])).toEqual(['acknowledged', 'right_party']);
  });
});

describe('the snapshot\'s cache key (§10.5)', () => {
  const q = { tenantId: 't', accountId: 'a', campaignId: 'c', from: '2026-11-01', to: '2026-11-28', timezone: 'Asia/Kolkata',
    result: { id: 'builtin:promises_rate' } } as Parameters<typeof coachingSnapshotKey>[0];
  it('names what the SQL reads, never the two agents', () => {
    expect(coachingSnapshotKey(q)).toBe(coachingSnapshotKey({ ...q, ...({ agentIds: ['x', 'y'] } as object) }));
    expect(coachingSnapshotKey(q)).not.toBe(coachingSnapshotKey({ ...q, result: { ...q.result, id: 'builtin:success_rate' } }));
    expect(coachingSnapshotKey(q)).not.toBe(coachingSnapshotKey({ ...q, accountId: 'b' }));
  });
});

describe('evidence (§7.4)', () => {
  const row = (slot: string, at: string, o: Partial<StyleEvidenceRow> = {}): StyleEvidenceRow => ({
    slot, call_id: `${slot}-${at}`, call_kind: 'campaign', attempt_id: 'att', manual_call_id: null, agent_user_id: A, call_started_at: new Date(at),
    talk_seconds: 120, disposition_code: null, converted: false,
    moments: [{ facet: 'acknowledged', kind: 'missed', turn_index: 2, start_seconds: 10 }], longest_stretch_at: 18, ...o,
  });

  it('own calls newest first, at most one per local day, at most three; one contrast', () => {
    const rows = [
      row('own:0', '2026-11-24T10:00:00Z'), row('own:0', '2026-11-24T05:00:00Z'), row('own:0', '2026-11-23T10:00:00Z'),
      row('own:0', '2026-11-22T10:00:00Z'), row('own:0', '2026-11-21T10:00:00Z'), row('contrast:0', '2026-11-20T10:00:00Z'),
    ];
    const chosen = chooseEvidence(rows, 1, 'Asia/Kolkata');
    expect(chosen.filter((c) => c.role === 'own').map((c) => c.row.call_started_at.toISOString().slice(0, 10))).toEqual(['2026-11-24', '2026-11-23', '2026-11-22']);
    expect(chosen.filter((c) => c.role === 'contrast')).toHaveLength(1);
  });

  it('the excerpt is the cited turn and one either side; a gone transcript has none', () => {
    const log = [0, 1, 2, 3].map((i) => ({ role: i % 2 ? 'customer' : 'agent', content: `t${i}` }));
    expect(excerptOf(log, 0)!.map((t) => [t.turn_index, t.cited])).toEqual([[0, true], [1, false]]);
    expect(excerptOf(log, 2)!.map((t) => t.turn_index)).toEqual([1, 2, 3]);
    expect(excerptOf(null, 1)).toBeNull();
    expect(excerptOf(log, 9)).toBeNull();
  });

  it('a measured facet\'s moment is the agent turn the longest stretch starts at', () => {
    const log = [{ role: 'agent', content: 'a', start_seconds: 0 }, { role: 'customer', content: 'b', start_seconds: 5 }, { role: 'agent', content: 'c', start_seconds: 18 }];
    expect(momentOf(row('own:0', '2026-11-24T10:00:00Z'), 'longest_stretch', 'missed', log)).toEqual({ turn_index: 2, start_seconds: 18, kind: 'missed' });
    expect(momentOf(row('own:0', '2026-11-24T10:00:00Z'), 'acknowledged', 'missed', null)).toEqual({ turn_index: 2, start_seconds: 10, kind: 'missed' });
    expect(momentOf(row('own:0', '2026-11-24T10:00:00Z'), 'acknowledged', 'done', null)).toBeNull();
  });
});

describe('`style` on the call detail reads (§8.6)', () => {
  const scope = { tenantId: 't', accountId: 'a' };
  it('absent with the flag off, or when the flag or the read fails; null with no reading', async () => {
    const { callDetailStyle } = await import('../../../../src/agency/coaching/call-detail-style.js');
    const read = async () => null;
    expect(await callDetailStyle(scope, A, null, { styleEnabled: async () => false, read: async () => { throw new Error('never read'); } })).toBeUndefined();
    expect(await callDetailStyle(scope, A, null, { styleEnabled: async () => { throw new Error('redis'); }, read })).toBeUndefined();
    expect(await callDetailStyle(scope, A, null, { styleEnabled: async () => true, read: async () => { throw new Error('db'); } })).toBeUndefined();
    expect(await callDetailStyle(scope, A, null, { styleEnabled: async () => true, read })).toBeNull();
  });
});

describe('a plan week\'s progress (§8.8)', () => {
  const v = (o: Partial<AgencyStyleFacetValue>): AgencyStyleFacetValue => ({
    value: 0.6, numerator: 30, denominator: 50, calls: 50, median: null, interval: [0.46, 0.72], reportable: true, withheld: null, ...o,
  });
  it('too few calls; clear when the interval lies wholly above the start; moving up; not moving', () => {
    expect(progressCode('acknowledged', v({ calls: 19 }), 0.4)).toBe('too_few');
    expect(progressCode('acknowledged', v({}), 0.4)).toBe('clear_improvement');
    expect(progressCode('acknowledged', v({}), 0.5)).toBe('moving_up');
    expect(progressCode('acknowledged', v({}), 0.6)).toBe('not_moving');
    expect(progressCode('acknowledged', v({}), null)).toBeNull();
  });
  it('a stretch (seconds, lower is better) is never clear', () => {
    expect(progressCode('longest_stretch', v({ value: 30, interval: null }), 45)).toBe('moving_up');
    expect(progressCode('longest_stretch', v({ value: 50, interval: null }), 45)).toBe('not_moving');
  });
});

describe('a "Change focus" review\'s aims (§8.8)', () => {
  const stored = [{ facet: 'objections_answered', target: 0.6 }, { facet: 'talk_share', target: 0.5 }];
  it('left out, the aims of the habits still in focus are kept and those taken off are dropped', () => {
    expect(changeFocusAims(undefined, stored, ['objections_answered', 'acknowledged'])).toEqual([{ facet: 'objections_answered', target: 0.6 }]);
    expect(changeFocusAims(undefined, stored, ['acknowledged'])).toEqual([]);
  });
  it('sent, they replace the plan\'s; an empty list clears them', () => {
    expect(changeFocusAims([{ facet: 'acknowledged', target: 0.7 }], stored, ['objections_answered', 'acknowledged'])).toEqual([{ facet: 'acknowledged', target: 0.7 }]);
    expect(changeFocusAims([], stored, ['objections_answered'])).toEqual([]);
  });
});
