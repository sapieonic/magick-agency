import { StrictMode } from 'react';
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
  markContactDnc: vi.fn(),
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
import { CUE_VOLUME_HINT } from '../../components/agency/CueSettings';
import { RINGBACK_AFTER_RESERVED_MS } from '../../utils/agencyRingback';
import { RINGBACK_CYCLE_MS } from '../../utils/softphone/ringback';
import { stubStationMicrophone } from '../helpers/stationDevices';
import { FakeSocket, latestSocket as latest } from '../helpers/fakeSocket';
import type { AgencyReservedAttempt, AgencySessionBootstrap } from '../../types/agency';

/**
 * The station's ringback (AS25) on the real page: "Go available" unlocks the cue context, the
 * frames start and stop the ring, and what was played is read off the `AudioContext` double as
 * one ordered log of oscillators started and stopped, by pitch. 400 and 450 Hz are the ring;
 * 523 the knocks; 660 and 990 connect.
 */

const log: string[] = [];

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  state: AudioContextState = 'running';
  currentTime = 0;
  sampleRate = 48_000;
  destination = { kind: 'destination' } as unknown as AudioNode;
  readonly options: AudioContextOptions | undefined;

  constructor(options?: AudioContextOptions) {
    this.options = options;
    FakeAudioContext.instances.push(this);
  }
  /** The cue context is the one built with no options (the capture and playback ones set a rate). */
  static cueContexts(): FakeAudioContext[] {
    return FakeAudioContext.instances.filter((c) => c.options === undefined);
  }
  createOscillator(): OscillatorNode {
    let hz = 0;
    const cue = this.options === undefined;
    return {
      type: 'sine',
      frequency: {
        set value(v: number) {
          hz = v;
        },
        get value() {
          return hz;
        },
        setValueAtTime: (v: number) => {
          hz = v;
        },
      },
      connect: () => undefined,
      disconnect: () => undefined,
      start: () => log.push(`${cue ? '' : 'other:'}start ${hz}`),
      stop: () => log.push(`${cue ? '' : 'other:'}stop ${hz}`),
      onended: null,
    } as unknown as OscillatorNode;
  }
  createGain(): GainNode {
    const param = {
      value: 1,
      setValueAtTime: () => undefined,
      linearRampToValueAtTime: () => undefined,
      cancelScheduledValues: () => undefined,
    };
    return { gain: param, connect: () => undefined, disconnect: () => undefined } as unknown as GainNode;
  }
  createBuffer(): AudioBuffer {
    return {} as AudioBuffer;
  }
  createBufferSource(): AudioBufferSourceNode {
    return { connect: () => undefined, start: () => undefined } as unknown as AudioBufferSourceNode;
  }
  resume(): Promise<void> {
    return Promise.resolve();
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
  private readonly listeners: Array<() => void> = [];
  addEventListener(type: string, fn: () => void): void {
    if (type === 'statechange') this.listeners.push(fn);
  }
  /** What a browser does when the context is suspended or resumed under the page. */
  changeState(state: AudioContextState): void {
    this.state = state;
    for (const fn of this.listeners) fn();
  }
}

const ATTEMPT: AgencyReservedAttempt = {
  attempt_id: 'att-1',
  campaign_id: 'camp-1',
  campaign_name: 'Renewals',
  contact_id: 'c-1',
  phone_e164: '+919876543210',
  caller_id: '+911234567890',
  attempt_number: 1,
  context: {},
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

let microphone: ReturnType<typeof stubStationMicrophone>;
beforeEach(() => {
  microphone = stubStationMicrophone();
  FakeSocket.instances = [];
  FakeAudioContext.instances = [];
  log.length = 0;
  Object.values(mocks).forEach((m) => m.mockReset());
  mocks.useTenant.mockReturnValue({ tenantId: 'tenant-1', accountId: 'account-1' });
  mocks.createAgencySession.mockResolvedValue(BOOTSTRAP);
  mocks.setAgentAvailable.mockResolvedValue(undefined);
  mocks.saveAttemptNotes.mockResolvedValue({ saved: false, refusal: 'not_hydrated' });
  vi.stubGlobal('WebSocket', FakeSocket as unknown as typeof WebSocket);
  vi.stubGlobal('AudioContext', FakeAudioContext as unknown as typeof AudioContext);
  window.localStorage.clear();
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  microphone.restore();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  window.localStorage.clear();
});

async function mounted(bootstrap: AgencySessionBootstrap = BOOTSTRAP, { strict = false } = {}) {
  mocks.createAgencySession.mockResolvedValue(bootstrap);
  const page = (
    <MemoryRouter initialEntries={['/app/agency/console?campaign=camp-1']}>
      <AgentConsolePage />
    </MemoryRouter>
  );
  // `main.tsx` mounts the app under StrictMode: every effect runs setup → cleanup → setup.
  const view = render(strict ? <StrictMode>{page}</StrictMode> : page);
  await act(async () => {});
  await act(async () => {
    latest().open();
  });
  return view;
}

/** "Go available" from the keyboard: the gesture that unlocks the cue context. */
async function goAvailable() {
  act(() => {
    fireEvent.keyDown(document.activeElement ?? document, { key: 'a' });
  });
  await act(async () => {});
  act(() => latest().emit({ event: 'ready', session_id: 'sess-1', state: 'available' }));
}

const emit = (frame: unknown) => act(() => latest().emit(frame));
const advance = (ms: number) => act(() => {
  vi.advanceTimersByTime(ms);
});
const dial = (ringing: boolean, n = 0) => ({ event: 'dial_activity', campaign_id: 'camp-1', ringing, unanswered_in_a_row: n });
const ringStarts = () => log.filter((l) => l === 'start 400' || l === 'start 450').length;

function openSound() {
  act(() => {
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
  });
  act(() => {
    fireEvent.click(screen.getByTestId('station-menu-sound'));
  });
  advance(60);
}

describe('AgentConsolePage — the ringback (AS25)', () => {
  it('rings into the cue context "Go available" unlocked, and only there', async () => {
    await mounted();
    // Before the gesture there is no cue context: a ringing dial makes no sound.
    act(() => latest().emit({ event: 'ready', session_id: 'sess-1', state: 'available' }));
    emit(dial(true));
    expect(FakeAudioContext.cueContexts()).toHaveLength(0);
    expect(ringStarts()).toBe(0);
    emit(dial(false, 1));
    emit({ event: 'agent_state', state: 'offline', since: '2026-12-19T10:00:00.000Z' });

    await goAvailable();
    expect(FakeAudioContext.cueContexts()).toHaveLength(1);
    emit(dial(true));
    expect(log).toEqual(['start 400', 'start 450']);
    // Its cycle runs on one pair: no new oscillators per ring.
    advance(RINGBACK_CYCLE_MS * 2);
    expect(log).toEqual(['start 400', 'start 450']);
    emit(dial(false, 1));
    expect(log).toEqual(['start 400', 'start 450', 'stop 400', 'stop 450']);
    expect(log.some((l) => l.startsWith('other:'))).toBe(false);
  });

  it('still rings after StrictMode’s double mount (its cleanup disposes the ringback once)', async () => {
    await mounted(BOOTSTRAP, { strict: true });
    await goAvailable();
    emit(dial(true));
    expect(log).toEqual(['start 400', 'start 450']);
    emit(dial(false, 1));
    expect(log).toEqual(['start 400', 'start 450', 'stop 400', 'stop 450']);
  });

  it('late binding answered: the ring stops before connect starts', async () => {
    await mounted();
    await goAvailable();
    emit(dial(true));
    emit({ event: 'reserved', attempt: ATTEMPT });
    emit({ event: 'bridged', attempt_id: 'att-1', bridged_at: '2026-12-19T10:00:00.000Z' });
    advance(RINGBACK_AFTER_RESERVED_MS + RINGBACK_CYCLE_MS);
    expect(log).toEqual(['start 400', 'start 450', 'stop 400', 'stop 450', 'start 660', 'stop 660', 'start 990', 'stop 990']);
  });

  it('early binding: knocks, then the ring, then bridged stops it before connect', async () => {
    await mounted();
    await goAvailable();
    emit({ event: 'reserved', attempt: ATTEMPT });
    advance(RINGBACK_AFTER_RESERVED_MS);
    const knocks = log.filter((l) => l === 'start 523').length;
    expect(knocks).toBe(3);
    expect(log.slice(-2)).toEqual(['start 400', 'start 450']);
    log.length = 0;
    emit({ event: 'bridged', attempt_id: 'att-1', bridged_at: '2026-12-19T10:00:05.000Z' });
    expect(log.slice(0, 3)).toEqual(['stop 400', 'stop 450', 'start 660']);
  });

  it('the cue volume set to 0 mid-ring stops it at once', async () => {
    await mounted();
    await goAvailable();
    emit(dial(true));
    openSound();
    act(() => {
      fireEvent.change(screen.getByLabelText('Cue volume'), { target: { value: '0' } });
    });
    expect(log).toEqual(['start 400', 'start 450', 'stop 400', 'stop 450']);
  });

  it('the cue volume set to 0 and raised again while the dial still rings: the ring comes back at once (QA, 21 Dec)', async () => {
    await mounted();
    await goAvailable();
    emit(dial(true));
    openSound();
    const slider = screen.getByLabelText('Cue volume');
    act(() => {
      fireEvent.change(slider, { target: { value: '0' } });
    });
    act(() => {
      fireEvent.change(slider, { target: { value: '60' } });
    });
    expect(log).toEqual(['start 400', 'start 450', 'stop 400', 'stop 450', 'start 400', 'start 450']);
    // The dial's own end still ends it, and the next dial rings afresh.
    emit(dial(false, 1));
    expect(log.slice(-2)).toEqual(['stop 400', 'stop 450']);
    act(() => {
      fireEvent.change(slider, { target: { value: '0' } });
    });
    act(() => {
      fireEvent.change(slider, { target: { value: '80' } });
    });
    expect(ringStarts()).toBe(4);
    emit(dial(true));
    expect(ringStarts()).toBe(6);
  });

  it('early binding: muted through the knocks, raised mid-ring, the ring sounds until bridged', async () => {
    await mounted();
    await goAvailable();
    openSound();
    act(() => {
      fireEvent.change(screen.getByLabelText('Cue volume'), { target: { value: '0' } });
    });
    emit({ event: 'reserved', attempt: ATTEMPT });
    advance(RINGBACK_AFTER_RESERVED_MS + 500);
    expect(ringStarts()).toBe(0);
    // The call's screen replaced the station's: the agent opens the sheet again on it.
    openSound();
    act(() => {
      fireEvent.change(screen.getByLabelText('Cue volume'), { target: { value: '50' } });
    });
    expect(ringStarts()).toBe(2);
    log.length = 0;
    emit({ event: 'bridged', attempt_id: 'att-1', bridged_at: '2026-12-19T10:00:05.000Z' });
    expect(log.slice(0, 3)).toEqual(['stop 400', 'stop 450', 'start 660']);
  });

  it('a cue context suspended mid-ring silences it, and running again resumes it while the dial rings', async () => {
    await mounted();
    await goAvailable();
    emit(dial(true));
    const [ctx] = FakeAudioContext.cueContexts();
    act(() => ctx!.changeState('suspended'));
    expect(log).toEqual(['start 400', 'start 450', 'stop 400', 'stop 450']);
    act(() => ctx!.changeState('running'));
    expect(ringStarts()).toBe(4);
    emit(dial(false, 1));
    act(() => ctx!.changeState('suspended'));
    act(() => ctx!.changeState('running'));
    expect(ringStarts()).toBe(4);
  });

  it('call tones off on the campaign (AS24): no ring', async () => {
    await mounted({ ...BOOTSTRAP, call_tones: false });
    await goAvailable();
    emit(dial(true));
    emit({ event: 'reserved', attempt: ATTEMPT });
    advance(RINGBACK_AFTER_RESERVED_MS + RINGBACK_CYCLE_MS);
    expect(ringStarts()).toBe(0);
  });

  it('the Sound sheet says the ringing tone is among what the volume sets', async () => {
    await mounted();
    await goAvailable();
    openSound();
    expect(screen.getByText(CUE_VOLUME_HINT)).toBeTruthy();
    expect(CUE_VOLUME_HINT).toBe('Ring, connect and hang-up cues, and a ringing tone while a customer’s phone rings for you.');
  });
});
