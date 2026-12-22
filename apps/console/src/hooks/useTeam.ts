import { useCallback } from 'react';
import { useAsyncResource } from '@magick-agency/web-ui/hooks/useAsyncResource';
import { useTenant } from '../contexts/TenantContext';
import { listTenantMembers } from '../api/tenants';
import type { TenantMember } from '../types/team';

/**
 * The tenant's members. A reload keeps the previous list in place while it runs,
 * and a slower, older response can never overwrite a newer one
 * (`useAsyncResource`).
 *
 * `loaded` is true once any load has answered — what lets a page show its
 * spinner for the first load only, rather than blanking the table on every reload.
 *
 * `enabled` false: nothing is read (a reader who may not see the team).
 * `includePaused`: the Team page alone, see `listTenantMembers`.
 */
export function useTeam(
  { enabled = true, includePaused = false }: { enabled?: boolean; includePaused?: boolean } = {},
) {
  const { tenantId } = useTenant();
  const fetchMembers = useCallback(
    (): Promise<TenantMember[] | null> => listTenantMembers(tenantId!, { includePaused }),
    [tenantId, includePaused],
  );
  // Waiting for the scope is still loading here: the page shows its spinner, never an empty list.
  const ready = tenantId !== null;
  const { data, loading, error, reload } = useAsyncResource(fetchMembers, {
    initialData: null,
    errorMessage: 'Failed to load team',
    enabled: ready && enabled,
  });

  return { members: data ?? [], loaded: data !== null, loading: loading || !ready, error, reload };
}
