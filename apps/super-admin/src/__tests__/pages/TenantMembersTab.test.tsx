import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, within, cleanup } from '@testing-library/react';

/**
 * The Members tab's add-user flow: what the super admin is told about the
 * invitation email once the modal closes.
 *
 * `POST /super-admin/tenants/:id/users` issues the invitation and answers
 * `invite_email`. Before, it answered `{ membership }` only and the tab said
 * nothing, so a person added on a server with no mail transport was never told
 * and the super admin could not know. The three answers are the server's
 * (sent / not sent with a reason) and an older server's (absent).
 */

const mocks = vi.hoisted(() => ({ addUserToTenant: vi.fn(), changeMembershipRole: vi.fn(), reload: vi.fn() }));

vi.mock('../../api/super-admin', () => ({
  addUserToTenant: mocks.addUserToTenant,
  changeMembershipRole: mocks.changeMembershipRole,
  revokeMembership: vi.fn(),
}));

import type { SuperAdminTenantMember } from '@magick-agency/contracts/api/platform/super-admin';
import { TenantMembersTab } from '../../pages/super-admin/tenant-detail/TenantMembersTab';

const MEMBERSHIP = { id: 'm-1', tenant_id: 't-1', user_id: 'u-1', role: 'operator', status: 'active' };

async function addOperator() {
  render(
    <TenantMembersTab
      tenantId="t-1"
      tenantName="Acme"
      members={[]}
      accounts={[]}
      refreshError={null}
      reload={mocks.reload}
    />,
  );
  fireEvent.click(screen.getAllByRole('button', { name: /add user/i })[0]!);
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'pat@acme.test' } });
  fireEvent.change(screen.getByLabelText('Role'), { target: { value: 'operator' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add User' }));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.reload.mockResolvedValue(undefined);
});
afterEach(() => cleanup());

describe('adding a user', () => {
  it('says the invitation email was sent when the server sent it', async () => {
    mocks.addUserToTenant.mockResolvedValue({ membership: MEMBERSHIP, invite_email: { sent: true } });
    await addOperator();

    const note = await screen.findByRole('status');
    expect(note.textContent).toBe('Added pat@acme.test as Operator. The invitation email was sent.');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(mocks.addUserToTenant).toHaveBeenCalledWith('t-1', { email: 'pat@acme.test', role: 'operator', name: undefined });
  });

  it('warns that the person was added but not emailed when the send failed', async () => {
    mocks.addUserToTenant.mockResolvedValue({
      membership: MEMBERSHIP, invite_email: { sent: false, reason: 'failed' },
    });
    await addOperator();

    const warning = await screen.findByRole('alert');
    expect(warning.textContent).toBe(
      'Added pat@acme.test as Operator, but the invitation email was not sent '
      + '(the mail provider did not accept it). pat@acme.test has not been told they were added.',
    );
    // The add succeeded: the modal closed and no success note claims the mail went.
    expect(screen.queryByRole('button', { name: 'Add User' })).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('names a missing mail configuration as the reason', async () => {
    mocks.addUserToTenant.mockResolvedValue({
      membership: MEMBERSHIP, invite_email: { sent: false, reason: 'not_configured' },
    });
    await addOperator();

    expect((await screen.findByRole('alert')).textContent).toMatch(/email is not configured on the server/);
  });

  it('says only that the user was added when an older server answers no invite_email', async () => {
    mocks.addUserToTenant.mockResolvedValue({ membership: MEMBERSHIP });
    await addOperator();

    const note = await screen.findByRole('status');
    expect(note.textContent).toBe('Added pat@acme.test as Operator.');
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('somebody who signs in with a mobile number (MN3)', () => {
  const RAVI: SuperAdminTenantMember = {
    id: 'm-2', user_id: 'u-2', tenant_id: 't-1', role: 'agent', status: 'active', email: null,
    phone_e164: '+919876544821', phone_number: '0000000000', display_name: 'Ravi Kumar', avatar_url: null,
    user_status: 'active', created_at: '2026-12-01T00:00:00Z',
  };

  const openRole = (member: SuperAdminTenantMember) => {
    render(<TenantMembersTab tenantId="t-1" tenantName="Acme" members={[member]} accounts={[]} refreshError={null} reload={mocks.reload} />);
    fireEvent.click(screen.getByRole('button', { name: /^Change role for/ }));
  };
  const save = () => screen.getByRole('button', { name: 'Change role' }) as HTMLButtonElement;

  it('is named by the number, and offered Agent alone, with the reason', () => {
    openRole(RAVI);
    expect(screen.getByText('+91 98765 44821')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Revoke +91 98765 44821' })).toBeTruthy();
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Agent']);
    expect(screen.getByText(/signs in with a mobile number, so they can only be an agent/)).toBeTruthy();
    expect(save().disabled).toBe(true);
  });

  it('is labelled Paused, with Revoke but no role change, while their seat is paused (MN12)', () => {
    render(
      <TenantMembersTab
        tenantId="t-1" tenantName="Acme" accounts={[]} refreshError={null} reload={mocks.reload}
        members={[{ ...RAVI, status: 'inactive' }, { ...RAVI, id: 'm-3', email: 'asha@acme.test' }]}
      />,
    );
    const paused = within(screen.getByText('+91 98765 44821').closest('tr')!);
    expect(paused.getByText('Paused')).toBeTruthy();
    expect(paused.queryByText('Active')).toBeNull();
    expect(paused.queryByRole('button', { name: /^Change role/ })).toBeNull();
    expect(paused.getByRole('button', { name: 'Revoke +91 98765 44821' })).toBeTruthy();

    const active = within(screen.getByText('asha@acme.test').closest('tr')!);
    expect(active.getByText('Active')).toBeTruthy();
    expect(active.getByRole('button', { name: 'Change role for asha@acme.test' })).toBeTruthy();
  });

  it('says the same when the server refuses a role with email_required', async () => {
    // Loaded with an address that has since been taken away.
    mocks.changeMembershipRole.mockRejectedValue(Object.assign(new Error('x'), { details: { code: 'email_required' } }));
    openRole({ ...RAVI, email: 'ravi@acme.test' });
    expect(screen.getAllByRole('option').length).toBe(6);
    fireEvent.change(screen.getByLabelText('Role'), { target: { value: 'viewer' } });
    fireEvent.click(save());
    expect(await screen.findByText(/so they can only be an agent/)).toBeTruthy();
  });
});
