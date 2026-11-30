import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { MessageSquare, RefreshCw } from 'lucide-react';
import { EmptyState } from '@magick-agency/web-ui/components/EmptyState';
import { ErrorAlert } from '@magick-agency/web-ui/components/ErrorAlert';
import { LoadingSpinner } from '@magick-agency/web-ui/components/LoadingSpinner';
import { getErrorMessage } from '@magick-agency/web-ui/errors';
import { useTenant } from '../../contexts/TenantContext';
import { useCampaignCrumbs } from '../../hooks/useCampaignCrumbs';
import { useFeatureFlagEnabled } from '../../hooks/useFeatureFlagEnabled';
import { getCampaignAutomationRuns } from '../../api/automationRuns';
import { FiltersCard } from '../../components/agency/FiltersCard';
import { MultiSelectFilter } from '../../components/agency/MultiSelectFilter';
import { AutomationRunsTable } from '../../components/agency/automations/AutomationRunsTable';
import { AUTOMATIONS_FLAG } from '../../utils/integrations/automationsFlag';
import {
  AUTOMATION_RUNS_COPY,
  AUTOMATION_RUN_FILTER_LABELS,
  AUTOMATION_RUN_STATUS_LABELS,
  AUTOMATION_RUN_STATUS_ORDER,
} from '../../utils/integrations/automationRunsCopy';
import { CampaignWorkspace } from './campaign-detail/CampaignWorkspace';
import type { AgencyCampaign } from '../../types/agency-campaign';
import type { AgencyActionRunStatus, AgencyAutomationRunRow } from '../../types/automation-runs';
import spine from '../../components/agency/SpineListLayout.module.css';

/** Rows per read. */
export const AUTOMATION_RUNS_PAGE_SIZE = 50;

/**
 * `/agency/campaigns/:id/automations`: the campaign's automation run log (`docs/integrations.md`
 * §7, MV62), newest first, in the campaign's workspace with Automations marked in the bar.
 * Filters for status and rule; Show more pages on the server's cursor. Readable whatever the
 * automations flag says (MV57): with it off, a line says nothing new is sent.
 */
export default function AgencyCampaignAutomationsPage() {
  const { id } = useParams<{ id: string }>();
  if (!id) return null;
  return (
    <CampaignWorkspace campaignId={id} active="automations">
      {(campaign) => <AutomationsSection campaignId={id} campaign={campaign} />}
    </CampaignWorkspace>
  );
}

interface Filters {
  statuses: AgencyActionRunStatus[];
  ruleId: string;
}

const NO_FILTERS: Filters = { statuses: [], ruleId: '' };

/** The rules to filter by: the campaign's own, then any a run names that the campaign no longer has. */
export function ruleFilterOptions(
  campaign: Pick<AgencyCampaign, 'automation_rules'> | null,
  runs: readonly Pick<AgencyAutomationRunRow, 'rule_id' | 'rule_name'>[],
): Array<{ value: string; label: string }> {
  const options = new Map<string, string>();
  for (const rule of campaign?.automation_rules ?? []) options.set(rule.id, rule.name?.trim() || rule.id);
  for (const run of runs) if (!options.has(run.rule_id)) options.set(run.rule_id, run.rule_name ?? run.rule_id);
  return [...options].map(([value, label]) => ({ value, label }));
}

function AutomationsSection({ campaignId, campaign }: { campaignId: string; campaign: AgencyCampaign | null }) {
  const { tenantId, accountId } = useTenant();
  useCampaignCrumbs(campaignId, campaign, 'automations');
  const flagOn = useFeatureFlagEnabled(AUTOMATIONS_FLAG);
  const ruleSelectId = useId();
  const headingId = useId();

  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [rows, setRows] = useState<AgencyAutomationRunRow[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** A slow first page never lands under a newer filter's rows. */
  const seq = useRef(0);

  const read = useCallback((active: Filters, after?: string) => getCampaignAutomationRuns(campaignId, {
    statuses: active.statuses,
    ...(active.ruleId ? { ruleId: active.ruleId } : {}),
    ...(after ? { cursor: after } : {}),
    limit: AUTOMATION_RUNS_PAGE_SIZE,
  }, tenantId ?? undefined, accountId ?? undefined), [campaignId, tenantId, accountId]);

  const load = useCallback(async (active: Filters) => {
    if (!tenantId || !accountId) return;
    const mine = ++seq.current;
    setLoading(true);
    setError(null);
    // A first page drops what the last filters read, so a failed read never leaves their rows and
    // cursor under the new filters (Show more would page the old list).
    setRows([]);
    setCursor(null);
    try {
      const page = await read(active);
      if (mine !== seq.current) return;
      setRows(page.rows);
      setCursor(page.next_cursor);
    } catch (err: unknown) {
      if (mine !== seq.current) return;
      setError(getErrorMessage(err, AUTOMATION_RUNS_COPY.loadFailed));
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [read, tenantId, accountId]);

  useEffect(() => {
    void load(filters);
  }, [load, filters]);

  const loadMore = useCallback(async () => {
    if (!cursor || loadingMore) return;
    const mine = seq.current;
    setLoadingMore(true);
    try {
      const page = await read(filters, cursor);
      if (mine !== seq.current) return;
      setRows((held) => [...held, ...page.rows]);
      setCursor(page.next_cursor);
    } catch (err: unknown) {
      if (mine === seq.current) setError(getErrorMessage(err, AUTOMATION_RUNS_COPY.loadFailed));
    } finally {
      setLoadingMore(false);
    }
  }, [cursor, loadingMore, read, filters]);

  const ruleOptions = useMemo(() => ruleFilterOptions(campaign, rows), [campaign, rows]);
  const statusOptions = AUTOMATION_RUN_STATUS_ORDER.map((value) => ({ value, label: AUTOMATION_RUN_FILTER_LABELS[value] ?? AUTOMATION_RUN_STATUS_LABELS[value] }));
  const filtered = filters.statuses.length > 0 || filters.ruleId !== '';
  const activeCount = (filters.statuses.length > 0 ? 1 : 0) + (filters.ruleId ? 1 : 0);

  return (
    <section aria-labelledby={headingId} data-testid="automations-section">
      <div className={spine.header}>
        <div className={spine.headerCopy}>
          <span className={spine.titleIcon} aria-hidden="true"><MessageSquare size={18} /></span>
          <div>
            <h2 id={headingId} className={spine.title}>{AUTOMATION_RUNS_COPY.title}</h2>
            <p>{AUTOMATION_RUNS_COPY.description}</p>
          </div>
        </div>
        <div className={spine.actions}>
          <button
            type="button"
            className={`btn-secondary ${spine.actionButton}`}
            onClick={() => void load(filters)}
            disabled={loading}
          >
            <RefreshCw size={14} aria-hidden="true" />
            {AUTOMATION_RUNS_COPY.refresh}
          </button>
        </div>
      </div>

      {!flagOn && <p role="note" data-testid="automations-flag-off">{AUTOMATION_RUNS_COPY.flagOff}</p>}

      <FiltersCard activeCount={activeCount}>
        <div className={spine.fieldRow}>
          <div className={spine.multiSelectRow}>
            <MultiSelectFilter
              label={AUTOMATION_RUNS_COPY.statusFilter}
              options={statusOptions}
              selected={filters.statuses}
              onToggle={(value) => setFilters((f) => ({
                ...f,
                statuses: f.statuses.includes(value as AgencyActionRunStatus)
                  ? f.statuses.filter((s) => s !== value)
                  : [...f.statuses, value as AgencyActionRunStatus],
              }))}
              onClear={() => setFilters((f) => ({ ...f, statuses: [] }))}
            />
          </div>
          <div className={spine.field}>
            <label htmlFor={ruleSelectId} className={spine.fieldLabel}>{AUTOMATION_RUNS_COPY.ruleFilter}</label>
            <select
              id={ruleSelectId}
              className={spine.fieldInput}
              value={filters.ruleId}
              onChange={(e) => setFilters((f) => ({ ...f, ruleId: e.target.value }))}
              data-testid="automations-rule-filter"
            >
              <option value="">{AUTOMATION_RUNS_COPY.allRules}</option>
              {ruleOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </div>
        </div>
      </FiltersCard>

      {error && <ErrorAlert message={error} onRetry={() => void load(filters)} />}

      {loading ? (
        <LoadingSpinner />
      ) : rows.length === 0 && !error ? (
        filtered ? (
          <EmptyState
            title={AUTOMATION_RUNS_COPY.noMatchTitle}
            action={(
              <button type="button" className="btn-secondary" onClick={() => setFilters(NO_FILTERS)}>
                {AUTOMATION_RUNS_COPY.clear}
              </button>
            )}
          />
        ) : (
          <EmptyState
            icon={<MessageSquare size={28} />}
            title={AUTOMATION_RUNS_COPY.emptyTitle}
            description={AUTOMATION_RUNS_COPY.emptyBody}
          />
        )
      ) : rows.length > 0 ? (
        <>
          <AutomationRunsTable runs={rows} caption={AUTOMATION_RUNS_COPY.title} />
          {cursor && (
            <div className={spine.more}>
              <button type="button" className="btn-secondary" onClick={() => void loadMore()} disabled={loadingMore}>
                {loadingMore ? AUTOMATION_RUNS_COPY.loadingMore : AUTOMATION_RUNS_COPY.loadMore}
              </button>
            </div>
          )}
        </>
      ) : null}
    </section>
  );
}
