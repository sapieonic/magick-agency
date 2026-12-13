import {
  TENANT_ACCESS_AUDIENCES,
  TENANT_ACCESS_LEVELS,
  TENANT_ACCESS_REASONS,
  type TenantAccessView,
} from '@magick-agency/contracts/api/platform/tenant-access';

/**
 * Whether a station frame's `access` reads as a `TenantAccessView` (docs/tenant-access.md TA14):
 * a held level (never `active`), the text it shows, and a version. The station checks the frames it
 * shows field by field; this is the `tenant_access` frame's check.
 */
export function isTenantAccessFrameView(value: unknown): value is TenantAccessView {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v['level'] === 'string'
    && v['level'] !== 'active'
    && (TENANT_ACCESS_LEVELS as readonly string[]).includes(v['level'])
    && typeof v['since'] === 'string'
    && typeof v['message'] === 'string'
    && (v['reason'] === null || (typeof v['reason'] === 'string' && (TENANT_ACCESS_REASONS as readonly string[]).includes(v['reason'])))
    && typeof v['audience'] === 'string'
    && (TENANT_ACCESS_AUDIENCES as readonly string[]).includes(v['audience'])
    && typeof v['version'] === 'number'
    && Number.isFinite(v['version']);
}
