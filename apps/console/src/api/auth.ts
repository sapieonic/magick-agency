import { ENDPOINTS } from '../config';
import type { MeResponse, SessionResponse, SignOutEverywhereResponse } from '../types/auth';
import { apiFetch } from './client';

export function createSession(
  idToken: string,
  phoneNumber?: string,
  /** Takes every open invitation to the number just proved (docs/mobile-number-sign-in.md MN6). */
  { acceptInvitations = false }: { acceptInvitations?: boolean } = {},
): Promise<SessionResponse> {
  return apiFetch(ENDPOINTS.auth.session, {
    method: 'POST',
    body: JSON.stringify({
      id_token: idToken,
      phone_number: phoneNumber,
      ...(acceptInvitations ? { accept_invitations: true } : {}),
    }),
  });
}

export function getMe(): Promise<MeResponse> {
  return apiFetch(ENDPOINTS.auth.me);
}

/**
 * End every sign-in of yours, on every device, this one included (SEC22). The caller signs this
 * browser out afterwards; the server refuses the old sign-ins from now on (`session_revoked`).
 */
export function signOutEverywhere(): Promise<SignOutEverywhereResponse> {
  return apiFetch(ENDPOINTS.auth.signOutEverywhere, { method: 'POST' });
}
