// What agents can see (docs/decisions.md AV): the one resolver, every setting and every default,
// and the write's rule.
import { describe, expect, it } from 'vitest';
import { AGENCY_AGENT_VISIBILITY_DEFAULTS } from '@magick-agency/contracts/agency';
import {
  agentVisibilityIssues,
  allowedOutcomeCodes,
  callHistoryLimit,
  DEFAULT_AGENT_VISIBILITY_POLICY,
  mayPlayRecording,
  maySeeOutcomeOf,
  numberSearchAllows,
  readAgentVisibility,
  resolveAgentVisibility,
} from '../../../src/agency/visibility/policy.js';

describe('readAgentVisibility', () => {
  it('reads {} (every campaign before 0104) as today\'s behaviour, key by key', () => {
    expect(readAgentVisibility({})).toEqual({
      customer_details: 'all',
      call_history: 'full',
      past_outcomes: true,
      recordings: 'off',
      outcome_filter: false,
      outcome_filter_codes: [],
      number_search: 'account',
    });
    expect(readAgentVisibility({})).toEqual(AGENCY_AGENT_VISIBILITY_DEFAULTS);
  });

  it('reads null, an array and a scalar as the defaults', () => {
    for (const raw of [null, undefined, [], 'all', 3]) expect(readAgentVisibility(raw)).toEqual(AGENCY_AGENT_VISIBILITY_DEFAULTS);
  });

  it('keeps every known choice and reads an unknown value as its default', () => {
    expect(readAgentVisibility({
      customer_details: 'name_only', call_history: 'off', past_outcomes: false, recordings: 'all',
      outcome_filter: true, outcome_filter_codes: ['PTP', 'PTP', '', 4], number_search: 'off',
    })).toEqual({
      customer_details: 'name_only', call_history: 'off', past_outcomes: false, recordings: 'all',
      outcome_filter: true, outcome_filter_codes: ['PTP'], number_search: 'off',
    });
    expect(readAgentVisibility({ customer_details: 'some', call_history: 5, past_outcomes: 'no', recordings: 'mine', number_search: 'all' }))
      .toEqual(AGENCY_AGENT_VISIBILITY_DEFAULTS);
  });
});

describe('resolveAgentVisibility', () => {
  const campaign = (patch: Record<string, unknown> = {}) => ({ agent_visibility: {}, phone_display: 'full', record_calls: true, ...patch });

  it('a campaign with nothing set is today\'s behaviour, number in full', () => {
    expect(resolveAgentVisibility(campaign())).toEqual({
      customerDetails: 'all', phone: 'full', callHistory: 'full', pastOutcomes: true,
      recordings: 'off', recordingsChosen: 'off', outcomeFilter: { enabled: false, codes: [] }, numberSearch: 'account',
    });
  });

  it('no campaign is the defaults', () => {
    expect(resolveAgentVisibility(null)).toEqual(DEFAULT_AGENT_VISIBILITY_POLICY);
    expect(DEFAULT_AGENT_VISIBILITY_POLICY.phone).toBe('full');
  });

  it('reads the number from phone_display (AS9): masked, full, and anything else as full', () => {
    expect(resolveAgentVisibility(campaign({ phone_display: 'masked' })).phone).toBe('masked');
    expect(resolveAgentVisibility(campaign({ phone_display: 'blurred' })).phone).toBe('full');
  });

  it('recordings are off on a campaign that does not record, whatever was chosen', () => {
    const on = resolveAgentVisibility(campaign({ agent_visibility: { recordings: 'all' } }));
    expect(on.recordings).toBe('all');
    const off = resolveAgentVisibility(campaign({ agent_visibility: { recordings: 'all' }, record_calls: false }));
    expect(off.recordings).toBe('off');
    expect(off.recordingsChosen).toBe('all');
  });

  it('carries every other setting through', () => {
    const p = resolveAgentVisibility(campaign({
      agent_visibility: { customer_details: 'card_facts', call_history: 'last_3', past_outcomes: false, outcome_filter: true, outcome_filter_codes: ['A'], number_search: 'campaign' },
    }));
    expect(p).toMatchObject({ customerDetails: 'card_facts', callHistory: 'last_3', pastOutcomes: false, outcomeFilter: { enabled: true, codes: ['A'] }, numberSearch: 'campaign' });
  });
});

describe('the rules each reader applies', () => {
  it('call history: off 0, last 3, full unbounded (the read\'s own cap)', () => {
    expect(callHistoryLimit({ callHistory: 'off' })).toBe(0);
    expect(callHistoryLimit({ callHistory: 'last_3' })).toBe(3);
    expect(callHistoryLimit({ callHistory: 'full' })).toBe(Number.POSITIVE_INFINITY);
  });

  it('past outcomes: the agent\'s own call always; another\'s only when on', () => {
    expect(maySeeOutcomeOf({ pastOutcomes: false }, true)).toBe(true);
    expect(maySeeOutcomeOf({ pastOutcomes: false }, false)).toBe(false);
    expect(maySeeOutcomeOf({ pastOutcomes: true }, false)).toBe(true);
  });

  it('recordings: off none; own only the agent\'s; all the agent\'s and, staffed, every call of the campaign', () => {
    for (const byMe of [true, false]) for (const staffed of [true, false]) {
      expect(mayPlayRecording({ recordings: 'off' }, { byMe, staffed })).toBe(false);
      expect(mayPlayRecording({ recordings: 'own' }, { byMe, staffed })).toBe(byMe);
      expect(mayPlayRecording({ recordings: 'all' }, { byMe, staffed })).toBe(byMe || staffed);
    }
  });

  it('search a number: off never, campaign only staffed, account always', () => {
    expect(numberSearchAllows({ numberSearch: 'off' }, true)).toBe(false);
    expect(numberSearchAllows({ numberSearch: 'campaign' }, true)).toBe(true);
    expect(numberSearchAllows({ numberSearch: 'campaign' }, false)).toBe(false);
    expect(numberSearchAllows({ numberSearch: 'account' }, false)).toBe(true);
  });

  it('outcome filter: the allowed codes the catalog still has, in its order; none when off', () => {
    const catalog = [{ code: 'PTP' }, { code: 'RTP' }, { code: 'CB' }];
    expect(allowedOutcomeCodes({ pastOutcomes: true, outcomeFilter: { enabled: true, codes: ['CB', 'PTP', 'GONE'] } }, catalog)).toEqual(['PTP', 'CB']);
    expect(allowedOutcomeCodes({ pastOutcomes: true, outcomeFilter: { enabled: false, codes: ['CB'] } }, catalog)).toEqual([]);
    expect(allowedOutcomeCodes({ pastOutcomes: true, outcomeFilter: { enabled: true, codes: ['CB'] } }, null)).toEqual([]);
    // AV8: not offered with other agents' outcomes hidden (a latest outcome may be another agent's).
    expect(allowedOutcomeCodes({ pastOutcomes: false, outcomeFilter: { enabled: true, codes: ['CB'] } }, catalog)).toEqual([]);
  });
});

describe('agentVisibilityIssues (the write)', () => {
  it('passes a body without it, {} and every valid choice', () => {
    expect(agentVisibilityIssues({})).toEqual([]);
    expect(agentVisibilityIssues({ agent_visibility: {} })).toEqual([]);
    expect(agentVisibilityIssues({
      agent_visibility: {
        customer_details: 'name_only', call_history: 'last_3', past_outcomes: false, recordings: 'own',
        outcome_filter: true, outcome_filter_codes: ['PTP'], number_search: 'campaign',
      },
    })).toEqual([]);
  });

  it('refuses a non-object, an unknown key and every bad value, each keyed by its path', () => {
    expect(agentVisibilityIssues({ agent_visibility: null })).toEqual([{ field: 'agent_visibility', message: expect.any(String) }]);
    expect(agentVisibilityIssues({ agent_visibility: [] })[0]!.field).toBe('agent_visibility');
    const fields = agentVisibilityIssues({
      agent_visibility: {
        colour: 'red', customer_details: 'some', call_history: 'last_5', past_outcomes: 'yes', recordings: 'mine',
        outcome_filter: 1, outcome_filter_codes: 'PTP', number_search: 'everyone',
      },
    }).map((i) => i.field);
    expect(fields.sort()).toEqual([
      'agent_visibility.call_history', 'agent_visibility.colour', 'agent_visibility.customer_details',
      'agent_visibility.number_search', 'agent_visibility.outcome_filter', 'agent_visibility.outcome_filter_codes',
      'agent_visibility.past_outcomes', 'agent_visibility.recordings',
    ]);
  });

  it('refuses outcome codes that are blank, repeated or too many', () => {
    const issue = (codes: unknown) => agentVisibilityIssues({ agent_visibility: { outcome_filter_codes: codes } });
    expect(issue(['']).length).toBe(1);
    expect(issue(['A', 'A'])[0]!.message).toMatch(/only once/);
    expect(issue(Array.from({ length: 51 }, (_, i) => `C${i}`))[0]!.message).toMatch(/at most 50/);
    expect(issue(Array.from({ length: 50 }, (_, i) => `C${i}`))).toEqual([]);
  });
});
