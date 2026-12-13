import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';
import type { TenantAccessView } from '@magick-agency/contracts/api/platform/tenant-access';

/**
 * TenantAccessContext (docs/tenant-access.md TA14, TA16): the current tenant's hold from the
 * session's `access` map; a disagreeing signal re-reads the session ONCE, debounced; an agreeing
 * one does not; the station frame shows at once and holds until the next session read; focus
 * re-reads while held; outside the provider the hook answers "not on hold".
 */
const mocks = vi.hoisted(() => ({
  useAuth: vi.fn(),
  useTenant: vi.fn(),
}));

vi.mock('../../contexts/AuthContext', () => ({ useAuth: mocks.useAuth }));
vi.mock('../../contexts/TenantContext', () => ({ useTenant: mocks.useTenant }));

import {
  REFRESH_DEBOUNCE_MS,
  TenantAccessProvider,
  signalDisagrees,
  useTenantAccess,
} from '../../contexts/TenantAccessContext';
import { emitTenantAccessSignal, noteTenantAccessHeader, resetTenantAccessSignal } from '../../api/tenantAccessSignal';

const T1 = 'ten_1';
const VERSION = 1765638000000;

function held(over: Partial<TenantAccessView> = {}): TenantAccessView {
  return {
    level: 'read_only',
    since: '2026-12-13T15:00:00.000Z',
    message: 'Your organisation’s account is on hold.',
    reason: null,
    audience: 'staff',
    version: VERSION,
    ...over,
  };
}

let refreshSession: ReturnType<typeof vi.fn>;

function auth(access: Record<string, TenantAccessView> | undefined, user: unknown = { id: 'u1' }) {
  return { user, access, refreshSession };
}

let stationApply: ((view: TenantAccessView | null) => void) | null = null;

function Probe() {
  const { view, readOnly, applyStationAccess } = useTenantAccess();
  stationApply = applyStationAccess;
  return (
    <div>
      <span data-testid="readOnly">{String(readOnly)}</span>
      <span data-testid="version">{view ? String(view.version) : 'none'}</span>
    </div>
  );
}

function mount() {
  return render(
    <TenantAccessProvider>
      <Probe />
    </TenantAccessProvider>,
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  resetTenantAccessSignal();
  refreshSession = vi.fn(async () => true);
  mocks.useTenant.mockReturnValue({ tenantId: T1 });
  mocks.useAuth.mockReturnValue(auth({}));
  stationApply = null;
});

afterEach(() => {
  cleanup();
  resetTenantAccessSignal();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('TenantAccessContext — the view', () => {
  it('reads the current tenant’s entry from the session', () => {
    mocks.useAuth.mockReturnValue(auth({ [T1]: held(), ten_2: held({ version: 1 }) }));
    mount();
    expect(screen.getByTestId('readOnly').textContent).toBe('true');
    expect(screen.getByTestId('version').textContent).toBe(String(VERSION));
  });

  it('is active when the tenant has no entry, or the session carries no map', () => {
    mocks.useAuth.mockReturnValue(auth({ ten_2: held() }));
    mount();
    expect(screen.getByTestId('readOnly').textContent).toBe('false');
    cleanup();
    mocks.useAuth.mockReturnValue(auth(undefined));
    mount();
    expect(screen.getByTestId('readOnly').textContent).toBe('false');
  });

  it('answers "not on hold" outside the provider', () => {
    render(<Probe />);
    expect(screen.getByTestId('readOnly').textContent).toBe('false');
    expect(screen.getByTestId('version').textContent).toBe('none');
  });
});

describe('TenantAccessContext — the debounced refresh', () => {
  it('re-reads the session once, a second after the first disagreeing signal', () => {
    mount();
    act(() => {
      emitTenantAccessSignal(`read_only; v=${VERSION}`, T1);
      emitTenantAccessSignal(`read_only; v=${VERSION}`, T1);
      emitTenantAccessSignal(null, T1);
    });
    act(() => { vi.advanceTimersByTime(REFRESH_DEBOUNCE_MS - 1); });
    expect(refreshSession).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(1); });
    expect(refreshSession).toHaveBeenCalledTimes(1);
    act(() => { vi.advanceTimersByTime(REFRESH_DEBOUNCE_MS * 3); });
    expect(refreshSession).toHaveBeenCalledTimes(1);
  });

  it('does not re-read for a signal that agrees with the view', () => {
    mocks.useAuth.mockReturnValue(auth({ [T1]: held() }));
    mount();
    act(() => {
      emitTenantAccessSignal(`read_only; v=${VERSION}`, T1);
      emitTenantAccessSignal(null, T1);
    });
    act(() => { vi.advanceTimersByTime(REFRESH_DEBOUNCE_MS * 2); });
    expect(refreshSession).not.toHaveBeenCalled();
  });

  it('re-reads when a restore arrives while held, or the version moves', () => {
    mocks.useAuth.mockReturnValue(auth({ [T1]: held() }));
    mount();
    act(() => { emitTenantAccessSignal('active', T1); });
    act(() => { vi.advanceTimersByTime(REFRESH_DEBOUNCE_MS); });
    expect(refreshSession).toHaveBeenCalledTimes(1);
    act(() => { emitTenantAccessSignal(`read_only; v=${VERSION + 1}`, T1); });
    act(() => { vi.advanceTimersByTime(REFRESH_DEBOUNCE_MS); });
    expect(refreshSession).toHaveBeenCalledTimes(2);
  });

  it('ignores another tenant’s signal, and any signal while signed out', () => {
    mount();
    act(() => { emitTenantAccessSignal(`read_only; v=${VERSION}`, 'ten_2'); });
    act(() => { vi.advanceTimersByTime(REFRESH_DEBOUNCE_MS * 2); });
    expect(refreshSession).not.toHaveBeenCalled();
    cleanup();
    mocks.useAuth.mockReturnValue(auth({}, null));
    mount();
    act(() => { emitTenantAccessSignal(`read_only; v=${VERSION}`, T1); });
    act(() => { vi.advanceTimersByTime(REFRESH_DEBOUNCE_MS * 2); });
    expect(refreshSession).not.toHaveBeenCalled();
  });

  it('a failed read forgets the tenant’s last header, so the same header asks again', async () => {
    mount();
    const HEADER = `read_only; v=${VERSION}`;
    refreshSession.mockResolvedValueOnce(false);
    act(() => { noteTenantAccessHeader(HEADER, T1); });
    await act(async () => { await vi.advanceTimersByTimeAsync(REFRESH_DEBOUNCE_MS); });
    expect(refreshSession).toHaveBeenCalledTimes(1);

    // The same header on the next answer: the read failed, so it signals and reads again.
    act(() => { noteTenantAccessHeader(HEADER, T1); });
    await act(async () => { await vi.advanceTimersByTimeAsync(REFRESH_DEBOUNCE_MS); });
    expect(refreshSession).toHaveBeenCalledTimes(2);

    // That read succeeded: the same header again is the one already seen and asks nothing.
    act(() => { noteTenantAccessHeader(HEADER, T1); });
    await act(async () => { await vi.advanceTimersByTimeAsync(REFRESH_DEBOUNCE_MS * 2); });
    expect(refreshSession).toHaveBeenCalledTimes(2);
  });

  it('re-reads on window focus only while held', () => {
    mount();
    act(() => { window.dispatchEvent(new Event('focus')); });
    act(() => { vi.advanceTimersByTime(REFRESH_DEBOUNCE_MS * 2); });
    expect(refreshSession).not.toHaveBeenCalled();
    cleanup();
    mocks.useAuth.mockReturnValue(auth({ [T1]: held() }));
    mount();
    act(() => { window.dispatchEvent(new Event('focus')); });
    act(() => { vi.advanceTimersByTime(REFRESH_DEBOUNCE_MS); });
    expect(refreshSession).toHaveBeenCalledTimes(1);
  });
});

describe('TenantAccessContext — the station frame', () => {
  it('shows the frame’s view at once, re-reads behind it, and yields to the next session read', () => {
    const { rerender } = mount();
    expect(screen.getByTestId('readOnly').textContent).toBe('false');
    act(() => { stationApply!(held({ audience: 'agent' })); });
    expect(screen.getByTestId('readOnly').textContent).toBe('true');
    act(() => { vi.advanceTimersByTime(REFRESH_DEBOUNCE_MS); });
    expect(refreshSession).toHaveBeenCalledTimes(1);

    // The read lands with a new map (still active, say): the session is the answer again.
    mocks.useAuth.mockReturnValue(auth({}));
    rerender(
      <TenantAccessProvider>
        <Probe />
      </TenantAccessProvider>,
    );
    expect(screen.getByTestId('readOnly').textContent).toBe('false');
  });
});

describe('signalDisagrees', () => {
  it('compares level and version, and ignores a value it cannot read', () => {
    const v = held();
    expect(signalDisagrees({ header: null, tenantId: T1 }, null)).toBe(true);
    expect(signalDisagrees({ header: null, tenantId: T1 }, v)).toBe(false);
    expect(signalDisagrees({ header: 'active', tenantId: T1 }, null)).toBe(false);
    expect(signalDisagrees({ header: 'active', tenantId: T1 }, v)).toBe(true);
    expect(signalDisagrees({ header: `read_only; v=${VERSION}`, tenantId: T1 }, v)).toBe(false);
    expect(signalDisagrees({ header: `read_only; v=${VERSION + 1}`, tenantId: T1 }, v)).toBe(true);
    expect(signalDisagrees({ header: `read_only; v=${VERSION}`, tenantId: T1 }, null)).toBe(true);
    expect(signalDisagrees({ header: 'something new', tenantId: T1 }, null)).toBe(false);
  });
});
