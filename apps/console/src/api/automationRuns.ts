import { API_BASE } from '../config';
import { apiFetch } from './client';
import type { AgencyActionRunStatus, AgencyAutomationRunsPage } from '../types/automation-runs';

/**
 * A campaign's automation run log (`docs/integrations.md` §7, "Routes and wire", MV-RL1–MV-RL8).
 *
 *   GET /proxy/agency/campaigns/:id/automation-runs → AgencyAutomationRunsPage
 *
 * `agency.supervise`, as the Call log. Readable whatever `agency_automations_enabled` says
 * (MV-RL2). Throws like the console's other list reads; the page shows the failure.
 */
export interface AutomationRunsOptions {
  /** One or more statuses; none is every status. Sent repeated, as the spine lists send theirs. */
  statuses?: readonly AgencyActionRunStatus[];
  ruleId?: string;
  /** One call's runs (the attempt's Call page). */
  attemptId?: string;
  /** Inclusive, ISO-8601, on when the rule fired. */
  from?: string;
  to?: string;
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
  if (options.from) qs.set('from', options.from);
  if (options.to) qs.set('to', options.to);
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
