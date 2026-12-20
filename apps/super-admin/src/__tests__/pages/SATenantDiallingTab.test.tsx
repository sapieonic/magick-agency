import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import type { SuperAdminTenantDiallingPolicy } from '@magick-agency/contracts/api/platform/super-admin';

/**
 * The tenant page's Dialling tab (docs/security.md SEC19): what the tenant dials under, the form's
 * rules (hours inside the absolute bound, 8 AM–9 PM, SEC19a; codes, the pause limit, a reason), only what changed sent,
 * and the saved policy shown with no second read.
 */

const mocks = vi.hoisted(() => ({
  getTenantDiallingPolicy: vi.fn(),
  updateTenantDiallingPolicy: vi.fn(),
  useTenant: vi.fn(),
}));

vi.mock('../../api/super-admin', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../api/super-admin')>();
  return {
    SuperAdminApiError: real.SuperAdminApiError,
    getTenantDiallingPolicy: mocks.getTenantDiallingPolicy,
    updateTenantDiallingPolicy: mocks.updateTenantDiallingPolicy,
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
import { bodyFromForm, codesLine, formFromPolicy, parseCodes } from '../../pages/super-admin/tenant-dialling/diallingPolicyForm';

const PLATFORM = {
  calling_ceiling: { start: '08:00', end: '19:00' },
  allowed_calling_codes: ['91'],
  max_abandonment_ceiling_pct: 10,
};

const DEFAULTS: SuperAdminTenantDiallingPolicy = {
  tenant_id: 't-1',
  effective: PLATFORM,
  platform: PLATFORM,
  overrides: { calling_ceiling: null, allowed_calling_codes: null, max_abandonment_ceiling_pct: null },
  dialled_calling_codes: [],
  calling_ceiling_bound: { start: '08:00', end: '21:00' },
  updated_at: null,
};

const OWN: SuperAdminTenantDiallingPolicy = {
  ...DEFAULTS,
  effective: { calling_ceiling: { start: '09:00', end: '18:00' }, allowed_calling_codes: ['91', '44'], max_abandonment_ceiling_pct: 15 },
  overrides: { calling_ceiling: { start: '09:00', end: '18:00' }, allowed_calling_codes: ['91', '44'], max_abandonment_ceiling_pct: 15 },
  dialled_calling_codes: ['44'],
  updated_at: '2026-12-10T09:30:00.000Z',
};

async function openTab(policy: SuperAdminTenantDiallingPolicy) {
  mocks.getTenantDiallingPolicy.mockResolvedValue(policy);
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
    <MemoryRouter initialEntries={['/tenants/t-1?tab=dialling']}>
      <Routes><Route path="/tenants/:id" element={<SATenantDetailPage />} /></Routes>
    </MemoryRouter>,
  );
  return screen.findByTestId('tenant-dialling-summary');
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('the summary', () => {
  it('says the hours in the customer’s time, the countries, the pause limit and the countries called', async () => {
    const summary = await openTab(OWN);
    expect(summary.textContent).toMatch(/9:00 AM to 6:00 PM, the customer’s local time/);
    expect(summary.textContent).toMatch(/\+91, \+44/);
    expect(summary.textContent).toMatch(/15% abandoned calls/);
    expect(summary.textContent).toMatch(/Countries called\+44/);
  });
});

describe('the form', () => {
  it('sends only what changed, with the reason, and shows the policy the save answered', async () => {
    await openTab(DEFAULTS);
    mocks.updateTenantDiallingPolicy.mockResolvedValue(OWN);
    fireEvent.click(screen.getByLabelText(/The platform’s \(8:00 AM to 7:00 PM\)/));
    fireEvent.change(screen.getByLabelText('Calling hours from'), { target: { value: '09:00' } });
    fireEvent.change(screen.getByLabelText('Calling hours to'), { target: { value: '18:00' } });
    fireEvent.change(screen.getByLabelText('Reason for the change'), { target: { value: 'Customer asked for shorter hours' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(mocks.updateTenantDiallingPolicy).toHaveBeenCalledTimes(1));
    expect(mocks.updateTenantDiallingPolicy).toHaveBeenCalledWith('t-1', {
      calling_ceiling: { start: '09:00', end: '18:00' },
      reason: 'Customer asked for shorter hours',
    });
    expect(await screen.findByText('Changes saved.')).toBeTruthy();
    expect(screen.getByTestId('tenant-dialling-summary').textContent).toMatch(/9:00 AM to 6:00 PM/);
    expect(mocks.getTenantDiallingPolicy).toHaveBeenCalledTimes(1);
  });

  it('takes hours wider than the platform’s inside the bound, 9 AM–9 PM (SEC19a)', async () => {
    await openTab(DEFAULTS);
    mocks.updateTenantDiallingPolicy.mockResolvedValue({
      ...DEFAULTS,
      effective: { ...PLATFORM, calling_ceiling: { start: '09:00', end: '21:00' } },
      overrides: { ...DEFAULTS.overrides, calling_ceiling: { start: '09:00', end: '21:00' } },
      updated_at: '2026-12-19T10:00:00.000Z',
    });
    expect(screen.getByTestId('ceiling-hint').textContent).toMatch(/never outside 8:00 AM to 9:00 PM/);
    fireEvent.click(screen.getByLabelText(/The platform’s \(8:00 AM to 7:00 PM\)/));
    fireEvent.change(screen.getByLabelText('Calling hours from'), { target: { value: '09:00' } });
    fireEvent.change(screen.getByLabelText('Calling hours to'), { target: { value: '21:00' } });
    fireEvent.change(screen.getByLabelText('Reason for the change'), { target: { value: 'Retail client, evening calls agreed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(mocks.updateTenantDiallingPolicy).toHaveBeenCalledTimes(1));
    expect(mocks.updateTenantDiallingPolicy).toHaveBeenCalledWith('t-1', {
      calling_ceiling: { start: '09:00', end: '21:00' },
      reason: 'Retail client, evening calls agreed',
    });
    expect(await screen.findByText('Changes saved.')).toBeTruthy();
    expect(screen.getByTestId('tenant-dialling-summary').textContent).toMatch(/9:00 AM to 9:00 PM/);
  });

  it('refuses hours outside the bound, before 8 AM or after 9 PM, and sends nothing', async () => {
    await openTab(DEFAULTS);
    fireEvent.click(screen.getByLabelText(/The platform’s \(8:00 AM to 7:00 PM\)/));
    fireEvent.change(screen.getByLabelText('Calling hours from'), { target: { value: '07:00' } });
    fireEvent.change(screen.getByLabelText('Reason for the change'), { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText(/must lie between 8:00 AM and 9:00 PM/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Calling hours from'), { target: { value: '08:00' } });
    fireEvent.change(screen.getByLabelText('Calling hours to'), { target: { value: '22:00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText(/must lie between 8:00 AM and 9:00 PM/)).toBeTruthy();
    expect(mocks.updateTenantDiallingPolicy).not.toHaveBeenCalled();
  });
});

describe('bodyFromForm', () => {
  const form = formFromPolicy(OWN);

  it('reads the tenant’s own values back, and back to the platform’s is a null', () => {
    expect(form).toMatchObject({ ceilingOwn: true, codesOwn: true, codes: '91, 44', maxOwn: true, maxPct: '15' });
    expect(bodyFromForm({ ...form, maxOwn: false, reason: 'Back to the default' }, OWN)).toEqual({
      body: { max_abandonment_ceiling_pct: null, reason: 'Back to the default' },
    });
  });

  it('needs a change and a reason', () => {
    expect(bodyFromForm({ ...form, reason: 'why' }, OWN)).toEqual({ problem: 'Nothing has changed.' });
    expect(bodyFromForm({ ...form, maxPct: '20' }, OWN)).toEqual({
      problem: 'Say why you are making this change. It goes in the audit log.',
    });
  });

  it('checks the codes and the pause limit', () => {
    expect(parseCodes('+91, 44 1')).toEqual(['91', '44', '1']);
    expect(bodyFromForm({ ...form, codes: '91, 91', reason: 'r' }, OWN)).toEqual({ problem: 'A country code is listed twice.' });
    expect(bodyFromForm({ ...form, codes: '9100', reason: 'r' }, OWN)).toEqual({
      problem: 'A country code is one to three digits, like 91 or 44, or 1- and an area code, like 1-876.',
    });
    // The server's rule (SEC19): what the campaign controls can honour, 0.5% to 100% in tenths.
    for (const maxPct of ['0', '0.4', '7.25', '100.5', '', 'ten']) {
      expect(bodyFromForm({ ...form, maxPct, reason: 'r' }, OWN), maxPct).toEqual({
        problem: 'The highest pause limit must be between 0.5% and 100%, with at most one decimal place, like 7.5.',
      });
    }
    for (const maxPct of ['0.5', '7.5', '100']) {
      expect(bodyFromForm({ ...form, maxPct, reason: 'r' }, OWN), maxPct).toEqual({
        body: { max_abandonment_ceiling_pct: Number(maxPct), reason: 'r' },
      });
    }
    expect(bodyFromForm({ ...form, codes: '+91, 44, 1', reason: 'r' }, OWN)).toEqual({
      body: { allowed_calling_codes: ['91', '44', '1'], reason: 'r' },
    });
  });

  it('takes a NANP area outside the US and Canada as `1-876`, and refuses one `1` already covers (SEC14a)', () => {
    expect(parseCodes('+1, +1-876 1-242')).toEqual(['1', '1-876', '1-242']);
    expect(bodyFromForm({ ...form, codes: '91, 1, +1-876', reason: 'r' }, OWN)).toEqual({
      body: { allowed_calling_codes: ['91', '1', '1-876'], reason: 'r' },
    });
    expect(bodyFromForm({ ...form, codes: '1, 1-212', reason: 'r' }, OWN)).toEqual({
      problem: '1-212 is not a country of its own: 1 covers the US and Canada. List 1- and an area code only for another country that shares +1, like 1-876 for Jamaica.',
    });
    expect(bodyFromForm({ ...form, codes: '1-87', reason: 'r' }, OWN)).toEqual({
      problem: 'A country code is one to three digits, like 91 or 44, or 1- and an area code, like 1-876.',
    });
  });

  it('shows `1` as the US and Canada, and an area as itself', () => {
    expect(codesLine(['91', '1', '1-876'])).toBe('+91, +1 (US and Canada), +1-876');
  });
});
