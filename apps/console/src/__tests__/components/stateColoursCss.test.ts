import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * One state, one colour, on every screen (AS1, LF42), and a chart's legend in its bars' colour.
 *
 * Live floor is where a supervisor learns the floor's colours: a chip's dot per state. The
 * campaign's Agents tab (its bar, legend and row dots), the occupancy bar on an agent's
 * performance, Insights' "Now" column and the handled-call cost's talk and wrap-up split each
 * draw the same states, and each drew its own map (on a call in the accent fill on one, the live
 * colour on another, wrap-up amber here and sky blue there). happy-dom applies no stylesheet, so
 * this reads the sheets: each state's mark takes the token Live floor's chip dot takes.
 *
 * A bar is a fill: in Newsprint dark the accent's text colour (`--accent`) and its fill
 * (`--accent-fill`) are two blues, so a bar in one beside a swatch in the other read as two series.
 */

const SHEETS = {
  liveFloor: '../../pages/agency/live-floor/LiveFloor.module.css',
  agentFloor: '../../components/agency/AgentFloor.module.css',
  occupancy: '../../components/agency/AgentPerformancePanel.module.css',
  insights: '../../pages/agency/campaign-detail/insights/Insights.module.css',
  campaignPerformance: '../../components/agency/CampaignPerformance.module.css',
  bucketChart: '../../components/agency/AgentBucketChart.module.css',
  team: '../../components/agency/team/Team.module.css',
} as const;

/** `selector → { property → value }` for every top-level rule (comments out, `@` blocks skipped). */
function rules(sheet: keyof typeof SHEETS): Map<string, Map<string, string>> {
  const css = readFileSync(resolve(__dirname, SHEETS[sheet]), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const out = new Map<string, Map<string, string>>();
  let i = 0;
  while (i < css.length) {
    const open = css.indexOf('{', i);
    if (open < 0) break;
    const head = css.slice(i, open).trim();
    let depth = 0;
    let close = open;
    for (; close < css.length; close++) {
      if (css[close] === '{') depth++;
      else if (css[close] === '}' && --depth === 0) break;
    }
    if (!head.startsWith('@')) {
      const decls = new Map<string, string>();
      for (const d of css.slice(open + 1, close).split(';')) {
        const at = d.indexOf(':');
        if (at > 0) decls.set(d.slice(0, at).trim(), d.slice(at + 1).trim().replace(/\s+/g, ' '));
      }
      for (const sel of head.split(',')) {
        const key = sel.trim().replace(/\s+/g, ' ');
        out.set(key, new Map([...(out.get(key) ?? []), ...decls]));
      }
    }
    i = close + 1;
  }
  return out;
}

function value(sheet: keyof typeof SHEETS, selector: string, prop: 'background' | 'fill'): string | undefined {
  return rules(sheet).get(selector)?.get(prop);
}

/** Live floor's chip dot per state, the reference every other screen follows. */
function liveFloorDot(state: string): string | undefined {
  return value('liveFloor', `.chip[data-state='${state}'] > i`, 'background');
}

/** The floor's wire states, with the name Live floor's chips give each (`reserved` is Call coming). */
const STATES: ReadonlyArray<{ wire: string; liveFloor: string }> = [
  { wire: 'on_call', liveFloor: 'on_call' },
  { wire: 'reserved', liveFloor: 'coming' },
  { wire: 'available', liveFloor: 'available' },
  { wire: 'wrapup', liveFloor: 'wrapup' },
  { wire: 'break', liveFloor: 'break' },
  { wire: 'offline', liveFloor: 'offline' },
];

describe('a state is one colour on every screen (AS1, LF42)', () => {
  it('Live floor gives each state a token of its own', () => {
    const dots = STATES.map((s) => liveFloorDot(s.liveFloor));
    for (const d of dots) expect(d).toMatch(/^var\(--[a-z0-9-]+\)$/);
    expect(new Set(dots).size).toBe(STATES.length);
  });

  it.each(STATES)('$wire: the Agents tab, the occupancy bar and Insights take Live floor’s colour', ({ wire, liveFloor }) => {
    const want = liveFloorDot(liveFloor);
    expect({
      agentsBand: value('agentFloor', `.stateBand[data-state='${wire}']`, 'background'),
      agentsSwatch: value('agentFloor', `.swatch[data-state='${wire}']`, 'background'),
      agentsDot: value('agentFloor', `.stateDot[data-state='${wire}']`, 'background'),
      occupancyBar: value('occupancy', `.barSegment[data-state='${wire}']`, 'background'),
      occupancyDot: value('occupancy', `.occupancyDot[data-state='${wire}']`, 'background'),
      insightsNow: value('insights', `.stateDot[data-state='${wire}']`, 'background'),
    }).toEqual({
      agentsBand: want,
      agentsSwatch: want,
      agentsDot: want,
      occupancyBar: want,
      occupancyDot: want,
      insightsNow: want,
    });
  });

  it('the handled-call cost draws talk as on a call and wrap-up as choosing an outcome', () => {
    expect(value('campaignPerformance', '.segTalk', 'background')).toBe(liveFloorDot('on_call'));
    expect(value('campaignPerformance', '.segWrapup', 'background')).toBe(liveFloorDot('wrapup'));
  });
});

describe('a chart’s bars and its legend are one colour, the accent fill', () => {
  it('Insights: the bars and their swatch', () => {
    expect(value('insights', '.bar', 'fill')).toBe('var(--accent-fill)');
    expect(value('insights', '.swatchBar', 'background')).toBe('var(--accent-fill)');
  });

  it('the agent’s calls by hour: the attempts bars and their swatch', () => {
    expect(value('bucketChart', '.attempts', 'fill')).toBe('var(--accent-fill)');
    expect(value('bucketChart', '.swatchAttempts', 'background')).toBe('var(--accent-fill)');
  });

  it('Team performance: the per-day columns, as its other bars', () => {
    expect(value('team', '.column', 'fill')).toBe('var(--accent-fill)');
    expect(value('team', '.outcomeBar', 'background')).toBe('var(--accent-fill)');
    expect(value('team', '.inlineFill', 'background')).toBe('var(--accent-fill)');
  });
});
