/**
 * Whether a campaign's calls are recorded: its own `record_calls`, and a carrier whose calls can be
 * (docs/gossip.md GS11: a carrier that declares `recording: false` records none). One rule for the
 * dial and for everything that tells a person "recorded", so no agent reads "recording" on a call
 * that is not. The account's `allow_recording` is a separate ceiling, applied where each is read.
 */
import { AGENCY_CAMPAIGN_COLUMN_DEFAULTS } from '@magick-agency/contracts/agency';
import { carrierRecordsCalls } from '../telephony/carrier-catalog.js';

export function campaignRecordsCalls(
  campaign: { record_calls: boolean | null; telephony_provider?: string | null },
): boolean {
  return campaign.record_calls === true
    && carrierRecordsCalls(campaign.telephony_provider || AGENCY_CAMPAIGN_COLUMN_DEFAULTS.telephony_provider);
}
