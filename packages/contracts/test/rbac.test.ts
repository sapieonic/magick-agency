import { describe, expect, it } from 'vitest';
import {
  PERMISSIONS,
  PERMISSION_MATRIX,
  ROLES,
  ROLE_HIERARCHY,
  canManageRole,
  inviteRequiresMatchingAddress,
  roleAllowsPhoneOnly,
  seatsRequireInvitedAddress,
  hasPermission,
  type Permission,
  type Role,
} from '../src/rbac';

describe('role hierarchy', () => {
  it('has the six levels, exactly', () => {
    expect(ROLE_HIERARCHY).toEqual({
      agent: 5,
      viewer: 10,
      operator: 20,
      account_admin: 30,
      tenant_admin: 40,
      tenant_owner: 50,
    });
  });

  it('puts agent BELOW viewer', () => {
    expect(ROLE_HIERARCHY.agent).toBeLessThan(ROLE_HIERARCHY.viewer);
    expect(ROLES[0]).toBe('agent');
  });

  it('lists roles lowest first', () => {
    const levels = ROLES.map((r) => ROLE_HIERARCHY[r]);
    expect([...levels].sort((a, b) => a - b)).toEqual(levels);
  });
});

/**
 * Every permission's expected floor.
 */
const FLOORS: ReadonlyArray<{
  permission: Permission;
  floor: Role;
  /** NULL for a permission Magick Agency added with no earlier name. */
  masterName: string | null;
  masterLine: number | null;
}> = [
  { permission: 'tenant.read', floor: 'viewer', masterName: 'tenant.read', masterLine: 80 },
  { permission: 'account.read', floor: 'viewer', masterName: 'account.read', masterLine: 83 },
  // Accounts created from the console and super-admin: a tenant-level act.
  { permission: 'account.create', floor: 'tenant_admin', masterName: null, masterLine: null },
  // Renaming an account (AX1) and editing a member's account access (AX4).
  { permission: 'account.update', floor: 'tenant_admin', masterName: null, masterLine: null },
  { permission: 'user.manage_access', floor: 'account_admin', masterName: null, masterLine: null },
  { permission: 'user.invite', floor: 'account_admin', masterName: 'user.invite', masterLine: 86 },
  { permission: 'user.update_role', floor: 'tenant_admin', masterName: 'user.update_role', masterLine: 87 },
  { permission: 'user.remove', floor: 'tenant_admin', masterName: 'user.remove', masterLine: 88 },
  { permission: 'audit.read', floor: 'account_admin', masterName: 'audit.read', masterLine: 131 },
  { permission: 'agency.flags.read', floor: 'agent', masterName: 'proxy.feature_flags.read', masterLine: 164 },
  { permission: 'agency.campaigns.read', floor: 'viewer', masterName: 'proxy.contact_lists.read', masterLine: 118 },
  { permission: 'agency.campaigns.write', floor: 'account_admin', masterName: 'proxy.contact_lists.write', masterLine: 119 },
  { permission: 'agency.analysis_profiles.read', floor: 'viewer', masterName: 'proxy.prompts.read', masterLine: 94 },
  { permission: 'agency.analysis_profiles.write', floor: 'account_admin', masterName: 'proxy.prompts.write', masterLine: 93 },
  { permission: 'agency.phone_numbers.read', floor: 'viewer', masterName: 'proxy.phone_numbers.read', masterLine: 122 },
  // Which accounts use each number (AN3): an Organisation admin's.
  { permission: 'agency.phone_numbers.manage', floor: 'tenant_admin', masterName: null, masterLine: null },
  { permission: 'agency.station.connect', floor: 'agent', masterName: 'agency.station.connect', masterLine: 175 },
  { permission: 'agency.attempts.handle', floor: 'agent', masterName: 'agency.attempts.handle', masterLine: 176 },
  { permission: 'agency.attempts.dispose', floor: 'agent', masterName: 'agency.attempts.dispose', masterLine: 177 },
  { permission: 'agency.dnc.write', floor: 'agent', masterName: 'agency.dnc.write', masterLine: 178 },
  { permission: 'agency.supervise', floor: 'account_admin', masterName: 'agency.supervise', masterLine: 192 },
  { permission: 'agency.dnc.read', floor: 'viewer', masterName: 'agency.dnc.read', masterLine: 207 },
  { permission: 'agency.dnc.manage', floor: 'account_admin', masterName: 'agency.dnc.manage', masterLine: 208 },
  // The soft phone (docs/softphone.md, SP4): dial at the agent floor, settings at account_admin.
  { permission: 'agency.softphone.dial', floor: 'agent', masterName: null, masterLine: null },
  { permission: 'agency.softphone.manage', floor: 'account_admin', masterName: null, masterLine: null },
  // Contact assignment: the caller's own contacts, at the agent floor.
  { permission: 'agency.contacts.own', floor: 'agent', masterName: null, masterLine: null },
  // Customer history: everyone can search one number (CH1).
  { permission: 'agency.customer_history.read', floor: 'agent', masterName: null, masterLine: null },
  // Inbound calls (docs/inbound.md §8.1): an agent's own Missed rows; routes at account_admin.
  { permission: 'agency.inbound.read', floor: 'agent', masterName: null, masterLine: null },
  { permission: 'agency.inbound.write', floor: 'account_admin', masterName: null, masterLine: null },
  // Live call listening (docs/listening.md, LS3): a supervisor's act, at account_admin.
  { permission: 'agency.calls.listen', floor: 'account_admin', masterName: null, masterLine: null },
  // The account's call settings (docs/call-log.md §5), at account_admin.
  { permission: 'agency.calls.manage', floor: 'account_admin', masterName: null, masterLine: null },
  // Campaign templates (docs/campaign-templates.md, CT3): a supervisor's setting, at account_admin.
  { permission: 'agency.campaign_templates.manage', floor: 'account_admin', masterName: null, masterLine: null },
  // The account's MagickVoice link (docs/integrations.md, MV13): a supervisor's setting, at account_admin.
  { permission: 'agency.integrations.manage', floor: 'account_admin', masterName: null, masterLine: null },
];

describe('permission floors', () => {
  it.each(FLOORS)('$permission floors at $floor', ({ permission, floor }) => {
    expect(PERMISSION_MATRIX[permission]).toBe(floor);
  });

  it('the table covers every permission and nothing else', () => {
    expect(FLOORS.map((f) => f.permission).sort()).toEqual([...PERMISSIONS].sort());
  });

  it('has the seven agency.* keys', () => {
    const masterAgency = FLOORS.filter((f) => f.masterName?.startsWith('agency.')).map((f) => f.permission);
    expect(masterAgency).toHaveLength(7);
  });

  it('drops credit.read', () => {
    expect(PERMISSIONS as readonly string[]).not.toContain('credit.read');
  });

  it.each(FLOORS)('hasPermission agrees with the floor for $permission at every role', ({ permission, floor }) => {
    for (const role of ROLES) {
      expect(hasPermission(role, permission)).toBe(ROLE_HIERARCHY[role] >= ROLE_HIERARCHY[floor]);
    }
  });
});

describe('the agent role', () => {
  it('reaches exactly the six action permissions, the flag map, the customer history and their own Missed inbound rows', () => {
    expect(PERMISSIONS.filter((p) => hasPermission('agent', p)).sort()).toEqual([
      'agency.attempts.dispose',
      'agency.attempts.handle',
      'agency.contacts.own',
      'agency.customer_history.read',
      'agency.dnc.write',
      'agency.flags.read',
      'agency.inbound.read',
      'agency.softphone.dial',
      'agency.station.connect',
    ]);
  });

  it('cannot supervise, read campaigns or the DNC list, or manage the soft phone', () => {
    expect(hasPermission('agent', 'agency.supervise')).toBe(false);
    expect(hasPermission('agent', 'agency.campaigns.read')).toBe(false);
    expect(hasPermission('agent', 'agency.dnc.read')).toBe(false);
    expect(hasPermission('agent', 'agency.softphone.manage')).toBe(false);
  });

  it('cannot listen to calls (LS3): listening starts at account_admin, the agency.supervise seat', () => {
    expect(hasPermission('agent', 'agency.calls.listen')).toBe(false);
    expect(hasPermission('viewer', 'agency.calls.listen')).toBe(false);
    expect(hasPermission('operator', 'agency.calls.listen')).toBe(false);
    for (const role of ROLES) {
      expect(hasPermission(role, 'agency.calls.listen'), role).toBe(hasPermission(role, 'agency.supervise'));
    }
  });

  it('reads their Missed inbound rows but cannot configure inbound routes', () => {
    expect(hasPermission('agent', 'agency.inbound.read')).toBe(true);
    expect(hasPermission('agent', 'agency.inbound.write')).toBe(false);
    expect(hasPermission('operator', 'agency.inbound.write')).toBe(false);
    expect(hasPermission('account_admin', 'agency.inbound.write')).toBe(true);
  });

  it('cannot write campaign templates (CT3): a supervisor writes them, as whoever creates campaigns reads them', () => {
    for (const role of ['agent', 'viewer', 'operator'] as const) {
      expect(hasPermission(role, 'agency.campaign_templates.manage'), role).toBe(false);
    }
    for (const role of ROLES) {
      expect(hasPermission(role, 'agency.campaign_templates.manage'), role).toBe(hasPermission(role, 'agency.campaigns.write'));
    }
  });
});

describe('hasPermission', () => {
  it('fails closed on a missing or unknown role', () => {
    expect(hasPermission(undefined, 'agency.flags.read')).toBe(false);
    expect(hasPermission(null, 'agency.flags.read')).toBe(false);
    expect(hasPermission('superuser' as Role, 'agency.flags.read')).toBe(false);
  });
});

describe('canManageRole', () => {
  it('requires strictly higher authority', () => {
    expect(canManageRole('account_admin', 'agent')).toBe(true);
    expect(canManageRole('account_admin', 'account_admin')).toBe(false);
    expect(canManageRole('agent', 'viewer')).toBe(false);
  });
});

/**
 * Which invitations must be claimed with the invited address (decision B25, amended by
 * docs/security.md SEC31: every role but `agent`).
 *
 * Written out role by role rather than derived from the hierarchy, so moving the
 * floor — `>=` to `>`, or `viewer` to `operator` — fails here instead
 * of being echoed back by a test that computes what the function computes.
 */
const MATCHING_ADDRESS: Record<Role, boolean> = {
  agent: false,
  viewer: true,
  operator: true,
  account_admin: true,
  tenant_admin: true,
  tenant_owner: true,
};

describe('seatsRequireInvitedAddress', () => {
  it('is true when any seat needs the invited address, whichever comes first', () => {
    expect(seatsRequireInvitedAddress(['agent', 'account_admin'])).toBe(true);
    expect(seatsRequireInvitedAddress(['tenant_admin', 'agent'])).toBe(true);
  });

  it('is true for a viewer or operator seat beside an agent seat (SEC31)', () => {
    expect(seatsRequireInvitedAddress(['agent', 'viewer'])).toBe(true);
    expect(seatsRequireInvitedAddress(['operator'])).toBe(true);
  });

  it('is false for agent seats only, and for none', () => {
    expect(seatsRequireInvitedAddress(['agent'])).toBe(false);
    expect(seatsRequireInvitedAddress(['agent', 'agent'])).toBe(false);
    expect(seatsRequireInvitedAddress([])).toBe(false);
  });
});

describe('inviteRequiresMatchingAddress', () => {
  it.each(ROLES)('%s', (role) => {
    expect(inviteRequiresMatchingAddress(role)).toBe(MATCHING_ADDRESS[role]);
  });

  it('covers exactly viewer and above, and the table covers every role', () => {
    expect(Object.keys(MATCHING_ADDRESS).sort()).toEqual([...ROLES].sort());
    expect(ROLES.filter(inviteRequiresMatchingAddress)).toEqual([
      'viewer',
      'operator',
      'account_admin',
      'tenant_admin',
      'tenant_owner',
    ]);
  });

  it('covers every seat that can invite people, and every seat that reads beyond its own calls (SEC31)', () => {
    // A leaked mail must not hand over by itself a seat that mints further invitations, nor
    // one that reads the organisation's calls and reports. The agent, who sees only their own
    // work at a station, keeps the flexible claim.
    for (const role of ROLES) {
      if (hasPermission(role, 'user.invite')) expect(inviteRequiresMatchingAddress(role)).toBe(true);
    }
    expect(ROLES.filter((role) => !inviteRequiresMatchingAddress(role))).toEqual(['agent']);
  });
});

describe('roleAllowsPhoneOnly (docs/mobile-number-sign-in.md MN3)', () => {
  it('is true for the agent alone', () => {
    expect(ROLES.filter(roleAllowsPhoneOnly)).toEqual(['agent']);
  });
});
