import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor, cleanup } from '@testing-library/react';

/**
 * A number dedicated to accounts X and Y never appears in a picker of another account (Manas,
 * 17 Dec 2026; docs/decisions.md AN4). The server narrows each list by the account the request
 * names, so every account-scoped number read must send the account in view as `X-Account-Id`,
 * even for an organisation admin whose seat covers every account: without it the server would
 * judge the organisation-wide seat and could hand back every number.
 *
 * Pinned per read, as `agency-account-header.test.ts` pins the campaign reads: the caller-ID
 * pickers (campaign Settings, New campaign, templates, Retry, soft-phone settings, all through
 * `usePhoneNumbers`), the inbound route editor's numbers, the soft phone's caller IDs (its
 * bootstrap), a staffed agent's caller ID, and a campaign's caller-ID standing. And the one read
 * that is organisation-wide by design, Settings › Phone numbers, sends no account.
 */
const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  useTenant: vi.fn(),
}));

vi.stubGlobal('fetch', mocks.fetch);
vi.mock('firebase/auth', () => ({
  getAuth: () => ({ currentUser: { getIdToken: () => Promise.resolve('tok') } }),
}));
vi.mock('../../analytics/posthog', () => ({ captureError: vi.fn() }));
vi.mock('../../contexts/TenantContext', () => ({ useTenant: mocks.useTenant }));

import { listMyPhoneNumbers, listOrganisationPhoneNumbers, getNumberAccountsImpact, updateNumberAccounts } from '../../api/phone-numbers';
import { listInboundNumbers } from '../../api/inbound';
import { getSoftphoneBootstrap } from '../../api/softphone';
import { getAgentCallerIds } from '../../api/agencyAssignment';
import { getCampaignCallerIdStanding } from '../../api/agencyCampaigns';
import { usePhoneNumbers } from '../../hooks/usePhoneNumbers';

const TENANT = 'tenant-1';
const ACCOUNT_A = 'acct-a';

function okJson(body: unknown) {
  return { ok: true, status: 200, json: () => Promise.resolve(body), headers: new Headers() };
}

function lastHeaders(): Record<string, string> {
  const call = mocks.fetch.mock.calls.at(-1)!;
  return (call[1] as RequestInit).headers as Record<string, string>;
}

function lastUrl(): string {
  return String(mocks.fetch.mock.calls.at(-1)![0]);
}

beforeEach(() => {
  mocks.fetch.mockReset();
  mocks.fetch.mockResolvedValue(okJson({ phone_numbers: [], numbers: [], caller_ids: [] }));
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('account-scoped number reads send the account in view', () => {
  it('GET /phone-numbers (every caller-ID picker)', async () => {
    await listMyPhoneNumbers(TENANT, ACCOUNT_A);
    expect(lastUrl()).toMatch(/\/phone-numbers$/);
    expect(lastHeaders()['X-Account-Id']).toBe(ACCOUNT_A);
    expect(lastHeaders()['X-Tenant-Id']).toBe(TENANT);
  });

  it('the inbound route editor’s numbers', async () => {
    await listInboundNumbers(TENANT, ACCOUNT_A);
    expect(lastUrl()).toMatch(/\/proxy\/agency\/inbound\/numbers$/);
    expect(lastHeaders()['X-Account-Id']).toBe(ACCOUNT_A);
  });

  it('the soft phone’s caller IDs (its bootstrap)', async () => {
    await getSoftphoneBootstrap(TENANT, ACCOUNT_A);
    expect(lastHeaders()['X-Account-Id']).toBe(ACCOUNT_A);
  });

  it('a staffed agent’s caller ID choices', async () => {
    mocks.fetch.mockResolvedValue(okJson({ agents: [], caller_ids: [] }));
    await getAgentCallerIds('c-1', TENANT, ACCOUNT_A);
    expect(lastHeaders()['X-Account-Id']).toBe(ACCOUNT_A);
  });

  it('a campaign’s caller-ID standing', async () => {
    await getCampaignCallerIdStanding('c-1', TENANT, ACCOUNT_A);
    expect(lastUrl()).toMatch(/\/proxy\/agency\/campaigns\/c-1\/caller-id-standing$/);
    expect(lastHeaders()['X-Account-Id']).toBe(ACCOUNT_A);
  });
});

describe('usePhoneNumbers for an organisation admin viewing account A', () => {
  it('asks for account A’s list, and offers only what that list holds', async () => {
    // Organisation-wide seat: the role covers every account, the URL names account A.
    mocks.useTenant.mockReturnValue({ tenantId: TENANT, accountId: ACCOUNT_A, role: 'tenant_admin', organisationRole: 'tenant_admin' });
    mocks.fetch.mockResolvedValue(okJson({
      phone_numbers: [{ id: 'as-1', phone_number: '+912200000001', used_by: 'all', account_default: true, is_default: false }],
    }));
    const { result } = renderHook(() => usePhoneNumbers());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(lastHeaders()['X-Account-Id']).toBe(ACCOUNT_A);
    expect(result.current.phoneNumbers.map((n) => n.phone_number)).toEqual(['+912200000001']);
    // The account's own default (AN8), not the organisation's.
    expect(result.current.defaultNumber).toBe('+912200000001');
  });

  it('never asks without an account: it waits for one', async () => {
    mocks.useTenant.mockReturnValue({ tenantId: TENANT, accountId: null, role: 'tenant_admin', organisationRole: 'tenant_admin' });
    const { result } = renderHook(() => usePhoneNumbers());
    expect(result.current.loading).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});

describe('Settings › Phone numbers is organisation-wide', () => {
  it('sends no account on its list, its impact read or its save', async () => {
    await listOrganisationPhoneNumbers(TENANT);
    expect(lastUrl()).toMatch(/\/phone-numbers\/organisation$/);
    expect(lastHeaders()['X-Account-Id']).toBeUndefined();

    await getNumberAccountsImpact(TENANT, 'as-1', ['acct-a', 'acct-b']);
    expect(lastUrl()).toMatch(/\/phone-numbers\/organisation\/as-1\/impact\?accounts=acct-a,acct-b$/);
    expect(lastHeaders()['X-Account-Id']).toBeUndefined();

    await getNumberAccountsImpact(TENANT, 'as-1', null);
    expect(lastUrl()).toMatch(/\/phone-numbers\/organisation\/as-1\/impact$/);

    mocks.fetch.mockResolvedValue(okJson({ phone_number: {} }));
    await updateNumberAccounts(TENANT, 'as-1', { used_by: 'all' });
    const [url, init] = mocks.fetch.mock.calls.at(-1)! as [string, RequestInit];
    expect(url).toMatch(/\/phone-numbers\/organisation\/as-1\/accounts$/);
    expect(init.method).toBe('PUT');
    expect(JSON.parse(String(init.body))).toEqual({ used_by: 'all' });
    expect((init.headers as Record<string, string>)['X-Account-Id']).toBeUndefined();
  });
});
