import { ApiError } from '../api/client';
import { SESSION_REFUSAL_CODES, type PendingPhoneInvitation, type SessionRefusalCode } from '../types/auth';

/*
 * Agency refuses session path 4 — a
 * verified identity it has no user, stub or invite for — with 403
 * `no_membership`, rather than provisioning a tenant and answering
 * `is_new: true`. This reads that refusal off a failed request so
 * `AuthContext` can keep it and `AgencyLoginPage` can show the
 * unrecognised-account screen for it. A module of its own, rather than an export
 * of `AuthContext`, so a page whose tests mock the context still gets the real
 * classifier.
 */

/**
 * The refusal code on a `POST /auth/session` 403, or `null` for any other
 * failure. Reads the API's body shape (`{ error, code, message }`,
 * `SessionRefusal` in the contract).
 */
export function sessionRefusalCode(err: unknown): SessionRefusalCode | null {
  if (!(err instanceof ApiError) || err.statusCode !== 403) return null;
  const details = err.details;
  if (typeof details !== 'object' || details === null) return null;
  const code = (details as { code?: unknown }).code;
  return (SESSION_REFUSAL_CODES as readonly unknown[]).includes(code)
    ? (code as SessionRefusalCode)
    : null;
}

/** Who invited the number, off an `invite_pending` refusal (docs/mobile-number-sign-in.md MN6); else empty. */
export function pendingInvitationsFrom(err: unknown): PendingPhoneInvitation[] {
  if (sessionRefusalCode(err) !== 'invite_pending') return [];
  const { invitations } = (err as ApiError).details as { invitations?: unknown };
  return Array.isArray(invitations) ? (invitations as PendingPhoneInvitation[]) : [];
}
