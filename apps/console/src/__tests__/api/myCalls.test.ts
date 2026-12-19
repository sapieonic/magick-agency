import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * My calls' read as the console sends it (`docs/call-log.md` §7, §12): each option under the wire
 * key the server takes (`AGENCY_MY_CALLS_QUERY_PARAMS`), and nothing sent that was not asked for.
 */

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('../../api/client', () => ({ apiFetch: mocks.apiFetch }));

import { getMyCalls, MY_CALLS_WIRE_KEYS } from '../../api/myCalls';
import { AGENCY_MY_CALLS_QUERY_PARAMS } from '../../types/agency-call-log';

beforeEach(() => {
  mocks.apiFetch.mockReset();
  mocks.apiFetch.mockResolvedValue({ rows: [], next_cursor: null, limit: 50 });
});

const sentQuery = () => new URL(`http://x${mocks.apiFetch.mock.calls[0]![0] as string}`).searchParams;

describe('getMyCalls', () => {
  it('sends every option under the server\'s own key', async () => {
    await getMyCalls({
      type: 'dialler', campaign: 'c-1', from: '2026-12-01T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z',
      cursor: 'cur', limit: 25, includeCounts: true, outcome: 'will_pay', contact: 'k-1',
    }, 't1', 'a1');
    expect(Object.fromEntries(sentQuery())).toEqual({
      type: 'dialler', campaign_id: 'c-1', from: '2026-12-01T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z',
      cursor: 'cur', limit: '25', include_counts: '1', disposition_code: 'will_pay', contact_id: 'k-1',
    });
    expect(mocks.apiFetch.mock.calls[0]![0]).toMatch(/\/proxy\/agency\/my-calls\?/);
    // Every key it can send is one the server takes.
    for (const key of Object.values(MY_CALLS_WIRE_KEYS)) expect(AGENCY_MY_CALLS_QUERY_PARAMS).toContain(key);
  });

  it('sends nothing it was not asked for: All is no type, no outcome and no customer', async () => {
    await getMyCalls({ type: 'all' }, 't1', 'a1');
    expect(mocks.apiFetch.mock.calls[0]![0]).toMatch(/\/proxy\/agency\/my-calls$/);
  });
});
