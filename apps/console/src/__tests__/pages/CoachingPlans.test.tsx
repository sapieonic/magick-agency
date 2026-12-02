import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { coachingPlanDetail, CAMPAIGN } from '../helpers/coaching';

/**
 * Coaching plans (`docs/talking-style.md` §8.8, S5) and Settings › Talking style (§8.12): the list
 * with each plan's status, a plan's progress drawn per focus habit with hollow points under the
 * week's floor, the aim and the chips; the result as context only; the review; the settings read.
 */

const mocks = vi.hoisted(() => ({
  useTenant: vi.fn(),
  flags: { agency_talking_style_enabled: true } as Record<string, boolean>,
  listCoachingPlans: vi.fn(),
  getCoachingPlan: vi.fn(),
  updateCoachingPlan: vi.fn(),
  getCoachingSettings: vi.fn(),
  listAgencyCampaigns: vi.fn(),
  listArchivedAgencyCampaigns: vi.fn(),
  supervise: true,
}));

vi.mock('firebase/auth', () => ({ getAuth: () => ({ currentUser: null }) }));
vi.mock('../../contexts/TenantContext', () => ({ useTenant: mocks.useTenant }));
vi.mock('../../hooks/useFeatureFlagEnabled', () => ({ useFeatureFlagEnabled: (flag: string) => mocks.flags[flag] === true }));
vi.mock('../../hooks/usePermission', () => ({ usePermission: () => mocks.supervise }));
vi.mock('../../components/common/CapabilityUnavailable', () => ({ CapabilityUnavailable: () => <div data-testid="capability-unavailable" /> }));
vi.mock('../../components/common/PageDescription', () => ({ PageDescription: ({ description }: { description: string }) => <p>{description}</p> }));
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
    updateCoachingPlan: mocks.updateCoachingPlan,
    getCoachingSettings: mocks.getCoachingSettings,
  };
});

import { CoachingPlansView } from '../../pages/agency/CoachingPlansPage';
import { CoachingPlanView } from '../../pages/agency/CoachingPlanPage';
import TalkingStyleSettingsPage from '../../pages/settings/TalkingStyleSettingsPage';

const NOW = new Date('2026-12-08T09:00:00.000Z');

beforeEach(() => {
  vi.clearAllMocks();
  mocks.flags = { agency_talking_style_enabled: true };
  mocks.supervise = true;
  mocks.useTenant.mockReturnValue({ role: 'account_admin', tenantId: 't-1', accountId: 'a-1', activeTenant: { name: 'Sahyog Finserv' } });
  mocks.listAgencyCampaigns.mockResolvedValue([{ id: CAMPAIGN, name: 'Personal loan EMI – November', status: 'running' }]);
  mocks.listArchivedAgencyCampaigns.mockResolvedValue([]);
});

describe('the Plans list', () => {
  it('lists each plan with its focus, dates and status', async () => {
    mocks.listCoachingPlans.mockResolvedValue({
      plans: [
        { id: 'p-1', campaign_id: CAMPAIGN, campaign_name: 'Personal loan EMI – November', agent_user_id: 'u-r', agent_name: 'Rohit Kulkarni', status: 'active', focus_facets: ['objections_answered', 'open_question_early'], created_at: '2026-11-28T10:00:00.000Z', review_on: '2026-12-12', review_due: false },
        { id: 'p-2', campaign_id: 'c-2', campaign_name: 'Credit card dues – Q3', agent_user_id: 'u-f', agent_name: 'Farhan Shaikh', status: 'active', focus_facets: ['opening_complete'], created_at: '2026-11-20T10:00:00.000Z', review_on: '2026-12-04', review_due: true },
        { id: 'p-3', campaign_id: CAMPAIGN, campaign_name: 'Personal loan EMI – November', agent_user_id: 'u-d', agent_name: 'Divya Menon', status: 'completed', focus_facets: ['commitment_asked'], created_at: '2026-11-10T10:00:00.000Z', review_on: '2026-11-24', review_due: false },
      ],
    });
    render(
      <MemoryRouter>
        <CoachingPlansView tenantId="t-1" accountId="a-1" now={NOW} />
      </MemoryRouter>,
    );
    const rows = await screen.findAllByTestId('coaching-plan-row');
    expect(rows.map((r) => within(r).getAllByRole('cell').at(-1)!.textContent)).toEqual(['Week 2', 'Review due', 'Completed']);
    expect(rows[0]!.textContent).toContain('Objections answered · An open question early');
    expect(rows[0]!.textContent).toContain('28 Nov');
    expect(rows[0]!.textContent).toContain('12 Dec');
    expect(within(rows[0]!).getByRole('link', { name: 'Rohit Kulkarni' }).getAttribute('href')).toBe('/agency/coaching/plans/p-1');
    // "Review due" is judged in the reader's zone, so the list sends it.
    expect(mocks.listCoachingPlans.mock.calls[0]![0]).toEqual({ timezone: expect.stringMatching(/\w/) });
  });

  it('says there are none yet', async () => {
    mocks.listCoachingPlans.mockResolvedValue({ plans: [] });
    render(
      <MemoryRouter>
        <CoachingPlansView tenantId="t-1" accountId="a-1" now={NOW} />
      </MemoryRouter>,
    );
    expect(await screen.findByText('No coaching plans yet')).toBeTruthy();
  });
});

describe('a plan’s progress', () => {
  function renderPlan(detail = coachingPlanDetail()) {
    mocks.getCoachingPlan.mockResolvedValue(detail);
    return render(
      <MemoryRouter>
        <CoachingPlanView tenantId="t-1" accountId="a-1" planId="plan-1" now={NOW} />
      </MemoryRouter>,
    );
  }

  it('draws one chart per focus habit, weeks along the bottom, a hollow point under the floor, the aim and the chips', async () => {
    renderPlan();
    const charts = await screen.findAllByTestId('coaching-progress');
    expect(charts.map((c) => c.getAttribute('data-facet'))).toEqual(['objections_answered', 'open_question_early', 'talk_share']);
    const objections = charts[0]!;
    expect(within(objections).getAllByTestId('coaching-progress-point')).toHaveLength(5);
    expect(within(objections).getAllByTestId('coaching-progress-point').map((p) => p.getAttribute('data-hollow'))).toEqual([null, null, null, 'true', null]);
    expect(within(objections).getByTestId('coaching-progress-aim')).toBeTruthy();
    expect(within(objections).getByTestId('coaching-progress-band')).toBeTruthy();
    expect(within(objections).getAllByTestId('coaching-progress-chip').map((c) => c.textContent)).toEqual(['W1: Too few calls this week', 'W2: Clear improvement']);
    expect(objections.textContent).toContain('Aim 60%');
    expect(objections.textContent).toContain('W-2');
    expect(objections.textContent).toContain('Start');
  });

  it('shows the result as context only, never a target', async () => {
    renderPlan();
    const result = await screen.findByTestId('coaching-plan-result');
    expect(result.textContent).toContain('15.6% at start · 17% in W1 · 18.4% in W2');
    expect(result.textContent).toContain('Not clear yet (likely 14.1% to 23.6%)');
    expect(screen.getByText('Promises move for many reasons. Judge the plan on the habits.')).toBeTruthy();
  });

  it('lists the calls since it started with the focus habits’ marks, and the note', async () => {
    renderPlan();
    const table = await screen.findByTestId('coaching-plan-calls');
    expect(within(table).getAllByRole('row')[1]!.textContent).toContain('✓');
    expect(within(table).getAllByRole('row')[1]!.textContent).toContain('✕');
    expect(screen.getByTestId('coaching-plan-note-shown').textContent).toContain('you connect well');
  });

  it('links each call to go through to its call page: a dialler call by its attempt, a soft-phone call by its manual call, never by its leg', async () => {
    const detail = coachingPlanDetail({
      evidence: [
        { call_id: 'leg-1', call_kind: 'campaign', attempt_id: 'att-1', manual_call_id: null, facet: 'objections_answered', turn_index: 7, start_seconds: 78, kind: 'missed' },
        { call_id: 'leg-2', call_kind: 'manual', attempt_id: null, manual_call_id: 'manual-2', facet: 'open_question_early', turn_index: 3, start_seconds: 20, kind: 'missed' },
        // Kept before the page's id was recorded: said, not linked (a dialler call with no attempt never falls through to the soft-phone page).
        { call_id: 'leg-3', call_kind: 'campaign', attempt_id: null, manual_call_id: null, facet: 'talk_share', turn_index: 4, start_seconds: null, kind: 'missed' },
        { call_id: 'leg-4', call_kind: 'manual', attempt_id: null, manual_call_id: null, facet: 'acknowledged', turn_index: 5, start_seconds: 30, kind: 'missed' },
      ],
    });
    renderPlan(detail);
    const links = (await screen.findAllByRole('link')).map((a) => a.getAttribute('href'));
    expect(links).toContain(`/agency/campaigns/${CAMPAIGN}/attempts/att-1?moment=7`);
    expect(links).toContain('/agency/softphone/calls/manual-2?moment=3');
    expect(links.some((h) => h?.includes('leg-'))).toBe(false);
    expect(screen.getByText('Agent’s share of talk · missed').closest('a')).toBeNull();
    expect(screen.getByText('Acknowledged before answering · missed · at 0:30').closest('a')).toBeNull();
  });

  it('links each call since it started the same way, and says a call with no page to open', async () => {
    const detail = coachingPlanDetail();
    const call = detail.recent_calls[0]!;
    detail.recent_calls = [
      call,
      { ...call, call_id: 'leg-r2', call_kind: 'manual', attempt_id: null, manual_call_id: 'manual-r2', started_at: '2026-12-01T06:00:00.000Z' },
      { ...call, call_id: 'leg-r3', call_kind: 'campaign', attempt_id: null, manual_call_id: null, started_at: '2026-12-01T07:00:00.000Z' },
    ];
    renderPlan(detail);
    const rows = within(await screen.findByTestId('coaching-plan-calls')).getAllByRole('row').slice(1);
    const href = (row: HTMLElement) => within(row).queryByRole('link')?.getAttribute('href') ?? null;
    expect(rows.map(href)).toEqual([`/agency/campaigns/${CAMPAIGN}/attempts/att-r1`, '/agency/softphone/calls/manual-r2', null]);
    expect(rows[2]!.textContent).toContain('1 Dec');
  });

  it('saves a review: keep going for 2 more weeks from today', async () => {
    mocks.updateCoachingPlan.mockResolvedValue({});
    renderPlan();
    const review = await screen.findByTestId('coaching-plan-review');
    fireEvent.change(within(review).getByRole('textbox'), { target: { value: 'Good progress.' } });
    fireEvent.click(within(review).getByRole('button', { name: 'Save review' }));
    await waitFor(() =>
      expect(mocks.updateCoachingPlan).toHaveBeenCalledWith('plan-1', { action: 'review', decision: 'keep_going', review_on: '2026-12-22', review_note: 'Good progress.' }, 't-1', 'a-1'),
    );
  });

  it('changes focus keeping the aims of the habits still in focus (the form has no aim inputs)', async () => {
    mocks.updateCoachingPlan.mockResolvedValue({});
    renderPlan(coachingPlanDetail({ aims: [{ facet: 'objections_answered', target: 0.6 }, { facet: 'talk_share', target: 0.5 }] }));
    const review = await screen.findByTestId('coaching-plan-review');
    fireEvent.click(within(review).getByLabelText('Change focus'));
    // Take talk share off; objections stay.
    fireEvent.click(within(review).getByLabelText('Agent’s share of talk'));
    fireEvent.click(within(review).getByRole('button', { name: 'Save review' }));
    await waitFor(() =>
      expect(mocks.updateCoachingPlan).toHaveBeenCalledWith(
        'plan-1',
        {
          action: 'review',
          decision: 'change_focus',
          focus_facets: ['objections_answered', 'open_question_early'],
          aims: [{ facet: 'objections_answered', target: 0.6 }],
          review_on: '2026-12-22',
          review_note: null,
        },
        't-1',
        'a-1',
      ),
    );
  });

  it('completes a plan, and keeps a closed plan’s charts with no review', async () => {
    mocks.updateCoachingPlan.mockResolvedValue({});
    const { unmount } = renderPlan();
    const review = await screen.findByTestId('coaching-plan-review');
    fireEvent.click(within(review).getByLabelText('Mark as completed'));
    fireEvent.click(within(review).getByRole('button', { name: 'Save review' }));
    await waitFor(() => expect(mocks.updateCoachingPlan).toHaveBeenCalledWith('plan-1', { action: 'review', decision: 'complete', review_note: null }, 't-1', 'a-1'));
    unmount();
    renderPlan(coachingPlanDetail({ status: 'completed' }));
    expect(await screen.findAllByTestId('coaching-progress')).toHaveLength(3);
    expect(screen.queryByTestId('coaching-plan-review')).toBeNull();
    expect(screen.getByText('This plan is closed. Its charts stay as they were.')).toBeTruthy();
  });
});

describe('Settings › Talking style (§8.12)', () => {
  it('says it is on for the organisation, who controls it, the calls read, the limit and each campaign', async () => {
    mocks.getCoachingSettings.mockResolvedValue({
      sample_percent: 100,
      daily_cap: 200,
      cap_timezone: 'Asia/Kolkata',
      used_today: 143,
      used_today_account: 61,
      allowed_now: 150,
      timezone: 'UTC',
      campaigns: [
        { campaign_id: CAMPAIGN, name: 'Personal loan EMI – November', records_calls: true, conversations_this_week: 1000, scored_this_week: 770 },
        { campaign_id: 'c-2', name: 'Credit card dues – Q3', records_calls: false, conversations_this_week: 0, scored_this_week: 0 },
      ],
    });
    render(
      <MemoryRouter>
        <TalkingStyleSettingsPage />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('talking-style-on').textContent).toBe('Talking style coaching: On for Sahyog Finserv');
    expect(screen.getByText('Your administrator at Magick Agency controls this.')).toBeTruthy();
    expect((await screen.findByTestId('talking-style-calls-read')).textContent).toBe('Calls read: all recorded calls of 30 seconds or more');
    expect(screen.getByTestId('talking-style-limit').textContent).toBe(
      'Limit: 200 calls a day for the organisation, spread from 8:00 AM to 9:00 PM India time · used today: 143, 61 from this account',
    );
    const rows = within(screen.getByTestId('talking-style-campaigns')).getAllByRole('row');
    expect(rows[1]!.textContent).toBe('Personal loan EMI – NovemberYes77%');
    expect(rows[2]!.textContent).toBe('Credit card dues – Q3No–');
    // Read-only: nothing to press, no backfill in this release.
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('is unavailable with the flag off, and for a reader who does not supervise', () => {
    mocks.flags = {};
    const { unmount } = render(
      <MemoryRouter>
        <TalkingStyleSettingsPage />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('capability-unavailable')).toBeTruthy();
    unmount();
    mocks.flags = { agency_talking_style_enabled: true };
    mocks.supervise = false;
    render(
      <MemoryRouter>
        <TalkingStyleSettingsPage />
      </MemoryRouter>,
    );
    expect(screen.getByText('Talking style settings are for supervisors.')).toBeTruthy();
    expect(mocks.getCoachingSettings).not.toHaveBeenCalled();
  });
});
