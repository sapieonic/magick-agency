import { describe, expect, it } from 'vitest';
import { campaignRecordsCalls } from '../../../src/agency/campaign-recording.js';

describe('whether a campaign records its calls (docs/gossip.md GS11)', () => {
  it('as set, except on a carrier that records none', () => {
    for (const telephony_provider of ['voicelink', 'plivo', 'twilio', null]) {
      expect(campaignRecordsCalls({ record_calls: true, telephony_provider })).toBe(true);
      expect(campaignRecordsCalls({ record_calls: false, telephony_provider })).toBe(false);
      expect(campaignRecordsCalls({ record_calls: null, telephony_provider })).toBe(false);
    }
    expect(campaignRecordsCalls({ record_calls: true, telephony_provider: 'gossip' })).toBe(false);
  });
});
