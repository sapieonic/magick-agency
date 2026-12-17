import { describe, expect, it } from 'vitest';
import {
  CONSOLE_SECTIONS,
  activeNavId,
  SETTINGS_GATE,
  appliesTo,
  backCrumb,
  breadcrumbFor,
  passesGate,
  settingsLandingPath,
  landingPathFor,
  legacySettingsPath,
  LEGACY_SETTINGS_SEGMENTS,
  productSurfaceForPath,
  sectionLandingPath,
  sectionRootFor,
  SETTINGS_ENTRIES,
  settingsEntry,
  settingsEntryForPath,
  settingsGroupTitle,
  canSeeHome,
  tabBarFor,
  visibleSections,
  visibleSettingsGroups,
  type GateInput,
} from '../../utils/consoleNav';
import type { Role } from '../../types/auth';
import { CAMPAIGN_TABS, type CampaignTabId } from '../../utils/agencyCampaignTabs';
import { campaignCrumbs } from '../../hooks/useCampaignCrumbs';

/**
 * The console's navigation model (decision B28): which work sections and Settings entries a
 * reader is offered, which tab bar a grouped page shows, what is active, the breadcrumb, and
 * where an old `/app` URL goes. Each gate is the one its page had in the two old shells, so
 * the per-role, per-flag and per-capability assertions below are the old sidebars' assertions
 * carried over.
 */

const ALL_ON = new Set([
  'agency_dialer_enabled',
  'agency_softphone_enabled',
  'agency_reports_enabled',
  'agency_inbound_enabled',
  'agency_call_analysis',
  'agency_live_listen_enabled',
]);

function input(
  role: Role | undefined,
  over: { flagsOff?: string[]; flagsOn?: string[]; capsOff?: string[]; missed?: boolean } = {},
): GateInput {
  const flags = new Set([...ALL_ON, ...(over.flagsOn ?? [])].filter((f) => !(over.flagsOff ?? []).includes(f)));
  return {
    role,
    isFlagEnabled: (f) => flags.has(f),
    isCapabilityEnabled: (c) => !(over.capsOff ?? []).includes(c),
    missedAvailable: over.missed ?? true,
  };
}

const sectionIds = (i: GateInput) => visibleSections(i).map((s) => s.section.id);
const settingsIds = (i: GateInput) => visibleSettingsGroups(i).flatMap((g) => g.entries.map((e) => e.id));

describe('the work sections', () => {
  it('offers a supervisor Live floor, Callbacks and the four, in order, each opening its first page', () => {
    const shown = visibleSections(input('account_admin'));
    expect(shown.map((s) => [s.section.label, s.href])).toEqual([
      ['Live floor', '/agency/home'],
      ['Campaigns', '/agency/campaigns'],
      ['Callbacks', '/agency/callbacks'],
      ['Inbound', '/agency/inbound/missed'],
      ['Reports', '/agency/analytics'],
      ['Do Not Call', '/agency/dnc'],
    ]);
  });

  it.each(['viewer', 'operator'] as const)('offers a %s the same four and Take calls, but not Home (read floors; Home needs agency.supervise)', (role) => {
    expect(sectionIds(input(role))).toEqual(['campaigns', 'inbound', 'reports', 'dnc', 'dialer']);
  });

  it('offers an agent no work page, only the way back to the dialler', () => {
    expect(visibleSections(input('agent')).map((s) => [s.section.id, s.href])).toEqual([['dialer', '/dialer']]);
  });

  it('offers Take calls only to whoever takes calls without supervising, under the dialer', () => {
    for (const role of ['account_admin', 'tenant_admin', 'tenant_owner', undefined] as const) {
      expect(sectionIds(input(role))).not.toContain('dialer');
    }
    expect(sectionIds(input('operator', { flagsOff: ['agency_dialer_enabled'] }))).not.toContain('dialer');
    expect(sectionIds(input('operator', { capsOff: ['agency'] }))).not.toContain('dialer');
    // A link out: never active, no tab bar, no crumbs in the shell.
    expect(tabBarFor('/dialer', input('operator'))).toBeNull();
  });

  it('offers nothing while the role is unresolved', () => {
    expect(sectionIds(input(undefined))).toEqual([]);
  });

  it('offers nothing without the dialer: the agency capability or its flag', () => {
    expect(sectionIds(input('tenant_owner', { capsOff: ['agency'] }))).toEqual([]);
    expect(sectionIds(input('tenant_owner', { flagsOff: ['agency_dialer_enabled'] }))).toEqual([]);
  });

  it('drops Inbound when the missed-calls rule says there is nothing to read', () => {
    expect(sectionIds(input('account_admin', { missed: false }))).toEqual(['home', 'campaigns', 'callbacks', 'reports', 'dnc']);
  });

  it('opens Reports on Team performance for a supervisor with its flag on (TP1), and on Analytics for anyone else', () => {
    const reportsHref = (i: GateInput) => visibleSections(i).find((s) => s.section.id === 'reports')?.href;
    expect(reportsHref(input('account_admin', { flagsOn: ['agency_team_performance_enabled'] }))).toBe('/agency/team-performance');
    expect(reportsHref(input('account_admin'))).toBe('/agency/analytics');
    for (const role of ['viewer', 'operator'] as const) {
      expect(reportsHref(input(role, { flagsOn: ['agency_team_performance_enabled'] })), role).toBe('/agency/analytics');
    }
  });

  it('keeps Reports on Analytics alone with the reports flag off', () => {
    const reports = visibleSections(input('account_admin', { flagsOff: ['agency_reports_enabled'] }))
      .find((s) => s.section.id === 'reports');
    expect(reports?.href).toBe('/agency/analytics');
  });

  it('has no "New campaign" entry: the Campaigns page has the button', () => {
    expect(CONSOLE_SECTIONS.flatMap((s) => s.tabs.map((t) => t.to))).not.toContain('/agency/campaigns/new');
  });
});

describe('the tab bar of a grouped page', () => {
  it('shows Campaigns and All calls to a supervisor', () => {
    const bar = tabBarFor('/agency/campaigns', input('account_admin'));
    expect(bar?.tabs.map((t) => t.label)).toEqual(['Campaigns', 'All calls', 'Live calls', 'Listening history']);
    expect(bar?.activeId).toBe('campaigns');
    expect(tabBarFor('/agency/calls', input('account_admin'))?.activeId).toBe('calls');
    // Soft-phone calls' old URL is only a redirect to All calls now (CL34): no page, no bar.
    expect(tabBarFor('/agency/softphone', input('account_admin'))).toBeNull();
    expect(tabBarFor('/agency/live', input('account_admin'))?.activeId).toBe('live');
    expect(tabBarFor('/agency/listening-history', input('account_admin'))?.activeId).toBe('listen-history');
  });

  it('offers Live calls beside All calls only to a supervisor with the listening flag on', () => {
    const labels = (i: GateInput) => tabBarFor('/agency/campaigns', i)?.tabs.map((t) => t.label) ?? [];
    // The Listening history stays with the flag off (LS19, amended 2026-11-17): past listens are not hidden.
    expect(labels(input('account_admin', { flagsOff: ['agency_live_listen_enabled'] }))).toEqual(['Campaigns', 'All calls', 'Listening history']);
    expect(labels(input('viewer'))).toEqual([]);
    // All calls holds the dialler's calls too, so it is behind no call type's flag.
    expect(labels(input('account_admin', { flagsOff: ['agency_softphone_enabled'] }))).toEqual(['Campaigns', 'All calls', 'Live calls', 'Listening history']);
  });

  it('is not shown when only one tab is left', () => {
    // All calls floors at agency.supervise.
    expect(tabBarFor('/agency/campaigns', input('viewer'))).toBeNull();
    // With both flags off, Campaigns, All calls and the Listening history are left.
    expect(tabBarFor('/agency/listening-history', input('account_admin', { flagsOff: ['agency_softphone_enabled', 'agency_live_listen_enabled'] }))?.tabs.map((t) => t.label))
      .toEqual(['Campaigns', 'All calls', 'Listening history']);
    // The summary floors at agency.supervise.
    expect(tabBarFor('/agency/inbound/missed', input('viewer'))).toBeNull();
    expect(tabBarFor('/agency/analytics', input('account_admin', { flagsOff: ['agency_reports_enabled'] }))).toBeNull();
    // Do Not Call is one page.
    expect(tabBarFor('/agency/dnc', input('account_admin'))).toBeNull();
  });

  it('puts Team performance first in Reports, for a supervisor with its flag on (TP1)', () => {
    const on = input('account_admin', { flagsOn: ['agency_team_performance_enabled', 'agency_compare_enabled'] });
    expect(tabBarFor('/agency/team-performance', on)?.tabs.map((t) => t.label)).toEqual(['Team performance', 'Analytics', 'Compare agents', 'Exports']);
    expect(tabBarFor('/agency/team-performance', on)?.activeId).toBe('team');
    expect(tabBarFor('/agency/analytics', input('account_admin'))?.tabs.map((t) => t.id)).not.toContain('team');
    expect(tabBarFor('/agency/analytics', input('viewer', { flagsOn: ['agency_team_performance_enabled'] }))?.tabs.map((t) => t.id)).not.toContain('team');
    expect(activeNavId('/agency/team-performance')).toBe('reports');
  });

  it('groups Missed calls with Summary, and Analytics with Exports (the Reports section)', () => {
    expect(tabBarFor('/agency/inbound/summary', input('account_admin'))?.tabs.map((t) => t.to)).toEqual([
      '/agency/inbound/missed',
      '/agency/inbound/summary',
    ]);
    expect(tabBarFor('/agency/reports', input('viewer'))?.tabs.map((t) => t.label)).toEqual(['Analytics', 'Exports']);
    // The label changed; the URL and the id did not.
    expect(tabBarFor('/agency/reports', input('viewer'))?.tabs.map((t) => [t.id, t.to])).toEqual([
      ['analytics', '/agency/analytics'],
      ['reports', '/agency/reports'],
    ]);
  });

  it('is shown on the grouped pages only, not on one campaign or one report', () => {
    expect(tabBarFor('/agency/campaigns/c-1/overview', input('account_admin'))).toBeNull();
    expect(tabBarFor('/agency/reports/run-1', input('account_admin'))).toBeNull();
    expect(tabBarFor('/agency/campaigns/', input('account_admin'))?.activeId).toBe('campaigns');
  });
});

describe('the active sidebar entry', () => {
  it.each([
    ['/agency/campaigns', 'campaigns'],
    ['/agency/campaigns/new', 'campaigns'],
    ['/agency/campaigns/c-1/agents', 'campaigns'],
    ['/agency/calls', 'campaigns'],
    ['/agency/softphone', 'campaigns'],
    ['/agency/softphone/calls/x', 'campaigns'],
    ['/agency/live', 'campaigns'],
    ['/agency/listening-history', 'campaigns'],
    ['/agency/inbound/missed', 'inbound'],
    ['/agency/inbound/summary', 'inbound'],
    ['/agency/analytics', 'reports'],
    ['/agency/reports', 'reports'],
    ['/agency/reports/run-1', 'reports'],
    ['/agency/dnc', 'dnc'],
    ['/settings', 'settings'],
    ['/settings/inbound/r-1', 'settings'],
  ])('%s is %s', (path, id) => {
    expect(activeNavId(path)).toBe(id);
  });

  it('is nothing on customer history or the /agency index, and respects segment boundaries', () => {
    expect(activeNavId('/agency/customers')).toBeNull();
    expect(activeNavId('/agency')).toBeNull();
    expect(activeNavId('/agency/campaignsx')).toBeNull();
    expect(activeNavId('/settingsx')).toBeNull();
  });
});

describe('the breadcrumb', () => {
  it('names the section and the page, linking the section', () => {
    expect(breadcrumbFor('/agency/inbound/summary')).toEqual([
      { label: 'Inbound', to: '/agency/inbound/missed' },
      { label: 'Summary' },
    ]);
    expect(breadcrumbFor('/agency/campaigns/c-1/overview')).toEqual([
      { label: 'Campaigns', to: '/agency/campaigns' },
      { label: 'Campaign' },
    ]);
    expect(breadcrumbFor('/agency/campaigns/new')[1]).toEqual({ label: 'New campaign' });
    expect(breadcrumbFor('/agency/campaigns/archived')[1]).toEqual({ label: 'Archived campaigns' });
    expect(breadcrumbFor('/agency/live')).toEqual([
      { label: 'Campaigns', to: '/agency/campaigns' },
      { label: 'Live calls' },
    ]);
    expect(breadcrumbFor('/agency/listening-history')).toEqual([
      { label: 'Campaigns', to: '/agency/campaigns' },
      { label: 'Listening history' },
    ]);
    expect(breadcrumbFor('/settings/listening')).toEqual([{ label: 'Settings' }, { label: 'Live call listening' }]);
  });

  it('puts the crumbs a page supplies after its section, in place of the generic one', () => {
    const page = [{ label: 'Q3 Renewals', to: '/agency/campaigns/c-1' }, { label: 'Settings' }];
    expect(breadcrumbFor('/agency/campaigns/c-1/settings', page)).toEqual([
      { label: 'Campaigns', to: '/agency/campaigns' },
      ...page,
    ]);
    // A section's own tab page keeps its crumbs, and an empty list changes nothing.
    expect(breadcrumbFor('/agency/campaigns', page)).toEqual([{ label: 'Campaigns' }]);
    expect(breadcrumbFor('/agency/campaigns/c-1/overview', [])[1]).toEqual({ label: 'Campaign' });
  });

  it('says a page once when it shares the section name', () => {
    expect(breadcrumbFor('/agency/campaigns')).toEqual([{ label: 'Campaigns' }]);
    expect(breadcrumbFor('/agency/dnc')).toEqual([{ label: 'Do Not Call' }]);
  });

  it('names a Settings page under Settings, which is not a link: /settings reopens this page', () => {
    expect(breadcrumbFor('/settings/notifications')).toEqual([
      { label: 'Settings' },
      { label: 'Email notifications' },
    ]);
    expect(breadcrumbFor('/settings/inbound')).toEqual([{ label: 'Settings' }, { label: 'Inbound routing' }]);
    expect(breadcrumbFor('/agency/customers')).toEqual([{ label: 'Customer history' }]);
  });

  it('links a page below a Settings entry back to the entry', () => {
    expect(breadcrumbFor('/settings/inbound/r-1')).toEqual([
      { label: 'Settings' },
      { label: 'Inbound routing', to: '/settings/inbound' },
      { label: 'Inbound route' },
    ]);
    expect(breadcrumbFor('/settings/inbound/new').at(-1)).toEqual({ label: 'New inbound route' });
  });

  it('puts a tab between the section and a sub-page when the tab is not the section', () => {
    expect(breadcrumbFor('/agency/reports/run-1')).toEqual([
      { label: 'Reports', to: '/agency/team-performance' },
      { label: 'Exports', to: '/agency/reports' },
      { label: 'Report' },
    ]);
    expect(breadcrumbFor('/agency/reports')).toEqual([{ label: 'Reports', to: '/agency/team-performance' }, { label: 'Exports' }]);
    // With the reader's gates, the section opens the first tab they may open, as the sidebar does.
    expect(breadcrumbFor('/agency/reports', null, 'viewer', input('viewer'))[0]).toEqual({ label: 'Reports', to: '/agency/analytics' });
    // A soft-phone call's page kept its URL when its list became All calls (CL34): still that tab's sub-page.
    expect(breadcrumbFor('/agency/softphone/calls/x')).toEqual([
      { label: 'Campaigns', to: '/agency/campaigns' },
      { label: 'All calls', to: '/agency/calls' },
      { label: 'Soft-phone call' },
    ]);
  });

  it('leaves out a supplied crumb that links where the trail already does', () => {
    // The soft-phone call's page names its list, which the trail already has as the parent tab.
    const page = [
      { label: 'All calls', to: '/agency/calls' },
      { label: 'Diwali renewals', to: '/agency/campaigns/c-1/attempts?type=soft_phone' },
      { label: '12 Nov, 10:04' },
    ];
    expect(breadcrumbFor('/agency/softphone/calls/x', page)).toEqual([
      { label: 'Campaigns', to: '/agency/campaigns' },
      { label: 'All calls', to: '/agency/calls' },
      page[1],
      page[2],
    ]);
    expect(breadcrumbFor('/settings/inbound/r-1', [{ label: 'Inbound routing', to: '/settings/inbound' }, { label: 'Main line' }])).toEqual([
      { label: 'Settings' },
      { label: 'Inbound routing', to: '/settings/inbound' },
      { label: 'Main line' },
    ]);
  });

  it('gives the phone’s back arrow the crumb above the page, when it is a link', () => {
    expect(backCrumb(breadcrumbFor('/agency/reports/run-1'))).toEqual({ label: 'Exports', to: '/agency/reports' });
    expect(backCrumb(breadcrumbFor('/agency/inbound/summary'))).toEqual({ label: 'Inbound', to: '/agency/inbound/missed' });
    const page = [{ label: 'Diwali renewals', to: '/agency/campaigns/c-1/overview' }, { label: 'Settings' }];
    expect(backCrumb(breadcrumbFor('/agency/campaigns/c-1/settings', page))).toEqual(page[0]);
    expect(backCrumb(breadcrumbFor('/settings/inbound/r-1'))).toEqual({ label: 'Inbound routing', to: '/settings/inbound' });
    // Nothing above: a section's first page, a Settings entry, customer history.
    expect(backCrumb(breadcrumbFor('/agency/campaigns'))).toBeNull();
    expect(backCrumb(breadcrumbFor('/settings/team'))).toBeNull();
    expect(backCrumb(breadcrumbFor('/agency/customers'))).toBeNull();
  });
});

describe('crumbs that would land on the page itself', () => {
  const diwali = { id: 'c-1', name: 'Diwali renewals' };
  const onTab = (tab: CampaignTabId) => campaignCrumbs('c-1', diwali, tab);

  it('knows where a link lands after the router’s redirects', () => {
    expect(landingPathFor('/agency/campaigns/c-1', 'account_admin')).toBe('/agency/campaigns/c-1/overview');
    expect(landingPathFor('/agency/campaigns/c-1/insights?range=today', 'account_admin')).toBe('/agency/campaigns/c-1/overview');
    expect(landingPathFor('/agency/campaigns/c-1/', 'viewer')).toBe('/agency/campaigns/c-1/agents');
    expect(landingPathFor('/agency/campaigns/new', 'account_admin')).toBe('/agency/campaigns/new');
    expect(landingPathFor('/agency/campaigns/archived', 'account_admin')).toBe('/agency/campaigns/archived');
    expect(landingPathFor('/agency/inbound', 'account_admin')).toBe('/agency/inbound/missed');
    expect(landingPathFor('/agency/reports#x', 'account_admin')).toBe('/agency/reports');
  });

  it('leave a section’s first tab unlinked when the tab is not named for the section: Reports on Team performance, or on Analytics for whoever lands there', () => {
    expect(breadcrumbFor('/agency/team-performance')).toEqual([{ label: 'Reports' }, { label: 'Team performance' }]);
    expect(backCrumb(breadcrumbFor('/agency/team-performance'))).toBeNull();
    // A viewer (or a supervisor without Team performance) lands on Analytics: no link to itself there.
    for (const reader of [input('viewer'), input('account_admin')]) {
      expect(breadcrumbFor('/agency/analytics', null, reader.role, reader)).toEqual([{ label: 'Reports' }, { label: 'Analytics' }]);
      expect(backCrumb(breadcrumbFor('/agency/analytics', null, reader.role, reader))).toBeNull();
    }
    // A supervisor with it on goes back from Analytics to Team performance.
    const on = input('account_admin', { flagsOn: ['agency_team_performance_enabled'] });
    expect(backCrumb(breadcrumbFor('/agency/analytics', null, on.role, on))).toEqual({ label: 'Reports', to: '/agency/team-performance' });
    expect(breadcrumbFor('/agency/inbound/missed')).toEqual([{ label: 'Inbound' }, { label: 'Missed calls' }]);
    expect(backCrumb(breadcrumbFor('/agency/inbound/missed'))).toBeNull();
    // On the section's other tab the section still links to its first.
    expect(breadcrumbFor('/agency/reports')[0]).toEqual({ label: 'Reports', to: '/agency/team-performance' });
  });

  it('leave a campaign’s name unlinked on the tab the campaign opens on, for each role', () => {
    expect(breadcrumbFor('/agency/campaigns/c-1/overview', onTab('overview'), 'account_admin')).toEqual([
      { label: 'Campaigns', to: '/agency/campaigns' },
      { label: 'Diwali renewals' },
      { label: 'Overview' },
    ]);
    expect(breadcrumbFor('/agency/campaigns/c-1/agents', onTab('agents'), 'viewer')[1]).toEqual({ label: 'Diwali renewals' });
    // A supervisor's Agents is not where the campaign opens, so the name links there.
    expect(breadcrumbFor('/agency/campaigns/c-1/agents', onTab('agents'), 'account_admin')[1]).toEqual({
      label: 'Diwali renewals',
      to: '/agency/campaigns/c-1',
    });
  });

  it('send the phone’s back arrow up to the Campaigns list from Overview, and to the campaign from its other tabs', () => {
    expect(backCrumb(breadcrumbFor('/agency/campaigns/c-1/overview', onTab('overview'), 'account_admin'))).toEqual({
      label: 'Campaigns',
      to: '/agency/campaigns',
    });
    expect(backCrumb(breadcrumbFor('/agency/campaigns/c-1/health', onTab('health'), 'account_admin'))).toEqual({
      label: 'Diwali renewals',
      to: '/agency/campaigns/c-1',
    });
    expect(backCrumb(breadcrumbFor('/agency/campaigns/c-1/agents', onTab('agents'), 'viewer'))).toEqual({
      label: 'Campaigns',
      to: '/agency/campaigns',
    });
  });

  /*
    The rule, over every page of the shell and every role: no crumb but the last links anywhere
    that lands on the page shown, and the back arrow, when there is one, goes somewhere else.
    Campaign pages are given the crumbs they supply (`useCampaignCrumbs`).
  */
  const ROLES: (Role | undefined)[] = ['tenant_owner', 'tenant_admin', 'account_admin', 'operator', 'viewer', 'agent', undefined];
  const campaignPage = (path: string, tab: CampaignTabId, subTrail: { label: string; to?: string }[] = []) =>
    [path, campaignCrumbs('c-1', diwali, tab, subTrail)] as const;
  const PAGES: (readonly [string, ReturnType<typeof campaignCrumbs>])[] = [
    ...CONSOLE_SECTIONS.flatMap((s) => [...s.paths, ...s.tabs.map((t) => t.to)]).map((p) => [p, null] as const),
    ...CAMPAIGN_TABS.map((t) => campaignPage(t.path('c-1'), t.id)),
    ...['performance', 'insights', ''].map((p) => campaignPage(`/agency/campaigns/c-1${p ? `/${p}` : ''}`, 'overview')),
    campaignPage('/agency/campaigns/c-1/contacts/add', 'contacts', [{ label: 'Add contacts' }]),
    campaignPage('/agency/campaigns/c-1/contacts/k-1', 'contacts', [{ label: 'Priya' }]),
    campaignPage('/agency/campaigns/c-1/attempts/a-1', 'attempts', [{ label: 'Call' }]),
    ['/agency/campaigns/new', null],
    ['/agency/campaigns/c-1/overview', null],
    ['/agency/reports/run-1', null],
    ['/agency/softphone/calls/x', null],
    ['/agency/customers', null],
    ['/agency/whatever', [{ label: 'Page not found' }]],
    ['/settings', null],
    ['/settings/whatever', [{ label: 'Page not found' }]],
    ['/settings/inbound/new', null],
    ['/settings/inbound/r-1', null],
    ...SETTINGS_ENTRIES.map((e) => [e.path, null] as const),
  ];

  it.each(ROLES.map((role) => [role ?? 'unresolved', role] as const))(
    'never link to the page shown, nor send the back arrow there, for %s',
    (_name, role) => {
      for (const [path, supplied] of PAGES) {
        const here = landingPathFor(path, role);
        const crumbs = breadcrumbFor(here, supplied, role);
        for (const crumb of crumbs.slice(0, -1)) {
          if (crumb.to) expect(landingPathFor(crumb.to, role), `${path}: ${crumb.label}`).not.toBe(here);
        }
        const back = backCrumb(crumbs);
        if (back) expect(landingPathFor(back.to, role), `${path}: back`).not.toBe(here);
      }
    },
  );
});

describe('a section root', () => {
  it('is a section path that is not a page of its own', () => {
    expect(sectionRootFor('/agency/inbound')?.id).toBe('inbound');
    expect(sectionRootFor('/agency/inbound/')?.id).toBe('inbound');
    for (const path of ['/agency/campaigns', '/agency/analytics', '/agency/dnc', '/agency/home', '/agency/inbound/missed']) {
      expect(sectionRootFor(path), path).toBeNull();
    }
  });

  it('opens the first tab the reader may open, else the first tab, which answers for itself', () => {
    const inbound = sectionRootFor('/agency/inbound')!;
    expect(sectionLandingPath(inbound, { ...input('account_admin'), missedAvailable: true })).toBe('/agency/inbound/missed');
    expect(sectionLandingPath(inbound, { ...input('account_admin'), missedAvailable: false })).toBe('/agency/inbound/missed');
    const reports = CONSOLE_SECTIONS.find((s) => s.id === 'reports')!;
    expect(sectionLandingPath(reports, input('account_admin'))).toBe('/agency/analytics');
    expect(sectionLandingPath(reports, input('account_admin', { flagsOn: ['agency_team_performance_enabled'] }))).toBe('/agency/team-performance');
  });
});

describe('the Settings hub', () => {
  it('gives an account admin every entry but Accounts, grouped by who it affects', () => {
    const groups = visibleSettingsGroups(input('account_admin'));
    expect(groups.map((g) => [g.scope, g.entries.map((e) => e.label)])).toEqual([
      ['you', ['Profile and appearance', 'Email notifications']],
      // Integrations whatever `agency_automations_enabled` says (MV19): off, the page offers only Disconnect.
      ['account', ['Calls', 'Soft phone', 'Inbound routing', 'Call summaries', 'Live call listening', 'Integrations']],
      ['tenant', ['Team']],
    ]);
  });

  it.each(['tenant_admin', 'tenant_owner'] as const)('gives a %s Accounts (account.create)', (role) => {
    expect(settingsIds(input(role))).toContain('accounts');
  });

  it.each(['account_admin', 'operator', 'viewer'] as const)('does not give a %s Accounts', (role) => {
    expect(settingsIds(input(role))).not.toContain('accounts');
  });

  it('gives a viewer their own settings and no admin ones, and hides the empty group', () => {
    const ids = settingsIds(input('viewer'));
    expect(ids).toContain('notifications');
    expect(ids).not.toContain('team');
    expect(ids).not.toContain('inbound');
    expect(visibleSettingsGroups(input('viewer')).map((g) => g.scope)).not.toContain('tenant');
  });

  it('gives everyone Profile first, so /settings always has somewhere to go', () => {
    for (const role of [undefined, 'viewer', 'tenant_owner'] as const) {
      expect(visibleSettingsGroups(input(role))[0]?.entries[0]?.path).toBe('/settings/profile');
    }
    // A dedicated agent too, while `AgentLanding` keeps them in the shell (the dialer off).
    expect(visibleSettingsGroups(input('agent', { flagsOff: ['agency_dialer_enabled'] }))[0]?.entries[0]?.path).toBe('/settings/profile');
  });

  it('offers a dedicated agent no Settings page while the dialer is on: AgentLanding sends them to /dialer', () => {
    expect(visibleSettingsGroups(input('agent'))).toEqual([]);
    expect(passesGate(SETTINGS_GATE, input('agent'))).toBe(false);
    expect(passesGate(SETTINGS_GATE, input('agent', { capsOff: ['agency'] }))).toBe(true);
    for (const role of ['viewer', 'operator', 'account_admin', undefined] as const) {
      expect(passesGate(SETTINGS_GATE, input(role))).toBe(true);
    }
  });

  describe('where /settings opens', () => {
    it('is the entry visited last, while the reader may still open it', () => {
      expect(settingsLandingPath(input('account_admin'), 'inbound')).toBe('/settings/inbound');
      expect(settingsLandingPath(input('account_admin'), 'notifications')).toBe('/settings/notifications');
    });

    it('falls back to Team for someone who manages people, else the first entry', () => {
      expect(settingsLandingPath(input('account_admin'), null)).toBe('/settings/team');
      // Inbound routing's flag went off since the last visit.
      expect(settingsLandingPath(input('account_admin', { flagsOff: ['agency_inbound_enabled'] }), 'inbound')).toBe('/settings/team');
      // Accounts is not a viewer's, nor is Team.
      expect(settingsLandingPath(input('viewer'), 'accounts')).toBe('/settings/profile');
      expect(settingsLandingPath(input('viewer'), 'no-such-page')).toBe('/settings/profile');
    });

    it('is nowhere when the reader may open no entry', () => {
      expect(settingsLandingPath(input('agent'), 'profile')).toBeNull();
    });
  });

  it('gates each account setting on its flag and capability', () => {
    expect(settingsIds(input('account_admin', { flagsOff: ['agency_softphone_enabled'] }))).not.toContain('softphone');
    expect(settingsIds(input('account_admin', { capsOff: ['agency'] }))).not.toContain('softphone');
    expect(settingsIds(input('account_admin', { flagsOff: ['agency_inbound_enabled'] }))).not.toContain('inbound');
    expect(settingsIds(input('account_admin', { capsOff: ['agency'] }))).not.toContain('inbound');
    expect(settingsIds(input('account_admin', { flagsOff: ['agency_call_analysis'] }))).not.toContain('call-summaries');
    expect(settingsIds(input('account_admin', { capsOff: ['agency.analytics'] }))).not.toContain('call-summaries');
    // A gate is per entry, not global.
    expect(settingsIds(input('account_admin', { capsOff: ['agency.analytics'] }))).toContain('team');
  });

  describe('phone numbers (AN3)', () => {
    const seated = (role: Role, organisationRole?: Role): GateInput => ({ ...input(role), ...(organisationRole ? { organisationRole } : {}) });

    it('offers Phone numbers to a tenant admin or owner on an organisation-wide seat only, under the organisation', () => {
      expect(settingsIds(seated('tenant_admin', 'tenant_admin'))).toContain('phone-numbers');
      expect(settingsIds(seated('tenant_owner', 'tenant_owner'))).toContain('phone-numbers');
      // The role on a seat that covers one account: the server refuses it, so it is not offered.
      expect(settingsIds(seated('tenant_admin'))).not.toContain('phone-numbers');
      for (const role of ['account_admin', 'operator', 'viewer'] as const) {
        expect(settingsIds(seated(role, role)), role).not.toContain('phone-numbers');
      }
      expect(settingsEntry('phone-numbers')).toMatchObject({ scope: 'tenant', path: '/settings/phone-numbers' });
    });
  });

  describe('campaign templates (CT3, CT17)', () => {
    const TEMPLATES = 'agency_campaign_templates_enabled';
    const withTemplates = (role: Role | undefined, organisationRole?: Role, flagOn = true): GateInput => {
      const base = input(role);
      return {
        ...base,
        isFlagEnabled: (f) => (f === TEMPLATES ? flagOn : base.isFlagEnabled(f)),
        ...(organisationRole ? { organisationRole } : {}),
      };
    };

    it('offers a supervisor the account’s templates only', () => {
      const ids = settingsIds(withTemplates('account_admin'));
      expect(ids).toContain('campaign-templates');
      expect(ids).not.toContain('organisation-campaign-templates');
      expect(visibleSettingsGroups(withTemplates('account_admin')).find((g) => g.scope === 'account')?.entries.map((e) => e.id))
        .toContain('campaign-templates');
    });

    it('offers the organisation’s templates to a tenant admin or owner on an organisation-wide seat only', () => {
      expect(settingsIds(withTemplates('tenant_admin', 'tenant_admin'))).toContain('organisation-campaign-templates');
      expect(settingsIds(withTemplates('tenant_owner', 'tenant_owner'))).toContain('organisation-campaign-templates');
      // The same role on a seat scoped to one account: the server refuses it, so it is not offered.
      expect(settingsIds(withTemplates('tenant_admin'))).not.toContain('organisation-campaign-templates');
      // An organisation-wide seat below tenant admin.
      expect(settingsIds(withTemplates('account_admin', 'account_admin'))).not.toContain('organisation-campaign-templates');
      expect(settingsEntry('organisation-campaign-templates').scope).toBe('tenant');
    });

    it('offers neither to anyone below a supervisor, nor to anyone with the flag off', () => {
      for (const role of ['operator', 'viewer', 'agent'] as const) {
        expect(settingsIds(withTemplates(role))).not.toContain('campaign-templates');
      }
      for (const role of ['account_admin', 'tenant_admin', 'tenant_owner'] as const) {
        const ids = settingsIds(withTemplates(role, role, false));
        expect(ids).not.toContain('campaign-templates');
        expect(ids).not.toContain('organisation-campaign-templates');
      }
    });

    it('finds the editor pages under their entries', () => {
      expect(settingsEntryForPath('/settings/campaign-templates/t-1')?.id).toBe('campaign-templates');
      expect(settingsEntryForPath('/settings/organisation-campaign-templates/new')?.id).toBe('organisation-campaign-templates');
      expect(breadcrumbFor('/settings/campaign-templates/new').at(-1)).toEqual({ label: 'New campaign template' });
    });
  });

  it('finds the entry for a nested path', () => {
    expect(settingsEntryForPath('/settings/inbound/r-1')?.id).toBe('inbound');
    expect(settingsEntryForPath('/settings/inbound/new')?.label).toBe('Inbound routing');
    expect(settingsEntryForPath('/settings')).toBeNull();
  });

  it('says who a setting applies to, by name', () => {
    const names = { accountName: 'Pune Collections', tenantName: 'Acme Finance' };
    expect(appliesTo('you', names)).toBe('only you');
    expect(appliesTo('account', names)).toBe('Pune Collections');
    expect(appliesTo('tenant', names)).toBe('all of Acme Finance');
    expect(appliesTo('tenant', { ...names, tenantWide: true })).toBe('all of Acme Finance');
    expect(settingsGroupTitle('account', names)).toBe('This account · Pune Collections');
    expect(settingsGroupTitle('you', names)).toBe('You');
    expect(settingsGroupTitle('tenant', names)).toBe('People and access');
  });
});

describe('Applies to, for a seat scoped to one account', () => {
  it('says the account for people and access: the server confines that seat to it', () => {
    const names = { accountName: 'Pune Collections', tenantName: 'Acme Finance', tenantWide: false };
    expect(appliesTo('tenant', names)).toBe('Pune Collections');
    expect(appliesTo('tenant', { tenantName: 'Acme Finance', tenantWide: false })).toBe('this account');
    expect(appliesTo('account', names)).toBe('Pune Collections');
    expect(appliesTo('you', names)).toBe('only you');
  });
});

describe('the old /app URLs', () => {
  it.each([
    ['team', '/settings/team'],
    ['accounts', '/settings/accounts'],
    ['notifications', '/settings/notifications'],
    ['call-summaries', '/settings/call-summaries'],
    ['softphone', '/settings/softphone'],
    ['inbound', '/settings/inbound'],
    ['inbound/new', '/settings/inbound/new'],
    ['inbound/3f2a1b0c-1111', '/settings/inbound/3f2a1b0c-1111'],
  ])('/app/%s moves to %s', (rest, target) => {
    expect(legacySettingsPath(rest)).toBe(target);
  });

  it('moves each one to a Settings entry (Profile never lived under /app)', () => {
    for (const segment of LEGACY_SETTINGS_SEGMENTS) {
      expect(settingsEntryForPath(`/settings/${segment}`)?.path).toBe(`/settings/${segment}`);
    }
  });

  it('returns null for anything that was never a page here, which then shows the not-found page', () => {
    expect(legacySettingsPath('calls/dialer/history/1')).toBeNull();
    expect(legacySettingsPath('dashboard')).toBeNull();
    expect(legacySettingsPath('')).toBeNull();
  });
});

describe('the analytics product', () => {
  it("is 'agency' on the work pages and 'ai' on Settings and /app, as the two old shells sent", () => {
    expect(productSurfaceForPath('/agency/campaigns')).toBe('agency');
    expect(productSurfaceForPath('/agency')).toBe('agency');
    expect(productSurfaceForPath('/settings/team')).toBe('ai');
    expect(productSurfaceForPath('/app')).toBe('ai');
  });
});

describe('Home (B28)', () => {
  it('is gated at agency.supervise, with the dialer on', () => {
    for (const role of ['account_admin', 'tenant_admin', 'tenant_owner'] as const) {
      expect(canSeeHome(input(role))).toBe(true);
    }
    for (const role of ['viewer', 'operator', 'agent', undefined] as const) {
      expect(canSeeHome(input(role))).toBe(false);
    }
    expect(canSeeHome(input('tenant_owner', { capsOff: ['agency'] }))).toBe(false);
    expect(canSeeHome(input('tenant_owner', { flagsOff: ['agency_dialer_enabled'] }))).toBe(false);
  });

  it('is active on its own URL only, has no tab bar, and is its own breadcrumb', () => {
    expect(activeNavId('/agency/home')).toBe('home');
    expect(activeNavId('/agency/home/')).toBe('home');
    expect(activeNavId('/agency')).toBeNull();
    expect(activeNavId('/agency/campaigns')).toBe('campaigns');
    expect(tabBarFor('/agency/home', input('account_admin'))).toBeNull();
    expect(breadcrumbFor('/agency/home')).toEqual([{ label: 'Live floor' }]);
  });
});

describe('Callbacks (LF1)', () => {
  it('is gated as Live floor is, active on its own URL, with no tab bar, its own breadcrumb', () => {
    for (const role of ['account_admin', 'tenant_admin', 'tenant_owner'] as const) {
      expect(sectionIds(input(role))).toContain('callbacks');
    }
    for (const role of ['viewer', 'operator', 'agent', undefined] as const) {
      expect(sectionIds(input(role))).not.toContain('callbacks');
    }
    expect(sectionIds(input('tenant_owner', { flagsOff: ['agency_dialer_enabled'] }))).not.toContain('callbacks');
    expect(activeNavId('/agency/callbacks')).toBe('callbacks');
    // A campaign's own Callbacks tab stays under Campaigns.
    expect(activeNavId('/agency/campaigns/c-1/callbacks')).toBe('campaigns');
    expect(tabBarFor('/agency/callbacks', input('account_admin'))).toBeNull();
    expect(breadcrumbFor('/agency/callbacks')).toEqual([{ label: 'Callbacks' }]);
  });
});
