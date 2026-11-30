import { useCallback, useId } from 'react';
import { ErrorAlert } from '@magick-agency/web-ui/components/ErrorAlert';
import { getErrorMessage } from '@magick-agency/web-ui/errors';
import { useAsyncResource } from '@magick-agency/web-ui/hooks/useAsyncResource';
import { useTenant } from '../../../contexts/TenantContext';
import { useCampaignAutomationsShown } from '../../../hooks/useCampaignAutomationsShown';
import { getCampaignAutomationRuns } from '../../../api/automationRuns';
import { AUTOMATION_RUNS_COPY } from '../../../utils/integrations/automationRunsCopy';
import type { AgencyAutomationRunRow } from '../../../types/automation-runs';
import { AutomationRunsTable } from './AutomationRunsTable';

/**
 * One call's automation runs on its Call page (`docs/integrations.md` §7, MV61, MV62): what
 * the campaign's rules sent after this call, read by the call's id (`attempt_id`), never on the
 * Call log's own list read. Offered where the campaign's Automations tab is
 * (`useCampaignAutomationsShown`); a call with no run shows nothing, so a campaign with no rules
 * keeps its Call page as it was. A call fires at most one run per rule, so one page holds them all.
 */
export function CallAutomationRuns({ campaignId, attemptId }: { campaignId: string; attemptId: string }) {
  const { tenantId, accountId, role } = useTenant();
  const shown = useCampaignAutomationsShown(campaignId, role);
  const headingId = useId();
  const fetcher = useCallback(async (): Promise<AgencyAutomationRunRow[]> => {
    try {
      return (await getCampaignAutomationRuns(campaignId, { attemptId, limit: 100 }, tenantId!, accountId!)).rows;
    } catch (err) {
      throw new Error(getErrorMessage(err, AUTOMATION_RUNS_COPY.loadFailed));
    }
  }, [campaignId, attemptId, tenantId, accountId]);
  const runs = useAsyncResource(fetcher, { initialData: [], enabled: shown && !!tenantId && !!accountId });

  if (!shown) return null;
  if (runs.error) return <ErrorAlert message={runs.error} onRetry={() => void runs.reload()} />;
  // Another call (or a retry): never the previous answer while this one is read.
  if (runs.loading || runs.data.length === 0) return null;
  return (
    <section aria-labelledby={headingId} data-testid="call-automation-runs">
      <h2 id={headingId}>{AUTOMATION_RUNS_COPY.callTitle}</h2>
      <AutomationRunsTable runs={runs.data} caption={AUTOMATION_RUNS_COPY.callTitle} showContact={false} />
    </section>
  );
}
