import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ClipboardList, Users } from 'lucide-react';
import { PageHeader } from '@magick-agency/web-ui/components/PageHeader';
import { LoadingSpinner } from '@magick-agency/web-ui/components/LoadingSpinner';
import { EmptyState } from '@magick-agency/web-ui/components/EmptyState';
import { useTenant } from '../../contexts/TenantContext';
import { useFeatureFlagEnabled } from '../../hooks/useFeatureFlagEnabled';
import { useCompareRead } from '../../hooks/useCompareRead';
import { hasPermission } from '../../utils/permissions';
import { coachingErrors, listCoachingPlans } from '../../api/coaching';
import { browserZone } from '../../utils/reports/reportWindow';
import { CapabilityUnavailable } from '../../components/common/CapabilityUnavailable';
import { CompareReadError } from '../../components/agency/compare/CompareReadError';
import { TALKING_STYLE_FLAG, coachingPlanPath } from '../../utils/coaching/coachingFlag';
import { FACET_COPY, PLAN, STATES, dayWords, instantDayWords, planListStatusWords } from '../../utils/coaching/copy';
import compareStyles from '../../components/agency/compare/Compare.module.css';
import styles from '../../components/agency/coaching/Coaching.module.css';

/**
 * S5, the Plans list (`docs/talking-style.md` §8.8): every coaching plan of the account, newest
 * first, with its agent, campaign, focus, start, review date and status ("Week 2", "Review due",
 * "Completed"). Supervisors only, behind the flag, as Coaching.
 */
export default function CoachingPlansPage() {
  const { role, tenantId, accountId } = useTenant();
  const enabled = useFeatureFlagEnabled(TALKING_STYLE_FLAG);
  if (role === undefined) return <LoadingSpinner />;
  if (!enabled) return <CapabilityUnavailable />;
  if (!hasPermission(role, 'agency.supervise')) {
    return <EmptyState icon={<Users size={32} />} title={STATES.supervisorsOnly} description={STATES.supervisorsOnlySub} />;
  }
  if (!tenantId || !accountId) return <LoadingSpinner />;
  return <CoachingPlansView tenantId={tenantId} accountId={accountId} />;
}

export function CoachingPlansView({ tenantId, accountId, now }: { tenantId: string; accountId: string; now?: Date }) {
  // The reader's zone: a plan is due for review on its date where the reader is, and started on its day there.
  const [zone] = useState(browserZone);
  const read = useCompareRead(`${tenantId}/${accountId}/${zone}`, (signal) => listCoachingPlans({ timezone: zone }, tenantId, accountId, signal));
  const plans = read.data?.plans ?? null;
  const at = now ?? new Date();
  return (
    <div className={compareStyles.page}>
      <PageHeader title={PLAN.listTitle} subtitle={PLAN.listSub} />
      {read.status === 'error' ? <CompareReadError error={read.error} onRetry={read.retry} fallback="The plans couldn’t be loaded." errors={coachingErrors} /> : null}
      {plans === null && read.status !== 'error' ? <LoadingSpinner /> : null}
      {plans !== null && plans.length === 0 ? <EmptyState icon={<ClipboardList size={32} />} title={PLAN.empty} description={PLAN.emptySub} /> : null}
      {plans !== null && plans.length > 0 ? (
        <section className={compareStyles.card} aria-label={PLAN.listTitle}>
          <div className={compareStyles.tableWrap}>
            <table className={styles.planTable} data-testid="coaching-plans">
              <thead>
                <tr>
                  <th scope="col">{PLAN.columns.agent}</th>
                  <th scope="col">{PLAN.columns.campaign}</th>
                  <th scope="col">{PLAN.columns.focus}</th>
                  <th scope="col">{PLAN.columns.started}</th>
                  <th scope="col">{PLAN.columns.review}</th>
                  <th scope="col">{PLAN.columns.status}</th>
                </tr>
              </thead>
              <tbody>
                {plans.map((p) => {
                  const status = planListStatusWords(p.status, p.review_due, p.created_at, at, zone);
                  return (
                    <tr key={p.id} data-testid="coaching-plan-row">
                      <th scope="row">
                        <Link to={coachingPlanPath(p.id)}>{p.agent_name ?? 'An agent'}</Link>
                      </th>
                      <td>{p.campaign_name}</td>
                      <td>{p.focus_facets.map((f) => FACET_COPY[f].name).join(' · ')}</td>
                      <td>{instantDayWords(p.created_at, zone)}</td>
                      <td>{dayWords(p.review_on)}</td>
                      <td>
                        <span className={styles.statusChip} data-tone={p.review_due && p.status === 'active' ? 'due' : undefined}>
                          {status}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}
    </div>
  );
}
