import { describe, expect, it } from 'vitest';
import type { DialerTranscriptEntry } from '@magick-agency/contracts/api/agency/webrtc-call';
import { measureTalk } from '../../../src/talking-style/measure';

/** A turn: role, words (as "w w w"), and optional [start, end]. */
const t = (role: DialerTranscriptEntry['role'], words: number, at?: [number, number]): DialerTranscriptEntry => ({
  role,
  content: Array.from({ length: words }, () => 'w').join(' '),
  ...(at ? { start_seconds: at[0], end_seconds: at[1] } : {}),
});

describe('measureTalk (§4.1, TS23)', () => {
  it('shares by seconds sum to one; talk seconds per side', () => {
    const m = measureTalk([t('agent', 30, [0, 10]), t('customer', 5, [10, 12]), t('agent', 20, [12, 20]), t('customer', 25, [20, 30])]);
    expect(m.speakers_ok).toBe(true);
    expect(m.timing_ok).toBe(true);
    expect(m.agent_talk_seconds).toBe(18);
    expect(m.customer_talk_seconds).toBe(12);
    expect(m.talk_share).toBeCloseTo(0.6, 10);
    const customerShare = m.customer_talk_seconds! / (m.agent_talk_seconds! + m.customer_talk_seconds!);
    expect(m.talk_share! + customerShare).toBeCloseTo(1, 12);
    expect([m.agent_words, m.customer_words]).toEqual([50, 30]);
  });

  it('falls back to words when timings are missing, and leaves every timing figure null', () => {
    const m = measureTalk([t('agent', 30), t('customer', 10), t('agent', 30), t('customer', 30)]);
    expect(m.timing_ok).toBe(false);
    expect(m.talk_share).toBeCloseTo(60 / 100, 12);
    expect(m.agent_talk_seconds).toBeNull();
    expect(m.longest_stretch_seconds).toBeNull();
    expect(m.longest_stretch_at).toBeNull();
    expect(m.long_pauses).toBeNull();
    expect(m.pace_wpm).toBeNull();
  });

  it('timing_ok at the 80% line: 4 of 5 timed turns is enough, 7 of 10 is not', () => {
    const five = [t('agent', 5, [0, 2]), t('customer', 5, [2, 4]), t('agent', 5, [4, 6]), t('customer', 5, [6, 8]), t('agent', 5)];
    expect(measureTalk(five).timing_ok).toBe(true);
    const ten = [
      ...Array.from({ length: 7 }, (_, i) => t(i % 2 === 0 ? 'agent' : 'customer', 3, [i * 2, i * 2 + 2])),
      t('agent', 3), t('customer', 3), t('agent', 3),
    ];
    expect(measureTalk(ten).timing_ok).toBe(false);
    // 8 of 10: exactly the line.
    const eight = [...ten.slice(0, 7), t('agent', 3, [14, 16]), t('customer', 3), t('agent', 3)];
    expect(measureTalk(eight).timing_ok).toBe(true);
  });

  it('the longest stretch runs across consecutive agent turns, unknown turns do not break it, a customer turn does', () => {
    const m = measureTalk([
      t('agent', 10, [0, 20]),
      t('unknown', 3, [20, 21]),
      t('agent', 10, [21, 50]),
      t('customer', 5, [50, 55]),
      t('agent', 10, [55, 60]),
      t('customer', 5, [60, 62]),
      t('agent', 10, [62, 100]),
    ]);
    expect(m.longest_stretch_seconds).toBe(50);
    expect(m.longest_stretch_at).toBe(0);
  });

  it('the later of two runs wins only when it is longer', () => {
    const m = measureTalk([t('agent', 5, [0, 30]), t('customer', 5, [30, 31]), t('agent', 5, [40, 70]), t('customer', 5, [70, 72]), t('agent', 5, [80, 111])]);
    expect(m.longest_stretch_seconds).toBe(31);
    expect(m.longest_stretch_at).toBe(80);
  });

  it('a pause of exactly 5 s is not long; just over is', () => {
    const exactly = measureTalk([t('agent', 5, [0, 5]), t('customer', 5, [10, 12]), t('agent', 5, [17.01, 20])]);
    expect(exactly.long_pauses).toBe(1);
    const none = measureTalk([t('agent', 5, [0, 5]), t('customer', 5, [10, 12]), t('agent', 5, [17, 20])]);
    expect(none.long_pauses).toBe(0);
  });

  it('pace: the agent\'s words in timed turns per minute of their timed talk', () => {
    const m = measureTalk([t('agent', 150, [0, 60]), t('customer', 10, [60, 70])]);
    expect(m.pace_wpm).toBeCloseTo(150, 10);
  });

  it('unknown roles are ignored; a transcript of only unknown turns has no speakers', () => {
    const m = measureTalk([t('agent', 10, [0, 10]), t('unknown', 100, [10, 100]), t('customer', 10, [100, 110])]);
    expect(m.talk_share).toBeCloseTo(0.5, 12);
    expect(m.agent_words + m.customer_words).toBe(20);
    expect(measureTalk([t('unknown', 10, [0, 10]), t('unknown', 10, [10, 20])]).speakers_ok).toBe(false);
  });

  it('no speakers: diarisation failed, or one side never spoke (blank turns do not count)', () => {
    const turns = [t('agent', 10, [0, 10]), t('customer', 10, [10, 20])];
    expect(measureTalk(turns, { diarization_failed: true })).toMatchObject({ speakers_ok: false, talk_share: null, agent_words: 0 });
    expect(measureTalk([t('agent', 10, [0, 10]), { role: 'customer', content: '   ', start_seconds: 10, end_seconds: 20 }]).speakers_ok).toBe(false);
    expect(measureTalk([]).speakers_ok).toBe(false);
  });

  it('a malformed timing is untimed, never a negative duration', () => {
    const m = measureTalk([
      t('agent', 10, [0, 10]),
      t('customer', 10, [20, 15]),
      { role: 'agent', content: 'w w', start_seconds: Number.NaN, end_seconds: 30 },
      t('customer', 10, [-3, 2]),
      t('agent', 10, [40, 50]),
    ]);
    expect(m.timing_ok).toBe(false);
    expect(m.agent_talk_seconds).toBeNull();
    expect(m.talk_share).toBeCloseTo(22 / 42, 12);
  });

  it('is pure: the same transcript gives the same figures, and the input is not changed', () => {
    const turns = Object.freeze([t('agent', 10, [0, 10]), t('customer', 10, [10, 20])]);
    expect(measureTalk(turns)).toEqual(measureTalk(turns));
  });
});
