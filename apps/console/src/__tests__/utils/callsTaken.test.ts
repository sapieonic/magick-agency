import { describe, expect, it } from 'vitest';
import {
  CALLS_TAKEN_LABEL,
  callsTaken,
  callsTakenLine,
  connectRateFewOwnDials,
  connectRateRungForTeam,
  FEW_OWN_DIALS_SHORT,
  FEW_OWN_DIALS_WORDS,
  RUNG_FOR_TEAM_SHORT,
  RUNG_FOR_TEAM_WORDS,
} from '../../utils/agency/callsTaken';
import { connectRateCell, rosterFlag } from '../../utils/agencyAgentRoster';
import { contributionConnectRateCell } from '../../utils/agencyCampaignContribution';
import { headlineTrio } from '../../utils/agency/agentReadouts';
import { rowConnectRate } from '../../utils/agencyAgentPerformance';
import { withheldShort, withheldWords } from '../../utils/agency/compare/compareMetrics';
import { agentConnectRateCell, leaderboard } from '../../pages/agency/campaign-detail/insights/AgentsSection';
import { withheldRateCell } from '../../utils/agencyAgentRoster';
import type { AgencyAgentStatsTotals } from '../../types/agency-stats';
import type { AgencyInsightsAgentActivityRow } from '../../types/agency-insights';
import { rosterBenchmark, rosterRow } from '../helpers/roster';

/**
 * Predictive calls an agent TOOK on every per-agent screen (docs/compare-agents.md CP19): never a
 * dial, never a near-100% connect rate; a dash with the reason where no rate can be quoted.
 */

describe('the helpers', () => {
  it('reads a served count, 0 when absent or not a positive number', () => {
    expect(callsTaken({ calls_taken: 12 })).toBe(12);
    expect(callsTaken({})).toBe(0);
    expect(callsTaken(null)).toBe(0);
    expect(callsTaken({ calls_taken: -1 })).toBe(0);
  });

  it('the rate is "rung for the team" only when it cannot be quoted, calls were taken and none dialled for them', () => {
    expect(connectRateRungForTeam(false, { calls_taken: 3 }, 0)).toBe(true);
    expect(connectRateRungForTeam(false, { calls_taken: 3 }, undefined)).toBe(true);
    expect(connectRateRungForTeam(true, { calls_taken: 3 }, 0)).toBe(false);
    expect(connectRateRungForTeam(false, { calls_taken: 0 }, 0)).toBe(false);
    expect(connectRateRungForTeam(false, { calls_taken: 3 }, 2)).toBe(false);
  });

  it('a few dials of their own beside calls taken is "not enough of their own dials"', () => {
    expect(connectRateFewOwnDials(false, { calls_taken: 3 }, 2)).toBe(true);
    expect(connectRateFewOwnDials(false, { calls_taken: 3 }, 0)).toBe(false);
    expect(connectRateFewOwnDials(true, { calls_taken: 3 }, 2)).toBe(false);
    expect(connectRateFewOwnDials(false, { calls_taken: 0 }, 2)).toBe(false);
  });

  it('the line under a dials count', () => {
    expect(callsTakenLine({ calls_taken: 1 })).toBe('+ 1 call taken');
    expect(callsTakenLine({ calls_taken: 1200 })).toBe('+ 1,200 calls taken');
    expect(callsTakenLine({ calls_taken: 0 })).toBeNull();
  });
});

describe('the roster (Analytics by agent)', () => {
  // 300 calls handled, none dialled for her: the connect rate is null and under the dials floor.
  const asha = rosterRow({
    attempts: 0, calls_taken: 300, connected: 300, successes: 60, connect_rate_pct: null, rates_reportable: false,
    success_rate_pct: 20, success_rate_reportable: true,
  });

  it('the connect rate is a dash with the reason, not "Not enough calls" over 0 dials', () => {
    expect(connectRateCell(asha)).toEqual({ kind: 'unmeasured', text: '—', note: RUNG_FOR_TEAM_SHORT, why: RUNG_FOR_TEAM_WORDS });
    // Ten dials of her own under the floor, beside calls taken: too few of HER dials, not a 40% figure
    // and not "rung for the team", which would hide that she dialled.
    expect(connectRateCell(rosterRow({ attempts: 10, calls_taken: 200, connect_rate_pct: 40, rates_reportable: false })))
      .toEqual({ ...withheldRateCell(10, 'dials'), text: FEW_OWN_DIALS_SHORT });
    expect(FEW_OWN_DIALS_SHORT).toBe('Not enough of their own dials');
  });

  it('a power row is unchanged', () => {
    expect(connectRateCell(rosterRow())).toMatchObject({ kind: 'measured', text: '33.8%' });
  });

  it('300 calls taken is not "Too few to rate": she is judged on her conversion rate', () => {
    const band = rosterBenchmark({ success_rate: { p25: 25, median: 30, p75: 35 } });
    expect(rosterFlag(asha, band, true)).toMatchObject({ kind: 'below_band' });
    // Thin when she has too few calls of every kind, said in calls rather than dials.
    const thin = rosterRow({ attempts: 0, calls_taken: 5, connected: 5, connect_rate_pct: null, rates_reportable: false, success_rate_reportable: false });
    expect(rosterFlag(thin, band, true)).toMatchObject({ kind: 'thin' });
    expect(rosterFlag(thin, band, true)!.detail).toMatch(/^Fewer than 20 calls/);
  });

  it('the contribution table\'s cell (grouped by agent) reads the same', () => {
    expect(contributionConnectRateCell({
      key: { agent_user_id: 'a' }, attempts: 0, calls_taken: 40, connected: 40, successes: 4, talk_seconds: 0, wrapup_seconds: 0,
      connect_rate_pct: null, success_rate_pct: 10, aht_seconds: 60, rates_reportable: false, success_rate_reportable: true,
    })).toEqual({ kind: 'unmeasured', text: '—', note: RUNG_FOR_TEAM_SHORT, why: RUNG_FOR_TEAM_WORDS });
    expect(contributionConnectRateCell({
      key: { agent_user_id: 'a' }, attempts: 3, calls_taken: 40, connected: 41, successes: 4, talk_seconds: 0, wrapup_seconds: 0,
      connect_rate_pct: 33.3, success_rate_pct: 10, aht_seconds: 60, rates_reportable: false, success_rate_reportable: true,
    })).toEqual({ ...withheldRateCell(3, 'dials'), text: FEW_OWN_DIALS_SHORT });
  });
});

describe('the agent record (scorecard, My performance)', () => {
  const totals = (over: Partial<AgencyAgentStatsTotals>): AgencyAgentStatsTotals => ({
    attempts: 0, connected: 30, connect_rate_pct: null, successes: 6, success_rate_pct: 20, talk_seconds: 3600, wrapup_seconds: 600,
    aht_seconds: 140, campaigns: 1, occupancy: { shift_seconds: 0, by_state: { offline: 0, available: 0, reserved: 0, on_call: 0, wrapup: 0, break: 0 } },
    ...over,
  });

  it('a dash with the reason, and a fourth figure for the calls taken', () => {
    const figures = headlineTrio(totals({ calls_taken: 30 }));
    expect(figures.map((f) => f.key)).toEqual(['attempts', 'connect_rate', 'connected', 'calls_taken']);
    expect(figures[1]).toMatchObject({ value: '—', known: false, why: RUNG_FOR_TEAM_WORDS });
    expect(figures[3]).toMatchObject({ label: CALLS_TAKEN_LABEL, value: '30' });
  });

  it('agrees with the roster: 2 dials of their own at 100% beside 40 calls taken is not 100%', () => {
    const thin = headlineTrio(totals({ attempts: 2, connect_rate_pct: 100, calls_taken: 40 }));
    expect(thin[1]).toMatchObject({ value: FEW_OWN_DIALS_SHORT, why: FEW_OWN_DIALS_WORDS });
    // The roster's floor (20 dials of their own) reached: the rate is quoted.
    const enough = headlineTrio(totals({ attempts: 20, connect_rate_pct: 45, calls_taken: 40 }));
    expect(enough[1]!.value).toBe('45%');
    expect(enough[1]).not.toHaveProperty('why');
  });

  it('a power agent keeps the three figures and "Not measured yet" for no dials', () => {
    const figures = headlineTrio(totals({ attempts: 0, connected: 0 }));
    expect(figures.map((f) => f.key)).toEqual(['attempts', 'connect_rate', 'connected']);
    expect(figures[1]!.value).toBe('Not measured yet');
  });

  it('the by-campaign row', () => {
    expect(rowConnectRate({ connect_rate_pct: null, rates_reportable: false, calls_taken: 4 })).toBe('— (rung for the team)');
    expect(rowConnectRate({ connect_rate_pct: 50, rates_reportable: false, calls_taken: 4, attempts: 2 })).toBe('— (not enough of their own dials)');
    expect(rowConnectRate({ connect_rate_pct: null, rates_reportable: false })).toBe('—');
    expect(rowConnectRate({ connect_rate_pct: 12, rates_reportable: false })).toBe('Not enough calls');
  });
});

describe('the campaign Agents tab', () => {
  const row = (over: Partial<AgencyInsightsAgentActivityRow>): AgencyInsightsAgentActivityRow => ({
    agent_user_id: 'a', agent_name: 'Asha', online_seconds: 0, state_seconds: { available: 0, on_call: 0, wrapup: 0, break_by_reason: {} },
    dials: 0, calls_taken: 0, connected: 0, conversations: 0, human_connects: 0, successes: 0, talk_seconds: 0, wrapup_seconds: 0,
    wrapup_measured: 0, redials: 0, retries: 0, overrides: 0, ...over,
  });

  it('a dash with the reason for an agent who only took predictive calls, never 100%', () => {
    expect(agentConnectRateCell(row({ calls_taken: 120, connected: 120, conversations: 120 }))).toEqual({ text: '—', note: 'Rung for the team', why: RUNG_FOR_TEAM_WORDS });
  });

  it('a few dials of their own beside calls taken: not enough of their own dials', () => {
    expect(agentConnectRateCell(row({ dials: 3, human_connects: 3, calls_taken: 40, connected: 43, conversations: 43 })))
      .toEqual({ text: '—', note: 'Not enough of their own dials', why: FEW_OWN_DIALS_WORDS });
  });

  it('the no-agent row has no agent\'s rate to quote; a power agent is as before', () => {
    expect(agentConnectRateCell(row({ agent_user_id: null, dials: 30 }))).toEqual({ text: '—' });
    expect(agentConnectRateCell(row({ dials: 40, human_connects: 10 })).text).toBe('25%');
  });
  it('the leaderboard\'s last tie-break counts calls taken with dials', () => {
    const rows = [row({ agent_user_id: 'x', dials: 10 }), row({ agent_user_id: 'y', calls_taken: 40 }), row({ agent_user_id: 'z', dials: 5, calls_taken: 20 })];
    expect(leaderboard(rows).map((r) => r.agent_user_id)).toEqual(['y', 'z', 'x']);
  });
});

describe('Compare agents', () => {
  it('words the withheld reason', () => {
    const info = { ref: { kind: 'builtin', key: 'connect_rate' } } as never;
    expect(withheldWords(info, { value: null, denominator: 0, withheld: 'rung_for_team' })).toBe(RUNG_FOR_TEAM_WORDS);
    expect(withheldShort(info, { value: null, denominator: 0, withheld: 'rung_for_team' })).toBe(RUNG_FOR_TEAM_SHORT);
  });

  it('a few dials of their own beside calls taken: the server sends too_few, read with the dials they had, never rung for the team', () => {
    const info = { ref: { kind: 'builtin', key: 'connect_rate' }, definition: { unit: 'rate', min_denominator: 20 } } as never;
    const value = { value: 5 / 12, denominator: 12, withheld: 'too_few' } as const;
    expect(withheldShort(info, value)).toBe('Too few (12 of 20)');
    expect(withheldShort(info, value)).not.toBe(RUNG_FOR_TEAM_SHORT);
    expect(withheldWords(info, value)).not.toBe(RUNG_FOR_TEAM_WORDS);
  });
});
