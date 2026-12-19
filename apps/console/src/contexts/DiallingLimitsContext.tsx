import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AGENCY_ABANDONMENT_CEILING_ADMIN_MAX_PCT,
  AGENCY_PLATFORM_CALLING_CEILING,
} from '@magick-agency/contracts/agency';
import { useAuth } from './AuthContext';
import { useTenant } from './TenantContext';
import { getDiallingLimits } from '../api/callSettings';

/**
 * The organisation's dialling limits (docs/security.md SEC19b): its calling ceiling (SEC10, a
 * super admin may set it narrower or wider than the platform's 8 AM–7 PM, inside 8 AM–9 PM,
 * SEC19a) and the most a campaign's pause limit may be set to (SEC17, 10% unless a super admin
 * raised it). The hours controls name the ceiling they are clipped to; the pause limit's meter,
 * box and check go up to the maximum.
 *
 * - **Read once per tenant, and only when asked.** `GET /proxy/agency/dialling-limits`
 *   (`agency.campaigns.read`) is read the first time a screen calls {@link useDiallingLimits} for
 *   the tenant, so an agent's station never asks; the answer is kept until the tenant changes or
 *   the person signs out. A super admin's change shows on the next page load.
 * - **Until it is read, or when it cannot be** (a failed read, an agent's 403, a component test
 *   with no provider): the platform's 8 AM–7 PM and 10%, the narrower side. A screen then offers
 *   less than the organisation may have, never more; the server enforces either way.
 */
export interface DiallingLimits {
  /** `HH:MM`, the customer's local time; `end` may be `24:00`. */
  callingCeiling: { start: string; end: string };
  /** The most a campaign's pause limit may be set to, in percent. */
  maxAbandonmentCeilingPct: number;
  /** True once the organisation's own were read; false while the platform's stand in. */
  loaded: boolean;
}

/** The platform's: what every screen shows until the organisation's are read. */
export const PLATFORM_DIALLING_LIMITS: DiallingLimits = Object.freeze({
  callingCeiling: Object.freeze({ ...AGENCY_PLATFORM_CALLING_CEILING }),
  maxAbandonmentCeilingPct: AGENCY_ABANDONMENT_CEILING_ADMIN_MAX_PCT,
  loaded: false,
}) as DiallingLimits;

interface DiallingLimitsContextValue {
  limits: DiallingLimits;
  /** Ask for the current tenant's limits (once; later calls do nothing). */
  request: () => void;
}

const DiallingLimitsContext = createContext<DiallingLimitsContextValue | null>(null);

export function DiallingLimitsProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const { tenantId, accountId } = useTenant();
  const [state, setState] = useState<{ tenantId: string; limits: DiallingLimits } | null>(null);
  const [asked, setAsked] = useState(false);
  /** The tenant a read is in flight or done for: one read per tenant. */
  const readFor = useRef<string | null>(null);
  const signedIn = user !== null;

  useEffect(() => {
    if (!asked || !signedIn || tenantId === null || accountId === null) return;
    if (readFor.current === tenantId) return;
    readFor.current = tenantId;
    let live = true;
    getDiallingLimits(tenantId, accountId).then(
      (body) => {
        if (!live) return;
        setState({
          tenantId,
          limits: {
            callingCeiling: { ...body.calling_ceiling },
            maxAbandonmentCeilingPct: body.max_abandonment_ceiling_pct,
            loaded: true,
          },
        });
      },
      // The platform's stand in (module note); asked again on the next page load.
      () => undefined,
    );
    return () => {
      live = false;
      // A read cut short (the tenant changed, sign-out) may be asked again.
      if (readFor.current === tenantId) readFor.current = null;
    };
  }, [asked, signedIn, tenantId, accountId]);

  // Signed out: nothing of the last person's organisation is kept.
  useEffect(() => {
    if (!signedIn) {
      setState(null);
      readFor.current = null;
    }
  }, [signedIn]);

  const request = useCallback(() => setAsked(true), []);
  const limits = state !== null && state.tenantId === tenantId ? state.limits : PLATFORM_DIALLING_LIMITS;
  const value = useMemo(() => ({ limits, request }), [limits, request]);
  return <DiallingLimitsContext.Provider value={value}>{children}</DiallingLimitsContext.Provider>;
}

/**
 * The organisation's dialling limits (module note), asking for them on first use. Outside the
 * provider: the platform's.
 */
export function useDiallingLimits(): DiallingLimits {
  const context = useContext(DiallingLimitsContext);
  const request = context?.request;
  useEffect(() => {
    request?.();
  }, [request]);
  return context?.limits ?? PLATFORM_DIALLING_LIMITS;
}
