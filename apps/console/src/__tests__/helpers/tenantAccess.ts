import type { TenantAccessView } from '@magick-agency/contracts/api/platform/tenant-access';

/** The version every held view below carries unless a test says otherwise. */
export const HELD_VERSION = 1765638000000;

/** A staff member's view of an account on hold (docs/tenant-access.md TA13). */
export function heldView(over: Partial<TenantAccessView> = {}): TenantAccessView {
  return {
    level: 'read_only',
    since: '2026-12-13T15:00:00.000Z',
    message: 'Billing is overdue. Please contact your account manager.',
    reason: 'payment_due',
    audience: 'staff',
    version: HELD_VERSION,
    ...over,
  };
}

/** An agent's view of the same hold: the agent line, no reason. */
export function heldAgentView(over: Partial<TenantAccessView> = {}): TenantAccessView {
  return heldView({
    audience: 'agent',
    reason: null,
    message: 'Calling is paused for now. Please check with your supervisor.',
    ...over,
  });
}
