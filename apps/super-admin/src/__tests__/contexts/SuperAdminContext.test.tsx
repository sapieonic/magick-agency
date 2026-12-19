import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { memo, useState } from 'react';
import { render } from '@testing-library/react';

vi.mock('../../api/super-admin', () => ({
  superAdminLogin: vi.fn(),
  superAdminLogout: vi.fn(),
  maybeRefreshSession: vi.fn(),
  getSuperAdminMe: vi.fn(),
  setToken: vi.fn(),
  clearToken: vi.fn(),
  hasToken: vi.fn(),
}));

import { SuperAdminProvider, useSuperAdmin } from '../../contexts/SuperAdminContext';
import {
  superAdminLogin,
  superAdminLogout,
  maybeRefreshSession,
  getSuperAdminMe,
  setToken,
  clearToken,
  hasToken,
} from '../../api/super-admin';

const ADMIN = {
  id: 'sa-1',
  email: 'admin@test.com',
  name: 'Super Admin',
  status: 'active' as const,
  is_system: false,
  mfa_enabled: true,
  created_at: '2024-01-01T00:00:00Z',
  updated_at: '2024-01-01T00:00:00Z',
};

// Step one answers a challenge, never a session (docs/security.md SEC44).
const LOGIN_RESPONSE = {
  mfa: 'verify' as const,
  challenge_token: 'challenge-tok',
  expires_in: 300,
};

const SESSION = {
  token: 'jwt-tok',
  expires_in: 3600,
  admin: { id: ADMIN.id, email: ADMIN.email, name: ADMIN.name },
};

function wrapper({ children }: { children: ReactNode }) {
  return <SuperAdminProvider>{children}</SuperAdminProvider>;
}

beforeEach(() => {
  vi.clearAllMocks();
});

// ─── hook guard ──────────────────────────────────────────────────────────────

describe('useSuperAdmin', () => {
  it('throws when used outside SuperAdminProvider', () => {
    expect(() => renderHook(() => useSuperAdmin())).toThrow(
      'useSuperAdmin must be used within SuperAdminProvider',
    );
  });
});

// ─── mount behaviour ─────────────────────────────────────────────────────────

describe('SuperAdminProvider — mount', () => {
  it('sets admin null and loading false when no token exists', async () => {
    vi.mocked(hasToken).mockReturnValue(false);

    const { result } = renderHook(() => useSuperAdmin(), { wrapper });

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.admin).toBeNull();
    expect(result.current.isAuthenticated).toBe(false);
    expect(result.current.error).toBeNull();
    expect(getSuperAdminMe).not.toHaveBeenCalled();
  });

  it('validates existing token and loads admin profile', async () => {
    vi.mocked(hasToken).mockReturnValue(true);
    vi.mocked(getSuperAdminMe).mockResolvedValue({ admin: ADMIN });

    const { result } = renderHook(() => useSuperAdmin(), { wrapper });

    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.admin).toEqual(ADMIN);
    expect(result.current.isAuthenticated).toBe(true);
  });

  it('clears token and resets state when token validation fails', async () => {
    vi.mocked(hasToken).mockReturnValue(true);
    vi.mocked(getSuperAdminMe).mockRejectedValue(new Error('expired'));

    const { result } = renderHook(() => useSuperAdmin(), { wrapper });

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(clearToken).toHaveBeenCalled();
    expect(result.current.admin).toBeNull();
    expect(result.current.isAuthenticated).toBe(false);
    expect(result.current.error).toBeNull();
  });
});

// ─── login (step one) ────────────────────────────────────────────────────────

describe('login', () => {
  beforeEach(() => {
    vi.mocked(hasToken).mockReturnValue(false);
  });

  it('returns the challenge and keeps no session: the second step is still to come', async () => {
    vi.mocked(superAdminLogin).mockResolvedValue(LOGIN_RESPONSE);

    const { result } = renderHook(() => useSuperAdmin(), { wrapper });
    await waitFor(() => expect(result.current.loading).toBe(false));

    let response: unknown;
    await act(async () => {
      response = await result.current.login('admin@test.com', 'pass');
    });

    expect(superAdminLogin).toHaveBeenCalledWith('admin@test.com', 'pass');
    expect(response).toEqual(LOGIN_RESPONSE);
    expect(setToken).not.toHaveBeenCalled();
    expect(getSuperAdminMe).not.toHaveBeenCalled();
    expect(result.current.isAuthenticated).toBe(false);
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it('sets loading true while login is in progress', async () => {
    let resolveLogin!: (v: typeof LOGIN_RESPONSE) => void;
    vi.mocked(superAdminLogin).mockImplementation(
      () => new Promise((res) => { resolveLogin = res; }),
    );

    const { result } = renderHook(() => useSuperAdmin(), { wrapper });
    await waitFor(() => expect(result.current.loading).toBe(false));

    let loginPromise: Promise<unknown>;
    act(() => {
      loginPromise = result.current.login('a@b.com', 'p');
    });
    await waitFor(() => expect(result.current.loading).toBe(true));

    await act(async () => {
      resolveLogin(LOGIN_RESPONSE);
      await loginPromise!;
    });
    expect(result.current.loading).toBe(false);
  });

  it('sets error and re-throws when superAdminLogin rejects', async () => {
    vi.mocked(superAdminLogin).mockRejectedValue(new Error('bad creds'));

    const { result } = renderHook(() => useSuperAdmin(), { wrapper });
    await waitFor(() => expect(result.current.loading).toBe(false));

    let caught: Error | undefined;
    await act(async () => {
      try {
        await result.current.login('x@y.com', 'wrong');
      } catch (e) {
        caught = e as Error;
      }
    });

    expect(caught?.message).toBe('bad creds');
    expect(result.current.error).toBe('bad creds');
    expect(result.current.admin).toBeNull();
    expect(result.current.isAuthenticated).toBe(false);
    expect(setToken).not.toHaveBeenCalled();
  });

  it('uses generic message when error is not an Error instance', async () => {
    vi.mocked(superAdminLogin).mockRejectedValue('string-error');

    const { result } = renderHook(() => useSuperAdmin(), { wrapper });
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      try {
        await result.current.login('a@b.com', 'p');
      } catch { /* expected */ }
    });

    expect(result.current.error).toBe('Login failed');
  });
});

// ─── completeSignIn (step two passed) ────────────────────────────────────────

describe('completeSignIn', () => {
  beforeEach(() => {
    vi.mocked(hasToken).mockReturnValue(false);
  });

  it('keeps the session token and loads the admin', async () => {
    vi.mocked(getSuperAdminMe).mockResolvedValue({ admin: ADMIN });

    const { result } = renderHook(() => useSuperAdmin(), { wrapper });
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.completeSignIn(SESSION);
    });

    expect(setToken).toHaveBeenCalledWith('jwt-tok');
    expect(getSuperAdminMe).toHaveBeenCalled();
    expect(result.current.admin).toEqual(ADMIN);
    expect(result.current.isAuthenticated).toBe(true);
    expect(result.current.error).toBeNull();
  });

  it('sets error when getSuperAdminMe fails after the session was kept', async () => {
    vi.mocked(getSuperAdminMe).mockRejectedValue(new Error('profile fetch failed'));

    const { result } = renderHook(() => useSuperAdmin(), { wrapper });
    await waitFor(() => expect(result.current.loading).toBe(false));

    let caught: Error | undefined;
    await act(async () => {
      try {
        await result.current.completeSignIn(SESSION);
      } catch (e) {
        caught = e as Error;
      }
    });

    expect(setToken).toHaveBeenCalledWith('jwt-tok');
    expect(caught?.message).toBe('profile fetch failed');
    expect(result.current.error).toBe('profile fetch failed');
    expect(result.current.admin).toBeNull();
  });
});

// ─── logout ──────────────────────────────────────────────────────────────────

describe('logout', () => {
  it('signs out on the server, then clears the token and resets state', async () => {
    vi.mocked(hasToken).mockReturnValue(true);
    vi.mocked(getSuperAdminMe).mockResolvedValue({ admin: ADMIN });
    const order: string[] = [];
    vi.mocked(superAdminLogout).mockImplementation(async () => { order.push('server'); });
    vi.mocked(clearToken).mockImplementation(() => { order.push('clear'); });

    const { result } = renderHook(() => useSuperAdmin(), { wrapper });
    await waitFor(() => expect(result.current.isAuthenticated).toBe(true));

    await act(async () => {
      await result.current.logout();
    });

    expect(order).toEqual(['server', 'clear']);
    expect(result.current.admin).toBeNull();
    expect(result.current.isAuthenticated).toBe(false);
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it('still signs out here when the server call fails', async () => {
    vi.mocked(hasToken).mockReturnValue(true);
    vi.mocked(getSuperAdminMe).mockResolvedValue({ admin: ADMIN });
    vi.mocked(superAdminLogout).mockRejectedValue(new Error('offline'));

    const { result } = renderHook(() => useSuperAdmin(), { wrapper });
    await waitFor(() => expect(result.current.isAuthenticated).toBe(true));

    await act(async () => {
      await result.current.logout().catch(() => undefined);
    });

    expect(clearToken).toHaveBeenCalled();
    expect(result.current.isAuthenticated).toBe(false);
  });
});

// ─── activity keeps the session going (SEC48) ────────────────────────────────

describe('session refresh on activity', () => {
  it('checks the session on a click while signed in, at most once a minute, and not when signed out', async () => {
    vi.mocked(hasToken).mockReturnValue(true);
    vi.mocked(getSuperAdminMe).mockResolvedValue({ admin: ADMIN });
    vi.mocked(maybeRefreshSession).mockResolvedValue(undefined);

    const { result, unmount } = renderHook(() => useSuperAdmin(), { wrapper });
    await waitFor(() => expect(result.current.isAuthenticated).toBe(true));

    window.dispatchEvent(new Event('pointerdown'));
    window.dispatchEvent(new Event('keydown'));
    expect(maybeRefreshSession).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.mocked(superAdminLogout).mockResolvedValue(undefined);
      await result.current.logout();
    });
    vi.mocked(maybeRefreshSession).mockClear();
    window.dispatchEvent(new Event('pointerdown'));
    expect(maybeRefreshSession).not.toHaveBeenCalled();
    unmount();
  });
});

// ─── isAuthenticated ─────────────────────────────────────────────────────────

describe('isAuthenticated', () => {
  it('is false when admin is null', async () => {
    vi.mocked(hasToken).mockReturnValue(false);

    const { result } = renderHook(() => useSuperAdmin(), { wrapper });
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.isAuthenticated).toBe(false);
  });

  it('is true when admin is set', async () => {
    vi.mocked(hasToken).mockReturnValue(true);
    vi.mocked(getSuperAdminMe).mockResolvedValue({ admin: ADMIN });

    const { result } = renderHook(() => useSuperAdmin(), { wrapper });
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.isAuthenticated).toBe(true);
  });
});

describe('context value identity', () => {
  // A re-render above the provider must not re-render every `useSuperAdmin()`
  // consumer when the auth state has not changed.
  it('does not re-render a memoised consumer when the provider re-renders with unchanged state', async () => {
    vi.mocked(hasToken).mockReturnValue(false);
    const seen: { renders: number; loading: boolean } = { renders: 0, loading: true };
    const Consumer = memo(function Consumer() {
      seen.loading = useSuperAdmin().loading;
      seen.renders += 1;
      return null;
    });
    let bump = () => {};
    function Host() {
      const [, setN] = useState(0);
      bump = () => setN((n) => n + 1);
      return <SuperAdminProvider><Consumer /></SuperAdminProvider>;
    }

    render(<Host />);
    await waitFor(() => expect(seen.loading).toBe(false));
    const settled = seen.renders;

    act(() => bump());
    act(() => bump());

    expect(seen.renders).toBe(settled);
  });
});
