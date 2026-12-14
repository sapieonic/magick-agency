import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, act, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const mocks = vi.hoisted(() => ({
  createAgencySession: vi.fn(),
  mintStationToken: vi.fn(),
  setAgentAvailable: vi.fn(),
  setAgentBreak: vi.fn(),
  cancelQueuedBreak: vi.fn(),
  submitDisposition: vi.fn(),
  saveAttemptNotes: vi.fn(),
  hangupAttempt: vi.fn(),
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
}));
vi.mock('../../api/agencyStats', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/agencyStats')>()),
  getMyStats: mocks.getMyStats,
  getMyDay: mocks.getMyDay,
}));
vi.mock('../../contexts/TenantContext', () => ({ useTenant: mocks.useTenant }));
const analytics = vi.hoisted(() => ({ trackAgencyDispositionFailed: vi.fn() }));
vi.mock('../../analytics/events', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../analytics/events')>()),
  trackAgencyDispositionFailed: analytics.trackAgencyDispositionFailed,
}));
vi.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'u-1', display_name: 'Sunita Yadav', email: 's@example.com', avatar_url: null } }),
}));

import AgentConsolePage from '../../pages/agency/AgentConsolePage';
import { LAST_CALL_AUTO_CLOSED, STATION_COPY, saveRefusedLine } from '../../utils/agency/stationCopy';
import { FakeSocket, latestSocket as latest } from '../helpers/fakeSocket';
import { stubStationMicrophone } from '../helpers/stationDevices';
import { ApiError } from '../../api/client';
import type { AgencyReservedAttempt, AgencySessionBootstrap } from '../../types/agency';

/**
 * Save on What happened? when the server says no (the stuck "What happened?" screen): each refusal
 * is told by its own code, a refusal no retry can change closes Save for real, a lost connection
 * or a server error stays retryable, an answer that the same outcome is already saved is a save,
 * and a held key is one press. Driven through real frames and real key events.
 */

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
  analytics.trackAgencyDispositionFailed.mockReset();
  mocks.useTenant.mockReturnValue({ tenantId: 'tenant-1', accountId: 'account-1', role: 'agent' });
  mocks.createAgencySession.mockResolvedValue(BOOTSTRAP);
  mocks.setAgentAvailable.mockResolvedValue(undefined);
  mocks.saveAttemptNotes.mockResolvedValue({ saved: false, refusal: 'not_hydrated' });
  mocks.setAgentBreak.mockResolvedValue({ session_id: 'sess-1', state: 'wrapup', pending_state: 'break', break_reason: 'tea' });
  mocks.submitDisposition.mockResolvedValue({ attempt_id: 'att-1', contact_id: 'c-1', disposition_code: 'ptp', contact_state: 'completed', next_attempt_at: null, agent_state: 'available' });
  mocks.getMyStats.mockResolvedValue({ totals: { attempts: 61, connected: 42, talk_seconds: 6720, successes: 12 }, buckets: [] });
  // A server without my-day (404): the station falls back to my-stats, as phase 0 read.
  mocks.getMyDay.mockRejectedValue(new ApiError(404, { error: 'Not Found' }));
  vi.stubGlobal('WebSocket', FakeSocket as unknown as typeof WebSocket);
});

afterEach(() => {
  cleanup();
  microphone.restore();
  vi.unstubAllGlobals();
});

async function mounted() {
  const view = render(
    <MemoryRouter initialEntries={['/station?campaign=camp-1']}>
      <AgentConsolePage />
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

async function whatHappened() {
  await mounted();
  await frames(
    { event: 'reserved', attempt: ATTEMPT },
    { event: 'agent_state', state: 'reserved', since: '2026-11-20T10:00:00.000Z' },
    { event: 'bridged', attempt_id: 'att-1', bridged_at: '2026-11-20T10:00:04.000Z' },
    { event: 'agent_state', state: 'on_call', since: '2026-11-20T10:00:04.000Z' },
  );
  await frames(
    { event: 'released', attempt_id: 'att-1', reason: 'remote_hangup', requires_disposition: true, message: 'x' },
    { event: 'agent_state', state: 'wrapup', since: '2026-11-20T10:02:00.000Z' },
  );
}

const save = () => screen.getByTestId('save-next') as HTMLButtonElement;

/** What happened? with Call later picked for tomorrow 10:00: Save can send. */
async function readyToSave() {
  await whatHappened();
  fireEvent.click(screen.getByTestId('outcome-later'));
  fireEvent.click(screen.getByRole('button', { name: 'In 1 hour' }));
  expect(save().getAttribute('aria-disabled')).toBeNull();
}

async function pressSave() {
  await act(async () => {
    fireEvent.click(save());
  });
}

describe('a save the server refuses for good', () => {
  it('a call the system closed: says so, really disables Save, and reports the server’s code', async () => {
    mocks.submitDisposition.mockRejectedValue(
      new ApiError(409, { error: 'Conflict', code: 'attempt_auto_closed', message: 'closed' }),
    );
    await readyToSave();
    await pressSave();

    expect(screen.getByTestId('pad-rejection').textContent).toBe(saveRefusedLine('attempt_auto_closed'));
    // Not "something else is saved": that is a different fact, and not the agent's.
    expect(screen.getByTestId('pad-rejection').textContent).not.toMatch(/already saved|Something else/);
    // Disabled for real, not just faded: it takes no focus and no press.
    expect(save().disabled).toBe(true);
    expect(analytics.trackAgencyDispositionFailed).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'rejected', code: 'attempt_auto_closed' }),
    );

    // The pad takes no other answer either: a tile picked now could never be saved.
    fireEvent.click(screen.getByTestId('outcome-refused'));
    expect(screen.getByTestId('outcome-later').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('outcome-refused').getAttribute('aria-pressed')).toBe('false');

    // No way round it: the button, Enter and Ctrl+Enter send nothing more.
    await pressSave();
    act(() => {
      fireEvent.keyDown(document.body, { key: 'Enter' });
      fireEvent.keyDown(document.body, { key: 'Enter', ctrlKey: true });
    });
    await act(async () => {});
    expect(mocks.submitDisposition).toHaveBeenCalledTimes(1);

    // The server has let the agent go; the next screen says why the call went unsaved.
    await frames({ event: 'agent_state', state: 'available', since: '2026-11-20T10:30:00.000Z' });
    expect(screen.getByTestId('lost-disposition').textContent).toBe(LAST_CALL_AUTO_CLOSED);
    // And the next call retires it.
    await frames(
      { event: 'reserved', attempt: { ...ATTEMPT, attempt_id: 'att-2' } },
      { event: 'agent_state', state: 'reserved', since: '2026-11-20T10:31:00.000Z' },
    );
    await frames(
      { event: 'released', attempt_id: 'att-2', reason: 'no_answer', requires_disposition: false, message: 'x' },
      { event: 'agent_state', state: 'available', since: '2026-11-20T10:31:30.000Z' },
    );
    expect(screen.queryByTestId('lost-disposition')).toBeNull();
  });

  it('a different outcome already saved: names it, closes Save, and reports `already_dispositioned`', async () => {
    mocks.submitDisposition.mockRejectedValue(
      new ApiError(409, { error: 'Conflict', code: 'already_dispositioned', message: 'x', disposition_code: 'refused' }),
    );
    await readyToSave();
    await pressSave();

    expect(screen.getByTestId('pad-rejection').textContent).toBe('What happened is already saved for this call: Refused.');
    expect(save().disabled).toBe(true);
    expect(analytics.trackAgencyDispositionFailed).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'conflict', code: 'already_dispositioned' }),
    );
  });

  it('time over, then a final refusal: the banner no longer says to press Save', async () => {
    mocks.submitDisposition.mockRejectedValue(
      new ApiError(409, { error: 'Conflict', code: 'already_dispositioned', message: 'x', disposition_code: 'refused' }),
    );
    await readyToSave();
    // The time runs out: the server ends the countdown and says why the agent is held.
    await frames({
      event: 'wrapup',
      wrapup: { attempt_id: 'att-1', ends_at: null, requires_disposition: true, disposition_submitted: false, auto_return: false, held_reason: 'disposition_required' },
    });
    expect(screen.getByTestId('time-over').textContent).toBe(STATION_COPY.timeOverBanner);

    await pressSave();

    expect(save().disabled).toBe(true);
    expect(screen.getByTestId('pad-rejection').textContent).toBe('What happened is already saved for this call: Refused.');
    expect(screen.queryByTestId('time-over')).toBeNull();
  });

  it('the same outcome already saved (another tab, a lost answer) is a save, not a refusal', async () => {
    mocks.submitDisposition.mockRejectedValue(
      new ApiError(409, { error: 'Conflict', code: 'already_dispositioned', message: 'x', disposition_code: 'later' }),
    );
    await readyToSave();
    await pressSave();

    expect(screen.queryByTestId('pad-rejection')).toBeNull();
    expect(save().textContent).toContain(STATION_COPY.saved);
    expect(analytics.trackAgencyDispositionFailed).not.toHaveBeenCalled();
  });
});

describe('a save that can still go through stays open', () => {
  it.each([
    ['the connection dropped', () => new TypeError('Failed to fetch')],
    ['the server failed', () => new ApiError(503, { error: 'Service Unavailable', message: 'x' })],
  ])('%s: says try again, and the next press sends again', async (_label, error) => {
    mocks.submitDisposition.mockRejectedValueOnce(error());
    await readyToSave();
    await pressSave();

    expect(screen.getByTestId('pad-rejection').textContent).toBe(saveRefusedLine(null));
    expect(save().disabled).toBe(false);

    await pressSave();
    expect(mocks.submitDisposition).toHaveBeenCalledTimes(2);
    expect(save().textContent).toContain(STATION_COPY.saved);
  });
});

describe('a held key is one press', () => {
  // Each failure below is retryable, so without the repeat check every auto-repeat of a held
  // key was one more save sent.
  it('a held Enter saves once', async () => {
    mocks.submitDisposition.mockRejectedValue(new ApiError(503, { error: 'Service Unavailable' }));
    await readyToSave();
    await act(async () => {
      fireEvent.keyDown(document.body, { key: 'Enter' });
    });
    await act(async () => {
      fireEvent.keyDown(document.body, { key: 'Enter', repeat: true });
      fireEvent.keyDown(document.body, { key: 'Enter', repeat: true });
    });
    expect(mocks.submitDisposition).toHaveBeenCalledTimes(1);
    // A fresh press is a new press.
    await act(async () => {
      fireEvent.keyDown(document.body, { key: 'Enter' });
    });
    expect(mocks.submitDisposition).toHaveBeenCalledTimes(2);
  });

  it('a held Ctrl+Enter saves once, outside the note and inside it', async () => {
    mocks.submitDisposition.mockRejectedValue(new ApiError(503, { error: 'Service Unavailable' }));
    await readyToSave();
    await act(async () => {
      fireEvent.keyDown(document.body, { key: 'Enter', ctrlKey: true });
    });
    await act(async () => {
      fireEvent.keyDown(document.body, { key: 'Enter', ctrlKey: true, repeat: true });
    });
    expect(mocks.submitDisposition).toHaveBeenCalledTimes(1);

    const note = screen.getByTestId('note-card').querySelector('textarea')!;
    await act(async () => {
      fireEvent.keyDown(note, { key: 'Enter', ctrlKey: true, repeat: true });
      fireEvent.keyDown(note, { key: 'Enter', metaKey: true, repeat: true });
    });
    expect(mocks.submitDisposition).toHaveBeenCalledTimes(1);
    await act(async () => {
      fireEvent.keyDown(note, { key: 'Enter', ctrlKey: true });
    });
    expect(mocks.submitDisposition).toHaveBeenCalledTimes(2);
  });
});
