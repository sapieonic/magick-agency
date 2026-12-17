import { useEffect, useState } from 'react';
import type { CallerIdStandingReason } from '@magick-agency/contracts/api/agency/phone-numbers';
import { getCampaignCallerIdStanding } from '../api/agencyCampaigns';
import { useTenant } from '../contexts/TenantContext';

const NONE: ReadonlyMap<string, CallerIdStandingReason> = new Map();

/**
 * The stored caller IDs a campaign may not dial, and why (AN6, AN7): read for campaign Settings
 * so such a number shows with its reason and a Remove button, never as one to pick. Read again
 * when the stored numbers change (a save). Empty until read, and when the read fails (an older
 * server has no such route): the picker then says only "No longer available" for a number the
 * account no longer lists, as before.
 */
export function useCallerIdStanding(
  campaignId: string | null | undefined,
  storedCallerIds: readonly string[] | null | undefined,
): ReadonlyMap<string, CallerIdStandingReason> {
  const { tenantId, accountId } = useTenant();
  const [standing, setStanding] = useState<ReadonlyMap<string, CallerIdStandingReason>>(NONE);
  const storedKey = storedCallerIds ? [...storedCallerIds].sort().join(',') : null;

  useEffect(() => {
    if (!campaignId || !tenantId || !accountId || storedKey === null) {
      setStanding(NONE);
      return undefined;
    }
    let live = true;
    // Called inside the chain, so a failure thrown at once and a refused read alike read as none:
    // the standing only adds reasons, and the page must never fail for want of them.
    Promise.resolve()
      .then(() => getCampaignCallerIdStanding(campaignId, tenantId, accountId))
      .then((res) => {
        if (!live) return;
        const next = new Map<string, CallerIdStandingReason>();
        for (const c of res.caller_ids) {
          if (!c.dialable && c.reason) next.set(c.phone_number, c.reason);
        }
        setStanding(next);
      })
      .catch(() => {
        if (live) setStanding(NONE);
      });
    return () => {
      live = false;
    };
  }, [campaignId, tenantId, accountId, storedKey]);

  return standing;
}
