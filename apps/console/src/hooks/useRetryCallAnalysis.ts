import { useTenant } from '../contexts/TenantContext';
import { retryCallAnalysis } from '../api/analysisRetry';
import { usePermission } from './usePermission';

/**
 * A call page's "Try again" for a failed summary (`docs/call-log.md` §11): for supervisors and
 * above (`agency.supervise`), a function that makes the call card's retry handler for a call id;
 * below that, `undefined`. The page passes `retryFor?.(id)` as `onRetryAnalysis`, and a missing
 * handler is what withholds the button: `CallDetailView` ANDs its `canRetry` with the handler's
 * presence, and never falls back to another route.
 */
export function useRetryCallAnalysis(): ((callId: string) => () => Promise<void>) | undefined {
  const { tenantId, accountId } = useTenant();
  const allowed = usePermission('agency.supervise');
  if (!allowed) return undefined;
  return (callId) => async () => {
    await retryCallAnalysis(callId, tenantId ?? undefined, accountId ?? undefined);
  };
}
