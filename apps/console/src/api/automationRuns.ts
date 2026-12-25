import { API_BASE } from '../config';
import { apiFetch } from './client';
import type { AgencyAutomationRunStatusFilter, AgencyAutomationRunsPage } from '../types/automation-runs';
import type { AgencyCampaignAutomationChecksResponse } from '../types/integrations';

/**
 * A campaign's automation run log (`docs/integrations.md` §7, "Routes and wire", MV56–MV63).
 *
 *   GET /proxy/agency/campaigns/:id/automation-runs → AgencyAutomationRunsPage
 *
 * `agency.supervise`, as the Call log. Readable whatever `agency_automations_enabled` says
 * (MV57). Throws like the console's other list reads; the page shows the failure.
 */
export interface AutomationRunsOptions {
  /** One or more statuses; none is every status. Sent repeated, as the spine lists send theirs. */
  statuses?: readonly AgencyAutomationRunStatusFilter[];
  ruleId?: string;
  /** One call's runs (the attempt's Call page). */
  attemptId?: string;
  cursor?: string;
  limit?: number;
}

export function getCampaignAutomationRuns(
  campaignId: string,
  options: AutomationRunsOptions = {},
  tenantId?: string,
  accountId?: string,
): Promise<AgencyAutomationRunsPage> {
  const qs = new URLSearchParams();
  for (const status of options.statuses ?? []) qs.append('status', status);
  if (options.ruleId) qs.set('rule_id', options.ruleId);
  if (options.attemptId) qs.set('attempt_id', options.attemptId);
  if (options.cursor) qs.set('cursor', options.cursor);
  if (options.limit !== undefined) qs.set('limit', String(options.limit));
  const text = qs.toString();
  return apiFetch<AgencyAutomationRunsPage>(
    `${API_BASE}/proxy/agency/campaigns/${encodeURIComponent(campaignId)}/automation-runs${text ? `?${text}` : ''}`,
    {},
    tenantId,
    accountId,
  );
}

/**
 * Each enabled automation rule of a campaign, checked (MV168): whether what it starts can run now,
 * and whether the rule still matches it. At most a minute old; empty with the flag off.
 *
 *   GET /proxy/agency/campaigns/:id/automation-checks → AgencyCampaignAutomationChecksResponse
 */
export function getCampaignAutomationChecks(campaignId: string, tenantId?: string, accountId?: string): Promise<AgencyCampaignAutomationChecksResponse> {
  return apiFetch<AgencyCampaignAutomationChecksResponse>(
    `${API_BASE}/proxy/agency/campaigns/${encodeURIComponent(campaignId)}/automation-checks`,
    {},
    tenantId,
    accountId,
  );
}
