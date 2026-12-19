import { createContext, useContext, useEffect, useState, useCallback, useMemo, type ReactNode } from 'react';
import {
  superAdminLogin,
  superAdminLogout,
  getSuperAdminMe,
  maybeRefreshSession,
  setToken,
  clearToken,
  hasToken,
} from '../api/super-admin';
import type {
  SuperAdmin,
  SuperAdminLoginResponse,
  SuperAdminSessionResponse,
} from '@magick-agency/contracts/api/platform/super-admin';

interface SuperAdminState {
  admin: SuperAdmin | null;
  loading: boolean;
  error: string | null;
}

interface SuperAdminContextValue extends SuperAdminState {
  /**
   * Sign-in step one (docs/security.md SEC44): email and password. Returns the challenge for
   * step two; no session yet.
   */
  login: (email: string, password: string) => Promise<SuperAdminLoginResponse>;
  /** Step two passed: keep the session and load the admin. */
  completeSignIn: (session: Pick<SuperAdminSessionResponse, 'token'>) => Promise<void>;
  /** Signs out on the server (every session of this admin ends, SEC47), then here. */
  logout: () => Promise<void>;
  isAuthenticated: boolean;
}

const SuperAdminContext = createContext<SuperAdminContextValue | null>(null);

/** How often, at most, the admin's clicks and keys may check whether the session needs refreshing. */
const ACTIVITY_CHECK_MS = 60 * 1000;

export function SuperAdminProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<SuperAdminState>({
    admin: null,
    loading: true,
    error: null,
  });

  // Validate token on mount
  useEffect(() => {
    if (!hasToken()) {
      setState({ admin: null, loading: false, error: null });
      return;
    }

    getSuperAdminMe()
      .then(res => {
        setState({ admin: res.admin, loading: false, error: null });
      })
      .catch(() => {
        clearToken();
        setState({ admin: null, loading: false, error: null });
      });
  }, []);

  // An admin filling in a long form makes no requests: their clicks and keys keep the session
  // going too (SEC48). Away for longer than the token has left, they sign in again.
  const signedIn = !!state.admin;
  useEffect(() => {
    if (!signedIn) return;
    let last = 0;
    const onActivity = () => {
      const now = Date.now();
      if (now - last < ACTIVITY_CHECK_MS) return;
      last = now;
      void maybeRefreshSession(now);
    };
    window.addEventListener('pointerdown', onActivity);
    window.addEventListener('keydown', onActivity);
    return () => {
      window.removeEventListener('pointerdown', onActivity);
      window.removeEventListener('keydown', onActivity);
    };
  }, [signedIn]);

  const login = useCallback(async (email: string, password: string) => {
    setState(prev => ({ ...prev, loading: true, error: null }));
    try {
      const res = await superAdminLogin(email, password);
      setState(prev => ({ ...prev, loading: false, error: null }));
      return res;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Login failed';
      setState(prev => ({ ...prev, loading: false, error: msg }));
      throw err;
    }
  }, []);

  const completeSignIn = useCallback(async (session: Pick<SuperAdminSessionResponse, 'token'>) => {
    setState(prev => ({ ...prev, loading: true, error: null }));
    try {
      setToken(session.token);
      const me = await getSuperAdminMe();
      setState({ admin: me.admin, loading: false, error: null });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Login failed';
      setState(prev => ({ ...prev, loading: false, error: msg }));
      throw err;
    }
  }, []);

  const logout = useCallback(async () => {
    try {
      await superAdminLogout();
    } finally {
      clearToken();
      setState({ admin: null, loading: false, error: null });
    }
  }, []);

  // Stable between renders with unchanged state, so a re-render above the
  // provider does not re-render every `useSuperAdmin()` consumer.
  const value = useMemo<SuperAdminContextValue>(
    () => ({ ...state, login, completeSignIn, logout, isAuthenticated: !!state.admin }),
    [state, login, completeSignIn, logout],
  );

  return (
    <SuperAdminContext.Provider value={value}>
      {children}
    </SuperAdminContext.Provider>
  );
}

export function useSuperAdmin(): SuperAdminContextValue {
  const ctx = useContext(SuperAdminContext);
  if (!ctx) throw new Error('useSuperAdmin must be used within SuperAdminProvider');
  return ctx;
}
