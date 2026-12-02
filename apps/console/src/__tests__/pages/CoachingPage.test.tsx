import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import type { AgencyCoachingQuery, AgencyCreateCoachingPlanRequest } from '@magick-agency/contracts/api/agency/coaching';
import { ApiError } from '../../api/client';
import { ANANYA, CAMPAIGN, ROHIT, coachingOptions, coachingResponse, notClearResponse } from '../helpers/coaching';

/**
 * The Coaching page (`docs/talking-style.md` §8.3–§8.5): supervisors only, behind its flag; the
 * campaign, window, two agents and result read from and written to the URL; no comparison until
 * both agents and a result are chosen (D4, D6); the verdict, the facets, the pointers in three
 * languages and the plan sheet from the server's answer; each state of §8.5.
 */

const mocks = vi.hoisted(() => ({
  useTenant: vi.fn(),
  flags: { agency_talking_style_enabled: true } as Record<string, boolean>,
  listAgencyCampaigns: vi.fn(),
  listArchivedAgencyCampaigns: vi.fn(),
  getCoachingOptions: vi.fn(),
  queryCoaching: vi.fn(),
  listCoachingPlans: vi.fn(),
  createCoachingPlan: vi.fn(),
  sendStyleFeedback: vi.fn(),
}));

vi.mock('firebase/auth', () => ({ getAuth: () => ({ currentUser: null }) }));
vi.mock('../../contexts/TenantContext', () => ({ useTenant: mocks.useTenant }));
vi.mock('../../hooks/useFeatureFlagEnabled', () => ({
  useFeatureFlagEnabled: (flag: string) => mocks.flags[flag] === true,
}));
vi.mock('../../components/common/CapabilityUnavailable', () => ({
  CapabilityUnavailable: () => <div data-testid="capability-unavailable" />,
}));
vi.mock('../../api/agencyCampaigns', () => ({
  listAgencyCampaigns: mocks.listAgencyCampaigns,
  listArchivedAgencyCampaigns: mocks.listArchivedAgencyCampaigns,
}));
vi.mock('../../api/coaching', async () => {
  const actual = await vi.importActual<typeof import('../../api/coaching')>('../../api/coaching');
  return {
    ...actual,
    getCoachingOptions: mocks.getCoachingOptions,
    queryCoaching: mocks.queryCoaching,
    listCoachingPlans: mocks.listCoachingPlans,
    createCoachingPlan: mocks.createCoachingPlan,
    sendStyleFeedback: mocks.sendStyleFeedback,
  };
});

import CoachingPage, { CoachingView } from '../../pages/agency/CoachingPage';

const NOW = new Date('2026-11-28T09:00:00.000Z');

function Where() {
  const l = useLocation();
  return <div data-testid="where">{`${l.pathname}${l.search}`}</div>;
}
const where = () => new URLSearchParams(screen.getByTestId('where').textContent!.split('?')[1] ?? '');

function renderView(search = '') {
  return render(
    <MemoryRouter initialEntries={[`/agency/coaching${search}`]}>
      <Where />
      <Routes>
        <Route path="/agency/coaching" element={<CoachingView tenantId="t-1" accountId="a-1" company="Sahyog Finserv" now={NOW} settleMs={10} />} />
        <Route path="/agency/coaching/plans/:id" element={<div data-testid="plan-page" />} />
      </Routes>
    </MemoryRouter>,
  );
}

const TWO = `?campaign=${CAMPAIGN}&when=custom&from=2026-11-01&to=2026-11-28&agents=${ANANYA},${ROHIT}`;
const lastQuery = (): AgencyCoachingQuery => mocks.queryCoaching.mock.calls[mocks.queryCoaching.mock.calls.length - 1]![0];
const refusal = (status: number, code: string) => new ApiError(status, { error: 'refused', code, message: 'fallback' });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.flags = { agency_talking_style_enabled: true };
  mocks.useTenant.mockReturnValue({ role: 'account_admin', tenantId: 't-1', accountId: 'a-1', accounts: [], activeTenant: { name: 'Sahyog Finserv' } });
  mocks.listAgencyCampaigns.mockResolvedValue([{ id: CAMPAIGN, name: 'Personal loan EMI – November', status: 'running' }]);
  mocks.listArchivedAgencyCampaigns.mockResolvedValue([]);
  mocks.getCoachingOptions.mockResolvedValue(coachingOptions());
  mocks.queryCoaching.mockResolvedValue(coachingResponse());
  mocks.listCoachingPlans.mockResolvedValue({ plans: [{ id: 'p-1' }, { id: 'p-2' }, { id: 'p-3' }] });
});

describe('who sees it', () => {
  const renderPage = () =>
    render(
      <MemoryRouter initialEntries={['/agency/coaching']}>
        <CoachingPage />
      </MemoryRouter>,
    );

  it('is unavailable with the flag off, and reads nothing', () => {
    mocks.flags = {};
    renderPage();
    expect(screen.getByTestId('capability-unavailable')).toBeTruthy();
    expect(mocks.getCoachingOptions).not.toHaveBeenCalled();
  });

  it('is for supervisors only (D1)', () => {
    mocks.useTenant.mockReturnValue({ role: 'operator', tenantId: 't-1', accountId: 'a-1', accounts: [] });
    renderPage();
    expect(screen.getByText('Coaching is for supervisors')).toBeTruthy();
    expect(mocks.getCoachingOptions).not.toHaveBeenCalled();
  });
});

describe('choosing what to compare (TS1, TS6, D4, D6)', () => {
  it('asks for a second agent with one picked, and compares nothing', async () => {
    renderView(`?campaign=${CAMPAIGN}&agents=${ANANYA}&result=promises_rate`);
    await waitFor(() => expect(screen.getByTestId('compare-pick-hint').textContent).toBe('Pick a second agent to compare'));
    await new Promise((r) => setTimeout(r, 40));
    expect(mocks.queryCoaching).not.toHaveBeenCalled();
    expect(screen.queryByTestId('coaching-answer')).toBeNull();
  });

  it('asks for the result with two picked and none chosen, and compares nothing: no default', async () => {
    renderView(TWO);
    await screen.findByTestId('coaching-choose-result');
    const menu = screen.getByTestId('coaching-result') as HTMLSelectElement;
    expect(menu.value).toBe('');
    expect(within(menu).getAllByRole('option')[0]!.textContent).toBe('Choose the result to compare on');
    await waitFor(() => expect(document.activeElement).toBe(menu));
    await new Promise((r) => setTimeout(r, 40));
    expect(mocks.queryCoaching).not.toHaveBeenCalled();
  });

  it('compares exactly the two agents on the chosen result, and writes it to the URL', async () => {
    renderView(TWO);
    const menu = await screen.findByTestId('coaching-result');
    fireEvent.change(menu, { target: { value: 'promises_rate' } });
    await waitFor(() => expect(mocks.queryCoaching).toHaveBeenCalledTimes(1));
    expect(lastQuery()).toEqual({
      campaign_id: CAMPAIGN,
      agent_ids: [ANANYA, ROHIT],
      result: { kind: 'builtin', key: 'promises_rate' },
      from: '2026-11-01',
      to: '2026-11-28',
      timezone: expect.any(String),
    });
    expect(where().get('result')).toBe('promises_rate');
    expect(where().get('agents')).toBe(`${ANANYA},${ROHIT}`);
  });

  it('offers Promises made only when the campaign records promises', async () => {
    mocks.getCoachingOptions.mockResolvedValue(coachingOptions({ records_promises: false }));
    renderView(TWO);
    const menu = await screen.findByTestId('coaching-result');
    expect(within(menu).getAllByRole('option').map((o) => o.textContent)).toEqual(['Choose the result to compare on', 'Success', 'An outcome set…']);
  });

  it('holds Promises made from the URL on a campaign that records none, not offered, so choosing Success is a change', async () => {
    mocks.getCoachingOptions.mockResolvedValue(coachingOptions({ records_promises: false }));
    renderView(`${TWO}&result=promises_rate`);
    const menu = (await screen.findByTestId('coaching-result')) as HTMLSelectElement;
    expect(menu.value).toBe('promises_rate');
    const held = within(menu).getAllByRole('option').find((o) => (o as HTMLOptionElement).selected) as HTMLOptionElement;
    expect(held.textContent).toBe('Promises made');
    expect(held.disabled).toBe(true);
    expect(menu.getAttribute('data-unchosen')).toBe('true');
    expect(screen.getByText('This campaign records no promises. Choose Success or an outcome set.')).toBeTruthy();
    fireEvent.change(menu, { target: { value: 'success_rate' } });
    await waitFor(() => expect(where().get('result')).toBe('success_rate'));
    expect(within(menu).getAllByRole('option').map((o) => o.textContent)).toEqual(['Success', 'An outcome set…']);
  });

  it('builds an outcome set, higher is better', async () => {
    renderView(TWO);
    const menu = await screen.findByTestId('coaching-result');
    fireEvent.change(menu, { target: { value: '__set__' } });
    const builder = await screen.findByTestId('coaching-outcome-set');
    fireEvent.click(within(builder).getByLabelText('Promise to pay'));
    fireEvent.click(within(builder).getByLabelText('Paid'));
    fireEvent.click(screen.getByTestId('coaching-outcome-set-use'));
    await waitFor(() => expect(mocks.queryCoaching).toHaveBeenCalled());
    // The URL holds the set by its canonical id, so the query sends its codes in that order.
    expect(lastQuery().result).toEqual({ kind: 'outcomes', codes: ['paid', 'ptp'], better: 'higher' });
    expect(where().get('result')).toBe('outcomes:higher:paid,ptp');
  });

  it('swaps the two agents, colours following the slots', async () => {
    renderView(`${TWO}&result=promises_rate`);
    fireEvent.click(await screen.findByTestId('coaching-swap'));
    await waitFor(() => expect(where().get('agents')).toBe(`${ROHIT},${ANANYA}`));
  });

  it('links to the plans with the campaign’s active count', async () => {
    renderView(TWO);
    await waitFor(() => expect(screen.getByTestId('coaching-plans-link').textContent).toBe('Plans (3)'));
    expect(screen.getByTestId('coaching-plans-link').getAttribute('href')).toBe('/agency/coaching/plans');
  });
});

describe('S1: a clear verdict', () => {
  async function renderAnswer() {
    renderView(`${TWO}&result=promises_rate`);
    return screen.findByTestId('coaching-answer');
  }

  it('says who is weaker, with each agent’s figures, the gap and its chip', async () => {
    await renderAnswer();
    const head = screen.getByTestId('coaching-headline');
    expect(within(head).getByRole('heading', { level: 2 }).textContent).toBe('Rohit Kulkarni is weaker than Ananya Iyer on promises');
    expect(head.textContent).toContain('212 promises in 884 conversations · likely 21.3% to 26.9%');
    expect(head.textContent).toContain('Gap 8.4 points');
    expect(head.textContent).toContain('likely 4.7 to 12.1');
    expect(screen.getByTestId('coaching-verdict-chip').textContent).toBe('Clear');
    expect(head.textContent).toContain('Holds when their calls are weighted to the same mix of first dials and follow-ups (8.1 points).');
    expect(head.textContent).toContain('Rohit Kulkarni is also below the rest of the team.');
  });

  it('opens Why this? with the four steps', async () => {
    await renderAnswer();
    fireEvent.click(screen.getByTestId('coaching-why'));
    const sheet = screen.getByTestId('coaching-why-sheet');
    expect(within(sheet).getAllByRole('listitem')).toHaveLength(4);
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('coaching-why-sheet')).toBeNull());
  });

  it('draws every facet, grouped, with its chip, and keeps only rows that name someone on request', async () => {
    await renderAnswer();
    expect(screen.getAllByTestId('coaching-facet-row')).toHaveLength(14);
    const row = (facet: string) => screen.getAllByTestId('coaching-facet-row').find((r) => r.getAttribute('data-facet') === facet)!;
    expect(within(row('objections_answered')).getByTestId('coaching-facet-chip').textContent).toBe('Rohit Kulkarni behind the team · Ananya Iyer ahead');
    expect(within(row('pace_wpm')).getByTestId('coaching-facet-chip').textContent).toBe('Shown only');
    fireEvent.click(screen.getByTestId('coaching-only-differ'));
    const kept = screen.getAllByTestId('coaching-facet-row').map((r) => r.getAttribute('data-facet'));
    expect(kept).not.toContain('pace_wpm');
    expect(kept).not.toContain('right_party');
    expect(kept).toContain('objections_answered');
  });

  it('opens a facet’s row with its counts, the gap the server sent and the link sentence', async () => {
    await renderAnswer();
    const row = screen.getAllByTestId('coaching-facet-row').find((r) => r.getAttribute('data-facet') === 'objections_answered')!;
    fireEvent.click(within(row).getByRole('button', { name: 'More about Objections answered' }));
    const more = within(row).getByTestId('coaching-facet-more');
    expect(more.textContent).toContain('Ananya Iyer answered 298 of 402 objections; Rohit Kulkarni 202 of 388. Gap 22 points, likely 15 to 29.');
    expect(more.textContent).toContain('In this campaign, calls where every objection was answered ended in a promise 26% of the time');
  });

  it('lists what to work on with Rohit, ranked, in three languages, with his calls and a contrast call', async () => {
    await renderAnswer();
    const pointers = screen.getAllByTestId('coaching-pointer');
    expect(pointers.map((p) => p.getAttribute('data-facet'))).toEqual(['objections_answered', 'open_question_early', 'talk_share']);
    expect(screen.getByText('What to work on with Rohit Kulkarni')).toBeTruthy();
    const first = pointers[0]!;
    expect(within(first).getByRole('heading', { level: 3 }).textContent).toBe('Answer the objection before you repeat the ask');
    const lines = within(first).getByTestId('coaching-example-lines');
    expect(within(lines).getAllByRole('listitem').map((li) => li.getAttribute('lang'))).toEqual(['en-IN', 'hi-Latn', 'hi']);
    expect(lines.textContent).toContain('धन्यवाद');
    expect(within(first).getAllByTestId('coaching-evidence')).toHaveLength(3);
    expect(within(first).getAllByTestId('coaching-open-call')[0]!.getAttribute('href')).toBe(`/agency/campaigns/${CAMPAIGN}/attempts/att-1?moment=7`);
    const contrast = within(first).getByTestId('coaching-contrast');
    expect(contrast.textContent).toContain('Ananya Iyer');
    // No sharing with an agent in this release (D1).
    expect(screen.queryByText(/Share with/)).toBeNull();
    expect(screen.queryByText(/Needs a listen/)).toBeNull();
  });

  it('opens a soft-phone evidence call by its manual call, never by its leg; a call with no page to open has no Open call', async () => {
    const r = coachingResponse();
    const [own, ...rest] = r.pointers[0]!.evidence;
    r.pointers[0] = {
      ...r.pointers[0]!,
      evidence: [{ ...own!, call_id: 'leg-1', call_kind: 'manual', attempt_id: null, manual_call_id: 'manual-1' }, ...rest],
      contrast: { ...r.pointers[0]!.contrast!, call_id: 'leg-9', call_kind: 'campaign', attempt_id: null, manual_call_id: null },
    };
    mocks.queryCoaching.mockResolvedValue(r);
    await renderAnswer();
    const first = screen.getAllByTestId('coaching-pointer')[0]!;
    const opens = within(first).getAllByTestId('coaching-open-call').map((a) => a.getAttribute('href'));
    expect(opens).toEqual([
      '/agency/softphone/calls/manual-1?moment=7',
      `/agency/campaigns/${CAMPAIGN}/attempts/att-2?moment=4`,
      `/agency/campaigns/${CAMPAIGN}/attempts/att-3?moment=12`,
    ]);
    expect(within(within(first).getByTestId('coaching-contrast')).queryByTestId('coaching-open-call')).toBeNull();
  });

  it('says the lines are not shown when the account withholds call analysis, keeping the calls and figures', async () => {
    const r = coachingResponse();
    r.excerpts_available = false;
    r.pointers = r.pointers.map((p) => ({ ...p, evidence: p.evidence.map((e) => ({ ...e, excerpt: null })), contrast: p.contrast && { ...p.contrast, excerpt: null } }));
    mocks.queryCoaching.mockResolvedValue(r);
    await renderAnswer();
    expect(screen.getByTestId('coaching-excerpts-withheld').textContent).toBe(
      'Lines from calls are not shown for this account: viewing call analysis is turned off in its settings. The figures are still shown.',
    );
    const first = screen.getAllByTestId('coaching-pointer')[0]!;
    expect(within(first).getAllByTestId('coaching-evidence')).toHaveLength(3);
    expect(first.textContent).not.toContain('The transcript is no longer kept');
    expect(within(first).queryByRole('button', { name: /Not right/ })).toBeNull();
    expect(within(first).getAllByTestId('coaching-open-call')).toHaveLength(4);
  });

  it('says nothing about withheld lines when they are shown', async () => {
    await renderAnswer();
    expect(screen.queryByTestId('coaching-excerpts-withheld')).toBeNull();
    expect(within(screen.getAllByTestId('coaching-pointer')[0]!).getAllByRole('button', { name: /Not right/ }).length).toBeGreaterThan(0);
  });

  it('says Also worth a look, What is working, the action bar and the footnote', async () => {
    await renderAnswer();
    expect(screen.getByTestId('coaching-also').textContent).toContain('Open with who you are and why you are calling (61% against the team’s 82%)');
    expect(screen.getByTestId('coaching-working').textContent).toContain('Answers objections (74%, ahead of the team)');
    expect(screen.getByTestId('coaching-action-bar').textContent).toContain('checklist version 1 · 8,630 of 11,366 conversations analysed');
    expect(screen.getByTestId('coaching-start-plan').textContent).toBe('Start a coaching plan for Rohit Kulkarni');
    expect(screen.getByTestId('coaching-footnote').textContent).toContain('Soft-phone calls are counted here; inbound calls are not.');
  });
});

describe('S2 and the other states (§8.4, §8.5)', () => {
  it('says not clear yet, with habits worth a look and a plan for either agent', async () => {
    mocks.queryCoaching.mockResolvedValue(notClearResponse());
    renderView(`?campaign=${CAMPAIGN}&when=custom&from=2026-11-22&to=2026-11-28&agents=${ANANYA},${ROHIT}&result=promises_rate`);
    await screen.findByTestId('coaching-answer');
    expect(screen.getByText('Not clear yet who is weaker on promises')).toBeTruthy();
    expect(screen.getByTestId('coaching-stat').textContent).toContain('could be anywhere from 7.4 points the other way to 14.9 points');
    expect(screen.getByTestId('coaching-verdict-chip').textContent).toBe('Not clear yet');
    expect(screen.getByText('Habits worth a look')).toBeTruthy();
    expect(screen.getByTestId('coaching-pointers-sub').textContent).toBe('Neither agent is clearly weaker, so nothing here explains a gap.');
    expect(screen.getAllByTestId('coaching-start-plan').map((b) => b.textContent)).toEqual(['Start a coaching plan for Sana Qureshi', 'Start a coaching plan for Imran Sheikh']);
    fireEvent.click(screen.getByTestId('coaching-longer'));
    await waitFor(() => expect(where().get('from')).toBe('2026-11-01'));
  });

  it('says plainly when the weaker agent’s calls differ on nothing measured, with Compare a click away', async () => {
    mocks.queryCoaching.mockResolvedValue(coachingResponse({ pointers: [], also: [] }));
    renderView(`${TWO}&result=promises_rate`);
    const plain = await screen.findByTestId('coaching-nothing-differs');
    expect(plain.textContent).toContain('Rohit Kulkarni’s promises are lower, but Rohit Kulkarni’s calls do not sound different on anything we measure.');
    expect(within(plain).getByRole('link', { name: 'Open in Compare agents' }).getAttribute('href')).toContain('/agency/compare?');
  });

  it('says call analysis is off for the account, and compares nothing', async () => {
    mocks.getCoachingOptions.mockResolvedValue(coachingOptions({ analysis_on: false }));
    renderView(`${TWO}&result=promises_rate`);
    expect((await screen.findByTestId('coaching-analysis-off')).textContent).toContain('Talking style needs call analysis');
    await new Promise((r) => setTimeout(r, 40));
    expect(mocks.queryCoaching).not.toHaveBeenCalled();
  });

  it('says the campaign does not record calls, with a link to its Settings', async () => {
    mocks.getCoachingOptions.mockResolvedValue(coachingOptions({ records_calls: false }));
    renderView(`${TWO}&result=promises_rate`);
    const card = await screen.findByTestId('coaching-not-recorded');
    expect(within(card).getByRole('link').getAttribute('href')).toBe(`/agency/campaigns/${CAMPAIGN}/settings#recording`);
  });

  it('shows the first days with each picked agent’s progress to 40', async () => {
    mocks.getCoachingOptions.mockResolvedValue(
      coachingOptions({
        style_started_at: '2026-11-20T03:30:00.000Z',
        agents: [
          { agent_user_id: ANANYA, name: 'Ananya Iyer', conversations: 300, scored: 18, reportable: true, active: true },
          { agent_user_id: ROHIT, name: 'Rohit Kulkarni', conversations: 280, scored: 27, reportable: true, active: true },
        ],
      }),
    );
    renderView(`${TWO}&result=promises_rate`);
    const card = await screen.findByTestId('coaching-first-days');
    expect(card.textContent).toContain('Talking style started on 20 Nov. 45 calls analysed so far.');
    expect(card.textContent).toContain('18 of 40');
    expect(card.textContent).toContain('27 of 40');
  });

  it('says a busy read in its words with Try again, and keeps the last figures marked as such', async () => {
    renderView(`${TWO}&result=promises_rate`);
    await screen.findByTestId('coaching-answer');
    mocks.queryCoaching.mockRejectedValue(refusal(429, 'coaching_busy'));
    fireEvent.change(screen.getByTestId('coaching-result'), { target: { value: 'success_rate' } });
    const error = await screen.findByTestId('compare-error');
    expect(error.textContent).toContain('Too many comparisons are running right now. Try again in a few seconds.');
    expect(within(error).getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.getByTestId('coaching-stale').textContent).toContain('Showing the last figures that loaded');
    expect(screen.getByTestId('coaching-answer')).toBeTruthy();
  });

  it('says a refusal for analysis off as its state, not as an error', async () => {
    mocks.queryCoaching.mockRejectedValue(refusal(409, 'coaching_analysis_off'));
    renderView(`${TWO}&result=promises_rate`);
    await screen.findByTestId('coaching-analysis-off');
    expect(screen.queryByTestId('compare-error')).toBeNull();
  });

  it('says the daily limit and the older checklist in the action bar', async () => {
    const r = coachingResponse();
    r.cohort.coverage = { ...r.cohort.coverage, capped: 1140, capped_days: 3, older_version: 412 };
    mocks.queryCoaching.mockResolvedValue(r);
    renderView(`${TWO}&result=promises_rate`);
    expect((await screen.findByTestId('coaching-capped')).textContent).toBe('On 3 days the daily limit was reached and 1,140 calls were not analysed.');
    expect(screen.getByTestId('coaching-older').textContent).toBe('412 calls were analysed with an older checklist and are left out.');
  });
});

describe('S4: start a coaching plan', () => {
  async function openSheet() {
    renderView(`${TWO}&result=promises_rate`);
    fireEvent.click(await screen.findByTestId('coaching-start-plan'));
    return screen.getByTestId('coaching-plan-sheet');
  }

  it('pre-ticks the pointers, leaves Also worth a look unticked, and holds at three', async () => {
    const sheet = await openSheet();
    expect(within(sheet).getByRole('heading', { name: 'Coaching plan for Rohit Kulkarni' })).toBeTruthy();
    const boxes = within(sheet)
      .getAllByTestId('coaching-plan-focus')
      .map((o) => within(o).getAllByRole('checkbox')[0] as HTMLInputElement);
    expect(boxes.map((b) => b.checked)).toEqual([true, true, true, false, false, ...boxes.slice(5).map(() => false)]);
    // Full: a fourth cannot be ticked until one is unticked.
    expect(boxes[3]!.disabled).toBe(true);
    fireEvent.click(boxes[0]!);
    expect(boxes[3]!.disabled).toBe(false);
  });

  it('defaults the review to 14 days on and holds the note at 500 characters', async () => {
    const sheet = await openSheet();
    expect((within(sheet).getByTestId('coaching-plan-review') as HTMLInputElement).value).toBe('2026-12-12');
    const note = within(sheet).getByTestId('coaching-plan-note');
    fireEvent.change(note, { target: { value: 'x'.repeat(500) } });
    expect(within(sheet).getByTestId('coaching-plan-note-count').textContent).toBe('0 characters left');
    expect((screen.getByTestId('coaching-plan-save') as HTMLButtonElement).disabled).toBe(false);
    fireEvent.change(note, { target: { value: 'x'.repeat(501) } });
    expect(within(sheet).getByTestId('coaching-plan-note-count').textContent).toBe('1 character too many');
    expect((screen.getByTestId('coaching-plan-save') as HTMLButtonElement).disabled).toBe(true);
  });

  it('saves the choices and opens the plan; it never offers to share with the agent (D1)', async () => {
    mocks.createCoachingPlan.mockResolvedValue({ id: 'plan-9' });
    const sheet = await openSheet();
    expect(within(sheet).queryByText(/share/i)).toBeNull();
    const aim = within(sheet).getAllByRole('spinbutton')[0]!;
    fireEvent.change(aim, { target: { value: '60' } });
    fireEvent.change(within(sheet).getByTestId('coaching-plan-note'), { target: { value: '  Let us work on these.  ' } });
    fireEvent.click(screen.getByTestId('coaching-plan-save'));
    await screen.findByTestId('plan-page');
    const body = mocks.createCoachingPlan.mock.calls[0]![0] as AgencyCreateCoachingPlanRequest;
    expect(body).toMatchObject({
      campaign_id: CAMPAIGN,
      agent_user_id: ROHIT,
      compared_with_agent_id: ANANYA,
      result: { kind: 'builtin', key: 'promises_rate' },
      from: '2026-11-01',
      to: '2026-11-28',
      focus_facets: ['objections_answered', 'open_question_early', 'talk_share'],
      aims: [{ facet: 'objections_answered', target: 0.6 }],
      review_on: '2026-12-12',
      note: 'Let us work on these.',
    });
    expect(body.evidence!.map((e) => e.call_id)).toEqual(['call-1', 'call-2', 'call-3', 'call-4']);
    // The call's kind and attempt are the server's to write, never the client's to invent.
    for (const e of body.evidence!) expect(Object.keys(e).sort()).toEqual(['call_id', 'facet', 'kind', 'start_seconds', 'turn_index']);
  });

  it('says an active plan exists, with a way to it', async () => {
    mocks.createCoachingPlan.mockRejectedValue(new ApiError(409, { error: 'exists', code: 'coaching_plan_exists', message: 'x', plan_id: 'plan-old' }));
    await openSheet();
    fireEvent.click(screen.getByTestId('coaching-plan-save'));
    const error = await screen.findByTestId('coaching-plan-error');
    expect(error.textContent).toContain('This agent already has an active plan on this campaign.');
    expect(within(error).getByRole('link', { name: 'Open the plan' }).getAttribute('href')).toBe('/agency/coaching/plans/plan-old');
  });
});
