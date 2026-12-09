import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { GREET_LINE_MS, GreetNowLine } from '../../components/agency/station/StationScreens';
import type { ServerClock } from '../../hooks/useServerClock';

/**
 * AS22: the predictive call's greet line stays for the call's first seconds, from its bridge, then
 * goes on its own (one timer, no repaint loop).
 */

const clock = {
  now: () => Date.now(),
  since: (anchor: string | number | null | undefined) =>
    anchor === null || anchor === undefined ? null : Math.max(0, Date.now() - (typeof anchor === 'number' ? anchor : Date.parse(anchor))),
} as unknown as ServerClock;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-08T10:00:00.000Z'));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('GreetNowLine', () => {
  it('shows from the bridge and goes once the first seconds have passed', () => {
    render(<GreetNowLine bridgedAt="2026-12-08T10:00:00.000Z" clock={clock} />);
    expect(screen.getByTestId('greet-now-body').textContent).toBe('The customer is already on the line. Greet them now.');
    act(() => { vi.advanceTimersByTime(GREET_LINE_MS - 100); });
    expect(screen.queryByTestId('greet-now')).not.toBeNull();
    act(() => { vi.advanceTimersByTime(200); });
    expect(screen.queryByTestId('greet-now')).toBeNull();
  });

  it('shows nothing before the bridge', () => {
    render(<GreetNowLine bridgedAt={null} clock={clock} />);
    expect(screen.queryByTestId('greet-now')).toBeNull();
  });
});
