// Which path a predictive campaign dials by (docs/predictive.md PD9, PD10): the one rule the pacing
// tick and the health strip share (`predictive/runtime-conditions.ts`). Each reason alone, then
// their order (AGENCY_PREDICTIVE_ONE_TO_ONE_REASONS': the first that applies is named).
import { describe, it, expect } from 'vitest';
import { AGENCY_PREDICTIVE_ONE_TO_ONE_REASONS } from '@magick-agency/contracts/agency';
import {
  campaignMaySurplusCancel,
  countsTowardMinimum,
  predictiveOneToOneReason,
  type PredictiveRuntimeInputs,
} from '../../../src/agency/predictive/runtime-conditions.js';

const ABLE: PredictiveRuntimeInputs = {
  campaign: { telephony_provider: 'plivo', predictive_min_agents: 10 },
  predictiveEnabled: true,
  mediaWorkers: 0,
  agentsOnCampaign: 10,
};

describe('predictiveOneToOneReason', () => {
  it('rings first when every condition holds (Plivo and Twilio both declare cancelsRinging, PR2)', () => {
    expect(predictiveOneToOneReason(ABLE)).toBeNull();
    expect(predictiveOneToOneReason({ ...ABLE, campaign: { ...ABLE.campaign, telephony_provider: 'twilio' } })).toBeNull();
  });

  it('flag_off: the flag is off for the tenant and account', () => {
    expect(predictiveOneToOneReason({ ...ABLE, predictiveEnabled: false })).toBe('flag_off');
  });

  it('media_workers: the server runs media workers (PD5)', () => {
    expect(predictiveOneToOneReason({ ...ABLE, mediaWorkers: 1 })).toBe('media_workers');
  });

  it('carrier_not_capable: the carrier does not declare cancelsRinging, or is unknown', () => {
    expect(predictiveOneToOneReason({ ...ABLE, campaign: { ...ABLE.campaign, telephony_provider: 'voicelink' } })).toBe('carrier_not_capable');
    expect(predictiveOneToOneReason({ ...ABLE, campaign: { ...ABLE.campaign, telephony_provider: 'nobody' } })).toBe('carrier_not_capable');
  });

  it('agents_below_minimum: fewer agents than the minimum, the minimum itself is enough (PD9)', () => {
    expect(predictiveOneToOneReason({ ...ABLE, agentsOnCampaign: 9 })).toBe('agents_below_minimum');
    expect(predictiveOneToOneReason({ ...ABLE, agentsOnCampaign: 10 })).toBeNull();
    expect(predictiveOneToOneReason({ ...ABLE, agentsOnCampaign: Number.NaN })).toBe('agents_below_minimum');
  });

  it('names the first that applies, in the contract\'s order', () => {
    const all: PredictiveRuntimeInputs = {
      campaign: { telephony_provider: 'voicelink', predictive_min_agents: 10 },
      predictiveEnabled: false, mediaWorkers: 2, agentsOnCampaign: 0,
    };
    expect(predictiveOneToOneReason(all)).toBe('flag_off');
    expect(predictiveOneToOneReason({ ...all, predictiveEnabled: true })).toBe('media_workers');
    expect(predictiveOneToOneReason({ ...all, predictiveEnabled: true, mediaWorkers: 0 })).toBe('carrier_not_capable');
    expect(predictiveOneToOneReason({
      ...all, predictiveEnabled: true, mediaWorkers: 0, campaign: { ...all.campaign, telephony_provider: 'plivo' },
    })).toBe('agents_below_minimum');
    expect(AGENCY_PREDICTIVE_ONE_TO_ONE_REASONS).toEqual(['flag_off', 'media_workers', 'carrier_not_capable', 'agents_below_minimum']);
  });
});

describe('countsTowardMinimum (PD9)', () => {
  it('counts available, reserved, on_call and wrapup; not break, offline or a lapsed key', () => {
    expect(['available', 'reserved', 'on_call', 'wrapup'].every((s) => countsTowardMinimum(s as never))).toBe(true);
    expect(countsTowardMinimum('break')).toBe(false);
    expect(countsTowardMinimum('offline')).toBe(false);
    expect(countsTowardMinimum(null)).toBe(false);
    expect(countsTowardMinimum(undefined)).toBe(false);
  });
});

describe('campaignMaySurplusCancel (PR21 as amended for PR44)', () => {
  it('a carrier that cancels ringing calls, no machine detection: yes', () => {
    expect(campaignMaySurplusCancel({ telephony_provider: 'plivo', machine_detection: false })).toBe(true);
    expect(campaignMaySurplusCancel({ telephony_provider: 'twilio', machine_detection: false })).toBe(true);
  });

  it('machine detection on: never, whatever the carrier', () => {
    expect(campaignMaySurplusCancel({ telephony_provider: 'plivo', machine_detection: true })).toBe(false);
    expect(campaignMaySurplusCancel({ telephony_provider: 'twilio', machine_detection: true })).toBe(false);
  });

  it('a carrier that cannot cancel a ringing call: never', () => {
    expect(campaignMaySurplusCancel({ telephony_provider: 'voicelink', machine_detection: false })).toBe(false);
  });
});
