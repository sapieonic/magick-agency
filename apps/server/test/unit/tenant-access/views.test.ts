import { describe, expect, it } from 'vitest';
import { TENANT_ACCESS_STANDARD_AGENT_MESSAGE, parseTenantAccessHeader } from '@magick-agency/contracts/api/platform/tenant-access';
import {
  accessMapFor,
  agentView,
  audienceFor,
  formatTenantAccessHeader,
  staffView,
  superAdminAccessOf,
  viewFor,
} from '../../../src/tenant-access/views.js';
import type { TenantAccessState } from '../../../src/tenant-access/types.js';

/** What each audience is shown of a hold, the header and the session map (docs/tenant-access.md TA13, TA14). */

const UPDATED = new Date('2026-12-02T05:00:00.000Z');

function state(patch: Partial<TenantAccessState> = {}): TenantAccessState {
  return {
    tenantId: 't1', level: 'read_only', reason: 'payment_due', message: 'Payment is overdue. Pay the invoice to continue.',
    agentMessage: 'Please finish your calls and speak to your supervisor.', internalNote: 'Finance ticket 12',
    since: new Date('2026-12-01T04:30:00.000Z'), setBy: 'sa-1', setByEmail: 'ops@example.com', updatedAt: UPDATED,
    ...patch,
  };
}

describe('views', () => {
  it('an agent sees the agent message and never the reason; the version is updated_at in ms', () => {
    expect(agentView(state())).toEqual({
      level: 'read_only', since: '2026-12-01T04:30:00.000Z', message: 'Please finish your calls and speak to your supervisor.',
      reason: null, audience: 'agent', version: UPDATED.getTime(),
    });
  });

  it('an agent with no agent message set sees the standard line', () => {
    expect(agentView(state({ agentMessage: null })).message).toBe(TENANT_ACCESS_STANDARD_AGENT_MESSAGE);
  });

  it('staff see the super admin message and the reason; neither view ever carries the internal note', () => {
    const v = staffView(state());
    expect(v).toEqual({
      level: 'read_only', since: '2026-12-01T04:30:00.000Z', message: 'Payment is overdue. Pay the invoice to continue.',
      reason: 'payment_due', audience: 'staff', version: UPDATED.getTime(),
    });
    expect(JSON.stringify([v, agentView(state())])).not.toContain('Finance ticket');
    expect(viewFor(state(), 'staff')).toEqual(v);
    expect(viewFor(state(), 'agent')).toEqual(agentView(state()));
  });

  it('the audience is staff when any active membership in the tenant is not an agent', () => {
    expect(audienceFor([{ tenant_id: 't1', role: 'agent', status: 'active' }], 't1')).toBe('agent');
    expect(audienceFor([{ tenant_id: 't1', role: 'agent' }, { tenant_id: 't1', role: 'operator' }], 't1')).toBe('staff');
    // A revoked supervisor membership, or one in another tenant, does not count.
    expect(audienceFor([{ tenant_id: 't1', role: 'agent' }, { tenant_id: 't1', role: 'operator', status: 'revoked' }], 't1')).toBe('agent');
    expect(audienceFor([{ tenant_id: 't1', role: 'agent' }, { tenant_id: 't2', role: 'tenant_owner' }], 't1')).toBe('agent');
    expect(audienceFor([], 't1')).toBe('agent');
  });

  it('the header is `active`, or the level with its version; the contract parser reads it back', () => {
    expect(formatTenantAccessHeader(null)).toBe('active');
    const header = formatTenantAccessHeader(state());
    expect(header).toBe(`read_only; v=${UPDATED.getTime()}`);
    expect(parseTenantAccessHeader(header)).toEqual({ level: 'read_only', version: UPDATED.getTime() });
    expect(parseTenantAccessHeader(formatTenantAccessHeader(null))).toEqual({ level: 'active', version: null });
  });

  it('the session map holds only the held tenants, each in the user audience there; no service is {}', () => {
    const held = new Map([['t1', state()], ['t3', state({ tenantId: 't3' })]]);
    const reader = { get: (t: string) => held.get(t) ?? null };
    const memberships = [
      { tenant_id: 't1', role: 'agent', status: 'active' },
      { tenant_id: 't2', role: 'agent', status: 'active' },
      { tenant_id: 't3', role: 'operator', status: 'active' },
    ];
    const map = accessMapFor(memberships, reader);
    expect(Object.keys(map).sort()).toEqual(['t1', 't3']);
    expect(map['t1']!.audience).toBe('agent');
    expect(map['t3']!.audience).toBe('staff');
    expect(accessMapFor(memberships, null)).toEqual({});
    expect(accessMapFor([], reader)).toEqual({});
  });

  it('the super admin view carries everything, the internal note and who included; active is all nulls', () => {
    expect(superAdminAccessOf('t1', state())).toEqual({
      tenant_id: 't1', level: 'read_only', reason: 'payment_due', message: 'Payment is overdue. Pay the invoice to continue.',
      agent_message: 'Please finish your calls and speak to your supervisor.', internal_note: 'Finance ticket 12',
      since: '2026-12-01T04:30:00.000Z', set_by: { id: 'sa-1', email: 'ops@example.com' }, updated_at: UPDATED.toISOString(),
    });
    expect(superAdminAccessOf('t1', state({ setBy: null, setByEmail: null })).set_by).toBeNull();
    expect(superAdminAccessOf('t1', null)).toEqual({
      tenant_id: 't1', level: 'active', reason: null, message: null, agent_message: null,
      internal_note: null, since: null, set_by: null, updated_at: null,
    });
  });
});
