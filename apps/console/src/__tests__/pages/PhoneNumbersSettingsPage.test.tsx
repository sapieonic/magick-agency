import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type {
  NumberAccountsImpactResponse,
  OrganisationPhoneNumber,
} from '@magick-agency/contracts/api/agency/phone-numbers';

/**
 * Settings › Phone numbers (docs/decisions.md AN3–AN11, Manas 17 Dec 2026): the organisation's
 * numbers, shared ones apart from dedicated ones, for an organisation admin on an
 * organisation-wide seat; and the panel that chooses which accounts may use a number, which says
 * what a save takes away before it is pressed and never lets an inbound route lose its number
 * silently.
 */
const mocks = vi.hoisted(() => ({
  useTenant: vi.fn(),
  useAccounts: vi.fn(),
  listOrganisationPhoneNumbers: vi.fn(),
  getNumberAccountsImpact: vi.fn(),
  updateNumberAccounts: vi.fn(),
  go: vi.fn(),
  showToast: vi.fn(),
}));

vi.mock('../../contexts/TenantContext', () => ({ useTenant: mocks.useTenant }));
vi.mock('../../hooks/useAccounts', () => ({ useAccounts: mocks.useAccounts }));
vi.mock('../../hooks/useAgencyCarriers', () => ({
  useAgencyCarriers: () => ({
    carriers: [{ telephony_provider: 'plivo', telephony_credential_id: 'cred-1', label: 'Acme main' }],
    mediaWorkers: false,
    error: null,
  }),
}));
vi.mock('../../api/phone-numbers', () => ({
  listOrganisationPhoneNumbers: mocks.listOrganisationPhoneNumbers,
  getNumberAccountsImpact: mocks.getNumberAccountsImpact,
  updateNumberAccounts: mocks.updateNumberAccounts,
}));
vi.mock('../../contexts/UrlScopeContext', () => ({ useUrlScope: () => ({ go: mocks.go }) }));
vi.mock('@magick-agency/web-ui/contexts/ToastContext', () => ({ useToast: () => ({ showToast: mocks.showToast }) }));

import PhoneNumbersSettingsPage, { phoneNumbersAccess } from '../../pages/settings/PhoneNumbersSettingsPage';
import { ApiError } from '../../api/client';
import type { Role } from '../../types/auth';

const TENANT = 'tenant-1';

function account(id: string, name: string) {
  return {
    id, tenant_id: TENANT, name, slug: name.toLowerCase(), settings: {}, status: 'active' as const,
    created_at: '2026-11-01T00:00:00.000Z', updated_at: '2026-11-01T00:00:00.000Z',
  };
}

const ACCOUNTS = [account('acct-1', 'Collections North'), account('acct-2', 'Sales West'), account('acct-3', 'Pune')];

function number(over: Partial<OrganisationPhoneNumber>): OrganisationPhoneNumber {
  return {
    assignment_id: 'as-1',
    phone_number_id: 'pn-1',
    phone_number: '+912200000001',
    label: null,
    provider_name: 'voicelink',
    telephony_credential_id: null,
    used_by: 'all',
    accounts: [],
    campaigns: [],
    inbound_route: null,
    inbound_linked: false,
    ...over,
  };
}

const SHARED = number({ assignment_id: 'as-shared', phone_number: '+912200000001', label: 'Main line' });
const DEDICATED = number({
  assignment_id: 'as-ded',
  phone_number_id: 'pn-2',
  phone_number: '+912200000002',
  provider_name: 'plivo',
  telephony_credential_id: 'cred-1',
  used_by: 'accounts',
  accounts: [{ account_id: 'acct-2', account_name: 'Sales West', is_default: true }],
  inbound_route: { route_id: 'r-1', route_name: 'Sales desk', account_id: 'acct-2', account_name: 'Sales West' },
  inbound_linked: true,
});

const NOTHING_LOST: NumberAccountsImpactResponse = { campaigns: [], inbound_route: null, move_targets: [] };

function setup({ role = 'tenant_admin', organisationRole = 'tenant_admin' }: { role?: Role; organisationRole?: Role | null } = {}) {
  mocks.useTenant.mockReturnValue({
    tenantId: TENANT,
    accountId: 'acct-1',
    role,
    ...(organisationRole ? { organisationRole } : {}),
  });
  mocks.useAccounts.mockReturnValue({ accounts: ACCOUNTS, loading: false, error: null, reload: vi.fn() });
  return render(<MemoryRouter><PhoneNumbersSettingsPage /></MemoryRouter>);
}

async function openEdit(phone: string) {
  const button = await screen.findByRole('button', { name: `Choose accounts for ${phone}` });
  fireEvent.click(button);
  return within(screen.getByRole('dialog'));
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  mocks.listOrganisationPhoneNumbers.mockResolvedValue({ phone_numbers: [SHARED, DEDICATED] });
  mocks.getNumberAccountsImpact.mockResolvedValue(NOTHING_LOST);
});
afterEach(cleanup);

describe('Phone numbers — who may open it', () => {
  it('is an organisation admin’s on an organisation-wide seat only', () => {
    expect(phoneNumbersAccess('tenant_admin', 'tenant_admin')).toBe('allowed');
    expect(phoneNumbersAccess('tenant_owner', 'tenant_owner')).toBe('allowed');
    expect(phoneNumbersAccess('tenant_admin', undefined)).toBe('account_scoped');
    expect(phoneNumbersAccess('account_admin', 'account_admin')).toBe('not_permitted');
  });

  it('says why to an admin whose seat covers one account, and reads nothing', () => {
    setup({ organisationRole: null });
    expect(screen.getByTestId('phone-numbers-refused').textContent).toContain('covers one account rather than the whole organisation');
    expect(mocks.listOrganisationPhoneNumbers).not.toHaveBeenCalled();
  });

  it('refuses a supervisor in plain words', () => {
    setup({ role: 'account_admin', organisationRole: 'account_admin' });
    expect(screen.getByTestId('phone-numbers-refused').textContent)
      .toBe('You can’t change who uses this number. Only an admin with access to the whole organisation can.');
  });

  it('shows the refusal when the server answers 403', async () => {
    mocks.listOrganisationPhoneNumbers.mockRejectedValue(new ApiError(403, { error: 'Forbidden', code: 'tenant_wide_membership_required' }));
    setup();
    expect(await screen.findByTestId('phone-numbers-refused')).toBeTruthy();
  });
});

describe('Phone numbers — the list', () => {
  it('reads the organisation’s numbers without an account, and lists shared and dedicated numbers apart', async () => {
    setup();
    const shared = within(await screen.findByTestId('numbers-shared'));
    const dedicated = within(screen.getByTestId('numbers-dedicated'));
    // Organisation-wide: the tenant only, never the account in view.
    expect(mocks.listOrganisationPhoneNumbers).toHaveBeenCalledWith(TENANT);

    expect(shared.getByText('+91 22000 00001')).toBeTruthy();
    expect(shared.queryByText('+91 22000 00002')).toBeNull();
    expect(shared.getByText('All accounts')).toBeTruthy();
    expect(shared.getByText('Main line')).toBeTruthy();

    // A dedicated number never reads as part of the shared pool.
    expect(dedicated.getByText('+91 22000 00002')).toBeTruthy();
    expect(dedicated.queryByText('+91 22000 00001')).toBeNull();
    expect(dedicated.getByText('Sales West · default')).toBeTruthy();
    expect(dedicated.queryByText('All accounts')).toBeNull();
    expect(dedicated.getByText('Sales desk')).toBeTruthy();
  });

  it('lists a number dedicated only to deleted accounts as dedicated to no account, never as shared', async () => {
    const orphan = number({ assignment_id: 'as-orphan', phone_number: '+912200000009', used_by: 'accounts', accounts: [] });
    mocks.listOrganisationPhoneNumbers.mockResolvedValue({ phone_numbers: [SHARED, orphan] });
    setup();
    const dedicated = within(await screen.findByTestId('numbers-dedicated'));
    expect(within(dedicated.getByTestId('number-row-as-orphan')).getByText('No account')).toBeTruthy();
    expect(within(screen.getByTestId('numbers-shared')).queryByText('+91 22000 00009')).toBeNull();
  });

  it('opens such a number on "Only these accounts" with none ticked, and saves once one is', async () => {
    const orphan = number({ assignment_id: 'as-orphan', phone_number: '+912200000009', used_by: 'accounts', accounts: [] });
    mocks.listOrganisationPhoneNumbers.mockResolvedValue({ phone_numbers: [SHARED, orphan] });
    mocks.updateNumberAccounts.mockResolvedValue({ phone_number: { ...orphan, accounts: [{ account_id: 'acct-3', account_name: 'Pune', is_default: false }] } });
    setup();
    const dialog = await openEdit('+91 22000 00009');
    expect((dialog.getByLabelText('Only these accounts') as HTMLInputElement).checked).toBe(true);
    fireEvent.click(dialog.getByLabelText('Pune'));
    await dialog.findByTestId('number-impact-none');
    fireEvent.click(dialog.getByTestId('number-accounts-save'));
    await waitFor(() => expect(mocks.updateNumberAccounts).toHaveBeenCalledWith(TENANT, 'as-orphan', {
      used_by: 'accounts', accounts: [{ account_id: 'acct-3', is_default: false }],
    }));
  });

  it('names carriers by their customer-facing names only', async () => {
    setup();
    await screen.findByTestId('numbers-shared');
    expect(within(screen.getByTestId('number-row-as-shared')).getByText('Swar')).toBeTruthy();
    expect(within(screen.getByTestId('number-row-as-ded')).getByText('Pravah (Acme main)')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/VoiceLink|Plivo/);
  });

  it('shows an account’s numbers only when filtered: every shared one, and those dedicated to it', async () => {
    setup();
    await screen.findByTestId('numbers-shared');
    fireEvent.change(screen.getByLabelText('Show numbers for'), { target: { value: 'acct-1' } });
    expect(within(screen.getByTestId('numbers-shared')).getByText('+91 22000 00001')).toBeTruthy();
    expect(within(screen.getByTestId('numbers-dedicated')).getByText('No numbers are dedicated to Collections North.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Show numbers for'), { target: { value: 'acct-2' } });
    expect(within(screen.getByTestId('numbers-dedicated')).getByText('+91 22000 00002')).toBeTruthy();
  });

  it('says so when the organisation has no numbers', async () => {
    mocks.listOrganisationPhoneNumbers.mockResolvedValue({ phone_numbers: [] });
    setup();
    expect(await screen.findByText('No phone numbers yet')).toBeTruthy();
  });

  it('when the accounts cannot be read, says so with Retry and keeps Edit closed', async () => {
    const reload = vi.fn();
    setup();
    mocks.useAccounts.mockReturnValue({ accounts: [], loading: false, error: 'Failed to load accounts', reload });
    await screen.findByTestId('numbers-shared');
    const alert = screen.getByTestId('phone-numbers-accounts-error');
    expect(alert.textContent).toContain('Could not load your accounts, so you can’t change who uses a number yet.');
    expect((screen.getByRole('button', { name: 'Choose accounts for +91 22000 00001' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(alert).getByRole('button', { name: /retry/i }));
    expect(reload).toHaveBeenCalled();
  });

  it('shows a load failure with Retry', async () => {
    mocks.listOrganisationPhoneNumbers.mockRejectedValueOnce(new Error('Network down'));
    setup();
    expect(await screen.findByText('Network down')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(await screen.findByTestId('numbers-shared')).toBeTruthy();
  });
});

describe('Phone numbers — choosing the accounts', () => {
  it('keeps Save off until something changes', async () => {
    setup();
    const dialog = await openEdit('+91 22000 00001');
    const save = dialog.getByTestId('number-accounts-save') as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(dialog.getByLabelText('Only these accounts'));
    // Only these accounts with nothing ticked: said, and still not savable.
    expect(dialog.getByTestId('number-nothing-ticked').textContent).toBe('Tick at least one account, or choose All accounts.');
    expect(save.disabled).toBe(true);
  });

  it('asks what the chosen accounts take away, names the campaigns with links, and saves the set', async () => {
    mocks.getNumberAccountsImpact.mockResolvedValue({
      campaigns: [
        { campaign_id: 'c-1', campaign_name: 'Diwali renewals', account_id: 'acct-1', account_name: 'Collections North', status: 'running' },
        { campaign_id: 'c-2', campaign_name: 'Pune winback', account_id: 'acct-3', account_name: 'Pune', status: 'paused' },
        { campaign_id: 'c-3', campaign_name: 'Pune leads', account_id: 'acct-3', account_name: 'Pune', status: 'draft' },
      ],
      inbound_route: null,
      move_targets: [],
    } satisfies NumberAccountsImpactResponse);
    mocks.updateNumberAccounts.mockResolvedValue({
      phone_number: { ...SHARED, used_by: 'accounts', accounts: [{ account_id: 'acct-2', account_name: 'Sales West', is_default: false }] },
    });
    setup();
    const dialog = await openEdit('+91 22000 00001');
    fireEvent.click(dialog.getByLabelText('Only these accounts'));
    fireEvent.click(dialog.getByLabelText('Sales West'));

    await waitFor(() => expect(mocks.getNumberAccountsImpact).toHaveBeenCalledWith(TENANT, 'as-shared', ['acct-2']));
    expect((await dialog.findByTestId('number-impact-campaigns-acct-3')).textContent)
      .toContain('2 campaigns in Pune use this number. They will stop dialling from it.');
    expect(dialog.getByTestId('number-impact-campaigns-acct-1').textContent)
      .toContain('1 campaign in Collections North uses this number. It will stop dialling from it.');
    // The account in view: a link to the campaign's caller IDs.
    expect(dialog.getByRole('link', { name: 'Diwali renewals' }).getAttribute('href')).toBe('/agency/campaigns/c-1/settings#caller-ids');
    // Another account: opened under that account.
    fireEvent.click(dialog.getByRole('button', { name: 'Pune winback' }));
    expect(mocks.go).toHaveBeenCalledWith({ tenantId: TENANT, accountId: 'acct-3' }, '/agency/campaigns/c-2/settings#caller-ids');

    fireEvent.click(dialog.getByTestId('number-accounts-save'));
    await waitFor(() => expect(mocks.updateNumberAccounts).toHaveBeenCalledWith(TENANT, 'as-shared', {
      used_by: 'accounts',
      accounts: [{ account_id: 'acct-2', is_default: false }],
    }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(mocks.showToast).toHaveBeenCalledWith('+91 22000 00001 is now only for Sales West.', 'success');
    // Read again after the save.
    expect(mocks.listOrganisationPhoneNumbers).toHaveBeenCalledTimes(2);
  });

  it('requires a choice for the inbound route whose account loses the number, and sends it', async () => {
    mocks.getNumberAccountsImpact.mockResolvedValue({
      campaigns: [],
      inbound_route: { route_id: 'r-1', route_name: 'Sales desk', account_id: 'acct-2', account_name: 'Sales West' },
      move_targets: [{ route_id: 'r-9', route_name: 'Pune hotline', account_id: 'acct-3', account_name: 'Pune' }],
    } satisfies NumberAccountsImpactResponse);
    mocks.updateNumberAccounts.mockResolvedValue({ phone_number: { ...DEDICATED, accounts: [{ account_id: 'acct-3', account_name: 'Pune', is_default: false }] } });
    setup();
    const dialog = await openEdit('+91 22000 00002');
    fireEvent.click(dialog.getByLabelText('Sales West'));
    fireEvent.click(dialog.getByLabelText('Pune'));

    const route = await dialog.findByTestId('number-impact-route');
    expect(route.textContent).toContain('Calls to this number are answered by the inbound route Sales desk in Sales West.');
    // The route's name opens its editor: the route is in another account, so under that account.
    fireEvent.click(within(route).getByRole('button', { name: 'Sales desk' }));
    expect(mocks.go).toHaveBeenCalledWith({ tenantId: TENANT, accountId: 'acct-2' }, '/settings/inbound/r-1');
    const save = dialog.getByTestId('number-accounts-save') as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(within(route).getByLabelText('Take it off the route Sales desk')).toBeTruthy();
    fireEvent.click(within(route).getByLabelText('Move it to Pune hotline (Pune)'));
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(mocks.updateNumberAccounts).toHaveBeenCalledWith(TENANT, 'as-ded', {
      used_by: 'accounts',
      accounts: [{ account_id: 'acct-3', is_default: false }],
      inbound: { action: 'move', route_id: 'r-9' },
    }));
  });

  it('links an inbound route of the account in view to its editor', async () => {
    mocks.getNumberAccountsImpact.mockResolvedValue({
      campaigns: [],
      inbound_route: { route_id: 'r-2', route_name: 'North desk', account_id: 'acct-1', account_name: 'Collections North' },
      move_targets: [],
    } satisfies NumberAccountsImpactResponse);
    setup();
    const dialog = await openEdit('+91 22000 00001');
    fireEvent.click(dialog.getByLabelText('Only these accounts'));
    fireEvent.click(dialog.getByLabelText('Sales West'));
    const route = await dialog.findByTestId('number-impact-route');
    expect(within(route).getByRole('link', { name: 'North desk' }).getAttribute('href')).toBe('/settings/inbound/r-2');
  });

  it('says a new default replaces the account’s current one, before the save', async () => {
    setup();
    const dialog = await openEdit('+91 22000 00001');
    fireEvent.click(dialog.getByLabelText('Only these accounts'));
    fireEvent.click(dialog.getByLabelText('Sales West'));
    fireEvent.click(dialog.getByLabelText('Default for Sales West'));
    expect(dialog.getByTestId('number-default-replaces-acct-2').textContent)
      .toBe('Sales West’s default is +91 22000 00002 now. Saving makes this number its default instead.');
  });

  it('going to All accounts asks nothing, and says which defaults go', async () => {
    mocks.updateNumberAccounts.mockResolvedValue({ phone_number: { ...DEDICATED, used_by: 'all', accounts: [] } });
    setup();
    const dialog = await openEdit('+91 22000 00002');
    fireEvent.click(dialog.getByLabelText('All accounts, now and future'));
    expect(dialog.getByTestId('number-default-lost').textContent).toContain('no longer be the default for Sales West');
    expect(mocks.getNumberAccountsImpact).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByTestId('number-accounts-save'));
    await waitFor(() => expect(mocks.updateNumberAccounts).toHaveBeenCalledWith(TENANT, 'as-ded', { used_by: 'all' }));
  });

  it('cannot save while the check failed, and checks again on Try again', async () => {
    mocks.getNumberAccountsImpact.mockRejectedValueOnce(new Error('boom'));
    setup();
    const dialog = await openEdit('+91 22000 00001');
    fireEvent.click(dialog.getByLabelText('Only these accounts'));
    fireEvent.click(dialog.getByLabelText('Pune'));
    expect(await dialog.findByTestId('number-impact-failed')).toBeTruthy();
    expect((dialog.getByTestId('number-accounts-save') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(dialog.getByRole('button', { name: 'Try again' }));
    expect(await dialog.findByTestId('number-impact-none')).toBeTruthy();
    expect((dialog.getByTestId('number-accounts-save') as HTMLButtonElement).disabled).toBe(false);
  });

  it.each([
    ['inbound_route_affected', 409, 'An inbound route in an account that will lose this number still answers it. Choose what happens to that route, then save again.'],
    ['move_target_invalid', 400, 'That route can’t take this number any more. Choose another route, or take the number off its route.'],
    ['account_not_found', 400, 'One of the accounts you ticked is no longer in your organisation. Close this and open the number again.'],
    ['no_accounts', 400, 'Tick at least one account, or choose All accounts.'],
    ['tenant_wide_membership_required', 403, 'You can’t change who uses this number. Only an admin with access to the whole organisation can.'],
  ])('says a %s refusal in plain words', async (code, status, words) => {
    mocks.updateNumberAccounts.mockRejectedValue(new ApiError(status, { error: 'Refused', code, message: 'server words' }));
    setup();
    const dialog = await openEdit('+91 22000 00001');
    fireEvent.click(dialog.getByLabelText('Only these accounts'));
    fireEvent.click(dialog.getByLabelText('Pune'));
    await dialog.findByTestId('number-impact-none');
    fireEvent.click(dialog.getByTestId('number-accounts-save'));
    expect((await dialog.findByTestId('number-save-error')).textContent).toBe(words);
    expect(screen.getByRole('dialog')).toBeTruthy();
  });
});
