import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter, Outlet } from 'react-router-dom';
import type { TenantAccessView } from '@magick-agency/contracts/api/platform/tenant-access';

/**
 * The agent's `/dialer/*` pages render outside the console shell, so `App.tsx`'s `AgentFrame` draws
 * the account hold's banner on each (docs/tenant-access.md §8.2 "The banner", TA13). Through the
 * REAL route table; the providers, guards and the pages themselves are stood in for.
 */

const mocks = vi.hoisted(() => ({
  at: '/dialer',
  passThrough: ({ children }: { children: ReactNode }) => children,
  page: (name: string) => () => <p data-testid="dialer-page">{name}</p>,
}));

vi.mock('../../contexts/AuthContext', () => ({ AuthProvider: mocks.passThrough, useAuth: () => ({ user: { id: 'u-1' } }) }));
vi.mock('../../contexts/TenantContext', () => ({
  TenantProvider: mocks.passThrough,
  useTenant: () => ({ role: 'agent', tenantId: 't-1', accountId: 'a-1' }),
}));
vi.mock('../../contexts/FeatureFlagsContext', () => ({
  FeatureFlagsProvider: mocks.passThrough,
  useFeatureFlags: () => ({ isEnabled: () => true, status: 'ready' }),
}));
vi.mock('../../contexts/GovernanceContext', () => ({
  GovernanceProvider: mocks.passThrough,
  useGovernance: () => ({ isEnabled: () => true, loading: false }),
}));
vi.mock('../../contexts/TenantAccessContext', () => ({
  TenantAccessProvider: mocks.passThrough,
  useTenantAccess: () => ({
    view: {
      level: 'read_only',
      since: '2026-12-13T15:00:00.000Z',
      message: 'Calling is paused for now. Please check with your supervisor.',
      reason: null,
      audience: 'agent',
      version: 1,
    } satisfies TenantAccessView,
    readOnly: true,
    applyStationAccess: () => {},
  }),
}));
vi.mock('../../contexts/ThemeContext', () => ({ ThemeProvider: mocks.passThrough }));
vi.mock('../../contexts/UrlScopeContext', () => ({ UrlScopeProvider: mocks.passThrough }));
vi.mock('../../components/routing/ScopedRouter', () => ({
  ScopedRouter: ({ children }: { children: ReactNode }) => <MemoryRouter initialEntries={[mocks.at]}>{children}</MemoryRouter>,
}));
vi.mock('../../components/routing/ScopeGate', () => ({ ScopeGate: () => <Outlet /> }));
vi.mock('../../components/auth/RequireAuth', () => ({ default: mocks.passThrough }));
vi.mock('../../components/auth/RequireCapability', () => ({ default: mocks.passThrough }));
vi.mock('../../components/auth/RequireFlag', () => ({ default: mocks.passThrough }));
vi.mock('../../analytics/ProductSurface', () => ({ ProductSurface: mocks.passThrough }));
vi.mock('../../pages/agency/AgentHomePage', () => ({ default: mocks.page('home') }));
vi.mock('../../pages/agency/AgentPerformancePage', () => ({ default: mocks.page('performance') }));
vi.mock('../../pages/agency/AgentAttemptsPage', () => ({ default: mocks.page('attempts') }));
vi.mock('../../pages/agency/SoftphonePage', () => ({ default: mocks.page('phone') }));
vi.mock('../../pages/agency/ReportsPage', () => ({ default: mocks.page('reports (supervisor)'), AgentReportsPage: mocks.page('reports') }));
vi.mock('../../pages/agency/ReportRunPage', () => ({ default: mocks.page('report run (supervisor)'), AgentReportRunPage: mocks.page('report run') }));
vi.mock('../../pages/agency/CustomerHistoryPage', () => ({ default: mocks.page('customers (supervisor)'), AgentCustomerHistoryPage: mocks.page('customers') }));
vi.mock('../../pages/agency/MissedCallsPage', () => ({ default: mocks.page('missed (supervisor)'), AgentMissedCallsPage: mocks.page('missed') }));

import App from '../../App';

afterEach(cleanup);

describe('the agent’s /dialer/* pages carry the hold’s banner', () => {
  it.each([
    ['/dialer', 'home'],
    ['/dialer/performance', 'performance'],
    ['/dialer/attempts', 'attempts'],
    ['/dialer/phone', 'phone'],
    ['/dialer/reports', 'reports'],
    ['/dialer/reports/run-1', 'report run'],
    ['/dialer/customers', 'customers'],
    ['/dialer/missed', 'missed'],
  ])('%s', async (at, page) => {
    mocks.at = at;
    render(<App />);
    expect((await screen.findByTestId('dialer-page')).textContent).toBe(page);
    expect(screen.getByTestId('tenant-access-banner').textContent)
      .toBe('Calling is paused for now. Please check with your supervisor.');
  });
});
