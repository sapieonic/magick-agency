import type { AgencyStallCode } from '../../types/agency-campaign';
import type { AgencyInboundMissedCountResponse } from '../../types/inbound';
import type { AgencyGroupPage } from '../../types/agency-stats';
import {
  AGENCY_HOME_CAMPAIGN_CAP,
  type AgencyAttentionAllocation,
  type AgencyAttentionRangeFigures,
  type AgencyAttentionSettings,
  type AgencyAttentionStaffing,
  type AgencyHomeActiveStatus,
  type AgencyHomeCampaignStats,
  type AgencyHomeStatusChange,
} from '@magick-agency/contracts/api/agency/home';
import { stallCopy, stallLabel } from '../agencyHealthStrip';
import { campaignTabHref, type CampaignTabId } from '../agencyCampaignTabs';
import { plural } from '../format/number';
import { badgeText } from '../badgeText';
import { abandonmentTone } from './abandonmentCeiling';
import { abandonmentRate, rateText, successRate, type InsightsRate } from './insights/rates';
import { attentionFrom, type AttentionRangeWords, type CampaignAttentionFacts } from './insights/overview';
import type { FloorLiveCall } from './liveFloorAgents';

/**
 * The Home page's rules (decision B28, Home): what needs a supervisor now, the floor of each
 * live campaign, and today's totals. Pure, so every rule is tested where it is made, and the
 * page and the sidebar badge count the same list.
 *
 * ── Conditions, not notifications ──────────────────────────────────────────
 * Every item is derived from the latest reads. Nothing is stored and nothing is read or
 * unread: an item is there while its condition holds and gone on the next refresh after it
 * is fixed.
 *
 * ── The Overview's rules, not a copy (B28a) ────────────────────────────────
 * Beside each campaign's stall (the health strip's top diagnosis, which the Overview leaves to
 * the strip above its tabs), every row is one of the campaign Overview's "Needs your
 * attention" rules (`attentionFrom` in `insights/overview.ts`), run over the board's figures,
 * which the server reads from the Overview's own reads. Its range figures (carrier failures,
 * recordings) are today's in the campaign's zone, and their rows open the Health tab on
 * "Today", so Home never disagrees with the page it links to.
 *
 * ── Wording ────────────────────────────────────────────────────────────────
 * Every sentence is one the console already says somewhere: the stall labels and headlines
 * are the health strip's (`agencyHealthStrip`), the rest the campaign Overview's, the
 * missed-calls line the Missed list's subtitle.
 */

/** At most this many active campaigns are on Home's board (the server applies it). */
export const HOME_CAMPAIGN_CAP = AGENCY_HOME_CAMPAIGN_CAP;

export type HomeTone = 'danger' | 'warning' | 'info';

/**
 * Where a row stands in Needs you now (decision LF9), most urgent first: an agent asking for help
 * (a customer is on the line; Phase 3, from the floor read: `helpItems` in `liveFloorAgents.ts`,
 * LF28), then what has stopped a campaign dialling
 * (an automatic pause, a compliance or carrier stop: a stall in the danger tone), a working agent
 * whose screen has been disconnected past the alert's 20 s (BE-11, from the floor read:
 * `disconnectedItems`), a break run over
 * the floor's limit (Phase 2, from the floor read: `breakOverrunItems` in `liveFloorAgents.ts`),
 * late callbacks, then any other danger, the warnings and last the information rows. The badge
 * does not read it: it counts tones, not places.
 */
export const HOME_RANKS = ['help', 'stop', 'disconnected', 'break-overrun', 'late-callbacks', 'danger', 'warning', 'info'] as const;
type HomeRank = (typeof HOME_RANKS)[number];
const RANK_ORDER: Record<HomeRank, number> = Object.fromEntries(HOME_RANKS.map((rank, i) => [rank, i])) as Record<HomeRank, number>;

/** A row's rank from its kind and tone ({@link HOME_RANKS}). */
export function homeRank(item: Pick<HomeAttentionItem, 'kind' | 'tone'>): HomeRank {
  if (item.kind.startsWith(HELP_KIND_PREFIX)) return 'help';
  if (item.kind.startsWith('stall:') && item.tone === 'danger') return 'stop';
  if (item.kind === 'callbacks-overdue') return 'late-callbacks';
  if (item.kind.startsWith('break-overrun')) return 'break-overrun';
  if (item.kind.startsWith(DISCONNECTED_KIND_PREFIX)) return 'disconnected';
  return item.tone;
}

/** A Need help row's kind: `help@<raised_at>`, so a new request is a new row (LF28). */
export const HELP_KIND_PREFIX = 'help@';

/**
 * A dropped agent's row's kind (BE-11, `disconnectedItems` in `liveFloorAgents.ts`):
 * `disconnected@<since>`, so a second drop is a new row.
 */
export const DISCONNECTED_KIND_PREFIX = 'disconnected@';

/**
 * The agent a row is about (Need help, a break over its limit): the session a message goes to
 * (Talk to agent and Send reminder, LF5, `POST /sessions/:id/messages`) and, for Need help on a
 * call, the call Listen starts on.
 */
export interface HomeAgentRef {
  sessionId: string;
  name: string;
  /** Send reminder's prefilled words; absent on a row offering Talk. */
  reminder?: string;
  /** The call in progress, as the card's Listen starts it; null when there is none. */
  call?: FloorLiveCall | null;
}

/** One campaign a grouped row reviews (the default calling hours): its name and where to fix it. */
export interface HomeReviewCampaign {
  id: string;
  name: string;
  to: string;
}

export interface HomeAttentionItem {
  /** Stable across refreshes: the condition and the campaign it is about. */
  id: string;
  tone: HomeTone;
  /** The campaign it is about, or null (missed calls are the account's). */
  campaign: { id: string; name: string } | null;
  title: string;
  /** One line of reason. */
  detail: string;
  /** When it started, where the payload says (an automatic pause's instant). */
  at: string | null;
  /** The button's words. */
  action: string;
  /** Where the fix is. */
  to: string;
  /** Its campaign's figures are the last good read's: this read could not refresh them. */
  stale: boolean;
  /**
   * What a "Got it" holds against (`homeAcks.ts`): the condition's kind (the stall's code, with
   * the pause's instant for an automatic pause, so a new pause is a new kind; or the Overview
   * rule's id) and how much of it there is, where it counts something.
   */
  kind: string;
  count: number | null;
  /**
   * How much the count must grow past the acknowledged one to bring the row back (`homeAcks.ts`);
   * 1 when absent, so any growth does. A break over the limit counts the seconds it has run and
   * says 900: a "Got it" holds for 15 more minutes of the break (LF10).
   */
  worseBy?: number;
  /**
   * Whether "Got it" is offered. Not on a count that cannot grow (missed calls past 99, where
   * the server stops counting): "until it gets worse" could never bring it back.
   */
  ackable: boolean;
  /**
   * The campaigns a grouped row stands for, each with its fix (`groupCallingHours` in
   * `liveFloor.ts`): the row's action opens this list instead of following `to`.
   */
  review?: HomeReviewCampaign[];
  /**
   * The rows a grouped row stands for, one per campaign (`groupCallingHours` in `liveFloor.ts`).
   * A "Got it" on the grouped row puts each aside under its own id, so it holds per campaign
   * whatever the campaign filter was, and the group shows only the campaigns not put aside.
   */
  parts?: HomeAttentionItem[];
  /**
   * The agent the row is about (Need help, a break over its limit): Live floor offers Listen, Talk
   * to agent or Send reminder from it while floor assist is on (LF5, LF29).
   */
  agent?: HomeAgentRef;
  /**
   * On a campaign's late-callbacks row, the overdue callbacks whose owner is away (the board's
   * `callbacks_overdue_absent_owner`): Live floor offers "Give to free agents" for them on a
   * `strict` or `preferred` campaign while contact assignment is on (LF7, LF30). The preview's
   * own count can differ (it reads presence, not the board's 15-minute absence, LF21). Present
   * (true) only when there are some.
   */
  handOff?: true;
}

/** The campaign a read is about: what the board says of it. */
export interface HomeCampaignRef {
  id: string;
  name: string;
  status: AgencyHomeActiveStatus;
}

/** One active campaign and what Home has read for it. Each part null until known. */
export interface HomeCampaignRead {
  campaign: HomeCampaignRef;
  /** Null until its stats answer (or when that read failed and nothing was read before). */
  stats: AgencyHomeCampaignStats | null;
  /** Assigned agents and how many are on the floor. */
  staffing: AgencyAttentionStaffing | null;
  /** The allocation's overdue callbacks and contacts held by away agents. */
  allocation: AgencyAttentionAllocation | null;
  /** Today's carrier failures and recording, in the campaign's zone. */
  today: AgencyAttentionRangeFigures | null;
  settings: AgencyAttentionSettings | null;
  /** For a paused or stopping campaign, when and by whom (the board's `status_changed`); null while running. */
  statusChanged?: AgencyHomeStatusChange | null;
  /**
   * Whether any part is the last good read's because this one failed for it: the page marks the
   * campaign's rows so a number it could not refresh is not read as fresh.
   */
  stale: boolean;
}

export interface HomeMissed {
  /** `useMissedCallsAccess().available`. */
  available: boolean;
  count: AgencyInboundMissedCountResponse | null;
}

/**
 * Per stall code: how urgent it reads and the one place that fixes it. The automatic pauses
 * and the faults that stop every call are danger; nobody free and failing calls are warnings;
 * waiting for calling hours or a scheduled retry is information (nothing is wrong, nothing is
 * dialling). The tab is where the evidence and the fix are: the floor for staffing, Health for
 * the guardrail, the carrier, caller IDs, the DNC check and the lines, Overview otherwise.
 */
const STALL_ROUTE: Record<AgencyStallCode, { tone: HomeTone; tab: CampaignTabId; action: string }> = {
  // The account hold (docs/tenant-access.md TA7): resumed by hand once access is restored.
  auto_paused_account_on_hold: { tone: 'danger', tab: 'health', action: 'Review and resume' },
  auto_paused_abandonment: { tone: 'danger', tab: 'health', action: 'Review and resume' },
  auto_paused_carrier: { tone: 'danger', tab: 'health', action: 'Review and resume' },
  no_dialable_caller_ids: { tone: 'danger', tab: 'health', action: 'Check caller IDs' },
  no_carrier_capacity: { tone: 'danger', tab: 'health', action: 'Open Health' },
  dnc_unavailable: { tone: 'danger', tab: 'health', action: 'Open Health' },
  // The health strip's own link for this one.
  no_agents_available: { tone: 'warning', tab: 'agents', action: 'Open the floor' },
  caller_ids_waiting: { tone: 'warning', tab: 'health', action: 'Open Health' },
  concurrency_saturated: { tone: 'warning', tab: 'health', action: 'Open Health' },
  elevated_failure_rate: { tone: 'warning', tab: 'health', action: 'Open Health' },
  outside_calling_hours: { tone: 'info', tab: 'overview', action: 'Open campaign' },
  list_exhausted_retries_pending: { tone: 'info', tab: 'overview', action: 'Open campaign' },
  // It dials (1:1), so nothing is wrong enough for a warning (docs/predictive.md PD10).
  predictive_one_to_one: { tone: 'info', tab: 'health', action: 'Open Health' },
};

/**
 * The guardrail's rolling 24-hour rate from `/stats`, with the Insights sample floor (IN5, 25
 * answered calls): under it the rate is withheld, so a campaign three calls in never reads as
 * "close to the ceiling".
 */
export function statsAbandonmentRate(stats: AgencyHomeCampaignStats): InsightsRate {
  // Optional on the console's type: a payload without them has no rate to show.
  if (stats.abandoned_24h === undefined || stats.answered_24h === undefined) return { kind: 'none' };
  return abandonmentRate({ abandoned: stats.abandoned_24h, answered: stats.answered_24h });
}

/**
 * Whether abandonment needs attention: at or above the abandonment meter's warning band, which
 * starts at 80% of the ceiling (`abandonmentTone`: `warn` from 80% up to the ceiling, `bad`
 * above it). Null when it does not, or there are too few answered calls to say.
 */
export function abandonmentAttention(stats: AgencyHomeCampaignStats): 'near' | 'over' | null {
  const rate = statsAbandonmentRate(stats);
  if (rate.kind !== 'value' || stats.abandonment_ceiling_pct === undefined) return null;
  const tone = abandonmentTone(rate.pct, stats.abandonment_ceiling_pct);
  return tone === 'bad' ? 'over' : tone === 'warn' ? 'near' : null;
}

/** How Home names its range figures: today, in the campaign's own zone. */
export const HOME_TODAY_WORDS: AttentionRangeWords = { sentence: 'Today, in the campaign’s time zone.', phrase: 'today' };

/** The Overview's rule ids whose figures are counted over a range: their rows open the tab on Today. */
const RANGE_RULES: ReadonlySet<string> = new Set(['carrier-failures', 'recordings-missing']);

/** Home's button words for the tab an Overview rule names. */
const OPEN_TAB: Record<CampaignTabId, string> = {
  overview: 'Open campaign',
  calls: 'Open calls',
  agents: 'Open the floor',
  callbacks: 'Open callbacks',
  health: 'Open Health',
  contacts: 'Open contacts',
  attempts: 'Open call attempts',
  automations: 'Open automations',
  manual: 'Open manual calls',
  live: 'Open live calls',
  activity: 'Open activity',
  settings: 'Open settings',
};

/** The facts the Overview's rules read, from a campaign's board read. */
export function homeAttentionFacts(read: HomeCampaignRead): CampaignAttentionFacts | null {
  if (!read.settings) return null;
  const { stats } = read;
  const pair = stats && stats.abandoned_24h !== undefined && stats.answered_24h !== undefined
    && typeof stats.abandonment_ceiling_pct === 'number'
    ? { rolling_24h: { abandoned: stats.abandoned_24h, answered: stats.answered_24h }, ceiling_pct: stats.abandonment_ceiling_pct }
    : null;
  return {
    status: read.campaign.status,
    settings: read.settings,
    allocation: read.allocation,
    staffing: read.staffing,
    abandonment: pair,
    range: read.today,
  };
}

/**
 * Every condition Home shows, most urgent first ({@link HOME_RANKS}: what stopped a campaign
 * dialling, late callbacks, the other dangers, the warnings, then information), campaigns in their
 * Campaigns-page order within a rank. Per campaign:
 *
 *  - its stall: the top one, as the health strip shows it (one diagnosis, not five);
 *  - every row of the campaign Overview's "Needs your attention" ({@link attentionFrom}), with
 *    today for the range; abandonment is left out when the stall is the guardrail's own pause
 *    (that row already says it).
 *
 * And the account's open missed inbound calls, when the reader gets the Missed list (a warning:
 * someone should call them back; not counted by the Home badge, see {@link homeBadgeCount}).
 *
 * The page splits it ({@link homeNeeds}, {@link homeWaiting}); the badge counts
 * {@link homeBadgeCount}.
 *
 * `onHold` is whether the account is on hold now (`useTenantAccess().readOnly`): a campaign the hold
 * paused keeps its stall after a restore, and its row then says access is back (TA50).
 */
export function homeAttention(
  reads: readonly HomeCampaignRead[],
  missed: HomeMissed,
  formatInstant: (iso: string) => string,
  onHold: boolean,
): HomeAttentionItem[] {
  const items: HomeAttentionItem[] = [];

  for (const read of reads) {
    const { campaign, stats } = read;
    const about = { id: campaign.id, name: campaign.name };

    const stall = stats?.stall ?? null;
    const route = stall ? STALL_ROUTE[stall.code] : undefined;
    if (stall && route) {
      items.push({
        id: `stall:${campaign.id}`,
        tone: route.tone,
        campaign: about,
        title: stallLabel(stall.code, onHold),
        detail: stallCopy(stall, formatInstant, { onHold }).headline,
        at: 'paused_at' in stall ? stall.paused_at : null,
        action: route.action,
        to: campaignTabHref(route.tab, campaign.id),
        stale: read.stale,
        // An automatic pause is one occurrence: resumed and paused again, it is a new row to see.
        kind: 'paused_at' in stall ? `stall:${stall.code}@${stall.paused_at}` : `stall:${stall.code}`,
        count: null,
        ackable: true,
      });
    }

    const facts = homeAttentionFacts(read);
    if (!facts) continue;
    for (const rule of attentionFrom(facts, HOME_TODAY_WORDS).items) {
      if (rule.id === 'abandonment' && stall?.code === 'auto_paused_abandonment') continue;
      const absent = rule.id === 'callbacks-overdue' ? (read.allocation?.callbacks_overdue_absent_owner ?? 0) : 0;
      items.push({
        id: `${rule.id}:${campaign.id}`,
        tone: rule.tone,
        campaign: about,
        title: rule.title,
        detail: rule.body,
        at: null,
        action: OPEN_TAB[rule.tab],
        to: campaignTabHref(rule.tab, campaign.id, RANGE_RULES.has(rule.id) ? '?range=today' : ''),
        stale: read.stale,
        kind: rule.id,
        count: rule.count ?? null,
        ackable: true,
        ...(absent > 0 ? { handOff: true as const } : {}),
      });
    }
  }

  const open = missed.available ? missed.count : null;
  if (open && open.open > 0) {
    const many = open.open_capped || open.open > 99;
    items.push({
      id: 'missed',
      tone: 'warning',
      campaign: null,
      title: many
        ? 'More than 99 missed inbound calls to follow up'
        : `${plural(open.open, 'missed inbound call')} to follow up`,
      detail: 'Inbound calls in this account that reached nobody.',
      at: null,
      action: 'Open missed calls',
      to: '/agency/inbound/missed',
      stale: false,
      kind: 'missed',
      count: open.open,
      // Past 99 the count is capped and can no longer grow, so a "Got it" would hold all day.
      ackable: !many,
    });
  }

  return sortByRank(items);
}

/** The list in {@link HOME_RANKS} order ({@link homeRank}); stable, so campaigns keep their Campaigns-page order within a rank. */
export function sortByRank<T extends Pick<HomeAttentionItem, 'kind' | 'tone'>>(items: readonly T[]): T[] {
  return items
    .map((item, index) => ({ item, index, rank: RANK_ORDER[homeRank(item)] }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ item }) => item);
}

/** "Needs your attention": the dangers and the warnings. */
export function homeNeeds(items: readonly HomeAttentionItem[]): HomeAttentionItem[] {
  return items.filter((item) => item.tone !== 'info');
}

/**
 * "For your information": nothing is wrong. A campaign waiting for its calling hours or a scheduled
 * retry, today's carrier failures, recordings still landing, calling hours left at the default.
 */
export function homeWaiting(items: readonly HomeAttentionItem[]): HomeAttentionItem[] {
  return items.filter((item) => item.tone === 'info');
}

/**
 * What the sidebar's Home badge counts: the dangers and warnings. Never an information row (nothing
 * is wrong); never the missed calls, which the Inbound entry's own badge already counts (counting
 * them here too would show the same calls twice in the sidebar); and never a break over the limit
 * (LF10), a Need help request (LF28) or a dropped agent (BE-11), which come from the floor read on
 * Live floor alone (the shell's alerts banner says them on every other page): a badge
 * that counted those only while that page is open would change its number by page.
 */
export function homeBadgeCount(items: readonly Pick<HomeAttentionItem, 'kind' | 'tone'>[]): number {
  return items.filter((item) => {
    if (item.tone === 'info' || item.kind === 'missed') return false;
    const rank = homeRank(item);
    return rank !== 'break-overrun' && rank !== 'help' && rank !== 'disconnected';
  }).length;
}

/** What a screen reader hears beside the Home entry; `stale` when Home couldn't refresh it. */
export function attentionBadgeLabel(count: number | null, stale = false): string | null {
  const text = badgeText(count);
  if (!text) return null;
  const said = text === '99+'
    ? 'more than 99 need your attention'
    : count === 1 ? '1 needs your attention' : `${text} need your attention`;
  return stale ? `${said} (not up to date)` : said;
}

/** The phone's menu button's words for the Home badge: "3 things need you"; null at zero. */
export function menuAttentionLabel(count: number | null, stale = false): string | null {
  const text = badgeText(count);
  if (!text) return null;
  const said = text === '99+'
    ? 'more than 99 things need you'
    : count === 1 ? '1 thing needs you' : `${text} things need you`;
  return stale ? `${said} (not up to date)` : said;
}

// ── The floor ─────────────────────────────────────────────────────────────────

export interface HomeFloorRow {
  campaign: HomeCampaignRef;
  /** Null when the stats carried no per-state counts: the row then shows agents live alone. */
  onCall: number | null;
  available: number | null;
  wrapup: number | null;
  onBreak: number | null;
  agentsLive: number;
  /** The rolling 24-hour rate, or why there is none. */
  abandonment: { text: string; level: 'near' | 'over' | null };
  to: string;
  /** The figures are the last good read's: this read could not refresh them. */
  stale: boolean;
}

/**
 * The floor: one row per running campaign, and per paused or stopping one that still has
 * agents on it (they are on the floor whatever the campaign is doing). From the stats'
 * `agents_by_state`; `reserved` (a call being connected to them) counts as on a call.
 */
export function homeFloor(reads: readonly HomeCampaignRead[]): HomeFloorRow[] {
  return reads.flatMap(({ campaign, stats, stale }) => {
    if (!stats) return [];
    const agentsLive = stats.agents_live ?? 0;
    if (campaign.status !== 'running' && agentsLive <= 0) return [];
    const by = stats.agents_by_state;
    return [{
      campaign,
      onCall: by ? (by.on_call ?? 0) + (by.reserved ?? 0) : null,
      available: by ? (by.available ?? 0) : null,
      wrapup: by ? (by.wrapup ?? 0) : null,
      onBreak: by ? (by.break ?? 0) : null,
      agentsLive,
      abandonment: { text: rateText(statsAbandonmentRate(stats)), level: abandonmentAttention(stats) },
      to: campaignTabHref('agents', campaign.id),
      stale,
    }];
  });
}

// ── Today so far ──────────────────────────────────────────────────────────────

/**
 * How long until the viewer's next local midnight, when Today so far's day turns. At least 1 ms,
 * so a timer set on the boundary itself waits for the next one rather than firing at once.
 */
export function msToNextLocalMidnight(now: Date): number {
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return Math.max(1, next.getTime() - now.getTime());
}

/** The window "today so far" asks for: the viewer's local midnight up to now. */
export function todayWindow(now: Date): { from: string; to: string } {
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return { from: midnight.toISOString(), to: now.toISOString() };
}

export interface TodayTotals {
  dials: number;
  /** Connected calls (the grouped read's `connected`). */
  conversations: number;
  successes: number;
  talkSeconds: number;
  /** Campaigns that placed at least one dial today. */
  campaigns: number;
}

/**
 * The account's totals for today from one grouped read (one row per campaign that dialled).
 * Null when the server held rows back (`total_groups` past the rows served): a partial sum is
 * not a total, and this page does not print one.
 */
export function todayTotals(page: AgencyGroupPage): TodayTotals | null {
  if (page.total_groups > page.rows.length) return null;
  return page.rows.reduce<TodayTotals>((sum, row) => {
    const one = rowTotals(row);
    return {
      dials: sum.dials + one.dials,
      conversations: sum.conversations + one.conversations,
      successes: sum.successes + one.successes,
      talkSeconds: sum.talkSeconds + one.talkSeconds,
      campaigns: sum.campaigns + one.campaigns,
    };
  }, { ...NO_DIALS_TODAY });
}

/** One grouped row (one campaign that dialled today) as today's totals. */
function rowTotals(row: AgencyGroupPage['rows'][number]): TodayTotals {
  return { dials: row.attempts, conversations: row.connected, successes: row.successes, talkSeconds: row.talk_seconds, campaigns: 1 };
}

/**
 * Each campaign's own totals for today, from the same grouped read, keyed by campaign id (Live
 * floor's campaign filter). A campaign with no row placed no dial today. Null on the same rule as
 * {@link todayTotals}: rows held back make every figure partial.
 */
export function todayByCampaign(page: AgencyGroupPage): Record<string, TodayTotals> | null {
  if (page.total_groups > page.rows.length) return null;
  const out: Record<string, TodayTotals> = {};
  for (const row of page.rows) {
    const id = row.key.campaign_id;
    if (!id) continue;
    out[id] = rowTotals(row);
  }
  return out;
}

/** What a campaign that placed no dial today adds up to. */
export const NO_DIALS_TODAY: TodayTotals = { dials: 0, conversations: 0, successes: 0, talkSeconds: 0, campaigns: 0 };

/**
 * Today's success rate: successes over conversations, the grouped read's own definition
 * (`success_rate_pct` is successes over connected), under the Insights rate rules (no rate with
 * no conversations; "Not enough calls yet" under 25). The account's connect rate is not derived:
 * it divides by placed first dials, which the grouped rows do not carry, and a rate over every
 * dial would be a second, different number under the same name.
 */
export function todaySuccessRate(totals: Pick<TodayTotals, 'successes' | 'conversations'>): InsightsRate {
  return successRate(totals.successes, totals.conversations);
}

/**
 * The Successes tile's line: "Success rate 12.5% of conversations", in the Insights tab's words,
 * or why there is none yet. Null with no conversations at all.
 */
export function todaySuccessLine(totals: Pick<TodayTotals, 'successes' | 'conversations'>): string | null {
  const rate = todaySuccessRate(totals);
  if (rate.kind === 'none') return null;
  if (rate.kind === 'withheld') return 'Success rate: not enough calls yet';
  return `Success rate ${rateText(rate)} of conversations`;
}
