import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, act, within } from '@testing-library/react';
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
}));
vi.mock('../../api/agency', () => mocks);
vi.mock('../../contexts/TenantContext', () => ({ useTenant: mocks.useTenant }));
vi.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 'u-1', display_name: 'Asha Kumar', email: 'asha@example.com', avatar_url: null },
  }),
}));

import AgentConsolePage from '../../pages/agency/AgentConsolePage';
import { STATION_COPY } from '../../utils/agency/stationCopy';
import { stubStationMicrophone } from '../helpers/stationDevices';
import { FakeSocket, latestSocket as latest } from '../helpers/fakeSocket';
import type { AgencyReservedAttempt, AgencySessionBootstrap } from '../../types/agency';

/**
 * Ring first at the station (AS21): a predictive campaign's dials ring with no agent, and the
 * customer goes to the agent who has waited longest when they answer. The waiting screen says the
 * calls ring for the team and that the customer shows when they answer.
 *
 * Every test drives the frames the server sends, in its order:
 *  - `ready{available, team_dial_activity}` on a predictive campaign (its presence says so),
 *    nothing of it on a power campaign;
 *  - `team_dial_activity{ringing}` on a change, to available agents only;
 *  - the answer: `reserved` → `bridged` to the agent picked (no `agent_state` for reserved or
 *    on_call); the others get `team_dial_activity{!ringing}` when nothing else rings.
 * No `agent_state` is invented to move the screen.
 */

const ATTEMPT: AgencyReservedAttempt = {
  attempt_id: 'att-1',
  campaign_id: 'camp-1',
  campaign_name: 'Renewals',
  contact_id: 'c-1',
  phone_e164: '+919876543210',
  caller_id: '+911234567890',
  attempt_number: 1,
  context: { 'First Name': 'Asha' },
  prior_attempts: [],
};

const BOOTSTRAP: AgencySessionBootstrap = {
  session_id: 'sess-1',
  campaign_id: 'camp-1',
  campaign_name: 'Renewals',
  agent_user_id: 'u-1',
  state: 'offline',
  campaign_status: 'running',
  station_ws_url: '/proxy/agency/station/sess-1?token=t1',
  disposition_catalog: [{ code: 'sale', label: 'Sale' }],
  wrapup_seconds: 30,
  wrapup_auto_return: true,
  record_calls: false,
  break_reasons: [{ code: 'lunch', label: 'Lunch' }],
  context_display: {},
  intervals: {
    heartbeat_ms: 10_000,
    heartbeat_grace_ms: 30_000,
    reservation_lease_ms: 10_000,
    countdown_ms: 3000,
  },
};

const team = (ringing: boolean, campaignId = 'camp-1') => ({ event: 'team_dial_activity', campaign_id: campaignId, ringing });

let microphone: ReturnType<typeof stubStationMicrophone>;
beforeEach(() => {
  microphone = stubStationMicrophone();
  FakeSocket.instances = [];
  Object.values(mocks).forEach((m) => m.mockReset());
  mocks.useTenant.mockReturnValue({ tenantId: 'tenant-1', accountId: 'account-1' });
  mocks.createAgencySession.mockResolvedValue(BOOTSTRAP);
  mocks.setAgentAvailable.mockResolvedValue(undefined);
  mocks.saveAttemptNotes.mockResolvedValue({ saved: false, refusal: 'not_hydrated' });
  vi.stubGlobal('WebSocket', FakeSocket as unknown as typeof WebSocket);
});

afterEach(() => {
  cleanup();
  microphone.restore();
  vi.unstubAllGlobals();
});

/** Joined, socket open, `ready` says available (with `extra` on it). */
async function available(extra: Record<string, unknown> = {}) {
  const view = render(
    <MemoryRouter initialEntries={['/app/agency/console?campaign=camp-1']}>
      <AgentConsolePage />
    </MemoryRouter>,
  );
  await act(async () => {});
  await act(async () => {
    latest().open();
  });
  await act(async () => {
    latest().emit({ event: 'ready', session_id: 'sess-1', state: 'available', ...extra });
  });
  return view;
}

async function emit(...frames: unknown[]) {
  await act(async () => {
    for (const frame of frames) latest().emit(frame);
  });
}

const panel = () => screen.getByTestId('station-body');
const headline = () => within(panel()).getByTestId('waiting-headline').textContent;
const subtitle = () => screen.getByTestId('band-subtitle').textContent;
const teamLine = () => within(panel()).queryByTestId('team-line')?.textContent ?? null;
const band = () => screen.getByTestId('station-band').textContent;

describe('the waiting screen on a predictive campaign says the calls ring for the team (AS21)', () => {
  it('nothing ringing: the usual headline, and the card says how calls come', async () => {
    await available({ team_dial_activity: { ringing: false } });
    expect(screen.getByTestId('band-title').textContent).toBe(STATION_COPY.readyTitle);
    expect(headline()).toBe(STATION_COPY.nextCallComing);
    expect(teamLine()).toBe(STATION_COPY.teamQuietLine);
    expect(subtitle()).toBe(STATION_COPY.readySubtitle);
  });

  it('calls ringing for the team: said in the card, never in the band\'s live region, with nothing about any customer', async () => {
    await available({ team_dial_activity: { ringing: false } });
    const liveRegion = screen.getByTestId('station-band');
    expect(liveRegion.getAttribute('aria-live')).toBe('polite');
    const announced = band();
    await emit(team(true));
    expect(headline()).toBe(STATION_COPY.teamRinging);
    expect(teamLine()).toBe(STATION_COPY.teamRingingLine);
    // The live region's text does not move with the team's value: nothing is read aloud.
    expect(band()).toBe(announced);
    expect(liveRegion.textContent).not.toContain(STATION_COPY.teamRingingLine);
    expect(screen.queryByText(ATTEMPT.phone_e164)).toBeNull();
    // Nothing rings any more: back to the quiet words, and still nothing announced.
    await emit(team(false));
    expect(headline()).toBe(STATION_COPY.nextCallComing);
    expect(teamLine()).toBe(STATION_COPY.teamQuietLine);
    expect(band()).toBe(announced);
  });

  it('the agent is picked at the answer: the call comes, as on any campaign', async () => {
    await available({ team_dial_activity: { ringing: true } });
    expect(headline()).toBe(STATION_COPY.teamRinging);
    await emit({ event: 'reserved', attempt: ATTEMPT });
    expect(screen.getByTestId('band-title').textContent).toBe(STATION_COPY.comingTitle);
    expect(screen.queryByTestId('waiting-headline')).toBeNull();
  });

  it('a reconnect while calls ring says so at once', async () => {
    await available({ team_dial_activity: { ringing: true } });
    expect(headline()).toBe(STATION_COPY.teamRinging);
    expect(teamLine()).toBe(STATION_COPY.teamRingingLine);
  });

  it('a frame for another campaign is dropped', async () => {
    await available({ team_dial_activity: { ringing: false } });
    await emit(team(true, 'camp-other'));
    expect(headline()).toBe(STATION_COPY.nextCallComing);
  });

  it('a frame naming no campaign is dropped, as the app drops it', async () => {
    await available({ team_dial_activity: { ringing: false } });
    await emit({ event: 'team_dial_activity', ringing: true });
    expect(headline()).toBe(STATION_COPY.nextCallComing);
    expect(teamLine()).toBe(STATION_COPY.teamQuietLine);
  });
});

describe('a switch of mode while paused, said by the resume\'s campaign_state (AS21)', () => {
  const state = (status: string, reason: string, dialling_mode?: string) => ({
    event: 'campaign_state', campaign_id: 'camp-1', status, reason, dialing: status === 'running', message: '',
    ...(dialling_mode ? { dialling_mode } : {}),
  });

  it('resumed as power: the team words go, and a later team frame is not taken', async () => {
    await available({ team_dial_activity: { ringing: true } });
    await emit(state('paused', 'paused_by_supervisor'));
    expect(teamLine()).not.toBeNull();
    await emit(state('running', 'resumed', 'power'));
    expect(headline()).toBe(STATION_COPY.nextCallComing);
    expect(teamLine()).toBeNull();
    await emit(team(true));
    expect(headline()).toBe(STATION_COPY.nextCallComing);
    expect(teamLine()).toBeNull();
  });

  it('resumed as predictive: the team words start, quiet, and later frames are taken', async () => {
    await available();
    expect(teamLine()).toBeNull();
    await emit(state('running', 'resumed', 'predictive'));
    expect(teamLine()).toBe(STATION_COPY.teamQuietLine);
    await emit(team(true));
    expect(headline()).toBe(STATION_COPY.teamRinging);
  });

  it('paused while a call rang, then resumed as predictive: not ringing, though no `false` came between', async () => {
    await available({ team_dial_activity: { ringing: false } });
    await emit(team(true));
    expect(headline()).toBe(STATION_COPY.teamRinging);
    // Paused while it rings: pacing lets the campaign go and sends no closing `false` (an older server).
    await emit(state('paused', 'paused_by_supervisor', 'predictive'));
    await emit(state('running', 'resumed', 'predictive'));
    expect(headline()).toBe(STATION_COPY.nextCallComing);
    expect(teamLine()).toBe(STATION_COPY.teamQuietLine);
    // A ring after the resume is said as ever.
    await emit(team(true));
    expect(headline()).toBe(STATION_COPY.teamRinging);
  });

  it('a frame with no mode (an older server) keeps what ready said', async () => {
    await available({ team_dial_activity: { ringing: true } });
    await emit(state('running', 'resumed'));
    expect(headline()).toBe(STATION_COPY.teamRinging);
  });
});

describe('a power campaign keeps its words', () => {
  it('no team words without `ready.team_dial_activity`, even if a team frame arrives', async () => {
    await available();
    expect(headline()).toBe(STATION_COPY.nextCallComing);
    expect(subtitle()).toBe(STATION_COPY.readySubtitle);
    expect(teamLine()).toBeNull();
    await emit(team(true));
    expect(headline()).toBe(STATION_COPY.nextCallComing);
    expect(subtitle()).toBe(STATION_COPY.readySubtitle);
    expect(teamLine()).toBeNull();
  });
});

describe('the call screen on a predictive campaign says the customer is waiting (AS22)', () => {
  const bridged = (msAgo: number) => ({ event: 'bridged', attempt_id: 'att-1', bridged_at: new Date(Date.now() - msAgo).toISOString() });
  const campaignState = (status: string, reason: string, dialling_mode?: string) => ({
    event: 'campaign_state', campaign_id: 'camp-1', status, reason, dialing: status === 'running', message: '',
    ...(dialling_mode ? { dialling_mode } : {}),
  });

  it('one line for the call’s first seconds: greet them now', async () => {
    await available({ team_dial_activity: { ringing: true } });
    await emit({ event: 'reserved', attempt: ATTEMPT }, bridged(0));
    expect(screen.getByTestId('greet-now-body').textContent).toBe('The customer is already on the line. Greet them now.');
    expect(STATION_COPY.greetNow).toBe('The customer is already on the line. Greet them now.');
  });

  it('not once the first seconds have passed (a reconnect mid-call)', async () => {
    await available({ team_dial_activity: { ringing: true } });
    await emit({ event: 'reserved', attempt: ATTEMPT }, bridged(30_000));
    expect(screen.getByTestId('talk-timer')).toBeTruthy();
    expect(screen.queryByTestId('greet-now')).toBeNull();
  });

  it('never on a power campaign', async () => {
    await available();
    await emit({ event: 'reserved', attempt: ATTEMPT }, bridged(0));
    expect(screen.getByTestId('talk-timer')).toBeTruthy();
    expect(screen.queryByTestId('greet-now')).toBeNull();
  });

  it('never after a switch to power (campaign_state names the mode)', async () => {
    await available({ team_dial_activity: { ringing: false } });
    await emit(campaignState('paused', 'paused_by_supervisor'), campaignState('running', 'resumed', 'power'));
    await emit({ event: 'reserved', attempt: ATTEMPT }, bridged(0));
    expect(screen.getByTestId('talk-timer')).toBeTruthy();
    expect(screen.queryByTestId('greet-now')).toBeNull();
  });
});
