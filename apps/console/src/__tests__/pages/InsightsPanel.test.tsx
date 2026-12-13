import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { activity, allocation, health, readiness, summary, trends, uploads } from '../helpers/insights';

/**
 * The analytic tabs as a whole (decision IN13): the range in the URL, the lazy
 * range reads (only those the tab on screen shows), Refresh, Print, and the
 * status headline Overview picks. Each section's own figures
 * are covered in `InsightsSections.test.tsx`, each status in
 * `InsightsHeadline.test.tsx`.
 */

const api = vi.hoisted(() => ({
  getInsightsSummary: vi.fn(),
  getInsightsAllocation: vi.fn(),
  getInsightsReadiness: vi.fn(),
  getInsightsUploads: vi.fn(),
  getInsightsActivity: vi.fn(),
  getInsightsTrends: vi.fn(),
  getInsightsHealth: vi.fn(),
}));
vi.mock('../../api/agencyInsights', () => api);
vi.mock('../../contexts/TenantContext', () => ({
  useTenant: () => ({ tenantId: 'tenant-1', accountId: 'account-1', role: 'tenant_owner' }),
}));
vi.mock('@magick-agency/web-ui/contexts/ToastContext', () => ({
  useToast: () => ({ showToast: vi.fn(), showErrorToast: vi.fn() }),
}));

import { InsightsPanel } from '../../pages/agency/campaign-detail/insights/InsightsPanel';

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.search}</output>;
}

type PanelProps = Parameters<typeof InsightsPanel>[0];

function panelElement(props: Partial<PanelProps> = {}) {
  return <InsightsPanel campaignId="camp-1" canRetry onRetry={vi.fn()} refreshToken={0} shellStatus="running" view="overview" {...props} />;
}

function renderPanel(search = '', props: Partial<PanelProps> = {}) {
  return render(
    <MemoryRouter initialEntries={[`/agency/campaigns/camp-1/x${search}`]}>
      <Routes>
        <Route
          path="/agency/campaigns/:id/x"
          element={(
            <>
              {panelElement(props)}
              <LocationProbe />
            </>
          )}
        />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  api.getInsightsSummary.mockResolvedValue(summary('running'));
  api.getInsightsAllocation.mockResolvedValue(allocation());
  api.getInsightsReadiness.mockResolvedValue(readiness());
  api.getInsightsUploads.mockResolvedValue(uploads());
  api.getInsightsActivity.mockResolvedValue(activity());
  api.getInsightsTrends.mockResolvedValue(trends());
  api.getInsightsHealth.mockResolvedValue(health());
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('Insights — first paint', () => {
  it('paints Overview’s as-of-now numbers, then the reads it shows and no others', async () => {
    renderPanel();
    expect(await screen.findByTestId('headline-running')).toBeTruthy();
    expect(screen.getByTestId('insights-roster')).toBeTruthy();
    expect(screen.getByTestId('overview-kpis')).toBeTruthy();
    await waitFor(() => expect(api.getInsightsHealth).toHaveBeenCalledTimes(1));
    // Lifetime: no range on the wire.
    expect(api.getInsightsActivity).toHaveBeenCalledWith('camp-1', {}, 'tenant-1', 'account-1');
    // The trends are the Calls tab's alone, and the uploads are on Settings.
    expect(api.getInsightsTrends).not.toHaveBeenCalled();
    expect(api.getInsightsUploads).not.toHaveBeenCalled();
    // No detail table on Overview.
    expect(screen.queryByTestId('insights-calls')).toBeNull();
    expect(screen.queryByTestId('insights-allocation')).toBeNull();
  });

  it('shows each tab its own sections over the same reads, loading each read once', async () => {
    const view = renderPanel();
    await waitFor(() => expect(api.getInsightsHealth).toHaveBeenCalledTimes(1));
    const show = (next: PanelProps['view']) =>
      view.rerender(
        <MemoryRouter initialEntries={['/agency/campaigns/camp-1/x']}>
          <Routes><Route path="/agency/campaigns/:id/x" element={panelElement({ view: next })} /></Routes>
        </MemoryRouter>,
      );

    // Each tab shows exactly its own sections, and none of another tab's.
    const SECTIONS = [
      'overview-kpis', 'insights-attention', 'insights-roster',
      'insights-calls', 'insights-trends',
      'insights-agents', 'insights-allocation', 'insights-overrides',
      'insights-callbacks',
      'insights-health', 'insights-recording',
    ];
    const showsOnly = async (mine: string[]) => {
      for (const id of mine) expect(await screen.findByTestId(id)).toBeTruthy();
      expect(SECTIONS.filter((id) => !mine.includes(id) && screen.queryByTestId(id) !== null)).toEqual([]);
    };

    await showsOnly(['overview-kpis', 'insights-attention', 'insights-roster']);

    show('calls');
    await showsOnly(['insights-calls', 'insights-trends']);

    show('agents');
    await showsOnly(['insights-agents', 'insights-allocation', 'insights-overrides']);

    show('callbacks');
    await showsOnly(['insights-callbacks']);

    show('health');
    await showsOnly(['insights-health', 'insights-recording']);

    show('overview');
    await showsOnly(['overview-kpis', 'insights-attention', 'insights-roster']);
    // Going back and forth never read anything twice.
    expect(api.getInsightsActivity).toHaveBeenCalledTimes(1);
    expect(api.getInsightsHealth).toHaveBeenCalledTimes(1);
    expect(api.getInsightsTrends).toHaveBeenCalledTimes(1);
  });

  it('says when a read Overview needs has failed, instead of “Checking…” and “…” for ever', async () => {
    api.getInsightsHealth.mockRejectedValue(new Error('The health read failed.'));
    renderPanel();
    expect((await screen.findByTestId('overview-error')).textContent).toBe('The health read failed. Refresh to try again.');
    expect(within(screen.getByTestId('overview-kpi-abandonment')).getByText('—')).toBeTruthy();
    expect(screen.getByTestId('teaser-health').textContent).toContain('Could not load.');
    // The attention list has stopped waiting, and says the health checks did not run rather than give an all-clear.
    await waitFor(() => expect(screen.queryByText('Checking…')).toBeNull());
    expect(screen.getByTestId('attention-skipped').textContent).toContain('did not run: the read failed.');
    // A read that answered still shows.
    expect(within(screen.getByTestId('overview-kpi-dials')).queryByText('—')).toBeNull();
  });

  it('says a range that cannot be sent is why the Overview has no range figures, and never gives an all-clear', async () => {
    const empty = allocation();
    empty.totals.callbacks_overdue = 0;
    api.getInsightsAllocation.mockResolvedValue(empty);
    api.getInsightsSummary.mockResolvedValue(summary('completed'));
    renderPanel('?from=2026-11-03&to=2026-11-01');
    await screen.findByTestId('overview-kpis');
    for (const id of ['dials', 'connect', 'successes', 'abandonment']) {
      expect(within(screen.getByTestId(`overview-kpi-${id}`)).getByText('—')).toBeTruthy();
    }
    expect(screen.getByTestId('teaser-calls').textContent).toContain('Choose a valid range to see these figures.');
    expect(screen.getByTestId('teaser-health').textContent).toContain('Choose a valid range to see these figures.');
    expect((await screen.findByTestId('attention-skipped')).textContent).toContain('did not run: choose a valid range.');
    expect(screen.queryByText('Nothing needs you right now.')).toBeNull();
    expect(api.getInsightsHealth).not.toHaveBeenCalled();
  });

  it('opens the tab an attention item names, keeping the range', async () => {
    renderPanel('?range=7d');
    const item = await screen.findByTestId('attention-callbacks-overdue');
    expect(within(item).getByRole('link', { name: 'Callbacks' }).getAttribute('href')).toBe('/agency/campaigns/camp-1/callbacks?range=7d');
    // Settings is not an analytic tab: the range would mean nothing there.
    const hours = await screen.findByTestId('attention-calling-hours-default');
    expect(within(hours).getByRole('link', { name: 'Settings' }).getAttribute('href')).toBe('/agency/campaigns/camp-1/settings');
    expect(screen.getByTestId('teaser-calls').getAttribute('href')).toBe('/agency/campaigns/camp-1/calls?range=7d');
  });

  it('reports the callbacks overdue now, for the Callbacks tab’s badge, with the campaign they were read for', async () => {
    const onCallbacksOverdue = vi.fn();
    const rows = allocation();
    rows.totals.callbacks_overdue = 4;
    api.getInsightsAllocation.mockResolvedValue(rows);
    renderPanel('', { onCallbacksOverdue });
    await waitFor(() => expect(onCallbacksOverdue).toHaveBeenLastCalledWith(4, rows.campaign_id));
  });

  it('links the Callbacks tab to the account’s Callbacks list on an active campaign, with the polled overdue count', async () => {
    const rows = allocation();
    rows.totals.callbacks_overdue = 7;
    rows.totals.callbacks_due_today = 3;
    api.getInsightsAllocation.mockResolvedValue(rows);
    // The range read says 4: the figure is the polled allocation's, the tab badge's.
    renderPanel('', { view: 'callbacks', shellStatus: 'paused' });
    const card = await screen.findByTestId('kpi-callbacks-open');
    await waitFor(() => expect(within(card).getByRole('link', { name: /overdue callbacks/ }).textContent).toBe('7'));
    expect(within(card).getByRole('link', { name: /overdue callbacks/ }).getAttribute('href')).toBe('/agency/callbacks?campaign=camp-1');
    expect(within(card).getByRole('link', { name: /due later today/ }).getAttribute('href')).toBe('/agency/callbacks?campaign=camp-1&due=today');
    expect(screen.getByTestId('callbacks-see-list').getAttribute('href')).toBe('/agency/callbacks?campaign=camp-1');
  });

  it('links nowhere from the Callbacks tab once the campaign is no longer active', async () => {
    renderPanel('', { view: 'callbacks', shellStatus: 'completed' });
    const card = await screen.findByTestId('kpi-callbacks-open');
    expect(within(card).queryAllByRole('link')).toEqual([]);
    expect(screen.queryByTestId('callbacks-see-list')).toBeNull();
  });

  it('does not start a range read before the summary has answered', async () => {
    let answer: (value: unknown) => void = () => {};
    api.getInsightsSummary.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    renderPanel();
    await waitFor(() => expect(api.getInsightsSummary).toHaveBeenCalled());
    expect(api.getInsightsActivity).not.toHaveBeenCalled();
    answer(summary('running'));
    await waitFor(() => expect(api.getInsightsActivity).toHaveBeenCalledTimes(1));
  });

  it('says what went wrong when the summary cannot be read', async () => {
    api.getInsightsSummary.mockRejectedValue(new Error('The insights store is unavailable.'));
    renderPanel();
    expect(await screen.findByText('The insights store is unavailable.')).toBeTruthy();
  });

  it('shows the draft checklist, and reads readiness for it', async () => {
    api.getInsightsSummary.mockResolvedValue(summary('draft'));
    renderPanel();
    expect(await screen.findByTestId('headline-draft')).toBeTruthy();
    await screen.findByTestId('readiness-roster_uploaded');
    expect(api.getInsightsReadiness).toHaveBeenCalledTimes(1);
  });
});

describe('Insights — the range', () => {
  it('reads Today in the campaign zone and keeps it in the URL', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-04T01:00:00.000Z'));
    renderPanel('', { view: 'calls' });
    await screen.findByTestId('insights-calls');

    fireEvent.click(screen.getByRole('button', { name: 'Today' }));
    expect(screen.getByTestId('location').textContent).toBe('?range=today');
    // From the Kolkata midnight (18:30 UTC the day before) to now: the clock
    // has moved a few milliseconds since it was set.
    await waitFor(() =>
      expect(api.getInsightsActivity).toHaveBeenLastCalledWith(
        'camp-1',
        { from: '2026-11-03T18:30:00.000Z', to: expect.stringMatching(/^2026-11-04T01:00:0/) },
        'tenant-1',
        'account-1',
      ),
    );
    // A day defaults to hourly trends.
    expect(api.getInsightsTrends.mock.calls.at(-1)?.[2]).toBe('hour');
    expect(screen.getByRole('button', { name: 'Today' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('opens on the range a shared link names', async () => {
    renderPanel('?from=2026-11-01&to=2026-11-02');
    await waitFor(() =>
      expect(api.getInsightsActivity).toHaveBeenCalledWith(
        'camp-1',
        { from: '2026-10-31T18:30:00.000Z', to: '2026-11-02T18:30:00.000Z' },
        'tenant-1',
        'account-1',
      ),
    );
    expect(screen.getByRole('button', { name: 'Custom' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('applies a custom range from the date pickers', async () => {
    renderPanel('', { view: 'calls' });
    await screen.findByTestId('insights-calls');
    fireEvent.click(screen.getByRole('button', { name: 'Custom' }));
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-11-01' } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-11-03' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    expect(screen.getByTestId('location').textContent).toBe('?from=2026-11-01&to=2026-11-03');
  });

  it('refuses a backwards range on screen and fetches nothing for it', async () => {
    renderPanel('?from=2026-11-03&to=2026-11-01', { view: 'calls' });
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toBe('The start date is after the end date.');
    expect(within(screen.getByTestId('insights-calls')).getByText('Choose a valid range to see these figures.')).toBeTruthy();
    expect(api.getInsightsActivity).not.toHaveBeenCalled();
  });

  it('a lifetime the server clamped to 92 days says so, and its numbers link to that window', async () => {
    const clamped = { from: '2026-08-04T10:15:00.000Z', to: '2026-11-04T10:15:00.000Z', lifetime: true, clamped: true, timezone: 'Asia/Kolkata' };
    api.getInsightsActivity.mockResolvedValue(activity({ range: clamped }));
    api.getInsightsTrends.mockResolvedValue(trends({ range: clamped }));
    api.getInsightsHealth.mockResolvedValue(health({ range: clamped }));
    renderPanel('', { view: 'calls' });
    expect(await screen.findByText(/follow the range \(Last 92 days\)/)).toBeTruthy();
    // Still asked as the lifetime: the server decides the window.
    expect(api.getInsightsActivity).toHaveBeenCalledWith('camp-1', {}, 'tenant-1', 'account-1');
    const link = await waitFor(() => within(screen.getByTestId('insights-calls')).getAllByRole('link', { name: /connected calls$/ })[0]!);
    const params = new URLSearchParams(link.getAttribute('href')!.split('?')[1]);
    expect(params.get('dialed_from')).toBe(clamped.from);
    expect(params.get('dialed_to')).toBe(clamped.to);
  });

  it('a lifetime the server served whole stays "Lifetime", its links unwindowed', async () => {
    renderPanel('', { view: 'calls' });
    expect(await screen.findByText(/follow the range \(Lifetime\)/)).toBeTruthy();
    const link = await waitFor(() => within(screen.getByTestId('insights-calls')).getAllByRole('link', { name: /connected calls$/ })[0]!);
    expect(link.getAttribute('href')).not.toContain('dialed_from');
  });

  it('labels the figures that are live and says the rest follow the range', async () => {
    renderPanel('?range=yesterday');
    expect(await screen.findByText(/figures marked “now” are live; the rest follow the range \(Yesterday\)/)).toBeTruthy();
    expect(screen.getByTestId('overview-kpi-reached').textContent).toContain('Reached · now');
    expect(await screen.findByText('Dials · Yesterday')).toBeTruthy();
    // The fixture has soft-phone calls, so the dialler's rate is named as the dialler's (SR1, SR5)
    // once the activity read lands; before it, the KPI reads plain "Connect rate". Waited for, so a
    // slow render cannot catch the label in between.
    expect(await screen.findByText('Dialler connect rate · Yesterday')).toBeTruthy();
    expect(screen.getByText('Successes · Yesterday')).toBeTruthy();
    expect(screen.getByText(/Times in Asia\/Kolkata/)).toBeTruthy();
  });
});

describe('Insights — Refresh and Print', () => {
  it('names its stamp "Figures", so it is not read against the header’s own refresh stamp', async () => {
    // QA: the header said "Auto-refreshing" and this said "not refreshing", both as "Updated".
    renderPanel();
    await waitFor(() => expect(screen.getByTestId('insights-updated').textContent).toMatch(/^Figures updated .+ · “now” figures auto-refresh$/));

    cleanup();
    api.getInsightsSummary.mockResolvedValue(summary('stopped'));
    renderPanel();
    await waitFor(() => expect(screen.getByTestId('insights-updated').textContent).toMatch(/^Figures updated .+ · not auto-refreshing$/));
  });

  it('Refresh re-reads every section the tab shows and tells a screen reader it did', async () => {
    renderPanel();
    await screen.findByTestId('overview-kpis');
    await waitFor(() => expect(api.getInsightsHealth).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('insights-announcement').textContent).toBe('');

    fireEvent.click(screen.getByRole('button', { name: 'Refresh insights' }));
    await waitFor(() => expect(api.getInsightsHealth).toHaveBeenCalledTimes(2));
    expect(api.getInsightsSummary).toHaveBeenCalledTimes(2);
    expect(api.getInsightsAllocation).toHaveBeenCalledTimes(2);
    expect(api.getInsightsActivity).toHaveBeenCalledTimes(2);
    expect(api.getInsightsTrends).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByTestId('insights-announcement').textContent).toMatch(/^Insights updated at /));
    expect(screen.getByTestId('insights-announcement').getAttribute('aria-live')).toBe('polite');
    expect(screen.getByTestId('insights-updated').getAttribute('aria-live')).toBeNull();
  });

  it('re-reads when the shell’s Refresh token moves, and when the shell’s status changes', async () => {
    const view = renderPanel('', { view: 'calls' });
    await screen.findByTestId('insights-calls');
    await waitFor(() => expect(api.getInsightsActivity).toHaveBeenCalledTimes(1));

    view.rerender(
      <MemoryRouter initialEntries={['/agency/campaigns/camp-1/x']}>
        <Routes>
          <Route path="/agency/campaigns/:id/x" element={panelElement({ view: 'calls', refreshToken: 1, shellStatus: 'paused' })} />
        </Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(api.getInsightsActivity).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(api.getInsightsSummary.mock.calls.length).toBeGreaterThanOrEqual(3));
  });

  it('prints only once every range section has loaded', async () => {
    const print = vi.fn();
    Object.assign(window, { print });
    let answerHealth: (value: unknown) => void = () => {};
    api.getInsightsHealth.mockReturnValue(new Promise((resolve) => { answerHealth = resolve; }));
    renderPanel();
    await screen.findByTestId('overview-kpis');

    fireEvent.click(screen.getByRole('button', { name: 'Print' }));
    expect(screen.getByRole('button', { name: 'Preparing…' })).toBeTruthy();
    await new Promise((r) => setTimeout(r, 20));
    expect(print).not.toHaveBeenCalled();

    answerHealth(health());
    await waitFor(() => expect(print).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole('button', { name: 'Print' })).toBeTruthy();
  });

  it('prints the whole report, every tab, while the screen keeps showing only this one', async () => {
    let printed: string[] = [];
    Object.assign(window, {
      print: vi.fn(() => {
        printed = [...document.querySelectorAll('[data-print-view]')].map((el) => el.getAttribute('data-print-view') ?? '');
        // Each tab's sections are there, in the print-only wrapper.
        for (const id of ['insights-calls', 'insights-trends', 'insights-agents', 'insights-allocation', 'insights-callbacks', 'insights-health', 'insights-recording']) {
          expect(screen.getByTestId(id).closest('[data-print-view]')).toBeTruthy();
        }
      }),
    });
    renderPanel();
    await screen.findByTestId('overview-kpis');
    expect(api.getInsightsTrends).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Print' }));
    await waitFor(() => expect(window.print).toHaveBeenCalledTimes(1));
    expect(printed).toEqual(['calls', 'agents', 'callbacks', 'health']);
    // The trends are the Calls tab's, read for the printout.
    expect(api.getInsightsTrends).toHaveBeenCalledTimes(1);
    // Overview itself is on screen, not wrapped.
    expect(screen.getByTestId('overview-kpis').closest('[data-print-view]')).toBeNull();
    // After printing, the other tabs are gone from the page again.
    await waitFor(() => expect(document.querySelector('[data-print-view]')).toBeNull());
  });

  it('shows Calls by type on Overview once the activity is read, and prints the table once', async () => {
    let tablesPrinted = -1;
    Object.assign(window, { print: vi.fn(() => { tablesPrinted = screen.getAllByTestId('calls-by-type-table').length; }) });
    renderPanel();
    // The range holds soft-phone calls, so a second type shows (SR5): the panel is on Overview.
    const panel = await screen.findByTestId('insights-calls-by-type');
    expect(panel.textContent).toContain('Soft phone');
    expect(panel.textContent).toContain('All calls');
    fireEvent.click(screen.getByRole('button', { name: 'Print' }));
    await waitFor(() => expect(window.print).toHaveBeenCalledTimes(1));
    // The printout is every tab: the Calls tab's table, and not the Overview's copy beside it.
    expect(tablesPrinted).toBe(1);
    await waitFor(() => expect(screen.getByTestId('insights-calls-by-type')).toBeTruthy());
  });
});
