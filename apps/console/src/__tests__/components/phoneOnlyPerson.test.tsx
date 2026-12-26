import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { TenantMember } from '../../types/team';

/**
 * Somebody with a mobile number and no email address, wherever the console names a person
 * (docs/mobile-number-sign-in.md MN7, MN11): their own number to themselves, a name or its ending to
 * everybody else.
 */

const mocks = vi.hoisted(() => ({ user: {} as Record<string, unknown> }));

vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => ({ user: mocks.user, tenants: [], logout: vi.fn() }) }));
vi.mock('../../contexts/TenantContext', () => ({
  useTenant: () => ({ tenantId: 't-1', accountId: 'a-1', activeTenant: { id: 't-1', name: 'Acme' }, accounts: [] }),
}));
vi.mock('../../contexts/ThemeContext', () => ({
  useTheme: () => ({ theme: 'light', toggleTheme: vi.fn() }),
  useOptionalTheme: () => null,
}));

import { ProfileMenu } from '../../components/layout/ProfileMenu';
import { AgentAccountMenu } from '../../components/agency/AgentAccountMenu';
import ProfileSettingsPage from '../../pages/settings/ProfileSettingsPage';
import { staffingAgentsOf } from '../../hooks/useCampaignStaffing';
import { listenHistoryFilterOptions } from '../../utils/listen/listenHistory';

const NUMBER = '+91 98765 44821';

beforeEach(() => {
  mocks.user = { id: 'u-1', email: null, phone_e164: '+919876544821', display_name: 'Ravi Kumar', avatar_url: null };
});
afterEach(cleanup);

describe('to themselves', () => {
  it('the profile menu shows the name and the number', () => {
    render(<MemoryRouter><ProfileMenu /></MemoryRouter>);
    fireEvent.click(screen.getByTestId('profile-menu-trigger'));
    expect(screen.getByTestId('profile-menu').textContent).toContain(`Ravi Kumar${NUMBER}`);
  });

  it('the profile menu shows the ending when there is no name, and an email address once', () => {
    mocks.user = { ...mocks.user, display_name: null };
    const { unmount } = render(<MemoryRouter><ProfileMenu /></MemoryRouter>);
    fireEvent.click(screen.getByTestId('profile-menu-trigger'));
    expect(screen.getByTestId('profile-menu').textContent).toContain(`Mobile ending 4821${NUMBER}`);
    unmount();

    mocks.user = { ...mocks.user, email: 'ravi@acme.test' };
    render(<MemoryRouter><ProfileMenu /></MemoryRouter>);
    fireEvent.click(screen.getByTestId('profile-menu-trigger'));
    expect(within(screen.getByTestId('profile-menu')).getAllByText('ravi@acme.test')).toHaveLength(1);
  });

  it('the station’s account menu shows the name and the number, and the ending when there is no name', () => {
    const { unmount } = render(<AgentAccountMenu lockedReason={null} />);
    fireEvent.click(screen.getByTestId('agent-account-trigger'));
    expect(screen.getByTestId('agent-account-panel').textContent).toContain(`Ravi Kumar${NUMBER}`);
    unmount();

    mocks.user = { ...mocks.user, display_name: null };
    render(<AgentAccountMenu lockedReason={null} />);
    fireEvent.click(screen.getByTestId('agent-account-trigger'));
    expect(screen.getByTestId('agent-account-panel').textContent).toContain(`Mobile ending 4821${NUMBER}`);
  });

  it('Profile shows the number as how they sign in', () => {
    render(<ProfileSettingsPage />);
    expect(screen.getByText('Mobile number')).toBeTruthy();
    expect(screen.queryByText('Email')).toBeNull();
    expect(screen.getByTestId('profile-email').textContent).toBe(NUMBER);
    expect(screen.getByText(/You sign in with this mobile number/)).toBeTruthy();
  });
});

describe('to everybody else', () => {
  const nameless = {
    membership: { id: 'm-1', user_id: 'u-1', tenant_id: 't-1', account_id: 'a-1', role: 'agent', status: 'active' },
    user: { id: 'u-1', email: null, phone_e164: '+919876544821', display_name: null, avatar_url: null },
  } as unknown as TenantMember;

  it('campaign staffing and the listening filter show the ending alone', () => {
    const [agent] = staffingAgentsOf([nameless], [], 'a-1');
    expect(agent).toMatchObject({ name: 'Mobile ending 4821', email: null });
    expect(JSON.stringify(agent)).not.toContain('98765');
    expect(listenHistoryFilterOptions([nameless], [], {}, 'a-1').agents).toEqual([{ id: 'u-1', name: 'Mobile ending 4821' }]);
  });
});
