import { useState } from 'react';
import { MessageSquareText } from 'lucide-react';
import { PageHeader } from '@magick-agency/web-ui/components/PageHeader';
import { EmptyState } from '@magick-agency/web-ui/components/EmptyState';
import { LoadingSpinner } from '@magick-agency/web-ui/components/LoadingSpinner';
import { PageDescription } from '../../components/common/PageDescription';
import { CapabilityUnavailable } from '../../components/common/CapabilityUnavailable';
import { CompareReadError } from '../../components/agency/compare/CompareReadError';
import { useTenant } from '../../contexts/TenantContext';
import { usePermission } from '../../hooks/usePermission';
import { useFeatureFlagEnabled } from '../../hooks/useFeatureFlagEnabled';
import { useCompareRead } from '../../hooks/useCompareRead';
import { coachingErrors, getCoachingSettings } from '../../api/coaching';
import { browserZone } from '../../utils/reports/reportWindow';
import { TALKING_STYLE_FLAG } from '../../utils/coaching/coachingFlag';
import { SETTINGS, analysedThisWeekWords } from '../../utils/coaching/copy';
import compareStyles from '../../components/agency/compare/Compare.module.css';
import coachingStyles from '../../components/agency/coaching/Coaching.module.css';
import styles from './ListeningSettingsPage.module.css';

/**
 * Settings › Talking style (`docs/talking-style.md` §8.12): read-only, offered only with the flag
 * on. That it is on for the organisation (the platform's administrators turn it on, per tenant
 * only, TS4), which calls are read (the sample), the daily limit spread through the day and
 * today's use, and each campaign's recording and analysed share this week. No backfill button in
 * this release (phase 4).
 */
export default function TalkingStyleSettingsPage() {
  const supervise = usePermission('agency.supervise');
  const enabled = useFeatureFlagEnabled(TALKING_STYLE_FLAG);
  const { tenantId, accountId, activeTenant } = useTenant();
  const [zone] = useState(browserZone);
  const key = enabled && supervise && tenantId && accountId ? `${tenantId}/${accountId}/${zone}` : null;
  const read = useCompareRead(key, (signal) => getCoachingSettings(zone, tenantId!, accountId!, signal));

  if (!enabled) return <CapabilityUnavailable />;
  if (!supervise) {
    return (
      <div className={styles.page}>
        <PageHeader title={SETTINGS.title} />
        <EmptyState icon={<MessageSquareText size={22} />} title={SETTINGS.title} description={SETTINGS.forbidden} />
      </div>
    );
  }
  const data = read.data;
  return (
    <div className={styles.page}>
      <PageHeader title={SETTINGS.title} />
      <PageDescription pageKey="talking-style-settings" description={SETTINGS.description} />
      <section className="card" aria-labelledby="talking-style-state">
        <h2 className={styles.cardTitle} id="talking-style-state">
          {SETTINGS.title}
        </h2>
        <p className={styles.state} data-testid="talking-style-on">
          {SETTINGS.on(activeTenant?.name ?? null)}
        </p>
        <p className={styles.detail}>{SETTINGS.who}</p>
        {data ? (
          <>
            <p className={styles.detail} data-testid="talking-style-calls-read">
              {SETTINGS.callsRead(data.sample_percent)}
            </p>
            <p className={styles.detail} data-testid="talking-style-limit">
              {SETTINGS.limit(data.daily_cap, data.used_today, data.used_today_account, data.cap_timezone)}
            </p>
          </>
        ) : null}
      </section>
      {read.status === 'error' ? <CompareReadError error={read.error} onRetry={read.retry} fallback={SETTINGS.failed} errors={coachingErrors} /> : null}
      {!data && read.status !== 'error' ? <LoadingSpinner /> : null}
      {data ? (
        <section className="card" aria-labelledby="talking-style-campaigns">
          <h2 className={styles.cardTitle} id="talking-style-campaigns">
            {SETTINGS.campaignsTitle}
          </h2>
          {data.campaigns.length === 0 ? (
            <p className={styles.detail}>{SETTINGS.noCampaigns}</p>
          ) : (
            <div className={compareStyles.tableWrap}>
              <table className={coachingStyles.planTable} data-testid="talking-style-campaigns">
                <thead>
                  <tr>
                    <th scope="col">{SETTINGS.campaign}</th>
                    <th scope="col">{SETTINGS.recorded}</th>
                    <th scope="col">{SETTINGS.analysed}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.campaigns.map((c) => (
                    <tr key={c.campaign_id}>
                      <th scope="row">{c.name}</th>
                      <td>{c.records_calls ? SETTINGS.yes : SETTINGS.no}</td>
                      <td>{analysedThisWeekWords(c.scored_this_week, c.conversations_this_week)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : null}
    </div>
  );
}
