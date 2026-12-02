import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import {
  AGENCY_COACHING_ERROR_CODES,
  TALKING_STYLE_FACETS,
  TALKING_STYLE_FACET_KEYS,
  STYLE_CALL_STATUSES,
  STYLE_PROGRESS_CODES,
  type AgencyCoachingResponse,
} from '@magick-agency/contracts/api/agency/coaching';
import { ApiError } from '../../api/client';
import { COACHING_ERROR_MESSAGES, coachingErrors } from '../../api/coaching';
import { EXAMPLE_LANGUAGES, STYLE_POINTERS, fillExample, isPointerFacet } from '../../utils/coaching/pointers';
import {
  FOOTNOTE,
  NO_READING_WORDS,
  adjacentAlsoWords,
  agentResultWords,
  alsoWords,
  answerResultWords,
  asOfWords,
  behindOtherGapInterval,
  cappedWords,
  evidenceLineWords,
  facetChipWords,
  facetFigureWords,
  facetGapWords,
  firstDaysWords,
  gapRangeWords,
  headlineWords,
  instantDay,
  instantDayWords,
  linkWords,
  mixDiffersWords,
  momentTagWords,
  moodWords,
  nothingDiffersWords,
  olderChecklistWords,
  planHeaderWords,
  planListStatusWords,
  pointersHeading,
  pointersSub,
  progressChipWords,
  resultWords,
  smallCohortWords,
  verdictNotes,
  whySteps,
  withheldWords,
  workingWords,
} from '../../utils/coaching/copy';
import { ANANYA, ROHIT, coachingResponse, evidenceCall, notClearResponse } from '../helpers/coaching';

/**
 * Talking style coaching's words (`docs/talking-style.md` §6.4, §7.3, §8): every sentence the page
 * writes from the server's codes and numbers, the pointer catalog in three languages (D10), and the
 * words a coaching sentence must never use (TS12, D5).
 */

const SRC = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const NAMES = ['Ananya Iyer', 'Rohit Kulkarni'] as const;

describe('the words the page never uses (TS12, D5)', () => {
  /** Causal claims, forecasts and blame. "weak" and "weaker" are allowed (D5). */
  const BANNED = ['because', 'causes', 'will increase', 'guarantee', 'worst', 'poor', 'worse', 'bottom'];
  const FILES = ['utils/coaching/copy.ts', 'utils/coaching/pointers.ts'];

  it.each(FILES)('%s holds none of them, in its strings or its comments', (file) => {
    const text = readFileSync(join(SRC, file), 'utf8').toLowerCase();
    // Not vacuous: the file was read and is the coaching copy.
    expect(text.length).toBeGreaterThan(2000);
    for (const word of BANNED) expect(text, word).not.toMatch(new RegExp(`\\b${word}\\b`));
  });

  it('says "weaker", the word decided for the verdict (D5)', () => {
    expect(headlineWords(coachingResponse(), NAMES)).toBe('Rohit Kulkarni is weaker than Ananya Iyer on promises');
  });

  it('never says "conversion" alone or "payments" in a result’s name (TS6)', () => {
    for (const ref of [{ kind: 'builtin', key: 'promises_rate' }, { kind: 'builtin', key: 'success_rate' }] as const) {
      const w = resultWords(ref);
      expect(`${w.plural} ${w.single} ${w.menu}`).not.toMatch(/conversion|payment/i);
    }
  });
});

describe('the pointer catalog (§7.3, D10)', () => {
  const judged = TALKING_STYLE_FACET_KEYS.filter((k) => TALKING_STYLE_FACETS[k].kind === 'judged');

  it('has a pointer for every judged facet, and for no shown one', () => {
    expect(judged).toHaveLength(11);
    for (const facet of judged) expect(isPointerFacet(facet), facet).toBe(true);
    for (const facet of TALKING_STYLE_FACET_KEYS.filter((k) => TALKING_STYLE_FACETS[k].kind === 'shown')) {
      expect(isPointerFacet(facet), facet).toBe(false);
    }
    expect(Object.keys(STYLE_POINTERS).sort()).toEqual([...judged].sort());
  });

  it.each(judged)('%s: a title, what good looks like, a drill and a line in English, Hindi (Latin) and हिंदी', (facet) => {
    if (!isPointerFacet(facet)) throw new Error(facet);
    const entry = STYLE_POINTERS[facet];
    expect(entry.title.length).toBeGreaterThan(5);
    expect(entry.good({ band: { low: 0.48, high: 0.58 }, resultSingle: 'a promise' }).length).toBeGreaterThan(5);
    expect(entry.drill.length).toBeGreaterThan(5);
    const devanagari = /[ऀ-ॿ]/;
    for (const lines of [entry.example, ...(entry.customer ? [entry.customer] : [])]) {
      expect(lines.en.trim(), 'en').not.toBe('');
      expect(lines.hiLatn.trim(), 'hiLatn').not.toBe('');
      expect(lines.hiDeva.trim(), 'hiDeva').not.toBe('');
      // Hindi in Latin letters has no Devanagari; the Devanagari line is Devanagari, beyond names
      // and the acronyms people say as they are (EMI, UPI) and the placeholders.
      expect(lines.hiLatn).not.toMatch(devanagari);
      expect(lines.en).not.toMatch(devanagari);
      expect(lines.hiDeva).toMatch(devanagari);
      const latin = lines.hiDeva.replace(/\{name\}|\{company\}|EMI|UPI/g, '');
      expect(latin, lines.hiDeva).not.toMatch(/[A-Za-z]/);
      // A promised amount carries no currency sign (PT5).
      for (const l of [lines.en, lines.hiLatn, lines.hiDeva]) expect(l).not.toContain('₹');
    }
  });

  it('offers the three languages in order, each with its lang attribute', () => {
    expect(EXAMPLE_LANGUAGES.map((l) => [l.key, l.lang])).toEqual([
      ['en', 'en-IN'],
      ['hiLatn', 'hi-Latn'],
      ['hiDeva', 'hi'],
    ]);
  });

  it('fills the agent’s name and the company into a line', () => {
    expect(fillExample(STYLE_POINTERS.opening_complete.example.en, { name: 'Rohit', company: 'Sahyog Finserv' })).toBe(
      'Good afternoon, this is Rohit from Sahyog Finserv. I am calling about your loan EMI for this month.',
    );
    expect(fillExample('{company}', { name: 'R', company: null })).toBe('our company');
  });

  it('says the talk-share band in what good looks like (§6.2)', () => {
    expect(STYLE_POINTERS.talk_share.good({ band: { low: 0.48, high: 0.58 }, resultSingle: 'a promise' })).toBe(
      'On calls that ended in a promise, the agent usually spoke 48% to 58% of the time.',
    );
  });
});

describe('the headline (§5, §8.3 Region D)', () => {
  it('words each verdict code', () => {
    expect(headlineWords(notClearResponse(), ['Sana Qureshi', 'Imran Sheikh'])).toBe('Not clear yet who is weaker on promises');
    const level = coachingResponse({ verdict: { ...coachingResponse().verdict, code: 'level', weaker_agent_id: null, gap: 0.012, interval: [-0.02, 0.04] } });
    expect(headlineWords(level, ['Ananya', 'Kavita'])).toBe('Ananya and Kavita are about level on promises');
    const few = coachingResponse({ verdict: { ...coachingResponse().verdict, code: 'too_few', weaker_agent_id: null, gap: null, interval: null } });
    expect(headlineWords(few, NAMES)).toBe('Too few conversations to compare on promises');
  });

  it('names the weaker agent by position, whichever slot they hold', () => {
    const r = coachingResponse();
    const swapped = { ...r, agents: [r.agents[1], r.agents[0]] as AgencyCoachingResponse['agents'] };
    expect(headlineWords(swapped, ['Rohit Kulkarni', 'Ananya Iyer'])).toBe('Rohit Kulkarni is weaker than Ananya Iyer on promises');
  });

  it('writes each agent’s row with its counts and likely range', () => {
    const r = coachingResponse();
    expect(agentResultWords(r.agents[0], r.result)).toBe('212 promises in 884 conversations · likely 21.3% to 26.9%');
    expect(agentResultWords(r.agents[1], r.result)).toBe('131 promises in 842 conversations · likely 13.3% to 18.2%');
    const thin = { ...r.agents[1], conversion: { ...r.agents[1].conversion, value: null, denominator: 12, reportable: false } };
    expect(agentResultWords(thin, r.result)).toBe('Too few conversations to compare (12; needs 20)');
  });

  it('says the gap’s range, the other way when it reaches below zero', () => {
    expect(gapRangeWords([0.047, 0.121])).toBe('likely 4.7 to 12.1');
    expect(gapRangeWords([-0.074, 0.149])).toBe('could be anywhere from 7.4 points the other way to 14.9 points');
    expect(gapRangeWords(null)).toBeNull();
  });

  it('says a facet’s gap behind the other agent from the finding’s interval, which is of the agent minus the other (below zero)', () => {
    // As the domain sends a clear `behind_other`: value − baseline, wholly below zero.
    expect(behindOtherGapInterval([-0.29, -0.15])).toEqual([0.15, 0.29]);
    expect(facetGapWords(0.22, behindOtherGapInterval([-0.29, -0.15]))).toBe('Gap 22 points, likely 15 to 29.');
    // An interval that genuinely reaches past zero still says the other way, at the right end.
    expect(facetGapWords(0.03, behindOtherGapInterval([-0.1, 0.05]))).toBe('Gap 3 points, could be anywhere from 5 points the other way to 10 points.');
    expect(facetGapWords(0.22, behindOtherGapInterval(null))).toBe('Gap 22 points.');
  });

  it('notes the mix check, the standing against the team and different hours', () => {
    expect(verdictNotes(coachingResponse(), NAMES)).toEqual([
      'Holds when their calls are weighted to the same mix of first dials and follow-ups (8.1 points).',
      'Rohit Kulkarni is also below the rest of the team.',
    ]);
    const both = coachingResponse();
    both.agents[0].vs_team = 'above';
    both.agents[1].vs_team = 'above';
    expect(verdictNotes(both, NAMES)).toContain('Both are above the rest of the team on promises.');
    const hours = coachingResponse({ verdict: { ...coachingResponse().verdict, notes: ['different_hours'] } });
    expect(verdictNotes(hours, NAMES)).toContain('They worked different hours: Ananya Iyer took 58% of calls before 2:00 PM, Rohit Kulkarni 51%.');
    expect(verdictNotes(notClearResponse(), NAMES)).toContain('At these numbers the gap could be chance. Check a longer window.');
  });

  it('says a gap more than chance but under the smallest gap is not chance (`under_min_gap`)', () => {
    const small = coachingResponse({
      verdict: { ...coachingResponse().verdict, code: 'not_clear', reason: 'under_min_gap', weaker_agent_id: null, gap: 0.04, interval: [0.0143, 0.0656], adjusted_gap: null, adjusted_interval: null,
        checks: { floor: 'pass', chance: 'pass', size: 'fail', mix: 'not_reached' } },
    });
    const notes = verdictNotes(small, NAMES);
    expect(notes).toContain('The gap is more than chance, but smaller than the 5 points this page needs to name anyone, and it could still reach 5 points. Check a longer window.');
    expect(notes.join(' ')).not.toContain('could be chance');
    expect(whySteps(small, NAMES).map((s) => s.held)).toEqual([true, true, false, null]);
  });

  it('says whose calls were mostly first dials when the mix differs (§5.3)', () => {
    const r = coachingResponse();
    r.agents[0].alike.first_dial_share = 0.7;
    r.agents[1].alike.first_dial_share = 0.3;
    expect(mixDiffersWords(r.agents, ['Sana', 'Imran'])).toBe('Their calls were not alike enough to compare: Sana took mostly first dials, Imran mostly follow-ups.');
  });

  it('says a small cohort with its numbers (§8.5)', () => {
    expect(smallCohortWords(4)).toBe('This campaign has too few agents to compare against (4; needs 6).');
  });

  it('names soft-phone calls among the mix’s bands only when either agent took one', () => {
    const mixText = (r: ReturnType<typeof coachingResponse>) => whySteps(r, NAMES)[3]!.text;
    expect(mixText(coachingResponse())).toBe('Weighted to the same mix of first dials, second and third attempts and later attempts, the gap is 8.1 points, likely 4.3 to 11.9.');
    const sp = coachingResponse();
    sp.agents[1].alike.soft_phone_share = 0.04;
    expect(mixText(sp)).toContain('first dials, second and third attempts, later attempts and soft-phone calls');
  });

  it('marks Why this?’s four steps as the server’s rule ran them (`verdict.checks`)', () => {
    expect(whySteps(coachingResponse(), NAMES).map((s) => s.held)).toEqual([true, true, true, true]);
    // §5.3’s 3.9-point example: under the 5 points needed, so the size step fails too.
    expect(whySteps(notClearResponse(), NAMES).map((s) => s.held)).toEqual([true, false, false, null]);
    const mix = coachingResponse({
      verdict: { ...coachingResponse().verdict, code: 'not_clear', reason: 'mix_differs', weaker_agent_id: null, checks: { floor: 'pass', chance: 'pass', size: 'pass', mix: 'fail' } },
    });
    expect(whySteps(mix, NAMES).map((s) => s.held)).toEqual([true, true, true, false]);
    // A level gap clear of zero: chance held, size did not; the code alone could not say which.
    const level = coachingResponse({
      verdict: { ...coachingResponse().verdict, code: 'level', weaker_agent_id: null, gap: 0.012, interval: [0.001, 0.023], checks: { floor: 'pass', chance: 'pass', size: 'fail', mix: 'not_reached' } },
    });
    expect(whySteps(level, NAMES).map((s) => s.held)).toEqual([true, true, false, null]);
    const few = coachingResponse({
      verdict: { ...coachingResponse().verdict, code: 'too_few', weaker_agent_id: null, gap: null, interval: null, checks: { floor: 'fail', chance: 'not_reached', size: 'not_reached', mix: 'not_reached' } },
    });
    expect(whySteps(few, NAMES).map((s) => s.held)).toEqual([false, null, null, null]);
  });
});

describe('the facets (Region F) and the links (§6.4)', () => {
  const r = coachingResponse();
  const names = new Map([
    [ANANYA, 'Ananya'],
    [ROHIT, 'Rohit'],
  ]);
  const values = (facet: keyof typeof r.agents[0]['facets']) => r.agents.map((a) => a.facets[facet]);

  it('words a facet’s chip from its findings', () => {
    expect(facetChipWords('opening_complete', r.findings, names, false, values('opening_complete'))).toBe('Rohit behind the team');
    expect(facetChipWords('objections_answered', r.findings, names, false, values('objections_answered'))).toBe('Rohit behind the team · Ananya ahead');
    expect(facetChipWords('right_party', r.findings, names, false, values('right_party'))).toBe('No clear gap');
    expect(facetChipWords('commitment_asked', r.findings, names, false, values('commitment_asked'))).toBe('Rohit behind the team · part of closing');
    expect(facetChipWords('pace_wpm', r.findings, names, true, values('pace_wpm'))).toBe('Shown only');
    const thin = [{ ...values('acknowledged')[0]!, reportable: false, withheld: 'too_few' as const, calls: 31 }, values('acknowledged')[1]!];
    expect(facetChipWords('right_party', [], names, false, thin)).toBe('Too few analysed calls to judge (31; needs 40)');
    expect(facetChipWords('right_party', [{ code: 'not_clear', agent_user_id: ROHIT, facet: 'right_party', value: 0.8, baseline: 0.9, interval: null, count: 50 }], names, false, values('right_party'))).toBe('Not clear yet');
  });

  it('says a figure in its unit', () => {
    expect(facetFigureWords('talk_share', r.agents[0].facets.talk_share)).toBe('61% in band · median 54%');
    expect(facetFigureWords('empathy_shown', r.agents[0].facets.empathy_shown)).toBe('63% of 240 calls');
    expect(facetFigureWords('objections_answered', r.agents[0].facets.objections_answered)).toBe('74% of 402');
    expect(facetFigureWords('longest_stretch', r.agents[1].facets.longest_stretch)).toBe('1m 14s');
    expect(facetFigureWords('pace_wpm', r.agents[0].facets.pace_wpm)).toBe('142 words a minute');
    expect(facetFigureWords('long_pauses', r.agents[0].facets.long_pauses)).toBe('0.5 a call');
    expect(withheldWords({ withheld: 'coverage_apart', calls: 80 })).toBe('Too few analysed calls to judge');
  });

  it('writes the four link sentences of §6.4', () => {
    const promises = answerResultWords(r.result);
    expect(
      linkWords('open_question_early', { status: 'linked', with: { numerator: 1560, denominator: 6000, rate: 0.26 }, without: { numerator: 421, denominator: 2630, rate: 0.16 }, difference: 0.094, interval: [0.07, 0.11] }, promises),
    ).toBe('In this campaign, calls with an open question in the first two minutes ended in a promise 26% of the time, against 16% without (8,630 analysed calls).');
    expect(
      linkWords('acknowledged', { status: 'not_linked', with: { numerator: 22, denominator: 100, rate: 0.22 }, without: { numerator: 21, denominator: 100, rate: 0.21 }, difference: 0.01, interval: null }, promises),
    ).toBe('In this campaign, acknowledging the customer made no clear difference to promises (22% against 21%). It is still good practice.');
    expect(linkWords('commitment_asked', r.links.commitment_asked, promises)).toBe(
      'Asking for a date and an amount is part of closing a call, so it goes with promises either way. Use it as a habit to check, not as a reason.',
    );
    expect(
      linkWords('objections_answered', { status: 'linked', with: { numerator: 780, denominator: 3000, rate: 0.26 }, without: { numerator: 352, denominator: 2200, rate: 0.16 }, difference: 0.1, interval: [0.08, 0.12] }, promises),
    ).toBe('In this campaign, calls where every objection was answered ended in a promise 26% of the time, against 16% where one was left (5,200 calls with an objection).');
    expect(linkWords('acknowledged', { status: 'not_enough', with: { numerator: 0, denominator: 20, rate: 0 }, without: { numerator: 0, denominator: 20, rate: 0 }, difference: null, interval: null }, promises)).toBe(
      'There are not enough analysed calls on this campaign yet to say whether acknowledging the customer goes with promises.',
    );
    expect(linkWords('pace_wpm', undefined, promises)).toBeNull();
  });

  it('writes the footnote of every page', () => {
    expect(FOOTNOTE).toBe(
      'These figures show what goes together on this campaign’s calls. They do not prove that one leads to the other. The list, the customer and the time of day also play a part.',
    );
  });
});

describe('pointers, strengths and the action bar (Regions G to I)', () => {
  const promises = resultWords({ kind: 'builtin', key: 'promises_rate' });

  it('heads the list by the verdict', () => {
    expect(pointersHeading(true, 'Rohit')).toBe('What to work on with Rohit');
    expect(pointersSub(true, 'Rohit', 3, promises)).toBe('The three habits where Rohit is behind the team and that go with promises in this campaign. Biggest first.');
    expect(pointersHeading(false, null)).toBe('Habits worth a look');
    expect(pointersSub(false, null, 1, promises)).toBe('Neither agent is clearly weaker, so nothing here explains a gap.');
  });

  it('says plainly when nothing measured differs (§7.2)', () => {
    expect(nothingDiffersWords('Rohit', promises)).toBe(
      'Rohit’s promises are lower, but Rohit’s calls do not sound different on anything we measure. Look at the list Rohit was given, the hours worked and the call-backs.',
    );
  });

  it('writes an evidence call’s line', () => {
    expect(evidenceLineWords(evidenceCall(), promises)).toBe('24 Nov, 6:12 AM · 4m 5s · No promise · at 1:18');
    expect(evidenceLineWords(evidenceCall({ outcome_label: 'Call back' }), promises)).toBe('24 Nov, 6:12 AM · 4m 5s · Call back · at 1:18');
    expect(evidenceLineWords(evidenceCall({ converted: true }), promises)).toBe('24 Nov, 6:12 AM · 4m 5s · Promise · at 1:18');
  });

  it('writes Also worth a look and its grey line', () => {
    expect(alsoWords('Open with who you are and why you are calling', 'opening_complete', 0.61, 0.82)).toBe(
      'Open with who you are and why you are calling (61% against the team’s 82%)',
    );
    expect(adjacentAlsoWords('Rohit', ['commitment_asked', 'next_step_confirmed'])).toBe(
      'Asking for a date and an amount, and confirming the next step are also lower for Rohit. They are part of closing a call, so they tend to follow from the habits above.',
    );
    expect(adjacentAlsoWords('Rohit', [])).toBeNull();
  });

  it('writes What is working', () => {
    expect(workingWords('objections_answered', 0.74, true)).toBe('Answers objections (74%, ahead of the team)');
    expect(workingWords('language_match', 0.96, false)).toBe('Speaks the customer’s language (96% of calls)');
  });

  it('writes the action bar’s notes and the first days', () => {
    expect(asOfWords('2026-11-28T13:10:00.000Z', 1, 8630, 11366)).toBe('As of 28 Nov, 1:10 PM · checklist version 1 · 8,630 of 11,366 conversations analysed');
    expect(cappedWords(3, 1140)).toBe('On 3 days the daily limit was reached and 1,140 calls were not analysed.');
    expect(olderChecklistWords(412)).toBe('412 calls were analysed with an older checklist and are left out.');
    expect(firstDaysWords('2026-12-01T03:30:00.000Z', 212, 'UTC')).toBe(
      'Talking style started on 1 Dec. 212 calls analysed so far. Comparisons need at least 40 analysed calls for each agent.',
    );
    // 1:00 AM IST on 1 Dec is 30 Nov in UTC: the reader's day, not the instant's UTC date.
    expect(firstDaysWords('2026-11-30T19:30:00.000Z', 212, 'Asia/Kolkata')).toContain('Talking style started on 1 Dec.');
  });
});

describe('the call page (S3) and plans (S5)', () => {
  it('says why a call has no reading, for every status but scored', () => {
    expect(Object.keys(NO_READING_WORDS).sort()).toEqual(STYLE_CALL_STATUSES.filter((s) => s !== 'scored').sort());
    expect(NO_READING_WORDS.too_short).toBe('Not analysed for talking style (the call was under 30 seconds).');
    expect(NO_READING_WORDS.no_speakers).toBe('Not analysed for talking style (the speakers could not be told apart).');
    expect(NO_READING_WORDS.capped).toBe('Not analysed for talking style (the daily limit was reached).');
  });

  it('tags a cited turn and says the mood', () => {
    expect(momentTagWords('objections_answered', 'missed')).toBe('Missed · Objection not answered');
    expect(momentTagWords('right_party', 'done')).toBe('Done · Right person checked');
    expect(moodWords(-0.4)).toBe('Customer’s mood: ended more upset than it started.');
    expect(moodWords(0.3)).toBe('Customer’s mood: ended calmer than it started.');
    expect(moodWords(0)).toBe('Customer’s mood: about the same from start to end.');
    expect(moodWords(null)).toBeNull();
  });

  it('words every progress code and a plan’s status', () => {
    for (const code of STYLE_PROGRESS_CODES) expect(progressChipWords('objections_answered', code).length).toBeGreaterThan(5);
    expect(progressChipWords('objections_answered', 'moving_up')).toBe('Moving up (not clear yet)');
    expect(progressChipWords('talk_share', 'moving_up')).toBe('Moving towards the band');
    expect(progressChipWords('objections_answered', 'clear_improvement')).toBe('Clear improvement');
    const now = new Date('2026-12-08T10:00:00.000Z');
    expect(planListStatusWords('active', false, '2026-11-28T10:00:00.000Z', now, 'UTC')).toBe('Week 2');
    expect(planListStatusWords('active', true, '2026-11-20T10:00:00.000Z', now, 'UTC')).toBe('Review due');
    expect(planListStatusWords('completed', false, '2026-11-10T10:00:00.000Z', now, 'UTC')).toBe('Completed');
    // Started 1:00 AM IST on 28 Nov; at 12:30 AM IST on 5 Dec it is the second week on the reader's days.
    expect(planListStatusWords('active', false, '2026-11-27T19:30:00.000Z', new Date('2026-12-04T19:00:00.000Z'), 'Asia/Kolkata')).toBe('Week 2');
  });

  it('says an instant on the reader’s day, never its UTC date: 1:00 AM IST on 28 Nov is 28 Nov', () => {
    expect(instantDay('2026-11-27T19:30:00.000Z', 'Asia/Kolkata')).toBe('2026-11-28');
    expect(instantDay('2026-11-27T19:30:00.000Z', 'UTC')).toBe('2026-11-27');
    expect(instantDayWords('2026-11-27T19:30:00.000Z', 'Asia/Kolkata')).toBe('28 Nov');
    expect(planHeaderWords('2026-11-27T19:30:00.000Z', 'Meenal Deshpande', '2026-12-12', 'Asia/Kolkata')).toBe('Started 28 Nov by Meenal Deshpande · review on 12 Dec');
  });
});

describe('refusals', () => {
  it('has words for every coaching code and the flag gate', () => {
    for (const code of AGENCY_COACHING_ERROR_CODES) expect(COACHING_ERROR_MESSAGES[code], code).toBeTruthy();
    expect(COACHING_ERROR_MESSAGES.feature_disabled).toBeTruthy();
  });

  it('offers Try again for busy and timed out only, in §8.5’s words', () => {
    const busy = new ApiError(429, { error: 'busy', code: 'coaching_busy', message: 'x' });
    const slow = new ApiError(503, { error: 'slow', code: 'coaching_timed_out', message: 'x' });
    const off = new ApiError(409, { error: 'off', code: 'coaching_analysis_off', message: 'x' });
    expect(coachingErrors.message(busy, 'f')).toBe('Too many comparisons are running right now. Try again in a few seconds.');
    expect(coachingErrors.message(slow, 'f')).toBe('This took too long. Try a shorter window.');
    expect(coachingErrors.isRetryable(busy)).toBe(true);
    expect(coachingErrors.isRetryable(slow)).toBe(true);
    expect(coachingErrors.isRetryable(off)).toBe(false);
  });
});
