import { useEffect, useId, useState } from 'react';
import { ErrorAlert } from '@magick-agency/web-ui/components/ErrorAlert';
import { getErrorMessage } from '@magick-agency/web-ui/errors';
import { useTenant } from '../../../contexts/TenantContext';
import { useCampaignAutomationsShown } from '../../../hooks/useCampaignAutomationsShown';
import { getCampaignAutomationRuns } from '../../../api/automationRuns';
import { AUTOMATION_RUNS_COPY } from '../../../utils/integrations/automationRunsCopy';
import type { AgencyAutomationRunRow } from '../../../types/automation-runs';
import { AutomationRunsTable } from './AutomationRunsTable';

/**
 * One call's automation runs on its Call page (`docs/integrations.md` §7, MV-RL6, MV-RL7): what
 * the campaign's rules sent after this call, read by the call's id (`attempt_id`), never on the
 * Call log's own list read. Offered where the campaign's Automations tab is
 * (`useCampaignAutomationsShown`); a call with no run shows nothing, so a campaign with no rules
 * keeps its Call page as it was. A call fires at most one run per rule, so one page holds them all.
 */
export function CallAutomationRuns({ campaignId, attemptId }: { campaignId: string; attemptId: string }) {
  const { tenantId, accountId, role } = useTenant();
  const shown = useCampaignAutomationsShown(campaignId, role);
  const headingId = useId();
  const [runs, setRuns] = useState<AgencyAutomationRunRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!shown || !tenantId || !accountId) return;
    let live = true;
    // Another call (or a retry): never show the previous answer while this one is read.
    setRuns(null);
    setError(null);
    getCampaignAutomationRuns(campaignId, { attemptId, limit: 100 }, tenantId, accountId)
      .then((page) => { if (live) setRuns(page.rows); })
      .catch((err: unknown) => { if (live) setError(getErrorMessage(err, AUTOMATION_RUNS_COPY.loadFailed)); });
    return () => { live = false; };
  }, [shown, campaignId, attemptId, tenantId, accountId, attempt]);

  if (!shown) return null;
  if (error) return <ErrorAlert message={error} onRetry={() => setAttempt((n) => n + 1)} />;
  if (!runs || runs.length === 0) return null;
  return (
    <section aria-labelledby={headingId} data-testid="call-automation-runs">
      <h2 id={headingId}>{AUTOMATION_RUNS_COPY.callTitle}</h2>
      <AutomationRunsTable runs={runs} caption={AUTOMATION_RUNS_COPY.callTitle} showContact={false} />
    </section>
  );
}
