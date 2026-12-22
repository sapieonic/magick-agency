import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import type { SuperAdminTenantRetention } from '@magick-agency/contracts/api/platform/super-admin';
import type { CustomerErasureResponse } from '@magick-agency/contracts/api/agency/customer-erasure';

/**
 * The tenant page's Data tab (docs/security.md §6): the retention period (the deployment's or the
 * tenant's own, held to the server's bounds) and "Erase this number" behind a confirm, with the
 * server's 409 shown in plain words.
 */

const mocks = vi.hoisted(() => ({
  getTenantRetention: vi.fn(),
  setTenantRetention: vi.fn(),
  eraseTenantNumber: vi.fn(),
  useTenant: vi.fn(),
}));

vi.mock('../../api/super-admin', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../api/super-admin')>();
  return {
    SuperAdminApiError: real.SuperAdminApiError,
    getTenantRetention: mocks.getTenantRetention,
    setTenantRetention: mocks.setTenantRetention,
    eraseTenantNumber: mocks.eraseTenantNumber,
    getTenantAccess: vi.fn(),
    getTenantAccounts: vi.fn().mockResolvedValue([]),
    getTenantPhoneNumbers: vi.fn().mockResolvedValue([]),
    listPhoneNumbers: vi.fn(), assignPhoneNumber: vi.fn(), unassignPhoneNumber: vi.fn(),
  };
});
vi.mock('../../hooks/useSuperAdminTenant', () => ({ useSuperAdminTenant: mocks.useTenant }));
vi.mock('@magick-agency/web-ui/contexts/ToastContext', () => ({
  useToast: () => ({ showToast: vi.fn(), showErrorToast: vi.fn() }),
}));

import SATenantDetailPage from '../../pages/super-admin/SATenantDetailPage';
import { SuperAdminApiError } from '../../api/super-admin';

const DEPLOYMENT: SuperAdminTenantRetention = {
  tenant_id: 't-1', retention_days: null, deployment_days: 180, effective_days: 180, min_days: 30, max_days: 3650,
  updated_at: null, updated_by: null,
};

const ERASED: CustomerErasureResponse = {
  erased: {
    contacts: 2, attempts: 5, softphone_calls: 1, inbound_calls: 0, call_records: 6, call_readings: 1,
    voicemails: 0, automation_runs: 0, dnc_messages: 0, dnc_removals: 0, import_samples: 0,
  },
  dnc: 'added',
  files_not_deleted: 0,
};

async function openTab(retention: SuperAdminTenantRetention = DEPLOYMENT) {
  mocks.getTenantRetention.mockResolvedValue(retention);
  mocks.useTenant.mockReturnValue({
    data: {
      tenant: {
        id: 't-1', name: 'Acme', slug: 'acme', status: 'active', settings: {}, created_at: '', updated_at: '',
        member_count: 1, access_level: 'active',
      },
      members: [],
    },
    loading: false, error: null, refreshError: null, reload: vi.fn(), setAccessLevel: vi.fn(),
  });
  render(
    <MemoryRouter initialEntries={['/tenants/t-1?tab=data']}>
      <Routes><Route path="/tenants/:id" element={<SATenantDetailPage />} /></Routes>
    </MemoryRouter>,
  );
  await screen.findByTestId('tenant-retention-summary');
}

beforeEach(() => { vi.clearAllMocks(); });

describe('Data tab: retention', () => {
  it('says the tenant follows the deployment\'s period, and Save waits for a change', async () => {
    await openTab();
    expect((screen.getByTestId('tenant-retention-summary')).textContent).toContain('deleted 180 days after');
    expect((screen.getByTestId('tenant-retention-summary')).textContent).toContain("follows the deployment's period (180 days)");
    expect((screen.getByRole('button', { name: 'Save period' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('sets the tenant\'s own period, held to the bounds, and shows what was saved', async () => {
    await openTab();
    fireEvent.click(screen.getByRole('radio', { name: /its own period/ }));
    const input = screen.getByLabelText('Days (30 to 3650)');
    fireEvent.change(input, { target: { value: '20' } });
    expect((screen.getByRole('button', { name: 'Save period' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(input, { target: { value: '90' } });
    mocks.setTenantRetention.mockResolvedValue({
      ...DEPLOYMENT, retention_days: 90, effective_days: 90, updated_at: '2026-12-19T10:00:00.000Z',
      updated_by: { id: 'sa-1', email: 'ops@agency.test' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save period' }));
    await waitFor(() => expect(mocks.setTenantRetention).toHaveBeenCalledWith('t-1', { retention_days: 90 }));
    expect((await screen.findByRole('status')).textContent).toContain('kept for 90 days');
    expect((screen.getByTestId('tenant-retention-summary')).textContent).toContain('ops@agency.test');
  });

  it('goes back to the deployment\'s period with null', async () => {
    await openTab({ ...DEPLOYMENT, retention_days: 60, effective_days: 60, updated_at: '2026-12-01T00:00:00.000Z', updated_by: null });
    fireEvent.click(screen.getByRole('radio', { name: /deployment's period/ }));
    mocks.setTenantRetention.mockResolvedValue(DEPLOYMENT);
    fireEvent.click(screen.getByRole('button', { name: 'Save period' }));
    await waitFor(() => expect(mocks.setTenantRetention).toHaveBeenCalledWith('t-1', { retention_days: null }));
  });
});

describe('Data tab: erase a number', () => {
  it('erases only after the confirm, and says what went', async () => {
    await openTab();
    const button = screen.getByRole('button', { name: 'Erase this number' });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/Number, with country code/), { target: { value: '9876543210' } });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/Number, with country code/), { target: { value: '+919876543210' } });
    fireEvent.click(button);
    const dialog = await screen.findByRole('dialog');
    expect((dialog).textContent).toContain('+919876543210');
    expect(mocks.eraseTenantNumber).not.toHaveBeenCalled();
    // Blocking the number is ticked by default, and says it is for good (SEC113).
    expect((within(dialog).getByRole('checkbox', { name: 'Also add this number to Do Not Call' }) as HTMLInputElement).checked).toBe(true);
    expect(dialog.textContent).toContain('This block cannot be removed later.');
    mocks.eraseTenantNumber.mockResolvedValue(ERASED);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Erase' }));
    await waitFor(() => expect(mocks.eraseTenantNumber).toHaveBeenCalledWith('t-1', { phone_e164: '+919876543210', add_to_dnc: true }));
    expect((await screen.findByRole('status')).textContent).toContain('Deleted 2 roster rows, 5 call attempts, 1 soft-phone call, 6 call records.');
  });

  it('unticked, erases the data only and says the number was not blocked; the next confirm opens ticked (SEC113)', async () => {
    await openTab();
    fireEvent.change(screen.getByLabelText(/Number, with country code/), { target: { value: '+919876543210' } });
    fireEvent.click(screen.getByRole('button', { name: 'Erase this number' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('checkbox'));
    expect(dialog.textContent).toContain('can be called again if it is uploaded in a future list');
    mocks.eraseTenantNumber.mockResolvedValue({ ...ERASED, dnc: 'not_added' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Erase' }));
    await waitFor(() => expect(mocks.eraseTenantNumber).toHaveBeenCalledWith('t-1', { phone_e164: '+919876543210', add_to_dnc: false }));
    expect((await screen.findByRole('status')).textContent).toContain('was not added to the Do Not Call list');

    fireEvent.change(screen.getByLabelText(/Number, with country code/), { target: { value: '+919876543211' } });
    fireEvent.click(screen.getByRole('button', { name: 'Erase this number' }));
    expect((within(await screen.findByRole('dialog')).getByRole('checkbox') as HTMLInputElement).checked).toBe(true);
  });

  it('Cancel erases nothing', async () => {
    await openTab();
    fireEvent.change(screen.getByLabelText(/Number, with country code/), { target: { value: '+919876543210' } });
    fireEvent.click(screen.getByRole('button', { name: 'Erase this number' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    expect(mocks.eraseTenantNumber).not.toHaveBeenCalled();
  });

  it('a call in progress (409) is said plainly', async () => {
    await openTab();
    fireEvent.change(screen.getByLabelText(/Number, with country code/), { target: { value: '+919876543210' } });
    fireEvent.click(screen.getByRole('button', { name: 'Erase this number' }));
    mocks.eraseTenantNumber.mockRejectedValue(new SuperAdminApiError(409, {}, 'Conflict'));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Erase' }));
    expect(await screen.findByText(/in progress or being wrapped up/)).toBeTruthy();
  });
});
