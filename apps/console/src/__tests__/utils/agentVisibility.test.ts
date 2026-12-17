import { describe, it, expect } from 'vitest';
import { AGENCY_AGENT_VISIBILITY_DEFAULTS } from '@magick-agency/contracts/agency';
import {
  agentVisibilityFormOf,
  agentVisibilityPayload,
  outcomeFilterError,
  recordingOffNote,
  sameAgentVisibility,
} from '../../utils/agency/agentVisibility';
import { lastCallRows, PRIOR_CALL_TYPE_WORDS } from '../../utils/agency/stationCustomer';
import { phoneForDisplay } from '../../utils/agency/stationFormat';
import { stationChanges, stationPayload, stationSettingsOf } from '../../utils/agency/stationSettings';
import type { AgencyCampaign } from '../../types/agency-campaign';

/** What agents can see (AV): the Settings form, what a save sends, and how the station shows what the server sends. */

describe('the form', () => {
  it('reads {} and anything malformed as the defaults (today\'s behaviour)', () => {
    for (const raw of [{}, null, undefined, [], 'x']) expect(agentVisibilityFormOf(raw)).toEqual(AGENCY_AGENT_VISIBILITY_DEFAULTS);
    expect(agentVisibilityFormOf({ recordings: 'mine', call_history: 'last_3', outcome_filter_codes: ['a', 'a', 3] }))
      .toEqual({ ...AGENCY_AGENT_VISIBILITY_DEFAULTS, call_history: 'last_3', outcome_filter_codes: ['a'] });
  });

  it('a save sends only the choices off their default; the codes only with the filter on', () => {
    expect(agentVisibilityPayload(agentVisibilityFormOf({}))).toEqual({});
    const form = { ...agentVisibilityFormOf({}), recordings: 'all' as const, number_search: 'off' as const, outcome_filter_codes: ['ptp'] };
    expect(agentVisibilityPayload(form)).toEqual({ recordings: 'all', number_search: 'off' });
    expect(agentVisibilityPayload({ ...form, outcome_filter: true })).toEqual({ recordings: 'all', number_search: 'off', outcome_filter: true, outcome_filter_codes: ['ptp'] });
    expect(sameAgentVisibility(form, { ...form, outcome_filter_codes: [] })).toBe(true);
  });

  it('notes why nothing can be played, and asks for an outcome when the filter has none', () => {
    expect(recordingOffNote({ campaignRecords: true, accountAllows: true })).toBeNull();
    expect(recordingOffNote({ campaignRecords: false, accountAllows: true })).toMatch(/does not record/);
    expect(recordingOffNote({ campaignRecords: true, accountAllows: false })).toMatch(/turned off for this account/);
    expect(outcomeFilterError({ ...agentVisibilityFormOf({}), outcome_filter: true })).toMatch(/at least one outcome/);
    expect(outcomeFilterError({ ...agentVisibilityFormOf({}), outcome_filter: true, outcome_filter_codes: ['x'] })).toBeNull();
  });

  it('is part of the station\'s settings: a change is counted and sent as agent_visibility', () => {
    const campaign = { id: 'c', agent_visibility: { recordings: 'own' } } as unknown as AgencyCampaign;
    const saved = stationSettingsOf(campaign);
    expect(saved.agentVisibility!.recordings).toBe('own');
    expect(stationChanges(saved, saved)).toEqual([]);
    const now = { ...saved, agentVisibility: { ...saved.agentVisibility!, customer_details: 'card_facts' as const } };
    expect(stationChanges(saved, now)).toEqual(['agentVisibility']);
    expect(stationPayload(saved, now, {})).toEqual({ agent_visibility: { customer_details: 'card_facts', recordings: 'own' } });
  });
});

describe('what the station shows of what the server sends', () => {
  const base = {
    attempt_number: 1, outcome: 'connected' as const, disposition_code: null, notes: null, ended_at: '2026-12-10T09:30:00.000Z',
    campaign_id: 'camp', campaign_name: 'C', dialed_at: '2026-12-10T09:28:00.000Z',
  };

  it('a number the server already masked is shown as it came, never masked again', () => {
    expect(phoneForDisplay('98••• ••210', 'masked')).toBe('98••• ••210');
    expect(phoneForDisplay('98••• ••210', 'full')).toBe('98••• ••210');
  });

  it('Last calls: every row the server sent (it decides the count), each with time, type and who', () => {
    const prior = [
      { ...base, attempt_id: 'a1', call_type: 'dialler' as const, agent_name: 'Ravi', by_me: false, can_play: true },
      { ...base, attempt_id: 'a2', call_type: 'dialler' as const, agent_name: 'Meera', by_me: true, can_play: false },
      { ...base, attempt_id: 'a3' }, { ...base, attempt_id: 'a4' },
    ];
    const rows = lastCallRows({ campaign_id: 'camp', prior_attempts: prior }, [], Number.POSITIVE_INFINITY);
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatchObject({ type: PRIOR_CALL_TYPE_WORDS['dialler'], who: 'Ravi', play: { callType: 'dialler', callId: 'a1' } });
    expect(rows[0]!.time).toMatch(/^\d{1,2}:\d{2} (AM|PM)$/);
    expect(rows[1]).toMatchObject({ who: 'You' });
    expect(rows[1]).not.toHaveProperty('play');
    // A row from an older server keeps today's shape.
    expect(rows[2]).not.toHaveProperty('who');
    expect(rows[2]).not.toHaveProperty('play');
  });
});
