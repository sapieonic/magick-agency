import { describe, expect, it } from 'vitest';
import {
  parseTenantAccessHeader,
  TENANT_ACCESS_AUDIENCES,
  TENANT_ACCESS_HEADER,
  TENANT_ACCESS_LEVELS,
  TENANT_ACCESS_REASONS,
  TENANT_ACCESS_REFUSAL_MESSAGE,
  TENANT_ACCESS_STANDARD_AGENT_MESSAGE,
  type StoredTenantAccessLevel,
  type TenantAccessLevel,
  type TenantAccessView,
} from '../src/api/platform/tenant-access';
import { PlatformApi } from '../src/index';
import type { Equals } from './type-equals';

// TA2: the table holds every level but `active`; a view is never `active`.
const _storedExcludesActive: 'active' extends StoredTenantAccessLevel ? false : true = true;
const _storedIsTheRest: Equals<StoredTenantAccessLevel, Exclude<TenantAccessLevel, 'active'>> = true;
const _viewLevelStored: Equals<TenantAccessView['level'], StoredTenantAccessLevel> = true;
void [_storedExcludesActive, _storedIsTheRest, _viewLevelStored];

describe('tenant access vocabulary (docs/tenant-access.md)', () => {
  it('pins the levels, reasons and audiences (SNAPSHOT, written out by hand)', () => {
    expect([...TENANT_ACCESS_LEVELS]).toEqual(['active', 'read_only']);
    expect([...TENANT_ACCESS_REASONS]).toEqual(['payment_due', 'trial_ended', 'compliance_review', 'customer_request', 'other']);
    expect([...TENANT_ACCESS_AUDIENCES]).toEqual(['staff', 'agent']);
    expect(TENANT_ACCESS_HEADER).toBe('x-tenant-access');
  });

  it('pins the fixed copy, with a typographic apostrophe', () => {
    expect(TENANT_ACCESS_STANDARD_AGENT_MESSAGE).toBe('Your organisation’s account is on hold. Please speak to your supervisor.');
    expect(TENANT_ACCESS_REFUSAL_MESSAGE).toBe('Not available while your organisation’s account is on hold.');
  });

  it('is reachable through the PlatformApi namespace', () => {
    expect(PlatformApi.parseTenantAccessHeader).toBe(parseTenantAccessHeader);
    expect(PlatformApi.TENANT_ACCESS_LEVELS).toBe(TENANT_ACCESS_LEVELS);
  });
});

describe('parseTenantAccessHeader', () => {
  it('reads `active`', () => {
    expect(parseTenantAccessHeader('active')).toEqual({ level: 'active', version: null });
  });

  it('reads `read_only; v=<version>`, spaces around the parts allowed', () => {
    expect(parseTenantAccessHeader('read_only; v=1796099400000')).toEqual({ level: 'read_only', version: 1796099400000 });
    expect(parseTenantAccessHeader('read_only;v=7')).toEqual({ level: 'read_only', version: 7 });
  });

  it('accepts the shape the server writes', () => {
    // The server's `formatTenantAccessHeader` writes exactly these two forms.
    for (const [header, want] of [
      ['active', { level: 'active', version: null }],
      [`read_only; v=${Date.UTC(2026, 11, 1, 4, 30)}`, { level: 'read_only', version: Date.UTC(2026, 11, 1, 4, 30) }],
    ] as const) {
      expect(parseTenantAccessHeader(header)).toEqual(want);
    }
  });

  it('answers null for an absent or unreadable header', () => {
    for (const bad of [null, '', 'locked', 'read_only', 'read_only; v=', 'read_only; v=abc', 'read_only; v=1; x=2', 'active; v=1', 'ACTIVE']) {
      expect(parseTenantAccessHeader(bad), String(bad)).toBeNull();
    }
  });
});
