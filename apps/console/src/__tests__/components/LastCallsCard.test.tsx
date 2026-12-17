import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react';

/**
 * What agents can see (AV4, AV6) on the station's Last calls card: the rows the server sent
 * (the newest 3 first, "Show all" for the rest), each with its time, type and who called, and a
 * Play button only where the campaign allows it, playing through the agent's own route.
 */

const mocks = vi.hoisted(() => ({ useTenant: vi.fn(), fetchMyRecording: vi.fn() }));
vi.mock('../../contexts/TenantContext', () => ({ useTenant: mocks.useTenant }));
vi.mock('../../api/myRecordings', () => ({ fetchMyRecording: mocks.fetchMyRecording }));

import { LastCallsCard } from '../../components/agency/station/StationCustomer';
import type { LastCallRow } from '../../utils/agency/stationCustomer';

const row = (n: number, over: Partial<LastCallRow> = {}): LastCallRow => ({
  key: `a${n}`, date: `${n} Dec`, time: '3:00 PM', type: 'Dialler', who: 'Ravi', outcome: 'Will pay', detail: null, ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.useTenant.mockReturnValue({ tenantId: 't1', accountId: 'a1' });
});
afterEach(() => cleanup());

describe('LastCallsCard', () => {
  it('says so when there is no earlier call to show (history off, or a first call: the same words for both)', () => {
    render(<LastCallsCard rows={[]} />);
    expect(screen.getByTestId('last-calls').textContent).toContain('No earlier calls to show.');
  });

  it('shows the newest three, then every row the server sent on "Show all"', () => {
    render(<LastCallsCard rows={[row(1), row(2), row(3), row(4), row(5)]} />);
    expect(screen.getAllByTestId('last-call-row')).toHaveLength(3);
    fireEvent.click(screen.getByTestId('last-calls-all'));
    expect(screen.getAllByTestId('last-call-row')).toHaveLength(5);
    expect(screen.getByTestId('last-calls-all').textContent).toBe('Show fewer');
  });

  it('each row says its time, type and who called; no button for three rows or fewer', () => {
    render(<LastCallsCard rows={[row(1, { who: 'You' }), row(2, { type: 'Inbound', who: null })]} />);
    const metas = screen.getAllByTestId('last-call-meta').map((m) => m.textContent);
    expect(metas).toEqual(['3:00 PM · Dialler · You', '3:00 PM · Inbound']);
    expect(screen.queryByTestId('last-calls-all')).toBeNull();
  });

  it('a Play button only where allowed; it plays through the agent\'s route', async () => {
    mocks.fetchMyRecording.mockResolvedValue({ status: 'ready', url: 'blob:rec' });
    render(<LastCallsCard rows={[row(1, { play: { callType: 'dialler', callId: 'att-1' } }), row(2)]} />);
    const buttons = screen.getAllByTestId('last-call-play');
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]!);
    await waitFor(() => expect(screen.getByTestId('last-call-audio').getAttribute('src')).toBe('blob:rec'));
    expect(mocks.fetchMyRecording).toHaveBeenCalledWith('dialler', 'att-1', 't1', 'a1');
  });

  it('says why a recording cannot be played', async () => {
    mocks.fetchMyRecording.mockResolvedValue({ status: 'unavailable', message: 'Your supervisor has not allowed you to play this recording.' });
    render(<LastCallsCard rows={[row(1, { play: { callType: 'inbound', callId: 'in-1' } })]} />);
    fireEvent.click(screen.getByTestId('last-call-play'));
    const card = screen.getByTestId('last-calls');
    expect((await within(card).findByTestId('last-call-play-error')).textContent).toContain('not allowed');
  });
});
