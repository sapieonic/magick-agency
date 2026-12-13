import { describe, it, expect } from 'vitest';
import { TENANT_ACCESS_REFUSAL_MESSAGE } from '@magick-agency/contracts/api/platform/tenant-access';
import { ApiError } from '../../api/client';
import { parseSoftphoneRefusal } from '../../api/softphone';
import { parseInboundRefusal } from '../../api/inbound';
import {
  backToCallsRefusedLine,
  presenceRefusedLine,
  redialRefusedLine,
  saveRefusedLine,
  softphoneSwitchRefusedLine,
  switchFailedLine,
} from '../../utils/agency/stationCopy';
import { refusalCopy } from '../../utils/softphone/refusalCopy';
import { agentRetryRefusal } from '../../utils/agencyMyContactsCopy';
import { claimRefusalCopy, reassignRefusalCopy, reopenRefusalCopy } from '../../utils/inbound/missedCopy';
import { inboundRefusalCopy } from '../../utils/inbound/inboundCopy';
import { activityDetailSummary } from '../../utils/agencyActivityCopy';
import type { ActivityRow } from '../../types/agency-activity';

/**
 * A write the account hold refused (423 `tenant_read_only`, docs/tenant-access.md TA5) reads as
 * the hold's own sentence on every path that words refusals by code (AS15: never the server's
 * sentence for a code the console knows), and an auto-pause the hold made never shows its raw code.
 */
const MSG = TENANT_ACCESS_REFUSAL_MESSAGE;
const held = () => new ApiError(423, { error: 'Locked', code: 'tenant_read_only', message: MSG });

describe('refusal copy for the account hold', () => {
  it('the station’s lines', () => {
    expect(presenceRefusedLine('tenant_read_only')).toBe(MSG);
    expect(redialRefusedLine('tenant_read_only', 423)).toBe(MSG);
    expect(saveRefusedLine('tenant_read_only')).toBe(MSG);
    expect(switchFailedLine('resume', 'Renewals', 'tenant_read_only')).toBe(MSG);
    // Return to campaign once the soft-phone break has started (TA51), and Dial a number myself.
    expect(backToCallsRefusedLine('tenant_read_only')).toBe(MSG);
    expect(softphoneSwitchRefusedLine('tenant_read_only')).toBe(MSG);
    expect(switchFailedLine('rejoin', 'Renewals', 'tenant_read_only')).toBe(`You left Renewals, but this work did not open. ${MSG}`);
  });

  it('the soft phone, My contacts and missed calls', () => {
    expect(refusalCopy(parseSoftphoneRefusal(held()))).toBe(MSG);
    expect(agentRetryRefusal(held(), 'Could not retry.')).toBe(MSG);
    const inbound = parseInboundRefusal(held());
    expect(inbound.held).toBe(true);
    expect(reopenRefusalCopy(inbound)).toBe(MSG);
    expect(reassignRefusalCopy(inbound)).toBe(MSG);
    expect(claimRefusalCopy(inbound)).toBe(MSG);
    expect(inboundRefusalCopy(inbound)).toBe(MSG);
    expect(parseInboundRefusal(new ApiError(409, { code: 'x', message: 'No.' })).held).toBe(false);
  });
});

describe('an auto-pause the account hold made', () => {
  it('reads in words in the activity log, never as its code', () => {
    const row = { action: 'agency_campaign.auto_paused', detail: { reason: 'account_on_hold' } } as unknown as ActivityRow;
    const line = activityDetailSummary(row);
    expect(line).toBe(
      'Paused: your organisation’s account was put on hold. Calls start again only after access is restored and you resume the campaign.',
    );
    expect(line).not.toContain('account_on_hold');
  });
});
