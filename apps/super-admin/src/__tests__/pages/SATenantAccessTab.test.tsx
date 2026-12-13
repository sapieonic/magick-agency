import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import type { SuperAdminTenantAccess } from '@magick-agency/contracts/api/platform/super-admin';
import { SuperAdminApiError } from '../../api/super-admin';

/**
 * The tenant page's Access tab (docs/tenant-access.md §8.1): the reason pre-fill, the agent
 * message mode read back from a stored hold, the impact confirm before a hold, Save changes, the
 * restore confirm, and the server's 400 and 404 shown as the neighbouring tabs show them.
 */

const mocks = vi.hoisted(() => ({
  getTenantAccess: vi.fn(),
  getTenantAccessImpact: vi.fn(),
  setTenantAccess: vi.fn(),
  restoreTenantAccess: vi.fn(),
  useTenant: vi.fn(),
  reload: vi.fn(),
  setAccessLevel: vi.fn(),
}));

vi.mock('../../api/super-admin', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../api/super-admin')>();
  return {
    SuperAdminApiError: real.SuperAdminApiError,
    getTenantAccess: mocks.getTenantAccess,
    getTenantAccessImpact: mocks.getTenantAccessImpact,
    setTenantAccess: mocks.setTenantAccess,
    restoreTenantAccess: mocks.restoreTenantAccess,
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
import { DEFAULT_MESSAGES, RESTORE_CONFIRM } from '../../pages/super-admin/tenant-access/tenantAccessCopy';

const ACTIVE: SuperAdminTenantAccess = {
  tenant_id: 't-1', level: 'active', reason: null, message: null, agent_message: null,
  internal_note: null, since: null, set_by: null, updated_at: null,
};

const HELD: SuperAdminTenantAccess = {
  tenant_id: 't-1', level: 'read_only', reason: 'payment_due', message: 'Pay the March invoice to restore access.',
  agent_message: null, internal_note: 'Finance ticket 42', since: '2026-12-10T09:30:00.000Z',
  set_by: { id: 'sa-1', email: 'ops@agency.test' }, updated_at: '2026-12-10T09:30:00.000Z',
};

function tenantDetail(accessLevel: 'active' | 'read_only') {
  return {
    data: {
      tenant: {
        id: 't-1', name: 'Acme', slug: 'acme', status: 'active', settings: {}, created_at: '', updated_at: '',
        member_count: 1, access_level: accessLevel,
      },
      members: [],
    },
    loading: false, error: null, refreshError: null, reload: mocks.reload, setAccessLevel: mocks.setAccessLevel,
  };
}

async function openTab(access: SuperAdminTenantAccess) {
  mocks.getTenantAccess.mockResolvedValue(access);
  mocks.useTenant.mockReturnValue(tenantDetail(access.level === 'active' ? 'active' : 'read_only'));
  render(
    <MemoryRouter initialEntries={['/tenants/t-1?tab=access']}>
      <Routes><Route path="/tenants/:id" element={<SATenantDetailPage />} /></Routes>
    </MemoryRouter>,
  );
  await screen.findByTestId('tenant-access-summary');
}

const level = (name: 'Active' | 'Read-only') => screen.getByRole('radio', { name });
const messageBox = () => screen.getByLabelText('Message to supervisors and admins') as HTMLTextAreaElement;
const reasonSelect = () => screen.getByLabelText('Reason') as HTMLSelectElement;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.reload.mockResolvedValue(undefined);
  mocks.getTenantAccessImpact.mockResolvedValue({
    running_campaigns: 3, calls_in_progress: 2, agents_online: 12, inbound_numbers: 4,
  });
});

describe('the level radiogroup', () => {
  it('moves focus with the selection on the arrow keys', async () => {
    await openTab(ACTIVE);
    level('Active').focus();
    fireEvent.keyDown(level('Active'), { key: 'ArrowRight' });
    expect(level('Read-only').getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(level('Read-only'));
    fireEvent.keyDown(level('Read-only'), { key: 'ArrowLeft' });
    expect(level('Active').getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(level('Active'));
  });
});

describe('the Access tab', () => {
  it('is a tab of the tenant page, and an active tenant starts on Active with no hold fields', async () => {
    await openTab(ACTIVE);
    expect(screen.getByRole('tab', { name: 'Access' }).getAttribute('aria-selected')).toBe('true');
    expect(mocks.getTenantAccess).toHaveBeenCalledWith('t-1');
    expect(level('Active').getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByLabelText('Reason')).toBeNull();
    expect(screen.getByTestId('tenant-access-summary').textContent).toContain('Full access.');
  });

  it('shows a load failure (the 404 "Tenant not found") with a retry', async () => {
    mocks.getTenantAccess.mockRejectedValueOnce(new SuperAdminApiError(404, { error: 'Not Found', message: 'Tenant not found' }, 'Tenant not found'));
    mocks.useTenant.mockReturnValue(tenantDetail('active'));
    render(
      <MemoryRouter initialEntries={['/tenants/t-1?tab=access']}>
        <Routes><Route path="/tenants/:id" element={<SATenantDetailPage />} /></Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText('Tenant not found')).toBeTruthy();
    mocks.getTenantAccess.mockResolvedValueOnce(ACTIVE);
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    await screen.findByTestId('tenant-access-summary');
  });
});

describe('the reason pre-fills the message only while it is untouched', () => {
  it('fills, then follows the reason while the text is still the previous default', async () => {
    await openTab(ACTIVE);
    fireEvent.click(level('Read-only'));
    expect(messageBox().value).toBe('');
    fireEvent.change(reasonSelect(), { target: { value: 'payment_due' } });
    expect(messageBox().value).toBe(DEFAULT_MESSAGES.payment_due);
    fireEvent.change(reasonSelect(), { target: { value: 'trial_ended' } });
    expect(messageBox().value).toBe(DEFAULT_MESSAGES.trial_ended);
  });

  it('keeps what the operator typed when the reason changes', async () => {
    await openTab(ACTIVE);
    fireEvent.click(level('Read-only'));
    fireEvent.change(reasonSelect(), { target: { value: 'payment_due' } });
    fireEvent.change(messageBox(), { target: { value: 'Please clear the March invoice.' } });
    fireEvent.change(reasonSelect(), { target: { value: 'other' } });
    expect(messageBox().value).toBe('Please clear the March invoice.');
  });

  it('keeps a stored hold’s own message when the reason changes', async () => {
    await openTab(HELD);
    fireEvent.change(reasonSelect(), { target: { value: 'compliance_review' } });
    expect(messageBox().value).toBe(HELD.message);
  });

  it('follows the reason when a stored hold’s message is still its reason’s default', async () => {
    await openTab({ ...HELD, message: DEFAULT_MESSAGES.payment_due });
    fireEvent.change(reasonSelect(), { target: { value: 'compliance_review' } });
    expect(messageBox().value).toBe(DEFAULT_MESSAGES.compliance_review);
  });

  it('counts the message against its 500-character limit', async () => {
    await openTab(ACTIVE);
    fireEvent.click(level('Read-only'));
    fireEvent.change(messageBox(), { target: { value: 'x'.repeat(501) } });
    expect(screen.getByText('501 / 500')).toBeTruthy();
  });

  it('keeps the visible count out of the live region, which speaks only near the limit', async () => {
    await openTab(ACTIVE);
    fireEvent.click(level('Read-only'));
    fireEvent.change(messageBox(), { target: { value: 'x'.repeat(10) } });
    const count = screen.getByText('10 / 500');
    expect(count.closest('[aria-live]')).toBeNull();
    const live = count.parentElement!.querySelector('[aria-live="polite"]')!;
    expect(live.textContent).toBe('');
    fireEvent.change(messageBox(), { target: { value: 'x'.repeat(490) } });
    expect(live.textContent).toBe('10 characters left');
  });
});

describe('the agent message mode is read back from the stored hold', () => {
  const radio = (name: string) => screen.getByRole('radio', { name: new RegExp(`^${name}`) }) as HTMLInputElement;

  it('null is Standard', async () => {
    await openTab(HELD);
    expect(radio('Standard').checked).toBe(true);
    expect(screen.queryByLabelText('Custom message to agents')).toBeNull();
  });

  it('equal to the message is Same as above', async () => {
    await openTab({ ...HELD, agent_message: HELD.message });
    expect(radio('Same as above').checked).toBe(true);
  });

  it('other text is Custom, shown in the custom box', async () => {
    await openTab({ ...HELD, agent_message: 'Speak to Priya, your team lead.' });
    expect(radio('Custom').checked).toBe(true);
    expect((screen.getByLabelText('Custom message to agents') as HTMLTextAreaElement).value).toBe('Speak to Priya, your team lead.');
  });
});

describe('putting an account on hold', () => {
  async function fillHold() {
    await openTab(ACTIVE);
    fireEvent.click(level('Read-only'));
    fireEvent.change(reasonSelect(), { target: { value: 'payment_due' } });
  }

  it('asks for a reason before anything is sent', async () => {
    await openTab(ACTIVE);
    fireEvent.click(level('Read-only'));
    fireEvent.click(screen.getByRole('button', { name: 'Put on hold' }));
    expect(await screen.findByText('Choose a reason.')).toBeTruthy();
    expect(mocks.getTenantAccessImpact).not.toHaveBeenCalled();
    expect(mocks.setTenantAccess).not.toHaveBeenCalled();
  });

  it('shows the impact before confirming, then sends the hold with Standard as null', async () => {
    await fillHold();
    fireEvent.change(screen.getByLabelText('Internal note'), { target: { value: '  Finance ticket 42  ' } });
    mocks.setTenantAccess.mockResolvedValue({
      access: { ...HELD, message: DEFAULT_MESSAGES.payment_due }, campaigns_paused: ['c-1', 'c-2', 'c-3'],
    });
    fireEvent.click(screen.getByRole('button', { name: 'Put on hold' }));

    const dialog = await screen.findByRole('dialog');
    const impact = await within(dialog).findByTestId('tenant-access-impact');
    expect(impact.textContent).toBe(
      '3 running campaigns will be paused.2 calls in progress will finish.12 agents online cannot take new calls.'
      + 'Callers to 4 inbound numbers will hear “Thank you for calling. This service is not available right now. Please try again later. Goodbye.”',
    );
    expect(mocks.getTenantAccessImpact).toHaveBeenCalledWith('t-1');
    expect(mocks.setTenantAccess).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Put on hold' }));
    await waitFor(() => expect(mocks.setTenantAccess).toHaveBeenCalledWith('t-1', {
      level: 'read_only', reason: 'payment_due', message: DEFAULT_MESSAGES.payment_due,
      agent_message: null, internal_note: 'Finance ticket 42',
    }));
    expect((await screen.findByRole('status')).textContent).toBe('Account put on hold. 3 campaigns paused.');
    // The page's header chip takes the saved level, with no second read of the tenant.
    expect(mocks.setAccessLevel).toHaveBeenCalledWith('read_only');
    expect(mocks.reload).not.toHaveBeenCalled();
    expect(mocks.getTenantAccess).toHaveBeenCalledTimes(1);
  });

  it('drops the impact when the confirm is closed, and reads it afresh when it opens again', async () => {
    await fillHold();
    let answerFirst!: (impact: unknown) => void;
    mocks.getTenantAccessImpact.mockReturnValueOnce(new Promise((resolve) => { answerFirst = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: 'Put on hold' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    // The first read lands after the confirm closed: it must not be what the next confirm shows.
    answerFirst({ running_campaigns: 9, calls_in_progress: 9, agents_online: 9, inbound_numbers: 9 });

    fireEvent.click(screen.getByRole('button', { name: 'Put on hold' }));
    const impact = await within(await screen.findByRole('dialog')).findByTestId('tenant-access-impact');
    expect(impact.textContent).toContain('3 running campaigns will be paused.');
    expect(mocks.getTenantAccessImpact).toHaveBeenCalledTimes(2);
  });

  it('sends the message itself for Same as above', async () => {
    await fillHold();
    mocks.setTenantAccess.mockResolvedValue({ access: HELD, campaigns_paused: [] });
    fireEvent.click(screen.getByRole('radio', { name: 'Same as above' }));
    fireEvent.click(screen.getByRole('button', { name: 'Put on hold' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByTestId('tenant-access-impact');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Put on hold' }));
    await waitFor(() => expect(mocks.setTenantAccess).toHaveBeenCalledTimes(1));
    expect(mocks.setTenantAccess.mock.calls[0]![1].agent_message).toBe(DEFAULT_MESSAGES.payment_due);
  });

  it('refuses Same as above when the message is over the agents’ 300-character limit', async () => {
    await fillHold();
    fireEvent.change(messageBox(), { target: { value: 'x'.repeat(301) } });
    fireEvent.click(screen.getByRole('radio', { name: 'Same as above' }));
    fireEvent.click(screen.getByRole('button', { name: 'Put on hold' }));
    expect(await screen.findByText(
      "Agents' message can be at most 300 characters. Shorten the message or write a separate one for agents.",
    )).toBeTruthy();
    expect(mocks.getTenantAccessImpact).not.toHaveBeenCalled();
    expect(mocks.setTenantAccess).not.toHaveBeenCalled();

    // The same message is fine for staff alone: Standard goes on to the confirm.
    fireEvent.click(screen.getByRole('radio', { name: /^Standard/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Put on hold' }));
    await within(await screen.findByRole('dialog')).findByTestId('tenant-access-impact');
  });

  it('refuses an empty custom agent message, and sends the custom text once given', async () => {
    await fillHold();
    fireEvent.click(screen.getByRole('radio', { name: 'Custom' }));
    fireEvent.click(screen.getByRole('button', { name: 'Put on hold' }));
    expect(await screen.findByText('Enter the message to agents, or choose another option.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Custom message to agents'), { target: { value: ' Speak to Priya. ' } });
    mocks.setTenantAccess.mockResolvedValue({ access: HELD, campaigns_paused: [] });
    fireEvent.click(screen.getByRole('button', { name: 'Put on hold' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByTestId('tenant-access-impact');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Put on hold' }));
    await waitFor(() => expect(mocks.setTenantAccess).toHaveBeenCalledTimes(1));
    expect(mocks.setTenantAccess.mock.calls[0]![1].agent_message).toBe('Speak to Priya.');
  });

  it('shows the server’s 400 details on the form', async () => {
    await fillHold();
    // saFetch turns `{ error: 'Bad Request', details }` into the field sentence.
    mocks.setTenantAccess.mockRejectedValue(new SuperAdminApiError(
      400, { error: 'Bad Request', details: [{ path: ['message'], message: 'Too big' }] }, 'message: Too big',
    ));
    fireEvent.click(screen.getByRole('button', { name: 'Put on hold' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByTestId('tenant-access-impact');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Put on hold' }));
    expect(await screen.findByText('message: Too big')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('the server’s 400, through saFetch', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('turns the 400 response body into the field sentence on the form', async () => {
    const real = await vi.importActual<typeof import('../../api/super-admin')>('../../api/super-admin');
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ error: 'Bad Request', details: [{ path: ['message'], message: 'Too big' }] }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    ));
    vi.stubGlobal('fetch', fetchMock);
    mocks.setTenantAccess.mockImplementation(real.setTenantAccess);

    await openTab(ACTIVE);
    fireEvent.click(level('Read-only'));
    fireEvent.change(reasonSelect(), { target: { value: 'payment_due' } });
    fireEvent.click(screen.getByRole('button', { name: 'Put on hold' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByTestId('tenant-access-impact');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Put on hold' }));

    expect(await screen.findByText('message: Too big')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/\/super-admin\/tenants\/t-1\/access$/);
    expect(init.method).toBe('PUT');
  });
});

describe('a tenant already on hold', () => {
  it('starts on Read-only with the stored hold, and Save changes is live only after a change', async () => {
    await openTab(HELD);
    expect(level('Read-only').getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('tenant-access-summary').textContent).toContain('Set by ops@agency.test');
    const save = screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(messageBox(), { target: { value: 'Pay the April invoice to restore access.' } });
    expect(save.disabled).toBe(false);
    mocks.setTenantAccess.mockResolvedValue({
      access: { ...HELD, message: 'Pay the April invoice to restore access.', updated_at: '2026-12-11T00:00:00.000Z' },
      campaigns_paused: [],
    });
    fireEvent.click(save);
    // No impact confirm for a text change: the campaigns are already paused.
    await waitFor(() => expect(mocks.setTenantAccess).toHaveBeenCalledWith('t-1', {
      level: 'read_only', reason: 'payment_due', message: 'Pay the April invoice to restore access.',
      agent_message: null, internal_note: 'Finance ticket 42',
    }));
    expect(mocks.getTenantAccessImpact).not.toHaveBeenCalled();
    expect((await screen.findByRole('status')).textContent).toBe('Changes saved.');
  });

  it('shows the On hold chip in the page header', async () => {
    await openTab(HELD);
    expect(screen.getAllByText('On hold').length).toBeGreaterThanOrEqual(2);
  });
});

describe('restoring access', () => {
  it('confirms with the pinned copy, then sends the optional note', async () => {
    await openTab(HELD);
    fireEvent.click(level('Active'));
    fireEvent.change(screen.getByLabelText('Note (optional)'), { target: { value: ' Paid in full ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Restore access' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(RESTORE_CONFIRM)).toBeTruthy();
    expect(RESTORE_CONFIRM).toBe('Restore full access? Paused campaigns stay paused until a supervisor resumes them.');
    expect(mocks.restoreTenantAccess).not.toHaveBeenCalled();

    mocks.restoreTenantAccess.mockResolvedValue({ access: ACTIVE });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Restore access' }));
    await waitFor(() => expect(mocks.restoreTenantAccess).toHaveBeenCalledWith('t-1', { internal_note: 'Paid in full' }));
    expect((await screen.findByRole('status')).textContent).toMatch(/^Full access restored\./);
    expect(screen.getByTestId('tenant-access-summary').textContent).toContain('Full access.');
    expect(mocks.setAccessLevel).toHaveBeenCalledWith('active');
    expect(mocks.reload).not.toHaveBeenCalled();
  });

  it('sends a null note when none is given, and nothing when the confirm is cancelled', async () => {
    await openTab(HELD);
    fireEvent.click(level('Active'));
    fireEvent.click(screen.getByRole('button', { name: 'Restore access' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    expect(mocks.restoreTenantAccess).not.toHaveBeenCalled();

    mocks.restoreTenantAccess.mockResolvedValue({ access: ACTIVE });
    fireEvent.click(screen.getByRole('button', { name: 'Restore access' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Restore access' }));
    await waitFor(() => expect(mocks.restoreTenantAccess).toHaveBeenCalledWith('t-1', { internal_note: null }));
  });

  it('shows the 404 on the form', async () => {
    await openTab(HELD);
    fireEvent.click(level('Active'));
    mocks.restoreTenantAccess.mockRejectedValue(new SuperAdminApiError(404, { error: 'Not Found', message: 'Tenant not found' }, 'Tenant not found'));
    fireEvent.click(screen.getByRole('button', { name: 'Restore access' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Restore access' }));
    expect(await screen.findByText('Tenant not found')).toBeTruthy();
  });
});
