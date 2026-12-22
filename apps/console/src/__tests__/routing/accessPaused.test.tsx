import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

/** Every seat paused (docs/mobile-number-sign-in.md MN12): one screen in place of every page. */

const auth = vi.hoisted(() => ({
  user: { id: 'u1', email: null, phone_e164: '+919876544821', display_name: 'Asha' },
  loading: false,
  tenants: [] as unknown[],
  pendingEmailVerification: false,
  accessPaused: true,
  logout: vi.fn(),
  refreshSession: vi.fn(),
}));
vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => auth }));
vi.mock('../../contexts/TenantContext', () => ({
  useTenant: () => ({ tenantId: null, accountId: null, accountResolution: 'ready' }),
}));
vi.mock('../../contexts/UrlScopeContext', () => ({ useUrlScope: () => ({ scope: null, go: vi.fn() }) }));

import { ScopeGate } from '../../components/routing/ScopeGate';

const renderGate = () => render(
  <MemoryRouter initialEntries={['/dialer']}>
    <Routes><Route element={<ScopeGate />}><Route path="*" element={<p>The page</p>} /></Route></Routes>
  </MemoryRouter>,
);

beforeEach(() => {
  auth.accessPaused = true;
  auth.logout.mockReset();
  auth.refreshSession.mockReset().mockResolvedValue(true);
});

describe('ScopeGate with every seat paused', () => {
  it('says so, whose number it is and what to do, and shows no page', () => {
    renderGate();
    expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1, name: 'Your access is paused' }));
    expect(screen.getByText(/\+91 98765 44821\. Your access is paused\. Ask your supervisor to turn it back on\./)).toBeTruthy();
    expect(screen.queryByText('The page')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(auth.logout).toHaveBeenCalledTimes(1);
  });

  it('"Check again" reads the session, and says when nothing changed or nothing answered', async () => {
    renderGate();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Check again' })); });
    expect(screen.getByRole('status').textContent).toMatch(/still paused/i);
    auth.refreshSession.mockResolvedValue(false);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Check again' })); });
    expect(screen.getByRole('status').textContent).toMatch(/check your internet/i);
  });

  it('is out of the way otherwise', () => {
    auth.accessPaused = false;
    renderGate();
    expect(screen.getByText('The page')).toBeTruthy();
  });
});
