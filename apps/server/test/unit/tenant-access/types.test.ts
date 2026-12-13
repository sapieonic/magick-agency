import { describe, expect, it } from 'vitest';
import { stateFromRow, stateFromWire, stateToWire, versionOf, type TenantAccessState } from '../../../src/tenant-access/types.js';

/** The IPC form of a hold (docs/tenant-access.md TA10): a round trip keeps every field. */
const S: TenantAccessState = {
  tenantId: 't1', level: 'read_only', reason: 'compliance_review', message: 'Under review.', agentMessage: null,
  internalNote: 'KYC', since: new Date('2026-12-01T04:30:00.000Z'), setBy: 'sa-1', setByEmail: 'ops@example.com',
  updatedAt: new Date('2026-12-02T05:00:00.123Z'),
};

describe('tenant access state', () => {
  it('survives the wire (JSON included) unchanged', () => {
    expect(stateFromWire(JSON.parse(JSON.stringify(stateToWire(S))))).toEqual(S);
    expect(versionOf(S)).toBe(Date.parse('2026-12-02T05:00:00.123Z'));
  });

  it('reads a row', () => {
    expect(stateFromRow({
      tenant_id: 't1', level: 'read_only', reason: 'compliance_review', message: 'Under review.', agent_message: null,
      internal_note: 'KYC', since: S.since, set_by: 'sa-1', set_by_email: 'ops@example.com', created_at: S.since, updated_at: S.updatedAt,
    })).toEqual(S);
  });

  it.each([
    ['not an object', null, 'not an object'],
    ['an active level', { level: 'active' }, 'level'],
    ['an unknown level', { level: 'locked' }, 'level'],
    ['an unknown reason', { reason: 'late' }, 'reason'],
    ['a missing message', { message: undefined }, 'message'],
    ['a numeric agent message', { agentMessage: 1 }, 'agentMessage'],
    ['a bad since', { since: 'soon' }, 'since'],
    ['a missing updatedAt', { updatedAt: undefined }, 'updatedAt'],
    ['an empty tenant', { tenantId: '' }, 'tenantId'],
  ])('refuses %s, naming the field', (_label, patch, field) => {
    const wire = patch === null ? null : { ...stateToWire(S), ...patch };
    expect(() => stateFromWire(wire)).toThrow(TypeError);
    expect(() => stateFromWire(wire)).toThrow(field);
  });
});
