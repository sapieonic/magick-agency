/**
 * Change password with a wrong current password (docs/security.md SEC54): the server answers
 * 422 `current_password_wrong`, the form says so inline, and the admin stays signed in (no token
 * cleared, no trip to /login). Only a 401 means the session has ended. Mutation-checked: the
 * server's old 401 (fed here as the answer) reds it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), logout: vi.fn() }));
vi.stubGlobal('fetch', mocks.fetch);
Object.defineProperty(window, 'location', { value: { href: '' }, writable: true });

vi.mock('../../contexts/SuperAdminContext', () => ({
  useSuperAdmin: () => ({ admin: { id: 'a-1', email: 'asha@example.in', name: 'Asha Rao' }, logout: mocks.logout }),
}));
vi.mock('../../components/layout/SuperAdminSidebar', () => ({ SuperAdminSidebar: () => null }));

import { SuperAdminLayout } from '../../components/layout/SuperAdminLayout';
import { clearToken, hasToken, setToken } from '../../api/super-admin';

const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), {
  status, headers: new Headers({ 'Content-Type': 'application/json' }),
});

function openAndSubmit(container: HTMLElement): void {
  fireEvent.click(screen.getByTitle('Change Password'));
  const field = (ac: string, i = 0) => container.querySelectorAll<HTMLInputElement>(`input[autocomplete="${ac}"]`)[i]!;
  fireEvent.change(field('current-password'), { target: { value: 'not-my-password' } });
  fireEvent.change(field('new-password', 0), { target: { value: 'a-new-password-1234' } });
  fireEvent.change(field('new-password', 1), { target: { value: 'a-new-password-1234' } });
  fireEvent.submit(container.querySelector('form')!);
}

beforeEach(() => {
  vi.clearAllMocks();
  window.location.href = '';
  setToken('the-session-token');
});
afterEach(() => clearToken());

describe('Change password: a wrong current password (SEC54)', () => {
  it('shows the server\'s message inline and keeps the admin signed in', async () => {
    mocks.fetch.mockResolvedValue(answer(422, {
      error: 'Unprocessable Entity', code: 'current_password_wrong', message: 'Your current password is wrong.',
    }));
    const { container } = render(<MemoryRouter><SuperAdminLayout /></MemoryRouter>);
    openAndSubmit(container);
    expect(await screen.findByText('Your current password is wrong.')).toBeTruthy();
    expect(window.location.href).toBe('');
    expect(hasToken()).toBe(true);
    expect(mocks.logout).not.toHaveBeenCalled();
    // The form stays open for another try.
    await waitFor(() => expect(container.querySelector('button[type="submit"]')?.textContent).toBe('Change Password'));
  });
});

describe('Change password: the eye on each field', () => {
  it('shows one field at a time, and all three start hidden when the dialog opens again', () => {
    const { container } = render(<MemoryRouter><SuperAdminLayout /></MemoryRouter>);
    const types = () => [...container.querySelectorAll<HTMLInputElement>('form input')].map((i) => i.type);
    fireEvent.click(screen.getByTitle('Change Password'));
    expect(types()).toEqual(['password', 'password', 'password']);
    fireEvent.click(screen.getAllByRole('button', { name: 'Show password' })[1]!);
    expect(types()).toEqual(['password', 'text', 'password']);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByTitle('Change Password'));
    expect(types()).toEqual(['password', 'password', 'password']);
  });
});
