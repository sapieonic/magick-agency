import { describe, expect, it } from 'vitest';
import { withCallsTaken } from '../../../src/agency/insights/activity.js';
import { campaignMayHavePooledDials } from '../../../src/db/repositories/agency/insights-calls-taken.js';

/**
 * The Agents tab's per-agent rows on predictive work (docs/insights.md IN15, CP19): the rollup
 * counts a pooled call the agent took as their dial; the activity read moves it to `calls_taken`.
 */
describe('withCallsTaken', () => {
  const row = { dials: 40, human_connects: 12, redials: 2, connected: 30 };

  it('moves calls taken out of the dials and their people reached out of the rate\'s numerator', () => {
    expect(withCallsTaken(row, { calls_taken: 25, human_connects: 9 }))
      .toEqual({ dials: 15, human_connects: 3, redials: 2, connected: 30, calls_taken: 25 });
  });

  it('no calls taken: the row as the rollup has it, with 0', () => {
    expect(withCallsTaken(row, undefined)).toEqual({ ...row, calls_taken: 0 });
  });

  it('a live count ahead of the rollup never makes a count negative', () => {
    expect(withCallsTaken({ dials: 3, human_connects: 1 }, { calls_taken: 5, human_connects: 4 }))
      .toEqual({ dials: 0, human_connects: 0, calls_taken: 3 });
  });
});

describe('campaignMayHavePooledDials', () => {
  it('a predictive campaign, or dials no agent took in the range', () => {
    expect(campaignMayHavePooledDials({ dialling_mode: 'predictive' }, 0)).toBe(true);
    expect(campaignMayHavePooledDials({ dialling_mode: 'power' }, 3)).toBe(true);
  });

  it('a power campaign whose every dial had an agent never runs the read', () => {
    expect(campaignMayHavePooledDials({ dialling_mode: 'power' }, 0)).toBe(false);
  });
});
