import { API_BASE } from '../config';
import { apiFetch } from './client';
import { errorStatus } from '../utils/agencyErrors';
import type {
  AgencyAccountCallingWindowUpdateRequest,
  AgencyCallSettingsResponse,
  AgencyCallSettingsRouteRef,
  AgencyCampaignInboundDefaultRoutesResponse,
  AgencyDiallingLimitsResponse,
} from '../types/call-settings';

/**
 * The account's call settings (`docs/call-log.md` §5): "Every call must belong to a campaign".
 *
 *   GET /proxy/agency/call-settings                          → AgencyCallSettingsResponse
 *   PUT /proxy/agency/call-settings                          → AgencyCallSettingsResponse
 *   PUT /proxy/agency/call-settings/calling-window           → AgencyCallSettingsResponse (SEC19c)
 *   GET /proxy/agency/campaigns/:id/inbound-default-routes   → AgencyCampaignInboundDefaultRoutesResponse
 *   GET /proxy/agency/dialling-limits                        → AgencyDiallingLimitsResponse (SEC19b)
 *
 * The read throws like the rest of the console's clients (its failure is a page state). The
 * write resolves to a result: switching the setting on is refused (`422
 * default_campaign_required`) while an inbound number has no campaign for unknown callers, and
 * that is something the admin acts on, so it is a value the page reads, with the routes named.
 */

const CALL_SETTINGS = `${API_BASE}/proxy/agency/call-settings`;

/**
 * The organisation's calling ceiling and highest pause limit (docs/security.md SEC19b), for the
 * hours and pause-limit controls (`useDiallingLimits`). Throws like the reads above.
 */
export function getDiallingLimits(tenantId?: string, accountId?: string): Promise<AgencyDiallingLimitsResponse> {
  return apiFetch<AgencyDiallingLimitsResponse>(`${API_BASE}/proxy/agency/dialling-limits`, {}, tenantId, accountId);
}

export function getCallSettings(tenantId?: string, accountId?: string): Promise<AgencyCallSettingsResponse> {
  return apiFetch<AgencyCallSettingsResponse>(CALL_SETTINGS, {}, tenantId, accountId);
}

interface CallSettingsRefusal {
  /** `default_campaign_required`, or `unknown` (a network failure, a masked 5xx, an RBAC 403). */
  code: 'default_campaign_required' | 'unknown';
  status: number | null;
  /** The server's sentence: the floor when the page has no better copy. */
  message: string;
  /** `default_campaign_required`: the inbound routes with no campaign for unknown callers. */
  routes: AgencyCallSettingsRouteRef[];
}

type CallSettingsResult = { ok: true; value: AgencyCallSettingsResponse } | { ok: false; refusal: CallSettingsRefusal };

/** Read a call-settings refusal off whatever `apiFetch` threw (`ApiError.details` / `.statusCode`). */
function parseCallSettingsRefusal(err: unknown): CallSettingsRefusal {
  const raw = err && typeof err === 'object' ? (err as { details?: unknown }).details : undefined;
  const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const fallback = err instanceof Error && err.message ? err.message : 'That didn’t go through. Try again in a moment.';
  const routes = Array.isArray(body['routes'])
    ? (body['routes'] as unknown[]).filter(
        (r): r is AgencyCallSettingsRouteRef =>
          !!r && typeof r === 'object' && typeof (r as { route_id?: unknown }).route_id === 'string'
          && typeof (r as { name?: unknown }).name === 'string',
      )
    : [];
  return {
    code: body['code'] === 'default_campaign_required' ? 'default_campaign_required' : 'unknown',
    status: errorStatus(err),
    message: typeof body['message'] === 'string' && body['message'].trim() ? body['message'] : fallback,
    routes,
  };
}

/** `PUT /call-settings`: switch "Every call must belong to a campaign" on or off. */
export async function putCallSettings(requireCampaign: boolean, tenantId?: string, accountId?: string): Promise<CallSettingsResult> {
  try {
    const value = await apiFetch<AgencyCallSettingsResponse>(
      CALL_SETTINGS, { method: 'PUT', body: JSON.stringify({ require_campaign: requireCampaign }) }, tenantId, accountId,
    );
    return { ok: true, value };
  } catch (err) {
    return { ok: false, refusal: parseCallSettingsRefusal(err) };
  }
}

type CallingWindowResult =
  | { ok: true; value: AgencyCallSettingsResponse }
  /** `fieldErrors`: the server's finding per field (`start`, `end`, `days`, `timezone`), first message each. */
  | { ok: false; fieldErrors: Record<string, string>; message: string };

/**
 * `PUT /call-settings/calling-window`: the account's hours for calls filed under no campaign
 * (docs/security.md SEC13, SEC19c). A refusal (`400`, the agency dialect's
 * `details.fieldErrors`) is a value the section shows on its fields.
 */
export async function putCallingWindow(
  window: AgencyAccountCallingWindowUpdateRequest,
  tenantId?: string,
  accountId?: string,
): Promise<CallingWindowResult> {
  try {
    const value = await apiFetch<AgencyCallSettingsResponse>(
      `${CALL_SETTINGS}/calling-window`, { method: 'PUT', body: JSON.stringify(window) }, tenantId, accountId,
    );
    return { ok: true, value };
  } catch (err) {
    const raw = err && typeof err === 'object' ? (err as { details?: unknown }).details : undefined;
    const details = raw && typeof raw === 'object' ? (raw as { details?: unknown }).details : undefined;
    const byField = details && typeof details === 'object' ? (details as { fieldErrors?: unknown }).fieldErrors : undefined;
    const fieldErrors: Record<string, string> = {};
    if (byField && typeof byField === 'object') {
      for (const [field, messages] of Object.entries(byField as Record<string, unknown>)) {
        if (Array.isArray(messages) && typeof messages[0] === 'string') fieldErrors[field] = messages[0];
      }
    }
    const message = errorStatus(err) === null
      ? 'That didn’t save. Try again in a moment.'
      : err instanceof Error && err.message ? err.message : 'That didn’t save. Try again in a moment.';
    return { ok: false, fieldErrors, message };
  }
}

/**
 * The inbound routes that file unknown callers under campaign `campaignId` (`agency.supervise`),
 * asked before it is stopped or archived. Throws; the caller treats a failure as "none known"
 * and goes on, so a warning that could not be read never blocks Stop.
 */
export async function getCampaignInboundDefaultRoutes(
  campaignId: string,
  tenantId?: string,
  accountId?: string,
): Promise<AgencyCallSettingsRouteRef[]> {
  const body = await apiFetch<AgencyCampaignInboundDefaultRoutesResponse>(
    `${API_BASE}/proxy/agency/campaigns/${encodeURIComponent(campaignId)}/inbound-default-routes`, {}, tenantId, accountId,
  );
  return body.routes;
}
