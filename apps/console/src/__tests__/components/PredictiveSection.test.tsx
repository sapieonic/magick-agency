import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import type { AgencyCampaignStats, AgencyPredictiveStats } from '../../types/agency-campaign';
import { PredictiveSection } from '../../pages/agency/campaign-detail/insights/PredictiveSection';

/**
 * The Health tab's Predictive dialling panel, as rendered: every figure in its tile, the meter
 * only for a judged day, the pause limit in words, and nothing at all for a power campaign.
 * The copy's edges are `utils/agencyPredictive.test.ts`'s.
 */

function engine(over: Partial<AgencyPredictiveStats> = {}): AgencyPredictiveStats {
  return {
    ratio: 1.6, ceiling: 2, target_abandoned_pct: 2, min_agents: 10, agents_on_campaign: 14, one_to_one_reason: null,
    today: {
      day_started_at: '2026-12-06T18:30:00.000Z', timezone: 'Asia/Kolkata',
      answered: 640, abandoned: 9, abandoned_pct: 1.40625, judged_from_answered: 50,
      no_agent_abandoned: 7, rings_cancelled: 12, pooled_dials: 3800, pooled_bound: 620,
      answer_to_agent_ms: { p50: 420, p90: 1260 },
    },
    ...over,
  };
}

function stats(predictive: AgencyPredictiveStats | null | undefined): Pick<AgencyCampaignStats, 'predictive' | 'abandonment_ceiling_pct' | 'abandonment_rate_24h_pct'> {
  return { predictive, abandonment_ceiling_pct: 3, abandonment_rate_24h_pct: 1.2 };
}

const tile = (id: string) => screen.getByTestId(id);

afterEach(cleanup);

describe('PredictiveSection', () => {
  it('shows nothing for a power campaign, an older server, or before the stats load', () => {
    const { container, rerender } = render(<PredictiveSection stats={stats(null)} campaignStatus="running" />);
    expect(container.innerHTML).toBe('');
    rerender(<PredictiveSection stats={stats(undefined)} campaignStatus="running" />);
    expect(container.innerHTML).toBe('');
    rerender(<PredictiveSection stats={null} campaignStatus="running" />);
    expect(container.innerHTML).toBe('');
  });

  it('a judged day: the ratio, the rate on the target\'s meter, the pause limit in words, every count', () => {
    render(<PredictiveSection stats={stats(engine())} campaignStatus="running" />);
    const panel = screen.getByRole('region', { name: 'Predictive dialling' });
    expect(within(panel).getByText('Now, and today from midnight (Asia/Kolkata)')).toBeTruthy();
    expect(tile('kpi-predictive-ratio').textContent).toContain('1.6');
    const abandoned = tile('kpi-predictive-abandoned');
    expect(abandoned.textContent).toContain('Abandoned today vs 2% target');
    expect(abandoned.textContent).toContain('1.4%');
    // The meter's line is the target, not the pause limit.
    expect(within(abandoned).getByTestId('abandonment-meter-value').textContent).toBe('2%');
    expect(within(abandoned).getByTestId('abandonment-meter-rate')).toBeTruthy();
    // A target, not where it pauses: a neutral marker, no tint past it.
    expect(within(abandoned).getByTestId('abandonment-meter').getAttribute('data-tone')).toBe('target');
    expect(within(abandoned).queryByTestId('abandonment-meter-beyond')).toBeNull();
    expect(within(abandoned).getByTestId('predictive-pause-limit').textContent)
      .toBe('Pause limit 3%, judged over the last 24 hours (now 1.2%), not today.');
    expect(tile('kpi-predictive-no-agent').textContent).toContain('7');
    expect(tile('kpi-predictive-rings-cancelled').textContent).toMatch(/12.*Counted in the campaign’s dials and connect rate\./);
    expect(tile('kpi-predictive-pooled').textContent).toContain('3,800');
    // Plain words for a supervisor: no "brake", no "ring first", the label not repeated by its line.
    expect(tile('kpi-predictive-pooled').textContent).toContain('Calls rung for the team');
    expect(panel.textContent).not.toMatch(/brake|ring first|ring-first/i);
    expect(tile('kpi-predictive-ratio').textContent).toContain('It adjusts itself every 15 seconds.');
    expect(tile('kpi-predictive-wait').textContent).toContain('420 ms');
    expect(tile('kpi-predictive-wait').textContent).toContain('9 in 10 within 1.3 s');
  });

  it('not judged yet: says so, with no meter drawn from a handful of answers', () => {
    const e = engine();
    render(<PredictiveSection stats={stats({ ...e, today: { ...e.today!, answered: 12, abandoned: 1, abandoned_pct: null } })} campaignStatus="running" />);
    const abandoned = tile('kpi-predictive-abandoned');
    expect(abandoned.textContent).toContain('Not judged yet');
    expect(abandoned.textContent).toContain('Not judged until 50 answered calls: 12 so far, 1 abandoned.');
    expect(within(abandoned).queryByTestId('abandonment-meter')).toBeNull();
  });

  it('held by the day over its target: the hold line under the ratio, the rate amber on the meter (not red)', () => {
    const e = engine();
    render(<PredictiveSection stats={stats(engine({
      ratio: 1, hold_reason: 'day_over_target', today: { ...e.today!, abandoned: 16, abandoned_pct: 2.5 },
    }))} campaignStatus="running" />);
    expect(within(tile('kpi-predictive-ratio')).getByTestId('predictive-hold').textContent)
      .toBe('Holding at 1:1: today’s abandoned rate is above the 2% target. It climbs again once the rate is back under.');
    const meter = within(tile('kpi-predictive-abandoned')).getByTestId('abandonment-meter');
    expect(meter.getAttribute('data-tone')).toBe('target');
    expect(within(meter).getByTestId('abandonment-meter-rate').getAttribute('data-over')).toBe('true');
    // Still a target: nothing tinted past it, as the pause limit's meter would be.
    expect(within(meter).queryByTestId('abandonment-meter-beyond')).toBeNull();
  });

  it('a burst: the hold line says so; under the target the meter is not over', () => {
    render(<PredictiveSection stats={stats(engine({ ratio: 0.9 + 0.1, hold_reason: 'burst' }))} campaignStatus="running" />);
    expect(within(tile('kpi-predictive-ratio')).getByTestId('predictive-hold').textContent)
      .toBe('Holding back: more than half of the last minute’s answers found nobody free.');
    expect(within(tile('kpi-predictive-abandoned')).getByTestId('abandonment-meter-rate').getAttribute('data-over')).toBe('false');
  });

  it('nothing held: no hold line', () => {
    render(<PredictiveSection stats={stats(engine({ hold_reason: null }))} campaignStatus="running" />);
    expect(screen.queryByTestId('predictive-hold')).toBeNull();
  });

  it('dialling 1:1: the ratio is 1 with the reason in plain words', () => {
    render(<PredictiveSection stats={stats(engine({ ratio: 1, agents_on_campaign: 6, one_to_one_reason: 'agents_below_minimum' }))} campaignStatus="running" />);
    expect(tile('kpi-predictive-ratio').textContent).toContain('Dialling 1:1: 6 agents on the campaign, predictive needs 10.');
  });
});
