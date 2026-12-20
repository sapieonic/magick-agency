/**
 * The two-step sign-in's client calls, sign-out and the sliding session (docs/security.md §3,
 * SEC44, SEC47, SEC48): what each sends, what it keeps, and that none of them sends the browser
 * to /login the way `saFetch` does on a 401.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.stubGlobal('fetch', mocks.fetch);

Object.defineProperty(window, 'location', { value: { href: '' }, writable: true });

import {
  SuperAdminApiError,
  superAdminLogin,
  startMfaEnrolment,
  confirmMfaEnrolment,
  verifyMfa,
  superAdminLogout,
  refreshSession,
  maybeRefreshSession,
  readSessionTimes,
  changePassword,
  saFetch,
  setToken,
  clearToken,
  hasToken,
  SESSION_REFRESH_WHEN_LEFT_MS,
} from '../../api/super-admin';

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** An unsigned JWT-shaped token: the client only reads `exp` and `auth_time`. */
function jwt(claims: Record<string, unknown>): string {
  const b64 = (o: unknown) => btoa(JSON.stringify(o)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(claims)}.sig`;
}

const NOW = Date.UTC(2026, 11, 19, 10, 0, 0);
const s = (ms: number) => Math.floor(ms / 1000);

beforeEach(() => {
  mocks.fetch.mockReset();
  clearToken();
  window.location.href = '';
});

afterEach(() => clearToken());

describe('sign-in steps', () => {
  it('posts each step to its route with the challenge, and sends no session', async () => {
    setToken('old-session');
    mocks.fetch.mockImplementation(async () => json(200, {}));

    await superAdminLogin('a@b.c', 'pw');
    await startMfaEnrolment('ch');
    await confirmMfaEnrolment('ch', '123456');
    await verifyMfa('ch', { recovery_code: 'ABCD-EFGH-IJKL-MNOP' });

    const calls = mocks.fetch.mock.calls.map(([url, init]) => ({
      path: new URL(url as string, 'http://x').pathname,
      body: JSON.parse((init as RequestInit).body as string),
      auth: ((init as RequestInit).headers as Record<string, string>).Authorization,
    }));
    expect(calls).toEqual([
      { path: '/super-admin/login', body: { email: 'a@b.c', password: 'pw' }, auth: undefined },
      { path: '/super-admin/login/mfa/enrol', body: { challenge_token: 'ch' }, auth: undefined },
      { path: '/super-admin/login/mfa/enrol/confirm', body: { challenge_token: 'ch', code: '123456' }, auth: undefined },
      { path: '/super-admin/login/mfa/verify', body: { challenge_token: 'ch', recovery_code: 'ABCD-EFGH-IJKL-MNOP' }, auth: undefined },
    ]);
  });

  it('a 401 is a SuperAdminApiError carrying the code, and does not leave the page', async () => {
    mocks.fetch.mockResolvedValue(json(401, {
      error: 'Unauthorized', code: 'mfa_challenge_expired', message: 'Your sign-in timed out. Start again.',
    }));
    const err = (await verifyMfa('ch', { code: '123456' }).catch((e: unknown) => e)) as SuperAdminApiError;
    expect(err).toBeInstanceOf(SuperAdminApiError);
    expect(err.statusCode).toBe(401);
    expect((err.details as { code: string }).code).toBe('mfa_challenge_expired');
    expect(err.message).toBe('Your sign-in timed out. Start again.');
    expect(window.location.href).toBe('');
  });
});

describe('superAdminLogout', () => {
  it('posts to /logout with the session; a 401 (already ended) neither throws nor redirects', async () => {
    setToken('tok');
    mocks.fetch.mockResolvedValue(json(401, { error: 'Unauthorized' }));
    await expect(superAdminLogout()).resolves.toBeUndefined();
    const [url, init] = mocks.fetch.mock.calls[0]! as [string, RequestInit];
    expect(new URL(url, 'http://x').pathname).toBe('/super-admin/logout');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
    expect(window.location.href).toBe('');
  });

  it('is quiet when offline, and sends nothing without a session', async () => {
    setToken('tok');
    mocks.fetch.mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(superAdminLogout()).resolves.toBeUndefined();
    clearToken();
    mocks.fetch.mockClear();
    await superAdminLogout();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});

describe('changePassword', () => {
  it('keeps the new session the server returns (every other session has ended)', async () => {
    setToken('before');
    mocks.fetch.mockResolvedValue(json(200, { success: true, token: 'after', expires_in: 3600 }));
    await changePassword('old-password-1', 'new-password-12');
    expect(sessionStorage.getItem('sa_token')).toBe('after');
  });
});

describe('refreshSession', () => {
  it('stores the fresh token', async () => {
    setToken('tok');
    mocks.fetch.mockResolvedValue(json(200, { token: 'fresh', expires_in: 3600 }));
    await refreshSession();
    expect(sessionStorage.getItem('sa_token')).toBe('fresh');
  });

  it('does not bring a session back after the admin signed out while it was on its way', async () => {
    setToken('tok');
    let answer!: (r: Response) => void;
    mocks.fetch.mockReturnValue(new Promise<Response>((res) => { answer = res; }));
    const pending = refreshSession();
    clearToken();
    answer(json(200, { token: 'fresh', expires_in: 3600 }));
    await pending;
    expect(hasToken()).toBe(false);
  });

  it('throws on a refusal and does not redirect', async () => {
    setToken('tok');
    mocks.fetch.mockResolvedValue(json(401, { message: 'Your session has ended. Sign in again.' }));
    await expect(refreshSession()).rejects.toBeInstanceOf(SuperAdminApiError);
    expect(window.location.href).toBe('');
    expect(sessionStorage.getItem('sa_token')).toBe('tok');
  });
});

describe('maybeRefreshSession (SEC48)', () => {
  const tokenWith = (leftMs: number, signedInAgoMs: number) =>
    jwt({ sub: 'a', exp: s(NOW + leftMs), auth_time: s(NOW - signedInAgoMs) });

  it('reads exp and auth_time from the token, and null for a token that is not a JWT', () => {
    expect(readSessionTimes(tokenWith(60_000, 0))).toEqual({ exp: s(NOW + 60_000), authTime: s(NOW) });
    expect(readSessionTimes('not-a-jwt')).toBeNull();
    expect(readSessionTimes(null)).toBeNull();
  });

  it('refreshes once less than the threshold is left, and not before', async () => {
    mocks.fetch.mockResolvedValue(json(200, { token: 'fresh', expires_in: 3600 }));

    setToken(tokenWith(SESSION_REFRESH_WHEN_LEFT_MS + 60_000, 10 * 60_000));
    await maybeRefreshSession(NOW);
    expect(mocks.fetch).not.toHaveBeenCalled();

    setToken(tokenWith(SESSION_REFRESH_WHEN_LEFT_MS - 60_000, 20 * 60_000));
    await maybeRefreshSession(NOW);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(new URL(mocks.fetch.mock.calls[0]![0] as string, 'http://x').pathname).toBe('/super-admin/session/refresh');
    expect(sessionStorage.getItem('sa_token')).toBe('fresh');
  });

  it('sends one refresh however many requests ask at once', async () => {
    let answer!: (r: Response) => void;
    mocks.fetch.mockReturnValue(new Promise<Response>((res) => { answer = res; }));
    setToken(tokenWith(60_000, 60 * 60_000));
    const a = maybeRefreshSession(NOW);
    const b = maybeRefreshSession(NOW);
    answer(json(200, { token: 'fresh', expires_in: 3600 }));
    await Promise.all([a, b]);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it('does not refresh an expired token, nor a sign-in 12 hours old', async () => {
    setToken(tokenWith(-1_000, 30 * 60_000));
    await maybeRefreshSession(NOW);
    setToken(tokenWith(60_000, 12 * 60 * 60_000));
    await maybeRefreshSession(NOW);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('a failed refresh is swallowed: the next request\'s 401 decides', async () => {
    mocks.fetch.mockResolvedValue(json(401, { message: 'Your session has ended. Sign in again.' }));
    setToken(tokenWith(60_000, 60 * 60_000));
    await expect(maybeRefreshSession(NOW)).resolves.toBeUndefined();
    expect(window.location.href).toBe('');
  });

  it('saFetch starts the refresh beside the request when it is due', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    try {
      mocks.fetch.mockImplementation(async (url: string) =>
        url.endsWith('/session/refresh') ? json(200, { token: 'fresh', expires_in: 3600 }) : json(200, { ok: true }));
      setToken(tokenWith(60_000, 60 * 60_000));
      await saFetch('/super-admin/tenants');
      await maybeRefreshSession(NOW); // the in-flight refresh, if one is running
      const paths = mocks.fetch.mock.calls.map(([u]) => new URL(u as string, 'http://x').pathname);
      expect(paths).toContain('/super-admin/session/refresh');
      expect(paths).toContain('/super-admin/tenants');
      expect(sessionStorage.getItem('sa_token')).toBe('fresh');
    } finally {
      vi.useRealTimers();
    }
  });
});
