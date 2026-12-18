import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

/**
 * Customer history's call action (`CustomerCallLink`): a supervisor's "Open call", or, for an
 * agent (no call page), Play where the call's campaign lets them play it (What agents can see
 * AV6: `agent_play`), for each kind of call, through the agent's own recording route. A call of
 * another account, or one with `agent_play` false or absent, offers nothing.
 */

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  go: vi.fn(),
}));

vi.mock('../../contexts/TenantContext', () => ({ useTenant: () => ({ tenantId: 'tenant-1', accountId: 'account-1' }) }));
vi.mock('../../contexts/UrlScopeContext', () => ({ useUrlScope: () => ({ go: mocks.go }) }));
vi.mock('../../api/myRecordings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/myRecordings')>()),
  fetchMyRecording: mocks.fetch,
}));

import { CustomerCallLink } from '../../components/agency/customers/CustomerCallLink';

type Entry = Parameters<typeof CustomerCallLink>[0]['entry'];

const base = { key: 'k', at: '2026-12-01T10:00:00.000Z', account_id: 'account-1', call_page: null, recording: 'available' };
const DIALLER = { ...base, kind: 'campaign_call', attempt_id: 'att-1', agent_play: true } as unknown as Entry;
const SOFT = { ...base, kind: 'softphone_call', manual_call_id: 'man-1', agent_play: true } as unknown as Entry;
const INBOUND = { ...base, kind: 'inbound_call', inbound_call_id: 'in-1', agent_play: true } as unknown as Entry;

const renderLink = (entry: Entry) => render(<MemoryRouter><CustomerCallLink entry={entry} /></MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.fetch.mockResolvedValue({ status: 'unavailable', message: 'This call was not recorded.' });
});
afterEach(cleanup);

describe('CustomerCallLink: an agent\'s Play (AV6)', () => {
  it.each([
    ['a dialler call', DIALLER, 'dialler', 'att-1'],
    ['a soft-phone call', SOFT, 'soft_phone', 'man-1'],
    ['an inbound call', INBOUND, 'inbound', 'in-1'],
  ])('%s plays through the agent\'s route with its own type and id', async (_name, entry, callType, callId) => {
    renderLink(entry);
    fireEvent.click(screen.getByTestId('last-call-play'));
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledWith(callType, callId, 'tenant-1', 'account-1'));
    expect(screen.queryByTestId('customer-call-link')).toBeNull();
  });

  it('a call of another account offers no Play', () => {
    renderLink({ ...DIALLER, account_id: 'account-2' } as Entry);
    expect(screen.queryByTestId('last-call-play')).toBeNull();
    expect(screen.queryByTestId('customer-call-link')).toBeNull();
  });

  it('agent_play false, or absent, offers no Play', () => {
    renderLink({ ...SOFT, agent_play: false } as Entry);
    expect(screen.queryByTestId('last-call-play')).toBeNull();
    cleanup();
    const { agent_play: _absent, ...noHint } = INBOUND as unknown as Record<string, unknown>;
    void _absent;
    renderLink(noHint as unknown as Entry);
    expect(screen.queryByTestId('last-call-play')).toBeNull();
  });

  it('a call page wins over Play: a supervisor opens the call', () => {
    renderLink({ ...DIALLER, call_page: { account_id: 'account-1', campaign_id: 'camp-1', attempt_id: 'att-1' } } as Entry);
    expect(screen.getByTestId('customer-call-link').textContent).toContain('Open call');
    expect(screen.queryByTestId('last-call-play')).toBeNull();
  });
});
