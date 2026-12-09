// The campaign stats' `predictive` block (`agency/predictive/predictive-stats.ts`): what it takes
// from the campaign's columns, the brake and the floor, and when it is null.
import { describe, expect, it, vi } from 'vitest';
vi.mock('@magick-agency/observability', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
  createChildLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
import { judgedFromAnswered, predictiveStats } from '../../../src/agency/predictive/predictive-stats.js';

const campaign = {
  status: 'running', dialling_mode: 'predictive',
  predictive_ceiling: '2.5', predictive_target_abandoned_pct: 1.5, predictive_min_agents: 10,
} as never;
const agentsByState = { available: 2, reserved: 1, on_call: 3, wrapup: 1, break: 4, offline: 6 };
const today = { answered: 0 } as never;

describe('predictiveStats', () => {
  it('is null for a power campaign', () => {
    expect(predictiveStats({
      campaign: { ...(campaign as object), dialling_mode: 'power' } as never, agentsByState, oneToOne: null, ratio: 2, today,
    })).toBeNull();
  });

  it('reads the settings as the brake does (strings included), counts the agents of PD9 and passes the rest', () => {
    expect(predictiveStats({ campaign, agentsByState, oneToOne: 'agents_below_minimum', ratio: 1, today })).toEqual({
      ratio: 1, ceiling: 2.5, target_abandoned_pct: 1.5, min_agents: 10, agents_on_campaign: 7,
      one_to_one_reason: 'agents_below_minimum', hold_reason: null, today,
    });
  });

  it('passes the brake hold while running', () => {
    expect(predictiveStats({ campaign, agentsByState, oneToOne: null, ratio: 1, holdReason: 'day_over_target', today }))
      .toMatchObject({ ratio: 1, one_to_one_reason: null, hold_reason: 'day_over_target' });
  });

  it('has no ratio, no 1:1 reason and no hold while the campaign is not running; today stays', () => {
    const paused = { ...(campaign as object), status: 'paused' } as never;
    expect(predictiveStats({ campaign: paused, agentsByState, oneToOne: 'flag_off', ratio: 1.4, holdReason: 'burst', today }))
      .toMatchObject({ ratio: null, one_to_one_reason: null, hold_reason: null, today });
  });

  it('keeps a failed read of today as null, and a ratio no process leads as null', () => {
    expect(predictiveStats({ campaign, agentsByState: {}, oneToOne: null, ratio: null, today: null }))
      .toMatchObject({ ratio: null, agents_on_campaign: 0, today: null });
  });

  it('judges the day from the brake\'s gate (PD8: 50 answered)', () => {
    expect(judgedFromAnswered(campaign)).toBe(50);
  });
});
