import { API_BASE } from '../config';
import { apiFetch } from './client';
import { errorCode, errorStatus } from '../utils/agencyErrors';
import { finalRefusalMessage, finalRefusalOf, type FinalRefusal } from '../utils/integrations/integrationsCopy';
import {
  AGENCY_INTEGRATION_ERROR_CODES,
  type AgencyIntegrationErrorCode,
  type AgencyIntegrationLink,
  type AgencyIntegrationLinkResponse,
} from '../types/integrations';

/**
 * The account's link to MagickVoice (`docs/integrations.md` §2, §4).
 *
 *   GET    /proxy/agency/integrations/magickvoice          → AgencyIntegrationLinkResponse
 *   POST   /proxy/agency/integrations/magickvoice          { api_key } → 201 AgencyIntegrationLinkResponse
 *   POST   /proxy/agency/integrations/magickvoice/verify   → AgencyIntegrationLinkResponse
 *   POST   /proxy/agency/integrations/magickvoice/rotate   { api_key } → AgencyIntegrationLinkResponse
 *   DELETE /proxy/agency/integrations/magickvoice          → 204
 *
 * The read throws like the rest of the console's clients (its failure is a page state). The
 * writes resolve to a result: a refused key is something the admin acts on, so it is a value the
 * page reads, with the server's words.
 */

const LINK = `${API_BASE}/proxy/agency/integrations/magickvoice`;

export interface IntegrationRefusal {
  /**
   * One of the link's codes; `forbidden`, `feature_disabled` or `account_scope_required` (retrying
   * cannot help: the page says why and offers no retry); or `unknown` (a network failure, a masked 5xx).
   */
  code: AgencyIntegrationErrorCode | FinalRefusal | 'unknown';
  status: number | null;
  /** The server's sentence, or the fallback when there is none. */
  message: string;
}

export type IntegrationWriteResult = { ok: true; link: AgencyIntegrationLink | null } | { ok: false; refusal: IntegrationRefusal };

const CODES = new Set<string>(AGENCY_INTEGRATION_ERROR_CODES);
const FALLBACK = 'That didn’t go through. Try again in a moment.';

function parseRefusal(err: unknown): IntegrationRefusal {
  const final = finalRefusalOf(errorStatus(err), errorCode(err));
  if (final) return { code: final, status: errorStatus(err), message: finalRefusalMessage(final)! };
  const raw = err && typeof err === 'object' ? (err as { details?: unknown }).details : undefined;
  const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const code = typeof body['code'] === 'string' && CODES.has(body['code']) ? (body['code'] as AgencyIntegrationErrorCode) : 'unknown';
  const message = typeof body['message'] === 'string' && body['message'].trim() ? body['message'] : FALLBACK;
  return { code, status: errorStatus(err), message: code === 'unknown' ? FALLBACK : message };
}

async function write(path: string, method: 'POST' | 'DELETE', body: unknown, tenantId?: string, accountId?: string): Promise<IntegrationWriteResult> {
  try {
    const res = await apiFetch<AgencyIntegrationLinkResponse | undefined>(
      path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, tenantId, accountId,
    );
    return { ok: true, link: res?.link ?? null };
  } catch (err) {
    return { ok: false, refusal: parseRefusal(err) };
  }
}

export function getIntegrationLink(tenantId?: string, accountId?: string): Promise<AgencyIntegrationLinkResponse> {
  return apiFetch<AgencyIntegrationLinkResponse>(LINK, {}, tenantId, accountId);
}

/** Connect: the key is checked with MagickVoice, then sealed. It is never sent back. */
export function connectIntegration(apiKey: string, tenantId?: string, accountId?: string): Promise<IntegrationWriteResult> {
  return write(LINK, 'POST', { api_key: apiKey }, tenantId, accountId);
}

/** Re-check the saved key. The result is on the link (`status`, `last_error`). */
export function verifyIntegration(tenantId?: string, accountId?: string): Promise<IntegrationWriteResult> {
  return write(`${LINK}/verify`, 'POST', undefined, tenantId, accountId);
}

/** Replace key: the new key must be for the same MagickVoice integration and account. */
export function rotateIntegrationKey(apiKey: string, tenantId?: string, accountId?: string): Promise<IntegrationWriteResult> {
  return write(`${LINK}/rotate`, 'POST', { api_key: apiKey }, tenantId, accountId);
}

/** Disconnect: the key is erased here (not revoked on MagickVoice). */
export function disconnectIntegration(tenantId?: string, accountId?: string): Promise<IntegrationWriteResult> {
  return write(LINK, 'DELETE', undefined, tenantId, accountId);
}
