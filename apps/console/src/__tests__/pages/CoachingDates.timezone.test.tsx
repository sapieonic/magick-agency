import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ANANYA, CAMPAIGN, ROHIT, coachingOptions, coachingPlanDetail, coachingResponse } from '../helpers/coaching';

/**
 * Coaching's days read from Kolkata (+05:30, `docs/talking-style.md` §8.5, §8.8): an instant the
 * server sends (a plan's start, the day talking style started) is shown and compared on the READER's
 * day, never its UTC date. 1:00 AM IST on 28 Nov is 19:30Z on 27 Nov, so `iso.slice(0, 10)` says
 * 27 Nov. In the suite's pinned `TZ=UTC` the two agree, so this runs in the `timezone` project, where
 * a `TZ` assignment moves the clock the pages read their zone from (`browserZone`).
 */

/** 1:00 AM on 28 Nov in Kolkata. */
const ONE_AM_IST = '2026-11-27T19:30:00.000Z';

const mocks = vi.hoisted(() => ({
  useTenant: vi.fn(),
  flags: { agency_talking_style_enabled: true } as Record<string, boolean>,
  listCoachingPlans: vi.fn(),
  getCoachingPlan: vi.fn(),
  getCoachingOptions: vi.fn(),
  queryCoaching: vi.fn(),
  listAgencyCampaigns: vi.fn(),
  listArchivedAgencyCampaigns: vi.fn(),
}));

vi.mock('firebase/auth', () => ({ getAuth: () => ({ currentUser: null }) }));
vi.mock('../../contexts/TenantContext', () => ({ useTenant: mocks.useTenant }));
vi.mock('../../hooks/useFeatureFlagEnabled', () => ({ useFeatureFlagEnabled: (flag: string) => mocks.flags[flag] === true }));
vi.mock('../../components/layout/PageCrumbs', () => ({ usePageCrumbs: vi.fn() }));
vi.mock('../../api/agencyCampaigns', () => ({
  listAgencyCampaigns: mocks.listAgencyCampaigns,
  listArchivedAgencyCampaigns: mocks.listArchivedAgencyCampaigns,
}));
vi.mock('../../api/coaching', async () => {
  const actual = await vi.importActual<typeof import('../../api/coaching')>('../../api/coaching');
  return {
    ...actual,
    listCoachingPlans: mocks.listCoachingPlans,
    getCoachingPlan: mocks.getCoachingPlan,
    getCoachingOptions: mocks.getCoachingOptions,
    queryCoaching: mocks.queryCoaching,
  };
});

import { CoachingPlansView } from '../../pages/agency/CoachingPlansPage';
import { CoachingPlanView } from '../../pages/agency/CoachingPlanPage';
import { CoachingView } from '../../pages/agency/CoachingPage';

let previousTz: string | undefined;

beforeEach(() => {
  previousTz = process.env['TZ'];
  process.env['TZ'] = 'Asia/Kolkata';
  vi.clearAllMocks();
  mocks.useTenant.mockReturnValue({ role: 'account_admin', tenantId: 't-1', accountId: 'a-1', activeTenant: { name: 'Sahyog Finserv' } });
  mocks.listAgencyCampaigns.mockResolvedValue([{ id: CAMPAIGN, name: 'Personal loan EMI – November', status: 'running' }]);
  mocks.listArchivedAgencyCampaigns.mockResolvedValue([]);
});

afterEach(() => {
  if (previousTz === undefined) delete process.env['TZ'];
  else process.env['TZ'] = previousTz;
});

describe('Coaching in Kolkata: a plan started at 1:00 AM IST', () => {
  it('the Plans list says it started on 28 Nov, and counts its weeks from that day', async () => {
    mocks.listCoachingPlans.mockResolvedValue({
      plans: [
        { id: 'p-1', campaign_id: CAMPAIGN, campaign_name: 'Personal loan EMI – November', agent_user_id: 'u-r', agent_name: 'Rohit Kulkarni', status: 'active', focus_facets: ['objections_answered'], created_at: ONE_AM_IST, review_on: '2026-12-12', review_due: false },
      ],
    });
    // 12:30 AM IST on 5 Dec: the second week of a plan that started on 28 Nov, though not yet seven
    // whole days after the instant it was saved.
    render(
      <MemoryRouter>
        <CoachingPlansView tenantId="t-1" accountId="a-1" now={new Date('2026-12-04T19:00:00.000Z')} />
      </MemoryRouter>,
    );
    const [row] = await screen.findAllByTestId('coaching-plan-row');
    const cells = within(row!).getAllByRole('cell').map((c) => c.textContent);
    expect(cells[2]).toBe('28 Nov');
    expect(cells.at(-1)).toBe('Week 2');
    expect(mocks.listCoachingPlans.mock.calls[0]![0]).toEqual({ timezone: 'Asia/Kolkata' });
  });

  it('the plan page says it started on 28 Nov', async () => {
    mocks.getCoachingPlan.mockResolvedValue(coachingPlanDetail({ created_at: ONE_AM_IST }));
    render(
      <MemoryRouter>
        <CoachingPlanView tenantId="t-1" accountId="a-1" planId="plan-1" now={new Date('2026-12-08T09:00:00.000Z')} />
      </MemoryRouter>,
    );
    expect(await screen.findByText(/Started 28 Nov by Meenal Deshpande · review on 12 Dec/)).toBeTruthy();
  });
});

describe('Coaching in Kolkata: talking style started at 1:00 AM IST on the window’s first day', () => {
  it('says the first days, started on 28 Nov, for a window from 28 Nov', async () => {
    mocks.getCoachingOptions.mockResolvedValue(
      coachingOptions({
        style_started_at: ONE_AM_IST,
        agents: [
          { agent_user_id: ANANYA, name: 'Ananya Iyer', conversations: 30, scored: 18, reportable: true, active: true },
          { agent_user_id: ROHIT, name: 'Rohit Kulkarni', conversations: 28, scored: 27, reportable: true, active: true },
        ],
      }),
    );
    mocks.queryCoaching.mockResolvedValue(coachingResponse());
    render(
      <MemoryRouter initialEntries={[`/agency/coaching?campaign=${CAMPAIGN}&when=custom&from=2026-11-28&to=2026-11-30&agents=${ANANYA},${ROHIT}&result=promises_rate`]}>
        <Routes>
          <Route path="/agency/coaching" element={<CoachingView tenantId="t-1" accountId="a-1" company="Sahyog Finserv" now={new Date('2026-11-30T09:00:00.000Z')} settleMs={10} />} />
        </Routes>
      </MemoryRouter>,
    );
    const card = await screen.findByTestId('coaching-first-days');
    expect(card.textContent).toContain('Talking style started on 28 Nov. 45 calls analysed so far.');
    expect(mocks.getCoachingOptions.mock.calls[0]![0]).toMatchObject({ from: '2026-11-28', timezone: 'Asia/Kolkata' });
  });
});
