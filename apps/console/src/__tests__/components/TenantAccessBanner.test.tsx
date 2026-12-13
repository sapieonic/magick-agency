import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import type { TenantAccessView } from '@magick-agency/contracts/api/platform/tenant-access';

/**
 * The account hold's banner (docs/tenant-access.md TA13): staff read the message and "On hold
 * since …"; agents read their line with no date; nothing while active; it cannot be dismissed.
 * And the campaign badge's held pause (TA7).
 */
const mocks = vi.hoisted(() => ({ view: null as TenantAccessView | null }));

vi.mock('../../contexts/TenantAccessContext', () => ({
  useTenantAccess: () => ({ view: mocks.view, readOnly: mocks.view !== null, applyStationAccess: () => {} }),
}));

import { TenantAccessBanner } from '../../components/layout/TenantAccessBanner';
import { AgencyCampaignStatusBadge, agencyCampaignStatusLabel } from '../../pages/agency/AgencyCampaignStatusBadge';
import { formatOnHoldSince, tenantAccessBannerLines } from '../../utils/tenantAccessCopy';

function view(over: Partial<TenantAccessView> = {}): TenantAccessView {
  return {
    level: 'read_only',
    since: '2026-12-13T15:00:00.000Z',
    message: 'Billing is overdue. Please contact your account manager.',
    reason: 'payment_due',
    audience: 'staff',
    version: 1765638000000,
    ...over,
  };
}

beforeEach(() => { mocks.view = null; });
afterEach(() => { cleanup(); });

describe('TenantAccessBanner', () => {
  it('renders nothing while the account is active', () => {
    render(<TenantAccessBanner />);
    expect(screen.queryByTestId('tenant-access-banner')).toBeNull();
  });

  it('shows staff the message and when the hold began, as a status with no dismiss', () => {
    mocks.view = view();
    render(<TenantAccessBanner />);
    const banner = screen.getByTestId('tenant-access-banner');
    expect(banner.getAttribute('role')).toBe('status');
    expect(banner.textContent).toContain('Billing is overdue. Please contact your account manager.');
    expect(screen.getByTestId('tenant-access-since').textContent).toBe('On hold since 13 Dec 2026, 3:00 PM');
    expect(banner.querySelector('button')).toBeNull();
  });

  it('shows agents their line and no date', () => {
    mocks.view = view({ audience: 'agent', message: 'Calling is paused for now. Please check with your supervisor.' });
    render(<TenantAccessBanner />);
    const banner = screen.getByTestId('tenant-access-banner');
    expect(banner.textContent).toBe('Calling is paused for now. Please check with your supervisor.');
    expect(screen.queryByTestId('tenant-access-since')).toBeNull();
  });

  it('draws as a station banner in the station, with the same lines', () => {
    mocks.view = view();
    render(<TenantAccessBanner appearance="station" />);
    const banner = screen.getByTestId('tenant-access-banner');
    expect(banner.getAttribute('role')).toBe('status');
    expect(banner.textContent).toContain('Billing is overdue.');
    expect(screen.getByTestId('tenant-access-since').textContent).toBe('On hold since 13 Dec 2026, 3:00 PM');
  });
});

describe('tenantAccessBannerLines and formatOnHoldSince', () => {
  it('drops the date for an agent, and for a since it cannot read', () => {
    expect(tenantAccessBannerLines(view({ audience: 'agent' })).since).toBeNull();
    expect(tenantAccessBannerLines(view({ since: 'not a date' })).since).toBeNull();
    expect(formatOnHoldSince('2026-12-13T09:05:00.000Z')).toBe('On hold since 13 Dec 2026, 9:05 AM');
  });
});

describe('AgencyCampaignStatusBadge — the account hold', () => {
  it('says "Paused: account on hold" for a pause the hold made while the hold lasts, and "Paused" for any other', () => {
    mocks.view = view();
    render(<AgencyCampaignStatusBadge status="paused" pauseReason="account_on_hold" />);
    expect(screen.getByText('Paused: account on hold')).toBeTruthy();
    expect(screen.getByText(/^Paused because your organisation’s account is on hold\./)).toBeTruthy();
    cleanup();
    render(<AgencyCampaignStatusBadge status="paused" pauseReason="supervisor" />);
    expect(screen.getByText('Paused')).toBeTruthy();
    expect(screen.queryByText('Paused: account on hold')).toBeNull();
  });

  it('says "Paused while on hold", and to resume it, once access is restored (TA50)', () => {
    mocks.view = null;
    render(<AgencyCampaignStatusBadge status="paused" pauseReason="account_on_hold" />);
    expect(screen.getByText('Paused while on hold')).toBeTruthy();
    expect(screen.queryByText('Paused: account on hold')).toBeNull();
    expect(screen.getByText(
      'Paused while your organisation’s account was on hold. Access is restored: resume the campaign to start calls again.',
    )).toBeTruthy();
  });

  it('labels the same in words, by whether the account is on hold, and only a paused campaign', () => {
    expect(agencyCampaignStatusLabel('paused', 'account_on_hold', true)).toBe('Paused: account on hold');
    expect(agencyCampaignStatusLabel('paused', 'account_on_hold', false)).toBe('Paused while on hold');
    expect(agencyCampaignStatusLabel('paused', 'account_on_hold')).toBe('Paused while on hold');
    expect(agencyCampaignStatusLabel('paused', null, true)).toBe('Paused');
    expect(agencyCampaignStatusLabel('running', 'account_on_hold', true)).toBe('Running');
  });
});
