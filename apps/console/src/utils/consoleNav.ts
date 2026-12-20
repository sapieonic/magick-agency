import { getRoleLevel, hasPermission, type Permission } from './permissions';
import { CAMPAIGN_TEMPLATES_FLAG } from './agency/campaignTemplates/templatesFlag';
import { INBOUND_FLAG } from './inbound/inboundFlag';
import { REPORTS_FLAG } from './reports/reportsFlag';
import { SOFTPHONE_FLAG } from './softphone/softphoneFlag';
import { LIVE_LISTEN_FLAG } from './listen/liveListenFlag';
import { COMPARE_FLAG, COMPARE_PATH } from './agency/compare/compareFlag';
import { TEAM_PERFORMANCE_FLAG, TEAM_PERFORMANCE_PATH } from './agency/team/teamPerformanceFlag';
import { COACHING_PATH, TALKING_STYLE_FLAG, TALKING_STYLE_SETTINGS_PATH } from './coaching/coachingFlag';
import { CAMPAIGNS_LANDING_PATH, agencyPersona, isDedicatedAgent } from './agencyPersona';
import { campaignLandingPath } from './agencyCampaignTabs';
import type { Role } from '../types/auth';
import type { ProductSurface } from '../analytics/posthog';

/**
 * The console's navigation model (decision B28): one shell for every signed-in page that is
 * not an agent's full-viewport surface, with Home and four work sections in the sidebar, a Settings hub
 * pinned under them, and an in-page tab bar inside a section that groups more than one page.
 *
 * Pure on purpose. The sidebar, the tab bar, the breadcrumb and the tests all read the same
 * tables, so an entry's gate is written once. Each page keeps the URL it had; a section only
 * groups them.
 */

export const DIALER_FLAG = 'agency_dialer_enabled';
export const CALL_ANALYSIS_FLAG = 'agency_call_analysis';

/**
 * What must hold for a destination to be offered. Every part is optional and all of them
 * must pass. `missed` is the Missed-calls rule (`useMissedCallsAccess().available`: inbound
 * on, or rows still to read with it off), used instead of the inbound flag.
 *
 * `withoutPermission` is a permission the reader must NOT hold (the dialler's own workspace is
 * not offered to a supervisor, who joins a campaign as an agent from the campaign instead).
 *
 * `agentLanding` marks a route inside the shell, which `ConsoleShell` wraps in `AgentLanding`:
 * a DEDICATED agent (`isDedicatedAgent`) is sent from every shell page to the dialer whenever
 * the dialer is on, so it is never offered to them then. Every shell page is wrapped; the field
 * is set where the rest of the gate would otherwise let such an agent through.
 */
export interface Gate {
  permission?: Permission;
  flags?: readonly string[];
  capabilities?: readonly string[];
  missed?: boolean;
  withoutPermission?: Permission;
  agentLanding?: boolean;
  /**
   * The reader must hold at least this role on an organisation-wide seat (`GateInput.organisationRole`):
   * what the server asks of an organisation-only write (AA1's rule, CT3), which no permission floor
   * can say.
   */
  organisationSeat?: Role;
}

export interface GateInput {
  role: Role | undefined;
  isFlagEnabled: (flag: string) => boolean;
  isCapabilityEnabled: (capability: string) => boolean;
  /** `useMissedCallsAccess().available`; false when the caller did not read it. */
  missedAvailable?: boolean;
  /** The role of the reader's organisation-wide seat (`TenantContext.organisationRole`); absent when none. */
  organisationRole?: Role;
}

export function passesGate(gate: Gate, input: GateInput): boolean {
  if (gate.permission && !hasPermission(input.role, gate.permission)) return false;
  if (gate.withoutPermission && hasPermission(input.role, gate.withoutPermission)) return false;
  if (gate.flags && !gate.flags.every((flag) => input.isFlagEnabled(flag))) return false;
  if (gate.capabilities && !gate.capabilities.every((cap) => input.isCapabilityEnabled(cap))) return false;
  if (gate.missed && input.missedAvailable !== true) return false;
  if (gate.agentLanding && isDedicatedAgent(input.role) && dialerOn(input)) return false;
  if (gate.organisationSeat && !holdsOrganisationSeat(input.organisationRole, gate.organisationSeat)) return false;
  return true;
}

/** Whether an organisation-wide seat's role reaches `floor` (none never does). */
export function holdsOrganisationSeat(organisationRole: Role | undefined, floor: Role): boolean {
  return organisationRole !== undefined && getRoleLevel(organisationRole) >= getRoleLevel(floor);
}

/** The `agency` capability and the dialer flag: what every `/agency` route is behind. */
export function dialerOn(input: Pick<GateInput, 'isFlagEnabled' | 'isCapabilityEnabled'>): boolean {
  return input.isCapabilityEnabled('agency') && input.isFlagEnabled(DIALER_FLAG);
}

/**
 * Every work page sits under `/agency`, whose route is gated on the `agency` capability and
 * the `agency_dialer_enabled` flag. The sidebar is no longer inside that gate (Settings is
 * not), so each work entry carries the two itself.
 */
export function agencyGate(gate: Gate): Gate {
  return {
    ...gate,
    capabilities: ['agency', ...(gate.capabilities ?? [])],
    flags: [DIALER_FLAG, ...(gate.flags ?? [])],
  };
}

export type ConsoleSectionId = 'home' | 'campaigns' | 'callbacks' | 'inbound' | 'reports' | 'dnc' | 'dialer';

/**
 * The agent's own workspace, outside the shell (a full-viewport surface): the campaigns to take
 * calls on, and where a dedicated agent lands.
 */
export const DIALER_PATH = '/dialer';

/**
 * The supervisor's landing page, Live floor (decision LF1; "Home" until the redesign, and still
 * `home` in its ids and its URL, so links and emailed reports keep working): what needs them, the
 * campaigns and the floor, and today so far.
 */
export const HOME_PATH = '/agency/home';

/**
 * Who gets Home: `agency.supervise`, because every read it makes floors there (each campaign's
 * `/stats` floor, the insights allocation for overdue callbacks, the grouped stats for today).
 * The route, the sidebar entry, its badge and `AgencyHomeRedirect` all read this one gate.
 */
const HOME_PERMISSION: Permission = 'agency.supervise';
export const HOME_GATE: Gate = agencyGate({ permission: HOME_PERMISSION });

/** Whether the reader may open Home (and so lands there from `/agency`). */
export function canSeeHome(input: GateInput): boolean {
  return passesGate(HOME_GATE, input);
}

/**
 * Home's permission alone, for a caller already inside `/agency`'s capability and flag gates
 * (Home itself, `agencyLandingPath`), where {@link canSeeHome} comes down to it.
 */
export function holdsHomePermission(role: Role | undefined): boolean {
  return hasPermission(role, HOME_PERMISSION);
}

/**
 * The account's callbacks (decisions LF1, LF22, LF32): one list of every active campaign's open
 * callbacks, overdue or due later today, from `GET /proxy/agency/callbacks`.
 * Gated as Live floor is, because it reads the same board's supervisor-only parts.
 */
export const CALLBACKS_PATH = '/agency/callbacks';

/** The account's All calls (`docs/call-log.md` §7), where the account's Soft-phone calls list was. */
export const ALL_CALLS_PATH = '/agency/calls';
export const CALLBACKS_GATE: Gate = HOME_GATE;

/**
 * Where `/agency` sends this person (`AgencyHomeRedirect`), and so where every door
 * that defaults to `/agency` (sign-in, an account switch) ends up. `null` while the
 * role is unresolved, so the caller waits instead of guessing.
 *
 *  - whoever holds Home's permission (`agency.supervise`) → Home;
 *  - a dedicated agent (`isDedicatedAgent`) → `/dialer`, outside the shell;
 *  - everyone else with a place in the dialler (`viewer`, `operator`) → the campaign
 *    list, inside the console. They can read it, and its campaign pages carry "Join
 *    as agent" for taking calls; `/dialer` still serves them when they go there.
 *
 * Only the role is read: every caller renders inside `/agency`'s capability and flag
 * gates (or `/dialer`'s, which are the same), so Home's gate comes down to its
 * permission.
 */
export function agencyLandingPath(role: Role | undefined): string | null {
  if (agencyPersona(role) === null) return null;
  if (holdsHomePermission(role)) return HOME_PATH;
  if (isDedicatedAgent(role)) return DIALER_PATH;
  return CAMPAIGNS_LANDING_PATH;
}

/**
 * The agent's own page for a console page that has one (decision B28): where `AgentLanding`
 * sends a dedicated agent who opens that console page, from an emailed report link, say.
 * `null` when there is no such page, or when its flag is off; the agent then goes to
 * {@link DIALER_PATH}. The caller carries the query over (a report's `?tab=`, a customer search).
 *
 * A twin is offered only when it would open: the agent's frame is full-viewport, so a twin
 * refused by its flag is a screen with no way out. The reports twins sit behind `REPORTS_FLAG`
 * (their routes). Missed calls is offered only with `INBOUND_FLAG` on: with it off the page
 * opens only while there are rows to read, which `/dialer`'s own nav knows (it offers "Missed
 * calls" then) and this does not. Customer history needs nothing beyond the dialer: every agent
 * may search (`agency.customer_history.read` floors at `agent`).
 */
export function dialerTwinPath(pathname: string, isFlagEnabled: (flag: string) => boolean): string | null {
  const path = trimTrailingSlash(pathname);
  const reports = isFlagEnabled(REPORTS_FLAG);
  if (path === '/agency/reports') return reports ? '/dialer/reports' : null;
  const run = /^\/agency\/reports\/([^/]+)$/.exec(path);
  if (run) return reports ? `/dialer/reports/${run[1]}` : null;
  if (path === '/agency/inbound/missed') return isFlagEnabled(INBOUND_FLAG) ? '/dialer/missed' : null;
  if (path === '/agency/customers') return '/dialer/customers';
  return null;
}

/** What the breadcrumb calls a page below a tab or a Settings entry that does not name itself. */
export interface SubPage {
  label: string;
  /** Pages directly below it with a name of their own, by their last segment (`new` → New campaign). */
  named?: Readonly<Record<string, string>>;
}

export interface SectionTab {
  id: string;
  label: string;
  /** The page's own URL (unchanged by the regrouping). */
  to: string;
  gate: Gate;
  subPage?: SubPage;
  /**
   * A path outside `to` whose pages are this tab's sub-pages all the same: a page that kept its
   * URL when its list moved (a soft-phone call's page, under All calls).
   */
  subPagesAlsoUnder?: string;
}

export interface ConsoleSection {
  id: ConsoleSectionId;
  label: string;
  /** Path prefixes the section is active on: every page it groups, and their sub-pages. */
  paths: readonly string[];
  /** The pages it groups, in tab order. The sidebar entry opens the first visible one. */
  tabs: readonly SectionTab[];
}

/**
 * The sidebar's work sections, top to bottom. A section is offered when any of its pages is,
 * so its visibility is the union of their gates; each page's gate is the one its old sidebar
 * entry had.
 */
export const CONSOLE_SECTIONS: readonly ConsoleSection[] = [
  /* First, and active only on its own URL. Its badge counts what needs the supervisor. */
  {
    id: 'home',
    label: 'Live floor',
    paths: [HOME_PATH],
    tabs: [{ id: 'home', label: 'Live floor', to: HOME_PATH, gate: HOME_GATE }],
  },
  {
    id: 'campaigns',
    label: 'Campaigns',
    paths: ['/agency/campaigns', '/agency/calls', '/agency/live', '/agency/listening-history'],
    tabs: [
      {
        id: 'campaigns',
        label: 'Campaigns',
        to: '/agency/campaigns',
        gate: agencyGate({ permission: 'agency.campaigns.read' }),
        subPage: { label: 'Campaign', named: { new: 'New campaign', archived: 'Archived campaigns' } },
      },
      /* The account's calls of every type (`docs/call-log.md` §7), where Soft-phone calls was:
         `GET /calls` floors at `agency.supervise`, the floor that list had. Behind no type's flag:
         the dialler's calls are always there. A soft-phone call's page kept its URL
         (`/agency/softphone/calls/:id`, behind the soft phone's flag at its route). */
      {
        id: 'calls',
        label: 'All calls',
        to: ALL_CALLS_PATH,
        gate: agencyGate({ permission: 'agency.supervise' }),
        subPage: { label: 'Soft-phone call' },
        subPagesAlsoUnder: '/agency/softphone',
      },
      /* `docs/listening.md` §9: the account's calls in progress. The list floors at
         `agency.supervise` (the Listen action needs `agency.calls.listen` as well), behind the
         listening flag, the consent gate (LS1). */
      {
        id: 'live',
        label: 'Live calls',
        to: '/agency/live',
        gate: agencyGate({ permission: 'agency.supervise', flags: [LIVE_LISTEN_FLAG] }),
      },
      /* `docs/listening.md` §12 (LS19): the account's listens, gated as the history's routes are:
         `agency.supervise` alone, whether listening is on or off (LS19, amended 2026-11-17), so
         turning listening off does not hide past listens. With Live calls hidden it sits beside
         Campaigns, which every supervisor has. */
      {
        id: 'listen-history',
        label: 'Listening history',
        to: '/agency/listening-history',
        gate: agencyGate({ permission: 'agency.supervise' }),
      },
    ],
  },
  /* Its badge counts every active campaign's overdue callbacks (danger tone). */
  {
    id: 'callbacks',
    label: 'Callbacks',
    paths: [CALLBACKS_PATH],
    tabs: [{ id: 'callbacks', label: 'Callbacks', to: CALLBACKS_PATH, gate: CALLBACKS_GATE }],
  },
  {
    id: 'inbound',
    label: 'Inbound',
    paths: ['/agency/inbound'],
    tabs: [
      /* `docs/inbound.md` §7: a supervisor reads the account's rows and anyone else their own.
         Floored at the workspace's floor because a dedicated agent has their own entry
         (`/dialer/missed`). */
      { id: 'missed', label: 'Missed calls', to: '/agency/inbound/missed', gate: agencyGate({ permission: 'agency.campaigns.read', missed: true }) },
      /* `docs/inbound.md` §11: supervisors only. */
      { id: 'summary', label: 'Summary', to: '/agency/inbound/summary', gate: agencyGate({ permission: 'agency.supervise', missed: true }) },
    ],
  },
  {
    id: 'reports',
    label: 'Reports',
    paths: [TEAM_PERFORMANCE_PATH, '/agency/analytics', COMPARE_PATH, COACHING_PATH, '/agency/reports'],
    tabs: [
      /* `docs/team-performance.md` TP1: the first tab, so a supervisor lands on it; a viewer or
         operator, refused by its gate, still lands on Analytics. Supervisors only (TP3, the
         route's floor), behind its flag (TP6). Analytics stays ahead of Compare agents, so a
         supervisor with Team performance off still lands on Analytics, as before. */
      {
        id: 'team',
        label: 'Team performance',
        to: TEAM_PERFORMANCE_PATH,
        gate: agencyGate({ permission: 'agency.supervise', flags: [TEAM_PERFORMANCE_FLAG] }),
      },
      /* Reads the campaign list plus one `/stats` each, both `agency.campaigns.read`. */
      { id: 'analytics', label: 'Analytics', to: '/agency/analytics', gate: agencyGate({ permission: 'agency.campaigns.read' }) },
      /* `docs/compare-agents.md`: supervisors only (CP3, every compare route floors at
         `agency.supervise`), behind its flag. */
      { id: 'compare', label: 'Compare agents', to: COMPARE_PATH, gate: agencyGate({ permission: 'agency.supervise', flags: [COMPARE_FLAG] }) },
      /* `docs/talking-style.md` §8.2: supervisors only (D1, every coaching route floors at
         `agency.supervise`), behind its per-tenant flag (TS4). Its plans (`/agency/coaching/plans`,
         one plan below it) are its sub-pages. */
      {
        id: 'coaching',
        label: 'Coaching',
        to: COACHING_PATH,
        gate: agencyGate({ permission: 'agency.supervise', flags: [TALKING_STYLE_FLAG] }),
        subPage: { label: 'Plan', named: { plans: 'Plans' } },
      },
      /* `docs/reports.md`: a supervisor's history and subscriptions, anyone else's own runs. */
      /* "Exports" in the bar, under the Reports section; the id and URL keep the old name. */
      {
        id: 'reports',
        label: 'Exports',
        to: '/agency/reports',
        gate: agencyGate({ permission: 'agency.campaigns.read', flags: [REPORTS_FLAG] }),
        subPage: { label: 'Report' },
      },
    ],
  },
  {
    id: 'dnc',
    label: 'Do Not Call',
    paths: ['/agency/dnc'],
    tabs: [{ id: 'dnc', label: 'Do Not Call', to: '/agency/dnc', gate: agencyGate({ permission: 'agency.dnc.read' }) }],
  },
  /*
    The way out to the agent's workspace (`/dialer`, under the same capability and flag as
    `/agency`) for a reader who takes calls but does not supervise: a viewer or operator lands in
    the shell and holds `agency.station.connect`, and nothing else here links to the dialler. A
    supervisor joins a campaign as an agent from the campaign, so is not offered it. A plain link
    out: `/dialer` is not a page of the shell, so it is never active and has no tab bar.
  */
  {
    id: 'dialer',
    label: 'Take calls',
    paths: [DIALER_PATH],
    tabs: [
      {
        id: 'dialer',
        label: 'Take calls',
        to: DIALER_PATH,
        gate: agencyGate({ permission: 'agency.station.connect', withoutPermission: 'agency.supervise' }),
      },
    ],
  },
];

/** The campaign list's gate: the Campaigns tab's, whose list read it is. */
export const CAMPAIGNS_GATE: Gate = CONSOLE_SECTIONS.find((s) => s.id === 'campaigns')!.tabs.find((t) => t.id === 'campaigns')!.gate;

/** `pathname` is `prefix` or below it, on a segment boundary. */
export function pathWithin(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/** `pathname` without its trailing slashes (`/` stays `/`). */
function trimTrailingSlash(pathname: string): string {
  return pathname.replace(/(.)\/+$/, '$1');
}

export function visibleTabs(section: ConsoleSection, input: GateInput): SectionTab[] {
  return section.tabs.filter((tab) => passesGate(tab.gate, input));
}

export interface VisibleSection {
  section: ConsoleSection;
  /** The first page of the section the reader may open. */
  href: string;
}

export function visibleSections(input: GateInput): VisibleSection[] {
  return CONSOLE_SECTIONS.flatMap((section) => {
    const tabs = visibleTabs(section, input);
    return tabs.length > 0 ? [{ section, href: tabs[0]!.to }] : [];
  });
}

export type ActiveNavId = ConsoleSectionId | 'settings';

/** Which sidebar entry the path belongs to, or null (customer history, the `/agency` index). */
export function activeNavId(pathname: string): ActiveNavId | null {
  const path = trimTrailingSlash(pathname);
  if (pathWithin(path, '/settings')) return 'settings';
  return CONSOLE_SECTIONS.find((s) => sectionHolds(s, path))?.id ?? null;
}

export interface TabBar {
  section: ConsoleSection;
  tabs: SectionTab[];
  activeId: string;
}

/**
 * The in-page tab bar for a grouped page: shown on the pages a section groups (not on their
 * sub-pages, such as one campaign or one report), with only the tabs the reader may open, and
 * not at all when one tab or fewer is left.
 */
export function tabBarFor(pathname: string, input: GateInput): TabBar | null {
  const path = trimTrailingSlash(pathname);
  for (const section of CONSOLE_SECTIONS) {
    const active = section.tabs.find((tab) => tab.to === path);
    if (!active) continue;
    const tabs = visibleTabs(section, input);
    if (tabs.length < 2) return null;
    return { section, tabs, activeId: active.id };
  }
  return null;
}

export function isAgencyPath(pathname: string): boolean {
  return pathWithin(pathname, '/agency');
}

/**
 * The analytics `product` for a page in the console shell: `'agency'` for the work pages under
 * `/agency`, `'ai'` for Settings and the legacy `/app` redirects. These are the values the two
 * old shells sent (`AgencyLayout` and `AppLayout`), kept so PostHog's series do not break.
 */
export function productSurfaceForPath(pathname: string): ProductSurface {
  return isAgencyPath(pathname) ? 'agency' : 'ai';
}

/** Whether `path` is one of the section's pages: under one of its `paths`, or a tab's sub-page that kept another URL. */
function sectionHolds(section: ConsoleSection, path: string): boolean {
  return section.paths.some((p) => pathWithin(path, p))
    || section.tabs.some((t) => t.subPagesAlsoUnder !== undefined && pathWithin(path, t.subPagesAlsoUnder));
}

export interface Crumb {
  label: string;
  to?: string;
}

/**
 * A section path that is not a page of its own (`/agency/inbound`): its route opens the section's
 * first tab (`SectionLanding`). Null for any other path.
 */
export function sectionRootFor(pathname: string): ConsoleSection | null {
  const path = trimTrailingSlash(pathname);
  return CONSOLE_SECTIONS.find((s) => s.paths.includes(path) && !s.tabs.some((t) => t.to === path)) ?? null;
}

/**
 * Where a section root sends the reader: the first tab they may open, else the first tab, whose
 * page then says what it says to anyone it refuses (Missed calls decides that itself).
 */
export function sectionLandingPath(section: ConsoleSection, input: GateInput): string {
  return (visibleTabs(section, input)[0] ?? section.tabs[0]!).to;
}

/** A campaign's own URL and its retired `…/performance` and `…/insights`, all redirects. */
const CAMPAIGN_REDIRECT = /^\/agency\/campaigns\/([^/]+)(?:\/(?:performance|insights))?$/;

/**
 * The page a console link lands on once the router's redirects have run, as a pathname (no
 * query or hash). A campaign's URL opens the reader's first campaign tab (`campaignLandingPath`:
 * Overview, or Agents for a role that cannot read it); a section root opens the section's first
 * tab. Anything else lands where it points.
 */
export function landingPathFor(to: string, role: Role | undefined): string {
  const path = trimTrailingSlash(to.split(/[?#]/)[0] ?? to);
  const campaign = CAMPAIGN_REDIRECT.exec(path);
  // `new` and `archived` are pages of their own (static routes that outrank `campaigns/:id`).
  if (campaign && campaign[1] !== 'new' && campaign[1] !== 'archived') return campaignLandingPath(campaign[1]!, role);
  const section = sectionRootFor(path);
  return section ? section.tabs[0]!.to : path;
}

/**
 * The rule every crumb link follows: a crumb that would land on the page the reader is on is not
 * a link. "Reports" on the section's first page and a campaign's name on the tab that
 * campaign opens on would otherwise be links that go nowhere, and the phone's back arrow would
 * point at the page it is shown on.
 */
function withoutLinksHere(crumbs: readonly Crumb[], path: string, role: Role | undefined): Crumb[] {
  return crumbs.map((crumb) =>
    crumb.to && landingPathFor(crumb.to, role) === path ? { label: crumb.label } : crumb,
  );
}

/**
 * The top bar's breadcrumb: the section, then the page when it says something the section does
 * not. On a phone only the last crumb shows, with a back arrow up the trail (`backCrumb`).
 * No crumb links to the page the reader is on, after redirects (`withoutLinksHere`); `role`
 * decides where a campaign's link lands. With the reader's gates (`input`, as the top bar passes
 * them) the section's crumb opens the first tab they may open; without, the section's first tab.
 *
 * `pageCrumbs` are what a page supplied through `usePageCrumbs` (`components/layout/PageCrumbs`)
 * for what the URL cannot say, such as a campaign's name; they follow the section (and the tab,
 * for a sub-page of a tab other than the section's first) and replace the generic page crumb
 * (the tab's `subPage`). One that links where a crumb before it already does is left out, so the
 * trail never names a page twice. A section's own tab pages keep their crumbs.
 *
 * In Settings the "Settings" crumb is not a link: `/settings` reopens the last Settings page
 * visited, which is the page the reader is on. A page below an entry (one inbound route) links
 * back to the entry.
 */
export function breadcrumbFor(pathname: string, pageCrumbs?: readonly Crumb[] | null, role?: Role, input?: GateInput): Crumb[] {
  const path = trimTrailingSlash(pathname);
  return withoutLinksHere(crumbTrail(path, pageCrumbs, input), path, role);
}

function crumbTrail(path: string, pageCrumbs?: readonly Crumb[] | null, input?: GateInput): Crumb[] {
  const supplied = pageCrumbs && pageCrumbs.length > 0 ? pageCrumbs : null;
  if (pathWithin(path, '/settings')) {
    const entry = settingsEntryForPath(path);
    if (!entry) return [{ label: 'Settings' }, ...(supplied ?? [])];
    if (path === entry.path) return [{ label: 'Settings' }, { label: entry.label }];
    const trail: Crumb[] = [{ label: 'Settings' }, { label: entry.label, to: entry.path }];
    return supplied ? withPageCrumbs(trail, supplied) : [...trail, { label: subPageLabel(path, entry.path, entry.subPage) }];
  }
  if (pathWithin(path, '/agency/customers')) return [{ label: 'Customer history' }];

  const section = CONSOLE_SECTIONS.find((s) => sectionHolds(s, path));
  /* Outside every section (a page not found, say) only what the page names itself. */
  if (!section) return [...(supplied ?? [])];
  /* The section's crumb opens the first tab the reader may open, as the sidebar's entry does: Reports'
     first tab (Team performance) is for supervisors only, so a viewer's Reports opens Analytics. */
  const home: Crumb = { label: section.label, to: input ? sectionLandingPath(section, input) : section.tabs[0]!.to };

  const tab = section.tabs.find((t) => t.to === path);
  if (tab) return tab.label === section.label ? [{ label: section.label }] : [home, { label: tab.label }];

  /* A sub-page of a tab that is not the section's own name (one report under Exports). */
  const parentTab = section.tabs.find((t) => pathWithin(path, t.to) || (t.subPagesAlsoUnder && pathWithin(path, t.subPagesAlsoUnder)));
  const trail: Crumb[] = parentTab && parentTab.label !== section.label
    ? [home, { label: parentTab.label, to: parentTab.to }]
    : [home];
  if (supplied) return withPageCrumbs(trail, supplied);
  return parentTab?.subPage ? [...trail, { label: subPageLabel(path, parentTab.to, parentTab.subPage) }] : trail;
}

/** A page's own crumbs after the trail, less any that link where the trail already does. */
function withPageCrumbs(trail: readonly Crumb[], supplied: readonly Crumb[]): Crumb[] {
  return [...trail, ...supplied.filter((crumb) => !crumb.to || !trail.some((t) => t.to === crumb.to))];
}

/** The crumb for a page below `parent` that does not name itself; "Details" with no `subPage`. */
function subPageLabel(path: string, parent: string, subPage: SubPage = { label: 'Details' }): string {
  const segment = path.startsWith(`${parent}/`) ? path.slice(parent.length + 1) : null;
  if (segment && subPage.named && Object.hasOwn(subPage.named, segment)) return subPage.named[segment]!;
  return subPage.label;
}

/**
 * Where the phone's back arrow goes: up the trail, to the nearest crumb above the page that is a
 * link. Crumbs from `breadcrumbFor` never link to the page they are shown on, so the arrow never
 * points at it: on a campaign's Overview it skips the campaign's name (which opens Overview) for
 * the Campaigns list, and from another campaign tab it goes to the campaign, which opens on
 * Overview. Null on the first page of a section the reader may open (Team performance, or
 * Analytics for a reader Team performance refuses), in a Settings entry (the hub's own control
 * moves between entries) and anywhere else with nothing above it to go back to.
 */
export function backCrumb(crumbs: readonly Crumb[]): (Crumb & { to: string }) | null {
  for (let i = crumbs.length - 2; i >= 0; i -= 1) {
    const crumb = crumbs[i]!;
    if (crumb.to) return { label: crumb.label, to: crumb.to };
  }
  return null;
}

/* ── Settings ────────────────────────────────────────────────────────────── */

/** Who a setting affects, which is how the hub groups it and what its "Applies to" says. */
export type SettingsScope = 'you' | 'account' | 'tenant';

export interface SettingsEntry {
  id: string;
  label: string;
  path: string;
  scope: SettingsScope;
  gate: Gate;
  subPage?: SubPage;
}

/**
 * The gate of `/settings` itself (the sidebar's Settings link): only `AgentLanding`, which sends
 * a dedicated agent to `/dialer` from every Settings page while the dialer is on.
 */
export const SETTINGS_GATE: Gate = { agentLanding: true };

function settingsGate(gate: Gate): Gate {
  return { ...gate, ...SETTINGS_GATE };
}

/** Settings › Campaign templates: the account's templates, and the organisation's read-only. */
export const CAMPAIGN_TEMPLATES_PATH = '/settings/campaign-templates';
/** Settings › Organisation campaign templates. */
export const ORGANISATION_CAMPAIGN_TEMPLATES_PATH = '/settings/organisation-campaign-templates';

/** The editor of template `id` (`'new'` for a new one) of the given scope. */
export function campaignTemplatePath(scope: 'account' | 'organisation', id: string): string {
  return `${scope === 'organisation' ? ORGANISATION_CAMPAIGN_TEMPLATES_PATH : CAMPAIGN_TEMPLATES_PATH}/${encodeURIComponent(id)}`;
}

/**
 * The Settings hub's entries, in sub-nav order. Each gate is the one its old sidebar entry had
 * (the union, where both shells listed it) plus {@link SETTINGS_GATE}. A route's capability and
 * flag guards are read from its entry's gate (`RequireGate`); the permission is the page's to check.
 */
export const SETTINGS_ENTRIES: readonly SettingsEntry[] = [
  /* About the signed-in person, so nothing to gate beyond the hub's own. */
  { id: 'profile', label: 'Profile and appearance', path: '/settings/profile', scope: 'you', gate: settingsGate({}) },
  /* The caller's own email subscriptions. Floored at `tenant.read` (viewer) for the link; the
     route itself is ungated, so nobody is locked out of their own unsubscribe. */
  { id: 'notifications', label: 'Email notifications', path: '/settings/notifications', scope: 'you', gate: settingsGate({ permission: 'tenant.read' }) },
  /* `docs/call-log.md` §5: "Every call must belong to a campaign", over the soft phone and inbound
     calls alike, so behind neither's flag, and the calling hours for calls with no campaign
     (docs/security.md SEC19c). Account admins (`agency.calls.manage`). */
  {
    id: 'calls',
    label: 'Calls',
    path: '/settings/calls',
    scope: 'account',
    gate: settingsGate({ permission: 'agency.calls.manage', capabilities: ['agency'] }),
  },
  /* Read at the dial floor, edited with `agency.softphone.manage` (the page checks). */
  {
    id: 'softphone',
    label: 'Soft phone',
    path: '/settings/softphone',
    scope: 'account',
    gate: settingsGate({ permission: 'agency.softphone.dial', flags: [SOFTPHONE_FLAG], capabilities: ['agency'] }),
  },
  /* `docs/inbound.md` §8.1: account admins; nobody below `agency.inbound.write` reads a route. */
  {
    id: 'inbound',
    label: 'Inbound routing',
    path: '/settings/inbound',
    scope: 'account',
    gate: settingsGate({ permission: 'agency.inbound.write', flags: [INBOUND_FLAG], capabilities: ['agency'] }),
    subPage: { label: 'Inbound route', named: { new: 'New inbound route' } },
  },
  {
    id: 'call-summaries',
    label: 'Call summaries',
    path: '/settings/call-summaries',
    scope: 'account',
    gate: settingsGate({ permission: 'agency.analysis_profiles.read', flags: [CALL_ANALYSIS_FLAG], capabilities: ['agency.analytics'] }),
  },
  /*
    Campaign templates (`docs/campaign-templates.md` §7, CT3): the account's, for whoever manages
    them (`agency.campaign_templates.manage`, account admins and above), behind the templates flag.
  */
  {
    id: 'campaign-templates',
    label: 'Campaign templates',
    path: CAMPAIGN_TEMPLATES_PATH,
    scope: 'account',
    gate: settingsGate({ permission: 'agency.campaign_templates.manage', flags: [CAMPAIGN_TEMPLATES_FLAG], capabilities: ['agency'] }),
    subPage: { label: 'Campaign template', named: { new: 'New campaign template' } },
  },
  /* `docs/listening.md` §12 (LS20 c): read-only, both client flags; offered whether listening is on
     or off (it says which), to those who would listen. */
  {
    id: 'listening',
    label: 'Live call listening',
    path: '/settings/listening',
    scope: 'account',
    gate: settingsGate({ permission: 'agency.supervise', capabilities: ['agency'] }),
  },
  /* `docs/talking-style.md` §8.12: read-only, offered only with talking style on (it says what
     the organisation's administrator set), to supervisors (`agency.supervise`, the read's floor). */
  {
    id: 'talking-style',
    label: 'Talking style',
    path: TALKING_STYLE_SETTINGS_PATH,
    scope: 'account',
    gate: settingsGate({ permission: 'agency.supervise', flags: [TALKING_STYLE_FLAG], capabilities: ['agency'] }),
  },
  /* `docs/integrations.md` §4 (MV13, MV17, MV19): the account's link to MagickVoice. Account admins
     (`agency.integrations.manage`, which the page checks). Not behind `agency_automations_enabled`:
     with it off the page says so and offers only Disconnect for a link already made, so a saved key
     can always be erased (the page reads the flag itself, as Live call listening's does). */
  {
    id: 'integrations',
    label: 'Integrations',
    path: '/settings/integrations',
    scope: 'account',
    gate: settingsGate({ permission: 'agency.integrations.manage', capabilities: ['agency'] }),
  },
  { id: 'team', label: 'Team', path: '/settings/team', scope: 'tenant', gate: settingsGate({ permission: 'user.invite' }) },
  /* The roles that can create accounts (decision AA1); everyone else uses the switcher. */
  { id: 'accounts', label: 'Accounts', path: '/settings/accounts', scope: 'tenant', gate: settingsGate({ permission: 'account.create' }) },
  /* The organisation's numbers and which accounts may use each (docs/decisions.md AN3): Organisation
     admins on an organisation-wide seat (`agency.phone_numbers.manage`, which the server also asks of
     the seat, as `account.create`'s routes do). */
  {
    id: 'phone-numbers',
    label: 'Phone numbers',
    path: '/settings/phone-numbers',
    scope: 'tenant',
    gate: settingsGate({ permission: 'agency.phone_numbers.manage', organisationSeat: 'tenant_admin', capabilities: ['agency'] }),
  },
  /* The organisation's campaign templates (CT3): tenant admins and owners on an organisation-wide seat. */
  {
    id: 'organisation-campaign-templates',
    label: 'Organisation campaign templates',
    path: ORGANISATION_CAMPAIGN_TEMPLATES_PATH,
    scope: 'tenant',
    gate: settingsGate({
      permission: 'agency.campaign_templates.manage',
      organisationSeat: 'tenant_admin',
      flags: [CAMPAIGN_TEMPLATES_FLAG],
      capabilities: ['agency'],
    }),
    subPage: { label: 'Organisation campaign template', named: { new: 'New organisation campaign template' } },
  },
];

export const SETTINGS_SCOPES: readonly SettingsScope[] = ['you', 'account', 'tenant'];

export interface SettingsGroup {
  scope: SettingsScope;
  entries: SettingsEntry[];
}

/** The groups with at least one entry the reader may open, in order. */
export function visibleSettingsGroups(input: GateInput): SettingsGroup[] {
  return SETTINGS_SCOPES.flatMap((scope) => {
    const entries = SETTINGS_ENTRIES.filter((e) => e.scope === scope && passesGate(e.gate, input));
    return entries.length > 0 ? [{ scope, entries }] : [];
  });
}

/** The Settings entry `id`; its route's guards are read from its gate (`RequireGate`). */
export function settingsEntry(id: string): SettingsEntry {
  const entry = SETTINGS_ENTRIES.find((e) => e.id === id);
  if (!entry) throw new Error(`No Settings entry ${id}`);
  return entry;
}

export function settingsEntryForPath(pathname: string): SettingsEntry | null {
  const path = trimTrailingSlash(pathname);
  return SETTINGS_ENTRIES.find((e) => pathWithin(path, e.path)) ?? null;
}

/**
 * Where `/settings` opens: the entry this reader last visited, while they may still open it;
 * otherwise Team for someone who manages people (the setting a supervisor comes for most), and
 * the first entry they may open for everyone else. Null when they may open none.
 */
export function settingsLandingPath(input: GateInput, lastVisitedId: string | null): string | null {
  const open = visibleSettingsGroups(input).flatMap((g) => g.entries);
  const last = lastVisitedId ? open.find((e) => e.id === lastVisitedId) : undefined;
  if (last) return last.path;
  return (open.find((e) => e.id === 'team') ?? open[0])?.path ?? null;
}

export interface ScopeNames {
  accountName?: string | null;
  tenantName?: string | null;
  /**
   * Whether the reader holds a tenant-wide seat here. False for a seat scoped to one account,
   * whose "people and access" settings reach only that account (the server confines them).
   * Unknown is read as tenant-wide.
   */
  tenantWide?: boolean;
}

export function settingsGroupTitle(scope: SettingsScope, names: ScopeNames): string {
  if (scope === 'you') return 'You';
  if (scope === 'account') return names.accountName ? `This account · ${names.accountName}` : 'This account';
  return 'People and access';
}

/** The "Applies to: …" a settings page shows, so nobody has to guess who a change reaches. */
export function appliesTo(scope: SettingsScope, names: ScopeNames): string {
  if (scope === 'you') return 'only you';
  if (scope === 'account' || names.tenantWide === false) return names.accountName ?? 'this account';
  return names.tenantName ? `all of ${names.tenantName}` : 'your whole organisation';
}

/* ── The old `/app` URLs ─────────────────────────────────────────────────── */

/** The `/app/<page>` segments that moved to `/settings/<page>` with nothing else changed. */
export const LEGACY_SETTINGS_SEGMENTS: readonly string[] = [
  'team',
  'accounts',
  'notifications',
  'call-summaries',
  'softphone',
  'inbound',
];

/**
 * Where an old `/app/<rest>` URL now lives: `/settings/<rest>` (so `/app/inbound/:routeId`
 * keeps its id), or null for anything that was never a page here (`LegacyAppRedirect` then
 * renders the not-found page).
 */
export function legacySettingsPath(rest: string): string | null {
  const clean = rest.replace(/^\/+|\/+$/g, '');
  const first = clean.split('/')[0] ?? '';
  return LEGACY_SETTINGS_SEGMENTS.includes(first) ? `/settings/${clean}` : null;
}
