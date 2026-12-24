/**
 * The Admins page's two-step sign-in parts (docs/security.md SEC40, SEC46, SEC49): whether each
 * admin has it, resetting it for another admin with your own password, and the 12-character
 * least length on a new admin's password.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import type { SuperAdmin } from '@magick-agency/contracts/api/platform/super-admin';

const mocks = vi.hoisted(() => ({
  listAdmins: vi.fn(),
  resetAdminMfa: vi.fn(),
  showToast: vi.fn(),
}));

vi.mock('../../api/super-admin', () => ({
  listAdmins: mocks.listAdmins,
  resetAdminMfa: mocks.resetAdminMfa,
  createAdmin: vi.fn(),
  removeAdmin: vi.fn(),
  reactivateAdmin: vi.fn(),
  resetAdminPassword: vi.fn(),
  SUPER_ADMIN_PASSWORD_MIN: 12,
}));

vi.mock('../../contexts/SuperAdminContext', () => ({
  useSuperAdmin: () => ({ admin: { id: 'me' } }),
}));

vi.mock('@magick-agency/web-ui/contexts/ToastContext', () => ({
  useToast: () => ({ showToast: mocks.showToast, showErrorToast: vi.fn() }),
}));

import SAAdminsPage from '../../pages/super-admin/SAAdminsPage';

function admin(id: string, name: string, mfa: boolean, extra: Partial<SuperAdmin> = {}): SuperAdmin {
  return {
    id, name, email: `${id}@example.com`, status: 'active', is_system: false, mfa_enabled: mfa,
    created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', ...extra,
  };
}

const ADMINS = [
  admin('me', 'Me', true),
  admin('ravi', 'Ravi', true),
  admin('neha', 'Neha', false),
  admin('sys', 'System', true, { is_system: true }),
];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listAdmins.mockResolvedValue({ admins: ADMINS });
});

describe('two-step sign-in on the Admins page', () => {
  it('shows who has it, and offers a reset only for another enrolled, non-system admin', async () => {
    render(<SAAdminsPage />);
    const row = (name: string) => screen.getByText(name).closest('tr')!;
    await screen.findByText('Ravi');
    expect(within(row('Ravi')).getByText('On')).toBeTruthy();
    expect(within(row('Neha')).getByText('Not set up')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Reset two-step sign-in for Ravi' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Reset two-step sign-in for Neha' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reset two-step sign-in for Me' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reset two-step sign-in for System' })).toBeNull();
  });

  it('resets it with the acting admin\'s password, then reloads the list', async () => {
    mocks.resetAdminMfa.mockResolvedValue({ success: true });
    render(<SAAdminsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reset two-step sign-in for Ravi' }));
    fireEvent.change(screen.getByLabelText('Your password'), { target: { value: 'my-own-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Reset two-step sign-in' }));
    await waitFor(() => expect(mocks.resetAdminMfa).toHaveBeenCalledWith('ravi', { admin_password: 'my-own-password' }));
    await waitFor(() => expect(mocks.showToast).toHaveBeenCalledWith('Two-step sign-in reset for ravi@example.com', 'success'));
    expect(mocks.listAdmins).toHaveBeenCalledTimes(2);
  });

  it('shows the server\'s refusal in the dialog', async () => {
    mocks.resetAdminMfa.mockRejectedValue(new Error('Your password is not right'));
    render(<SAAdminsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reset two-step sign-in for Ravi' }));
    fireEvent.change(screen.getByLabelText('Your password'), { target: { value: 'wrong' } });
    fireEvent.click(screen.getByRole('button', { name: 'Reset two-step sign-in' }));
    expect(await screen.findByText('Your password is not right')).toBeTruthy();
  });

  it('asks for at least 12 characters in a new admin\'s password', async () => {
    render(<SAAdminsPage />);
    fireEvent.click(await screen.findByRole('button', { name: /Add admin/ }));
    const pw = screen.getByLabelText('Password') as HTMLInputElement;
    expect(pw.minLength).toBe(12);
    expect(pw.placeholder).toBe('At least 12 characters');
  });
});

describe('the eye on the Admins page’s password fields', () => {
  const type = (label: string) => (screen.getByLabelText(label) as HTMLInputElement).type;

  it('is on each field of Reset password, one at a time, and starts hidden each time it opens', async () => {
    render(<SAAdminsPage />);
    const openIt = () => fireEvent.click(screen.getByRole('button', { name: 'Reset password for Ravi' }));
    await screen.findByText('Ravi');
    openIt();
    const eyes = screen.getAllByRole('button', { name: 'Show password' });
    expect(eyes).toHaveLength(3);
    fireEvent.click(eyes[1]!);
    expect([type('Your password'), type('New password'), type('Confirm new password')]).toEqual(['password', 'text', 'password']);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    openIt();
    expect(type('New password')).toBe('password');
  });

  it('is on Add admin and on Reset two-step sign-in', async () => {
    render(<SAAdminsPage />);
    fireEvent.click(await screen.findByRole('button', { name: /Add admin/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Show password' }));
    expect(type('Password')).toBe('text');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    fireEvent.click(screen.getByRole('button', { name: 'Reset two-step sign-in for Ravi' }));
    fireEvent.click(screen.getByRole('button', { name: 'Show password' }));
    expect(type('Your password')).toBe('text');
  });
});
