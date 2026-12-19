/**
 * The soft phone's security-critical audit rows, written in the call's or the mark's own
 * transaction (docs/security.md SEC104): a placed call's overrides and a mark's
 * `dnc_entry.created`. The rows as the public route used to write them; the transaction is
 * pinned in `test/integration/api/softphone-routes.test.ts` (an override whose row cannot be
 * written is not placed).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { platformAuditLogger } from '../../../../src/audit/platform/audit-logger.js';
import { auditManualCallOverrides, softphoneDncEntryCreated } from '../../../../src/agency/softphone/softphone-audit.js';

const client = { query: vi.fn() };
const base = { tenant_id: 't-1', account_id: 'a-1', actor_type: 'human', user_id: 'u-1', resource_type: 'agency_manual_call', resource_id: 'call-1' };

afterEach(() => vi.restoreAllMocks());

describe('auditManualCallOverrides', () => {
  it('writes each override with its note, on the transaction it is given', async () => {
    const write = vi.spyOn(platformAuditLogger, 'logInTransaction').mockResolvedValue();
    await auditManualCallOverrides(client, {
      tenantId: 't-1', accountId: 'a-1', userId: 'u-1', callId: 'call-1', campaignId: 'c-1',
      dncOverride: { note: 'Customer asked for a callback today.', entryId: 'e-1', by: 'agent' },
      hoursOverrideNote: 'Customer is in another timezone.',
    });
    expect(write.mock.calls).toEqual([
      [client, { ...base, campaign_id: 'c-1', action: 'agency_manual_call.dnc_overridden',
        details: { note: 'Customer asked for a callback today.', dnc_entry_id: 'e-1', allowed_by: 'agent', campaign_id: 'c-1' } }],
      [client, { ...base, campaign_id: 'c-1', action: 'agency_manual_call.hours_overridden',
        details: { note: 'Customer is in another timezone.', campaign_id: 'c-1' } }],
    ]);
  });

  it('writes nothing for a call without an override', async () => {
    const write = vi.spyOn(platformAuditLogger, 'logInTransaction').mockResolvedValue();
    await auditManualCallOverrides(client, {
      tenantId: 't-1', accountId: 'a-1', userId: 'u-1', callId: 'call-1', campaignId: null, dncOverride: null, hoursOverrideNote: null,
    });
    expect(write).not.toHaveBeenCalled();
  });

  it('fails when the row cannot be written, so the caller rolls the call back', async () => {
    vi.spyOn(platformAuditLogger, 'logInTransaction').mockRejectedValue(new Error('insert refused'));
    await expect(auditManualCallOverrides(client, {
      tenantId: 't-1', accountId: 'a-1', userId: 'u-1', callId: 'call-1', campaignId: null, dncOverride: null, hoursOverrideNote: 'late',
    })).rejects.toThrow('insert refused');
  });
});

describe('softphoneDncEntryCreated', () => {
  it('a mark on behalf on a tagged call, and a suppress outcome untagged: no number in details', () => {
    expect(softphoneDncEntryCreated({
      tenantId: 't-1', accountId: 'a-1', userId: 'u-1', callId: 'call-1', scope: 'account', campaignId: 'c-1', onBehalf: true,
    })({ id: 'e-1' })).toEqual({
      tenant_id: 't-1', account_id: 'a-1', actor_type: 'human', user_id: 'u-1', action: 'dnc_entry.created',
      resource_type: 'dnc_entry', resource_id: 'e-1', campaign_id: 'c-1',
      details: { manual_call_id: 'call-1', scope: 'account', campaign_id: 'c-1', on_behalf: true },
    });
    expect(softphoneDncEntryCreated({
      tenantId: 't-1', accountId: 'a-1', userId: 'u-1', callId: 'call-1', scope: 'account', campaignId: null, onBehalf: false,
      dispositionCode: 'do_not_call',
    })({ id: 'e-1' })).toEqual({
      tenant_id: 't-1', account_id: 'a-1', actor_type: 'human', user_id: 'u-1', action: 'dnc_entry.created',
      resource_type: 'dnc_entry', resource_id: 'e-1',
      details: { manual_call_id: 'call-1', scope: 'account', disposition_code: 'do_not_call' },
    });
  });
});
