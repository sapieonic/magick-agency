import {
  parseSearchNumber,
  resolveSearchCountry,
} from '@magick-agency/domain/customer-search-number';
import {
  CAMPAIGNS_GATE,
  CONSOLE_SECTIONS,
  SETTINGS_ENTRIES,
  agencyGate,
  dialerOn,
  passesGate,
  settingsGroupTitle,
  type ConsoleSection,
  type Gate,
  type GateInput,
  type SectionTab,
  type SettingsEntry,
} from './consoleNav';
import { CAMPAIGN_TABS, canOpenCampaignScreen, type CampaignTabId } from './agencyCampaignTabs';
import { campaignSettingsSectionsFor } from './campaignSettingsSections';
import { PREDICTIVE_FLAG } from './agency/dialling';
import { hasPermission } from './permissions';

/**
 * What ⌘K (`GlobalSearch`) finds, and what the Settings hub's "Find a setting" filters (B28):
 * a phone number's history, pages, Settings pages, campaigns, each campaign's own pages (its
 * tabs, History and Soft-phone calls) and campaign settings sections; with nothing typed, the
 * pages, the reader's recent campaigns and the Settings pages.
 *
 * Pure on purpose, like `consoleNav.ts`, whose tables it reads: the pages are the sidebar's
 * sections and tabs, and the Settings pages are the hub's entries, each offered under the gate
 * its destination has. Only the words people type to find them live here.
 */

/* ── Matching ────────────────────────────────────────────────────────────── */

/** Lower case, hyphens as spaces ("soft-phone" finds "soft phone"), one space between words. */
function normalise(text: string): string {
  return text.toLowerCase().replace(/[-‐‑–]/g, ' ').replace(/\s+/g, ' ').trim();
}

/** The query's words. Every one must appear somewhere in what an entry is known by. */
export function searchTokens(query: string): string[] {
  const clean = normalise(query);
  return clean === '' ? [] : clean.split(' ');
}

function haystack(parts: readonly string[]): string {
  return normalise(parts.join(' '));
}

function matchesAll(tokens: readonly string[], text: string): boolean {
  return tokens.every((token) => text.includes(token));
}

/* ── Results ─────────────────────────────────────────────────────────────── */

export type SearchGroupId =
  | 'number'
  | 'pages'
  | 'recent-campaigns'
  | 'settings'
  | 'campaigns'
  | 'campaign-pages'
  | 'campaign-settings';

export const SEARCH_GROUP_TITLES: Record<SearchGroupId, string> = {
  number: 'Phone number',
  pages: 'Pages',
  'recent-campaigns': 'Recent campaigns',
  settings: 'Settings',
  campaigns: 'Campaigns',
  'campaign-pages': 'Campaign pages',
  'campaign-settings': 'Campaign settings',
};

export type SearchTarget =
  | { type: 'path'; to: string }
  /** Customer history: the raw text as typed and the country it was read in, as the box sends them. */
  | { type: 'number'; raw: string; countryIso: string; formatted: string };

export interface SearchResult {
  key: string;
  group: SearchGroupId;
  title: string;
  /** Where it sits ("Settings › This account"), when the title alone does not say. */
  detail?: string;
  /** The short word at the row's end: Page, Setting, Campaign. */
  kind: string;
  target: SearchTarget;
}

export interface SearchGroup {
  id: SearchGroupId;
  title: string;
  results: SearchResult[];
}

/* ── Pages ───────────────────────────────────────────────────────────────── */

/**
 * The words that find each sidebar page, by `<section id>:<tab id>`. Optional: a page with no
 * row is still found by its label and its section's. `compliance` and `opt out` are kept off Do
 * Not Call on purpose: the list binds the dialler only, so it is not the answer to a wider
 * question. A page that was renamed keeps its old name here, so the word people learnt still
 * finds it.
 */
const PAGE_KEYWORDS: Record<string, readonly string[]> = {
  // What needs the supervisor is on Live floor, not in an email: these words find it before the
  // Email notifications setting (pages are listed before settings).
  // "Home" until it became Live floor (LF1): the old name still finds it.
  'home:home': ['home', 'attention', 'needs attention', 'needs you now', 'what needs me', 'alerts', 'notifications', 'today', 'floor', 'stalled', 'paused', 'overdue', 'dashboard'],
  'callbacks:callbacks': ['callbacks', 'call-backs', 'call backs', 'follow-ups', 'late callbacks', 'overdue callbacks'],
  'campaigns:campaigns': ['campaign', 'dialler', 'dialer', 'power dial', 'outbound'],
  // "Soft-phone calls" until it became All calls (CL34): the old name still finds it.
  'campaigns:calls': ['all calls', 'calls', 'soft phone', 'softphone', 'soft-phone calls', 'manual calls', 'no campaign'],
  'campaigns:live': ['live', 'live calls', 'in progress', 'listen', 'listen in', 'monitor', 'calls'],
  'campaigns:listen-history': ['listening history', 'listened', 'who listened', 'listens', 'monitoring log', 'audit', 'supervisor'],
  'inbound:missed': ['missed calls', 'inbound', 'unanswered', 'callback', 'follow up'],
  'inbound:summary': ['inbound summary', 'queue', 'incoming'],
  'reports:team': ['team performance', 'how the team did', 'whole team', 'agents', 'performance', 'will pay', 'worth a look', 'scorecard'],
  'reports:analytics': ['analytics', 'stats', 'performance', 'agents'],
  'reports:compare': ['compare', 'compare agents', 'side by side', 'coaching', 'agent comparison', 'benchmark', 'what stands out', 'outcome set'],
  'reports:coaching': ['coaching', 'talking style', 'how they talk', 'pointers', 'coaching plan', 'plans', 'weaker', 'two agents'],
  // "Reports" until the tab became Exports; the section is still Reports.
  'reports:reports': ['report', 'reports', 'export', 'exports', 'pdf', 'workbook', 'excel', 'download', 'subscription'],
  'dnc:dnc': ['dnc', 'do not call', 'suppress', 'blocklist', 'blacklist', 'dialling', 'dialing'],
  'dialer:dialer': ['dialler', 'dialer', 'station', 'my calls', 'take calls', 'join campaign', 'agent workspace', 'my work', 'my campaigns'],
};

/** A title the tab's own label would leave ambiguous out of its tab bar. */
const PAGE_TITLES: Record<string, string> = {
  'inbound:summary': 'Inbound summary',
};

interface PageEntry {
  key: string;
  title: string;
  detail?: string;
  to: string;
  gate: Gate;
  keywords: readonly string[];
}

/** Customer history's gate: the permission, under the dialer whose accounts the search reads. */
export const NUMBER_SEARCH_GATE: Gate = agencyGate({ permission: 'agency.customer_history.read' });

/**
 * Pages that are not a sidebar entry or a tab but are worth going to directly. "New campaign" is
 * the Campaigns page's button, shown with `agency.campaigns.write` (`AgencyCampaignsPage`).
 * Customer history is where a number's search lands; opened on its own it is the search box.
 */
const NEW_CAMPAIGN: PageEntry = {
  key: 'campaigns:new',
  title: 'New campaign',
  detail: 'Campaigns',
  to: '/agency/campaigns/new',
  gate: agencyGate({ permission: 'agency.campaigns.write' }),
  keywords: ['create campaign', 'add campaign', 'upload', 'roster'],
};

/** Archived campaigns (AR1–AR7): the Campaigns page's link under its list, gated as that page is. */
const ARCHIVED_CAMPAIGNS: PageEntry = {
  key: 'campaigns:archived',
  title: 'Archived campaigns',
  detail: 'Campaigns',
  to: '/agency/campaigns/archived',
  gate: agencyGate({ permission: 'agency.campaigns.read' }),
  keywords: ['archive', 'archived', 'restore', 'old campaigns', 'hidden campaigns'],
};

const CUSTOMER_HISTORY: PageEntry = {
  key: 'customers:history',
  title: 'Customer history',
  to: '/agency/customers',
  gate: NUMBER_SEARCH_GATE,
  keywords: ['history', 'customer', 'phone number', 'search a number', 'look up', 'lookup', 'calls to a number'],
};

function sidebarPage(section: ConsoleSection, tab: SectionTab): PageEntry {
  const key = `${section.id}:${tab.id}`;
  const title = PAGE_TITLES[key] ?? tab.label;
  return {
    key,
    title,
    ...(title === section.label ? {} : { detail: section.label }),
    to: tab.to,
    gate: tab.gate,
    keywords: [section.label, ...(PAGE_KEYWORDS[key] ?? [])],
  };
}

/** Every page ⌘K can open: the sidebar's tabs in sidebar order, New campaign and Archived campaigns right after Campaigns, then Customer history. */
const SEARCH_PAGES: readonly PageEntry[] = [
  ...CONSOLE_SECTIONS.flatMap((section) =>
    section.tabs.flatMap((tab) => {
      const page = sidebarPage(section, tab);
      return page.key === 'campaigns:campaigns' ? [page, NEW_CAMPAIGN, ARCHIVED_CAMPAIGNS] : [page];
    }),
  ),
  CUSTOMER_HISTORY,
];

/** Each page with what it is known by, worked out once. */
const PAGE_TEXTS = SEARCH_PAGES.map((page) => ({ page, text: haystack([page.title, page.detail ?? '', ...page.keywords]) }));

export function searchPages(): readonly PageEntry[] {
  return SEARCH_PAGES;
}

export function pageResults(tokens: readonly string[], gate: GateInput): SearchResult[] {
  return PAGE_TEXTS.filter(({ page, text }) => passesGate(page.gate, gate) && matchesAll(tokens, text)).map(({ page }) => ({
    key: `page:${page.key}`,
    group: 'pages' as const,
    title: page.title,
    ...(page.detail ? { detail: page.detail } : {}),
    kind: 'Page',
    target: { type: 'path' as const, to: page.to },
  }));
}

/* ── Settings ────────────────────────────────────────────────────────────── */

/** One named setting on a Settings page, found by its own words and shown by its own label. */
export interface NamedSetting {
  label: string;
  keywords: readonly string[];
}

export interface SettingsSearchTerms {
  /** Words that find the page as a whole. */
  keywords: readonly string[];
  /** Settings on the page, each only one the page really has. */
  settings: readonly NamedSetting[];
}

/**
 * The words that find each Settings hub page, by `SETTINGS_ENTRIES` id. Every entry needs a row
 * (`consoleSearch.test.ts`). Each named setting is one its page shows; a word for something the
 * page does not have would send people to the wrong place. Sign-out is the profile menu's, not
 * the Profile page's, so it is not here.
 */
export const SETTINGS_SEARCH: Record<string, SettingsSearchTerms> = {
  profile: {
    keywords: ['profile', 'my name', 'my email', 'appearance'],
    settings: [{ label: 'Theme', keywords: ['theme', 'dark mode', 'light mode', 'appearance', 'colour', 'color'] }],
  },
  notifications: {
    // Only the emails the page lists, each sent as it happens: no digest words.
    keywords: ['notification', 'email', 'unsubscribe', 'alert'],
    settings: [],
  },
  softphone: {
    keywords: ['soft phone', 'softphone', 'manual calls'],
    settings: [
      {
        label: 'Default caller ID for soft-phone calls',
        keywords: ['default caller id', 'caller id', 'caller', 'cli', 'from number', 'outgoing number'],
      },
      { label: 'Record soft-phone calls', keywords: ['record', 'recording'] },
      { label: 'Summary profile for soft-phone calls', keywords: ['summary profile', 'call summary'] },
      { label: 'Outcomes for soft-phone calls', keywords: ['outcome', 'disposition'] },
      { label: 'Call details fields', keywords: ['call details', 'custom fields', 'fields'] },
    ],
  },
  calls: {
    // Not "log": "call log" is a campaign's page, and must find only that.
    keywords: ['calls', 'call settings', 'campaign required', 'require campaign', 'untagged calls', 'no campaign'],
    settings: [
      {
        label: 'Every call must belong to a campaign',
        keywords: ['every call', 'must belong', 'belong to a campaign', 'require a campaign', 'filed under'],
      },
      {
        label: 'Calling hours for calls with no campaign',
        keywords: ['calling hours', 'hours', 'calling window', 'calling days', 'time zone', 'when to call'],
      },
    ],
  },
  inbound: {
    keywords: ['inbound', 'routing', 'route', 'incoming calls', 'ivr'],
    settings: [
      { label: 'Opening hours and holidays', keywords: ['hours', 'opening hours', 'business hours', 'holiday', 'closed', 'time zone'] },
      { label: 'What callers hear', keywords: ['greeting', 'hold music', 'recording notice', 'message', 'audio', 'ivr'] },
      { label: 'Who answers inbound calls', keywords: ['sticky', 'their agent', 'agent first', 'ring'] },
      { label: 'Numbers that ring your agents', keywords: ['numbers', 'phone number'] },
      { label: 'When nobody answers', keywords: ['unanswered', 'missed', 'call back', 'callback'] },
      { label: 'Waiting and limits', keywords: ['queue', 'wait', 'longest wait'] },
      { label: 'Campaign for unknown callers', keywords: ['unknown callers', 'unknown caller', 'catch-all', 'not on any list'] },
    ],
  },
  'call-summaries': {
    keywords: ['call summaries', 'summary', 'summaries', 'analysis', 'ai', 'what we capture'],
    settings: [],
  },
  listening: {
    keywords: ['listening', 'listen', 'listen in', 'live call listening', 'monitoring', 'monitor'],
    settings: [{ label: 'Calls that are not recorded', keywords: ['unrecorded', 'unrecorded calls', 'not recorded'] }],
  },
  'talking-style': {
    keywords: ['talking style', 'coaching', 'calls read', 'daily limit', 'analysed calls'],
    settings: [
      { label: 'Calls read per day', keywords: ['limit', 'daily limit', 'cap', 'used today'] },
      { label: 'Campaigns analysed this week', keywords: ['recorded', 'analysed', 'coverage'] },
    ],
  },
  integrations: {
    keywords: ['integrations', 'integration', 'magickvoice', 'connect', 'api key', 'whatsapp', 'automations'],
    settings: [
      { label: 'MagickVoice integration key', keywords: ['key', 'api key', 'replace key', 'rotate', 'disconnect'] },
      { label: 'MagickVoice signing secret', keywords: ['webhook', 'signing secret', 'delivery updates', 'receiver address'] },
    ],
  },
  'campaign-templates': {
    keywords: [
      'campaign templates', 'template', 'templates', 'default settings', 'campaign defaults',
      // The words the feature was asked for in (L21): its outcomes and hours are what a template sets.
      'default outcomes', 'default dispositions', 'outcome defaults', 'default calling hours', 'calling hours defaults',
    ],
    settings: [
      { label: 'Default template for new campaigns', keywords: ['default template', 'new campaign default'] },
      { label: 'Apply a template to draft campaigns', keywords: ['apply template', 'drafts'] },
    ],
  },
  'organisation-campaign-templates': {
    keywords: [
      'organisation templates', 'campaign templates', 'template', 'templates', 'default settings',
      'default outcomes', 'default dispositions', 'outcome defaults', 'default calling hours', 'calling hours defaults',
    ],
    settings: [{ label: 'Default organisation template', keywords: ['default template', 'organisation default'] }],
  },
  team: {
    keywords: ['team', 'member', 'members', 'invite', 'invitation', 'role', 'roles', 'people', 'user', 'users', 'access'],
    settings: [],
  },
  accounts: {
    keywords: ['account', 'accounts', 'new account', 'create account'],
    settings: [],
  },
  'phone-numbers': {
    keywords: ['phone numbers', 'numbers', 'caller ids', 'caller id', 'did', 'dids', 'cli'],
    settings: [
      { label: 'Which accounts use each number', keywords: ['dedicated', 'shared', 'all accounts', 'only these accounts', 'number access'] },
      { label: 'Default number for each account', keywords: ['default number', 'account default', 'default caller id'] },
    ],
  },
};

export interface SettingsMatch {
  entry: SettingsEntry;
  /** The page's label, or the named setting that matched. */
  title: string;
  detail: string;
}

/** What a Settings page is known by: the page, and each of its named settings. */
interface SettingsText {
  group: string;
  page: string;
  settings: readonly { setting: NamedSetting; text: string }[];
}

function settingsText(entry: SettingsEntry): SettingsText {
  const group = settingsGroupTitle(entry.scope, {});
  const terms = SETTINGS_SEARCH[entry.id] ?? { keywords: [], settings: [] };
  return {
    group,
    page: haystack([entry.label, group, ...terms.keywords]),
    settings: terms.settings.map((setting) => ({ setting, text: haystack([setting.label, entry.label, ...setting.keywords]) })),
  };
}

/** The hub's entries' texts, worked out once. */
const SETTINGS_TEXTS = new Map(SETTINGS_ENTRIES.map((entry) => [entry, settingsText(entry)]));

/**
 * How a Settings page matches the query, or null. The page itself first (its label, its group's
 * title and its words); failing that its first named setting whose words, with the page's label,
 * hold every word of the query, so "soft phone caller" finds the default caller ID.
 */
export function matchSettingsEntry(entry: SettingsEntry, tokens: readonly string[]): SettingsMatch | null {
  const { group, page, settings } = SETTINGS_TEXTS.get(entry) ?? settingsText(entry);
  if (matchesAll(tokens, page)) return { entry, title: entry.label, detail: `Settings › ${group}` };
  const named = settings.find(({ text }) => matchesAll(tokens, text));
  return named ? { entry, title: named.setting.label, detail: `Settings › ${group} › ${entry.label}` } : null;
}

/** The hub's sub-nav filter: does this entry stay? */
export function settingsEntryMatches(entry: SettingsEntry, query: string): boolean {
  return matchSettingsEntry(entry, searchTokens(query)) !== null;
}

export function settingsResults(tokens: readonly string[], gate: GateInput): SearchResult[] {
  return SETTINGS_ENTRIES.filter((entry) => passesGate(entry.gate, gate)).flatMap((entry) => {
    const match = matchSettingsEntry(entry, tokens);
    if (!match) return [];
    return [
      {
        key: `setting:${entry.id}`,
        group: 'settings' as const,
        title: match.title,
        detail: match.detail,
        kind: 'Setting',
        target: { type: 'path' as const, to: entry.path },
      },
    ];
  });
}

/* ── Campaigns ───────────────────────────────────────────────────────────── */

export interface SearchCampaign {
  id: string;
  name: string;
}

/** A section of a campaign's Settings page, linked as `…/settings#<id>`. */
export interface CampaignSettingsSection {
  id: string;
  label: string;
  keywords: string[];
}


/**
 * Whether the reader may open a campaign screen: under the dialer, gated as the tab bar gates it
 * (`canOpenCampaignScreen`: its permission and its flag). The campaign list's own gate comes on
 * top: no campaign is offered without it.
 */
function canOpenScreen(id: CampaignTabId, gate: GateInput): boolean {
  return dialerOn(gate) && canOpenCampaignScreen(id, gate.role, gate.isFlagEnabled);
}

/**
 * The words that find each campaign screen, beside its label. Every screen needs a row
 * (`consoleSearch.test.ts`). Old names stay: Call log was "Call attempts", and History was
 * called Activity.
 */
export const CAMPAIGN_TAB_KEYWORDS: Record<CampaignTabId, readonly string[]> = {
  overview: ['overview', 'insights', 'headline', 'needs attention'],
  calls: ['calls', 'outcomes', 'dispositions', 'trends'],
  agents: ['agents', 'floor', 'staffing', 'assigned'],
  callbacks: ['callbacks', 'callback', 'overdue', 'promised'],
  health: ['health', 'abandonment', 'stalls', 'carrier failures'],
  contacts: ['contacts', 'roster', 'contact list'],
  attempts: ['call log', 'call attempts', 'attempts', 'dials', 'dialler calls', 'inbound calls', 'missed calls', 'to follow up'],
  automations: ['automations', 'automation runs', 'whatsapp', 'messages sent', 'magickvoice'],
  manual: ['soft phone calls', 'softphone calls', 'manual calls'],
  live: ['live calls', 'in progress', 'listen', 'listen in', 'monitor'],
  activity: ['activity', 'history', 'audit', 'audit trail', 'who did what', 'changes'],
  settings: ['settings', 'configure', 'set up'],
};

/** Each campaign screen with what it is known by, worked out once. */
const CAMPAIGN_SCREENS = CAMPAIGN_TABS.map((tab) => ({ item: tab, text: haystack([tab.label, ...CAMPAIGN_TAB_KEYWORDS[tab.id]]) }));

const MAX_CAMPAIGNS = 5;
const MAX_CAMPAIGN_PAGES = 6;
const MAX_CAMPAIGN_SECTIONS = 6;

const CAMPAIGN_NAMES = new WeakMap<readonly SearchCampaign[], readonly string[]>();

/** The campaigns' names as matched, worked out once per list (a list read again is a new array). */
function campaignNames(campaigns: readonly SearchCampaign[]): readonly string[] {
  let names = CAMPAIGN_NAMES.get(campaigns);
  if (!names) {
    names = campaigns.map((c) => normalise(c.name));
    CAMPAIGN_NAMES.set(campaigns, names);
  }
  return names;
}

/** Campaigns whose name holds every word of the query, each with "<name> › Settings" when allowed. */
export function campaignResults(
  campaigns: readonly SearchCampaign[],
  tokens: readonly string[],
  withSettings: boolean,
): SearchResult[] {
  if (tokens.length === 0) return [];
  const names = campaignNames(campaigns);
  return campaigns
    .filter((_, i) => matchesAll(tokens, names[i]!))
    .slice(0, MAX_CAMPAIGNS)
    .flatMap((c) => {
      const open: SearchResult = {
        key: `campaign:${c.id}`,
        group: 'campaigns',
        title: c.name,
        kind: 'Campaign',
        target: { type: 'path', to: `/agency/campaigns/${c.id}` },
      };
      if (!withSettings) return [open];
      const settings: SearchResult = {
        key: `campaign:${c.id}:settings`,
        group: 'campaigns',
        title: `${c.name} › Settings`,
        kind: 'Campaign',
        target: { type: 'path', to: `/agency/campaigns/${c.id}/settings` },
      };
      return [open, settings];
    });
}

/**
 * Each item (a campaign screen, a settings section) in each campaign the query names: every word
 * must be in the campaign's name or the item's words, and at least one in the item's, so "call
 * log" lists the newest campaigns' Call log and "diwali call log" Diwali renewals' alone. In item
 * order, then campaign order, at most `max`.
 */
function inEachCampaign<T>(
  campaigns: readonly SearchCampaign[],
  tokens: readonly string[],
  items: readonly { item: T; text: string }[],
  max: number,
  result: (item: T, campaign: SearchCampaign) => SearchResult,
): SearchResult[] {
  if (tokens.length === 0) return [];
  const names = campaignNames(campaigns);
  const results: SearchResult[] = [];
  for (const { item, text } of items) {
    if (!tokens.some((t) => text.includes(t))) continue;
    for (const [i, campaign] of campaigns.entries()) {
      if (!tokens.every((t) => text.includes(t) || names[i]!.includes(t))) continue;
      results.push(result(item, campaign));
      if (results.length >= max) return results;
    }
  }
  return results;
}

/**
 * Before anything is typed, the campaigns this reader opened most recently
 * (`utils/recentCampaigns.ts`), newest first. Once the account's list is read, under the names it
 * has now, and without one it no longer has (deleted); until then, as remembered.
 */
export function recentCampaignResults(
  recent: readonly SearchCampaign[],
  campaigns: readonly SearchCampaign[] | null,
): SearchResult[] {
  const current = campaigns ? new Map(campaigns.map((c) => [c.id, c.name])) : null;
  return recent.flatMap((c) => {
    const name = current ? current.get(c.id) : c.name;
    if (name === undefined) return [];
    return [
      {
        key: `recent:${c.id}`,
        group: 'recent-campaigns' as const,
        title: name,
        kind: 'Campaign',
        target: { type: 'path' as const, to: `/agency/campaigns/${c.id}` },
      },
    ];
  }).slice(0, MAX_CAMPAIGNS);
}

/**
 * A campaign's own page ("Diwali renewals › Call log") in each campaign the query names
 * ({@link inEachCampaign}): "diwali history" finds Diwali renewals' History. Only the screens
 * the reader may open (`gate`, each as its tab), in tab order.
 */
export function campaignPageResults(
  campaigns: readonly SearchCampaign[],
  query: string,
  gate: GateInput,
): SearchResult[] {
  const screens = CAMPAIGN_SCREENS.filter(({ item }) => canOpenScreen(item.id, gate));
  return inEachCampaign(campaigns, searchTokens(query), screens, MAX_CAMPAIGN_PAGES, (tab, c) => ({
    // The Settings tab's key is the campaign row's own "› Settings", so the two never both show.
    key: tab.id === 'settings' ? `campaign:${c.id}:settings` : `campaign-page:${c.id}:${tab.id}`,
    group: 'campaign-pages',
    title: `${c.name} › ${tab.label}`,
    kind: 'Campaign',
    target: { type: 'path', to: tab.path(c.id) },
  }));
}

/**
 * A campaign settings section in each campaign the query names ({@link inEachCampaign}), so
 * "caller" lists Caller IDs in the newest campaigns and "diwali caller" in Diwali renewals alone.
 */
export function campaignSettingsResults(
  campaigns: readonly SearchCampaign[],
  sections: readonly CampaignSettingsSection[],
  query: string,
): SearchResult[] {
  const items = sections.map((section) => ({ item: section, text: haystack([section.label, ...section.keywords]) }));
  return inEachCampaign(campaigns, searchTokens(query), items, MAX_CAMPAIGN_SECTIONS, (section, c) => ({
    key: `campaign-section:${c.id}:${section.id}`,
    group: 'campaign-settings',
    title: section.label,
    detail: `${c.name} › Settings`,
    kind: 'Campaign',
    target: { type: 'path', to: `/agency/campaigns/${c.id}/settings#${section.id}` },
  }));
}

/* ── A phone number ──────────────────────────────────────────────────────── */

/** Only phone characters, with at least three digits: what someone typing a number types. */
const PHONE_LIKE = /^[+\d\s().-]+$/;

export function looksLikePhoneNumber(query: string): boolean {
  const text = query.trim();
  return PHONE_LIKE.test(text) && (text.match(/\d/g)?.length ?? 0) >= 3;
}

export type NumberQuery =
  | { kind: 'none' }
  | { kind: 'number'; result: SearchResult }
  /** Looks like a number the shared rule refuses: its words, so people know what to fix. */
  | { kind: 'refused'; message: string };

/**
 * The query read as a phone number by the search box's own rule (`parseSearchNumber`, CH5), in
 * the country the box starts on (the platform default). Another country's number is typed with
 * its `+` code.
 */
export function numberQuery(query: string, defaultCallingCode: string): NumberQuery {
  if (!looksLikePhoneNumber(query)) return { kind: 'none' };
  const country = resolveSearchCountry(null, defaultCallingCode);
  const parsed = parseSearchNumber(query, country);
  if (!parsed.ok) return { kind: 'refused', message: parsed.message };
  return {
    kind: 'number',
    result: {
      key: 'number',
      group: 'number',
      title: `Calls to ${parsed.formatted}`,
      detail: 'Customer history, across campaigns',
      kind: 'Number',
      target: { type: 'number', raw: query.trim(), countryIso: country.iso, formatted: parsed.formatted },
    },
  };
}

/* ── Everything ──────────────────────────────────────────────────────────── */

export interface SearchInput {
  query: string;
  gate: GateInput;
  /** The active account: the number search and the campaign list both carry its header. */
  accountId: string | null;
  defaultCallingCode: string;
  /** The account's campaigns, or null while unread (or not readable). */
  campaigns: readonly SearchCampaign[] | null;
  /** The campaigns this reader opened most recently, newest first: listed while nothing is typed. */
  recentCampaigns?: readonly SearchCampaign[];
}

export interface SearchAnswer {
  groups: SearchGroup[];
  /**
   * The refusal for a number-like query, shown above the results and never selectable. Null
   * when anything else matched: "2026" may be a campaign's name rather than half a number.
   */
  numberNote: string | null;
}

/**
 * The campaign Settings sections search may link to: the ones every campaign's page has for
 * this reader (`campaignSettingsSectionsFor`). Agents is every campaign's (its break limits); How
 * to dial only with `agency_predictive_enabled` on.
 */
export function searchableCampaignSections(gate: GateInput): CampaignSettingsSection[] {
  return campaignSettingsSectionsFor({
    canSupervise: hasPermission(gate.role, 'agency.supervise'),
    predictive: gate.isFlagEnabled(PREDICTIVE_FLAG),
  });
}

/** Whether this reader may search numbers here (the old "Search a number" button's rule). */
export function canSearchNumbers(gate: GateInput, accountId: string | null): boolean {
  return accountId !== null && passesGate(NUMBER_SEARCH_GATE, gate);
}

/** Whether this reader's campaign list may be read for search. */
export function canSearchCampaigns(gate: GateInput, accountId: string | null): boolean {
  return accountId !== null && passesGate(CAMPAIGNS_GATE, gate);
}

export function searchConsole(input: SearchInput): SearchAnswer {
  const tokens = searchTokens(input.query);
  const groups: SearchGroup[] = [];
  let numberNote: string | null = null;

  if (canSearchNumbers(input.gate, input.accountId)) {
    const number = numberQuery(input.query, input.defaultCallingCode);
    if (number.kind === 'number') groups.push(group('number', [number.result]));
    if (number.kind === 'refused') numberNote = number.message;
  }

  groups.push(group('pages', pageResults(tokens, input.gate)));
  if (tokens.length === 0 && input.recentCampaigns && canSearchCampaigns(input.gate, input.accountId)) {
    groups.push(group('recent-campaigns', recentCampaignResults(input.recentCampaigns, input.campaigns)));
  }
  groups.push(group('settings', settingsResults(tokens, input.gate)));

  if (input.campaigns && canSearchCampaigns(input.gate, input.accountId)) {
    const withSettings = canOpenScreen('settings', input.gate);
    const campaigns = campaignResults(input.campaigns, tokens, withSettings);
    const shown = new Set(campaigns.map((r) => r.key));
    groups.push(group('campaigns', campaigns));
    groups.push(group('campaign-pages', campaignPageResults(input.campaigns, input.query, input.gate).filter((r) => !shown.has(r.key))));
    if (withSettings) {
      const sections = searchableCampaignSections(input.gate);
      groups.push(group('campaign-settings', campaignSettingsResults(input.campaigns, sections, input.query)));
    }
  }

  const found = groups.filter((g) => g.results.length > 0);
  const others = found.some((g) => g.id !== 'number');
  return { groups: found, numberNote: others ? null : numberNote };
}

function group(id: SearchGroupId, results: SearchResult[]): SearchGroup {
  return { id, title: SEARCH_GROUP_TITLES[id], results };
}

/* ── The search field's words ────────────────────────────────────────────── */

/** What the top bar's field and the dialog's input say: only what this reader can search. */
export function searchPlaceholder(numbers: boolean, campaigns: boolean): string {
  if (numbers && campaigns) return 'Search pages, campaigns, settings or a number';
  if (numbers) return 'Search pages, settings or a number';
  if (campaigns) return 'Search pages, campaigns or settings';
  return 'Search pages and settings';
}

/** The shortcut as the reader's keyboard labels it. */
export function searchShortcutLabel(platform: string): string {
  return /Mac|iPhone|iPad/.test(platform) ? '⌘K' : 'Ctrl K';
}
