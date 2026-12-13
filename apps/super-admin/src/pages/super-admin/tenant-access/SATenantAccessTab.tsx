import { useCallback, useEffect, useRef, useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import type { SuperAdminTenantAccess } from '@magick-agency/contracts/api/platform/super-admin';
import { LoadingSpinner } from '@magick-agency/web-ui/components/LoadingSpinner';
import { ErrorAlert } from '@magick-agency/web-ui/components/ErrorAlert';
import { StatusBadge } from '@magick-agency/web-ui/components/StatusBadge';
import { getTenantAccess } from '../../../api/super-admin';
import { formatDateTime } from '../../../utils/operatorCopy';
import { TenantAccessForm } from './TenantAccessForm';
import { ON_HOLD_LABEL, ON_HOLD_TOOLTIP, REASON_LABELS, holdStartedNote } from './tenantAccessCopy';
import pageStyles from '../SATenantDetailPage.module.css';
import styles from './TenantAccess.module.css';

/**
 * The tenant page's Access tab (docs/tenant-access.md, plan §8.1): where the account stands,
 * and the form that puts it on hold, changes the hold's text or restores it. Every save
 * answers the stored row, which replaces what is shown; `onChanged` lets the page refresh
 * its header chip.
 */
export function SATenantAccessTab({ tenantId, tenantName, onChanged }: {
  tenantId: string;
  tenantName: string;
  onChanged?: () => void;
}) {
  const [access, setAccess] = useState<SuperAdminTenantAccess | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const sequence = useRef(0);

  const load = useCallback(async () => {
    const seq = ++sequence.current;
    setLoading(true);
    setError(null);
    try {
      const res = await getTenantAccess(tenantId);
      if (seq === sequence.current) setAccess(res);
    } catch (err) {
      if (seq === sequence.current) setError(err instanceof Error ? err.message : 'Failed to load access');
    } finally {
      if (seq === sequence.current) setLoading(false);
    }
  }, [tenantId]);

  useEffect(() => { void load(); }, [load]);

  if (loading && !access) return <LoadingSpinner size="sm" />;
  if (error && !access) return <ErrorAlert message={error} onRetry={() => void load()} />;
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
            <StatusBadge label={ON_HOLD_LABEL} color="var(--warning)" tooltip={ON_HOLD_TOOLTIP} />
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
          setAccess(next);
          setSaved(note.restored
            ? 'Full access restored. Paused campaigns stay paused until a supervisor resumes them.'
            : note.campaignsPaused !== null ? holdStartedNote(note.campaignsPaused) : 'Changes saved.');
          onChanged?.();
        }}
      />
    </div>
  );
}
