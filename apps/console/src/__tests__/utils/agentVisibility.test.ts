import { describe, it, expect } from 'vitest';
import {
  AGENCY_AGENT_VISIBILITY_DEFAULTS,
  AGENCY_AGENT_VISIBILITY_STRICTEST,
  readAgencyAgentVisibility,
} from '@magick-agency/contracts/agency';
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
  it('reads {} and no setting as the defaults (today\'s behaviour); a missing key is its default', () => {
    for (const raw of [{}, null, undefined]) expect(agentVisibilityFormOf(raw)).toEqual(AGENCY_AGENT_VISIBILITY_DEFAULTS);
    expect(agentVisibilityFormOf({ call_history: 'last_3', outcome_filter_codes: ['a', 'a', 3] }))
      .toEqual({ ...AGENCY_AGENT_VISIBILITY_DEFAULTS, call_history: 'last_3', outcome_filter_codes: ['a'] });
  });

  it('reads a value it does not know as that key\'s strictest choice, as the server does, and a save keeps it (AV16)', () => {
    // Not the default: a save drops a default key and the PATCH replaces the object whole, so an
    // unknown value read as its default would open up what the server's reading hides.
    const unknown = {
      customer_details: { key: 'customer_details', strictest: 'name_only' },
      call_history: { key: 'call_history', strictest: 'off' },
      past_outcomes: { key: 'past_outcomes', strictest: false },
      recordings: { key: 'recordings', strictest: 'off' },
      outcome_filter: { key: 'outcome_filter', strictest: false },
      number_search: { key: 'number_search', strictest: 'off' },
    } as const;
    for (const { key, strictest } of Object.values(unknown)) {
      const form = agentVisibilityFormOf({ [key]: 'some_new_choice' });
      expect(form).toEqual({ ...AGENCY_AGENT_VISIBILITY_DEFAULTS, [key]: strictest });
      expect(form).toEqual(readAgencyAgentVisibility({ [key]: 'some_new_choice' }));
      expect(form[key]).toBe(AGENCY_AGENT_VISIBILITY_STRICTEST[key]);
      const sent = AGENCY_AGENT_VISIBILITY_DEFAULTS[key] === strictest ? {} : { [key]: strictest };
      expect(agentVisibilityPayload(form)).toEqual(sent);
    }
    // The four whose strictest is not their default: the save names it.
    expect(agentVisibilityPayload(agentVisibilityFormOf({ customer_details: 'x', call_history: 'x', past_outcomes: 'x', number_search: 'x' })))
      .toEqual({ customer_details: 'name_only', call_history: 'off', past_outcomes: false, number_search: 'off' });
    for (const raw of [[], 'x', 3]) expect(agentVisibilityFormOf(raw)).toEqual(AGENCY_AGENT_VISIBILITY_STRICTEST);
  });

  it('reads an unknown phone_display, null included, as masked, so a save cannot unmask (AV16)', () => {
    for (const phone_display of ['some_new_choice', null]) {
      const saved = stationSettingsOf({ id: 'c', phone_display } as unknown as AgencyCampaign);
      expect(saved.phoneDisplay).toBe('masked');
      expect(stationChanges(saved, saved)).toEqual([]);
      expect(stationPayload(saved, { ...saved, phoneDisplay: 'masked' }, {})).toEqual({});
    }
    expect(stationSettingsOf({ id: 'c' } as unknown as AgencyCampaign).phoneDisplay).toBe('full');
    expect(stationSettingsOf({ id: 'c', phone_display: 'masked' } as unknown as AgencyCampaign).phoneDisplay).toBe('masked');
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
