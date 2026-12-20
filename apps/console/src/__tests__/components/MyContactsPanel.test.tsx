import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { ReactNode } from 'react';
import { ApiError } from '../../api/client';
import type {
  AgencyMyContact,
  AgencyMyContactsSummary,
} from '@magick-agency/contracts/api/agency/assignment';

/**
 * My contacts at the station: the summary counts, search and bucket filter,
 * keyset "Load more", "Retry not reached (N)" (all, or the ticked rows), and the
 * per-row Call — including the calling-hours note and every refusal in words.
 */

const mocks = vi.hoisted(() => ({
  useTenant: vi.fn(),
  getMyContactsSummary: vi.fn(),
  listMyContacts: vi.fn(),
  retryMyContacts: vi.fn(),
  callMyContact: vi.fn(),
  readOnly: false,
}));

vi.mock('../../contexts/TenantContext', () => ({ useTenant: mocks.useTenant }));
vi.mock('../../contexts/TenantAccessContext', () => ({
  useTenantAccess: () => ({ view: null, readOnly: mocks.readOnly, applyStationAccess: () => {} }),
}));
vi.mock('../../api/agencyAssignment', () => ({
  getMyContactsSummary: mocks.getMyContactsSummary,
  listMyContacts: mocks.listMyContacts,
}));
vi.mock('../../api/agencyMyContacts', () => ({
  retryMyContacts: mocks.retryMyContacts,
  callMyContact: mocks.callMyContact,
}));

import { MyContactsPanel, myContactsLockReason } from '../../components/agency/MyContactsPanel';
import { MY_CONTACTS_SEARCH_COPY } from '../../utils/agencyMyContactsCopy';

const NOW = Date.parse('2026-11-03T10:00:00.000Z');

const DUE: AgencyMyContact = {
  id: 'c-due', campaign_id: 'camp-1', phone_e164: '+919800000001', bucket: 'pending', state: 'pending',
  attempt_count: 0, last_outcome: null, last_disposition: null,
  next_attempt_at: '2026-11-03T09:00:00.000Z', last_attempt_at: null,
  hero: [{ name: 'Name', value: 'Ravi Kumar' }, { name: 'Loan', value: 'LN-42' }],
  retry: { eligible: false, blocked: 'not_retryable', rounds_used: 0, available_at: null },
  override: null,
};
const MISSED: AgencyMyContact = {
  ...DUE, id: 'c-missed', phone_e164: '+919800000002', bucket: 'not_reached', state: 'exhausted',
  attempt_count: 3, last_outcome: 'no_answer', hero: [],
  retry: { eligible: true, blocked: null, rounds_used: 0, available_at: null },
};
const LATE_HOURS: AgencyMyContact = {
  ...DUE, id: 'c-hours', phone_e164: '+919800000003', hero: [],
  override: { disposition: 'ptp', extra_attempts: 0, retry_delay: false, calling_hours: true, granted_at: '' },
};

const SUMMARY: AgencyMyContactsSummary = {
  campaign_id: 'camp-1', assignment_mode: 'strict', total: 30,
  counts: { pending: 10, callback: 4, not_reached: 8, in_progress: 0, reached: 5, exhausted: 2, suppressed: 1 },
  due_now: 0,
  queue: { due: false, reason: 'callbacks_later', next_due_at: '2026-11-03T15:00:00.000Z' },
  unassigned_open: 0,
  caller_id: null,
  retry: { allowed: true, rounds: 2, cooldown_minutes: 30, eligible: 8 },
};

const onClose = vi.fn();
const onCalled = vi.fn();

function renderPanel(over: Partial<Parameters<typeof MyContactsPanel>[0]> = {}) {
  return render(
    <MyContactsPanel
      campaignId="camp-1"
      campaignName="Collections"
      assignmentMode="strict"
      sessionId="sess-1"
      agentState="available"
      dialing
      queue={SUMMARY.queue}
      onClose={onClose}
      onCalled={onCalled}
      now={() => NOW}
      {...over}
    />,
    // "See calls" is a router link (CL65): the panel renders inside the station's router.
    { wrapper: ({ children }: { children: ReactNode }) => <MemoryRouter>{children}</MemoryRouter> },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.readOnly = false;
  mocks.useTenant.mockReturnValue({ tenantId: 'tenant-1', accountId: 'account-1', role: 'agent' });
  mocks.getMyContactsSummary.mockResolvedValue(SUMMARY);
  mocks.listMyContacts.mockResolvedValue({ rows: [DUE, MISSED, LATE_HOURS], next_cursor: 'cur-2', limit: 25 });
  mocks.retryMyContacts.mockResolvedValue({ reopened: 8, skipped: [], skipped_total: 0 });
  mocks.callMyContact.mockResolvedValue({
    attempt_id: 'att-1', contact_id: 'c-due', override_applied: [], retry_round_spent: false,
  });
});

afterEach(() => cleanup());

describe('the number, as the station shows it (AS9)', () => {
  it('in full by default, formatted as the station formats it', async () => {
    renderPanel();
    await screen.findByTestId('my-row-c-due');
    expect(screen.getByTestId('my-phone-c-due').textContent).toBe('+91 98000 00001');
  });

  it('masked from the rows when their campaign masks it (the server\'s phone_display): the rows, the retry ticks and the calling-hours note', async () => {
    // FALSIFIED: with the panel ignoring the row's `phone_display`, the numbers show in full and this reds.
    mocks.listMyContacts.mockResolvedValue({
      rows: [DUE, MISSED, LATE_HOURS].map((r) => ({ ...r, phone_display: 'masked' as const })), next_cursor: 'cur-2', limit: 25,
    });
    renderPanel({ queue: { due: false, reason: 'outside_calling_hours', next_due_at: null } });
    await screen.findByTestId('my-row-c-due');
    expect(screen.getByTestId('my-phone-c-due').textContent).toBe('98••• ••001');
    expect(screen.getByLabelText('Include 98••• ••002 in the retry')).toBeTruthy();
    fireEvent.click(screen.getByTestId('my-call-c-hours'));
    expect(screen.getByTestId('my-note-prompt').textContent).toContain('Why call 98••• ••003 now?');
    expect(screen.getByTestId('my-contacts').textContent).not.toMatch(/9800000/);
  });
});

describe('the list and the counts', () => {
  it('shows the summary counts, the next callback time, and each contact with its hero fields', async () => {
    renderPanel();
    await screen.findByTestId('my-row-c-due');
    expect(within(screen.getByTestId('my-count-not_reached')).getByText('8')).toBeTruthy();
    expect(within(screen.getByTestId('my-count-suppressed')).getByText('Don’t call again')).toBeTruthy();
    expect(screen.getByTestId('my-count-callback').textContent).toContain('next ');
    expect(screen.getByTestId('my-row-c-due').textContent).toContain('Ravi Kumar · LN-42');
    expect(screen.getByTestId('my-override-c-hours').textContent).toBe('Override: may call outside hours');
  });

  it('searches by phone and text, filters by bucket, and loads more by cursor', async () => {
    renderPanel();
    await screen.findByTestId('my-row-c-due');
    fireEvent.change(screen.getByLabelText('Phone'), { target: { value: ' 9800 ' } });
    fireEvent.change(screen.getByLabelText('Name or details'), { target: { value: 'Ravi' } });
    fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'callback' } });
    fireEvent.click(screen.getByRole('button', { name: /Search/ }));
    await waitFor(() => expect(mocks.listMyContacts).toHaveBeenLastCalledWith({
      campaign_id: 'camp-1', bucket: ['callback'], phone: '9800', q: 'Ravi', limit: 25,
    }, 'tenant-1', 'account-1'));

    // A count is a one-click filter too.
    fireEvent.click(screen.getByTestId('my-count-reached'));
    await waitFor(() => expect(mocks.listMyContacts.mock.lastCall![0]).toMatchObject({ bucket: ['reached'] }));

    await screen.findByRole('button', { name: 'Load more' });
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(mocks.listMyContacts.mock.lastCall![0]).toMatchObject({ cursor: 'cur-2' }));
  });

  it('says which number the agent’s calls go from when they have a dedicated caller ID', async () => {
    mocks.getMyContactsSummary.mockResolvedValue({ ...SUMMARY, caller_id: '+912200000001' });
    renderPanel();
    expect((await screen.findByTestId('my-caller-id')).textContent)
      .toBe('Calls to your customers on this work go from +91 22000 00001.');
  });

  it('says nothing about a caller ID on the shared rotation', async () => {
    renderPanel();
    await screen.findByTestId('my-row-c-due');
    expect(screen.queryByTestId('my-caller-id')).toBeNull();
  });

  it('a search reads the list only: the counts do not depend on it', async () => {
    renderPanel();
    await screen.findByTestId('my-row-c-due');
    expect(mocks.getMyContactsSummary).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('my-count-reached'));
    await waitFor(() => expect(mocks.listMyContacts).toHaveBeenCalledTimes(2));
    await screen.findByTestId('my-row-c-due');
    expect(mocks.getMyContactsSummary).toHaveBeenCalledTimes(1);
    expect(within(screen.getByTestId('my-count-not_reached')).getByText('8')).toBeTruthy();
  });

  it('a summary read that failed is read again with the next search', async () => {
    mocks.getMyContactsSummary.mockRejectedValueOnce(new ApiError(503, { code: 'x', message: 'x' }));
    renderPanel();
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /Search/ }));
    await screen.findByTestId('my-row-c-due');
    expect(mocks.getMyContactsSummary).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says a refusal of the read in words', async () => {
    mocks.getMyContactsSummary.mockRejectedValue(new ApiError(403, { code: 'not_staffed', message: 'x' }));
    renderPanel();
    expect(await screen.findByText('You are no longer on this work. Ask your supervisor to add you back.')).toBeTruthy();
  });
});

describe('Retry not reached', () => {
  it('is offered with its count when nothing is due, and asks before reopening', async () => {
    renderPanel();
    const retry = await screen.findByTestId('my-retry');
    expect(retry.textContent).toContain('Retry not reached (8)');
    fireEvent.click(retry);
    expect(screen.getByTestId('my-retry-confirm').textContent).toContain('Put 8 contacts you didn’t reach back in your queue?');
    fireEvent.click(screen.getByTestId('my-retry-confirm-yes'));
    await waitFor(() => expect(mocks.retryMyContacts).toHaveBeenCalledWith(
      { campaign_id: 'camp-1', all: true }, 'tenant-1', 'account-1',
    ));
    expect((await screen.findByTestId('my-notice')).textContent).toContain('8 contacts back in your queue');
    // The counts are read again with the list after a retry.
    await waitFor(() => expect(mocks.getMyContactsSummary).toHaveBeenCalledTimes(2));
    expect(mocks.listMyContacts).toHaveBeenCalledTimes(2);
  });

  it('retries only the ticked rows when some are ticked (eligible rows only)', async () => {
    renderPanel();
    await screen.findByTestId('my-row-c-missed');
    expect((screen.getByLabelText('Include +91 98000 00001 in the retry') as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('Include +91 98000 00002 in the retry'));
    expect(screen.getByTestId('my-retry').textContent).toContain('Retry selected (1)');
    fireEvent.click(screen.getByTestId('my-retry'));
    fireEvent.click(screen.getByTestId('my-retry-confirm-yes'));
    await waitFor(() => expect(mocks.retryMyContacts).toHaveBeenCalledWith(
      { campaign_id: 'camp-1', contact_ids: ['c-missed'] }, 'tenant-1', 'account-1',
    ));
  });

  it('is not offered while something is due, and neither are the row checkboxes', async () => {
    mocks.getMyContactsSummary.mockResolvedValue({ ...SUMMARY, due_now: 2 });
    renderPanel();
    await screen.findByTestId('my-row-c-due');
    expect(screen.queryByTestId('my-retry')).toBeNull();
    expect(screen.queryByLabelText('Include +91 98000 00002 in the retry')).toBeNull();
  });

  it('words a refusal', async () => {
    mocks.retryMyContacts.mockRejectedValue(new ApiError(403, { code: 'agent_retry_disabled', message: 'x' }));
    renderPanel();
    fireEvent.click(await screen.findByTestId('my-retry'));
    fireEvent.click(screen.getByTestId('my-retry-confirm-yes'));
    expect((await screen.findByText('This work does not let you call your customers again yourself.'))).toBeTruthy();
  });
});

describe('Call', () => {
  it('dials a due contact from the station session and hands over to the station', async () => {
    renderPanel();
    fireEvent.click(await screen.findByTestId('my-call-c-due'));
    await waitFor(() => expect(mocks.callMyContact).toHaveBeenCalledWith(
      'c-due', { campaign_id: 'camp-1', session_id: 'sess-1' }, 'tenant-1', 'account-1',
    ));
    await waitFor(() => expect(onCalled).toHaveBeenCalledWith(DUE));
  });

  it('is disabled with the reason when the agent is not available', async () => {
    renderPanel({ agentState: 'break' });
    const call = await screen.findByTestId('my-call-c-due') as HTMLButtonElement;
    expect(call.disabled).toBe(true);
    const reason = document.getElementById(call.getAttribute('aria-describedby')!);
    expect(reason?.textContent).toBe('Start calls first, then call a customer.');
  });

  it('asks for a 10–500 character note when the window is closed and the contact may be called outside it', async () => {
    renderPanel({ queue: { due: false, reason: 'outside_calling_hours', next_due_at: null } });
    fireEvent.click(await screen.findByTestId('my-call-c-hours'));
    const prompt = screen.getByTestId('my-note-prompt');
    expect(mocks.callMyContact).not.toHaveBeenCalled();
    const send = within(prompt).getByTestId('my-note-call') as HTMLButtonElement;
    fireEvent.change(within(prompt).getByTestId('my-note'), { target: { value: 'too short' } });
    expect(send.disabled).toBe(true);
    fireEvent.change(within(prompt).getByTestId('my-note'), { target: { value: '  Customer asked for an evening call  ' } });
    expect(send.disabled).toBe(false);
    fireEvent.click(send);
    await waitFor(() => expect(mocks.callMyContact).toHaveBeenCalledWith('c-hours', {
      campaign_id: 'camp-1', session_id: 'sess-1', override_note: 'Customer asked for an evening call',
    }, 'tenant-1', 'account-1'));
  });

  // What the server sends (`my-contact-call.ts`, the `defer` arm): a contact holding an
  // unspent calling-hours override, called with no note, is `400 override_note_invalid`.
  const NOTE_NEEDED = () => new ApiError(400, {
    code: 'override_note_invalid', message: 'Add a note', details: { min: 10, max: 500 },
  });

  it('turns a no-note override_note_invalid refusal into the note prompt, then calls with the note', async () => {
    mocks.callMyContact.mockRejectedValueOnce(NOTE_NEEDED());
    renderPanel({ queue: null });
    fireEvent.click(await screen.findByTestId('my-call-c-hours'));
    const prompt = await screen.findByTestId('my-note-prompt');
    expect(prompt.textContent).toContain('It is outside calling hours for this work. You may still call this customer');
    expect(prompt.textContent).toContain('Why call +91 98000 00003 now?');
    expect(screen.getByTestId('my-notice').textContent).toBe('');
    fireEvent.change(within(prompt).getByTestId('my-note'), { target: { value: 'Customer asked for an evening call' } });
    fireEvent.click(within(prompt).getByTestId('my-note-call'));
    await waitFor(() => expect(mocks.callMyContact).toHaveBeenLastCalledWith('c-hours', {
      campaign_id: 'camp-1', session_id: 'sess-1', override_note: 'Customer asked for an evening call',
    }, 'tenant-1', 'account-1'));
    await waitFor(() => expect(onCalled).toHaveBeenCalledWith(LATE_HOURS));
  });

  it('keeps a refusal of a call made WITH a note inside the prompt, as its inline error', async () => {
    mocks.callMyContact.mockRejectedValueOnce(NOTE_NEEDED()).mockRejectedValueOnce(NOTE_NEEDED());
    renderPanel({ queue: null });
    fireEvent.click(await screen.findByTestId('my-call-c-hours'));
    const prompt = await screen.findByTestId('my-note-prompt');
    fireEvent.change(within(prompt).getByTestId('my-note'), { target: { value: 'Customer asked for an evening call' } });
    fireEvent.click(within(prompt).getByTestId('my-note-call'));
    await waitFor(() => expect(screen.getByTestId('my-note-prompt').textContent)
      .toContain('The note needs 10 to 500 characters.'));
    expect(screen.getByTestId('my-notice').textContent).toBe('');
  });

  it('says outside_calling_hours (no override held) as a refusal, without a note prompt', async () => {
    mocks.callMyContact.mockRejectedValueOnce(new ApiError(409, {
      code: 'outside_calling_hours', message: 'closed', details: { next_open_at: '2026-11-04T03:30:00.000Z' },
    }));
    renderPanel({ queue: null });
    fireEvent.click(await screen.findByTestId('my-call-c-due'));
    expect((await screen.findByTestId('my-notice')).textContent)
      .toContain('It is outside calling hours for this work. It opens again');
    expect(screen.queryByTestId('my-note-prompt')).toBeNull();
  });

  it('while the note prompt is open, every other row’s Call is disabled with the reason', async () => {
    mocks.callMyContact.mockRejectedValueOnce(NOTE_NEEDED());
    renderPanel({ queue: null });
    fireEvent.click(await screen.findByTestId('my-call-c-hours'));
    await screen.findByTestId('my-note-prompt');
    const other = screen.getByTestId('my-call-c-due') as HTMLButtonElement;
    expect(other.disabled).toBe(true);
    expect(document.getElementById(other.getAttribute('aria-describedby')!)?.textContent)
      .toBe('Finish or cancel the note above first.');
    // The prompt still names the first contact, and its call dials that one.
    expect(screen.getByTestId('my-note-prompt').textContent).toContain('+91 98000 00003');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect((screen.getByTestId('my-call-c-due') as HTMLButtonElement).disabled).toBe(false);
  });

  it('says every other refusal in words', async () => {
    mocks.callMyContact.mockRejectedValueOnce(new ApiError(409, { code: 'dnc_listed', message: 'x' }));
    renderPanel();
    fireEvent.click(await screen.findByTestId('my-call-c-due'));
    expect((await screen.findByTestId('my-notice')).textContent)
      .toBe('We must not call this number.');
    expect(onCalled).not.toHaveBeenCalled();
  });
});

describe('Escape', () => {
  it('closes the panel, but not while a call is being placed', async () => {
    let settle: (value: unknown) => void = () => {};
    mocks.callMyContact.mockReturnValueOnce(new Promise((resolve) => { settle = resolve; }));
    renderPanel();
    fireEvent.click(await screen.findByTestId('my-call-c-due'));
    await waitFor(() => expect(mocks.callMyContact).toHaveBeenCalled());
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();

    settle({ attempt_id: 'att-1', contact_id: 'c-due', override_applied: [], retry_round_spent: false });
    await waitFor(() => expect(onCalled).toHaveBeenCalled());
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });
});

describe('the header lock', () => {
  it('is refused, with the reason, while a call is reserved, live or in wrap-up', () => {
    expect(myContactsLockReason('reserved', true)).toBe('Finish this call first.');
    expect(myContactsLockReason('on_call', true)).toBe('Finish this call first.');
    expect(myContactsLockReason('wrapup', true)).toBe('Save what happened first.');
    expect(myContactsLockReason('available', false)).toBe('Your screen is not connected.');
    expect(myContactsLockReason('available', true)).toBeNull();
    expect(myContactsLockReason('break', true)).toBeNull();
  });
});

describe('while the account is on hold (TA4, TA39)', () => {
  const HINT = 'Not available while on hold';
  const button = (id: string) => screen.getByTestId(id) as HTMLButtonElement;
  const heldOff = (id: string) => {
    expect(button(id).disabled, id).toBe(true);
    expect(button(id).getAttribute('title'), id).toBe(HINT);
  };

  it('keeps Call and Retry in place, disabled, with the reason, and sends nothing', async () => {
    mocks.readOnly = true;
    renderPanel();
    await screen.findByTestId('my-row-c-due');
    heldOff('my-call-c-due');
    heldOff('my-retry');
    fireEvent.click(button('my-call-c-due'));
    fireEvent.click(button('my-retry'));
    expect(mocks.callMyContact).not.toHaveBeenCalled();
    expect(screen.queryByTestId('my-retry-confirm')).toBeNull();
  });

  it('turns off the Retry confirm and "Call with this note" when the hold starts with either open', async () => {
    const outside = { due: false, reason: 'outside_calling_hours', next_due_at: null } as const;
    const view = renderPanel({ queue: outside });
    await screen.findByTestId('my-row-c-due');
    fireEvent.click(button('my-retry'));
    fireEvent.click(button('my-call-c-hours'));
    fireEvent.change(screen.getByTestId('my-note'), { target: { value: 'Customer asked for an evening call.' } });
    expect(button('my-retry-confirm-yes').disabled).toBe(false);
    expect(button('my-note-call').disabled).toBe(false);

    mocks.readOnly = true;
    view.rerender(
      <MyContactsPanel
        campaignId="camp-1"
        campaignName="Collections"
        assignmentMode="strict"
        sessionId="sess-1"
        agentState="available"
        dialing
        queue={outside}
        onClose={onClose}
        onCalled={onCalled}
        now={() => NOW}
      />,
    );
    heldOff('my-retry-confirm-yes');
    heldOff('my-note-call');
    fireEvent.click(button('my-retry-confirm-yes'));
    fireEvent.click(button('my-note-call'));
    expect(mocks.retryMyContacts).not.toHaveBeenCalled();
    expect(mocks.callMyContact).not.toHaveBeenCalled();
  });

  it('with the account active, no control carries the hold’s reason', async () => {
    renderPanel();
    await screen.findByTestId('my-row-c-due');
    expect(button('my-call-c-due').getAttribute('title')).toBeNull();
    expect(button('my-retry').getAttribute('title')).toBeNull();
  });
});

describe('the outcome filter (What agents can see, AV8)', () => {
  it('is not offered when the campaign does not offer it', async () => {
    renderPanel();
    await screen.findByTestId('my-row-c-due');
    expect(screen.queryByTestId('my-outcome-filter')).toBeNull();
  });

  it('lists only the allowed outcomes with their counts, and searches by the one chosen', async () => {
    mocks.getMyContactsSummary.mockResolvedValue({
      ...SUMMARY,
      outcome_filter: { outcomes: [{ code: 'ptp', label: 'Will pay', count: 4 }, { code: 'rtp', label: 'Refused', count: 1 }] },
    });
    renderPanel();
    const select = (await screen.findByTestId('my-outcome-filter')) as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(['Every outcome', 'Will pay (4)', 'Refused (1)']);
    fireEvent.change(select, { target: { value: 'ptp' } });
    fireEvent.click(screen.getByRole('button', { name: /search/i }));
    await waitFor(() => expect(mocks.listMyContacts).toHaveBeenLastCalledWith(
      expect.objectContaining({ last_disposition: ['ptp'] }), 'tenant-1', 'account-1',
    ));
  });

  it('a number the server sent masked is shown as it came', async () => {
    mocks.listMyContacts.mockResolvedValue({ rows: [{ ...DUE, phone_e164: '98••• ••001', phone_display: 'masked' }], next_cursor: null, limit: 25 });
    renderPanel();
    await screen.findByTestId('my-row-c-due');
    expect(screen.getByTestId('my-phone-c-due').textContent).toBe('98••• ••001');
  });
});

describe('searching a hidden number (What agents can see, AV14)', () => {
  it('asks for the whole number where numbers are hidden, and does not search by part of one', async () => {
    mocks.listMyContacts.mockResolvedValue({ rows: [{ ...DUE, phone_e164: '98••• ••001', phone_display: 'masked' }], next_cursor: null, limit: 25 });
    renderPanel();
    await screen.findByTestId('my-row-c-due');
    const field = screen.getByTestId('my-phone-search') as HTMLInputElement;
    expect(field.placeholder).toBe('Whole number, with +');
    const calls = mocks.listMyContacts.mock.calls.length;
    fireEvent.change(field, { target: { value: '43210' } });
    fireEvent.click(screen.getByRole('button', { name: /search/i }));
    expect(screen.getByTestId('my-notice').textContent).toContain('Search by the whole number');
    expect(mocks.listMyContacts.mock.calls.length).toBe(calls);
    fireEvent.change(field, { target: { value: '+919800000001' } });
    fireEvent.click(screen.getByRole('button', { name: /search/i }));
    await waitFor(() => expect(mocks.listMyContacts).toHaveBeenLastCalledWith(
      expect.objectContaining({ phone: '+919800000001' }), 'tenant-1', 'account-1',
    ));
  });
});

describe('What agents can see, after the review (AV3, AV8, AV14)', () => {
  const OFFERED = { outcomes: [{ code: 'ptp', label: 'Will pay', count: 4 }] };

  it('knows numbers are hidden from the summary, with no rows on the page, and asks for no digits in a word search', async () => {
    mocks.getMyContactsSummary.mockResolvedValue({ ...SUMMARY, phone_display: 'masked' });
    mocks.listMyContacts.mockResolvedValue({ rows: [], next_cursor: null, limit: 25 });
    renderPanel();
    await waitFor(() => expect((screen.getByTestId('my-phone-search') as HTMLInputElement).placeholder).toBe('Whole number, with +'));
    const calls = mocks.listMyContacts.mock.calls.length;
    fireEvent.change(screen.getByTestId('my-phone-search'), { target: { value: '43210' } });
    fireEvent.click(screen.getByRole('button', { name: /search/i }));
    expect(screen.getByTestId('my-notice').textContent).toContain('Search by the whole number');
    fireEvent.change(screen.getByTestId('my-phone-search'), { target: { value: '' } });
    fireEvent.change(screen.getByTestId('my-text-search'), { target: { value: 'LN-42' } });
    fireEvent.click(screen.getByRole('button', { name: /search/i }));
    expect(screen.getByTestId('my-notice').textContent).toContain('without digits');
    expect(mocks.listMyContacts.mock.calls.length).toBe(calls);
    fireEvent.change(screen.getByTestId('my-text-search'), { target: { value: 'Asha' } });
    fireEvent.click(screen.getByRole('button', { name: /search/i }));
    await waitFor(() => expect(mocks.listMyContacts).toHaveBeenLastCalledWith(expect.objectContaining({ q: 'Asha' }), 'tenant-1', 'account-1'));
  });

  it('a campaign that shows numbers takes digits in a word search', async () => {
    mocks.getMyContactsSummary.mockResolvedValue({ ...SUMMARY, phone_display: 'full' });
    renderPanel();
    await screen.findByTestId('my-row-c-due');
    fireEvent.change(screen.getByTestId('my-text-search'), { target: { value: 'LN-42' } });
    fireEvent.click(screen.getByRole('button', { name: /search/i }));
    await waitFor(() => expect(mocks.listMyContacts).toHaveBeenLastCalledWith(expect.objectContaining({ q: 'LN-42' }), 'tenant-1', 'account-1'));
  });

  it('clears an outcome no longer offered when the summary is read again, and never sends it', async () => {
    mocks.getMyContactsSummary.mockResolvedValueOnce({ ...SUMMARY, outcome_filter: OFFERED });
    renderPanel();
    const select = (await screen.findByTestId('my-outcome-filter')) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'ptp' } });
    fireEvent.click(screen.getByRole('button', { name: /search/i }));
    await waitFor(() => expect(mocks.listMyContacts).toHaveBeenLastCalledWith(expect.objectContaining({ last_disposition: ['ptp'] }), 'tenant-1', 'account-1'));
    // The supervisor turns the filter off; the server refuses the outcome; the summary is read again.
    mocks.getMyContactsSummary.mockResolvedValue({ ...SUMMARY, outcome_filter: null });
    mocks.listMyContacts.mockRejectedValueOnce(new ApiError(400, {
      error: 'Validation Error', details: { formErrors: [], fieldErrors: { last_disposition: ['Your supervisor has not turned on the outcome filter for this campaign.'] } },
    }));
    fireEvent.click(screen.getByRole('button', { name: /search/i }));
    expect(await screen.findByText(/changed the outcome filter, so every outcome is shown/)).toBeTruthy();
    await waitFor(() => expect(screen.queryByTestId('my-outcome-filter')).toBeNull());
    await waitFor(() => expect(mocks.listMyContacts.mock.calls.at(-1)![0]).not.toHaveProperty('last_disposition'));
  });

  it('a masked-search refusal from the server is said in plain words', async () => {
    mocks.listMyContacts.mockRejectedValueOnce(new ApiError(400, {
      error: 'Validation Error', details: { formErrors: [], fieldErrors: { q: ['Numbers are hidden from agents here, so search by name or other words, without digits.'] } },
    }));
    renderPanel();
    expect(await screen.findByText(MY_CONTACTS_SEARCH_COPY.maskedDigits)).toBeTruthy();
  });
});

describe('See calls (CL65)', () => {
  it('each row opens that customer\'s calls on My calls in a new tab, by id, never by number', async () => {
    renderPanel();
    await screen.findByTestId('my-row-c-due');
    const link = screen.getByTestId('my-see-calls-c-due') as HTMLAnchorElement;
    expect(link.textContent).toBe('See calls');
    expect(link.getAttribute('href')).toBe('/dialer/attempts?contact_id=c-due&campaign_id=camp-1&from_list=my_customers');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(link.getAttribute('href')).not.toContain('9800000001');
    // Said where a phone shows it: no tooltip, a line under the title.
    expect(link.getAttribute('title')).toBeNull();
    expect(screen.getByTestId('my-see-calls-note').textContent).toBe('See calls opens a customer’s calls in a new tab. Your station stays open here.');
    // Named by the customer's name among the row's facts, and by the number where there is none.
    expect(link.getAttribute('aria-label')).toBe('See calls with Ravi Kumar (opens in a new tab)');
    expect(screen.getByTestId('my-see-calls-c-missed').getAttribute('aria-label')).toBe('See calls with +91 98000 00002 (opens in a new tab)');
  });
});
