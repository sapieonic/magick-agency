import { useCallback } from 'react';
import { useAsyncResource } from '@magick-agency/web-ui/hooks/useAsyncResource';
import { useTenant } from '../contexts/TenantContext';
import { listAgencyCarriers } from '../api/agencyCarriers';
import type { AgencyCarriersResponse } from '../types/agency-campaign';

/**
 * The carrier accounts this tenant's campaigns may dial on, or `null` until they are read
 * (and while `enabled` is false). The list needs `agency.campaigns.read`. A failed read
 * leaves `null` and sets `error`; callers then keep the campaign on the carrier it already
 * has, as the console did before the choice existed.
 *
 * `mediaWorkers`: the server runs media workers, so Predictive cannot be chosen (PD5,
 * docs/predictive.md §3). `false` until the list is read: nothing is refused on a guess.
 */
export function useAgencyCarriers({ enabled = true }: { enabled?: boolean } = {}) {
  const { tenantId, accountId } = useTenant();
  const fetchCarriers = useCallback(
    (): Promise<AgencyCarriersResponse | null> => listAgencyCarriers(tenantId!, accountId!),
    [tenantId, accountId],
  );
  const { data, error } = useAsyncResource<AgencyCarriersResponse | null>(fetchCarriers, {
    initialData: null,
    errorMessage: 'Could not load the carriers',
    enabled: enabled && tenantId !== null && accountId !== null,
  });
  return { carriers: data?.carriers ?? null, mediaWorkers: data?.media_workers === true, error };
}
