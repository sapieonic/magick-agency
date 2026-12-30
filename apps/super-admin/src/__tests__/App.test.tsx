import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  hasToken: vi.fn(),
  getSuperAdminMe: vi.fn(),
  superAdminLogin: vi.fn(),
  verifyMfa: vi.fn(),
  setToken: vi.fn(),
  clearToken: vi.fn(),
  listTenants: vi.fn(),
}));

vi.mock('../api/super-admin', () => ({
  hasToken: mocks.hasToken,
  getSuperAdminMe: mocks.getSuperAdminMe,
  superAdminLogin: mocks.superAdminLogin,
  verifyMfa: mocks.verifyMfa,
  startMfaEnrolment: vi.fn(),
  confirmMfaEnrolment: vi.fn(),
  superAdminLogout: vi.fn(),
  maybeRefreshSession: vi.fn(),
  SuperAdminApiError: class SuperAdminApiError extends Error {},
  SUPER_ADMIN_PASSWORD_MIN: 12,
  setToken: mocks.setToken,
  clearToken: mocks.clearToken,
  listTenants: mocks.listTenants,
  changePassword: vi.fn(),
}));

import { App } from '../App';

const ADMIN = {
  id: 'a-1', email: 'root@example.com', name: 'Root', status: 'active' as const,
  is_system: false, mfa_enabled: true, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listTenants.mockResolvedValue({ tenants: [] });
});

/**
 * The routes sit at the root (`/tenants`, not `/super-admin/tenants`)
 * so the dev proxy and a static host never mistake a page load for an API call.
 */
describe('App routing', () => {
  it('sends an unauthenticated visitor to /login and shows the admin sign-in', async () => {
    mocks.hasToken.mockReturnValue(false);
    window.history.pushState({}, '', '/tenants');
    render(<App />);
    await screen.findByText('Platform Administration');
    expect(window.location.pathname).toBe('/login');
    expect(screen.getByRole('button', { name: 'Sign In as Admin' })).toBeTruthy();
  });

  it('signs in with email, password and a code (two steps), then lands on the tenants list', async () => {
    mocks.hasToken.mockReturnValue(false);
    mocks.superAdminLogin.mockResolvedValue({ mfa: 'verify', challenge_token: 'ch', expires_in: 300 });
    mocks.verifyMfa.mockResolvedValue({ token: 'jwt', expires_in: 3600, admin: { id: 'a-1', email: ADMIN.email, name: 'Root' } });
    mocks.getSuperAdminMe.mockResolvedValue({ admin: ADMIN });
    window.history.pushState({}, '', '/login');
    render(<App />);
    fireEvent.change(await screen.findByLabelText('Email'), { target: { value: ADMIN.email } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret-pass' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign In as Admin' }));
    await waitFor(() => expect(mocks.superAdminLogin).toHaveBeenCalledWith(ADMIN.email, 'secret-pass'));
    // The password alone keeps no session (docs/security.md SEC44).
    expect(mocks.setToken).not.toHaveBeenCalled();
    fireEvent.change(await screen.findByLabelText('Code'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(mocks.verifyMfa).toHaveBeenCalledWith('ch', { code: '123456' }));
    expect(mocks.setToken).toHaveBeenCalledWith('jwt');
    await waitFor(() => expect(window.location.pathname).toBe('/tenants'));
    await screen.findByRole('heading', { name: 'Tenants' });
  });

  it('offers exactly the surfaces plan 3.4 keeps, and none of the deleted ones', async () => {
    mocks.hasToken.mockReturnValue(true);
    mocks.getSuperAdminMe.mockResolvedValue({ admin: ADMIN });
    window.history.pushState({}, '', '/');
    render(<App />);
    await screen.findByRole('heading', { name: 'Tenants' });
    const nav = screen.getAllByRole('link').map((a) => a.textContent?.trim());
    // Telephony Credentials: decision B20 (super-admins manage tenant carrier credentials).
    expect(nav).toEqual(['Tenants', 'Users', 'Admins', 'Phone Numbers', 'Telephony Credentials', 'SIP Trunks', 'Feature Flags', 'Usage', 'Audit Log']);
  });

  it('shows the signed-in admin and unknown paths fall back to the tenants list', async () => {
    mocks.hasToken.mockReturnValue(true);
    mocks.getSuperAdminMe.mockResolvedValue({ admin: ADMIN });
    window.history.pushState({}, '', '/super-admin/providers');
    render(<App />);
    await screen.findByRole('heading', { name: 'Tenants' });
    expect(screen.getByText('Root')).toBeTruthy();
    expect(window.location.pathname).toBe('/tenants');
  });
});
