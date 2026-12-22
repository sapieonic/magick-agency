import { CLIENT_HEADERS, ENDPOINTS } from '../config';
import type { ClientConfigResponse } from '@magick-agency/contracts/api/platform/client-config';

/**
 * What a client must know before anybody is signed in. Raw `fetch` like the invite endpoints
 * (`api/invites.ts`): it is public, and `apiFetch`'s sign-out on a 401 has no place on a sign-in page.
 */
export async function getClientConfig(signal?: AbortSignal): Promise<ClientConfigResponse> {
  const res = await fetch(ENDPOINTS.clientConfig, { headers: CLIENT_HEADERS, signal });
  if (!res.ok) throw new Error(`client-config answered ${res.status}`);
  return (await res.json()) as ClientConfigResponse;
}
