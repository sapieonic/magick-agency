import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  parseTenantAccessHeader,
  type TenantAccessView,
} from '@magick-agency/contracts/api/platform/tenant-access';
import { useAuth } from './AuthContext';
import { useTenant } from './TenantContext';
import { useLatestRef } from '../hooks/useLatestRef';
import { useRefetchOnReturn } from '../hooks/useRefetchOnReturn';
import { forgetTenantAccessHeader, onTenantAccessSignal, type TenantAccessSignal } from '../api/tenantAccessSignal';
import { levelBlocksWrites } from '../utils/tenantAccessCopy';

/**
 * The current tenant's account hold (docs/tenant-access.md TA13–TA16), for the banner and every
 * control the hold disables.
 *
 * - **Where it comes from.** The session (`useAuth().access[tenantId]`): the staff view for a
 *   person with any non-agent role in the tenant, the agent view otherwise. No request of its own.
 * - **How it stays live, with no socket of its own (TA16).**
 *   1. Every tenant-scoped answer carries `x-tenant-access`; `apiFetch` signals a change, and a
 *      423 `tenant_read_only` refusal always signals. A signal that disagrees with the view (a
 *      level or a version the view does not have) re-reads the session, once, {@link REFRESH_DEBOUNCE_MS}
 *      after the first such signal; signals in that second join the same read. A read that fails
 *      forgets the tenant's last header (`forgetTenantAccessHeader`), so the same header asks again.
 *   2. The agent station's `tenant_access` frame (`useAgencyStation`) calls
 *      {@link TenantAccessContextValue.applyStationAccess}: the frame's view shows at once and the
 *      session is re-read behind it. The frame always carries the agent view (R3), so it holds only
 *      until that read lands, after which the session (a staff view for staff) is the answer again.
 *      Reads are counted as they start: a read started before the latest frame (one already in
 *      flight when it came) never undoes the frame, only one started after it does (TA38).
 *   3. While the account is on hold, the window regaining focus re-reads the session too, so a
 *      restore shows promptly on a page that makes no request of its own.
 * - **Sign-out** cancels a scheduled read, and a read that lands after it changes nothing here.
 * - **Outside the provider** (a component test, a page mounted alone) the hook answers "not on
 *   hold": this is UX gating, and the server's 423 is the enforcement.
 */
export interface TenantAccessContextValue {
  /** The current tenant's hold, or null when its account is active. */
  view: TenantAccessView | null;
  /** The account is on hold: every control that would write or dial is disabled. */
  readOnly: boolean;
  /** The station frame's view, shown at once until the session read it starts lands. */
  applyStationAccess: (view: TenantAccessView | null) => void;
}

/** How long a disagreeing signal waits before the session is re-read; later signals join it. */
export const REFRESH_DEBOUNCE_MS = 1000;

const ACTIVE: TenantAccessContextValue = {
  view: null,
  readOnly: false,
  applyStationAccess: () => {},
};

const NO_ACCESS: Record<string, TenantAccessView> = {};

const TenantAccessContext = createContext<TenantAccessContextValue | null>(null);

/** Whether a signal says something the view does not already say. */
export function signalDisagrees(signal: TenantAccessSignal, view: TenantAccessView | null): boolean {
  // A refusal with no header: the server says on hold.
  if (signal.header === null) return view === null;
  const parsed = parseTenantAccessHeader(signal.header);
  // A value this build cannot read says nothing it can act on.
  if (parsed === null) return false;
  if (parsed.level === 'active') return view !== null;
  return view === null || view.level !== parsed.level || view.version !== parsed.version;
}

/** Whether two views say the same thing: every field a consumer can read. */
function sameView(a: TenantAccessView | null, b: TenantAccessView | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return a.level === b.level
    && a.since === b.since
    && a.message === b.message
    && a.reason === b.reason
    && a.audience === b.audience
    && a.version === b.version;
}

/**
 * The view, kept as the same object while what it says is unchanged: every session read builds a
 * new `access` map, and a new object would re-render every consumer of the context.
 */
function useStableView(view: TenantAccessView | null): TenantAccessView | null {
  const kept = useRef(view);
  if (!sameView(kept.current, view)) kept.current = view;
  return kept.current;
}

export function TenantAccessProvider({ children }: { children: ReactNode }) {
  const auth = useAuth();
  const { refreshSession, user } = auth;
  // A stubbed auth in a test may carry no map: read as none held.
  const access = auth.access ?? NO_ACCESS;
  const { tenantId } = useTenant();
  const sessionView = tenantId ? (access[tenantId] ?? null) : null;

  /*
    The station frame's view, for the tenant it came for. `after` is the count of session reads
    started when it came: it holds until a read numbered above that lands (TA38), so a read already
    in flight cannot take it off screen.
  */
  const [stationOverride, setStationOverride] = useState<{
    tenantId: string;
    view: TenantAccessView | null;
    after: number;
  } | null>(null);
  /** The number of the latest session read (started here) that landed. */
  const [landedRead, setLandedRead] = useState(0);
  const signedIn = user !== null;
  const override = stationOverride && stationOverride.tenantId === tenantId && landedRead <= stationOverride.after
    ? stationOverride
    : null;
  const view = useStableView(override ? override.view : sessionView);
  const readOnly = view !== null && levelBlocksWrites(view.level);

  // Read at signal time: a signal must be judged against the view on screen now.
  const latest = useLatestRef({ view, tenantId, signedIn });

  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Session reads started here; each read takes the next number. */
  const readsStarted = useRef(0);
  /** Bumped on sign-out: a read started before it is ignored when it lands. */
  const signOuts = useRef(0);
  const refreshRef = useLatestRef(refreshSession);
  const cancelScheduled = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  const scheduleRefresh = useCallback(() => {
    if (timer.current !== null) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      const forTenant = latest.current.tenantId;
      const read = ++readsStarted.current;
      const epoch = signOuts.current;
      void (async () => {
        const ok = await refreshRef.current();
        // Signed out while it was out: nothing it says applies any more.
        if (epoch !== signOuts.current) return;
        // A failed read forgets the tenant's last header, so the next answer signals again.
        if (ok === false) {
          forgetTenantAccessHeader(forTenant);
          return;
        }
        setLandedRead((was) => Math.max(was, read));
      })();
    }, REFRESH_DEBOUNCE_MS);
  }, []);
  useEffect(() => cancelScheduled, [cancelScheduled]);

  // Sign-out: no read is left scheduled, none in flight counts, and no frame is held.
  useEffect(() => {
    if (signedIn) return;
    signOuts.current += 1;
    cancelScheduled();
    setStationOverride(null);
  }, [signedIn, cancelScheduled]);

  useEffect(
    () => onTenantAccessSignal((signal) => {
      const now = latest.current;
      if (!now.signedIn || !now.tenantId) return;
      if (signal.tenantId !== null && signal.tenantId !== now.tenantId) return;
      if (signalDisagrees(signal, now.view)) scheduleRefresh();
    }),
    [scheduleRefresh],
  );

  // While on hold, coming back to the window checks for a restore.
  useRefetchOnReturn(() => {
    if (readOnly) scheduleRefresh();
  });

  const applyStationAccess = useCallback(
    (next: TenantAccessView | null) => {
      const now = latest.current;
      if (!now.tenantId || !now.signedIn) return;
      setStationOverride({ tenantId: now.tenantId, view: next, after: readsStarted.current });
      scheduleRefresh();
    },
    [scheduleRefresh],
  );

  const value = useMemo<TenantAccessContextValue>(
    () => ({ view, readOnly, applyStationAccess }),
    [view, readOnly, applyStationAccess],
  );
  return <TenantAccessContext.Provider value={value}>{children}</TenantAccessContext.Provider>;
}

/** The current tenant's hold; "not on hold" outside the provider (see the module note). */
export function useTenantAccess(): TenantAccessContextValue {
  return useContext(TenantAccessContext) ?? ACTIVE;
}
