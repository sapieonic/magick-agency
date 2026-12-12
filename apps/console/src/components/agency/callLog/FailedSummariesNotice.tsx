import { useCallback, useEffect, useRef, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { useToast } from '@magick-agency/web-ui/contexts/ToastContext';
import { ConfirmDialog } from '@magick-agency/web-ui/components/ConfirmDialog';
import { useAsyncResource } from '@magick-agency/web-ui/hooks/useAsyncResource';
import { useTenant } from '../../../contexts/TenantContext';
import { useGovernance } from '../../../contexts/GovernanceContext';
import { usePermission } from '../../../hooks/usePermission';
import { useFeatureFlagEnabled } from '../../../hooks/useFeatureFlagEnabled';
import { AGENCY_ANALYTICS_CAPABILITY } from '../../../utils/agencyCampaignRecording';
import { CALL_ANALYSIS_FLAG } from '../../../utils/consoleNav';
import { formatCount, plural } from '../../../utils/format/number';
import { AGENCY_ANALYSIS_RETRY_DAYS } from '../../../types/analysis-retry';
import { bulkRetryErrorMessage, getAnalysisFailures, retryFailedAnalyses } from '../../../api/analysisRetry';
import styles from './FailedSummariesNotice.module.css';

/** "1 call summary" / "12 call summaries", with Indian digit grouping. */
export function summariesPhrase(n: number): string {
  return plural(n, 'call summary', 'call summaries');
}

/**
 * Above a list of calls: how many of its calls' summaries could not be created in the last 30
 * days and can run again (failed, or expired on a call that has its recording now), and "Try them
 * again" (`docs/call-log.md` §11). A campaign's Call log asks about its campaign; All calls
 * (`campaignId: null`) about the whole account.
 *
 * Shown only to supervisors and above (`agency.supervise`, the routes' floor), only while the
 * tenant's call analysis flag and the account's analytics are on (nothing is asked otherwise),
 * and only when there is something to retry. Nothing shows while the count loads or when it
 * cannot be read: this is an offer, not a figure anyone checks. A count or a retry's answer for a
 * campaign the page has since left is dropped.
 */
export function FailedSummariesNotice({
  campaignId,
  onRetried,
}: {
  campaignId: string | null;
  /** The list reads its rows again, so the requeued calls read as pending where the list shows a summary. */
  onRetried: () => void;
}) {
  const { tenantId, accountId } = useTenant();
  const { isEnabled } = useGovernance();
  const supervise = usePermission('agency.supervise');
  const flagOn = useFeatureFlagEnabled(CALL_ANALYSIS_FLAG);
  const analyticsOn = isEnabled(AGENCY_ANALYTICS_CAPABILITY);
  const { showToast } = useToast();
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const allowed = supervise && flagOn && analyticsOn && Boolean(tenantId && accountId);

  // A new campaign is a new fetcher: the hook drops the old campaign's answer when it lands.
  const fetchCount = useCallback(
    async () => (await getAnalysisFailures(campaignId, tenantId ?? undefined, accountId ?? undefined)).retryable,
    [campaignId, tenantId, accountId],
  );
  const { data: retryable, loading, error, reload } = useAsyncResource(fetchCount, { initialData: 0, enabled: allowed });

  /** The campaign the page is on now: a retry that ends after a move says nothing on the new one. */
  const currentCampaign = useRef(campaignId);
  currentCampaign.current = campaignId;
  // A confirmation open on one campaign is not carried to the next.
  useEffect(() => setConfirming(false), [campaignId]);

  const retry = useCallback(async () => {
    setConfirming(false);
    setBusy(true);
    const askedFor = campaignId;
    try {
      const answer = await retryFailedAnalyses(campaignId, tenantId ?? undefined, accountId ?? undefined);
      if (currentCampaign.current !== askedFor) return;
      if (answer.requeued === 0) {
        showToast('No call summaries are left to try again.', 'success');
      } else {
        const left = answer.remaining > 0
          ? ` ${formatCount(answer.remaining)} more are left: try them once these have run.`
          : '';
        showToast(`${summariesPhrase(answer.requeued)} will be tried again, after new calls’ summaries.${left}`, 'success');
      }
      onRetried();
      await reload();
    } catch (err: unknown) {
      if (currentCampaign.current === askedFor) showToast(bulkRetryErrorMessage(err), 'error');
    } finally {
      setBusy(false);
    }
  }, [campaignId, tenantId, accountId, showToast, onRetried, reload]);

  if (!allowed || loading || error || retryable <= 0) return null;
  return (
    <>
      <div className={styles.notice} role="status" data-testid="failed-summaries-notice">
        <p className={styles.text}>
          {summariesPhrase(retryable)} could not be created in the last {AGENCY_ANALYSIS_RETRY_DAYS} days
          {campaignId ? ' in this campaign' : ''}.
        </p>
        <button
          type="button"
          className="btn-secondary"
          onClick={() => setConfirming(true)}
          disabled={busy}
          data-testid="failed-summaries-retry"
        >
          <RotateCcw size={14} aria-hidden="true" />
          {busy ? 'Trying again…' : 'Try them again'}
        </button>
      </div>
      {/* Outside the status region, so a reader does not announce the dialog as a status. */}
      <ConfirmDialog
        open={confirming}
        title="Try these summaries again?"
        message={`${summariesPhrase(retryable)} will be sent for summary again, after new calls’ summaries. Each one is charged like a new summary.`}
        confirmLabel="Try them again"
        onConfirm={() => void retry()}
        onCancel={() => setConfirming(false)}
      />
    </>
  );
}
