import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, within, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { ReactElement } from 'react';
import { activity, allocation, allocationRow, health, roster, summary, trends, uploads, ZONE } from '../helpers/insights';

/**
 * Each Insights section against a reconciling sample (`helpers/insights.ts`):
 * what it reads out, that it is drawn to scale, that every number opens the
 * matching filtered list, and that its CSV is the rows it shows.
 */

const mocks = vi.hoisted(() => ({
  downloadCsv: vi.fn(),
  downloadRejectedRows: vi.fn(),
  showErrorToast: vi.fn(),
}));
vi.mock('../../utils/agency/insights/csv', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/agency/insights/csv')>()),
  downloadCsv: mocks.downloadCsv,
}));
vi.mock('../../api/agencyCampaigns', () => ({ downloadRejectedRows: mocks.downloadRejectedRows }));
vi.mock('@magick-agency/web-ui/contexts/ToastContext', () => ({
  useToast: () => ({ showToast: vi.fn(), showErrorToast: mocks.showErrorToast }),
}));

import { RosterSection } from '../../pages/agency/campaign-detail/insights/RosterSection';
import { OverviewCallsByType } from '../../pages/agency/campaign-detail/insights/CallsByType';
import { OverviewKpis } from '../../pages/agency/campaign-detail/insights/OverviewSection';
import { reconciliationLabel } from '../../pages/agency/campaign-detail/insights/InsightsParts';
import { AllocationSection } from '../../pages/agency/campaign-detail/insights/AllocationSection';
import {
  CallbacksSection,
  CallsSection,
  OverridesSection,
  outcomeLines,
  type RangeSectionContext,
} from '../../pages/agency/campaign-detail/insights/ActivitySections';
import { AgentsSection } from '../../pages/agency/campaign-detail/insights/AgentsSection';
import { TrendsSection, bestHour } from '../../pages/agency/campaign-detail/insights/TrendsSection';
import { HealthSection, RecordingSection } from '../../pages/agency/campaign-detail/insights/HealthSection';
import { LifecyclePanel } from '../../pages/agency/campaign-detail/insights/CampaignFacts';
import { UploadsSection } from '../../pages/agency/campaign-detail/insights/UploadsSection';

const NAMES: Record<string, string> = { usr_priya: 'Priya Nair', usr_vikram: 'Vikram Rao', usr_meera: 'Meera Iyer' };
const ctx: RangeSectionContext = {
  campaignId: 'camp-1',
  campaignName: 'EMI Recovery',
  range: { from: '2026-11-03T18:30:00.000Z', to: '2026-11-04T10:12:00.000Z' },
  rangeLabel: 'Today',
  agentName: (id) => (id === null ? 'Unassigned' : NAMES[id] ?? 'Unknown agent'),
};
// Every attempts link lists placed dials, the range half-open on dialed_at (links.ts).
// Every dials link opens the Call log on its Dialler chip: Insights counts the dialler's dials alone (SR1, CL11).
const RANGE_QS = 'placed=1&dialed_from=2026-11-03T18%3A30%3A00.000Z&dialed_to=2026-11-04T10%3A12%3A00.000Z&type=dialler';

function show(node: ReactElement) {
  return render(<MemoryRouter>{node}</MemoryRouter>);
}

/** The text of the CSV the n-th "… CSV" button on screen would download. */
function csvOf(name: RegExp | string): string {
  fireEvent.click(screen.getByRole('button', { name }));
  const call = mocks.downloadCsv.mock.calls.at(-1);
  return call?.[1] as string;
}

function hrefOf(scope: HTMLElement, name: string | RegExp): string | null {
  return within(scope).getByRole('link', { name }).getAttribute('href');
}

/** The line under a figure. The hint beside the label is not part of it. */
function subLine(testId: string): string {
  const sub = screen.getByTestId(testId).querySelector('[data-part="sub"]');
  expect(sub).not.toBeNull();
  return sub?.textContent ?? '';
}

const BY_TYPE_ROWS = { calls: 'Calls', connected: 'Connected', reached: 'Reached a person', talk: 'Talk time', missed: 'Missed by us', rate: 'Rate' } as const;

/** The Calls by type table's column headers, in order. */
function columnHeaders(): string[] {
  return [...screen.getByTestId('calls-by-type-table').querySelectorAll('thead th')].map((th) => th.textContent ?? '');
}

/** One cell of the Calls by type table: the row by its figure, the column by its header. */
function cell(row: keyof typeof BY_TYPE_ROWS, column: string): string {
  const table = screen.getByTestId('calls-by-type-table');
  const at = columnHeaders().indexOf(column);
  expect(at, `no ${column} column`).toBeGreaterThan(0);
  const line = [...table.querySelectorAll('tbody tr')].find((tr) => tr.children[0]?.textContent === BY_TYPE_ROWS[row]);
  expect(line, `no ${BY_TYPE_ROWS[row]} row`).toBeDefined();
  return line?.children[at]?.textContent ?? '';
}

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe('roster and progress', () => {
  it('reads penetration, completion and attempts per contact from the counts', () => {
    show(<RosterSection campaignId="camp-1" campaignName="EMI Recovery" roster={roster()} />);
    expect(screen.getByTestId('kpi-penetration').textContent).toContain('62%');
    expect(screen.getByTestId('kpi-completion').textContent).toContain('40%');
    expect(screen.getByTestId('kpi-attempts-per-contact').textContent).toContain('2.0');
    expect(screen.getByTestId('kpi-attempts-per-contact').textContent).toContain('1: 48.4% · 2: 29% · 3: 14.5% · 4+: 8.1%');
  });

  it('draws the funnel to scale and links each state to its contacts', () => {
    show(<RosterSection campaignId="camp-1" campaignName="EMI Recovery" roster={roster()} />);
    const due = screen.getByTestId('funnel-waiting_due_now');
    expect((due.querySelector('[style]') as HTMLElement).style.width).toBe('30%');
    expect(hrefOf(due, /300 contacts: Due now/)).toBe('/agency/campaigns/camp-1/contacts?state=pending&waiting=due_now');
    expect(hrefOf(screen.getByTestId('funnel-in_wrapup'), /In wrap-up/)).toBe('/agency/campaigns/camp-1/contacts?state=connected');
    expect(hrefOf(screen.getByTestId('funnel-suppressed_dnc'), /Do Not Call/)).toBe('/agency/campaigns/camp-1/contacts?state=suppressed&suppressed_reason=dnc');
  });

  it('shows the server’s reconciliation as a fact, and a failed one as a failure', () => {
    const r = roster({ reconciliation: [{ check: 'contact_states_vs_total', expected: 1000, actual: 998, ok: false }] });
    show(<RosterSection campaignId="camp-1" campaignName="EMI Recovery" roster={r} />);
    const chip = within(screen.getByTestId('reconciliation')).getByText(/States add up/);
    expect(chip.getAttribute('data-ok')).toBe('false');
    expect(chip.textContent).toContain('998 of 1,000');
  });

  it('labels every reconciliation the server sends (docs/insights.md "API")', () => {
    expect(reconciliationLabel('contact_states_vs_total')).toBe('States add up to the roster');
    expect(reconciliationLabel('attempts_per_contact_vs_attempted')).toBe('Attempts per contact add up to the attempted');
    expect(reconciliationLabel('waiting_vs_pending')).toBe('Waiting adds up to the pending contacts');
    expect(reconciliationLabel('allocated_plus_unassigned_vs_total')).toBe('Allocated and unassigned add up to the roster');
    expect(reconciliationLabel('agent_buckets_vs_allocated')).toBe('Each agent’s states add up to their allocation');
  });

  it('exports the funnel with raw numbers', () => {
    show(<RosterSection campaignId="camp-1" campaignName="EMI Recovery" roster={roster()} />);
    const csv = csvOf('Download CSV');
    expect(mocks.downloadCsv.mock.calls[0]?.[0]).toBe('insights-roster-EMI Recovery.csv');
    expect(csv.split('\r\n')[0]).toBe('State,Part of,Contacts');
    expect(csv).toContain('Due now,Waiting,300\r\n');
    expect(csv).toContain('Total,,1000\r\n');
  });
});

describe('allocation', () => {
  function renderAllocation(over = {}) {
    return show(<AllocationSection campaignId="camp-1" campaignName="EMI Recovery" allocation={allocation(over)} timezone={ZONE} />);
  }

  it('says a shared pool with nothing assigned in one line, and keeps its table of zeros a click away', () => {
    const zero = allocationRow({ allocated: 0, attempted: 0, not_attempted: 0, due_now: 0 });
    renderAllocation({
      assignment_mode: 'pool',
      agents: [zero],
      unassigned: { ...allocation().totals, allocated: 1000, not_attempted: 380 },
    });
    expect(screen.getByTestId('allocation-pool-only').textContent).toContain('all 1,000 sit in the shared pool');
    expect(screen.getByTestId('allocation-pool-only').textContent).toContain('380 have not been dialled yet');
    expect(screen.queryByTestId('allocation-table')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show the table' }));
    expect(screen.getByTestId('allocation-table')).toBeTruthy();
  });

  it('has a row per agent, then Unassigned and Total, as table semantics', () => {
    renderAllocation();
    const table = screen.getByTestId('allocation-table');
    const rows = within(table).getAllByRole('row');
    expect(rows.map((r) => within(r).queryAllByRole('rowheader')[0]?.textContent ?? 'header')).toEqual([
      'header',
      'Priya Nairbacklog 1.5×',
      'Vikram Rao',
      'Unassigned',
      'Total',
    ]);
    expect(within(table).getAllByRole('columnheader')[0]?.textContent).toBe('Agent');
  });

  it('links each count to that owner’s contacts, the pool to unassigned, and redials to attempts', () => {
    renderAllocation();
    const table = screen.getByTestId('allocation-table');
    const [, priya, , pool] = within(table).getAllByRole('row');
    expect(hrefOf(priya!, '120 due now')).toBe('/agency/campaigns/camp-1/contacts?state=pending&waiting=due_now&assigned_to=usr_priya');
    expect(hrefOf(priya!, '12 redials')).toBe('/agency/campaigns/camp-1/attempts?agent_user_id=usr_priya&redial=1&placed=1&type=dialler');
    expect(hrefOf(pool!, '200 allocated')).toBe('/agency/campaigns/camp-1/contacts?assigned_to=unassigned');
  });

  it('sorts by a column, keeping Unassigned and Total at the foot', () => {
    renderAllocation();
    const table = screen.getByTestId('allocation-table');
    fireEvent.click(within(table).getByRole('button', { name: 'Successes' }));
    const names = () => within(table).getAllByRole('rowheader').map((c) => c.textContent);
    expect(names()).toEqual(['Priya Nairbacklog 1.5×', 'Vikram Rao', 'Unassigned', 'Total']);
    expect(within(table).getByRole('columnheader', { name: /Successes/ }).getAttribute('aria-sort')).toBe('descending');
    fireEvent.click(within(table).getByRole('button', { name: /Successes/ }));
    expect(names()).toEqual(['Vikram Rao', 'Priya Nairbacklog 1.5×', 'Unassigned', 'Total']);
  });

  it('calls out the at-risk backlog, the imbalance and the last bulk change', () => {
    renderAllocation();
    expect(screen.getByTestId('allocation-at-risk').textContent).toContain('60 due contacts held by Vikram Rao');
    expect(screen.getByTestId('allocation-imbalance').textContent).toContain('Priya Nair’s due queue is 1.5× the staffed average.');
    expect(screen.getByText(/Last bulk change/).parentElement?.textContent).toContain('Rebalance, 600 contacts, by Anita Kulkarni');
    expect(screen.getByTestId('allocation-history')).toBeTruthy();
  });

  it('exports the agents, then the Unassigned and Total rows', () => {
    renderAllocation();
    const lines = csvOf('Download CSV').trim().split('\r\n');
    expect(lines[0]?.startsWith('Agent,Allocated,Attempted,Not yet,Due now')).toBe(true);
    expect(lines.map((l) => l.split(',')[0])).toEqual(['Agent', 'Priya Nair', 'Vikram Rao', 'Unassigned', 'Total']);
    expect(lines[4]?.split(',')[1]).toBe('1000');
  });
});

describe('calls and outcomes', () => {
  it('reads dials, connect rate, redials and handle time', () => {
    show(<CallsSection ctx={ctx} activity={activity()} />);
    // Human connects over first dials (/stats connect_rate_pct): 360 / (1,240 dials - 41 redials).
    // The range holds soft-phone calls, so the dialler's rate is named as the dialler's (SR1).
    // The 400 Connected figure is not the rate's numerator, so the line names both counts.
    expect(subLine('kpi-connected')).toBe('Dialler connect rate 30% · 360 people answered, of 1,199 first dials placed');
    const connected = screen.getByTestId('kpi-connected');
    expect(within(connected).queryByRole('tooltip')).toBeNull();
    const explain = within(connected).getByRole('button', { name: 'Explain' });
    fireEvent.pointerDown(explain);
    fireEvent.click(explain);
    expect(screen.getByRole('tooltip').textContent).toContain('not this number over dials');
    expect(screen.getByTestId('kpi-redials').textContent).toContain('29 connected · 3 hit the limit · 1 refused at the limit');
    expect(screen.getByTestId('kpi-aht').textContent).toContain('3m 41s');
    // 7 soft-phone calls in range: their column of Calls by type, with the soft phone off.
    expect(cell('calls', 'Soft phone')).toBe('7 dialled');
  });

  describe('the soft phone beside the dialler (SR1, SR5)', () => {
    type Soft = { placed: number; connected: number; human_connects: number; talk_seconds: number };
    const withSoft = (softphone: Soft) => {
      const a = activity();
      return { ...a, calls: { ...a.calls, softphone, softphone_calls: softphone.placed } };
    };

    it('shows the soft phone\'s column and All calls, never moving the dialler\'s rate', () => {
      show(<CallsSection ctx={ctx} activity={withSoft({ placed: 40, connected: 30, human_connects: 20, talk_seconds: 3600 })} />);
      // The dialler's: 360 human connects over 1,240 dials − 41 redials, whatever the soft phone did.
      expect(subLine('kpi-connected')).toBe('Dialler connect rate 30% · 360 people answered, of 1,199 first dials placed');
      expect(columnHeaders()).toEqual(['Today', 'Dialler', 'Soft phone', 'All calls']);
      expect(cell('calls', 'Dialler')).toBe('1,240 dialled');
      expect(cell('calls', 'Soft phone')).toBe('40 dialled');
      expect(cell('connected', 'Soft phone')).toBe('30');
      expect(cell('reached', 'Soft phone')).toBe('20');
      expect(cell('talk', 'Soft phone')).toBe('1h');
      expect(cell('rate', 'Dialler')).toBe('30%Dialler connect rate');
      expect(cell('rate', 'Soft phone')).toBe('50%Soft-phone connect rate');
      // All calls adds the counts: 1,240 + 40; 400 + 30; 360 + 20. Never a rate.
      expect(cell('calls', 'All calls')).toBe('1,280');
      expect(cell('connected', 'All calls')).toBe('430');
      expect(cell('reached', 'All calls')).toBe('380');
      expect(cell('rate', 'All calls')).toBe('not added');
      // The dialler and the soft phone together are the Outbound connect rate: (360 + 20) / (1,199 + 40) = 30.7%.
      const outbound = screen.getByTestId('outbound-connect-rate').textContent;
      expect(outbound).toContain('Outbound connect rate 30.7%');
      expect(outbound).toContain('380 people answered of 1,239 first dials and soft-phone calls');
      expect(screen.getByTestId('insights-calls').textContent).not.toMatch(/all calls connect rate/i);
      expect(screen.getByTestId('calls-by-type-note').textContent).toBe(
        'All calls adds the two types. Each call is counted once, under the type it was. Rates are not added together: '
        + 'the dialler’s measures the list and the pacing and the soft phone’s the numbers agents chose.',
      );
      // No inbound call, inbound off: no Inbound column and no Missed by us row.
      expect(screen.queryByTestId('calls-by-type-follow-ups')).toBeNull();
    });

    it('withholds the soft phone\'s rate below 25 calls placed, as every rate on the page', () => {
      show(<CallsSection ctx={ctx} activity={withSoft({ placed: 7, connected: 4, human_connects: 3, talk_seconds: 0 })} />);
      expect(cell('rate', 'Soft phone')).toBe('Not enough calls yetSoft-phone connect rate');
    });

    it('with the soft phone off and none in range: no table, and the rate is just the connect rate', () => {
      show(<CallsSection ctx={{ ...ctx, softphoneEnabled: false }} activity={withSoft({ placed: 0, connected: 0, human_connects: 0, talk_seconds: 0 })} />);
      expect(screen.queryByTestId('calls-by-type')).toBeNull();
      expect(screen.queryByTestId('outcomes-by-type')).toBeNull();
      expect(screen.queryByTestId('outbound-connect-rate')).toBeNull();
      expect(subLine('kpi-connected')).toBe('Connect rate 30% · 360 people answered, of 1,199 first dials placed');
      expect(subLine('kpi-connected')).not.toContain('Dialler');
    });

    it('with the soft phone on and none in range: the figures, at zero', () => {
      show(<CallsSection ctx={{ ...ctx, softphoneEnabled: true }} activity={withSoft({ placed: 0, connected: 0, human_connects: 0, talk_seconds: 0 })} />);
      expect(cell('rate', 'Soft phone')).toBe('—Soft-phone connect rate');
      expect(cell('calls', 'All calls')).toBe('1,240');
    });

    it('with the soft phone off, calls already logged in range still show', () => {
      show(<CallsSection ctx={{ ...ctx, softphoneEnabled: false }} activity={withSoft({ placed: 2, connected: 1, human_connects: 1, talk_seconds: 60 })} />);
      expect(cell('calls', 'Soft phone')).toBe('2 dialled');
    });

    it('from a server that predates the counts: no soft-phone figures', () => {
      const a = activity();
      const { softphone: _gone, ...older } = a.calls;
      show(<CallsSection ctx={{ ...ctx, softphoneEnabled: true }} activity={{ ...a, calls: older as typeof a.calls }} />);
      expect(screen.queryByTestId('calls-by-type')).toBeNull();
      expect(subLine('kpi-connected')).toBe('Connect rate 30% · 360 people answered, of 1,199 first dials placed');
    });
  });

  describe('inbound calls beside both, and Calls by type (call log P4, CL7)', () => {
    const inboundCounts = { received: 57, answered: 44, missed: 13, open_follow_ups: 6, talk_seconds: 10_500, open_hours: 53 };
    const withTypes = (over: { softphone?: { placed: number; connected: number; human_connects: number; talk_seconds: number }; inbound?: typeof inboundCounts } = {}) => {
      const a = activity();
      const softphone = over.softphone ?? { placed: 40, connected: 30, human_connects: 20, talk_seconds: 3600 };
      return {
        ...a,
        calls: { ...a.calls, softphone, softphone_calls: softphone.placed, inbound: over.inbound ?? inboundCounts },
        outcomes_by_type: [
          { code: 'ptp', label: 'Promise to pay', is_success: true, dialler: 150, soft_phone: 14, inbound: 21, total: 185 },
          { code: 'callback', label: 'Call back', is_success: false, dialler: 60, soft_phone: 17, inbound: 8, total: 85 },
          { code: null, label: null, is_success: false, dialler: 20, soft_phone: 0, inbound: 15, total: 35 },
        ],
      };
    };

    it('draws a column per type and All calls: counts add up, rates never do', () => {
      show(<CallsSection ctx={ctx} activity={withTypes()} />);
      expect(columnHeaders()).toEqual(['Today', 'Dialler', 'Soft phone', 'Inbound', 'All calls']);
      expect(cell('calls', 'Inbound')).toBe('57 received');
      expect(cell('connected', 'Inbound')).toBe('44 answered');
      // A caller an agent answered is a person reached.
      expect(cell('reached', 'Inbound')).toBe('44');
      expect(cell('talk', 'Inbound')).toBe('2h 55m');
      // One call, one type: 1,240 + 40 + 57; 400 + 30 + 44; 360 + 20 + 44.
      expect(cell('calls', 'All calls')).toBe('1,337');
      expect(cell('connected', 'All calls')).toBe('474');
      expect(cell('reached', 'All calls')).toBe('424');
      // Only inbound has calls we missed.
      expect(cell('missed', 'Dialler')).toBe('—');
      expect(cell('missed', 'Soft phone')).toBe('—');
      expect(cell('missed', 'Inbound')).toBe('13 (6 to follow up)');
      expect(cell('missed', 'All calls')).toBe('13');
      // 44 answered of the 53 that arrived in open hours, not of the 57 received.
      expect(cell('rate', 'Inbound')).toBe('83%Answer rate, open hours');
      expect(cell('rate', 'All calls')).toBe('not added');
      expect(screen.getByTestId('calls-by-type-note').textContent).toContain(
        'All calls adds the three types. Each call is counted once, under the type it was. Rates are not added together: '
        + 'the dialler’s measures the list and the pacing, the soft phone’s the numbers agents chose, and inbound’s how many callers we answered.',
      );
    });

    it('keeps inbound out of every connect rate (CL7)', () => {
      show(<CallsSection ctx={ctx} activity={withTypes()} />);
      // The dialler's rate and the Outbound rate are what they are with no inbound call at all.
      expect(subLine('kpi-connected')).toBe('Dialler connect rate 30% · 360 people answered, of 1,199 first dials placed');
      expect(cell('rate', 'Dialler')).toBe('30%Dialler connect rate');
      const outbound = screen.getByTestId('outbound-connect-rate').textContent;
      expect(outbound).toContain('Outbound connect rate 30.7%');
      expect(outbound).toContain('380 people answered of 1,239 first dials and soft-phone calls');
      expect(outbound).toContain('Inbound calls are not in it.');
    });

    it('links the calls still to follow up to the Call log\'s To follow up view, with no dates', () => {
      show(<CallsSection ctx={ctx} activity={withTypes()} />);
      const link = within(screen.getByTestId('calls-by-type-follow-ups')).getByRole('link');
      expect(link.getAttribute('href')).toBe('/agency/campaigns/camp-1/attempts?type=to_follow_up');
      expect(screen.getByTestId('calls-by-type-note').textContent).toContain('whatever the dates');
    });

    it('shows the Inbound column while inbound is on or the range holds an inbound call, and not otherwise (SR5\'s rule)', () => {
      const none = { received: 0, answered: 0, missed: 0, open_follow_ups: 0, talk_seconds: 0, open_hours: 0 };
      // Off, none in range: no Inbound column.
      const off = show(<CallsSection ctx={{ ...ctx, inboundEnabled: false }} activity={withTypes({ inbound: none })} />);
      expect(columnHeaders()).toEqual(['Today', 'Dialler', 'Soft phone', 'All calls']);
      off.unmount();
      // On, none in range: the column, at zero, its rate a dash.
      const on = show(<CallsSection ctx={{ ...ctx, inboundEnabled: true }} activity={withTypes({ inbound: none })} />);
      expect(columnHeaders()).toContain('Inbound');
      expect(cell('rate', 'Inbound')).toBe('—Answer rate, open hours');
      expect(cell('missed', 'Inbound')).toBe('0 (0 to follow up)');
      on.unmount();
      // Off since, calls already filed in range: they still show.
      show(<CallsSection ctx={{ ...ctx, inboundEnabled: false }} activity={withTypes({ inbound: { ...none, received: 1, missed: 1, open_hours: 1 } })} />);
      expect(cell('calls', 'Inbound')).toBe('1 received');
      expect(cell('rate', 'Inbound')).toBe('Not enough calls yetAnswer rate, open hours');
    });

    it('keeps the Inbound column for a range with no inbound call while callers are still owed a call back, inbound off', () => {
      // A quiet week: nothing received, four missed calls from before still open.
      const owed = { received: 0, answered: 0, missed: 0, open_follow_ups: 4, talk_seconds: 0, open_hours: 0 };
      const view = show(<CallsSection ctx={{ ...ctx, inboundEnabled: false }} activity={withTypes({ inbound: owed })} />);
      expect(columnHeaders()).toContain('Inbound');
      expect(cell('calls', 'Inbound')).toBe('0 received');
      expect(cell('missed', 'Inbound')).toBe('0 (4 to follow up)');
      expect(within(screen.getByTestId('calls-by-type-follow-ups')).getByRole('link').getAttribute('href')).toBe('/agency/campaigns/camp-1/attempts?type=to_follow_up');
      view.unmount();
      // None owed either, inbound off: no column.
      show(<CallsSection ctx={{ ...ctx, inboundEnabled: false }} activity={withTypes({ inbound: { ...owed, open_follow_ups: 0 } })} />);
      expect(columnHeaders()).not.toContain('Inbound');
    });

    it('shows a dash for a talk time an older server did not serve, and adds it to nothing', () => {
      const a = withTypes();
      const { talk_seconds: _gone, ...softphone } = a.calls.softphone;
      show(<CallsSection ctx={ctx} activity={{ ...a, calls: { ...a.calls, softphone: softphone as typeof a.calls.softphone } }} />);
      expect(cell('talk', 'Soft phone')).toBe('—');
      // The dialler's 400 × 178 s and inbound's 10,500 s: 81,700 s.
      expect(cell('talk', 'All calls')).toBe('22h 41m');
    });

    it('draws the split above the table: a segment per type that has calls, the counts as text', () => {
      show(<CallsSection ctx={ctx} activity={withTypes()} />);
      const bar = screen.getByRole('img', { name: '1,337 calls: 1,240 dialler, 40 soft phone, 57 inbound' });
      expect([...bar.children].map((el) => [el.getAttribute('data-type'), (el as HTMLElement).style.flexGrow])).toEqual([
        ['dialler', '1240'], ['soft_phone', '40'], ['inbound', '57'],
      ]);
      expect(screen.getByTestId('calls-by-type-bar').textContent).toBe('Dialler 1,240Soft phone 40Inbound 57All calls 1,337');
    });

    it('draws no segment for a type with no call, and no bar with no call at all', () => {
      const none = { received: 0, answered: 0, missed: 0, open_follow_ups: 0, talk_seconds: 0, open_hours: 0 };
      const view = show(<CallsSection ctx={{ ...ctx, inboundEnabled: true }} activity={withTypes({ inbound: none })} />);
      expect([...screen.getByRole('img', { name: /calls:/ }).children].map((el) => el.getAttribute('data-type'))).toEqual(['dialler', 'soft_phone']);
      // The legend still names the type, at zero.
      expect(screen.getByTestId('calls-by-type-bar').textContent).toContain('Inbound 0');
      view.unmount();
      const a = withTypes({ inbound: none, softphone: { placed: 0, connected: 0, human_connects: 0, talk_seconds: 0 } });
      show(<CallsSection ctx={{ ...ctx, inboundEnabled: true }} activity={{ ...a, calls: { ...a.calls, dials: 0 } }} />);
      expect(screen.queryByRole('img', { name: /calls:/ })).toBeNull();
    });

    it('shows inbound with the soft phone off and unused: two types, and no Outbound rate', () => {
      show(<CallsSection ctx={{ ...ctx, softphoneEnabled: false }} activity={withTypes({ softphone: { placed: 0, connected: 0, human_connects: 0, talk_seconds: 0 } })} />);
      expect(columnHeaders()).toEqual(['Today', 'Dialler', 'Inbound', 'All calls']);
      expect(screen.queryByTestId('outbound-connect-rate')).toBeNull();
      expect(subLine('kpi-connected')).toContain('Dialler connect rate');
      expect(screen.getByTestId('calls-by-type-note').textContent).toContain('All calls adds the two types.');
    });

    it('lists the outcomes by type, the types shown only, largest total first', () => {
      show(<CallsSection ctx={ctx} activity={withTypes()} />);
      const table = screen.getByTestId('outcomes-by-type-table');
      expect([...table.querySelectorAll('thead th')].map((th) => th.textContent)).toEqual(['Outcome', 'Dialler', 'Soft phone', 'Inbound', 'Total']);
      const rows = [...table.querySelectorAll('tbody tr')].map((tr) => [...tr.children].map((td) => td.textContent));
      expect(rows).toEqual([
        ['Promise to pay · Success', '150', '14', '21', '185'],
        ['Call back', '60', '17', '8', '85'],
        ['Closed with no outcome', '20', '0', '15', '35'],
      ]);
    });

    it('adds only the columns it prints: with inbound not shown, an outcome\'s Total leaves inbound out', () => {
      const none = { received: 0, answered: 0, missed: 0, open_follow_ups: 0, talk_seconds: 0, open_hours: 0 };
      const a = withTypes({ inbound: none });
      show(<CallsSection ctx={ctx} activity={a} />);
      const rows = [...screen.getByTestId('outcomes-by-type-table').querySelectorAll('tbody tr')].map((tr) => [...tr.children].map((td) => td.textContent));
      expect(rows[0]).toEqual(['Promise to pay · Success', '150', '14', '164']);
    });

    it('from a server that predates the inbound counts: no Inbound column', () => {
      const a = withTypes();
      const { inbound: _gone, ...older } = a.calls;
      show(<CallsSection ctx={{ ...ctx, inboundEnabled: true }} activity={{ ...a, calls: older as typeof a.calls }} />);
      expect(columnHeaders()).toEqual(['Today', 'Dialler', 'Soft phone', 'All calls']);
    });
  });

  it('lists every outcome, summing to the dials, each linked to its attempts in range', () => {
    const a = activity();
    expect(outcomeLines(a).reduce((s, l) => s + l.count, 0)).toBe(a.calls.dials);
    const connectedLine = outcomeLines(a).find((l) => l.outcome === 'connected');
    expect(connectedLine?.label).toBe('Connected (including wrap-up redials)');
    expect(connectedLine?.hint).toContain('The Connected tile leaves those redials out.');
    expect(outcomeLines(a).find((l) => l.outcome === 'no_answer')?.hint).toBeUndefined();
    show(<CallsSection ctx={ctx} activity={a} />);
    const table = screen.getByTestId('outcomes-table');
    expect(hrefOf(table, /dials: No answer/)).toBe(`/agency/campaigns/camp-1/attempts?outcome=no_answer&${RANGE_QS}`);
    // The Connected row counts every connected dial, redials included. The tile leaves them out (`redial=0`).
    const connectedRow = within(table).getByRole('rowheader', { name: /Connected \(including wrap-up redials\)/ });
    expect(within(connectedRow).queryByRole('tooltip')).toBeNull();
    expect(connectedRow.querySelector('[role="tooltip"]')?.getAttribute('aria-hidden')).toBe('true');
    const explain = within(connectedRow).getByRole('button', { name: 'Explain' });
    fireEvent.pointerDown(explain);
    fireEvent.click(explain);
    expect(screen.getByRole('tooltip').textContent).toContain('The Connected tile leaves those redials out.');
    expect(hrefOf(table, /dials: Connected \(including wrap-up redials\)/)).toBe(`/agency/campaigns/camp-1/attempts?outcome=connected&${RANGE_QS}`);
    expect(hrefOf(screen.getByTestId('kpi-connected'), /connected calls/)).toContain('redial=0');
    expect(within(table).getByText('Stopped by us before answer')).toBeTruthy();
    expect(within(table).getByText('Still live or not yet recorded')).toBeTruthy();
  });

  it('marks the successful dispositions and links each to its attempts', () => {
    show(<CallsSection ctx={ctx} activity={activity()} />);
    const table = screen.getByTestId('dispositions-table');
    const ptp = within(table).getByText('Promise to pay').closest('tr') as HTMLElement;
    expect(ptp.textContent).toContain('Success');
    expect(ptp.textContent).toContain('37.5%');
    expect(hrefOf(ptp, /written up as Promise to pay/)).toBe(`/agency/campaigns/camp-1/attempts?disposition_code=ptp&${RANGE_QS}`);
    expect(within(table).getByText('Closed with no outcome')).toBeTruthy();
  });

  it('withholds the connect rate below 25 FIRST dials, whatever the redials add', () => {
    const a = activity();
    a.calls = { ...a.calls, dials: 20, connected: 5, human_connects: 5, redials: { ...a.calls.redials, placed: 0 } };
    show(<CallsSection ctx={ctx} activity={a} />);
    // The sample still has soft-phone calls, so the withheld rate stays the dialler's.
    expect(subLine('kpi-connected')).toBe('Dialler connect rate Not enough calls yet · 5 people answered, of 20 first dials placed');
    cleanup();
    // 30 dials, 10 of them redials: 20 first dials, still below the floor.
    a.calls = { ...a.calls, dials: 30, connected: 5, human_connects: 5, redials: { ...a.calls.redials, placed: 10 } };
    show(<CallsSection ctx={ctx} activity={a} />);
    expect(subLine('kpi-connected')).toBe('Dialler connect rate Not enough calls yet · 5 people answered, of 20 first dials placed');
  });
});

describe('callbacks', () => {
  it('reads on time, late and missed, and the open callbacks by owner', () => {
    show(<CallbacksSection ctx={ctx} activity={activity()} />);
    expect(screen.getByTestId('kpi-callbacks-on-time').textContent).toContain('71.4% of those dialled or missed');
    expect(screen.getByTestId('kpi-callbacks-missed-range').textContent).toContain('6');
    expect(screen.getByTestId('kpi-callbacks-pending').textContent).toContain('Not dialled yet');
    expect(screen.getByTestId('kpi-callbacks-pending').textContent).toContain('24');
    expect(screen.getByTestId('kpi-callbacks-pending').textContent).toContain('18 not due yet · 6 past their booked time');
    const table = screen.getByTestId('callbacks-table');
    expect(within(table).getByText('Priya Nair')).toBeTruthy();
    // The owner table is the range's family, so it says so in its own words.
    expect(within(table).getByText('Not dialled yet')).toBeTruthy();
    expect(within(table).getByText('Past booked time')).toBeTruthy();
    // Not links: the open-by-owner counts are callbacks BOOKED in range (due ones included), which
    // no list selects; a link would open a list whose total is another number.
    expect(within(table).queryAllByRole('link')).toEqual([]);
  });

  it('leads "Overdue now" with the overdue count the tab badge shows, not the ones due later today', () => {
    // QA: "Open now 5" (due later today) above "14 overdue" read as five open callbacks.
    show(<CallbacksSection ctx={ctx} activity={activity()} />);
    const card = screen.getByTestId('kpi-callbacks-open');
    expect(card.textContent).toContain('Overdue now');
    expect(card.querySelector('[data-withheld]')?.textContent).toBe('4');
    expect(card.textContent).toContain('10 more due later today');
    expect(card.textContent).not.toContain('Open now');
  });

  it('opens the Callbacks list on this campaign from "Overdue now", its due-later line and "See the callbacks" while it is active', () => {
    // QA: the tab showed only counts, with no way to the callbacks behind them.
    show(<CallbacksSection ctx={{ ...ctx, campaignStatus: 'running' }} activity={activity()} />);
    const card = screen.getByTestId('kpi-callbacks-open');
    const overdue = within(card).getByRole('link', { name: /overdue/ });
    expect(overdue.getAttribute('href')).toBe('/agency/callbacks?campaign=camp-1');
    expect(overdue.textContent).toBe('4');
    expect(overdue.getAttribute('aria-label')).toBe('4 overdue callbacks: open the list');
    const later = within(card).getByRole('link', { name: /due later today/ });
    expect(later.getAttribute('href')).toBe('/agency/callbacks?campaign=camp-1&due=today');
    expect(later.getAttribute('aria-label')).toBe('10 callbacks due later today: open the list');
    // The line reads as it does unlinked.
    expect(card.querySelector('[data-part="sub"]')?.textContent).toBe('Contacts waiting on one, whatever the range · 10 more due later today');
    expect(screen.getByTestId('callbacks-see-list').getAttribute('href')).toBe('/agency/callbacks?campaign=camp-1');
    expect(screen.getByTestId('callbacks-see-list').textContent).toBe('See the callbacks');
    // The range's own figures still open nothing: no list selects callbacks booked in a range.
    expect(within(screen.getByTestId('callbacks-table')).queryAllByRole('link')).toEqual([]);
    expect(within(screen.getByTestId('kpi-callbacks-pending')).queryAllByRole('link')).toEqual([]);
  });

  it('names one callback in the singular for a screen reader', () => {
    const one = activity();
    one.callbacks.open_overdue = 1;
    one.callbacks.open_due_today = 1;
    show(<CallbacksSection ctx={{ ...ctx, campaignStatus: 'running' }} activity={one} />);
    const card = screen.getByTestId('kpi-callbacks-open');
    expect(within(card).getByRole('link', { name: '1 overdue callback: open the list' })).toBeTruthy();
    expect(within(card).getByRole('link', { name: '1 callback due later today: open the list' })).toBeTruthy();
  });

  it('shows the polled figures as of now, over the range read’s copy, and opens the tab that has rows', () => {
    // The range read is not polled; the allocation is (every 10 s), as the tab badge is.
    show(<CallbacksSection ctx={{ ...ctx, campaignStatus: 'paused', callbacksNow: { open_overdue: 9, open_due_today: 2 } }} activity={activity()} />);
    const card = screen.getByTestId('kpi-callbacks-open');
    expect(within(card).getByRole('link', { name: /overdue/ }).textContent).toBe('9');
    expect(card.querySelector('[data-part="sub"]')?.textContent).toContain('2 more due later today');
    expect(screen.getByTestId('callbacks-see-list').getAttribute('href')).toBe('/agency/callbacks?campaign=camp-1');

    cleanup();
    // Nothing overdue now but some due later today: the button opens that tab, not an empty one.
    show(<CallbacksSection ctx={{ ...ctx, campaignStatus: 'paused', callbacksNow: { open_overdue: 0, open_due_today: 2 } }} activity={activity()} />);
    expect(screen.getByTestId('callbacks-see-list').getAttribute('href')).toBe('/agency/callbacks?campaign=camp-1&due=today');
    expect(within(screen.getByTestId('kpi-callbacks-open')).getByRole('link', { name: /overdue/ }).getAttribute('href')).toBe('/agency/callbacks?campaign=camp-1');
  });

  it('links nowhere for a campaign the Callbacks list does not hold (not running, stopping or paused, or not known)', () => {
    for (const campaignStatus of ['completed', 'stopped', 'draft', undefined]) {
      show(<CallbacksSection ctx={{ ...ctx, campaignStatus }} activity={activity()} />);
      const card = screen.getByTestId('kpi-callbacks-open');
      expect(within(card).queryAllByRole('link')).toEqual([]);
      expect(card.querySelector('[data-withheld]')?.textContent).toBe('4');
      expect(card.querySelector('[data-part="sub"]')?.textContent).toBe('Contacts waiting on one, whatever the range · 10 more due later today');
      expect(screen.queryByTestId('callbacks-see-list')).toBeNull();
      cleanup();
    }
  });

  it('says why the two overdue figures differ, and only when they do', () => {
    // QA: "16 overdue" on Still open and the owner table, "14 overdue" on Open now, no reason given.
    const differ = activity();
    differ.callbacks.pending_due = 16;
    differ.callbacks.open_overdue = 14;
    show(<CallbacksSection ctx={ctx} activity={differ} />);
    expect(screen.getByTestId('callbacks-gap-note').textContent).toContain('by the time promised');
    expect(screen.getByTestId('callbacks-gap-note').textContent).toContain('by when the dialler will next call them');

    cleanup();
    const agree = activity();
    agree.callbacks.pending_due = 14;
    agree.callbacks.open_overdue = 14;
    show(<CallbacksSection ctx={ctx} activity={agree} />);
    expect(screen.queryByTestId('callbacks-gap-note')).toBeNull();

    cleanup();
    // "Overdue now" is the polled figure, so the note compares against that one.
    show(<CallbacksSection ctx={{ ...ctx, callbacksNow: { open_overdue: 15, open_due_today: 0 } }} activity={agree} />);
    expect(screen.getByTestId('callbacks-gap-note')).toBeTruthy();
  });

  it('says plainly when no callback has been dialled or missed yet, rather than a dash', () => {
    const none = activity();
    none.callbacks.kept_on_time = 0;
    none.callbacks.kept_late = 0;
    none.callbacks.missed = 0;
    show(<CallbacksSection ctx={ctx} activity={none} />);
    const card = screen.getByTestId('kpi-callbacks-on-time');
    expect(card.textContent).toContain('None dialled or missed yet');
    expect(card.textContent).not.toContain('—');
  });
});

describe('overrides', () => {
  it('lists granted and used per outcome and per agent', () => {
    show(<OverridesSection ctx={ctx} activity={activity()} settings={summary().settings} />);
    const rows = within(screen.getByTestId('overrides-table')).getAllByRole('row');
    expect(rows[1]?.textContent).toContain('Promise to pay');
    expect(rows[1]?.textContent).toContain('All agents');
    expect(rows[2]?.textContent).toContain('Priya Nair');
  });

  it('says why the table is empty', () => {
    show(<OverridesSection ctx={ctx} activity={activity({ overrides: [] })} settings={summary().settings} />);
    expect(screen.getByText('No overrides were granted in this range.')).toBeTruthy();
  });
});

describe('agents', () => {
  it('reads time in states, occupancy and rates, and names the agent without a link to the tab it is on', () => {
    show(<AgentsSection ctx={ctx} activity={activity()} />);
    const table = screen.getByTestId('agents-table');
    // The table is on the Agents tab: a link there would only drop the range (IN13).
    expect(within(table).queryByRole('link', { name: 'Priya Nair' })).toBeNull();
    const row = within(table).getByText('Priya Nair').closest('tr') as HTMLElement;
    expect(row.textContent).toContain('60%'); // occupancy (10,000 + 2,000) / 20,000
    expect(row.textContent).toContain('32.4%'); // connect rate 220 human connects / (700 dials - 20 redials)
    expect(hrefOf(row, '700 dials')).toBe(`/agency/campaigns/camp-1/attempts?agent_user_id=usr_priya&${RANGE_QS}`);
    expect(screen.getByTestId('never-joined').textContent).toContain('Meera Iyer');
  });

  describe('the no-agent row (CP19)', () => {
    const withNoAgent = () => {
      const data = activity();
      const base = data.agents[0]!;
      return {
        ...data,
        agents: [...data.agents, { ...base, agent_user_id: null, agent_name: null, dials: 30, human_connects: 0, connected: 0, conversations: 0, successes: 0, calls_taken: 0 }],
      };
    };

    it('reads as missing sessions on a power campaign', () => {
      show(<AgentsSection ctx={ctx} activity={withNoAgent()} />);
      expect(within(screen.getByTestId('agents-table')).getByText('No agent (dials with no agent session)')).toBeTruthy();
      expect(screen.queryByTestId('agents-no-agent-rung')).toBeNull();
    });

    it('is the team’s on a predictive campaign: "Rung for the team", with what it holds as its hint', () => {
      show(<AgentsSection ctx={{ ...ctx, predictive: true }} activity={withNoAgent()} />);
      const cell = screen.getByTestId('agents-no-agent-rung');
      expect(cell.textContent).toBe('Rung for the team');
      expect(cell.getAttribute('title')).toBe(
        'Predictive dials rung for the whole team that no agent took: the customer did not answer, or nobody was free.',
      );
      expect(screen.queryByText('No agent (dials with no agent session)')).toBeNull();
    });
  });

  it('ranks by successes when the leaderboard is on', () => {
    show(<AgentsSection ctx={ctx} activity={activity()} />);
    const names = () => within(screen.getByTestId('agents-table')).getAllByRole('rowheader').map((c) => c.textContent);
    expect(names()).toEqual(['Priya Nair', 'Vikram Rao']);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Leaderboard' }));
    expect(names()).toEqual(['1. Vikram Rao', '2. Priya Nair']);
  });
});

describe('trends', () => {
  function renderTrends(onBucketChange = vi.fn()) {
    show(
      <TrendsSection
        ctx={ctx}
        trends={trends()}
        bucket="day"
        bucketOptions={['hour', 'day']}
        onBucketChange={onBucketChange}
        timezone={ZONE}
        ceilingPct={3}
      />,
    );
    return onBucketChange;
  }

  it('draws one column per bucket, and breaks the rate line where a bucket has too few calls', () => {
    renderTrends();
    const chart = screen.getByTestId('trend-dials');
    expect(within(chart).getAllByTestId('trend-dials-bucket')).toHaveLength(5);
    // 1 Nov has 10 dials and 2 Nov none: the line is two runs, not one through zero.
    expect(chart.querySelectorAll('polyline:not([data-halo])')).toHaveLength(2);
  });

  it('draws the abandonment ceiling on the rate axis', () => {
    renderTrends();
    expect(within(screen.getByTestId('trend-abandonment')).getByTestId('chart-reference')).toBeTruthy();
  });

  it('switches bucket width', () => {
    const onBucketChange = renderTrends();
    fireEvent.click(screen.getByRole('button', { name: 'Hour' }));
    expect(onBucketChange).toHaveBeenCalledWith('hour');
    expect(screen.getByRole('button', { name: 'Day' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('names the best hour among those with enough calls', () => {
    // 36 human connects of 95 first dials; 21:00 has 10, below the floor.
    expect(bestHour(trends().best_hours)).toEqual({ hour: 18, rate: (36 / 95) * 100 });
    renderTrends();
    expect(screen.getByText(/Best hour: 18:00–19:00, 37\.9% connect rate/)).toBeTruthy();
  });

  it('exports every bucket with raw rates', () => {
    renderTrends();
    const lines = csvOf('Trends CSV').trim().split('\r\n');
    expect(lines).toHaveLength(6);
    // Dials, first dials, connected, human connects, connect rate (human connects over first dials), ...
    expect(lines[1]).toBe(`2026-10-31,300,290,90,80,${(80 / 290) * 100},40,2,120,1.6666666666666667,4`);
    // 1 Nov: 10 first dials, so the rate cell is empty, not 30.
    expect(lines[2]).toBe('2026-11-01,10,10,3,3,,1,0,4,,1');
  });
});

describe('the lifecycle panel (Settings tab)', () => {
  it('lists every transition with who made it, and the campaign’s facts above them', () => {
    const base = summary();
    show(<LifecyclePanel summary={base} />);
    expect(screen.getByTestId('insights-meta').textContent).toContain('Account');
    const items = within(screen.getByTestId('insights-transitions')).getAllByRole('listitem');
    expect(items).toHaveLength(base.transitions.length);
  });

  it('says a campaign that never started has no lifecycle yet', () => {
    show(<LifecyclePanel summary={{ ...summary(), transitions: [] }} />);
    expect(screen.getByText('Not started yet.')).toBeTruthy();
  });

  it('says a carrier_auth pause was the carrier refusing the account, not a person', () => {
    const base = summary();
    show(<LifecyclePanel summary={{
      ...base,
      transitions: [
        { to_status: 'paused', at: '2026-11-04T08:00:00.000Z', actor: null, reason: 'abandonment_ceiling' },
        { to_status: 'paused', at: '2026-11-04T09:00:00.000Z', actor: null, reason: 'carrier_auth' },
      ],
    }} />);
    const items = Array.from(screen.getByTestId('insights-transitions').querySelectorAll('li')).map((li) => li.textContent);
    expect(items[0]).toMatch(/by the abandonment guardrail$/);
    expect(items[1]).toMatch(/automatically: the carrier refused this account’s credentials\. Contact support to have them checked\.$/);
    expect(items[1]).not.toMatch(/by the dialler/);
  });

  it('says a carrier_account_unavailable pause was the carrier account going away, not a person', () => {
    const base = summary();
    show(<LifecyclePanel summary={{
      ...base,
      transitions: [{ to_status: 'paused', at: '2026-11-04T09:00:00.000Z', actor: null, reason: 'carrier_account_unavailable' }],
    }} />);
    const items = Array.from(screen.getByTestId('insights-transitions').querySelectorAll('li')).map((li) => li.textContent);
    expect(items[0]).toMatch(/automatically: this campaign’s carrier account is no longer active\. Contact support to have it re-enabled, or choose another carrier\.$/);
  });

  it('says a carrier_refusing_calls pause was the carrier refusing calls, not a person', () => {
    const base = summary();
    show(<LifecyclePanel summary={{
      ...base,
      transitions: [{ to_status: 'paused', at: '2026-11-04T09:00:00.000Z', actor: null, reason: 'carrier_refusing_calls' }],
    }} />);
    const items = Array.from(screen.getByTestId('insights-transitions').querySelectorAll('li')).map((li) => li.textContent);
    expect(items[0]).toMatch(/automatically: the carrier refused or did not take several of this campaign’s calls in a row\. Contact support to have the carrier account’s destinations, balance, caller IDs and access checked, then resume\.$/);
  });
});

describe('health and compliance', () => {
  it('reads abandonment against the ceiling, auto-pauses and pre-dial blocks', () => {
    show(<HealthSection ctx={ctx} health={health()} timezone={ZONE} />);
    expect(screen.getByTestId('kpi-health-abandonment').textContent).toContain('2.1%');
    expect(screen.getByTestId('kpi-auto-pauses').textContent).toContain('2 Nov, 11:30 at 3.4%');
    expect(screen.getByTestId('kpi-predial').textContent).toContain('210 held for calling hours');
    expect(hrefOf(screen.getByTestId('kpi-carrier-failures'), '60 failed dials')).toBe(`/agency/campaigns/camp-1/attempts?outcome=failed&${RANGE_QS}`);
  });

  it('draws the rate against the ceiling on the builder’s 0–10% scale', () => {
    // The same meter the supervisor dragged the line on: 3% sits 30% along, and the
    // 2.1% rate (21 of 1,000 answered) fills 21%, under the line.
    show(<HealthSection ctx={ctx} health={health()} timezone={ZONE} />);
    const kpi = screen.getByTestId('kpi-health-abandonment');
    expect(within(kpi).getByTestId('abandonment-meter-ceiling').style.left).toBe('30%');
    expect(parseFloat(within(kpi).getByTestId('abandonment-meter-rate').style.width)).toBeCloseTo(21, 6);
    expect(within(kpi).getByTestId('abandonment-meter-rate').getAttribute('data-over')).toBe('false');
    // A picture of the figures the KPI states in words: no slider here.
    expect(within(kpi).queryByRole('slider')).toBeNull();
  });

  /** The Health section with the given ceiling and rolling-24h counts. */
  function showAbandonment(ceilingPct: number, abandoned: number, answered = 1000) {
    const sample = health();
    show(
      <HealthSection
        ctx={ctx}
        health={{ ...sample, abandonment: { ...sample.abandonment, ceiling_pct: ceilingPct, rolling_24h: { abandoned, answered } } }}
        timezone={ZONE}
      />,
    );
    return screen.getByTestId('kpi-health-abandonment');
  }
  const ticksOf = (kpi: HTMLElement) =>
    Array.from(within(kpi).getByTestId('abandonment-meter-scale').children).map((t) => t.textContent);

  it('draws a 4% ceiling where the builder put it, and the rate red only once above it', () => {
    // The guardrail pauses only when the rate is above the ceiling: at it, it dials on.
    const at = showAbandonment(4, 40);
    expect(within(at).getByTestId('abandonment-meter-ceiling').style.left).toBe('40%');
    expect(within(at).getByTestId('abandonment-meter-rate').getAttribute('data-over')).toBe('false');
    cleanup();

    const above = showAbandonment(4, 41);
    expect(within(above).getByTestId('abandonment-meter-rate').getAttribute('data-over')).toBe('true');
  });

  it('grows the scale when the ceiling or the rate is above 10%, rather than pinning both at the end', () => {
    // 12% ceiling, 11% rate: on 0–10% both would draw at the right-hand edge, a full bar
    // touching the line. On 0–15% the gap between them is drawn to scale.
    const kpi = showAbandonment(12, 110);
    expect(within(kpi).getByTestId('abandonment-meter-ceiling').style.left).toBe('80%');
    expect(parseFloat(within(kpi).getByTestId('abandonment-meter-rate').style.width)).toBeCloseTo((11 / 15) * 100, 6);
    expect(ticksOf(kpi)).toEqual(['0%', '3%', '6%', '9%', '12%', '15%']);
    cleanup();

    // In the offered range the scale is the builder's own.
    expect(ticksOf(showAbandonment(3, 21))).toEqual(['0%', '2%', '4%', '6%', '8%', '10%']);
  });

  it('names a two-decimal ceiling as stored, not rounded', () => {
    const kpi = showAbandonment(7.25, 21);
    expect(kpi.textContent).toContain('Abandonment vs 7.25% pause limit');
    expect(within(kpi).getByTestId('abandonment-meter-value').textContent).toBe('7.25%');
  });

  it('lists caller IDs with their connect rate and a link to their dials', () => {
    show(<HealthSection ctx={ctx} health={health()} timezone={ZONE} />);
    const table = screen.getByTestId('caller-ids-table');
    const row = within(table).getByText('+912067124411').closest('tr') as HTMLElement;
    expect(row.textContent).toContain('23.8%'); // 55 human connects / 231 first dials
    // The campaign's rate across caller IDs, the same definition: 360 / 1,199.
    expect(screen.getByText('Campaign connect rate across caller IDs: 30%')).toBeTruthy();
    // Carrier failures by the call's error code.
    expect(screen.getByTestId('kpi-carrier-failures').textContent).toContain('TELEPHONY_ERROR 48 · no code 12');
    expect(hrefOf(row, /dials from/)).toBe(`/agency/campaigns/camp-1/attempts?caller_id=%2B912067124411&${RANGE_QS}`);
  });

  it('says where pacing history starts, and lists stalls by reason', () => {
    show(<HealthSection ctx={ctx} health={health()} timezone={ZONE} />);
    expect(screen.getByTestId('pacing-history-since').textContent).toBe('Pacing history since 4 Nov, 05:30. Earlier minutes were not recorded.');
    const reasons = within(screen.getByTestId('stall-reasons-table')).getAllByRole('rowheader').map((c) => c.textContent);
    expect(reasons).toEqual(['No agents free', 'All lines in use', 'Outside calling hours']);    // The minutes every line was busy, in the health strip's words.
    expect(screen.getByTestId('kpi-concurrency-minutes').textContent).toContain('All lines in use');
  });

  it('reads recording coverage', () => {
    show(<RecordingSection ctx={ctx} health={health()} settings={summary().settings} />);
    expect(screen.getByTestId('kpi-recording').textContent).toContain('99%');
    expect(screen.getByTestId('kpi-analysed').textContent).toContain('Off');
  });
});

describe('upload history', () => {
  it('lists each upload with why rows were rejected, and downloads the rejected rows', async () => {
    mocks.downloadRejectedRows.mockResolvedValue(new Blob(['row_number,_reason\n']));
    const createObjectURL = vi.fn(() => 'blob:x');
    Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() });
    show(<UploadsSection campaignId="camp-1" campaignName="EMI Recovery" uploads={uploads()} timezone={ZONE} tenantId="tenant-1" accountId="account-1" />);
    const table = screen.getByTestId('uploads-table');
    expect(table.textContent).toContain('Invalid phone number 180, No phone number 32');
    expect(table.textContent).toContain('96 on Loan No');
    fireEvent.click(within(table).getByRole('button', { name: /Download the rejected rows/ }));
    await waitFor(() => expect(mocks.downloadRejectedRows).toHaveBeenCalledWith('job-2', 'tenant-1', 'account-1'));
  });

  it('names the rejected rows of an Excel upload as a CSV, without the .xlsx or .xlsm', async () => {
    mocks.downloadRejectedRows.mockResolvedValue(new Blob(['row_number,_reason\n']));
    Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() });
    const names: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      names.push(this.download);
    });
    try {
      const base = uploads().uploads[0]!;
      const list = uploads({
        uploads: [
          { ...base, job_id: 'job-3', file_name: 'Customers May.XLSX' },
          { ...base, job_id: 'job-4', file_name: 'Macros.xlsm' },
          { ...base, job_id: 'job-2' },
        ],
      });
      show(<UploadsSection campaignId="camp-1" campaignName="EMI Recovery" uploads={list} timezone={ZONE} tenantId="tenant-1" accountId="account-1" />);
      fireEvent.click(screen.getByRole('button', { name: 'Download the rejected rows of Customers May.XLSX' }));
      await waitFor(() => expect(names).toEqual(['rejected-Customers May.csv']));
      fireEvent.click(screen.getByRole('button', { name: 'Download the rejected rows of Macros.xlsm' }));
      await waitFor(() => expect(names).toEqual(['rejected-Customers May.csv', 'rejected-Macros.csv']));
      fireEvent.click(screen.getByRole('button', { name: /Download the rejected rows of october/ }));
      await waitFor(() => expect(names).toEqual(['rejected-Customers May.csv', 'rejected-Macros.csv', 'rejected-october, cycle -B.csv']));
    } finally {
      click.mockRestore();
    }
  });

  it('quotes a file name with a comma and quotes in its CSV', () => {
    show(<UploadsSection campaignId="camp-1" campaignName="EMI Recovery" uploads={uploads()} timezone={ZONE} tenantId="tenant-1" accountId="account-1" />);
    expect(csvOf('Download CSV').split('\r\n')[1]?.startsWith('"october, cycle ""B"".csv",Anita Kulkarni,')).toBe(true);
  });
});

describe('the Overview\'s connect rate beside the soft phone (SR1, SR5)', () => {
  const none = { activity: null, health: null, allocation: null };
  const withSoft = (softphone: { placed: number; connected: number; human_connects: number; talk_seconds: number }) => {
    const a = activity();
    return { ...a, calls: { ...a.calls, softphone, softphone_calls: softphone.placed } };
  };

  it('names the dialler\'s rate and adds the soft phone\'s and the outbound rate when the range holds soft-phone calls', () => {
    show(<OverviewKpis ctx={ctx} summary={summary()} allocation={allocation()} activity={withSoft({ placed: 40, connected: 30, human_connects: 20, talk_seconds: 3600 })} health={health()} unavailable={none} />);
    const kpi = screen.getByTestId('overview-kpi-connect').textContent;
    expect(kpi).toContain('Dialler connect rate · Today');
    expect(kpi).toContain('30%');
    // The rate's own fraction, not the 400 Connected calls: 360 of 1,240 − 41 first dials.
    expect(subLine('overview-kpi-connect')).toContain('360 people answered, of 1,199 first dials placed');
    expect(kpi).toContain('soft phone 50%');
    expect(kpi).toContain('outbound 30.7%');
    expect(kpi).not.toMatch(/all calls/i);
  });

  it('is just the connect rate with the soft phone off and none in range', () => {
    show(<OverviewKpis ctx={{ ...ctx, softphoneEnabled: false }} summary={summary()} allocation={allocation()} activity={withSoft({ placed: 0, connected: 0, human_connects: 0, talk_seconds: 0 })} health={health()} unavailable={none} />);
    const kpi = screen.getByTestId('overview-kpi-connect').textContent;
    expect(kpi).toContain('Connect rate · Today');
    expect(kpi).not.toContain('soft phone');
  });
});

describe('the Overview\'s Calls by type panel (call log P4)', () => {
  const inbound = { received: 57, answered: 44, missed: 13, open_follow_ups: 6, talk_seconds: 10_500, open_hours: 53 };

  it('draws the table once a second type shows, and the answer rate beside the dialler\'s', () => {
    const a = activity();
    const withInbound = { ...a, calls: { ...a.calls, inbound } };
    show(
      <>
        <OverviewKpis ctx={ctx} summary={summary()} allocation={allocation()} activity={withInbound} health={health()} unavailable={{ activity: null, health: null, allocation: null }} />
        <OverviewCallsByType campaignId="camp-1" rangeLabel="Today" activity={withInbound} />
      </>,
    );
    expect(columnHeaders()).toEqual(['Today', 'Dialler', 'Soft phone', 'Inbound', 'All calls']);
    expect(cell('calls', 'All calls')).toBe('1,304');
    const kpi = screen.getByTestId('overview-kpi-connect').textContent;
    expect(kpi).toContain('Dialler connect rate · Today');
    expect(kpi).toContain('inbound answered 83%');
    // Never an "all calls" rate.
    expect(kpi).not.toMatch(/all calls/i);
  });

  it('draws nothing for the dialler alone, or while the activity is loading', () => {
    const a = activity();
    const diallerOnly = { ...a, calls: { ...a.calls, softphone: { placed: 0, connected: 0, human_connects: 0, talk_seconds: 0 }, softphone_calls: 0 } };
    const { container, rerender } = show(<OverviewCallsByType campaignId="camp-1" rangeLabel="Today" activity={diallerOnly} />);
    expect(container.textContent).toBe('');
    rerender(<MemoryRouter><OverviewCallsByType campaignId="camp-1" rangeLabel="Today" activity={null} softphoneEnabled inboundEnabled /></MemoryRouter>);
    expect(container.textContent).toBe('');
  });
});
