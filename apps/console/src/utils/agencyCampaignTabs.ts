import type { Permission } from './permissions';
import { hasPermission } from './permissions';
import { SOFTPHONE_FLAG } from './softphone/softphoneFlag';
import { LIVE_LISTEN_FLAG } from './listen/liveListenFlag';
import { AUTOMATIONS_FLAG } from './integrations/automationsFlag';
import { campaignCallLogPath } from './agency/callLog';
import type { Role } from '../types/auth';

/**
 * The campaign workspace's sections.
 *
 * ── Why this is a tab bar and not a page ────────────────────────────────────
 * The detail page used to be one scroll carrying eleven counters, four derived
 * performance read-outs, the account guardrails, the live agent floor and the
 * staffing roster — with the four *other* campaign screens hanging off it as
 * secondary buttons wedged into the same row as the lifecycle controls. Nine
 * affordances in one header, and the one that stops a live campaign sat beside
 * the one that opens an audit trail.
 *
 * Splitting it means a supervisor reads one question at a time, and the header
 * is left holding only the things that CHANGE the campaign.
 *
 * ── Sections are URLs, not component state ──────────────────────────────────
 * Every tab is a real path, so a section survives a refresh, can be sent to a
 * colleague, and answers the browser's back button. Five of them (`overview`,
 * `calls`, `agents`, `callbacks`, `health`) are panels of the detail page
 * itself; the others are the standalone screens that already existed at their
 * own routes and are unchanged apart from growing this bar.
 *
 * ── Overview first, one tab per question (decision IN13) ────────────────────
 * Insights (IN1) replaced Overview and Performance with one analytic surface,
 * which then grew to fourteen stacked sections a supervisor had to scroll to
 * learn what was on it. It is now split by the question each part answers:
 * Overview (what needs me, and where the list stands), Calls, Agents,
 * Callbacks and Health, each about one screen. They are still one surface —
 * one component and one set of reads behind all five, so they cannot disagree.
 * Settings carries the lifecycle and upload history.
 *
 * The analytic tabs are floored at `agency.supervise`, the floor of every
 * insights read. The old URLs (`/agency/campaigns/:id`, `…/performance`,
 * `…/insights`) redirect to Overview for a supervisor and to Agents, the one
 * panel every campaign reader can open, for everyone else
 * (`campaignLandingPath`).
 *
 * ── Grouped, still flat (decision IN14) ───────────────────────────────────────
 * The bar reads as three labelled groups: Monitor (Overview, Calls, Agents,
 * Callbacks, Health), Data (Contacts, Call log, and Automations where it is shown) and Set up (Settings). The
 * groups are labels, never menus (each label above its tabs, NV1): every tab is still one click
 * and one question. Two screens left the bar to make room for the grouping:
 * Soft-phone calls went into Call log, and Activity is the campaign header's
 * History button. Both stay in `CAMPAIGN_TABS` with `group: null` and their
 * gates, so search still finds them and the analytics event still names them.
 *
 * ── Call log is one list (decision CL11, `docs/call-log.md`) ──────────────────
 * Call log lists every call on the campaign with type chips ("All · Dialler ·
 * Soft phone"), not two views. The `manual` screen is that list with the Soft
 * phone chip on (`campaignCallLogPath`); its old URL, `…/manual-calls`,
 * redirects there.
 *
 * ── The permission on each tab is the one the API enforces ───────────────────
 * Not a looser proxy for it. A tab that renders and then 403s on arrival is a
 * worse answer than no tab, which is the same rule the lifecycle controls
 * follow.
 */
export type CampaignTabId =
  | 'overview'
  | 'calls'
  | 'agents'
  | 'callbacks'
  | 'health'
  | 'contacts'
  | 'attempts'
  | 'automations'
  | 'manual'
  | 'live'
  | 'activity'
  | 'settings';

/** The tabs the detail page renders itself, in tab order. */
export const CAMPAIGN_PANEL_IDS = ['overview', 'calls', 'agents', 'callbacks', 'health'] as const;
export type CampaignPanelId = (typeof CAMPAIGN_PANEL_IDS)[number];

export function isCampaignPanel(id: string): id is CampaignPanelId {
  return (CAMPAIGN_PANEL_IDS as readonly string[]).includes(id);
}

/** The labelled groups of the bar, in bar order (decision IN14). */
export type CampaignTabGroupId = 'monitor' | 'data' | 'setup';

export const CAMPAIGN_TAB_GROUPS: readonly { id: CampaignTabGroupId; label: string }[] = [
  { id: 'monitor', label: 'Monitor' },
  { id: 'data', label: 'Data' },
  { id: 'setup', label: 'Set up' },
];

export interface CampaignTabDefinition {
  id: CampaignTabId;
  label: string;
  /**
   * The bar group the tab sits in, or `null` for a campaign screen reached
   * another way: Soft-phone calls (Call log's Soft phone chip) and History (the
   * header's History button).
   */
  group: CampaignTabGroupId | null;
  /** The question the section answers — surfaced as the link's tooltip. */
  hint: string;
  /**
   * What the API gates the reads behind this tab on, or `null` when the tab is
   * as readable as the campaign page itself.
   */
  permission: Permission | null;
  /** Path relative to the agency workspace root. */
  path: (campaignId: string) => string;
  /** A client-exposed flag that must also be on (the soft phone's tab). */
  flag?: string;
  /**
   * A bar tab whose flag may be off and still be shown, when the campaign holds what the tab
   * lists: Automations, with the campaign's automation runs (MV-RL7). The host reads it
   * (`useCampaignAutomationsShown`) and hands it to {@link visibleCampaignTabs}.
   */
  shownWithRuns?: true;
  /**
   * The bar tab marked current while this screen shows, when it is not the screen itself (absent):
   * the tab a view belongs to, or `null` for a screen with none ({@link barTabFor}).
   */
  bar?: CampaignTabId | null;
}

export const CAMPAIGN_TABS: CampaignTabDefinition[] = [
  {
    id: 'overview',
    group: 'monitor',
    label: 'Overview',
    hint: 'What needs your attention, the headline numbers and where the list stands',
    // Every `…/insights/*` read is floored at `agency.supervise`.
    permission: 'agency.supervise',
    path: (id) => `/agency/campaigns/${id}/overview`,
  },
  {
    id: 'calls',
    group: 'monitor',
    label: 'Calls',
    hint: 'How dials ended, what agents marked them, and the trends over time',
    permission: 'agency.supervise',
    path: (id) => `/agency/campaigns/${id}/calls`,
  },
  {
    id: 'agents',
    group: 'monitor',
    label: 'Agents',
    hint: 'Who is on the floor, who is assigned, and how each agent is doing',
    // The floor and staffing are ungated; the performance tables below them are
    // rendered only for `agency.supervise`, the floor of their reads.
    permission: null,
    path: (id) => `/agency/campaigns/${id}/agents`,
  },
  {
    id: 'callbacks',
    group: 'monitor',
    label: 'Callbacks',
    hint: 'The callbacks promised to customers: kept, late, missed and still open',
    permission: 'agency.supervise',
    path: (id) => `/agency/campaigns/${id}/callbacks`,
  },
  {
    id: 'health',
    group: 'monitor',
    label: 'Health',
    hint: 'Abandonment, stalls, caller IDs, carrier failures and recording',
    permission: 'agency.supervise',
    path: (id) => `/agency/campaigns/${id}/health`,
  },
  {
    id: 'contacts',
    group: 'data',
    label: 'Contacts',
    hint: 'Every contact on this campaign and where each one got to',
    // The API floors the roster read on `agency.supervise`.
    permission: 'agency.supervise',
    path: (id) => `/agency/campaigns/${id}/contacts`,
  },
  {
    id: 'attempts',
    group: 'data',
    // "Call attempts" until IN14; the URL stays `/attempts`.
    label: 'Call log',
    hint: 'Every call on this campaign: dialled and made from the soft phone',
    permission: 'agency.supervise',
    path: (id) => `/agency/campaigns/${id}/attempts`,
  },
  {
    id: 'automations',
    group: 'data',
    label: 'Automations',
    hint: 'What the automation rules sent after calls, and what did not go',
    // The run log's floor is the Call log's (MV-RL1). Shown in the bar with the automations flag on,
    // or with it off on a campaign that has runs (MV-RL2, MV-RL7); the page itself is not behind it.
    permission: 'agency.supervise',
    path: (id) => `/agency/campaigns/${id}/automations`,
    flag: AUTOMATIONS_FLAG,
    shownWithRuns: true,
  },
  {
    id: 'manual',
    group: null,
    label: 'Soft-phone calls',
    hint: 'Calls agents placed from the soft phone and logged to this campaign',
    // Call log with the Soft phone chip on (CL11), under Call log's own floor.
    // Not a tab since IN14; offered by search while the soft phone is on.
    permission: 'agency.supervise',
    path: (id) => campaignCallLogPath(id, 'soft_phone'),
    flag: SOFTPHONE_FLAG,
    bar: 'attempts',
  },
  {
    id: 'live',
    group: null,
    label: 'Live calls',
    hint: 'The calls in progress on this campaign, to listen in to',
    // The account's live list, campaign-filtered (`docs/listening.md` §9): floored at
    // `agency.supervise` like the Calls tab it is the second view of ("Summary | Live"),
    // behind the listening flag (LS1). Listening itself needs `agency.calls.listen` too.
    permission: 'agency.supervise',
    path: (id) => `/agency/campaigns/${id}/calls/live`,
    flag: LIVE_LISTEN_FLAG,
    bar: 'calls',
  },
  {
    // "Activity" until it became the header's History button; the id and the URL stay.
    id: 'activity',
    group: null,
    label: 'History',
    hint: 'Who did what on this campaign, and when',
    // Not a tab since IN14: the campaign header's History button opens it.
    /*
      `audit.read`, NOT `agency.supervise`. The two share a floor today
      (`account_admin`, since `audit.read` was lowered precisely so a
      supervisor could read the trail of a campaign they control), so in
      practice the same people see both — but they name different questions and
      each tab has to follow its own gate if either floor ever moves.
    */
    permission: 'audit.read',
    path: (id) => `/agency/campaigns/${id}/activity`,
    bar: null,
  },
  {
    id: 'settings',
    group: 'setup',
    label: 'Settings',
    hint: 'Caller IDs, recording and retry behaviour, the lifecycle and the uploads',
    /*
      Deliberately the gate the old header button carried, not the looser
      `agency.campaigns.write` the form's own fields check. Moving a link
      into a tab bar should not change who can see it; if the settings screen
      should be readable further down the hierarchy that is its own decision.
    */
    permission: 'agency.supervise',
    path: (id) => `/agency/campaigns/${id}/settings`,
  },
];

/**
 * A tab's link. The panels share one range (`?range=…`), so `search` rides along
 * to them: a supervisor reading Today's calls who opens Agents wants Today's
 * agents. The standalone screens own their own query strings and never get it.
 */
export function campaignTabHref(tab: CampaignTabId, campaignId: string, search = ''): string {
  const path = CAMPAIGN_TABS.find((t) => t.id === tab)!.path(campaignId);
  return isCampaignPanel(tab) ? `${path}${search}` : path;
}

/** Whether a role (and the flags) can open a campaign screen, tab or not. */
export function canOpenCampaignScreen(
  id: CampaignTabId,
  role: Role | undefined,
  isFlagEnabled: (flag: string) => boolean = () => false,
): boolean {
  const tab = CAMPAIGN_TABS.find((t) => t.id === id);
  if (!tab) return false;
  return (tab.permission === null || hasPermission(role, tab.permission))
    && (!tab.flag || isFlagEnabled(tab.flag));
}

/**
 * What the host knows beside the role: the client-exposed flags, and whether the campaign has
 * automation runs (`useCampaignAutomationsShown`, which reads the flag itself).
 */
export interface CampaignBarContext {
  isFlagEnabled?: (flag: string) => boolean;
  automationsShown?: boolean;
}

/**
 * The bar's tabs a given role may actually reach, in tab order. One bar tab has a flag,
 * Automations, shown with the flag on or, off, on a campaign that has runs (`automationsShown`).
 */
export function visibleCampaignTabs(role: Role | undefined, context: CampaignBarContext = {}): CampaignTabDefinition[] {
  return CAMPAIGN_TABS.filter((tab) => tab.group !== null
    && (canOpenCampaignScreen(tab.id, role, context.isFlagEnabled)
      || (tab.shownWithRuns === true && context.automationsShown === true && canOpenCampaignScreen(tab.id, role, () => true))));
}

export interface CampaignTabGroup {
  id: CampaignTabGroupId;
  label: string;
  tabs: CampaignTabDefinition[];
}

/**
 * The bar as it renders: each group with the tabs a role can reach, in bar
 * order, and a group left with none dropped (a viewer gets Monitor with Agents
 * alone, not two empty labels).
 */
export function visibleCampaignTabGroups(role: Role | undefined, context: CampaignBarContext = {}): CampaignTabGroup[] {
  const tabs = visibleCampaignTabs(role, context);
  return CAMPAIGN_TAB_GROUPS
    .map((group) => ({ ...group, tabs: tabs.filter((tab) => tab.group === group.id) }))
    .filter((group) => group.tabs.length > 0);
}

/**
 * The bar tab marked current while a screen shows: Call log for its Soft phone
 * chip, Calls for both of its views (Summary and Live), and none for Activity,
 * which is the header's History and not a tab.
 */
export function barTabFor(id: CampaignTabId): CampaignTabId | null {
  const bar = CAMPAIGN_TABS.find((tab) => tab.id === id)?.bar;
  return bar === undefined ? id : bar;
}

/** The views of a screen a role can open, in segment order; each is gated as its screen (`CAMPAIGN_TABS`). */
function visibleViews<Id extends CampaignTabId>(
  views: readonly { id: Id; label: string }[],
  role: Role | undefined,
  isFlagEnabled: (flag: string) => boolean,
): { id: Id; label: string }[] {
  return views.filter((view) => canOpenCampaignScreen(view.id, role, isFlagEnabled));
}

/** The Calls tab's two views, in segment order: the analytic panel and the calls in progress. */
export type CallsViewId = 'calls' | 'live';

export const CALLS_VIEWS: readonly { id: CallsViewId; label: string }[] = [
  { id: 'calls', label: 'Summary' },
  { id: 'live', label: 'Live' },
];

/** The Calls views a role can open; each is gated as its screen (`CAMPAIGN_TABS`), Live by its flag too. */
export function visibleCallsViews(
  role: Role | undefined,
  isFlagEnabled: (flag: string) => boolean = () => false,
): { id: CallsViewId; label: string }[] {
  return visibleViews(CALLS_VIEWS, role, isFlagEnabled);
}

/**
 * Where `/agency/campaigns/:id` (and the retired `…/performance` and `…/insights`)
 * lands a role: Overview when its reads would answer, else the Agents panel, which
 * every role that can open a campaign can read. Never a tab that would 403 on arrival.
 */
export function campaignLandingPath(campaignId: string, role: Role | undefined): string {
  const overview = CAMPAIGN_TABS.find((tab) => tab.id === 'overview');
  const canOverview = overview?.permission ? hasPermission(role, overview.permission) : true;
  return canOverview ? `/agency/campaigns/${campaignId}/overview` : `/agency/campaigns/${campaignId}/agents`;
}

/**
 * Which panel of the detail page a path is asking for.
 *
 * Derived from the URL rather than passed in as a route prop so that the two
 * panel routes share one source of truth.
 *
 * ── Read by POSITION, never by the last segment ─────────────────────────────
 * The panel is the segment that follows the campaign id — `agency/campaigns/
 * <id>/<panel>` — and nothing else. Matching the tail of the path instead
 * ("does it end in `agents`?") conflates a campaign id with a panel keyword:
 * a campaign whose id is literally `agents` would render the Agents panel on
 * the wrong URL, and highlight the wrong tab while doing it. The server owns
 * the id format and this repo cannot see it, so the id is treated as opaque.
 *
 * Anything unrecognised falls back to Agents, the one panel every campaign
 * reader can open, rather than rendering nothing. (The bare campaign path never
 * reaches the page: the router redirects it with `campaignLandingPath`.)
 */
export function campaignPanelFromPath(pathname: string): CampaignPanelId {
  const segments = pathname.split('/').filter(Boolean);
  // The first `agency/campaigns` pair anchors the depth. An id of `campaigns`
  // sits after it and so cannot be mistaken for the anchor itself.
  const anchor = segments.findIndex(
    (segment, i) => segment === 'campaigns' && segments[i - 1] === 'agency',
  );
  if (anchor === -1) return 'agents';
  const panel = segments[anchor + 2];
  return panel !== undefined && isCampaignPanel(panel) ? panel : 'agents';
}
