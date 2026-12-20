import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, act, fireEvent, cleanup, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

/**
 * Settings → Calls (`docs/call-log.md` §5): the account's switch "Every call must belong to a
 * campaign", in the proposal's words. What it needs is listed beside it; an inbound number with no
 * campaign for unknown callers keeps the switch off (here and on the server); agents on no running
 * campaign are told for information. Switching on asks first.
 */

const mocks = vi.hoisted(() => ({
  role: 'account_admin' as string,
  flags: { agency_inbound_enabled: true } as Record<string, boolean>,
  getCallSettings: vi.fn(),
  putCallSettings: vi.fn(),
  putCallingWindow: vi.fn(),
  showToast: vi.fn(),
}));

vi.mock('../../contexts/TenantContext', () => ({
  useTenant: () => ({ tenantId: 't-1', accountId: 'a-1', role: mocks.role }),
}));
vi.mock('../../hooks/useFeatureFlagEnabled', () => ({ useFeatureFlagEnabled: (flag: string) => mocks.flags[flag] === true }));
vi.mock('../../pages/settings/useSettingsNav', () => ({
  useSettingsNav: () => ({ groups: [], names: { accountName: 'Acme Collections', tenantName: 'Acme' }, gate: {} }),
}));
vi.mock('../../components/common/PageDescription', () => ({ PageDescription: () => null }));
vi.mock('@magick-agency/web-ui/contexts/ToastContext', () => ({
  useToast: () => ({ showToast: mocks.showToast, showErrorToast: vi.fn() }),
}));
vi.mock('../../api/callSettings', () => ({
  getCallSettings: mocks.getCallSettings,
  putCallSettings: mocks.putCallSettings,
  putCallingWindow: mocks.putCallingWindow,
}));

import CallsSettingsPage from '../../pages/settings/CallsSettingsPage';
import type { AgencyCallSettingsResponse } from '../../types/call-settings';

const ANY_TIME_WINDOW = { start: '00:00', end: '24:00', days: [1, 2, 3, 4, 5, 6, 7], timezone: 'Asia/Kolkata' };
const OFF: AgencyCallSettingsResponse = {
  settings: { require_campaign: false, require_campaign_since: null, updated_at: null, calling_window: ANY_TIME_WINDOW },
  readiness: { routes_missing_default: [], agents_without_campaign: [], agents_without_campaign_total: 0, unfiled_calls: 0 },
  calling_ceiling: { start: '08:00', end: '19:00' },
};
const ON: AgencyCallSettingsResponse = {
  ...OFF,
  settings: {
    require_campaign: true, require_campaign_since: '2026-11-22T09:30:00.000Z', updated_at: '2026-11-22T09:30:00.000Z',
    calling_window: ANY_TIME_WINDOW,
  },
};
const BLOCKED: AgencyCallSettingsResponse = {
  ...OFF,
  readiness: {
    routes_missing_default: [{ route_id: 'r-sales', name: 'Sales line' }, { route_id: 'r-support', name: 'Support line' }],
    agents_without_campaign: [
      { user_id: 'u-1', name: 'Arjun Mehta' }, { user_id: 'u-2', name: 'Rohit Bansal' },
      { user_id: 'u-3', name: 'Neha Gupta' }, { user_id: 'u-4', name: 'Sameer Khan' },
    ],
    agents_without_campaign_total: 4,
    unfiled_calls: 41,
  },
};

async function renderPage(data: AgencyCallSettingsResponse = OFF) {
  mocks.getCallSettings.mockResolvedValue(data);
  render(
    <MemoryRouter>
      <CallsSettingsPage />
    </MemoryRouter>,
  );
  await act(async () => {});
}

const theSwitch = () => screen.getByTestId('calls-require-switch') as HTMLButtonElement;

beforeEach(() => {
  mocks.role = 'account_admin';
  mocks.flags = { agency_inbound_enabled: true };
  mocks.getCallSettings.mockReset();
  mocks.putCallSettings.mockReset();
  mocks.putCallingWindow.mockReset();
  mocks.showToast.mockReset();
});
afterEach(cleanup);

describe('Settings → Calls', () => {
  it('says what the switch does, in the proposal’s words, and that it is off', async () => {
    await renderPage();
    expect(screen.getByRole('heading', { level: 1, name: 'Calls' })).toBeTruthy();
    expect(screen.getByRole('heading', { level: 2, name: 'Every call must belong to a campaign' })).toBeTruthy();
    expect(document.body.textContent).toContain(
      'When this is on, agents cannot dial from the soft phone without choosing a campaign, and every customer who rings is filed under a campaign. '
      + 'Calls made before you switch it on are not changed.',
    );
    expect(screen.getByTestId('calls-require-state').textContent).toBe('Off: calls can be made and saved without a campaign.');
    expect(theSwitch().getAttribute('role')).toBe('switch');
    expect(theSwitch().getAttribute('aria-checked')).toBe('false');
    expect(screen.getByTestId('calls-check-softphone').textContent).toContain('Soft phone: agents will be asked to choose a campaign.');
    expect(screen.getByTestId('calls-check-inbound').getAttribute('data-kind')).toBe('ready');
    expect(screen.queryByTestId('calls-check-agents')).toBeNull();
    expect(screen.getByTestId('calls-unfiled-count').textContent).toBe('In the last 30 days, every call was filed under a campaign.');
    expect(screen.queryByTestId('calls-unfiled-link')).toBeNull();
    expect(mocks.getCallSettings).toHaveBeenCalledWith('t-1', 'a-1');
  });

  it('switching on asks first, naming the account; Cancel changes nothing; Switch on saves and says so', async () => {
    mocks.putCallSettings.mockResolvedValue({ ok: true, value: ON });
    await renderPage();
    expect(screen.queryByTestId('calls-confirm')).toBeNull();
    fireEvent.click(theSwitch());
    const confirm = screen.getByTestId('calls-confirm');
    expect(confirm.textContent).toContain('Switch on for Acme Collections?');
    expect(confirm.textContent).toContain('From now, no call can be made or saved without a campaign.');
    expect(mocks.putCallSettings).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('calls-confirm-cancel'));
    expect(screen.queryByTestId('calls-confirm')).toBeNull();
    expect(mocks.putCallSettings).not.toHaveBeenCalled();

    fireEvent.click(theSwitch());
    await act(async () => {
      fireEvent.click(screen.getByTestId('calls-confirm-on'));
    });
    expect(mocks.putCallSettings).toHaveBeenCalledWith(true, 't-1', 'a-1');
    expect(theSwitch().getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('calls-require-state').textContent).toBe('On: every new call needs a campaign.');
    expect(screen.getByTestId('calls-check-softphone').textContent).toContain('agents are asked to choose a campaign before they dial');
    expect(screen.queryByTestId('calls-confirm')).toBeNull();
    expect(mocks.showToast).toHaveBeenCalledWith('Every call must now belong to a campaign.', 'success');
  });

  it('switching off does not ask', async () => {
    mocks.putCallSettings.mockResolvedValue({ ok: true, value: OFF });
    await renderPage(ON);
    expect(theSwitch().textContent).toBe('Switch off');
    await act(async () => {
      fireEvent.click(theSwitch());
    });
    expect(mocks.putCallSettings).toHaveBeenCalledWith(false, 't-1', 'a-1');
    expect(theSwitch().getAttribute('aria-checked')).toBe('false');
  });

  it('an inbound number with no campaign for unknown callers keeps the switch off, names the numbers and links to them', async () => {
    await renderPage(BLOCKED);
    expect(theSwitch().disabled).toBe(true);
    const inbound = screen.getByTestId('calls-check-inbound');
    expect(inbound.getAttribute('data-kind')).toBe('blocked');
    expect(inbound.textContent).toContain('2 inbound numbers have no campaign for unknown callers: Sales line, Support line.');
    expect(within(inbound).getByRole('link', { name: 'Choose a campaign for Sales line' }).getAttribute('href')).toBe('/settings/inbound/r-sales');
    expect(within(inbound).getByRole('link', { name: 'Choose a campaign for Support line' }).getAttribute('href')).toBe('/settings/inbound/r-support');
    expect(screen.getByTestId('calls-choose-campaign').getAttribute('href')).toBe('/settings/inbound/r-sales');
    // The switch points at why it is off.
    expect(theSwitch().getAttribute('aria-describedby')).toBe(inbound.id);
    fireEvent.click(theSwitch());
    expect(screen.queryByTestId('calls-confirm')).toBeNull();
  });

  it('agents on no running campaign are listed for information and do not hold the switch', async () => {
    await renderPage({ ...BLOCKED, readiness: { ...BLOCKED.readiness, routes_missing_default: [] } });
    const agents = screen.getByTestId('calls-check-agents');
    expect(agents.getAttribute('data-kind')).toBe('info');
    expect(agents.textContent).toContain(
      '4 agents are not on any running campaign and will not be able to dial: Arjun Mehta, Rohit Bansal, Neha Gupta, Sameer Khan.',
    );
    expect(theSwitch().disabled).toBe(false);
    expect(screen.getByTestId('calls-unfiled-count').textContent).toBe('In the last 30 days, 41 calls were not filed under a campaign.');
    // The count leads to those calls: All calls, the calls filed under no campaign, the same days.
    const link = screen.getByTestId('calls-unfiled-link');
    expect(link.textContent).toBe('See them in All calls');
    expect(link.getAttribute('href')).toMatch(/^\/agency\/calls\?from=.+&to=.+&campaign_id=none$/);
  });

  it('more agents than are named: "and N more"; one agent and one number read in the singular', async () => {
    await renderPage({
      ...BLOCKED,
      readiness: {
        routes_missing_default: [{ route_id: 'r-sales', name: 'Sales line' }],
        agents_without_campaign: [{ user_id: 'u-1', name: 'Arjun Mehta' }, { user_id: 'u-2', name: null }],
        agents_without_campaign_total: 14,
        unfiled_calls: 1,
      },
    });
    expect(screen.getByTestId('calls-check-agents').textContent).toContain(
      '14 agents are not on any running campaign and will not be able to dial: Arjun Mehta, Someone with no name, and 12 more.',
    );
    expect(screen.getByTestId('calls-check-inbound').textContent).toContain('1 inbound number has no campaign for unknown callers: Sales line.');
    expect(screen.getByTestId('calls-unfiled-count').textContent).toBe('In the last 30 days, 1 call was not filed under a campaign.');
  });

  it('a number lost its campaign since the page was read: the server refuses, and the page shows which', async () => {
    mocks.putCallSettings.mockResolvedValue({
      ok: false,
      refusal: { code: 'default_campaign_required', status: 422, message: 'x', routes: [{ route_id: 'r-new', name: 'New line' }] },
    });
    await renderPage();
    fireEvent.click(theSwitch());
    await act(async () => {
      fireEvent.click(screen.getByTestId('calls-confirm-on'));
    });
    expect(screen.queryByTestId('calls-confirm')).toBeNull();
    expect(theSwitch().getAttribute('aria-checked')).toBe('false');
    expect(theSwitch().disabled).toBe(true);
    expect(screen.getByTestId('calls-check-inbound').textContent).toContain('1 inbound number has no campaign for unknown callers: New line.');
    expect(document.body.textContent).toContain('This cannot be switched on yet. Choose a campaign for unknown callers on each inbound number first.');
    expect(mocks.showToast).not.toHaveBeenCalled();
  });

  it('without the right to edit inbound routes, or with inbound off, the numbers are named but not linked', async () => {
    mocks.flags = { agency_inbound_enabled: false };
    await renderPage(BLOCKED);
    const inbound = screen.getByTestId('calls-check-inbound');
    expect(inbound.textContent).toContain('Sales line, Support line.');
    expect(within(inbound).queryByRole('link')).toBeNull();
  });

  // CL18: with inbound off the server counts none of the account's inbound numbers, so nothing
  // holds the switch. The page says so, not that every number is ready.
  it('with inbound off for the account, the inbound line says its numbers are not checked, and the switch is free', async () => {
    mocks.flags = { agency_inbound_enabled: false };
    await renderPage();
    const inbound = screen.getByTestId('calls-check-inbound');
    expect(inbound.getAttribute('data-kind')).toBe('info');
    expect(inbound.textContent).toContain('Inbound: inbound calls are not switched on for this account, so its inbound numbers are not checked.');
    expect(theSwitch().disabled).toBe(false);
  });

  it('is an account admin’s: anyone below reads nothing and nothing is asked of the server', async () => {
    mocks.role = 'operator';
    await renderPage();
    expect(document.body.textContent).toContain('Only an account admin can see and change the call settings.');
    expect(screen.queryByTestId('calls-require-switch')).toBeNull();
    expect(mocks.getCallSettings).not.toHaveBeenCalled();
  });

  it('a read that fails offers to try again', async () => {
    mocks.getCallSettings.mockRejectedValue(new Error('boom'));
    render(<MemoryRouter><CallsSettingsPage /></MemoryRouter>);
    await act(async () => {});
    expect(screen.queryByTestId('calls-require-switch')).toBeNull();
    mocks.getCallSettings.mockResolvedValue(OFF);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /try again|retry/i }));
    });
    expect(screen.getByTestId('calls-require-switch')).toBeTruthy();
  });
});

describe('Settings → Calls: calling hours for calls with no campaign (SEC19c)', () => {
  const section = () => screen.getByTestId('calls-window');
  const save = () => screen.getByTestId('calls-window-save') as HTMLButtonElement;

  it('names the organisation’s calling hours and starts on “Any time”, with nothing to save', async () => {
    await renderPage();
    expect(within(section()).getByRole('heading', { level: 2, name: 'Calling hours for calls with no campaign' })).toBeTruthy();
    expect(screen.getByTestId('calls-window-ceiling').textContent).toBe(
      'Your organisation’s calling hours are 8:00 AM to 7:00 PM in the customer’s time. Calls are never made outside them.');
    expect((screen.getByTestId('calls-window-any') as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByTestId('calls-window-start')).toBeNull();
    expect(save().disabled).toBe(true);
  });

  it('own hours start from the organisation’s; hours reaching outside them are saved and said to be unused', async () => {
    const saved = { ...OFF, settings: { ...OFF.settings, calling_window: { ...ANY_TIME_WINDOW, start: '08:00', end: '21:00' } } };
    mocks.putCallingWindow.mockResolvedValue({ ok: true, value: saved });
    await renderPage();
    fireEvent.click(screen.getByTestId('calls-window-own'));
    expect((screen.getByTestId('calls-window-start') as HTMLInputElement).value).toBe('08:00');
    expect((screen.getByTestId('calls-window-end') as HTMLInputElement).value).toBe('19:00');
    expect(screen.queryByTestId('calls-window-clipped')).toBeNull();

    fireEvent.change(screen.getByTestId('calls-window-end'), { target: { value: '21:00' } });
    expect(screen.getByTestId('calls-window-clipped').textContent).toBe(
      'Calls are only made between 8:00 AM to 7:00 PM, so the hours outside that are not used.');
    await act(async () => {
      fireEvent.click(save());
    });
    expect(mocks.putCallingWindow).toHaveBeenCalledWith(
      { start: '08:00', end: '21:00', days: [1, 2, 3, 4, 5, 6, 7], timezone: 'Asia/Kolkata' }, 't-1', 'a-1');
    expect(mocks.showToast).toHaveBeenCalledWith('Calling hours saved.', 'success');
    expect(save().disabled).toBe(true);
  });

  it('hours wholly outside the organisation’s, or no day, are named on the field and not sent', async () => {
    await renderPage();
    fireEvent.click(screen.getByTestId('calls-window-own'));
    fireEvent.change(screen.getByTestId('calls-window-start'), { target: { value: '20:00' } });
    fireEvent.change(screen.getByTestId('calls-window-end'), { target: { value: '23:00' } });
    for (const day of ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']) {
      fireEvent.click(within(screen.getByTestId('calls-window-days')).getByRole('button', { name: day }));
    }
    await act(async () => {
      fireEvent.click(save());
    });
    expect(mocks.putCallingWindow).not.toHaveBeenCalled();
    expect(section().textContent).toContain(
      'These hours are all outside your organisation’s calling hours, 8:00 AM to 7:00 PM in the customer’s time, so no call could be placed. Choose hours that overlap them.');
    expect(section().textContent).toContain('Pick at least one day.');
    expect(screen.getByTestId('calls-window-end').getAttribute('aria-describedby')).toBeTruthy();
  });

  /** A response as the page gets it off the wire: every object fresh, the same values. */
  const fromWire = (value: AgencyCallSettingsResponse): AgencyCallSettingsResponse => JSON.parse(JSON.stringify(value));

  it('hours typed and not yet saved are kept when the switch above is saved, with the same window', async () => {
    mocks.putCallSettings.mockResolvedValue({ ok: true, value: fromWire(OFF) });
    mocks.putCallingWindow.mockResolvedValue({ ok: true, value: OFF });
    await renderPage(fromWire(ON));
    fireEvent.click(screen.getByTestId('calls-window-own'));
    fireEvent.change(screen.getByTestId('calls-window-start'), { target: { value: '10:00' } });
    fireEvent.change(screen.getByTestId('calls-window-end'), { target: { value: '17:00' } });
    fireEvent.click(within(screen.getByTestId('calls-window-days')).getByRole('button', { name: 'Sunday' }));
    fireEvent.change(screen.getByTestId('calls-window-timezone'), { target: { value: 'Asia/Dubai' } });

    // Switching off does not ask; its answer carries the same saved window, freshly read.
    await act(async () => {
      fireEvent.click(theSwitch());
    });
    expect(mocks.putCallSettings).toHaveBeenCalledWith(false, 't-1', 'a-1');
    expect(screen.getByTestId('calls-require-state').getAttribute('data-on')).toBe('false');

    expect((screen.getByTestId('calls-window-own') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('calls-window-start') as HTMLInputElement).value).toBe('10:00');
    expect((screen.getByTestId('calls-window-end') as HTMLInputElement).value).toBe('17:00');
    expect((screen.getByTestId('calls-window-timezone') as HTMLInputElement).value).toBe('Asia/Dubai');
    expect(save().disabled).toBe(false);
    await act(async () => {
      fireEvent.click(save());
    });
    expect(mocks.putCallingWindow).toHaveBeenCalledWith(
      { start: '10:00', end: '17:00', days: [1, 2, 3, 4, 5, 6], timezone: 'Asia/Dubai' }, 't-1', 'a-1');
  });

  it('a saved window that did change (saved from elsewhere) replaces what is shown', async () => {
    const elsewhere = { start: '09:00', end: '18:00', days: [1, 2, 3, 4, 5], timezone: 'Asia/Kolkata' };
    mocks.putCallSettings.mockResolvedValue({ ok: true, value: fromWire({ ...OFF, settings: { ...OFF.settings, calling_window: elsewhere } }) });
    await renderPage(fromWire(ON));
    fireEvent.change(screen.getByTestId('calls-window-timezone'), { target: { value: 'Asia/Dubai' } });
    await act(async () => {
      fireEvent.click(theSwitch());
    });
    expect((screen.getByTestId('calls-window-own') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('calls-window-start') as HTMLInputElement).value).toBe('09:00');
    expect((screen.getByTestId('calls-window-timezone') as HTMLInputElement).value).toBe('Asia/Kolkata');
    expect(save().disabled).toBe(true);
  });

  it('a refusal from the server is shown on its field', async () => {
    mocks.putCallingWindow.mockResolvedValue({ ok: false, fieldErrors: { timezone: 'Use a full time zone name, like Asia/Kolkata.' }, message: 'Validation Error' });
    await renderPage();
    fireEvent.change(screen.getByTestId('calls-window-timezone'), { target: { value: 'Asia/Dubai' } });
    await act(async () => {
      fireEvent.click(save());
    });
    expect(mocks.putCallingWindow).toHaveBeenCalledWith({ ...ANY_TIME_WINDOW, timezone: 'Asia/Dubai' }, 't-1', 'a-1');
    expect(section().textContent).toContain('Use a full time zone name, like Asia/Kolkata.');
    expect(mocks.showToast).not.toHaveBeenCalled();
  });
});
