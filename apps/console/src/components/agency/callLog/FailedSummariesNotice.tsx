import { useCallback, useEffect, useRef, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { useToast } from '@magick-agency/web-ui/contexts/ToastContext';
import { ConfirmDialog } from '@magick-agency/web-ui/components/ConfirmDialog';
import { useTenant } from '../../../contexts/TenantContext';
import { useGovernance } from '../../../contexts/GovernanceContext';
import { usePermission } from '../../../hooks/usePermission';
import { useFeatureFlagEnabled } from '../../../hooks/useFeatureFlagEnabled';
import { AGENCY_ANALYTICS_CAPABILITY } from '../../../utils/agencyCampaignRecording';
import { CALL_ANALYSIS_FLAG } from '../../../utils/consoleNav';
import { bulkRetryErrorMessage, getAnalysisFailures, retryFailedAnalyses } from '../../../api/analysisRetry';
import styles from './FailedSummariesNotice.module.css';

/** "1 call summary" / "12 call summaries", with Indian digit grouping. */
export function summariesPhrase(n: number): string {
  return `${n.toLocaleString('en-IN')} call ${n === 1 ? 'summary' : 'summaries'}`;
}

/**
 * Above a list of calls: how many of its calls' summaries could not be created in the last 30
 * days and can run again (failed, or expired on a call that has its recording now), and "Try them
 * again" (`docs/call-log.md` §11). A campaign's Call log asks about its campaign; All calls
 * (`campaignId: null`) about the whole account.
 *
 * Shown only to supervisors and above (`agency.supervise`, the routes' floor), only while the
 * tenant's call analysis flag and the account's analytics are on (nothing is asked otherwise),
 * and only when there is something to retry. A count that cannot be read shows nothing: this is
 * an offer, not a figure anyone checks. An answer for a campaign or account the page has since
 * left is dropped.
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
  const [retryable, setRetryable] = useState(0);
  const [days, setDays] = useState(30);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const allowed = supervise && flagOn && analyticsOn && Boolean(tenantId && accountId);
  /** The scope the page is on now; an answer read for another is dropped. */
  const scopeKey = `${tenantId}|${accountId}|${campaignId ?? ''}`;
  const currentScope = useRef(scopeKey);
  currentScope.current = scopeKey;

  const count = useCallback(async () => {
    if (!allowed) {
      setRetryable(0);
      return;
    }
    const askedFor = scopeKey;
    try {
      const answer = await getAnalysisFailures(campaignId, tenantId ?? undefined, accountId ?? undefined);
      if (currentScope.current !== askedFor) return;
      setRetryable(answer.retryable);
      setDays(answer.days);
    } catch {
      if (currentScope.current === askedFor) setRetryable(0);
    }
  }, [allowed, scopeKey, campaignId, tenantId, accountId]);

  useEffect(() => {
    // A move to another campaign or account drops the previous count at once.
    setRetryable(0);
    setConfirming(false);
    void count();
  }, [count]);

  const retry = useCallback(async () => {
    setConfirming(false);
    setBusy(true);
    const askedFor = scopeKey;
    try {
      const answer = await retryFailedAnalyses(campaignId, tenantId ?? undefined, accountId ?? undefined);
      // The page moved on while it ran: the retry happened, but this list is no longer its list.
      if (currentScope.current !== askedFor) return;
      if (answer.requeued === 0) {
        showToast('No call summaries are left to try again.', 'success');
      } else if (answer.remaining > 0) {
        showToast(
          `${summariesPhrase(answer.requeued)} will be tried again, after new calls’ summaries. `
            + `${answer.remaining.toLocaleString('en-IN')} more are left: try them once these have run.`,
          'success',
        );
      } else {
        showToast(`${summariesPhrase(answer.requeued)} will be tried again, after new calls’ summaries.`, 'success');
      }
      onRetried();
      await count();
    } catch (err: unknown) {
      if (currentScope.current === askedFor) showToast(bulkRetryErrorMessage(err), 'error');
    } finally {
      setBusy(false);
    }
  }, [scopeKey, campaignId, tenantId, accountId, showToast, onRetried, count]);

  if (!allowed || retryable <= 0) return null;
  return (
    <>
      <div className={styles.notice} role="status" data-testid="failed-summaries-notice">
        <p className={styles.text}>
          {summariesPhrase(retryable)} could not be created in the last {days} days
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
