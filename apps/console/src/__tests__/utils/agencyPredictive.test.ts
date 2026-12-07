import { describe, expect, it } from 'vitest';
import type { AgencyPredictiveStats, AgencyPredictiveToday } from '../../types/agency-campaign';
import {
  NO_AGENT_COUNTING,
  RINGS_CANCELLED_COUNTING,
  oneToOneReasonText,
  predictiveCardLine,
  predictivePanelFigures,
  ratioText,
  waitText,
} from '../../utils/agency/predictive';

/**
 * A predictive campaign's engine in words (`utils/agency/predictive.ts`): the 1:1 reasons, Live
 * floor's card line and the Health tab's panel figures. Each edge a supervisor reads is pinned.
 */

function today(over: Partial<AgencyPredictiveToday> = {}): AgencyPredictiveToday {
  return {
    day_started_at: '2026-12-06T18:30:00.000Z', timezone: 'Asia/Kolkata',
    answered: 640, abandoned: 9, abandoned_pct: 1.40625, judged_from_answered: 50,
    no_agent_abandoned: 7, rings_cancelled: 12, pooled_dials: 3800, pooled_bound: 620,
    answer_to_agent_ms: { p50: 420, p90: 1260 },
    ...over,
  };
}

function engine(over: Partial<AgencyPredictiveStats> = {}): AgencyPredictiveStats {
  return {
    ratio: 1.6, ceiling: 2, target_abandoned_pct: 2, min_agents: 10, agents_on_campaign: 14,
    one_to_one_reason: null, today: today(), ...over,
  };
}

const GUARDRAIL = { ceilingPct: 3, rate24hPct: 1.2 };

describe('oneToOneReasonText', () => {
  it('names each reason in plain words, and the agents and minimum when too few are on (PD9, PD10)', () => {
    expect(oneToOneReasonText('flag_off')).toBe('predictive dialling is not turned on for this account');
    expect(oneToOneReasonText('media_workers')).toBe('this service cannot dial predictively yet');
    expect(oneToOneReasonText('carrier_not_capable')).toBe('this campaign’s carrier account cannot stop a call while it rings');
    expect(oneToOneReasonText('agents_below_minimum', { onCampaign: 6, minimum: 10 }))
      .toBe('6 agents on the campaign, predictive needs 10');
    expect(oneToOneReasonText('agents_below_minimum', { onCampaign: 0, minimum: 1 }))
      .toBe('0 agents on the campaign, predictive needs 1');
    expect(oneToOneReasonText('agents_below_minimum')).toBe('fewer agents are on the campaign than its minimum');
    expect(oneToOneReasonText('new_reason' as never)).toBe('predictive dialling cannot run now');
  });
});

describe('ratioText and waitText', () => {
  it('keeps the brake\'s two decimals, and says a wait in ms or seconds', () => {
    expect(ratioText(1.6)).toBe('1.6');
    expect(ratioText(2)).toBe('2');
    expect(ratioText(1.2500001)).toBe('1.25');
    expect(waitText(420)).toBe('420 ms');
    expect(waitText(999.6)).toBe('1 s');
    expect(waitText(1260)).toBe('1.3 s');
    expect(waitText(2000)).toBe('2 s');
  });
});

describe('predictiveCardLine (Live floor)', () => {
  it('is nothing for a power campaign', () => {
    expect(predictiveCardLine(null, null)).toBeNull();
    expect(predictiveCardLine(undefined, null)).toBeNull();
  });

  it('gives the ratio and its ceiling while it rings first; "Predictive" alone when no ratio is known', () => {
    expect(predictiveCardLine(engine(), null)).toBe('Predictive · 1.6 calls per free agent (most 2)');
    expect(predictiveCardLine(engine({ ratio: null }), null)).toBe('Predictive');
  });

  it('says why it dials 1:1, unless the card\'s stall line already does', () => {
    const below = engine({ ratio: 1, agents_on_campaign: 6, one_to_one_reason: 'agents_below_minimum' });
    expect(predictiveCardLine(below, null)).toBe('Predictive, dialling 1:1: 6 agents on the campaign, predictive needs 10');
    expect(predictiveCardLine(below, { code: 'concurrency_saturated', limit: 5, in_use: 5 }))
      .toBe('Predictive, dialling 1:1: 6 agents on the campaign, predictive needs 10');
    expect(predictiveCardLine(below, { code: 'predictive_one_to_one', reason: 'agents_below_minimum', agents_on_campaign: 6, min_agents: 10 }))
      .toBeNull();
  });
});

describe('predictivePanelFigures (Health)', () => {
  it('reads out a judged day: the rate against the target, the pause limit on its own window, every count', () => {
    const f = predictivePanelFigures(engine(), GUARDRAIL, 'running');
    expect(f.ratio).toEqual({ value: '1.6', sub: 'Most 2. It adjusts itself every 15 seconds.', withheld: false });
    expect(f.abandoned).toMatchObject({ value: '1.4%', ratePct: 1.40625, targetPct: 2, withheld: false });
    expect(f.abandoned.sub).toBe('9 of 640 answered calls today.');
    // A different window, said so: never drawn against today's rate.
    expect(f.pauseLimit).toBe('Pause limit 3%, judged over the last 24 hours (now 1.2%), not today.');
    expect(f.noAgent).toEqual({ value: '7', sub: `Answered when no agent was free. ${NO_AGENT_COUNTING}`, withheld: false });
    expect(f.ringsCancelled.value).toBe('12');
    expect(f.ringsCancelled.sub).toContain(RINGS_CANCELLED_COUNTING);
    expect(f.pooledDials.value).toBe('3,800');
    expect(f.wait).toEqual({ value: '420 ms', sub: 'The middle wait. 9 in 10 within 1.3 s, over 620 calls joined to an agent today.', withheld: false });
    expect(f.dayNote).toBe('today from midnight (Asia/Kolkata)');
  });

  it('withholds the rate under 50 answered: "Not judged yet", with the counts so far, and no meter', () => {
    const f = predictivePanelFigures(engine({ today: today({ answered: 12, abandoned: 1, abandoned_pct: null }) }), GUARDRAIL, 'running');
    expect(f.abandoned).toMatchObject({ value: 'Not judged yet', withheld: true, ratePct: undefined });
    expect(f.abandoned.sub).toBe('Not judged until 50 answered calls: 12 so far, 1 abandoned.');
  });

  it('nothing to measure is a dash, never a 0: no wait with no call joined, no 24-hour rate', () => {
    const f = predictivePanelFigures(
      engine({ today: today({ answer_to_agent_ms: null, pooled_bound: 0 }) }),
      { ceilingPct: 3, rate24hPct: null },
      'running',
    );
    expect(f.wait).toMatchObject({ value: '—', withheld: true });
    expect(f.pauseLimit).toBe('Pause limit 3%, judged over the last 24 hours, not today.');
  });

  it('the ratio: 1 with the reason on a 1:1 path, a dash when not known or not running', () => {
    expect(predictivePanelFigures(engine({ ratio: 1, one_to_one_reason: 'media_workers' }), GUARDRAIL, 'running').ratio)
      .toEqual({ value: '1', sub: 'Dialling 1:1: this service cannot dial predictively yet.', withheld: false });
    expect(predictivePanelFigures(engine({ ratio: null }), GUARDRAIL, 'running').ratio)
      .toMatchObject({ value: '—', withheld: true, sub: 'Not known on this server just now. Refresh in a moment.' });
    expect(predictivePanelFigures(engine({ ratio: null }), GUARDRAIL, 'paused').ratio)
      .toMatchObject({ value: '—', withheld: true, sub: 'Not dialling now. Most 2 calls per free agent.' });
  });

  it('today\'s figures not loaded: every one of them says so, the ratio still shown', () => {
    const f = predictivePanelFigures(engine({ today: null }), GUARDRAIL, 'running');
    expect(f.ratio.value).toBe('1.6');
    for (const fig of [f.abandoned, f.noAgent, f.ringsCancelled, f.pooledDials, f.wait]) {
      expect(fig).toMatchObject({ value: '—', withheld: true });
    }
    expect(f.dayNote).toBeNull();
  });
});
