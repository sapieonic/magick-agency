import { afterEach, describe, expect, it } from 'vitest';
import { campaignRecordsCalls } from '../../../src/agency/campaign-recording.js';
import { config } from '../../../src/config/index.js';

describe('whether a campaign records its calls (docs/gossip.md GS11)', () => {
  afterEach(() => { config.telephony.gossip.recordingBucket = ''; });

  it('as set, except on GosSIP while it has no recording bucket', () => {
    for (const telephony_provider of ['voicelink', 'plivo', 'twilio', null]) {
      expect(campaignRecordsCalls({ record_calls: true, telephony_provider })).toBe(true);
      expect(campaignRecordsCalls({ record_calls: false, telephony_provider })).toBe(false);
      expect(campaignRecordsCalls({ record_calls: null, telephony_provider })).toBe(false);
    }
    expect(campaignRecordsCalls({ record_calls: true, telephony_provider: 'gossip' })).toBe(false);
    config.telephony.gossip.recordingBucket = 'edge-recordings';
    expect(campaignRecordsCalls({ record_calls: true, telephony_provider: 'gossip' })).toBe(true);
    expect(campaignRecordsCalls({ record_calls: false, telephony_provider: 'gossip' })).toBe(false);
  });
});
