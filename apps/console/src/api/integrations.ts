import { API_BASE } from '../config';
import { apiFetch, isTenantReadOnlyError } from './client';
import { TENANT_ACCESS_REFUSAL_MESSAGE } from '@magick-agency/contracts/api/platform/tenant-access';
import { errorBody, errorCode, errorStatus } from '../utils/agencyErrors';
import { finalRefusalMessage, finalRefusalOf, type FinalRefusal } from '../utils/integrations/integrationsCopy';
import {
  AGENCY_INTEGRATION_AUTOMATIONS_QUERY_PARAMS,
  AGENCY_INTEGRATION_ERROR_CODES,
  type AgencyIntegrationErrorCode,
  type AgencyIntegrationAutomationResponse,
  type AgencyIntegrationAutomationsResponse,
  type AgencyIntegrationConnectionsResponse,
  type AgencyIntegrationLink,
  type AgencyIntegrationLinkResponse,
  type AgencyIntegrationTemplatesResponse,
} from '../types/integrations';

/**
 * The account's link to MagickVoice (`docs/integrations.md` §2, §4).
 *
 *   GET    /proxy/agency/integrations/magickvoice          → AgencyIntegrationLinkResponse
 *   POST   /proxy/agency/integrations/magickvoice          { api_key } → 201 AgencyIntegrationLinkResponse
 *   POST   /proxy/agency/integrations/magickvoice/verify   → AgencyIntegrationLinkResponse
 *   POST   /proxy/agency/integrations/magickvoice/rotate   { api_key } → AgencyIntegrationLinkResponse
 *   DELETE /proxy/agency/integrations/magickvoice          → 204
 *   PUT    /proxy/agency/integrations/magickvoice/signing-secret  { signing_secret } → AgencyIntegrationLinkResponse
 *   DELETE /proxy/agency/integrations/magickvoice/signing-secret  → AgencyIntegrationLinkResponse
 *
 * The rule editor's reads of the linked account (MV77–MV80), made by the server with the account's
 * key (the browser never calls MagickVoice):
 *
 *   GET    /proxy/agency/integrations/magickvoice/connections        → AgencyIntegrationConnectionsResponse
 *   GET    /proxy/agency/integrations/magickvoice/templates          → AgencyIntegrationTemplatesResponse
 *   GET    /proxy/agency/integrations/magickvoice/automations        → AgencyIntegrationAutomationsResponse
 *   GET    /proxy/agency/integrations/magickvoice/automations/:id    → AgencyIntegrationAutomationResponse
 *          (both with `?refresh=true` past the server's one-minute cache, MV168)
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
  const status = errorStatus(err);
  const code = errorCode(err);
  const final = finalRefusalOf(status, code);
  if (final) return { code: final, status, message: finalRefusalMessage(final)! };
  // The account is on hold (docs/tenant-access.md TA5): the hold's own sentence.
  if (isTenantReadOnlyError(err)) return { code: 'unknown', status, message: TENANT_ACCESS_REFUSAL_MESSAGE };
  if (code === null || !CODES.has(code)) return { code: 'unknown', status, message: FALLBACK };
  const message: unknown = errorBody(err)?.message;
  return { code: code as AgencyIntegrationErrorCode, status, message: typeof message === 'string' && message.trim() ? message : FALLBACK };
}

async function write(path: string, method: 'POST' | 'PUT' | 'DELETE', body: unknown, tenantId?: string, accountId?: string): Promise<IntegrationWriteResult> {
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

/** Save or replace the signing secret MagickVoice signs this link's events with (MV108). It is never sent back. */
export function saveSigningSecret(secret: string, tenantId?: string, accountId?: string): Promise<IntegrationWriteResult> {
  return write(`${LINK}/signing-secret`, 'PUT', { signing_secret: secret }, tenantId, accountId);
}

/** Remove the signing secret (MV109): MagickVoice's pushed events are then turned away; the events sweep still reads them (MV120). */
export function removeSigningSecret(tenantId?: string, accountId?: string): Promise<IntegrationWriteResult> {
  return write(`${LINK}/signing-secret`, 'DELETE', undefined, tenantId, accountId);
}

/** The linked account's WhatsApp Business numbers a rule can send from (MV78). Throws on a refusal. */
export function getIntegrationConnections(tenantId?: string, accountId?: string): Promise<AgencyIntegrationConnectionsResponse> {
  return apiFetch<AgencyIntegrationConnectionsResponse>(`${LINK}/connections`, {}, tenantId, accountId);
}

/** The linked account's WhatsApp templates, with the variable catalogue (MV79). Throws on a refusal. */
export function getIntegrationTemplates(tenantId?: string, accountId?: string): Promise<AgencyIntegrationTemplatesResponse> {
  return apiFetch<AgencyIntegrationTemplatesResponse>(`${LINK}/templates`, {}, tenantId, accountId);
}

/** `refresh`: read past the server's one-minute cache (MV168), at most once every 10 seconds there. */
export interface AutomationReadOptions {
  refresh?: boolean;
}

const refreshQuery = (options: AutomationReadOptions | undefined): string =>
  options?.refresh ? `?${AGENCY_INTEGRATION_AUTOMATIONS_QUERY_PARAMS[0]}=true` : '';

/** The linked account's automations that start on an event from Agency, with the variable catalogue (MV140). Throws on a refusal. */
export function getIntegrationAutomations(tenantId?: string, accountId?: string, options?: AutomationReadOptions): Promise<AgencyIntegrationAutomationsResponse> {
  return apiFetch<AgencyIntegrationAutomationsResponse>(`${LINK}/automations${refreshQuery(options)}`, {}, tenantId, accountId);
}

/** One automation of the linked account by id, with what it does and whether it can run now (MV140, MV167). Throws on a refusal. */
export function getIntegrationAutomation(id: string, tenantId?: string, accountId?: string, options?: AutomationReadOptions): Promise<AgencyIntegrationAutomationResponse> {
  return apiFetch<AgencyIntegrationAutomationResponse>(`${LINK}/automations/${encodeURIComponent(id)}${refreshQuery(options)}`, {}, tenantId, accountId);
}

/** A read's refusal in the server's words (MV80), or the fallback. */
export function integrationReadMessage(err: unknown): string {
  return parseRefusal(err).message;
}
