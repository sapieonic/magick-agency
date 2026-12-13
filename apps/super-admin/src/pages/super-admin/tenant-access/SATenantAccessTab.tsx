import { useCallback, useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import type { SuperAdminTenantAccess } from '@magick-agency/contracts/api/platform/super-admin';
import type { TenantAccessLevel } from '@magick-agency/contracts/api/platform/tenant-access';
import { LoadingSpinner } from '@magick-agency/web-ui/components/LoadingSpinner';
import { ErrorAlert } from '@magick-agency/web-ui/components/ErrorAlert';
import { StatusBadge } from '@magick-agency/web-ui/components/StatusBadge';
import { useAsyncResource } from '@magick-agency/web-ui/hooks/useAsyncResource';
import { getTenantAccess } from '../../../api/super-admin';
import { formatDateTime } from '../../../utils/operatorCopy';
import { TenantAccessForm } from './TenantAccessForm';
import { OnHoldBadge } from './OnHoldBadge';
import { REASON_LABELS, holdStartedNote } from './tenantAccessCopy';
import pageStyles from '../SATenantDetailPage.module.css';
import styles from './TenantAccess.module.css';

/**
 * The tenant page's Access tab (docs/tenant-access.md §8.1): where the account stands,
 * and the form that puts it on hold, changes the hold's text or restores it. Every save
 * answers the stored row, which replaces what is shown with no second read; `onChanged` hands
 * the page the saved level for its header chip.
 */
export function SATenantAccessTab({ tenantId, tenantName, onChanged }: {
  tenantId: string;
  tenantName: string;
  onChanged?: (level: TenantAccessLevel) => void;
}) {
  const fetchAccess = useCallback(() => getTenantAccess(tenantId), [tenantId]);
  const { data, loading, error, reload } = useAsyncResource<SuperAdminTenantAccess | null>(fetchAccess, {
    initialData: null,
    errorMessage: 'Failed to load access',
  });
  // The row the last save answered. It stands in for the loaded one until a newer load lands.
  const [stored, setStored] = useState<{ access: SuperAdminTenantAccess; over: typeof data } | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const access = stored && stored.over === data ? stored.access : data;

  if (loading && !access) return <LoadingSpinner size="sm" />;
  if (error && !access) return <ErrorAlert message={error} onRetry={() => void reload()} />;
  if (!access) return null;

  const onHold = access.level !== 'active';

  return (
    <div className={pageStyles.section}>
      <div className={pageStyles.sectionHeader}>
        <h2><ShieldAlert size={18} /> Access</h2>
      </div>

      <div className={styles.summary} data-testid="tenant-access-summary">
        {onHold ? (
          <>
            <OnHoldBadge />
            <span>Read-only since {formatDateTime(access.since)}</span>
            {access.reason && <span>Reason: {REASON_LABELS[access.reason]}</span>}
            <span>Set by {access.set_by?.email ?? 'a removed super-admin'}</span>
            {access.internal_note && (
              <span className={styles.summaryNote}>Internal note: {access.internal_note}</span>
            )}
          </>
        ) : (
          <>
            <StatusBadge label="Active" color="var(--success)" status="active" />
            <span>Full access.</span>
          </>
        )}
      </div>

      {saved && <div className={pageStyles.success} role="status">{saved}</div>}

      <TenantAccessForm
        key={access.updated_at ?? 'active'}
        tenantId={tenantId}
        tenantName={tenantName}
        access={access}
        onSaved={(next, note) => {
          setStored({ access: next, over: data });
          setSaved(note.restored
            ? 'Full access restored. Paused campaigns stay paused until a supervisor resumes them.'
            : note.campaignsPaused !== null ? holdStartedNote(note.campaignsPaused) : 'Changes saved.');
          onChanged?.(next.level);
        }}
      />
    </div>
  );
}
