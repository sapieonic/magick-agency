import { ENDPOINTS } from '../config';
import type { SignOutEverywhereResponse } from '../types/auth';
import type {
  InviteUserInput,
  InviteUserResult,
  MemberAccessResponse,
  ResumeMemberResponse,
  UpdateMemberAccessBody,
  UpdateRoleInput,
} from '../types/team';
import { apiFetch } from './client';

/**
 * Create a membership (and, for a new address, a `pending_` stub user).
 *
 * The 201 body is TYPED AND RETURNED rather than discarded. The server reports
 * whether it managed to email the invitee (`invite_email`) and the link it would
 * have sent (`sign_in_url`); throwing that away is what would leave the hand-off
 * panel insisting nobody was emailed after a transport is wired up. See
 * {@link InviteUserResult}.
 */
export function inviteUser(tenantId: string, data: InviteUserInput): Promise<InviteUserResult> {
  return apiFetch(ENDPOINTS.users.invite, {
    method: 'POST',
    body: JSON.stringify(data),
  }, tenantId);
}

export function updateUserRole(tenantId: string, userId: string, data: UpdateRoleInput): Promise<void> {
  return apiFetch(ENDPOINTS.users.role(userId), {
    method: 'PUT',
    body: JSON.stringify(data),
  }, tenantId);
}

/**
 * Remove a member (SEC25, SEC26). `accountId` is the account in view for a caller who acts through
 * an account seat (no organisation-wide seat that may remove), so the server judges that seat and
 * removes the member from that account only; omitted, an organisation-wide caller removes every
 * seat the member holds in the organisation.
 */
export function removeUserMembership(tenantId: string, userId: string, accountId?: string): Promise<void> {
  return apiFetch(ENDPOINTS.users.membership(userId), {
    method: 'DELETE',
  }, tenantId, accountId);
}

/** Turn a member's paused seats back on (docs/mobile-number-sign-in.md MN13). */
export function resumeMember(tenantId: string, userId: string, accountId?: string): Promise<ResumeMemberResponse> {
  return apiFetch(ENDPOINTS.users.resume(userId), { method: 'POST' }, tenantId, accountId);
}

/** Sign a member out on every device (SEC22); they keep their access and sign in again. */
export function signOutMemberEverywhere(
  tenantId: string,
  userId: string,
  accountId?: string,
): Promise<SignOutEverywhereResponse> {
  return apiFetch(ENDPOINTS.users.signOutEverywhere(userId), { method: 'POST' }, tenantId, accountId);
}

/**
 * A member's account access as the caller may see it (`GET /users/:id/access`, AX8).
 * Sent with the account in view, so a supervisor is judged on that account's seat.
 */
export function getMemberAccess(tenantId: string, accountId: string | null, userId: string): Promise<MemberAccessResponse> {
  return apiFetch(ENDPOINTS.users.access(userId), {}, tenantId, accountId ?? undefined);
}

/** Replace a member's account access in one save (`PUT /users/:id/access`, AX4). */
export function updateMemberAccess(
  tenantId: string,
  accountId: string | null,
  userId: string,
  body: UpdateMemberAccessBody,
): Promise<MemberAccessResponse> {
  return apiFetch(ENDPOINTS.users.access(userId), {
    method: 'PUT',
    body: JSON.stringify(body),
  }, tenantId, accountId ?? undefined);
}
