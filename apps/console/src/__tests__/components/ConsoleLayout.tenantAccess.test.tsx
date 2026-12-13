import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import type { TenantAccessView } from '@magick-agency/contracts/api/platform/tenant-access';

/**
 * The console shell draws the account hold's banner on every page while it lasts
 * (docs/tenant-access.md §8.2 "The banner", TA13), and nothing while the account is active.
 */

const mocks = vi.hoisted(() => ({ view: null as TenantAccessView | null }));

vi.mock('../../hooks/usePostHogIdentify', () => ({ usePostHogIdentify: () => {} }));
vi.mock('../../analytics/useProductSurface', () => ({ useProductSurface: () => {} }));
vi.mock('../../contexts/TenantContext', () => ({
  useTenant: () => ({ tenantId: 't-1', accountId: 'a-1', role: 'account_admin' }),
}));
vi.mock('../../contexts/FeatureFlagsContext', () => ({
  useFeatureFlags: () => ({ isEnabled: () => false, status: 'ready' }),
}));
vi.mock('../../contexts/TenantAccessContext', () => ({
  useTenantAccess: () => ({ view: mocks.view, readOnly: mocks.view !== null, applyStationAccess: () => {} }),
}));
vi.mock('../../components/layout/ConsoleTopBar', () => ({ ConsoleTopBar: () => <div /> }));
vi.mock('../../components/layout/ConsoleSidebar', () => ({ ConsoleSidebar: () => <div /> }));
vi.mock('../../components/layout/SupervisorAlerts', () => ({ SupervisorAlerts: () => null }));
vi.mock('../../components/common/GlobalSearch', () => ({ GlobalSearch: () => null }));

import { ConsoleLayout } from '../../components/layout/ConsoleLayout';

const HELD: TenantAccessView = {
  level: 'read_only',
  since: '2026-12-13T15:00:00.000Z',
  message: 'Billing is overdue. Please contact your account manager.',
  reason: 'payment_due',
  audience: 'staff',
  version: 1765638000000,
};

function renderShell() {
  return render(
    <MemoryRouter initialEntries={['/agency/campaigns']}>
      <Routes>
        <Route element={<ConsoleLayout />}>
          <Route path="/agency/campaigns" element={<p>Campaigns page</p>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => { mocks.view = null; });
afterEach(() => cleanup());

describe('ConsoleLayout — the account hold', () => {
  it('shows the hold’s banner above the page while the account is on hold', () => {
    mocks.view = HELD;
    renderShell();
    const banner = screen.getByTestId('tenant-access-banner');
    expect(banner.textContent).toContain('Billing is overdue.');
    expect(screen.getByText('Campaigns page')).toBeTruthy();
  });

  it('shows no banner while the account is active', () => {
    renderShell();
    expect(screen.getByText('Campaigns page')).toBeTruthy();
    expect(screen.queryByTestId('tenant-access-banner')).toBeNull();
  });
});
