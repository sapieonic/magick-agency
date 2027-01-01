import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { telephonyProviderVendorName } from '@magick-agency/web-ui/telephonyProviders';
import { operatorCarrierName } from '../../utils/carrierName';

const mocks = vi.hoisted(() => ({
  useTenant: vi.fn(),
  getAccounts: vi.fn(),
  getPhones: vi.fn(),
  getCatalog: vi.fn(),
  resolve: vi.fn(),
  getAccountConcurrency: vi.fn(),
  listProviders: vi.fn(),
  updateProviderConcurrency: vi.fn(),
  getAccountSettings: vi.fn(),
  listCredentials: vi.fn(),
}));

vi.mock('../../hooks/useSuperAdminTenant', () => ({ useSuperAdminTenant: mocks.useTenant }));

vi.mock('../../api/super-admin', () => ({
  getTenantAccounts: mocks.getAccounts,
  getTenantPhoneNumbers: mocks.getPhones,
  getFeatureFlagCatalog: mocks.getCatalog,
  resolveFeatureFlags: mocks.resolve,
  // Referenced by handlers but not invoked on mount — stubs keep the import graph happy.
  addUserToTenant: vi.fn(), assignPhoneNumber: vi.fn(),
  unassignPhoneNumber: vi.fn(), listPhoneNumbers: vi.fn(), updateAccountConcurrency: vi.fn(),
  getAccountConcurrency: mocks.getAccountConcurrency,
  listTelephonyProviders: mocks.listProviders,
  updateProviderConcurrency: mocks.updateProviderConcurrency,
  getAccountSettings: mocks.getAccountSettings,
  listTelephonyCredentials: mocks.listCredentials,
  updateAccountSettings: vi.fn(), changeMembershipRole: vi.fn(), revokeMembership: vi.fn(),
  putFeatureFlagOverride: vi.fn(), deleteFeatureFlagOverride: vi.fn(),
}));

vi.mock('@magick-agency/web-ui/contexts/ToastContext', () => ({
  useToast: () => ({ showToast: vi.fn(), showErrorToast: vi.fn() }),
}));

import SATenantDetailPage from '../../pages/super-admin/SATenantDetailPage';
import { listPhoneNumbers, updateAccountConcurrency } from '../../api/super-admin';

function renderPage(entry = '/tenants/t-1') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/tenants/:id" element={<SATenantDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

// The display name the catalog carries (`telephony_providers.display_name`): the vendor's own.
const provider = (name: string, status: 'active' | 'inactive' = 'active', displayName = telephonyProviderVendorName(name) ?? name) => ({
  id: `prov-${name}`, name, display_name: displayName, status,
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.useTenant.mockReturnValue({
    data: {
      tenant: { id: 't-1', name: 'Acme', slug: 'acme', status: 'active', settings: {} },
      members: [],
    },
    loading: false,
    error: null,
    reload: vi.fn(),
  });
  mocks.getAccounts.mockResolvedValue([]);
  mocks.getPhones.mockResolvedValue([]);
  mocks.getCatalog.mockResolvedValue({ flags: [] });
  mocks.resolve.mockResolvedValue({
    tenant_id: 't-1', account_id: null, effective: {}, source: {}, defaults: {}, overrides: [],
  });
  mocks.listProviders.mockResolvedValue([provider('vobiz'), provider('voicelink')]);
  mocks.updateProviderConcurrency.mockResolvedValue({});
  mocks.listCredentials.mockResolvedValue([]);
  mocks.getAccountSettings.mockResolvedValue({ settings: {
    tenant_id: 't-1', account_id: 'a-1', allow_recording: false, analyze_calls: false,
    max_concurrent_calls: 5, webrtc_max_duration_seconds: 1800, updated_at: '2026-10-08T00:00:00.000Z',
  } });
});
afterEach(() => cleanup());

describe('SATenantDetailPage — tabs', () => {
  it('defaults to Overview and only mounts Feature Flags when its tab is selected', async () => {
    renderPage();
    // Tenant name now appears in both the breadcrumb and the page header,
    // so scope to the header heading to keep the query unambiguous.
    await waitFor(() => screen.getByRole('heading', { name: 'Acme' }));

    // Flags content not mounted on the default tab.
    expect(screen.queryByText(/Roll capabilities out to this tenant/i)).toBeNull();
    expect(mocks.getCatalog).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('tab', { name: /feature flags/i }));

    await waitFor(() => expect(screen.getByText(/Roll capabilities out to this tenant/i)).toBeTruthy());
    // The flags tab resolves flags for this tenant.
    await waitFor(() => expect(mocks.resolve).toHaveBeenCalledWith('t-1', undefined));
    expect(mocks.getCatalog).toHaveBeenCalled();
  });

  it('marks the active tab aria-selected and updates it on click', async () => {
    renderPage();
    await waitFor(() => screen.getByRole('heading', { name: 'Acme' }));
    expect(screen.getByRole('tab', { name: /overview/i }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tab', { name: /members/i }).getAttribute('aria-selected')).toBe('false');

    fireEvent.click(screen.getByRole('tab', { name: /members/i }));
    expect(screen.getByRole('tab', { name: /members/i }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tab', { name: /overview/i }).getAttribute('aria-selected')).toBe('false');
  });

  it('routes each tab to its own content', async () => {
    renderPage();
    await waitFor(() => screen.getByRole('heading', { name: 'Acme' }));

    // Overview shows the phone numbers.
    expect(screen.getByRole('heading', { name: /^phone numbers/i })).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: /service/i }));
    expect(screen.getByRole('heading', { name: /account settings/i })).toBeTruthy();
    expect(screen.getByRole('heading', { name: /account concurrency/i })).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: /members/i }));
    // Anchor to the section heading ("Members (N)") — the empty-state heading
    // ("No members…") also contains the word "members".
    expect(screen.getByRole('heading', { name: /^members/i })).toBeTruthy();
    // Leaving overview unmounts the phone numbers.
    expect(screen.queryByRole('heading', { name: /^phone numbers/i })).toBeNull();
  });

  it('deep-links straight to the Feature Flags tab from the URL', async () => {
    renderPage('/tenants/t-1?tab=flags');
    await waitFor(() => screen.getByRole('heading', { name: 'Acme' }));
    expect(screen.getByRole('tab', { name: /feature flags/i }).getAttribute('aria-selected')).toBe('true');
    await waitFor(() => expect(screen.getByText(/Roll capabilities out to this tenant/i)).toBeTruthy());
  });

  it('falls back to Overview for an unknown ?tab value', async () => {
    renderPage('/tenants/t-1?tab=bogus');
    await waitFor(() => screen.getByRole('heading', { name: 'Acme' }));
    expect(screen.getByRole('tab', { name: /overview/i }).getAttribute('aria-selected')).toBe('true');
  });
});

describe('SATenantDetailPage — provider concurrency', () => {
  it('loads, displays, and saves a versioned provider allocation', async () => {
    mocks.getAccounts.mockResolvedValue([{
      id: 'a-1', name: 'Sales', slug: 'sales', status: 'active',
      max_concurrent_calls: 50,
      concurrency: {
        tenant_id: 't-1', account_id: 'a-1', mode: 'provider_breakdown',
        version: 3, total_concurrency: 50,
        providers: [
          { provider: 'vobiz', max_concurrent_calls: 30 },
          { provider: 'voicelink', max_concurrent_calls: 20 },
        ],
      },
    }]);
    mocks.getAccountConcurrency.mockResolvedValue({
      allocation: {
        tenant_id: 't-1', account_id: 'a-1', mode: 'provider_breakdown',
        version: 3, total_concurrency: 50,
        providers: [
          { provider: 'vobiz', max_concurrent_calls: 30 },
          { provider: 'voicelink', max_concurrent_calls: 20 },
        ],
      },
      utilization: {
        status: 'available', observed_at: '2026-08-08T00:00:00.000Z',
        mode: 'provider_breakdown', version: 3,
        total: { allocated: 50, in_use: 12, available: 38 },
        providers: [
          { provider: 'vobiz', max_concurrent_calls: 30, allocated: 30, in_use: 10, available: 20, saturated: false },
          { provider: 'voicelink', max_concurrent_calls: 20, allocated: 20, in_use: 2, available: 18, saturated: false },
        ],
      },
    });

    renderPage();
    await waitFor(() => screen.getByRole('heading', { name: 'Acme' }));
    fireEvent.click(screen.getByRole('tab', { name: /service/i }));
    await screen.findByRole('cell', { name: 'Sales' });
    fireEvent.click(screen.getByRole('button', { name: /manage providers/i }));

    await waitFor(() => expect(screen.getByText(/Total user concurrency/i)).toBeTruthy());
    expect((screen.getByLabelText(`Concurrency allocated to ${operatorCarrierName('vobiz')}`) as HTMLInputElement).value).toBe('30');
    expect((screen.getByLabelText(`Concurrency allocated to ${operatorCarrierName('voicelink')}`) as HTMLInputElement).value).toBe('20');
    fireEvent.change(screen.getByLabelText(`Concurrency allocated to ${operatorCarrierName('vobiz')}`), {
      target: { value: '35' },
    });
    fireEvent.change(screen.getByLabelText('Change reason'), {
      target: { value: 'Purchased additional VoBiz capacity' },
    });
    fireEvent.click(screen.getByLabelText(/I reviewed active usage/i));
    fireEvent.click(screen.getByRole('button', { name: /save provider allocation/i }));

    await waitFor(() => expect(mocks.updateProviderConcurrency).toHaveBeenCalledWith(
      't-1',
      'a-1',
      {
        mode: 'provider_breakdown',
        version: 3,
        providers: [
          { provider: 'vobiz', max_concurrent_calls: 35 },
          { provider: 'voicelink', max_concurrent_calls: 20 },
        ],
        change_reason: 'Purchased additional VoBiz capacity',
      },
    ));
  });

  it('ignores an older account response after the operator opens another account', async () => {
    mocks.getAccounts.mockResolvedValue([
      { id: 'a-1', name: 'Sales', slug: 'sales', status: 'active', max_concurrent_calls: 30 },
      { id: 'a-2', name: 'Support', slug: 'support', status: 'active', max_concurrent_calls: 7 },
    ]);
    let resolveSales!: (value: unknown) => void;
    let resolveSupport!: (value: unknown) => void;
    const sales = new Promise(resolve => { resolveSales = resolve; });
    const support = new Promise(resolve => { resolveSupport = resolve; });
    mocks.getAccountConcurrency.mockImplementation((_tenantId: string, accountId: string) => (
      accountId === 'a-1' ? sales : support
    ));
    const detail = (accountId: string, allocated: number) => ({
      allocation: {
        tenant_id: 't-1', account_id: accountId, mode: 'provider_breakdown',
        version: 1, total_concurrency: allocated,
        providers: [{ provider: 'vobiz', max_concurrent_calls: allocated }],
      },
      utilization: {
        status: 'available', observed_at: '2026-08-08T00:00:00.000Z',
        mode: 'provider_breakdown', version: 1,
        total: { allocated, in_use: 0, available: allocated },
        providers: [{ provider: 'vobiz', allocated, max_concurrent_calls: allocated, in_use: 0, available: allocated, saturated: false }],
      },
    });

    renderPage();
    await waitFor(() => screen.getByRole('heading', { name: 'Acme' }));
    fireEvent.click(screen.getByRole('tab', { name: /service/i }));
    await screen.findByRole('cell', { name: 'Sales' });
    fireEvent.click(screen.getAllByRole('button', { name: /manage providers/i })[0]!);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getAllByRole('button', { name: /manage providers/i })[1]!);

    resolveSupport(detail('a-2', 7));
    await waitFor(() => expect((
      screen.getByLabelText(`Concurrency allocated to ${operatorCarrierName('vobiz')}`) as HTMLInputElement
    ).value).toBe('7'));
    resolveSales(detail('a-1', 30));
    await Promise.resolve();

    expect((screen.getByLabelText(`Concurrency allocated to ${operatorCarrierName('vobiz')}`) as HTMLInputElement).value).toBe('7');
  });

  it('renders unavailable provider utilisation as unknown, never zero', async () => {
    mocks.listProviders.mockResolvedValue([provider('vobiz')]);
    mocks.getAccounts.mockResolvedValue([{
      id: 'a-1', name: 'Sales', slug: 'sales', status: 'active', max_concurrent_calls: 30,
    }]);
    mocks.getAccountConcurrency.mockResolvedValue({
      allocation: {
        tenant_id: 't-1', account_id: 'a-1', mode: 'provider_breakdown',
        version: 2, total_concurrency: 30,
        providers: [{ provider: 'vobiz', max_concurrent_calls: 30 }],
      },
      utilization: {
        status: 'unavailable', observed_at: '2026-08-08T00:00:00.000Z',
        mode: 'provider_breakdown', version: 2,
        total: { allocated: 30, in_use: null, available: null },
        providers: [{
          provider: 'vobiz', allocated: 30, max_concurrent_calls: 30,
          in_use: null, available: null, over_limit: null, saturated: null, draining: false,
        }],
      },
    });

    renderPage();
    await waitFor(() => screen.getByRole('heading', { name: 'Acme' }));
    fireEvent.click(screen.getByRole('tab', { name: /service/i }));
    await screen.findByRole('cell', { name: 'Sales' });
    fireEvent.click(screen.getByRole('button', { name: /manage providers/i }));

    await waitFor(() => expect(screen.getByText(/Live utilisation is unavailable/i)).toBeTruthy());
    expect(screen.getAllByText('Unknown')).toHaveLength(2);
  });

  it('re-fetches on a structured 409 without depending on error text', async () => {
    mocks.getAccounts.mockResolvedValue([{
      id: 'a-1', name: 'Sales', slug: 'sales', status: 'active', max_concurrent_calls: 30,
    }]);
    const detail = {
      allocation: {
        tenant_id: 't-1', account_id: 'a-1', mode: 'provider_breakdown',
        version: 2, total_concurrency: 30,
        providers: [{ provider: 'vobiz', max_concurrent_calls: 30 }],
      },
      utilization: null,
    };
    mocks.getAccountConcurrency.mockResolvedValue(detail);
    mocks.updateProviderConcurrency.mockRejectedValue(Object.assign(
      new Error('Allocation changed elsewhere'),
      { statusCode: 409, details: { error: 'Version mismatch' } },
    ));

    renderPage();
    await waitFor(() => screen.getByRole('heading', { name: 'Acme' }));
    fireEvent.click(screen.getByRole('tab', { name: /service/i }));
    await screen.findByRole('cell', { name: 'Sales' });
    fireEvent.click(screen.getByRole('button', { name: /manage providers/i }));
    await waitFor(() => screen.getByLabelText('Change reason'));
    fireEvent.change(screen.getByLabelText('Change reason'), { target: { value: 'Updated purchase' } });
    fireEvent.click(screen.getByLabelText(/I reviewed active usage/i));
    fireEvent.click(screen.getByRole('button', { name: /save provider allocation/i }));

    await waitFor(() => expect(mocks.getAccountConcurrency).toHaveBeenCalledTimes(2));
  });

  it('requires renewed impact confirmation and sends an explicit force migration after an active-call conflict', async () => {
    mocks.listProviders.mockResolvedValue([provider('voicelink')]);
    mocks.getAccounts.mockResolvedValue([{
      id: 'a-1', name: 'Sales', slug: 'sales', status: 'active', max_concurrent_calls: 5,
    }]);
    mocks.getAccountConcurrency.mockResolvedValue({
      allocation: {
        tenant_id: 't-1', account_id: 'a-1', mode: 'legacy_total',
        version: 1, total_concurrency: 5, providers: [],
      },
      utilization: null,
    });
    mocks.updateProviderConcurrency
      .mockRejectedValueOnce(Object.assign(new Error('Active calls prevent migration'), {
        statusCode: 409,
        details: { error: 'Active Calls', active_calls: 3 },
      }))
      .mockResolvedValueOnce({});

    renderPage();
    await waitFor(() => screen.getByRole('heading', { name: 'Acme' }));
    fireEvent.click(screen.getByRole('tab', { name: /service/i }));
    await screen.findByRole('cell', { name: 'Sales' });
    fireEvent.click(screen.getByRole('button', { name: /manage providers/i }));
    await waitFor(() => screen.getByLabelText(`Concurrency allocated to ${operatorCarrierName('voicelink')}`));
    fireEvent.change(screen.getByLabelText(`Concurrency allocated to ${operatorCarrierName('voicelink')}`), { target: { value: '30' } });
    fireEvent.change(screen.getByLabelText('Change reason'), { target: { value: 'Purchased capacity' } });
    const confirmation = screen.getByLabelText(/I reviewed active usage/i);
    fireEvent.click(confirmation);
    fireEvent.click(screen.getByRole('button', { name: /save provider allocation/i }));

    const forceButton = await screen.findByRole('button', { name: /force migration with active calls/i });
    expect((forceButton as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(confirmation);
    expect((forceButton as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(confirmation);
    fireEvent.click(forceButton);

    await waitFor(() => expect(mocks.updateProviderConcurrency).toHaveBeenLastCalledWith(
      't-1',
      'a-1',
      {
        mode: 'provider_breakdown',
        version: 1,
        providers: [{ provider: 'voicelink', max_concurrent_calls: 30 }],
        change_reason: 'Purchased capacity',
        force_migration: true,
      },
    ));
  });
  /*
   * The catalog comes from `GET /telephony-providers`, not the concurrency
   * detail. Seeding: active providers at 0,
   * the allocation's own rows laid over them, inactive providers only when allocated.
   */
  it('seeds a row per ACTIVE provider at 0 and overlays the allocation, keeping an allocated inactive provider', async () => {
    mocks.listProviders.mockResolvedValue([
      provider('voicelink'), provider('vobiz'), provider('old-carrier', 'inactive'), provider('spare-inactive', 'inactive'),
    ]);
    mocks.getAccounts.mockResolvedValue([{
      id: 'a-1', name: 'Sales', slug: 'sales', status: 'active', max_concurrent_calls: 7,
    }]);
    mocks.getAccountConcurrency.mockResolvedValue({
      // The snapshot switchToLegacy keeps: a legacy account that still carries rows.
      allocation: {
        tenant_id: 't-1', account_id: 'a-1', mode: 'legacy_total', version: 4, total_concurrency: 7,
        providers: [{ provider: 'old-carrier', max_concurrent_calls: 7 }],
      },
      utilization: null,
    });

    renderPage();
    await waitFor(() => screen.getByRole('heading', { name: 'Acme' }));
    fireEvent.click(screen.getByRole('tab', { name: /service/i }));
    await screen.findByRole('cell', { name: 'Sales' });
    fireEvent.click(screen.getByRole('button', { name: /manage providers/i }));

    const input = (name: string) => screen.getByLabelText(`Concurrency allocated to ${operatorCarrierName(name)}`) as HTMLInputElement;
    await waitFor(() => input('voicelink'));
    expect(input('voicelink').value).toBe('0');
    expect(input('vobiz').value).toBe('0');
    expect(input('old-carrier').value).toBe('7');
    expect(screen.queryByLabelText(`Concurrency allocated to ${operatorCarrierName('spare-inactive')}`)).toBeNull();
    expect(mocks.listProviders).toHaveBeenCalled();
  });

  it('names a carrier in the editor by the catalog’s display name', async () => {
    mocks.listProviders.mockResolvedValue([provider('voicelink'), provider('acme_tel', 'active', 'Acme Tel')]);
    mocks.getAccounts.mockResolvedValue([{
      id: 'a-1', name: 'Sales', slug: 'sales', status: 'active', max_concurrent_calls: 7,
    }]);
    mocks.getAccountConcurrency.mockResolvedValue({
      allocation: { tenant_id: 't-1', account_id: 'a-1', mode: 'legacy_total', version: 1, total_concurrency: 7, providers: [] },
      utilization: null,
    });

    renderPage();
    await waitFor(() => screen.getByRole('heading', { name: 'Acme' }));
    fireEvent.click(screen.getByRole('tab', { name: /service/i }));
    await screen.findByRole('cell', { name: 'Sales' });
    fireEvent.click(screen.getByRole('button', { name: /manage providers/i }));

    // A carrier the alias map does not know: only the catalog can name it.
    expect(await screen.findByLabelText('Concurrency allocated to Acme Tel')).toBeTruthy();
    expect(screen.getByLabelText(`Concurrency allocated to ${operatorCarrierName('voicelink')}`)).toBeTruthy();
  });
});

// ── Load failures are errors, not empty lists ────────────────────────────────
// A failed load used to be swallowed into `[]`, so a 500 read as "No accounts"
// or "No phone numbers assigned" — telling an operator the tenant has nothing
// when the page simply could not ask.

describe('SATenantDetailPage — load failures', () => {
  it('shows a phone-number load failure, with a retry, instead of "No phone numbers assigned"', async () => {
    mocks.getPhones.mockRejectedValueOnce(new Error('phones are down'));
    renderPage();
    await waitFor(() => screen.getByText('phones are down'));
    expect(screen.queryByText('No phone numbers assigned')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    await waitFor(() => screen.getByText('No phone numbers assigned'));
    expect(mocks.getPhones).toHaveBeenCalledTimes(2);
  });

  it('shows an account load failure on the Service tab instead of "No accounts"', async () => {
    mocks.getAccounts.mockRejectedValueOnce(new Error('accounts are down'));
    renderPage('/tenants/t-1?tab=service');
    await waitFor(() => screen.getByText('accounts are down'));
    expect(screen.queryByText('No accounts')).toBeNull();

    mocks.getAccounts.mockResolvedValueOnce([
      { id: 'a-1', name: 'Sales', slug: 'sales', status: 'active', max_concurrent_calls: 5 },
    ]);
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    await screen.findByRole('cell', { name: 'Sales' });
  });

  it('shows an assignable-number load failure in the assign dialog instead of an empty picker', async () => {
    vi.mocked(listPhoneNumbers).mockRejectedValueOnce(new Error('inventory is down'));
    renderPage();
    await waitFor(() => screen.getByText('No phone numbers assigned'));
    fireEvent.click(screen.getAllByRole('button', { name: /assign number/i })[0]!);

    const dialog = within(screen.getByRole('dialog'));
    await waitFor(() => dialog.getByText('inventory is down'));
  });
});

// ── The legacy "Saved" note's timer ──────────────────────────────────────────

describe('SATenantDetailPage — legacy concurrency "Saved" note', () => {
  const LEGACY = [{ id: 'a-1', name: 'Sales', slug: 'sales', status: 'active', max_concurrent_calls: 5 }];

  async function saveLegacy(value: string) {
    fireEvent.change(screen.getByLabelText('Legacy max concurrent calls for Sales'), { target: { value } });
    fireEvent.click(screen.getByRole('button', { name: /save legacy total/i }));
    await screen.findByText('Saved');
  }

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mocks.getAccounts.mockResolvedValue(LEGACY);
    vi.mocked(updateAccountConcurrency).mockResolvedValue(undefined as never);
  });
  afterEach(() => vi.useRealTimers());

  // The first save's clear-timer used to fire into the second save's window.
  it('keeps a second save’s "Saved" for its own two seconds', async () => {
    renderPage('/tenants/t-1?tab=service');
    await screen.findByRole('cell', { name: 'Sales' });

    await saveLegacy('6');
    act(() => { vi.advanceTimersByTime(1500); });
    await saveLegacy('7');
    act(() => { vi.advanceTimersByTime(600); });
    expect(screen.getByText('Saved')).toBeTruthy();

    act(() => { vi.advanceTimersByTime(1500); });
    expect(screen.queryByText('Saved')).toBeNull();
  });

  it('leaves no timer running after the page unmounts', async () => {
    const { unmount } = renderPage('/tenants/t-1?tab=service');
    await screen.findByRole('cell', { name: 'Sales' });
    await saveLegacy('6');

    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('the Service tab warns of a carrier with no allocation (PL14)', () => {
  const breakdown = (id: string, name: string, providers: Array<{ provider: string; max_concurrent_calls: number }>) => ({
    id, name, slug: name.toLowerCase(), status: 'active', max_concurrent_calls: 10,
    concurrency: {
      tenant_id: 't-1', account_id: id, mode: 'provider_breakdown' as const, version: 1, total_concurrency: 10, providers,
    },
  });

  it('names each breakdown account with no allocation for a carrier the tenant has an active carrier account on', async () => {
    mocks.getAccounts.mockResolvedValue([
      breakdown('a-1', 'Sales', [{ provider: 'voicelink', max_concurrent_calls: 10 }]),
      breakdown('a-2', 'Collections', [{ provider: 'voicelink', max_concurrent_calls: 5 }, { provider: 'plivo', max_concurrent_calls: 5 }]),
      { id: 'a-3', name: 'Legacy', slug: 'legacy', status: 'active', max_concurrent_calls: 10,
        concurrency: { tenant_id: 't-1', account_id: 'a-3', mode: 'legacy_total' as const, version: 1, total_concurrency: 10, providers: [] } },
    ]);
    mocks.listCredentials.mockResolvedValue([
      { id: 'cred-1', provider: 'plivo', status: 'active' },
      { id: 'cred-2', provider: 'plivo', status: 'disabled' },
    ]);

    renderPage();
    await waitFor(() => screen.getByRole('heading', { name: 'Acme' }));
    fireEvent.click(screen.getByRole('tab', { name: /service/i }));
    const warning = await screen.findByTestId('carrier-allocation-gaps');
    expect(mocks.listCredentials).toHaveBeenCalledWith({ tenant_id: 't-1' });
    const items = within(warning).getAllByRole('listitem').map((li) => li.textContent);
    expect(items).toEqual([`Sales: no allocation for ${operatorCarrierName('plivo')}`]);
  });

  it('names a carrier the tenant has only a number on: the service`s own account', async () => {
    mocks.getAccounts.mockResolvedValue([breakdown('a-1', 'Sales', [{ provider: 'voicelink', max_concurrent_calls: 10 }])]);
    mocks.listCredentials.mockResolvedValue([]);
    mocks.getPhones.mockResolvedValue([{ id: 'as-1', phone_number: '+918035550100', phone_number_id: 'pn-1', provider_name: 'gossip', provider_display_name: 'GosSIP', label: null, is_default: false, max_concurrent_calls: 1, capabilities: [], region: null }]);
    renderPage();
    await waitFor(() => screen.getByRole('heading', { name: 'Acme' }));
    fireEvent.click(screen.getByRole('tab', { name: /service/i }));
    const items = within(await screen.findByTestId('carrier-allocation-gaps')).getAllByRole('listitem').map((li) => li.textContent);
    expect(items).toEqual([`Sales: no allocation for ${operatorCarrierName('gossip')}`]);
  });

  it('says nothing when the tenant has no active carrier account', async () => {
    mocks.getAccounts.mockResolvedValue([breakdown('a-1', 'Sales', [{ provider: 'voicelink', max_concurrent_calls: 10 }])]);
    mocks.listCredentials.mockResolvedValue([{ id: 'cred-2', provider: 'plivo', status: 'disabled' }]);
    renderPage();
    await waitFor(() => screen.getByRole('heading', { name: 'Acme' }));
    fireEvent.click(screen.getByRole('tab', { name: /service/i }));
    await screen.findByRole('cell', { name: 'Sales' });
    await waitFor(() => expect(mocks.listCredentials).toHaveBeenCalled());
    expect(screen.queryByTestId('carrier-allocation-gaps')).toBeNull();
  });
});
