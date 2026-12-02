import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import { AGENCY_FLAGS } from '@magick-agency/contracts/flags';
import type {
  FeatureFlagCatalogEntry,
  FeatureFlagCatalogResponse,
  FeatureFlagResolveResponse,
} from '@magick-agency/contracts/api/platform/super-admin';

/**
 * S0 (`docs/talking-style.md` §8.1): the three talking style flags as the catalog serves them, on a
 * tenant's Feature flags tab and on the global registry. Everything here follows the catalog's
 * `scopes` and `policy` and the contract's dependency and range tables, never the flag's key: at
 * Account scope the rows are greyed with "Set for the whole tenant only"; the policy warning shows
 * and turning it on asks for a reason; the number flags open with their ranges; the global page says
 * "Per tenant only. Cannot be rolled out in bulk." with no bulk action; and the dependency hint shows
 * while call analysis resolves off.
 */

const mocks = vi.hoisted(() => ({
  getCatalog: vi.fn(),
  resolve: vi.fn(),
  put: vi.fn(),
  del: vi.fn(),
  bulk: vi.fn(),
  listTenants: vi.fn(),
}));

vi.mock('../../api/super-admin', () => ({
  getFeatureFlagCatalog: mocks.getCatalog,
  resolveFeatureFlags: mocks.resolve,
  putFeatureFlagOverride: mocks.put,
  deleteFeatureFlagOverride: mocks.del,
  bulkFeatureFlagOverride: mocks.bulk,
  listTenants: mocks.listTenants,
  saFetch: vi.fn(),
}));

import { TenantFeatureFlags } from '../../components/super-admin/TenantFeatureFlags';
import SAFeatureFlagsPage from '../../pages/super-admin/SAFeatureFlagsPage';
import { lockedScopeWords, numericBoundsFor } from '../../components/super-admin/feature-flags/flagUtils';

/** A catalog entry as the server serves one, from the contract's definition. */
function entry(key: keyof typeof AGENCY_FLAGS): FeatureFlagCatalogEntry {
  const def = AGENCY_FLAGS[key] as (typeof AGENCY_FLAGS)[keyof typeof AGENCY_FLAGS] & { policy?: FeatureFlagCatalogEntry['policy'] };
  return {
    key,
    type: def.type,
    default: def.default,
    env_default: def.default,
    scopes: [...def.scopes],
    client_exposed: 'clientExposed' in def && def.clientExposed === true,
    owner: def.owner,
    description: def.description,
    global_override: null,
    ...(def.policy ? { policy: def.policy } : {}),
  };
}

const CATALOG: FeatureFlagCatalogResponse = {
  flags: [
    entry('agency_call_analysis'),
    entry('agency_talking_style_enabled'),
    entry('agency_talking_style_sample_percent'),
    entry('agency_talking_style_daily_cap'),
  ],
};

function resolveWith(analysisOn: boolean, accountId: string | null = null): FeatureFlagResolveResponse {
  return {
    tenant_id: 't-1',
    account_id: accountId,
    effective: {
      agency_call_analysis: analysisOn,
      agency_talking_style_enabled: false,
      agency_talking_style_sample_percent: 100,
      agency_talking_style_daily_cap: 200,
    },
    source: {
      agency_call_analysis: 'default',
      agency_talking_style_enabled: 'default',
      agency_talking_style_sample_percent: 'default',
      agency_talking_style_daily_cap: 'default',
    },
    defaults: { agency_call_analysis: false, agency_talking_style_enabled: false, agency_talking_style_sample_percent: 100, agency_talking_style_daily_cap: 200 },
    overrides: [],
  };
}

const row = (key: string) => document.querySelector<HTMLTableRowElement>(`tr[data-flag="${key}"]`)!;

function renderTab() {
  return render(<TenantFeatureFlags tenantId="t-1" accounts={[{ id: 'acc-1', name: 'Pune collections' }]} />);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getCatalog.mockResolvedValue(CATALOG);
  mocks.resolve.mockResolvedValue(resolveWith(true));
  mocks.put.mockResolvedValue({});
  mocks.listTenants.mockResolvedValue({ tenants: [], total: 0 });
});
afterEach(() => cleanup());

describe('the words, from the catalog alone', () => {
  it('says where a flag can be set, from its scopes and policy', () => {
    const style = entry('agency_talking_style_enabled');
    expect(lockedScopeWords(style, 'tenant')).toBeNull();
    expect(lockedScopeWords(style, 'account')).toBe('Set for the whole tenant only');
    expect(lockedScopeWords(style, 'global')).toBe('Per tenant only. Cannot be rolled out in bulk.');
    expect(lockedScopeWords(entry('agency_talking_style_daily_cap'), 'global')).toBe('Per tenant only.');
    // Any flag with the same scopes reads the same: nothing is keyed on the flag.
    expect(lockedScopeWords({ ...style, key: 'some_other_flag' }, 'account')).toBe('Set for the whole tenant only');
    expect(lockedScopeWords({ ...style, scopes: ['tenant', 'account'] }, 'global')).toBe('Per tenant or account only. Cannot be rolled out in bulk.');
    expect(lockedScopeWords({ ...style, scopes: ['global', 'tenant'] }, 'account')).toBe('Set platform-wide or for the whole tenant only');
  });

  it('takes a number flag’s range from the contract', () => {
    expect(numericBoundsFor('agency_talking_style_sample_percent')).toMatchObject({ min: 1, max: 100 });
    expect(numericBoundsFor('agency_talking_style_daily_cap')).toMatchObject({ min: 0, max: 100_000 });
  });
});

describe('a tenant’s Feature flags tab', () => {
  it('names the three rows, shows the policy warning, Off by default and the number flags’ values', async () => {
    renderTab();
    await waitFor(() => expect(row('agency_talking_style_enabled')).toBeTruthy());
    const style = row('agency_talking_style_enabled');
    expect(style.textContent).toContain('Talking style coaching');
    expect(within(style).getByRole('note').textContent).toContain('reads this tenant\'s call transcripts');
    expect(within(style).getByText('Inherited (default: Off)')).toBeTruthy();
    expect(row('agency_talking_style_sample_percent').textContent).toContain('Talking style: share of calls read');
    expect(row('agency_talking_style_sample_percent').textContent).toContain('100');
    expect(row('agency_talking_style_daily_cap').textContent).toContain('Talking style: calls read per day, at most');
    expect(row('agency_talking_style_daily_cap').textContent).toContain('200');
  });

  it('asks for a reason, with the warning, before turning it On', async () => {
    renderTab();
    await waitFor(() => expect(row('agency_talking_style_enabled')).toBeTruthy());
    fireEvent.click(within(row('agency_talking_style_enabled')).getByRole('radio', { name: 'On' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getAllByRole('note')[0]!.textContent).toContain('has told its agents that calls are reviewed for coaching');
    const save = within(dialog).getByRole('button', { name: 'Save override' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText('Reason (required)'), { target: { value: 'Pilot agreed with Sahyog ops head, 1 Dec' } });
    fireEvent.click(save);
    await waitFor(() =>
      expect(mocks.put).toHaveBeenCalledWith('agency_talking_style_enabled', {
        scope_type: 'tenant',
        tenant_id: 't-1',
        value: true,
        reason: 'Pilot agreed with Sahyog ops head, 1 Dec',
        expires_at: null,
      }),
    );
  });

  it('edits a number flag within its range', async () => {
    renderTab();
    await waitFor(() => expect(row('agency_talking_style_daily_cap')).toBeTruthy());
    fireEvent.click(within(row('agency_talking_style_daily_cap')).getByRole('button', { name: 'Edit' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Value (0..100000)')).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText('Value (0..100000)'), { target: { value: '100001' } });
    expect(within(dialog).getByRole('alert').textContent).toBe('Must be ≤ 100000');
  });

  it('greys the three rows at Account scope, saying they are set for the whole tenant only', async () => {
    renderTab();
    await waitFor(() => expect(row('agency_talking_style_enabled')).toBeTruthy());
    mocks.resolve.mockResolvedValue(resolveWith(true, 'acc-1'));
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'acc-1' } });
    await waitFor(() => expect(mocks.resolve).toHaveBeenLastCalledWith('t-1', 'acc-1'));
    await waitFor(() => expect(row('agency_talking_style_enabled').getAttribute('data-locked')).toBe('true'));
    for (const key of ['agency_talking_style_enabled', 'agency_talking_style_sample_percent', 'agency_talking_style_daily_cap']) {
      expect(row(key).getAttribute('data-locked'), key).toBe('true');
      expect(within(row(key)).getByTestId('flag-scope-locked').textContent, key).toBe('Set for the whole tenant only');
      expect(within(row(key)).queryByRole('radio')).toBeNull();
      expect(within(row(key)).queryByRole('button', { name: 'Edit' })).toBeNull();
    }
    // Call analysis lists account scope: it stays editable there.
    expect(row('agency_call_analysis').getAttribute('data-locked')).toBeNull();
  });

  it('hints that call analysis is off while it resolves off, and not otherwise', async () => {
    mocks.resolve.mockResolvedValue(resolveWith(false));
    const { unmount } = renderTab();
    await waitFor(() => expect(within(row('agency_talking_style_enabled')).getByTestId('flag-dependency-hint')).toBeTruthy());
    expect(within(row('agency_talking_style_enabled')).getByTestId('flag-dependency-hint').textContent).toBe(
      'Call analysis is off for this tenant. Talking style needs it.',
    );
    // Only on the flag that needs it.
    expect(screen.getAllByTestId('flag-dependency-hint')).toHaveLength(1);
    unmount();
    mocks.resolve.mockResolvedValue(resolveWith(true));
    renderTab();
    await waitFor(() => expect(row('agency_talking_style_enabled')).toBeTruthy());
    expect(screen.queryByTestId('flag-dependency-hint')).toBeNull();
  });
});

describe('the global Feature flags page', () => {
  it('says "Per tenant only. Cannot be rolled out in bulk." and offers no bulk action', async () => {
    render(<SAFeatureFlagsPage />);
    await waitFor(() => expect(screen.getByText('Talking style coaching')).toBeTruthy());
    const tr = screen.getByText('Talking style coaching').closest('tr')!;
    expect(within(tr).getByTestId('flag-scope-locked').textContent).toBe('Per tenant only. Cannot be rolled out in bulk.');
    expect(within(tr).queryByRole('radio')).toBeNull();
    expect(within(tr).queryByRole('button', { name: /roll out/i })).toBeNull();
    // The number flags: per tenant only, no Edit here.
    const cap = screen.getByText('Talking style: calls read per day, at most').closest('tr')!;
    expect(within(cap).getByTestId('flag-scope-locked').textContent).toBe('Per tenant only.');
    expect(within(cap).queryByRole('button', { name: 'Edit' })).toBeNull();
  });
});
