import type { TenantMember } from '../types/team';

/** A seat whose access is paused (docs/mobile-number-sign-in.md MN12, MN14). */
export function isPaused(member: TenantMember): boolean {
  return member.membership.status === 'inactive' && Boolean(member.membership.paused_at);
}
