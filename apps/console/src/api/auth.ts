import { ENDPOINTS } from '../config';
import type { MeResponse, SessionResponse, SignOutEverywhereResponse } from '../types/auth';
import { apiFetch } from './client';

export function createSession(idToken: string, phoneNumber?: string): Promise<SessionResponse> {
  return apiFetch(ENDPOINTS.auth.session, {
    method: 'POST',
    body: JSON.stringify({ id_token: idToken, phone_number: phoneNumber }),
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
