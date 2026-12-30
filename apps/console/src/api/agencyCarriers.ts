import { API_BASE } from '../config';
import { apiFetch } from './client';
import type { AgencyCarriersResponse } from '../types/agency-campaign';

/**
 * `GET /proxy/agency/carriers` (`agency.campaigns.write`): the carrier accounts this
 * tenant's campaigns may dial on, the service's own first, then the tenant's own accounts, each
 * with what it can do (`supports_predictive`, `supports_machine_detection`, `supports_recording`), and whether the
 * server runs media workers (`media_workers`, PD5): what New campaign and Settings need to say
 * why Predictive cannot be chosen (docs/predictive.md §3).
 * Takes `accountId` like every `/proxy/agency` call (see `api/agencyCampaigns.ts`).
 */
export async function listAgencyCarriers(tenantId: string, accountId: string): Promise<AgencyCarriersResponse> {
  return apiFetch<AgencyCarriersResponse>(`${API_BASE}/proxy/agency/carriers`, {}, tenantId, accountId);
}
