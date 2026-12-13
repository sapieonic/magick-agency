import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { AgencyCampaignStats } from '../../types/agency-campaign';
import type { Role } from '../../types/auth';

/**
 * The health strip, as rendered.
 *
 * Its copy and its thresholds are asserted against fixtures in
 * `utils/agencyHealthStrip.test.ts`. What is asserted HERE is only what exists
 * in the component: that the two action links are gated on the permissions
 * the server actually enforces — including the one that matters most, an UNKNOWN
 * role rendering neither — and that a meter with nothing to draw draws nothing
 * rather than a zero-width bar that reads as "idle" or as a reassuring 0%.
 */

const mocks = vi.hoisted(() => ({
  trackAgencyCampaignStallSurfaced: vi.fn(),
  trackAgencyCampaignStallExpanded: vi.fn(),
}));

/** Whether the account is on hold now (`useTenantAccess().readOnly`); not on hold unless a test says so. */
const hold = vi.hoisted(() => ({ readOnly: false }));
vi.mock('../../contexts/TenantAccessContext', () => ({
  useTenantAccess: () => ({ view: null, readOnly: hold.readOnly, applyStationAccess: () => {} }),
}));

vi.mock('../../analytics/events', () => ({
  trackAgencyCampaignStallSurfaced: mocks.trackAgencyCampaignStallSurfaced,
  trackAgencyCampaignStallExpanded: mocks.trackAgencyCampaignStallExpanded,
}));

import { CampaignHealthStrip, resetSurfacedStallsForTests } from '../../components/agency/CampaignHealthStrip';

function stats(over: Partial<AgencyCampaignStats> = {}): AgencyCampaignStats {
  return {
    stall: null,
    other_stalls: [],
    concurrency_limit: 10,
    concurrency_in_use: 3,
    abandonment_ceiling_pct: 5,
    connect_rate_pct: 66,
    human_connects: 40,
    machine_connects: 12,
    unclassified_connects: 0,
    machine_connects_available: true,
    aht_seconds: 134,
    aht_seconds_including_machine: 151,
    avg_wrapup_seconds: 18,
    ...over,
  };
}

const STALLED = stats({
  stall: {
    code: 'no_agents_available',
    agents_on_shift: 2,
    on_break_by_reason: {},
    on_call: 0,
    last_dial_at: '2026-08-23T15:51:00.000Z',
  },
});

function renderStrip(props: Partial<Parameters<typeof CampaignHealthStrip>[0]> = {}) {
  return render(
    <MemoryRouter>
      <CampaignHealthStrip
        stats={STALLED}
        campaignId="camp-1"
        campaignStatus="running"
        {...props}
      />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  resetSurfacedStallsForTests();
  hold.readOnly = false;
});
afterEach(cleanup);

describe('the diagnosis banner', () => {
  it('renders nothing at all when there is no stall', () => {
    // Never a green "all good" banner: a banner present when everything is fine
    // trains a supervisor to skim past the one place a diagnosis will appear.
    renderStrip({ stats: stats() });
    expect(screen.queryByTestId('health-strip-diagnosis')).toBeNull();
  });

  it('reads as a headline plus a run of facts with the numbers emphasised', () => {
    renderStrip();
    const banner = screen.getByTestId('health-strip-diagnosis');

    expect(banner.getAttribute('data-stall-code')).toBe('no_agents_available');
    expect(banner.getAttribute('aria-live')).toBe('polite');
    expect(within(banner).getByText('Nobody is free to take a call.')).toBeTruthy();
    // Three separate facts, not one paragraph — and each number is its own
    // element, which is what lets the eye land on it.
    expect(within(banner).getByText('2')).toBeTruthy();
    expect(within(banner).getByText('0')).toBeTruthy();
    expect(banner.textContent).toContain('agents on shift');
    expect(banner.textContent).toContain('on a call');
    expect(banner.textContent).toContain('Last call placed at');
  });

  it('keeps the additional-blockers disclosure, in priority order', () => {
    renderStrip({
      stats: stats({
        ...STALLED,
        other_stalls: ['elevated_failure_rate', 'dnc_unavailable'],
      }),
    });

    expect(screen.queryByTestId('health-strip-others')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /2 additional blockers/ }));

    const list = screen.getByTestId('health-strip-others');
    const items = within(list).getAllByRole('listitem').map((li) => li.textContent);
    expect(items).toEqual(['Do Not Call check unavailable', 'Unusually many failed calls']);
    expect(mocks.trackAgencyCampaignStallExpanded).toHaveBeenCalledTimes(1);
  });
});

describe('a campaign the account hold paused (TA50)', () => {
  const HELD = stats({ stall: { code: 'auto_paused_account_on_hold', paused_at: '2026-12-13T09:30:00.000Z' } });

  it('while the account is on hold, says so', () => {
    hold.readOnly = true;
    renderStrip({ stats: HELD });
    const banner = screen.getByTestId('health-strip-diagnosis');
    expect(within(banner).getByText('Paused automatically — your organisation’s account is on hold.')).toBeTruthy();
    expect(banner.textContent).toContain('No calls are placed while the account is on hold.');
    expect(banner.textContent).toContain('Calls start again only after access is restored and you resume the campaign.');
  });

  it('once access is restored, says access is back and to resume it, as the badge does', () => {
    renderStrip({ stats: HELD });
    const banner = screen.getByTestId('health-strip-diagnosis');
    expect(
      within(banner).getByText('Paused while your organisation’s account was on hold. Access is restored: resume the campaign to start calls again.'),
    ).toBeTruthy();
    expect(banner.textContent).toContain('No calls are placed until it is resumed.');
    expect(banner.textContent).not.toMatch(/is on hold|after access is restored/);
  });

  it('names it in the disclosure by whether the hold is still on', () => {
    // Its own label in the list, wherever it is ranked: "Paused: account on hold", then the badge's words.
    const withHold = stats({ ...STALLED, other_stalls: ['auto_paused_account_on_hold', 'dnc_unavailable'] });
    hold.readOnly = true;
    renderStrip({ stats: withHold });
    fireEvent.click(screen.getByRole('button', { name: /2 additional blockers/ }));
    expect(within(screen.getByTestId('health-strip-others')).getAllByRole('listitem').map((li) => li.textContent))
      .toEqual(['Paused: account on hold', 'Do Not Call check unavailable']);
    cleanup();
    hold.readOnly = false;
    renderStrip({ stats: withHold });
    fireEvent.click(screen.getByRole('button', { name: /2 additional blockers/ }));
    expect(within(screen.getByTestId('health-strip-others')).getAllByRole('listitem').map((li) => li.textContent))
      .toEqual(['Paused while on hold', 'Do Not Call check unavailable']);
  });
});

describe('the action links, and their gate', () => {
  it('renders NEITHER link when the role is unknown', () => {
    /**
     * The failure mode this gate exists for. A caller that does not know the
     * role has not established that the viewer may follow the link, and the server
     * enforces `agency.supervise` / `audit.read` on the two routes — a link
     * that renders and then 403s on arrival is worse than no link.
     */
    renderStrip();
    expect(screen.queryByRole('link')).toBeNull();
  });

  const linkNames = (role: Role) => {
    cleanup();
    renderStrip({ role });
    return screen.queryAllByRole('link').map((a) => a.textContent);
  };

  it('gives a supervisor both destinations, campaign-scoped', () => {
    renderStrip({ role: 'account_admin' });
    const floor = screen.getByRole('link', { name: 'Open the floor' });
    const activity = screen.getByRole('link', { name: 'See the activity trail' });
    expect(floor.getAttribute('href')).toBe('/agency/campaigns/camp-1/agents');
    expect(activity.getAttribute('href')).toBe('/agency/campaigns/camp-1/activity');
  });

  it('gives an agent or an operator neither, because the server would refuse both', () => {
    // `agency.supervise` and `audit.read` both floor at `account_admin`.
    expect(linkNames('agent')).toEqual([]);
    expect(linkNames('viewer')).toEqual([]);
    expect(linkNames('operator')).toEqual([]);
    expect(linkNames('tenant_owner')).toEqual([
      'Open the floor',
      'See the activity trail',
    ]);
  });
});

describe('the stall-surfaced event', () => {
  it('reports a surfaced stall once, not once per poll tick', () => {
    const { rerender } = renderStrip();
    rerender(
      <MemoryRouter>
        <CampaignHealthStrip stats={STALLED} campaignId="camp-1" campaignStatus="running" />
      </MemoryRouter>,
    );
    expect(mocks.trackAgencyCampaignStallSurfaced).toHaveBeenCalledTimes(1);
  });

  it('reports it once per session, not once per campaign screen that mounts a strip', () => {
    /*
      Every campaign screen mounts its own strip: Overview, then Contacts, then Call log is three
      mounts and one stall. Each new mount here is the next screen opened.
    */
    renderStrip();
    cleanup();
    renderStrip();
    cleanup();
    renderStrip();
    expect(mocks.trackAgencyCampaignStallSurfaced).toHaveBeenCalledTimes(1);
  });

  it('still reports the same stall on another campaign, and another stall on this one', () => {
    renderStrip();
    cleanup();
    renderStrip({ campaignId: 'camp-2' });
    cleanup();
    renderStrip({
      stats: stats({ stall: { code: 'no_carrier_capacity' } }),
    });
    expect(mocks.trackAgencyCampaignStallSurfaced.mock.calls.map(([event]) => `${event.campaign_id}:${event.code}`))
      .toEqual(['camp-1:no_agents_available', 'camp-2:no_agents_available', 'camp-1:no_carrier_capacity']);
  });
});

describe('the evidence facts are separated by real text', () => {
  it('does not run two facts together when the text is read or copied', () => {
    /*
      The facts render as adjacent spans, and a CSS `gap` is not a character:
      copy/paste and a screen reader both saw "9 agents on shift7 on a call".
      The separator is deliberately not `aria-hidden` — hiding it would leave
      assistive tech with exactly the run-on this prevents.
    */
    render(
      <CampaignHealthStrip
        stats={stats({
          stall: {
            code: 'no_agents_available',
            agents_on_shift: 9,
            on_call: 7,
            on_break_by_reason: {},
            last_dial_at: null,
          },
        })}
        campaignId="camp-1"
        campaignStatus="running"
      />,
    );

    const evidence = screen.getByTestId('health-strip-diagnosis').textContent ?? '';
    expect(evidence).not.toContain('shift7');
    expect(evidence).toContain('·');
  });
});

describe('a predictive campaign dialling 1:1', () => {
  afterEach(cleanup);
  it('names the reason in plain words, and the agents and the minimum when too few are on', () => {
    render(
      <MemoryRouter>
        <CampaignHealthStrip
          stats={stats({ stall: { code: 'predictive_one_to_one', reason: 'agents_below_minimum', agents_on_campaign: 6, min_agents: 10 } })}
          campaignId="c-pred"
          campaignStatus="running"
          role="account_admin"
        />
      </MemoryRouter>,
    );
    const strip = screen.getByTestId('health-strip-diagnosis');
    expect(strip.getAttribute('data-stall-code')).toBe('predictive_one_to_one');
    expect(strip.textContent).toContain('Dialling 1:1: 6 agents on the campaign, predictive needs 10.');
    expect(strip.textContent).toContain('It goes back to predictive on its own once enough agents join.');
  });
});

