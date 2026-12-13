import { StatusBadge } from '@magick-agency/web-ui/components/StatusBadge';
import { ON_HOLD_LABEL, ON_HOLD_TOOLTIP } from './tenantAccessCopy';

/** The "On hold" chip, wherever a tenant's hold is shown (docs/tenant-access.md TA1). */
export function OnHoldBadge() {
  return <StatusBadge label={ON_HOLD_LABEL} color="var(--warning)" tooltip={ON_HOLD_TOOLTIP} />;
}
