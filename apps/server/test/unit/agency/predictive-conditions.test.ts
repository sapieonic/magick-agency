import { describe, expect, it } from 'vitest';
import {
  makesPredictive,
  predictiveConditionsRefusal,
  predictiveTemplateIssues,
  predictiveViewAfter,
  type PredictiveCampaignStored,
} from '../../../src/agency/predictive/conditions.js';

/**
 * The predictive conditions check (docs/predictive.md §3, stage 3), pure: which refusal a create,
 * PATCH or retry gets, in the module's documented order, and that nothing about a power campaign
 * that stays power is judged. The routes' wiring is `agency-campaign-predictive.test.ts`.
 */

const POWER: PredictiveCampaignStored = {
  status: 'draft', dialling_mode: 'power', assignment_mode: 'pool', telephony_provider: 'plivo',
  abandon_announcement_id: 'clip-1', no_agent_action: 'static_audio', machine_detection: false,
};
const PREDICTIVE: PredictiveCampaignStored = { ...POWER, dialling_mode: 'predictive' };

function judge(stored: PredictiveCampaignStored | null, body: Record<string, unknown>, flagEnabled = true, provider: string | null = 'plivo') {
  return predictiveConditionsRefusal({ stored, body, after: predictiveViewAfter(stored, body, provider), flagEnabled })?.code ?? null;
}

const OK_CREATE = { dialling_mode: 'predictive', abandon_announcement_id: 'clip-1' };

describe('predictiveViewAfter', () => {
  it('a create: the column defaults under the body, the route\'s carrier', () => {
    expect(predictiveViewAfter(null, {}, 'voicelink')).toEqual({
      dialling_mode: 'power', assignment_mode: 'pool', telephony_provider: 'voicelink',
      abandon_announcement_id: null, no_agent_action: 'static_audio', machine_detection: false,
    });
  });

  it('a PATCH: the stored row under the body; null clears the clip', () => {
    const after = predictiveViewAfter(PREDICTIVE, { abandon_announcement_id: null, assignment_mode: 'strict' });
    expect(after).toMatchObject({ dialling_mode: 'predictive', assignment_mode: 'strict', abandon_announcement_id: null });
  });
});

describe('makesPredictive', () => {
  it('only a create in predictive or a change from power', () => {
    expect(makesPredictive(null, predictiveViewAfter(null, OK_CREATE, 'plivo'))).toBe(true);
    expect(makesPredictive(POWER, predictiveViewAfter(POWER, { dialling_mode: 'predictive' }))).toBe(true);
    expect(makesPredictive(PREDICTIVE, predictiveViewAfter(PREDICTIVE, { predictive_ceiling: 3 }))).toBe(false);
    expect(makesPredictive(POWER, predictiveViewAfter(POWER, { name: 'x' }))).toBe(false);
  });
});

describe('predictiveConditionsRefusal', () => {
  it('a predictive create with everything it needs passes', () => {
    expect(judge(null, OK_CREATE)).toBeNull();
  });

  it('power, created or patched, is never judged (the flag is not read)', () => {
    expect(judge(null, { assignment_mode: 'strict' }, false, 'voicelink')).toBeNull();
    expect(judge({ ...POWER, status: 'running', telephony_provider: 'voicelink' }, { assignment_mode: 'strict', abandon_announcement_id: null }, false)).toBeNull();
  });

  it('1. the flag, only to make it predictive (PD1); a predictive campaign\'s PATCH is not refused for it (PD10)', () => {
    expect(judge(null, OK_CREATE, false)).toBe('predictive_not_enabled');
    expect(judge(POWER, { dialling_mode: 'predictive' }, false)).toBe('predictive_not_enabled');
    expect(judge(PREDICTIVE, { predictive_ceiling: 2.5 }, false)).toBeNull();
    expect(judge(PREDICTIVE, { dialling_mode: 'predictive' }, false)).toBeNull();
    // Off and asked while running: the flag is the answer, not "pause it first".
    expect(judge({ ...POWER, status: 'running' }, { dialling_mode: 'predictive' }, false)).toBe('predictive_not_enabled');
  });

  it('2. the mode changes only while draft or paused, either way; the same mode again is not a change', () => {
    for (const status of ['running', 'stopping', 'completed', 'stopped'] as const) {
      expect(judge({ ...POWER, status }, { dialling_mode: 'predictive' }), status).toBe('dialling_mode_locked');
      expect(judge({ ...PREDICTIVE, status }, { dialling_mode: 'power' }), status).toBe('dialling_mode_locked');
      expect(judge({ ...PREDICTIVE, status }, { dialling_mode: 'predictive' }), status).toBeNull();
    }
    expect(judge({ ...POWER, status: 'paused' }, { dialling_mode: 'predictive' })).toBeNull();
    expect(judge({ ...PREDICTIVE, status: 'paused' }, { dialling_mode: 'power' })).toBeNull();
  });

  it('2. "Pause it first." only to a running campaign: a stopped or completed one cannot be paused', () => {
    const say = (status: PredictiveCampaignStored['status']) => {
      const stored: PredictiveCampaignStored = { ...POWER, status };
      return predictiveConditionsRefusal({
        stored, body: { dialling_mode: 'predictive' },
        after: predictiveViewAfter(stored, { dialling_mode: 'predictive' }), flagEnabled: true,
      })?.message;
    };
    expect(say('running')).toMatch(/it is running\. Pause it first\.$/);
    for (const status of ['stopping', 'completed', 'stopped'] as const) {
      expect(say(status), status).toBe(`The dialling mode can be changed only while the campaign is a draft or paused; it is ${status}.`);
    }
  });

  it('3. PD4 both ways, and together with pool (or with power) it is fine', () => {
    expect(judge({ ...POWER, assignment_mode: 'strict' }, { dialling_mode: 'predictive' })).toBe('predictive_needs_shared_list');
    expect(judge(null, { ...OK_CREATE, assignment_mode: 'preferred' })).toBe('predictive_needs_shared_list');
    expect(judge(PREDICTIVE, { assignment_mode: 'strict' })).toBe('shared_list_needed_by_predictive');
    expect(judge(PREDICTIVE, { assignment_mode: 'preferred' })).toBe('shared_list_needed_by_predictive');
    expect(judge({ ...POWER, assignment_mode: 'strict' }, { dialling_mode: 'predictive', assignment_mode: 'pool' })).toBeNull();
    expect(judge(PREDICTIVE, { dialling_mode: 'power', assignment_mode: 'strict' })).toBeNull();
  });

  it('4. a carrier that cannot cancel ringing, on making it predictive or changing its carrier', () => {
    expect(judge(null, OK_CREATE, true, 'voicelink')).toBe('predictive_carrier_not_capable');
    expect(judge({ ...POWER, telephony_provider: 'voicelink' }, { dialling_mode: 'predictive' })).toBe('predictive_carrier_not_capable');
    expect(judge(PREDICTIVE, { telephony_provider: 'voicelink' })).toBe('predictive_carrier_not_capable');
    expect(judge(PREDICTIVE, { telephony_provider: 'twilio' })).toBeNull();
    // PD10: a carrier that stops declaring it is not a refusal of an unrelated edit.
    expect(judge({ ...PREDICTIVE, telephony_provider: 'voicelink' }, { predictive_min_agents: 5 })).toBeNull();
  });

  it('never names a vendor to a supervisor (PL10, PL16): the carrier is "this campaign\'s carrier"', () => {
    const refusal = predictiveConditionsRefusal({
      stored: null, body: OK_CREATE, after: predictiveViewAfter(null, OK_CREATE, 'voicelink'), flagEnabled: true,
    });
    expect(refusal?.message).toBe('Predictive needs a carrier that can cancel a call while it rings. This campaign\'s carrier cannot.');
    expect(refusal?.message).not.toMatch(/voicelink|plivo|twilio/i);
  });

  it('5. static audio needs a clip: none on making it predictive, or cleared on a predictive campaign (400)', () => {
    expect(judge(null, { dialling_mode: 'predictive' })).toBe('predictive_needs_clip');
    expect(judge({ ...POWER, abandon_announcement_id: null }, { dialling_mode: 'predictive' })).toBe('predictive_needs_clip');
    expect(judge(PREDICTIVE, { abandon_announcement_id: null })).toBe('predictive_needs_clip');
    expect(judge(PREDICTIVE, { abandon_announcement_id: 'clip-2' })).toBeNull();
    expect(predictiveConditionsRefusal({
      stored: PREDICTIVE, body: { abandon_announcement_id: null },
      after: predictiveViewAfter(PREDICTIVE, { abandon_announcement_id: null }), flagEnabled: true,
    })?.status).toBe(400);
  });

  it('6. machine detection where the carrier does not declare it, whatever the mode (PR27)', () => {
    // VoiceLink declares none: refused on a create, a PATCH, power or predictive.
    expect(judge(null, { machine_detection: true }, true, 'voicelink')).toBe('machine_detection_not_supported');
    expect(judge({ ...POWER, telephony_provider: 'voicelink' }, { machine_detection: true })).toBe('machine_detection_not_supported');
    expect(judge(null, { machine_detection: false }, true, 'voicelink')).toBeNull();
    // Plivo and Twilio declare it (stage 8): allowed, power or predictive.
    expect(judge(null, { ...OK_CREATE, machine_detection: true })).toBeNull();
    expect(judge(POWER, { machine_detection: true })).toBeNull();
    expect(judge(null, { machine_detection: true }, true, 'twilio')).toBeNull();
    // A change of carrier to one without it, with the check on, is refused.
    expect(judge({ ...POWER, machine_detection: true }, { telephony_provider: 'voicelink' })).toBe('machine_detection_not_supported');
  });

  it('answers in the documented order when several apply', () => {
    const everything = { dialling_mode: 'predictive', assignment_mode: 'strict', telephony_provider: 'voicelink', abandon_announcement_id: null, machine_detection: true };
    const running = { ...POWER, status: 'running' as const };
    expect(judge(running, everything, false)).toBe('predictive_not_enabled');
    expect(judge(running, everything, true)).toBe('dialling_mode_locked');
    expect(judge(POWER, everything)).toBe('predictive_needs_shared_list');
    expect(judge(POWER, { ...everything, assignment_mode: 'pool' })).toBe('predictive_carrier_not_capable');
    expect(judge(POWER, { ...everything, assignment_mode: 'pool', telephony_provider: 'plivo' })).toBe('predictive_needs_clip');
    expect(judge(POWER, { ...everything, assignment_mode: 'pool', telephony_provider: 'plivo', abandon_announcement_id: 'c' })).toBeNull();
    // Machine detection last: on a carrier that can cancel ringing but declares no detection.
    // None today, so the order is shown on VoiceLink with the predictive refusals out of the way.
    expect(judge(null, { machine_detection: true, abandon_announcement_id: null }, false, 'voicelink')).toBe('machine_detection_not_supported');
  });
});

describe('what the carrier refusal says', () => {
  const refusalOn = (provider: string) => predictiveConditionsRefusal({
    stored: null, body: OK_CREATE, after: predictiveViewAfter(null, OK_CREATE, provider), flagEnabled: true,
  });
  const template = (provider: string) => predictiveTemplateIssues({ dialling_mode: 'predictive', telephony_provider: provider }).telephony_provider;

  it('a carrier that cannot cancel a ringing call: the words as they were', () => {
    expect(refusalOn('voicelink')).toMatchObject({
      code: 'predictive_carrier_not_capable',
      message: 'Predictive needs a carrier that can cancel a call while it rings. This campaign\'s carrier cannot.',
    });
    expect(template('voicelink')).toBe('Predictive needs a carrier that can cancel a call while it rings. This carrier cannot.');
  });

  it('a carrier that can, and has predictive off (docs/gossip.md GS9): never "cannot cancel"', () => {
    expect(refusalOn('gossip')).toMatchObject({
      code: 'predictive_carrier_not_capable', message: 'Predictive is not available on this campaign\'s carrier.',
    });
    expect(template('gossip')).toBe('Predictive is not available on this carrier.');
  });
});

describe('predictiveTemplateIssues (CT4)', () => {
  it('PD4 between the dialling and assignment sections when both are set', () => {
    expect(predictiveTemplateIssues({ dialling_mode: 'predictive', assignment_mode: 'strict' })).toHaveProperty('dialling_mode');
    expect(predictiveTemplateIssues({ dialling_mode: 'predictive', assignment_mode: 'pool' })).toEqual({});
    expect(predictiveTemplateIssues({ dialling_mode: 'predictive' })).toEqual({});
    expect(predictiveTemplateIssues({ dialling_mode: 'power', assignment_mode: 'strict' })).toEqual({});
  });

  it('the numbers\' carrier, when the template sets them', () => {
    expect(predictiveTemplateIssues({ dialling_mode: 'predictive', telephony_provider: 'voicelink' })).toHaveProperty('telephony_provider');
    expect(predictiveTemplateIssues({ dialling_mode: 'predictive', telephony_provider: 'plivo' })).toEqual({});
    expect(predictiveTemplateIssues({ dialling_mode: 'power', telephony_provider: 'plivo', machine_detection: true })).toEqual({});
    expect(predictiveTemplateIssues({ dialling_mode: 'power', telephony_provider: 'voicelink', machine_detection: true })).toHaveProperty('machine_detection');
  });
});

describe('final review: what counts as a change, and a template no carrier could use', () => {
  it('re-sending the stored carrier is not a change of carrier (PR25, PD10)', () => {
    const onVoicelink = { ...PREDICTIVE, telephony_provider: 'voicelink' };
    expect(judge(onVoicelink, { telephony_provider: 'voicelink', telephony_credential_id: null })).toBeNull();
    expect(judge(onVoicelink, { telephony_provider: 'voicelink', machine_detection: false })).toBeNull();
    expect(judge(PREDICTIVE, { telephony_provider: 'voicelink' })).toBe('predictive_carrier_not_capable');
  });

  it('a template asking for answering-machine detection: judged on its own carrier when it holds one, accepted without one now some carrier declares it', () => {
    // Plivo and Twilio declare it (stage 8): a template without `numbers` is accepted, and the
    // create judges the campaign's own carrier.
    expect(predictiveTemplateIssues({ machine_detection: true })).toEqual({});
    expect(predictiveTemplateIssues({ machine_detection: true, telephony_provider: 'plivo' })).toEqual({});
    expect(predictiveTemplateIssues({ machine_detection: true, telephony_provider: 'voicelink' })).toEqual({
      machine_detection: 'Answering-machine detection is not available on this carrier.',
    });
    expect(predictiveTemplateIssues({ machine_detection: false })).toEqual({});
  });
});
