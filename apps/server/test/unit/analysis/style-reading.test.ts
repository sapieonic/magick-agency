import { describe, expect, it } from 'vitest';
import type { DialerTranscriptEntry } from '@magick-agency/contracts/api/agency/webrtc-call';
import { STYLE_RUBRIC_VERSION } from '@magick-agency/contracts/api/agency/coaching';
import { moodShift, readCallStyle, STYLE_READING_VERSIONS, type StyleReadingInput } from '../../../src/analysis/style-reading.js';
import { styleRubric } from '../../../src/analysis/style-rubric.js';

/*
 * A call's talking style reading from the model's `style` object and the stored transcript
 * (docs/talking-style.md §4.1, §10.3, TS18, TS23): a cited line must exist and be the speaker the
 * checklist names, or the item is dropped, counted, and read as not read; truncated early turns null
 * the opening; no speakers and an unusable style part are their own statuses.
 */
const T = (role: DialerTranscriptEntry['role'], content: string, start: number, end: number): DialerTranscriptEntry =>
  ({ role, content, start_seconds: start, end_seconds: end });

// 0 agent, 1 customer, 2 agent, 3 customer, 4 agent, 5 customer, 6 agent, 7 customer
const ENTRIES: DialerTranscriptEntry[] = [
  T('agent', 'Namaste, main Rohit bol raha hoon Sahyog Finserv se, EMI ke baare mein.', 0, 6),
  T('customer', 'Haan boliye.', 6.5, 7.5),
  T('agent', 'Kya meri baat Suresh ji se ho rahi hai? Is mahine kya dikkat aayi?', 8, 13),
  T('customer', 'Maine to pichhle hafte payment kar diya tha, salary late aayi.', 14, 19),
  T('agent', 'Samajh gaya. Kis tareekh ko bhara?', 20, 23),
  T('customer', 'Bees tareekh ko.', 24, 25),
  T('agent', 'To pakka, main check karke kal call karunga.', 26, 30),
  T('customer', 'Theek hai.', 31, 32),
];

const yes = (turn: number) => ({ answer: true, turn_index: turn });
const no = (turn: number) => ({ answer: false, turn_index: turn });
const none = { answer: null, turn_index: null };

function raw(over: Record<string, unknown> = {}) {
  return {
    greeted: yes(0), gave_name: yes(0), gave_company: yes(0), gave_reason: yes(0),
    right_party: yes(2), open_questions: 1, closed_questions: 1, open_question_early: yes(2),
    acknowledged: yes(4), hardship: yes(3), empathy_shown: no(4),
    objections: { raised: 1, answered: 1, turn_index: 4 },
    language_match: yes(2), commitment_asked: no(6), next_step_confirmed: yes(6),
    ...over,
  };
}

function input(over: Partial<StyleReadingInput> = {}): StyleReadingInput {
  return {
    rubricVersion: 1, raw: raw(), entries: ENTRIES, windowStart: 0, diarizationFailed: false, detectedLanguage: 'hi',
    turnSentiments: [], maxMoments: 16, ...over,
  };
}

describe('readCallStyle', () => {
  it('validates by the job\'s checklist version: this build\'s has rules, a version without them is failed (TS34)', () => {
    expect(styleRubric(STYLE_RUBRIC_VERSION)).not.toBeNull();
    expect(STYLE_READING_VERSIONS).toContain(STYLE_RUBRIC_VERSION);
    expect(readCallStyle(input({ rubricVersion: 1 })).reading.status).toBe('scored');
    const unknown = readCallStyle(input({ rubricVersion: 99 }));
    expect(unknown.reading).toMatchObject({ status: 'failed', checklist: null, moments: [] });
    expect(unknown.dropped).toEqual({});
  });

  it('a clean reading: the checklist, the derived opening, the moments in catalog order, the measured figures', () => {
    const { reading, dropped } = readCallStyle(input());
    expect(dropped).toEqual({});
    expect(reading.status).toBe('scored');
    expect(reading.detected_language).toBe('hi');
    expect(reading.checklist).toMatchObject({
      greeted: true, gave_name: true, gave_company: true, gave_reason: true, opening_complete: true,
      right_party: true, open_questions: 1, closed_questions: 1, open_question_early: true, acknowledged: true,
      hardship: true, empathy_shown: false, objections_raised: 1, objections_answered: 1,
      language_match: true, commitment_asked: false, next_step_confirmed: true,
    });
    expect(reading.moments.map((m) => [m.facet, m.kind, m.turn_index, m.start_seconds])).toEqual([
      ['opening_complete', 'done', 0, 0],
      ['right_party', 'done', 2, 8],
      ['open_question_early', 'done', 2, 8],
      ['acknowledged', 'done', 4, 20],
      ['empathy_shown', 'missed', 4, 20],
      ['objections_answered', 'done', 4, 20],
      ['language_match', 'done', 2, 8],
      ['commitment_asked', 'missed', 6, 26],
      ['next_step_confirmed', 'done', 6, 26],
    ]);
    expect(reading.measured).toMatchObject({ timing_ok: true, agent_words: expect.any(Number) });
  });

  it('a turn out of range is dropped and counted, and the item reads as not read (TS18)', () => {
    const { reading, dropped } = readCallStyle(input({ raw: raw({ acknowledged: yes(99), commitment_asked: yes(-1) }) }));
    expect(dropped).toEqual({ out_of_range: 2 });
    expect(reading.checklist?.acknowledged).toBeNull();
    expect(reading.checklist?.commitment_asked).toBeNull();
    expect(reading.moments.some((m) => m.facet === 'acknowledged' || m.facet === 'commitment_asked')).toBe(false);
  });

  it('a turn of the wrong speaker is dropped; hardship alone cites the customer', () => {
    const { reading, dropped } = readCallStyle(input({ raw: raw({ right_party: yes(1), hardship: yes(2) }) }));
    expect(dropped).toEqual({ wrong_speaker: 2 });
    expect(reading.checklist?.right_party).toBeNull();
    expect(reading.checklist?.hardship).toBeNull();
    // No hardship read: empathy is not read either (the column's CHECK).
    expect(reading.checklist?.empathy_shown).toBeNull();
  });

  it('GUARD "no hardship" has nothing to cite: an uncited false is stored, never dropped; any turn given with it is ignored', () => {
    // The checklist asks for turn_index null with a false hardship (item 9).
    const uncited = readCallStyle(input({ raw: raw({ hardship: { answer: false, turn_index: null }, empathy_shown: none }) }));
    expect(uncited.dropped).toEqual({});
    expect(uncited.reading.checklist).toMatchObject({ hardship: false, empathy_shown: null });
    // A model following the general "no" rule cites an ASSISTANT turn: still a no, still not a drop.
    const agentTurn = readCallStyle(input({ raw: raw({ hardship: no(2), empathy_shown: none }) }));
    expect(agentTurn.dropped).toEqual({});
    expect(agentTurn.reading.checklist?.hardship).toBe(false);
    // Out of range too: the no's turn is not a citation, so it is not checked.
    expect(readCallStyle(input({ raw: raw({ hardship: no(99), empathy_shown: none }) })).dropped).toEqual({});
    // No hardship moment is ever stored, and empathy is not read without a hardship.
    expect(agentTurn.reading.moments.some((m) => m.facet === 'empathy_shown')).toBe(false);
    // A yes still cites the customer's turn, checked as before.
    expect(readCallStyle(input({ raw: raw({ hardship: { answer: true, turn_index: null } }) })).dropped).toEqual({ uncited: 1 });
  });

  it('"no hardship" on a truncated transcript is not read: the hardship may be in a turn the model was not shown', () => {
    const { reading, dropped } = readCallStyle(input({
      windowStart: 4,
      raw: raw({ acknowledged: yes(0), commitment_asked: no(2), next_step_confirmed: yes(2), language_match: yes(0),
        hardship: { answer: false, turn_index: null }, empathy_shown: none, objections: { raised: 0, answered: 0, turn_index: null } }),
    }));
    expect(dropped).toEqual({});
    expect(reading.checklist?.hardship).toBeNull();
    // A hardship the model was shown is still read.
    expect(readCallStyle(input({ windowStart: 2, raw: raw({ hardship: yes(1), empathy_shown: no(2), acknowledged: yes(2), language_match: yes(0),
      commitment_asked: no(4), next_step_confirmed: yes(4), objections: { raised: 0, answered: 0, turn_index: null } }) })).reading.checklist?.hardship).toBe(true);
  });

  it('a USER turn the transcriber could not place may carry the customer\'s item, never the agent\'s', () => {
    const entries = ENTRIES.map((e, i) => (i === 3 || i === 4 ? { ...e, role: 'unknown' as const } : e));
    const { reading, dropped } = readCallStyle(input({ entries, raw: raw({ hardship: yes(3), acknowledged: yes(4), empathy_shown: no(6), objections: { raised: 0, answered: 0, turn_index: null } }) }));
    expect(reading.checklist?.hardship).toBe(true);
    expect(reading.moments.some((m) => m.facet === 'acknowledged')).toBe(false);
    expect(reading.checklist?.acknowledged).toBeNull();
    expect(dropped).toEqual({ wrong_speaker: 1 });
  });

  it('a yes or no with no turn is dropped as uncited; a null answer is simply not read', () => {
    const { reading, dropped } = readCallStyle(input({ raw: raw({ greeted: { answer: true, turn_index: null }, language_match: none }) }));
    expect(dropped).toEqual({ uncited: 1 });
    expect(reading.checklist?.greeted).toBeNull();
    expect(reading.checklist?.opening_complete).toBeNull();
    expect(reading.checklist?.language_match).toBeNull();
  });

  it('a facet whose part was dropped is not read: one opening item out of range nulls the opening', () => {
    const { reading } = readCallStyle(input({ raw: raw({ gave_company: yes(40) }) }));
    expect(reading.checklist?.opening_complete).toBeNull();
    expect(reading.moments.some((m) => m.facet === 'opening_complete')).toBe(false);
  });

  it('truncated early turns: the opening, right party and the early question are null, and turns count from the window', () => {
    // The model saw entries 4..7 numbered 0..3.
    const { reading, dropped } = readCallStyle(input({
      windowStart: 4,
      raw: raw({ acknowledged: yes(0), commitment_asked: no(2), next_step_confirmed: yes(2), language_match: yes(0), hardship: none,
        objections: { raised: 0, answered: 0, turn_index: null } }),
    }));
    expect(dropped).toEqual({});
    expect(reading.checklist).toMatchObject({
      greeted: null, gave_name: null, gave_company: null, gave_reason: null, opening_complete: null, right_party: null,
      open_question_early: null, open_questions: null, closed_questions: null, acknowledged: true,
    });
    expect(reading.moments.map((m) => [m.facet, m.turn_index])).toEqual([
      ['acknowledged', 4], ['language_match', 4], ['commitment_asked', 6], ['next_step_confirmed', 6],
    ]);
  });

  it('objections: answered over raised nulls both and is counted; none raised stores 0 and no moment', () => {
    const bad = readCallStyle(input({ raw: raw({ objections: { raised: 1, answered: 2, turn_index: 4 } }) }));
    expect(bad.dropped).toEqual({ inconsistent: 1 });
    expect(bad.reading.checklist).toMatchObject({ objections_raised: null, objections_answered: null });
    const zero = readCallStyle(input({ raw: raw({ objections: { raised: 0, answered: 0, turn_index: null } }) }));
    expect(zero.reading.checklist).toMatchObject({ objections_raised: 0, objections_answered: 0 });
    expect(zero.reading.moments.some((m) => m.facet === 'objections_answered')).toBe(false);
    const missed = readCallStyle(input({ raw: raw({ objections: { raised: 2, answered: 1, turn_index: 4 } }) }));
    expect(missed.reading.moments.find((m) => m.facet === 'objections_answered')).toMatchObject({ kind: 'missed', turn_index: 4 });
  });

  it('no speakers: diarisation failed, or one side never spoke', () => {
    expect(readCallStyle(input({ diarizationFailed: true })).reading.status).toBe('no_speakers');
    expect(readCallStyle(input({ entries: ENTRIES.filter((e) => e.role === 'agent') })).reading).toMatchObject({ status: 'no_speakers', moments: [] });
  });

  it('an unusable style part is failed (the analysis still completes)', () => {
    for (const bad of [null, 'yes', [1, 2], undefined]) {
      expect(readCallStyle(input({ raw: bad })).reading).toMatchObject({ status: 'failed', checklist: null, moments: [] });
    }
  });

  it('at most maxMoments, in catalog order', () => {
    expect(readCallStyle(input({ maxMoments: 3 })).reading.moments.map((m) => m.facet)).toEqual(['opening_complete', 'right_party', 'open_question_early']);
    expect(readCallStyle(input({ maxMoments: 99 })).reading.moments).toHaveLength(9);
  });
});

describe('moodShift (§4.2: the customer\'s last third minus their first third)', () => {
  const s = (turn: number, score: number) => ({ turn_index: turn, sentiment: { score } });

  it('the last third\'s mean minus the first third\'s, customer turns only', () => {
    // Customer turns 1, 3, 5, 7: thirds of one turn each.
    expect(moodShift(ENTRIES, [s(0, 1), s(1, -0.6), s(3, 0), s(5, 0.2), s(7, 0.4)], 0)).toBeCloseTo(1.0, 12);
  });

  it('null under three scored customer turns; out-of-range and agent turns ignored', () => {
    expect(moodShift(ENTRIES, [s(1, 0.5), s(3, 0.1), s(99, 1), s(2, 1)], 0)).toBeNull();
  });

  it('counts turns from the window start', () => {
    // The model numbered from entry 4: its 1, 3 are entries 5, 7; with entry 3 via -1 out of range.
    expect(moodShift(ENTRIES, [s(1, -1), s(3, 1), s(-1, 0)], 4)).toBeNull();
  });
});
