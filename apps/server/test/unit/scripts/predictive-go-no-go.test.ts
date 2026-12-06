import { describe, expect, it } from 'vitest';
import { buildCampaignFigures } from '@magick-agency/domain/predictive/estimates';
import { timingOf, type AttemptRow } from '../../../scripts/predictive-go-no-go.js';

const T0 = 1_765_000_000_000;
const row = (over: Partial<AttemptRow>): AttemptRow => ({
  campaign_id: 'c1', dialed: T0, answered: null, bridged: null, ended: T0 + 30_000, outcome: 'no_answer',
  wrapup_started: null, wrapup_ended: null, wrapup_resolution: null, paced: true, agent: 'u1', ...over,
});

describe('the go/no-go: a campaign\'s dials read as the domain reads them (PD11)', () => {
  it('maps every column to its AttemptTiming field', () => {
    expect(timingOf(row({
      answered: T0 + 1, bridged: T0 + 2, ended: T0 + 3, outcome: 'connected',
      wrapup_started: T0 + 4, wrapup_ended: T0 + 5, wrapup_resolution: 'disposition_submitted', agent: 'u9',
      paced: false,
    }))).toEqual({
      dialedAtMs: T0, answeredAtMs: T0 + 1, bridgedAtMs: T0 + 2, endedAtMs: T0 + 3, outcome: 'connected',
      wrapupStartedAtMs: T0 + 4, wrapupEndedAtMs: T0 + 5, wrapupResolution: 'disposition_submitted', agent: 'u9',
      paced: false,
    });
  });

  it('talk is the agent leg and wrap-up the time it took, through the domain builder', () => {
    const f = buildCampaignFigures([
      row({
        answered: T0 + 12_000, bridged: T0 + 12_500, ended: T0 + 72_500, outcome: 'connected',
        wrapup_started: T0 + 72_500, wrapup_ended: T0 + 92_500, wrapup_resolution: 'disposition_submitted',
      }),
      row({ ended: T0 + 25_000 }),
    ].map(timingOf));
    expect(f.dials).toBe(2);
    expect(f.answerProbability).toBe(0.5);
    expect(f.timeToAnswerSec).toEqual([12]);
    expect(f.noAnswerSec).toEqual([25]);
    expect(f.connected).toEqual([{ talkSec: 60, wrapupSec: 20 }]);
  });
});
