import type { SuperAdminTenantAccessImpact } from '@magick-agency/contracts/api/platform/super-admin';
import { LoadingSpinner } from '@magick-agency/web-ui/components/LoadingSpinner';
import { ErrorAlert } from '@magick-agency/web-ui/components/ErrorAlert';
import { impactSentences } from './tenantAccessCopy';
import styles from './TenantAccess.module.css';

/**
 * What a hold would touch now (`GET …/access/impact`), shown in the confirm before a hold is
 * put on. Presentational: the form owns the read, so it can also decide when Confirm is allowed.
 */
export function TenantAccessImpact({ impact, loading, error, onRetry }: {
  impact: SuperAdminTenantAccessImpact | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
}) {
  if (loading) return <LoadingSpinner size="sm" />;
  if (error) return <ErrorAlert message={`Could not check what the hold would stop: ${error}`} onRetry={onRetry} />;
  if (!impact) return null;
  return (
    <ul className={styles.impact} data-testid="tenant-access-impact">
      {impactSentences(impact).map((line) => <li key={line}>{line}</li>)}
    </ul>
  );
}
