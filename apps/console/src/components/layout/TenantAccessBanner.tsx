import { CirclePause } from 'lucide-react';
import { useTenantAccess } from '../../contexts/TenantAccessContext';
import { tenantAccessBannerLines } from '../../utils/tenantAccessCopy';
import { StationBanner } from '../agency/station/StationFrame';
import styles from './TenantAccessBanner.module.css';

/**
 * The account hold, said on every page while it lasts (docs/tenant-access.md TA13, TA16). It
 * cannot be dismissed: the account stays on hold until a super admin restores it.
 *
 * - Staff read the super admin's message, then "On hold since 13 Dec 2026, 3:00 PM".
 * - Agents read the agent line (`view.message` is already it: the super admin's agent message,
 *   else the standard line), with no date.
 *
 * `appearance="station"` draws it as one of the agent station's own banners, in the station
 * frame's banner slot; the default is the shell's strip, above the supervisor alerts, and on top
 * of the agent's other full-viewport pages. Nothing renders while the account is active.
 */
export function TenantAccessBanner({ appearance = 'shell' }: { appearance?: 'shell' | 'station' }) {
  const { view } = useTenantAccess();
  if (!view) return null;
  const { message, since } = tenantAccessBannerLines(view);
  if (appearance === 'station') {
    return (
      <StationBanner tone="problem" icon={<CirclePause size={22} />} role="status" testId="tenant-access-banner">
        <strong>{message}</strong>
        {since ? <><br /><small data-testid="tenant-access-since">{since}</small></> : null}
      </StationBanner>
    );
  }
  return (
    <div className={styles.banner} role="status" data-testid="tenant-access-banner" data-audience={view.audience}>
      <CirclePause size={18} className={styles.icon} aria-hidden="true" />
      <p className={styles.text}>
        <span className={styles.message}>{message}</span>
        {since ? <span className={styles.since} data-testid="tenant-access-since">{since}</span> : null}
      </p>
    </div>
  );
}
