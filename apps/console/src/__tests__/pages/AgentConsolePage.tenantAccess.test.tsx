import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, act, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const hold = vi.hoisted(() => ({
  access: {} as Record<string, unknown>,
  refreshSession: (() => Promise.resolve()) as () => Promise<void>,
}));
const mocks = vi.hoisted(() => ({
  createAgencySession: vi.fn(),
  mintStationToken: vi.fn(),
  setAgentAvailable: vi.fn(),
  setAgentBreak: vi.fn(),
  cancelQueuedBreak: vi.fn(),
  submitDisposition: vi.fn(),
  saveAttemptNotes: vi.fn(),
  hangupAttempt: vi.fn(),
  redialFromWrapup: vi.fn(),
  useTenant: vi.fn(),
  getMyStats: vi.fn(),
  getMyDay: vi.fn(),
}));
vi.mock('../../api/agency', () => ({
  createAgencySession: mocks.createAgencySession,
  mintStationToken: mocks.mintStationToken,
  setAgentAvailable: mocks.setAgentAvailable,
  setAgentBreak: mocks.setAgentBreak,
  cancelQueuedBreak: mocks.cancelQueuedBreak,
  submitDisposition: mocks.submitDisposition,
  saveAttemptNotes: mocks.saveAttemptNotes,
  hangupAttempt: mocks.hangupAttempt,
  redialFromWrapup: mocks.redialFromWrapup,
}));
vi.mock('../../api/agencyStats', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/agencyStats')>()),
  getMyStats: mocks.getMyStats,
  getMyDay: mocks.getMyDay,
}));
vi.mock('../../contexts/TenantContext', () => ({ useTenant: mocks.useTenant }));
vi.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 'u-1', display_name: 'Sunita Yadav', email: 's@example.com', avatar_url: null },
    access: hold.access,
    refreshSession: hold.refreshSession,
  }),
}));

import AgentConsolePage from '../../pages/agency/AgentConsolePage';
import { TenantAccessProvider } from '../../contexts/TenantAccessContext';
import { resetTenantAccessSignal } from '../../api/tenantAccessSignal';
import type { TenantAccessView } from '@magick-agency/contracts/api/platform/tenant-access';
import { FakeSocket, latestSocket as latest } from '../helpers/fakeSocket';
import { stubStationMicrophone } from '../helpers/stationDevices';
import { ApiError } from '../../api/client';
import type { AgencyReservedAttempt, AgencySessionBootstrap } from '../../types/agency';

/**
 * The agent station while the account is on hold (docs/tenant-access.md TA13–TA16): the banner in
 * the station's frame, Start work disabled with the reason and its keys inert, Pause-like work
 * (a break) untouched; the `tenant_access` frame puts the hold on screen at once and lifts it the
 * same way, and re-reads the session behind it. Real frames on a fake socket, the real provider.
 */

const AGENT_VIEW: TenantAccessView = {
  level: 'read_only',
  since: '2026-12-13T15:00:00.000Z',
  message: 'Calling is paused for now. Please check with your supervisor.',
  reason: null,
  audience: 'agent',
  version: 1765638000000,
};

const ATTEMPT: AgencyReservedAttempt = {
  attempt_id: 'att-1',
  campaign_id: 'camp-1',
  campaign_name: 'EMI collections',
  contact_id: 'c-1',
  phone_e164: '+919876543321',
  caller_id: '+911234567890',
  attempt_number: 2,
  context: { Name: 'Ramesh Goud', City: 'Siddipet', 'Amount due': '12500', 'Due date': '2026-11-20' },
  prior_attempts: [
    { attempt_number: 1, outcome: 'connected', disposition_code: 'later', notes: 'Asked to call after salary.', ended_at: '2026-11-12T10:00:00Z', dialed_at: null, campaign_id: 'camp-1', campaign_name: 'EMI collections' },
  ],
};

const BOOTSTRAP: AgencySessionBootstrap = {
  session_id: 'sess-1',
  campaign_id: 'camp-1',
  campaign_name: 'EMI collections',
  agent_user_id: 'u-1',
  state: 'offline',
  campaign_status: 'running',
  station_ws_url: '/proxy/agency/station/sess-1?token=t1',
  disposition_catalog: [
    { code: 'ptp', label: 'Will pay', requires_promise: true, promise_follow_up_days: 2 },
    { code: 'later', label: 'Call later', requires_datetime: true },
    { code: 'refused', label: 'Refused', requires_note: true },
  ],
  wrapup_seconds: 30,
  wrapup_auto_return: true,
  record_calls: true,
  break_reasons: [
    { code: 'tea', label: 'Tea', limit_minutes: 15 },
    { code: 'other', label: 'Other' },
  ],
  context_display: { hero: ['Name', 'City', 'Amount due', 'Due date'] },
  intervals: { heartbeat_ms: 10_000, heartbeat_grace_ms: 30_000, reservation_lease_ms: 10_000, countdown_ms: 3000 },
};

let microphone: ReturnType<typeof stubStationMicrophone>;
beforeEach(() => {
  microphone = stubStationMicrophone(['Jabra Evolve 20 Mono']);
  FakeSocket.instances = [];
  Object.values(mocks).forEach((m) => m.mockReset());
  mocks.useTenant.mockReturnValue({ tenantId: 'tenant-1', accountId: 'account-1', role: 'agent' });
  mocks.createAgencySession.mockResolvedValue(BOOTSTRAP);
  mocks.setAgentAvailable.mockResolvedValue(undefined);
  mocks.saveAttemptNotes.mockResolvedValue({ saved: false, refusal: 'not_hydrated' });
  mocks.setAgentBreak.mockResolvedValue({ session_id: 'sess-1', state: 'wrapup', pending_state: 'break', break_reason: 'tea' });
  mocks.submitDisposition.mockResolvedValue({ attempt_id: 'att-1', contact_id: 'c-1', disposition_code: 'ptp', contact_state: 'completed', next_attempt_at: null, agent_state: 'available' });
  mocks.getMyStats.mockResolvedValue({ totals: { attempts: 61, connected: 42, talk_seconds: 6720, successes: 12 }, buckets: [] });
  // A server without my-day (404): the station falls back to my-stats, as phase 0 read.
  mocks.getMyDay.mockRejectedValue(new ApiError(404, { error: 'Not Found' }));
  hold.access = {};
  hold.refreshSession = vi.fn(async () => {});
  resetTenantAccessSignal();
  vi.stubGlobal('WebSocket', FakeSocket as unknown as typeof WebSocket);
});

afterEach(() => {
  cleanup();
  resetTenantAccessSignal();
  microphone.restore();
  vi.unstubAllGlobals();
});

async function mounted() {
  const view = render(
    <MemoryRouter initialEntries={['/station?campaign=camp-1']}>
      <TenantAccessProvider>
        <AgentConsolePage />
      </TenantAccessProvider>
    </MemoryRouter>,
  );
  await act(async () => {});
  await act(async () => {
    latest().open();
  });
  return view;
}

async function frames(...list: unknown[]) {
  await act(async () => {
    for (const f of list) latest().emit(f);
  });
}

const startWork = () => screen.getByTestId('start-work') as HTMLButtonElement;

describe('the station while the account is on hold', () => {
  it('shows the agent line in the station and keeps Start work in place, disabled, with the reason', async () => {
    hold.access = { 'tenant-1': AGENT_VIEW };
    await mounted();
    const banner = screen.getByTestId('tenant-access-banner');
    expect(banner.getAttribute('role')).toBe('status');
    expect(banner.textContent).toContain('Calling is paused for now. Please check with your supervisor.');
    expect(screen.queryByTestId('tenant-access-since')).toBeNull();
    expect(startWork().disabled).toBe(true);
    expect(startWork().getAttribute('title')).toBe('Not available while on hold');
  });

  it('Enter and A do not start work', async () => {
    hold.access = { 'tenant-1': AGENT_VIEW };
    await mounted();
    act(() => {
      fireEvent.keyDown(document.body, { key: 'Enter' });
      fireEvent.keyDown(document.body, { key: 'a' });
    });
    await act(async () => {});
    expect(mocks.setAgentAvailable).not.toHaveBeenCalled();
  });

  it('the tenant_access frame holds the station at once, re-reads the session, and lifts it the same way', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await mounted();
      expect(startWork().disabled).toBe(false);
      expect(screen.queryByTestId('tenant-access-banner')).toBeNull();

      await frames({ event: 'tenant_access', access: AGENT_VIEW });
      expect(screen.getByTestId('tenant-access-banner').textContent).toContain('Calling is paused for now.');
      expect(startWork().disabled).toBe(true);
      await act(async () => { vi.advanceTimersByTime(1000); });
      expect(hold.refreshSession).toHaveBeenCalledTimes(1);

      await frames({ event: 'tenant_access', access: null });
      expect(screen.queryByTestId('tenant-access-banner')).toBeNull();
      expect(startWork().disabled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a malformed frame changes nothing', async () => {
    await mounted();
    await frames({ event: 'tenant_access', access: { level: 'read_only' } });
    expect(screen.queryByTestId('tenant-access-banner')).toBeNull();
    expect(startWork().disabled).toBe(false);
  });

  it('says the hold, not "a short while", when the hold paused the list (TA50)', async () => {
    hold.access = { 'tenant-1': AGENT_VIEW };
    await mounted();
    await frames(
      { event: 'agent_state', state: 'available', since: '2026-12-13T15:00:00.000Z' },
      { event: 'campaign_state', campaign_id: 'camp-1', status: 'paused', reason: 'auto_paused', dialing: false, message: '' },
    );
    expect(screen.getByTestId('band-subtitle').textContent).toBe('Calls are paused while your organisation’s account is on hold.');
  });

  it('with the account active, the same pause says "a short while"', async () => {
    await mounted();
    await frames(
      { event: 'agent_state', state: 'available', since: '2026-12-13T15:00:00.000Z' },
      { event: 'campaign_state', campaign_id: 'camp-1', status: 'paused', reason: 'auto_paused', dialing: false, message: '' },
    );
    expect(screen.getByTestId('band-subtitle').textContent).toBe('Calls are paused for a short while. Stay on this screen.');
  });

  it('keeps Start calls again in place after a break, disabled, with the reason; A does nothing', async () => {
    hold.access = { 'tenant-1': AGENT_VIEW };
    await mounted();
    await frames({ event: 'agent_state', state: 'break', since: '2026-12-13T15:00:00.000Z', break_reason: 'tea' });
    const startCalls = screen.getByTestId('start-calls') as HTMLButtonElement;
    expect(startCalls.disabled).toBe(true);
    expect(startCalls.getAttribute('title')).toBe('Not available while on hold');
    act(() => { fireEvent.keyDown(document.body, { key: 'a' }); });
    await act(async () => {});
    expect(mocks.setAgentAvailable).not.toHaveBeenCalled();
  });

  it('shows the wrap-up Redial disabled with the reason, and pressing it sends nothing (TA4)', async () => {
    hold.access = { 'tenant-1': AGENT_VIEW };
    await mounted();
    await frames(
      { event: 'reserved', attempt: ATTEMPT },
      { event: 'agent_state', state: 'reserved', since: '2026-12-13T15:00:00.000Z' },
      { event: 'bridged', attempt_id: 'att-1', bridged_at: '2026-12-13T15:00:04.000Z' },
      { event: 'agent_state', state: 'on_call', since: '2026-12-13T15:00:04.000Z' },
    );
    await frames(
      { event: 'released', attempt_id: 'att-1', reason: 'remote_hangup', requires_disposition: true, message: 'Call ended.' },
      { event: 'agent_state', state: 'wrapup', since: '2026-12-13T15:00:30.000Z' },
      {
        event: 'wrapup',
        wrapup: {
          attempt_id: 'att-1', ends_at: null, requires_disposition: true, disposition_submitted: false,
          auto_return: false, held_reason: 'disposition_required', redial_remaining: 2,
        },
      },
    );
    const redial = screen.getByTestId('wrapup-redial') as HTMLButtonElement;
    expect(redial.disabled).toBe(true);
    expect(redial.getAttribute('title')).toBe('Not available while on hold');
    await act(async () => { fireEvent.click(redial); });
    expect(mocks.redialFromWrapup).not.toHaveBeenCalled();
  });

  it('with the account active, Start work is on and starts work', async () => {
    await mounted();
    expect(startWork().disabled).toBe(false);
    expect(startWork().getAttribute('title')).toBeNull();
    await act(async () => { fireEvent.click(startWork()); });
    expect(mocks.setAgentAvailable).toHaveBeenCalledTimes(1);
  });
});
