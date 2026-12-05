import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, act, fireEvent, cleanup, within, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

const mocks = vi.hoisted(() => ({
  openSoftphoneSession: vi.fn(),
  switchToSoftphone: vi.fn(),
  getSoftphoneBootstrap: vi.fn(),
  listManualCalls: vi.fn(),
  placeManualCall: vi.fn(),
  updateManualCall: vi.fn(),
  hangupManualCall: vi.fn(),
  dispositionManualCall: vi.fn(),
  markManualCallDnc: vi.fn(),
  mintStationToken: vi.fn(),
  leaveAgencySession: vi.fn(),
  setActiveAccountId: vi.fn(),
  useTenant: vi.fn(),
  flags: new Set<string>(),
}));
vi.mock('../../api/softphone', () => ({
  openSoftphoneSession: mocks.openSoftphoneSession,
  switchToSoftphone: mocks.switchToSoftphone,
  getSoftphoneBootstrap: mocks.getSoftphoneBootstrap,
  listManualCalls: mocks.listManualCalls,
  placeManualCall: mocks.placeManualCall,
  updateManualCall: mocks.updateManualCall,
  hangupManualCall: mocks.hangupManualCall,
  dispositionManualCall: mocks.dispositionManualCall,
  markManualCallDnc: mocks.markManualCallDnc,
}));
vi.mock('../../api/agency', () => ({
  mintStationToken: mocks.mintStationToken,
  leaveAgencySession: mocks.leaveAgencySession,
}));
vi.mock('../../contexts/TenantContext', () => ({ useTenant: mocks.useTenant }));
vi.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'u-1', display_name: 'Priya Nair', email: 'priya@example.com', avatar_url: null } }),
}));
vi.mock('../../contexts/FeatureFlagsContext', () => ({
  useFeatureFlags: () => ({ isEnabled: (flag: string) => mocks.flags.has(flag) }),
}));

import SoftphonePage from '../../pages/agency/SoftphonePage';
import { SOFTPHONE_LEAVE_BLOCKED_COPY } from '../../components/softphone/SoftphoneHeader';
import { FakeSocket, latestSocket } from '../helpers/fakeSocket';
import { BOOTSTRAP, manualCall, step } from '../helpers/softphone';

/**
 * `/dialer/phone`: open a soft-phone session, connect the station socket for
 * it, and run the soft phone on that socket — or, for an agent still at a
 * campaign station, offer the switch on THAT session (§4.2).
 */

const SESSION = {
  session_id: 'sess-sp',
  kind: 'softphone',
  state: 'break',
  break_reason: 'soft_phone',
  station_ws_url: '/proxy/agency/station/sess-sp?token=t1',
  station_token_expires_at: '2026-10-30T10:02:00Z',
  intervals: { heartbeat_ms: 10_000, heartbeat_grace_ms: 30_000, reservation_lease_ms: 10_000, countdown_ms: 3000 },
};

/** The agent's two accounts in the workspace: this one, and a sibling. */
const ACCOUNTS = [
  { id: 'a-1', name: 'Head Office', tenant_id: 't-1' },
  { id: 'a-2', name: 'North Region', tenant_id: 't-1' },
];

function Where() {
  const location = useLocation();
  return <span data-testid="where">{location.pathname + location.search}</span>;
}

async function mount() {
  render(
    <MemoryRouter initialEntries={['/dialer/phone']}>
      <Routes>
        <Route path="/dialer/phone" element={<SoftphonePage />} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );
  await act(async () => {});
}

beforeEach(() => {
  FakeSocket.instances = [];
  vi.stubGlobal('WebSocket', FakeSocket as unknown as typeof WebSocket);
  Object.values(mocks).forEach((m) => (typeof m === 'function' && 'mockReset' in m ? m.mockReset() : undefined));
  mocks.flags = new Set(['agency_softphone_enabled']);
  mocks.useTenant.mockReturnValue({
    tenantId: 't-1', accountId: 'a-1', role: 'agent', accounts: ACCOUNTS, setActiveAccountId: mocks.setActiveAccountId,
  });
  mocks.openSoftphoneSession.mockResolvedValue({ ok: true, value: SESSION });
  mocks.getSoftphoneBootstrap.mockResolvedValue({ ...BOOTSTRAP, session: { session_id: 'sess-sp', account_id: 'a-1', kind: 'softphone', campaign_id: null, campaign_name: null, state: 'break', break_reason: 'soft_phone', on_softphone: true } });
  mocks.listManualCalls.mockResolvedValue({ rows: [], next_cursor: null, limit: 8 });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('/dialer/phone: that a supervisor may listen (LS2)', () => {
  it('with listening on: the Monitoring and recording button, and the one-time notice until Got it', async () => {
    mocks.flags.add('agency_live_listen_enabled');
    window.localStorage.clear();
    await mount();
    fireEvent.click(screen.getByRole('button', { name: 'Monitoring and recording' }));
    expect(screen.getByTestId('station-info-popover').textContent).toBe('Calls may be listened to by a supervisor for quality and training.');
    expect(screen.getByTestId('listen-first-notice').textContent).toContain('Calls may be listened to by a supervisor for quality and training.');
    fireEvent.click(screen.getByRole('button', { name: 'Got it' }));
    expect(screen.queryByTestId('listen-first-notice')).toBeNull();
    window.localStorage.clear();
  });

  it('with listening off: neither', async () => {
    await mount();
    expect(screen.queryByTestId('station-info')).toBeNull();
    expect(screen.queryByTestId('listen-first-notice')).toBeNull();
  });
});

describe('/dialer/phone', () => {
  it('opens a soft-phone session and connects its station socket', async () => {
    await mount();
    expect(mocks.openSoftphoneSession).toHaveBeenCalledWith('t-1', 'a-1', { takeOver: true });
    expect(latestSocket().url).toContain('/proxy/agency/station/sess-sp?token=t1');
    // The station's frame and band (the soft phone in the station's look); Call says why it waits.
    expect(screen.getByTestId('band-title').textContent).toBe('Dial a number');
    expect(screen.getByTestId('dial-reason').textContent).toBe('Connecting your phone…');
    await act(async () => latestSocket().open());
    expect(screen.getByTestId('band-title').textContent).toBe('Dial a number');
    expect(screen.queryByTestId('dial-reason')).toBeNull();
    // The way out is bottom right while nothing is dialled.
    expect(screen.getByTestId('softphone-close').textContent).toBe('Close soft phone');
    // The agent's screens, with the soft phone as the current one.
    expect(screen.getByTestId('agent-nav-phone').getAttribute('aria-current')).toBe('page');
    // The agent's account menu: with nothing dialled, Sign out is open to them.
    fireEvent.click(screen.getByTestId('agent-account-trigger'));
    expect((screen.getByTestId('agent-sign-out') as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByTestId('agent-account-locked')).toBeNull();
  });

  it('mints a token first when the session answers without one', async () => {
    mocks.openSoftphoneSession.mockResolvedValue({ ok: true, value: { ...SESSION, station_ws_url: '/proxy/agency/station/sess-sp' } });
    mocks.mintStationToken.mockResolvedValue({ session_id: 'sess-sp', station_ws_url: '/proxy/agency/station/sess-sp?token=fresh', expires_at: 'x' });
    await mount();
    expect(mocks.mintStationToken).toHaveBeenCalledWith('sess-sp', 't-1', 'a-1');
    expect(latestSocket().url).toContain('token=fresh');
  });

  it('runs the call off the socket’s manual_call frames, and locks the way out while it is unsettled', async () => {
    await mount();
    await act(async () => latestSocket().open());
    await act(async () => latestSocket().emit({ event: 'manual_call', call: step(manualCall(), 2, { state: 'ringing' }) }));
    expect(screen.getByTestId('band-title').textContent).toBe('Calling +91 98204 61733');
    // Hidden while a call holds the page (AS1), with the reason where it was.
    expect(screen.queryByTestId('softphone-close')).toBeNull();
    expect(screen.getByTestId('softphone-close-reason').textContent).toBe('Finish your call and save what happened first.');
    expect(screen.getByTestId('agent-nav-attempts').getAttribute('data-locked')).toBe('true');
    expect(screen.getByTestId('agent-nav-attempts').closest('a')).toBeNull();
    // Shown as an icon alone at laptop width, so the tooltip names the screen before why it is locked.
    expect(screen.getByTestId('agent-nav-attempts').getAttribute('title')).toBe(
      `My calls — ${SOFTPHONE_LEAVE_BLOCKED_COPY}`,
    );
    // Switching account and signing out load a new page, so they wait for the call too.
    fireEvent.click(screen.getByTestId('agent-account-trigger'));
    expect((screen.getByTestId('agent-sign-out') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('agent-account-locked').textContent).toBe(SOFTPHONE_LEAVE_BLOCKED_COPY);
    const otherAccount = screen.getAllByTestId('agent-account-accounts-option').find((o) => o.getAttribute('aria-current') !== 'true');
    expect((otherAccount as HTMLButtonElement | undefined)?.disabled).toBe(true);
    fireEvent.click(screen.getByTestId('agent-account-trigger'));

    await act(async () =>
      latestSocket().emit({ event: 'manual_call', call: step(manualCall(), 9, { state: 'bridged', bridged_at: '2026-10-30T10:00:09Z' }) }),
    );
    expect(screen.getByTestId('band-title').textContent).toBe('On call');
  });

  describe('a reload mid-call keeps the call details the agent typed', () => {
    const SP_SESSION = { session_id: 'sess-sp', account_id: 'a-1', kind: 'softphone', campaign_id: null, campaign_name: null, state: 'break', break_reason: 'soft_phone', on_softphone: true };
    const typed = { customer_name: 'Rahul Verma', reason: 'Rate query' };
    const live = step(manualCall({ fields: typed, notes: 'Asked about rates' }), 9, {
      state: 'bridged',
      bridged_at: '2026-10-30T10:00:09Z',
    });

    async function typeNote(text: string) {
      mocks.updateManualCall.mockClear();
      fireEvent.change(screen.getByRole('textbox', { name: /note/i }), { target: { value: text } });
      await waitFor(() => expect(mocks.updateManualCall).toHaveBeenCalled(), { timeout: 2000 });
      return mocks.updateManualCall.mock.calls[0]![1] as Record<string, unknown>;
    }

    beforeEach(() => {
      mocks.updateManualCall.mockResolvedValue({ ok: true, value: live });
    });

    it('the frame before the bootstrap: notes save alone, then the fields come back with the set', async () => {
      let resolveBootstrap!: (value: unknown) => void;
      mocks.getSoftphoneBootstrap.mockReturnValue(new Promise((resolve) => (resolveBootstrap = resolve)));
      await mount();
      await act(async () => latestSocket().open());
      await act(async () => latestSocket().emit({ event: 'manual_call', call: live }));
      expect(screen.getByTestId('band-title').textContent).toBe('On call');
      expect(screen.getByTestId('call-fields-loading')).toBeTruthy();

      // No field set yet: `fields` would replace the stored values, so it is not sent.
      const early = await typeNote('Asked about rates, wants it in writing');
      expect(early).toEqual({ notes: 'Asked about rates, wants it in writing' });

      await act(async () => resolveBootstrap({ ...BOOTSTRAP, session: SP_SESSION, call: live }));
      expect((screen.getByTestId('call-field-customer_name') as HTMLInputElement).value).toBe('Rahul Verma');
      expect((screen.getByTestId('call-field-reason') as HTMLSelectElement).value).toBe('Rate query');

      const later = await typeNote('Asked about rates, wants it in writing today');
      expect(later).toEqual({ fields: typed, notes: 'Asked about rates, wants it in writing today' });
    });

    it('the bootstrap before the frame: the frame’s values fill the form and are sent back', async () => {
      await mount();
      await act(async () => latestSocket().open());
      await act(async () => latestSocket().emit({ event: 'manual_call', call: live }));
      expect((screen.getByTestId('call-field-customer_name') as HTMLInputElement).value).toBe('Rahul Verma');
      expect((screen.getByTestId('call-field-reason') as HTMLSelectElement).value).toBe('Rate query');
      const sent = await typeNote('Asked about rates, wants it in writing');
      expect(sent).toEqual({ fields: typed, notes: 'Asked about rates, wants it in writing' });
    });
  });

  it('says, on the way to another screen, that the soft phone stays open', async () => {
    await mount();
    await act(async () => latestSocket().open());
    const link = screen.getByTestId('agent-nav-attempts');
    expect(link.closest('a')).not.toBeNull();
    const hint = document.getElementById(link.getAttribute('aria-describedby')!)!;
    expect(hint.textContent).toBe('Your soft phone stays open on other screens. Close it here when you are done.');
    // The header shows the entry as an icon alone at laptop width, so its tooltip names it first.
    expect(link.getAttribute('title')).toBe(`My calls — ${hint.textContent}`);
  });

  describe('with the soft phone turned off', () => {
    const SP_SESSION = { session_id: 'sess-sp', account_id: 'a-1', kind: 'softphone', campaign_id: null, campaign_name: null, state: 'break', break_reason: 'soft_phone', on_softphone: true };
    beforeEach(() => {
      mocks.flags = new Set();
    });

    it('with nothing to finish it is unavailable, as the route gate was, and opens no session', async () => {
      mocks.getSoftphoneBootstrap.mockResolvedValue({ ...BOOTSTRAP, softphone_enabled: false, session: null });
      await mount();
      expect(screen.getByText('Not available for your account')).toBeTruthy();
      expect(mocks.openSoftphoneSession).not.toHaveBeenCalled();
    });

    it('a server that refuses even the read is unavailable too', async () => {
      mocks.getSoftphoneBootstrap.mockRejectedValue(Object.assign(new Error('Forbidden'), { statusCode: 403 }));
      await mount();
      expect(screen.getByText('Not available for your account')).toBeTruthy();
      expect(mocks.openSoftphoneSession).not.toHaveBeenCalled();
    });

    it('reopens the session the agent still has, in finish mode: the call, no dial pad', async () => {
      const owed = manualCall({ state: 'ended', outcome: 'connected', requires_disposition: true, bridged_at: '2026-10-30T10:00:05Z' });
      mocks.getSoftphoneBootstrap.mockResolvedValue({ ...BOOTSTRAP, softphone_enabled: false, session: SP_SESSION, call: owed });
      await mount();
      expect(mocks.openSoftphoneSession).toHaveBeenCalledTimes(1);
      await act(async () => latestSocket().open());
      expect(screen.getByTestId('band-title').textContent).toBe('What happened?');
      expect(screen.getByTestId('softphone-finish-notice').textContent).toBe('The soft phone is turned off. Finish this call and save it. You cannot dial new calls.');
      expect(screen.queryByTestId('dial-number')).toBeNull();
    });

    /** The agent's session is in a sibling account (a-2): this account's bootstrap names it, without its call. */
    function sessionInSibling(owedThere: boolean) {
      const owed = manualCall({ state: 'ended', outcome: 'connected', requires_disposition: true, bridged_at: '2026-10-30T10:00:05Z' });
      const session = { ...SP_SESSION, account_id: 'a-2' };
      mocks.getSoftphoneBootstrap.mockImplementation(async (_tenant: string, account: string) =>
        account === 'a-2'
          ? { ...BOOTSTRAP, softphone_enabled: true, session, call: owedThere ? owed : null }
          : { ...BOOTSTRAP, softphone_enabled: false, session, call: null });
    }

    it('a session in another account of the workspace can be closed there, and says who can save an owed outcome', async () => {
      sessionInSibling(true);
      mocks.leaveAgencySession.mockResolvedValue(undefined);
      await mount();
      // This account cannot rehydrate it, so it is not asked to.
      expect(mocks.openSoftphoneSession).not.toHaveBeenCalled();
      const stranded = screen.getByTestId('softphone-stranded');
      expect(stranded.textContent).toMatch(/still open in another account of this organisation/);
      // In the station's frame and words.
      expect(screen.getByTestId('band-title').textContent).toBe('Your soft phone is open in another account');
      // The call is read where the session lives.
      expect(mocks.getSoftphoneBootstrap).toHaveBeenCalledWith('t-1', 'a-2');
      expect(screen.getByTestId('softphone-stranded-owed').textContent).toBe('Your last call there is not saved yet. A supervisor can save what happened for you.');
      await act(async () => {
        fireEvent.click(screen.getByTestId('softphone-stranded-close'));
      });
      // `leave` is scoped to the session's account: this account's would be a 404.
      expect(mocks.leaveAgencySession).toHaveBeenCalledWith('sess-sp', 't-1', 'a-2');
      expect(screen.getByTestId('where').textContent).toBe('/dialer?left=station');
    });

    it('a flag map gone stale (on here, off on the server) lands the same way', async () => {
      mocks.flags = new Set(['agency_softphone_enabled']);
      mocks.openSoftphoneSession.mockResolvedValue({ ok: false, refusal: { code: 'softphone_disabled', status: 403, message: 'x' } });
      mocks.getSoftphoneBootstrap.mockResolvedValue({ ...BOOTSTRAP, softphone_enabled: false, session: null });
      await mount();
      expect(screen.getByText('Not available for your account')).toBeTruthy();
      cleanup();
      sessionInSibling(false);
      await mount();
      expect(screen.getByTestId('softphone-stranded')).toBeTruthy();
      expect(screen.queryByTestId('softphone-stranded-owed')).toBeNull();
    });
  });

  it('closes the soft phone: leaves the session and goes home', async () => {
    mocks.leaveAgencySession.mockResolvedValue(undefined);
    await mount();
    await act(async () => latestSocket().open());
    fireEvent.click(screen.getByTestId('softphone-close'));
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toMatch(/Close the soft phone\?/);
    expect(dialog.textContent).toMatch(/You will go back to My work\. To dial again, choose Soft phone at the top of the page\./);
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Close soft phone' }));
    });
    expect(mocks.leaveAgencySession).toHaveBeenCalledWith('sess-sp', 't-1', 'a-1');
    expect(screen.getByTestId('where').textContent).toBe('/dialer?left=station');
  });

  it('an agent at a campaign station is offered the switch on that session', async () => {
    mocks.openSoftphoneSession.mockResolvedValue({
      ok: false,
      refusal: {
        code: 'session_on_campaign',
        status: 409,
        message: 'x',
        session_id: 'sess-camp',
        campaign_id: 'camp-1',
        campaign_name: 'Home Loan Renewals',
        state: 'on_call',
        account_id: 'a-1',
        account_name: 'Head Office',
      },
    });
    mocks.switchToSoftphone.mockResolvedValue({ ok: true, value: { session_id: 'sess-camp', state: 'on_call', pending_state: 'break', break_reason: 'soft_phone' } });
    await mount();
    const screenEl = screen.getByTestId('softphone-on-campaign');
    expect(screen.getByTestId('band-title').textContent).toBe('You are still on your calls');
    expect(screenEl.textContent).toMatch(/You are on Home Loan Renewals, on a call\./);
    expect(screenEl.textContent).toMatch(/The soft phone opens after this call, once you save what happened\./);
    expect(screen.getByTestId('softphone-go-to-station').getAttribute('href')).toBe('/station?campaign=camp-1');
    expect(FakeSocket.instances).toHaveLength(0);
    await act(async () => {
      fireEvent.click(screen.getByTestId('softphone-switch-from-campaign'));
    });
    expect(mocks.switchToSoftphone).toHaveBeenCalledWith('sess-camp', 't-1', 'a-1');
    expect(screen.getByTestId('where').textContent).toBe('/station?campaign=camp-1');
    // Its own account: the console stays where it is.
    expect(mocks.setActiveAccountId).not.toHaveBeenCalled();
  });

  it('says why when the switch is refused, and stays', async () => {
    mocks.openSoftphoneSession.mockResolvedValue({
      ok: false,
      refusal: {
        code: 'session_on_campaign', status: 409, message: 'x', session_id: 's', campaign_id: 'c', campaign_name: 'C',
        state: 'available', account_id: 'a-1', account_name: 'Head Office',
      },
    });
    mocks.switchToSoftphone.mockResolvedValue({ ok: false, refusal: { code: 'softphone_disabled', status: 403, message: 'x' } });
    await mount();
    await act(async () => {
      fireEvent.click(screen.getByTestId('softphone-switch-from-campaign'));
    });
    expect(screen.getByTestId('softphone-switch-failure').textContent).toMatch(/turned off for this account/);
    // A switch the agent state store did not take changed the status, not a call.
    mocks.switchToSoftphone.mockResolvedValue({ ok: false, refusal: { code: 'dial_failed', status: 503, message: 'x' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('softphone-switch-from-campaign'));
    });
    expect(screen.getByTestId('softphone-switch-failure').textContent).toBe('Your status did not change. Try again.');
    expect(screen.queryByTestId('where')).toBeNull();
  });

  describe('a campaign session in another account of the workspace', () => {
    const ELSEWHERE = {
      code: 'session_on_campaign', status: 409, message: 'x', session_id: 'sess-camp', campaign_id: 'camp-9',
      campaign_name: 'Gold Loans', state: 'available', account_id: 'a-2', account_name: 'North Region',
    };

    it('switches that session with ITS account, then moves the console to that account and its station', async () => {
      mocks.openSoftphoneSession.mockResolvedValue({ ok: false, refusal: ELSEWHERE });
      mocks.switchToSoftphone.mockResolvedValue({ ok: true, value: { session_id: 'sess-camp', state: 'break', break_reason: 'soft_phone' } });
      await mount();
      const screenEl = screen.getByTestId('softphone-on-campaign');
      expect(screenEl.textContent).toMatch(/You are on Gold Loans in North Region, ready for calls\./);
      expect(screenEl.textContent).toMatch(/This takes you to North Region\./);
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Use the soft phone in North Region' }));
      });
      // This account's id would be the 404 of a session that does not exist here.
      expect(mocks.switchToSoftphone).toHaveBeenCalledWith('sess-camp', 't-1', 'a-2');
      // The account switch reloads the console, so the station path goes WITH it…
      expect(mocks.setActiveAccountId).toHaveBeenCalledTimes(1);
      expect(mocks.setActiveAccountId).toHaveBeenCalledWith('a-2', { path: '/station?campaign=camp-9' });
      // …and no in-app navigation follows it: under this account's scope it would
      // open the station here, an account the campaign is not in.
      expect(screen.queryByTestId('where')).toBeNull();
    });

    it('a refused switch leaves the console in this account, and says why', async () => {
      mocks.openSoftphoneSession.mockResolvedValue({ ok: false, refusal: ELSEWHERE });
      mocks.switchToSoftphone.mockResolvedValue({ ok: false, refusal: { code: 'softphone_disabled', status: 403, message: 'x' } });
      await mount();
      await act(async () => {
        fireEvent.click(screen.getByTestId('softphone-switch-from-campaign'));
      });
      expect(mocks.setActiveAccountId).not.toHaveBeenCalled();
      expect(screen.getByTestId('softphone-switch-failure').textContent).toMatch(/turned off/);
    });

    it('Go to station moves to that account, landing on its station', async () => {
      mocks.openSoftphoneSession.mockResolvedValue({ ok: false, refusal: ELSEWHERE });
      await mount();
      fireEvent.click(screen.getByRole('button', { name: 'Open Gold Loans in North Region' }));
      expect(mocks.setActiveAccountId).toHaveBeenCalledTimes(1);
      expect(mocks.setActiveAccountId).toHaveBeenCalledWith('a-2', { path: '/station?campaign=camp-9' });
      expect(screen.queryByTestId('where')).toBeNull();
      expect(mocks.switchToSoftphone).not.toHaveBeenCalled();
    });

    it('an account the console cannot switch to: says where, and offers no button that would fail', async () => {
      mocks.useTenant.mockReturnValue({
        tenantId: 't-1', accountId: 'a-1', role: 'agent', accounts: [ACCOUNTS[0]], setActiveAccountId: mocks.setActiveAccountId,
      });
      mocks.openSoftphoneSession.mockResolvedValue({ ok: false, refusal: { ...ELSEWHERE, account_name: null } });
      await mount();
      expect(screen.getByTestId('softphone-on-campaign-elsewhere').textContent).toBe(
        'You are working on Gold Loans in another account. Go to that account to use the soft phone there.',
      );
      expect(screen.queryByTestId('softphone-switch-from-campaign')).toBeNull();
      expect(screen.queryByTestId('softphone-go-to-station')).toBeNull();
      expect(screen.getByTestId('station-escape')).toBeTruthy();
    });
  });

  describe('a soft-phone session open in another account of the workspace (the flag on here)', () => {
    const ELSEWHERE = {
      code: 'session_on_softphone', status: 409, message: 'x', session_id: 'sess-b', account_id: 'a-2', account_name: 'North Region',
    };
    /** That account's bootstrap names the session; `owed` puts an unsettled call on it. */
    function inSibling(owed: boolean) {
      const session = { session_id: 'sess-b', account_id: 'a-2', kind: 'softphone', campaign_id: null, campaign_name: null, state: 'break', break_reason: 'soft_phone', on_softphone: true };
      mocks.getSoftphoneBootstrap.mockImplementation(async (_t: string, account: string) => ({
        ...BOOTSTRAP,
        session,
        call: account === 'a-2' && owed
          ? manualCall({ state: 'ended', outcome: 'connected', requires_disposition: true, bridged_at: '2026-10-30T10:00:05Z' })
          : null,
      }));
    }

    it('says so, closes it with its own account, and opens the soft phone here', async () => {
      inSibling(false);
      mocks.openSoftphoneSession.mockResolvedValueOnce({ ok: false, refusal: ELSEWHERE }).mockResolvedValueOnce({ ok: true, value: SESSION });
      mocks.leaveAgencySession.mockResolvedValue(undefined);
      await mount();
      const screenEl = screen.getByTestId('softphone-elsewhere');
      expect(screen.getByTestId('band-title').textContent).toBe('Your soft phone is open in another account');
      expect(screenEl.textContent).toMatch(/open in North Region\./);
      expect(FakeSocket.instances).toHaveLength(0);
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Close it and open the soft phone here' }));
      });
      // Read straight in the session's account, the refusal's, not inferred from this one.
      expect(mocks.getSoftphoneBootstrap.mock.calls[0]).toEqual(['t-1', 'a-2']);
      expect(mocks.leaveAgencySession).toHaveBeenCalledWith('sess-b', 't-1', 'a-2');
      expect(mocks.openSoftphoneSession).toHaveBeenCalledTimes(2);
      expect(mocks.openSoftphoneSession.mock.calls[1]).toEqual(['t-1', 'a-1', { takeOver: true }]);
      expect(screen.queryByTestId('softphone-elsewhere')).toBeNull();
      expect(latestSocket().url).toContain('sess-sp');
    });

    it('closes nothing while its call is unfinished, says why, and offers that account', async () => {
      inSibling(true);
      mocks.openSoftphoneSession.mockResolvedValue({ ok: false, refusal: ELSEWHERE });
      await mount();
      await act(async () => {
        fireEvent.click(screen.getByTestId('softphone-elsewhere-close'));
      });
      expect(mocks.leaveAgencySession).not.toHaveBeenCalled();
      expect(mocks.openSoftphoneSession).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('softphone-elsewhere-call-pending').textContent).toBe(
        'Your soft phone in North Region has a call that is not finished, so it is still open. Hang up and save what happened there first.',
      );
      expect(screen.queryByTestId('softphone-elsewhere-close')).toBeNull();
      const goThere = screen.getByRole('button', { name: 'Use the soft phone in North Region' });
      expect(document.activeElement).toBe(goThere);
      fireEvent.click(goThere);
      // Lands on the soft phone in that account, not that account's home.
      expect(mocks.setActiveAccountId).toHaveBeenCalledTimes(1);
      expect(mocks.setActiveAccountId).toHaveBeenCalledWith('a-2', { path: '/dialer/phone' });
    });

    it('a call the server refuses to leave over (agent_on_live_call) says the same', async () => {
      inSibling(false);
      mocks.openSoftphoneSession.mockResolvedValue({ ok: false, refusal: ELSEWHERE });
      mocks.leaveAgencySession.mockRejectedValue(
        Object.assign(new Error('Conflict'), { statusCode: 409, details: { code: 'agent_on_live_call', message: 'Hang up first.' } }),
      );
      await mount();
      await act(async () => {
        fireEvent.click(screen.getByTestId('softphone-elsewhere-close'));
      });
      expect(screen.getByTestId('softphone-elsewhere-call-pending')).toBeTruthy();
      expect(mocks.openSoftphoneSession).toHaveBeenCalledTimes(1);
    });

    it('any other failure to leave keeps the screen and says the soft phone is still open', async () => {
      inSibling(false);
      mocks.openSoftphoneSession.mockResolvedValue({ ok: false, refusal: ELSEWHERE });
      mocks.leaveAgencySession.mockRejectedValue(Object.assign(new Error('Service Unavailable'), { statusCode: 503 }));
      await mount();
      await act(async () => {
        fireEvent.click(screen.getByTestId('softphone-elsewhere-close'));
      });
      // The station's words, never the error's (AS15).
      expect(screen.getByTestId('softphone-elsewhere-failure').textContent).toBe('Your soft phone is still open. Try again.');
      expect(screen.getByTestId('softphone-elsewhere-close').getAttribute('aria-disabled')).toBeNull();
      expect(mocks.openSoftphoneSession).toHaveBeenCalledTimes(1);
    });

    it('without the account in the console\'s list: named from the refusal, closable, nowhere to switch to', async () => {
      mocks.useTenant.mockReturnValue({
        tenantId: 't-1', accountId: 'a-1', role: 'agent', accounts: [ACCOUNTS[0]], setActiveAccountId: mocks.setActiveAccountId,
      });
      mocks.openSoftphoneSession.mockResolvedValue({ ok: false, refusal: { ...ELSEWHERE, account_name: null } });
      await mount();
      expect(screen.getByTestId('softphone-elsewhere').textContent).toMatch(/open in another account of this organisation/);
      expect(screen.getByTestId('softphone-elsewhere-close')).toBeTruthy();
      expect(screen.queryByTestId('softphone-elsewhere-go-there')).toBeNull();
    });
  });

  it('any other refusal is a screen with a way to try again', async () => {
    // (`softphone_disabled` is not one: that is the turned-off path above.)
    mocks.openSoftphoneSession.mockResolvedValueOnce({ ok: false, refusal: { code: 'unknown', raw_code: null, status: 503, message: 'Service Unavailable' } });
    await mount();
    expect(screen.getByTestId('band-title').textContent).toBe('Your soft phone did not open');
    // The station's line for the refusal's code, never the server's sentence.
    expect(screen.getByTestId('softphone-failed').textContent).toBe('That did not go through. Try again in a moment.');
    mocks.openSoftphoneSession.mockResolvedValueOnce({ ok: true, value: SESSION });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    });
    expect(latestSocket().url).toContain('sess-sp');
  });

  describe('every screen before the soft phone opens is the station’s frame, in its words (AS15)', () => {
    const JARGON = [/session/i, /station/i, /campaign/i, /disposition/i, /wrap-?up/i, /\boutcome\b/i, /\binbound\b/i, /\bavailable\b/i, /—/];
    const SERVER = 'Server sentence that must never show';
    function inFrameAndWords() {
      const station = screen.getByTestId('station');
      expect(screen.getByTestId('station-band')).toBeTruthy();
      const text = station.textContent ?? '';
      expect(JARGON.filter((re) => re.test(text)).map(String)).toEqual([]);
      expect(text).not.toContain(SERVER);
    }

    it('opening', async () => {
      mocks.openSoftphoneSession.mockReturnValue(new Promise(() => {}));
      await mount();
      expect(screen.getByTestId('band-title').textContent).toBe('Opening your soft phone');
      inFrameAndWords();
    });

    it('did not open: a refusal, and no answer at all', async () => {
      mocks.openSoftphoneSession.mockResolvedValueOnce({ ok: false, refusal: { code: 'concurrency_limit', status: 429, message: SERVER } });
      await mount();
      expect(screen.getByTestId('softphone-failed').textContent).toBe('All lines are busy. Try again in a moment.');
      inFrameAndWords();
      cleanup();
      mocks.openSoftphoneSession.mockRejectedValueOnce(new Error(SERVER));
      await mount();
      expect(screen.getByTestId('softphone-failed').textContent).toBe('We could not reach the server. Check your internet, then try again.');
      inFrameAndWords();
    });

    it('live in another organisation (OS1): the station’s words, naming it (OS2)', async () => {
      mocks.openSoftphoneSession.mockResolvedValueOnce({ ok: false, refusal: { code: 'unknown', raw_code: 'session_in_other_tenant', status: 409, message: SERVER, tenant_name: 'Acme Collections' } });
      await mount();
      expect(screen.getByTestId('softphone-failed').textContent).toBe('You are working in Acme Collections. Finish work there first, then come back here.');
      inFrameAndWords();
    });

    it('open in another account, turned off here, with a close that fails', async () => {
      mocks.flags = new Set();
      const session = { session_id: 'sess-sp', account_id: 'a-2', kind: 'softphone', campaign_id: null, campaign_name: null, state: 'break', break_reason: 'soft_phone', on_softphone: true };
      mocks.getSoftphoneBootstrap.mockResolvedValue({ ...BOOTSTRAP, softphone_enabled: false, session, call: null });
      mocks.leaveAgencySession.mockRejectedValue(Object.assign(new Error(SERVER), { statusCode: 500, details: { code: 'internal', message: SERVER } }));
      await mount();
      await act(async () => {
        fireEvent.click(screen.getByTestId('softphone-stranded-close'));
      });
      expect(screen.getByTestId('softphone-stranded-failure').textContent).toBe('Your soft phone is still open. Try again.');
      inFrameAndWords();
    });

    it('open in another account, turned on here, with a close that fails', async () => {
      mocks.openSoftphoneSession.mockResolvedValue({
        ok: false,
        refusal: { code: 'session_on_softphone', status: 409, message: SERVER, session_id: 'sess-b', account_id: 'a-2', account_name: 'North Region' },
      });
      mocks.getSoftphoneBootstrap.mockResolvedValue({ ...BOOTSTRAP, session: null, call: null });
      mocks.leaveAgencySession.mockRejectedValue(Object.assign(new Error(SERVER), { statusCode: 503, details: { code: 'x', message: SERVER } }));
      await mount();
      await act(async () => {
        fireEvent.click(screen.getByTestId('softphone-elsewhere-close'));
      });
      expect(screen.getByTestId('softphone-elsewhere-failure').textContent).toBe('Your soft phone is still open. Try again.');
      inFrameAndWords();
    });

    it('still on the calls, with a switch that is refused', async () => {
      mocks.openSoftphoneSession.mockResolvedValue({
        ok: false,
        refusal: {
          code: 'session_on_campaign', status: 409, message: SERVER, session_id: 's', campaign_id: 'c', campaign_name: 'EMI collections',
          state: 'wrapup', account_id: 'a-1', account_name: 'Head Office',
        },
      });
      mocks.switchToSoftphone.mockResolvedValue({ ok: false, refusal: { code: 'unknown', raw_code: null, status: 500, message: SERVER } });
      await mount();
      expect(screen.getByTestId('softphone-on-campaign').textContent).toContain('You are on EMI collections, choosing what happened.');
      await act(async () => {
        fireEvent.click(screen.getByTestId('softphone-switch-from-campaign'));
      });
      expect(screen.getByTestId('softphone-switch-failure').textContent).toBe('That did not go through. Try again in a moment.');
      inFrameAndWords();
    });
  });
});
