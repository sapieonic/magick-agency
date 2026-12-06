import { describe, expect, it } from 'vitest';
import { figuresFromAttemptRows } from '../../../scripts/predictive-go-no-go.js';

const row = (over: Partial<Parameters<typeof figuresFromAttemptRows>[0][number]>) => ({
  campaign_id: 'c1', to_answer: null, to_end: 30, bridged: false, talk_seconds: null, wrapup_seconds: null, ...over,
});

describe('the go/no-go: figures from a campaign\'s ended dials (PD11)', () => {
  it('answered over dials; time to answer from answered dials; unanswered from the rest', () => {
    const f = figuresFromAttemptRows([
      row({ to_answer: 12, to_end: 80, bridged: true, talk_seconds: 60, wrapup_seconds: 20 }),
      row({ to_answer: 8, to_end: 9, bridged: false }),
      row({ to_end: 25 }),
      row({ to_end: 40 }),
    ], 12, 3600);
    expect(f.dials).toBe(4);
    expect(f.answerProbability).toBe(0.5);
    expect(f.timeToAnswerSec).toEqual([12, 8]);
    expect(f.noAnswerSec).toEqual([25, 40]);
    expect(f).toMatchObject({ agents: 12, periodSec: 3600, talkSec: 60 });
  });

  it('a connected call is a bridged answered call with its talk; a missing wrap-up reads 0', () => {
    const f = figuresFromAttemptRows([
      row({ to_answer: 10, bridged: true, talk_seconds: 45, wrapup_seconds: null }),
      // Answered, bridged, talk not written yet: not a sample of handle time.
      row({ to_answer: 10, bridged: true, talk_seconds: null }),
      // Answered and abandoned: no talk.
      row({ to_answer: 10, bridged: false, talk_seconds: null }),
    ], 1, 60);
    expect(f.connected).toEqual([{ talkSec: 45, wrapupSec: 0 }]);
    expect(f.answerProbability).toBe(1);
  });

  it('no dials: an answer probability of 0, never NaN', () => {
    expect(figuresFromAttemptRows([], 1, 60).answerProbability).toBe(0);
  });
});
