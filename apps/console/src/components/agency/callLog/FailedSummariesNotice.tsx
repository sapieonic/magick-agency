import { useCallback, useEffect, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { useToast } from '@magick-agency/web-ui/contexts/ToastContext';
import { ConfirmDialog } from '@magick-agency/web-ui/components/ConfirmDialog';
import { useTenant } from '../../../contexts/TenantContext';
import { useGovernance } from '../../../contexts/GovernanceContext';
import { usePermission } from '../../../hooks/usePermission';
import { AGENCY_ANALYTICS_CAPABILITY } from '../../../utils/agencyCampaignRecording';
import { bulkRetryErrorMessage, getAnalysisFailures, retryFailedAnalyses } from '../../../api/analysisRetry';
import styles from './FailedSummariesNotice.module.css';

/** "1 call summary" / "12 call summaries", with Indian digit grouping. */
export function summariesPhrase(n: number): string {
  return `${n.toLocaleString('en-IN')} call ${n === 1 ? 'summary' : 'summaries'}`;
}

/**
 * Above a list of calls: how many of its calls' summaries failed in the last 30 days and can run
 * again, and "Try them again" (`docs/call-log.md` §11). A campaign's Call log asks about its
 * campaign; All calls (`campaignId: null`) about the whole account.
 *
 * Shown only to supervisors and above (`agency.supervise`, the routes' floor), only while the
 * account's analytics is on, and only when there is something to retry. A count that cannot be
 * read shows nothing: this is an offer, not a figure anyone checks.
 */
export function FailedSummariesNotice({
  campaignId,
  onRetried,
}: {
  campaignId: string | null;
  /** The list reads its rows again, so their Summary column shows the requeued calls as pending. */
  onRetried: () => void;
}) {
  const { tenantId, accountId } = useTenant();
  const { isEnabled } = useGovernance();
  const supervise = usePermission('agency.supervise');
  const analyticsOn = isEnabled(AGENCY_ANALYTICS_CAPABILITY);
  const { showToast } = useToast();
  const [retryable, setRetryable] = useState(0);
  const [days, setDays] = useState(30);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const allowed = supervise && analyticsOn && Boolean(tenantId && accountId);

  const count = useCallback(async () => {
    if (!allowed) {
      setRetryable(0);
      return;
    }
    try {
      const answer = await getAnalysisFailures(campaignId, tenantId ?? undefined, accountId ?? undefined);
      setRetryable(answer.retryable);
      setDays(answer.days);
    } catch {
      setRetryable(0);
    }
  }, [allowed, campaignId, tenantId, accountId]);

  useEffect(() => {
    // A move to another campaign or account drops the previous count at once.
    setRetryable(0);
    void count();
  }, [count]);

  const retry = useCallback(async () => {
    setConfirming(false);
    setBusy(true);
    try {
      const answer = await retryFailedAnalyses(campaignId, tenantId ?? undefined, accountId ?? undefined);
      if (answer.requeued === 0) {
        showToast('No failed call summaries are left to try again.', 'success');
      } else if (answer.remaining > 0) {
        showToast(
          `${summariesPhrase(answer.requeued)} will be tried again. ${answer.remaining.toLocaleString('en-IN')} more are left: press Try them again once these finish.`,
          'success',
        );
      } else {
        showToast(`${summariesPhrase(answer.requeued)} will be tried again. They take a few minutes.`, 'success');
      }
      onRetried();
      await count();
    } catch (err: unknown) {
      showToast(bulkRetryErrorMessage(err), 'error');
    } finally {
      setBusy(false);
    }
  }, [campaignId, tenantId, accountId, showToast, onRetried, count]);

  if (!allowed || retryable <= 0) return null;
  return (
    <div className={styles.notice} role="status" data-testid="failed-summaries-notice">
      <p className={styles.text}>
        {summariesPhrase(retryable)} failed in the last {days} days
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
      <ConfirmDialog
        open={confirming}
        title="Try failed summaries again?"
        message={`${summariesPhrase(retryable)} will be sent for summary again. Each one is charged like a new summary.`}
        confirmLabel="Try them again"
        onConfirm={() => void retry()}
        onCancel={() => setConfirming(false)}
      />
    </div>
  );
}
