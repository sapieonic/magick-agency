import { describe, expect, it } from 'vitest';
import { AGENCY_PREDICTIVE_REFUSAL_CODES } from '@magick-agency/contracts/agency';
import {
  DEFAULT_DIALLING_CONFIG,
  diallingFindings,
  diallingFromCampaign,
  diallingModeLocked,
  diallingModeLockedLine,
  diallingPayload,
  abandonClipPlacement,
  carrierRecordsCalls,
  machineDetectionOffered,
  machineSwitchShown,
  predictiveRefusalFields,
  predictiveUnavailable,
  predictiveUnavailableLine,
  teamSizeNote,
  toPower,
} from '../../utils/agency/dialling';
import {
  buildConfigPayload,
  configFromCampaign,
  emptyCampaignConfig,
  fieldErrorsFromResponse,
  validateConfig,
} from '../../utils/agencyCampaignConfigForm';
import { setupStepOfField } from '../../utils/campaignSetup/setupSteps';

/** An `ApiError`-shaped refusal, as `apiFetch` throws it. */
function refusal(code: string, status = 409, details: Record<string, unknown> = { dialling_mode: 'predictive' }) {
  return Object.assign(new Error('refused'), { statusCode: status, details: { error: 'Conflict', code, message: 'm', details } });
}

describe('the dialling settings on the form', () => {
  it('reads a campaign, each absent field at its column default (Power)', () => {
    expect(diallingFromCampaign({})).toEqual(DEFAULT_DIALLING_CONFIG);
    expect(DEFAULT_DIALLING_CONFIG).toEqual({
      mode: 'power', ceiling: 2, targetPct: 2, minAgents: 10, noAgentAction: 'static_audio', machineDetection: false,
    });
    expect(configFromCampaign({
      id: 'c', dialling_mode: 'predictive', predictive_ceiling: 1.5, predictive_target_abandoned_pct: 1, predictive_min_agents: 4,
      no_agent_action: 'static_audio', machine_detection: true,
    } as never).dialling).toEqual({
      mode: 'predictive', ceiling: 1.5, targetPct: 1, minAgents: 4, noAgentAction: 'static_audio', machineDetection: true,
    });
  });

  it('sends nothing with the flag off, the settings without the mode while it is locked, everything otherwise', () => {
    const state = { ...DEFAULT_DIALLING_CONFIG, mode: 'predictive' as const };
    expect(diallingPayload(state, 'none')).toEqual({});
    expect(diallingPayload(state, 'settings_only')).toEqual({
      predictive_ceiling: 2, predictive_target_abandoned_pct: 2, predictive_min_agents: 10, no_agent_action: 'static_audio', machine_detection: false,
    });
    expect(diallingPayload(state, 'all')).toMatchObject({ dialling_mode: 'predictive' });
    // The save: nothing predictive unless asked for.
    const payload = buildConfigPayload({ ...emptyCampaignConfig(), dialling: state });
    expect(Object.keys(payload).filter((k) => k.startsWith('predictive') || k === 'dialling_mode' || k === 'machine_detection')).toEqual([]);
  });

  it('never sends a hidden predictive number that would be refused; the answering-machine check always', () => {
    const power = { ...DEFAULT_DIALLING_CONFIG, ceiling: Number.NaN, machineDetection: false };
    expect(diallingPayload(power, 'all')).toEqual({ dialling_mode: 'power', no_agent_action: 'static_audio', machine_detection: false });
    expect(diallingPayload(power, 'settings_only')).toEqual({ no_agent_action: 'static_audio', machine_detection: false });
    // Within bounds (a template's), they ride along on Power, the target judged against no pause limit.
    expect(diallingPayload({ ...DEFAULT_DIALLING_CONFIG, minAgents: 6, targetPct: 5 }, 'all')).toMatchObject({
      predictive_ceiling: 2, predictive_target_abandoned_pct: 5, predictive_min_agents: 6,
    });
  });

  it('turns the answering-machine check off with Power, and sends it off', () => {
    const on = { ...DEFAULT_DIALLING_CONFIG, mode: 'predictive' as const, machineDetection: true };
    expect(toPower(on)).toEqual({ ...on, mode: 'power', machineDetection: false });
    expect(buildConfigPayload({ ...emptyCampaignConfig(), dialling: toPower(on) }, 'none', { dialling: 'all' }).machine_detection).toBe(false);
    // The flag off: nothing about it is sent at all.
    expect(buildConfigPayload({ ...emptyCampaignConfig(), dialling: on }, 'none', { dialling: 'none' })).not.toHaveProperty('machine_detection');
  });

  it('shows the answering-machine switch under Predictive where offered, and wherever it is on', () => {
    const power = DEFAULT_DIALLING_CONFIG;
    const predictive = { ...DEFAULT_DIALLING_CONFIG, mode: 'predictive' as const };
    expect(machineSwitchShown(predictive, true)).toBe(true);
    expect(machineSwitchShown(predictive, false)).toBe(false);
    expect(machineSwitchShown(power, true)).toBe(false);
    expect(machineSwitchShown({ ...power, machineDetection: true }, false)).toBe(true);
    expect(machineSwitchShown({ ...predictive, machineDetection: true }, false)).toBe(true);
  });

  it('sends a changed message whatever the flag (CS39), and an unchanged one never', () => {
    const config = { ...emptyCampaignConfig(), abandonClipId: 'clip-1', abandonClipStoredId: null };
    expect(buildConfigPayload(config, 'none', { dialling: 'none' }).abandon_announcement_id).toBe('clip-1');
    expect(buildConfigPayload(config, 'none', { dialling: 'all' }).abandon_announcement_id).toBe('clip-1');
    expect(buildConfigPayload({ ...config, abandonClipStoredId: 'clip-1' }, 'none')).not.toHaveProperty('abandon_announcement_id');
    expect(buildConfigPayload({ ...config, abandonClipId: null, abandonClipStoredId: 'clip-1' }, 'none').abandon_announcement_id).toBeNull();
  });

  it('places the message under Predictive only for a predictive campaign with the flag on', () => {
    expect(abandonClipPlacement({ predictiveEnabled: true, mode: 'predictive' })).toBe('predictive');
    expect(abandonClipPlacement({ predictiveEnabled: true, mode: 'power' })).toBe('advanced');
    expect(abandonClipPlacement({ predictiveEnabled: false, mode: 'predictive' })).toBe('advanced');
  });

  it('sends the shared list with Predictive where contact assignment is off and hidden', () => {
    const config = { ...emptyCampaignConfig(), dialling: { ...DEFAULT_DIALLING_CONFIG, mode: 'predictive' as const } };
    expect(buildConfigPayload(config, 'none', { dialling: 'all' }).assignment_mode).toBe('pool');
    expect(buildConfigPayload(config, 'none', { dialling: 'none' }).assignment_mode).toBeUndefined();
    expect(buildConfigPayload({ ...config, dialling: DEFAULT_DIALLING_CONFIG }, 'none', { dialling: 'all' }).assignment_mode).toBeUndefined();
  });
});

describe('when the mode may change', () => {
  it('only as a draft or paused', () => {
    expect(diallingModeLocked('draft')).toBe(false);
    expect(diallingModeLocked('paused')).toBe(false);
    for (const status of ['running', 'stopping', 'completed', 'archived']) expect(diallingModeLocked(status)).toBe(true);
    expect(diallingModeLocked(undefined)).toBe(false);
  });

  it('says to pause a running campaign, and why otherwise', () => {
    expect(diallingModeLockedLine('running')).toBe('Pause the campaign to change how it dials.');
    expect(diallingModeLockedLine('stopping')).toBe('Pause the campaign to change how it dials.');
    expect(diallingModeLockedLine('completed')).toBe('How a campaign dials can change only while it is a draft or paused.');
  });
});

describe('why Predictive cannot be chosen', () => {
  const capable = { supports_predictive: true, supports_machine_detection: false, supports_recording: true };
  it('the carrier first, then media workers; nothing on a carrier not read yet', () => {
    expect(predictiveUnavailable({ carrier: capable, mediaWorkers: false })).toBeNull();
    expect(predictiveUnavailable({ carrier: { ...capable, supports_predictive: false }, mediaWorkers: true })).toBe('carrier');
    expect(predictiveUnavailable({ carrier: capable, mediaWorkers: true })).toBe('media_workers');
    expect(predictiveUnavailable({ carrier: null, mediaWorkers: false })).toBeNull();
  });

  it('says a carrier chosen in this edit will be refused, and 1:1 otherwise', () => {
    expect(predictiveUnavailableLine('carrier', true)).toBe(
      'This campaign’s carrier account cannot stop a call while it rings. A save with Predictive will be refused: choose Power, or another carrier account on Name & number.',
    );
    expect(predictiveUnavailableLine('carrier', false)).toBe(
      'This campaign’s carrier account cannot stop a call while it rings. Until that changes, this campaign dials 1:1.',
    );
    expect(predictiveUnavailableLine('media_workers', true)).toBe('This service cannot dial predictively yet. Until that changes, this campaign dials 1:1.');
  });

  it('offers the answering-machine check only where declared', () => {
    expect(machineDetectionOffered({ supports_machine_detection: true })).toBe(true);
    expect(machineDetectionOffered({ supports_machine_detection: false })).toBe(false);
    expect(machineDetectionOffered(null)).toBe(false);
  });

  it('calls a carrier unable to record only where it says so', () => {
    expect(carrierRecordsCalls({ supports_recording: false })).toBe(false);
    expect(carrierRecordsCalls({ supports_recording: true })).toBe(true);
    expect(carrierRecordsCalls(null)).toBe(true);
  });
});

describe('the team-size fact', () => {
  it('only below the minimum, with the number as set', () => {
    expect(teamSizeNote(3, 10)).toBe('With fewer than 10 agents working (on a break doesn’t count), this campaign will dial 1:1 until more join.');
    expect(teamSizeNote(10, 10)).toBeNull();
    expect(teamSizeNote(0, 1500)).toBe('With fewer than 1,500 agents working (on a break doesn’t count), this campaign will dial 1:1 until more join.');
    expect(teamSizeNote(1, Number.NaN)).toBeNull();
  });
});

describe('the settings’ bounds, as the server’s', () => {
  const predictive = { ...DEFAULT_DIALLING_CONFIG, mode: 'predictive' as const };
  it('ceiling 1–3, target above 0 and under the pause limit, fewest 1–1,000 whole', () => {
    expect(diallingFindings(predictive, 3)).toEqual({});
    expect(diallingFindings({ ...predictive, ceiling: 1 }, 3)).toEqual({});
    expect(diallingFindings({ ...predictive, ceiling: 3 }, 3)).toEqual({});
    expect(Object.keys(diallingFindings({ ...predictive, ceiling: 0.9 }, 3))).toEqual(['predictive_ceiling']);
    expect(Object.keys(diallingFindings({ ...predictive, ceiling: Number.NaN }, 3))).toEqual(['predictive_ceiling']);
    expect(Object.keys(diallingFindings({ ...predictive, targetPct: 0 }, 3))).toEqual(['predictive_target_abandoned_pct']);
    expect(Object.keys(diallingFindings({ ...predictive, targetPct: 3 }, 3))).toEqual(['predictive_target_abandoned_pct']);
    expect(diallingFindings({ ...predictive, targetPct: 2.9 }, 3)).toEqual({});
    expect(Object.keys(diallingFindings({ ...predictive, minAgents: 0 }, 3))).toEqual(['predictive_min_agents']);
    expect(Object.keys(diallingFindings({ ...predictive, minAgents: 1001 }, 3))).toEqual(['predictive_min_agents']);
    expect(Object.keys(diallingFindings({ ...predictive, minAgents: 2.5 }, 3))).toEqual(['predictive_min_agents']);
  });

  it('judges the target against the pause limit on a predictive campaign only (PR26)', () => {
    expect(diallingFindings({ ...DEFAULT_DIALLING_CONFIG, targetPct: 5 }, 3)).toEqual({});
  });

  it('judges nothing on a power campaign: its predictive boxes are hidden and not sent', () => {
    expect(diallingFindings({ ...DEFAULT_DIALLING_CONFIG, ceiling: 9, targetPct: 0, minAgents: 0 }, 3, false)).toEqual({});
  });

  it('makes a predictive campaign without a message a finding, only when that is known', () => {
    expect(diallingFindings(predictive, 3, false)).toEqual({ abandon_announcement_id: 'Choose the message to play when no agent is free.' });
    expect(diallingFindings(predictive, 3, null)).toEqual({});
    expect(diallingFindings(predictive, 3, true)).toEqual({});
    expect(diallingFindings(DEFAULT_DIALLING_CONFIG, 3, false)).toEqual({});
  });

  it('is part of the form’s check only where asked (the flag on)', () => {
    const config = { ...emptyCampaignConfig(), dialling: { ...predictive, ceiling: 9 } };
    expect(validateConfig(config)).not.toHaveProperty('predictive_ceiling');
    expect(validateConfig({ ...config, dialling: { ...config.dialling, mode: 'power' } }, { dialling: { clip: null } })).not.toHaveProperty('predictive_ceiling');
    expect(validateConfig(config, { dialling: { clip: null } })).toHaveProperty('predictive_ceiling');
  });

  it('puts every finding on Agents & timing', () => {
    for (const field of ['dialling_mode', 'predictive_ceiling', 'predictive_target_abandoned_pct', 'predictive_min_agents', 'abandon_announcement_id', 'machine_detection']) {
      expect(setupStepOfField(field)).toBe('agents');
    }
  });
});

describe('the server’s refusals, in words, on the field that holds them', () => {
  it('has words for every code the contract lists', () => {
    for (const code of AGENCY_PREDICTIVE_REFUSAL_CODES) {
      const fields = predictiveRefusalFields(refusal(code));
      expect(fields, code).not.toBeNull();
      for (const message of Object.values(fields!)) expect(message, code).toMatch(/\.$/);
    }
  });

  it.each([
    ['predictive_not_enabled', { dialling_mode: 'Predictive dialling is not turned on for this account. Choose Power.' }],
    ['dialling_mode_locked', { dialling_mode: 'Pause the campaign to change how it dials.' }],
    ['predictive_needs_shared_list', { dialling_mode: 'Predictive needs a shared list: any free agent may take any customer. Use a shared list, or keep Power.' }],
    ['shared_list_needed_by_predictive', { assignment_mode: 'Predictive needs a shared list. To assign customers to agents, switch to Power first.' }],
    ['predictive_carrier_not_capable', {
      dialling_mode: 'This campaign’s carrier account cannot stop a call while it rings. Choose Power, or another carrier account on Name & number.',
    }],
    ['predictive_needs_clip', { abandon_announcement_id: 'Choose the message to play when no agent is free.' }],
    ['machine_detection_not_supported', { machine_detection: 'This campaign’s carrier account cannot check for answering machines. Turn the check off.' }],
  ])('%s', (code, fields) => {
    // Through the one reader both pages use, never the values the refusal carries as `details`.
    expect(fieldErrorsFromResponse(refusal(code, code === 'predictive_needs_clip' ? 400 : 409))).toEqual(fields);
  });

  it('leaves every other refusal to the field map as before', () => {
    const bounds = Object.assign(new Error('x'), {
      statusCode: 400,
      details: { error: 'Validation Error', details: { predictive_ceiling: 'Most calls per free agent must be a number from 1 to 3.' } },
    });
    expect(predictiveRefusalFields(bounds)).toBeNull();
    expect(fieldErrorsFromResponse(bounds)).toEqual({ predictive_ceiling: 'Most calls per free agent must be a number from 1 to 3.' });
  });
});
