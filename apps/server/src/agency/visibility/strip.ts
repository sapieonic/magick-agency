/**
 * What agents can see (docs/decisions.md AV): the strips. Each takes what the server built for an
 * agent and an {@link AgentVisibilityPolicy} (`./policy.ts`, the one resolver) and returns what the
 * agent may be sent. **Hidden means not sent.** A LEAF: no I/O.
 *
 * Old app builds (AS18) require `phone_e164`, `context` and `prior_attempts` on the reserved
 * attempt, `context` and `prior_attempts` on the inbound match and `phone_e164` on My customers'
 * rows (their decoders throw on a missing or null key), so a hidden value is replaced, never
 * removed: a masked string, a reduced or empty `context`, a shorter or empty list.
 *
 *  - **Customer details (AV2).** `card_facts`: `facts` keeps the name, the line under it and the
 *    card's tiles (AS19's rule, untouched) and loses More details; `context` keeps those columns
 *    only. `name_only`: the name and nothing else.
 *  - **The number (AV3).** `masked`: the customer's number is sent masked by the one phone rule
 *    (`maskFactPhone`, `98••• ••210`), and so is every phone value of the row (a column `types`
 *    reads as `phone`, or one whose value looks like a phone number): in `context`, on the tiles
 *    and in More details (`raw` masked, `value` null).
 *  - **Call history (AV4)** and **past outcomes and notes (AV5)**: {@link agentPriorAttempts}.
 */
import type {
  AgencyContextDisplay,
  AgencyCustomerFacts,
  AgencyFactTile,
  AgencyInboundCallMatch,
  AgencyManualCallContact,
  AgencyPriorAttempt,
  AgencyReservedAttempt,
} from '@magick-agency/contracts/agency';
import { maskFactPhone } from '@magick-agency/domain/fact-phone';
import { customerNameColumn, customerPlaceColumn } from '@magick-agency/domain/customer-name';
import { looksLikePhoneNumber } from '@magick-agency/domain/more-details';
import { contextValueText, declaredColumnType } from '@magick-agency/domain/context-columns';
import { projectPriorAttempt } from '../../db/repositories/agency/projections.js';
import { customerFacts } from '../customer-facts.js';
import { callHistoryLimit, mayPlayRecording, maySeeOutcomeOf, resolveAgentVisibility, type AgentVisibilityPolicy } from './policy.js';

type Display = AgencyContextDisplay | null | undefined;
type Policy = Pick<AgentVisibilityPolicy, 'customerDetails' | 'phone'>;

/**
 * A customer's number masked for an agent (AV3): the one phone rule (`maskFactPhone`,
 * `98••• ••210`). Every place that masks a number for an agent masks it with this.
 */
export function maskedPhone(phone: string): string {
  return maskFactPhone(phone);
}

/** The customer's number as the agent may see it. */
export function agentPhone(phone: string, policy: Pick<AgentVisibilityPolicy, 'phone'>): string {
  return policy.phone === 'masked' ? maskedPhone(phone) : phone;
}

/**
 * Whether a column's value is a phone number the mask hides: typed `phone`, or a column typed as
 * nothing or text whose value looks like one. ONE rule for `context`, the card's tiles, More
 * details and customer history's fields (AV3), so a value hidden in one is never sent in another.
 */
export function isPhoneValue(column: string, raw: string, display: Display): boolean {
  const declared = declaredColumnType(column, display?.types);
  if (declared === 'phone') return true;
  if (declared !== undefined && declared !== 'text') return false;
  return looksLikePhoneNumber(raw);
}

/**
 * A tile as a masking campaign sends it: a tile whose value is a phone number by
 * {@link isPhoneValue} (a `phone` tile, or a text tile whose value looks like one: a chosen fact
 * with no declared type is `text`) has its text masked and its parsed value dropped.
 */
function maskedTile(tile: AgencyFactTile, display: Display): AgencyFactTile {
  if (tile.raw.length === 0) return tile;
  if (tile.type !== 'phone' && (tile.type !== 'text' || !isPhoneValue(tile.column, tile.raw, display))) return tile;
  return { ...tile, raw: maskFactPhone(tile.raw), value: null };
}

/** The name or the line under it as a masking campaign sends it: masked when it looks like a number. */
function maskedText(text: string | undefined): string | undefined {
  return text !== undefined && looksLikePhoneNumber(text) ? maskFactPhone(text) : text;
}

/**
 * A customer's name on a list row (My calls, its customer chip): where the row's campaign masks
 * numbers (`masked`), a name that looks like a number is masked as the card's name is (AV3).
 */
export function agentCustomerName(name: string, masked: boolean): string {
  return masked ? maskedText(name)! : name;
}

/**
 * The columns `customer_details` keeps, or `null` for all of them: `card_facts` the name, the line
 * under it and the card's tiles (as `facts` names them); `name_only` the name.
 */
function keptColumns(
  context: Record<string, unknown>,
  display: Display,
  facts: AgencyCustomerFacts,
  policy: Policy,
): Set<string> | null {
  if (policy.customerDetails === 'all') return null;
  const kept = new Set<string>();
  const name = customerNameColumn(context, display);
  if (name !== undefined) kept.add(name);
  if (policy.customerDetails === 'name_only') return kept;
  const place = customerPlaceColumn(context, display);
  if (place !== undefined) kept.add(place);
  for (const tile of facts.tiles) kept.add(tile.column);
  return kept;
}

/**
 * The customer's row and its facts as the agent may see them (AV2, AV3). `facts` is what the
 * server built for the panel (`customerFacts`); `null` when the surface sends none (the inbound
 * match, the soft phone's contact), when it is worked out here only to know the card's columns.
 */
export function agentCustomerView(
  context: Record<string, unknown> | null | undefined,
  display: Display,
  facts: AgencyCustomerFacts | null,
  policy: Policy,
): { context: Record<string, unknown>; facts: AgencyCustomerFacts | null } {
  const row = context && typeof context === 'object' && !Array.isArray(context) ? context : {};
  const card = facts ?? customerFacts(row, display);
  const kept = keptColumns(row, display, card, policy);
  const out: Record<string, unknown> = {};
  for (const [column, value] of Object.entries(row)) {
    if (kept && !kept.has(column)) continue;
    const text = contextValueText(value);
    out[column] = policy.phone === 'masked' && text !== null && isPhoneValue(column, text, display)
      ? maskFactPhone(text)
      : value;
  }
  if (!facts) return { context: out, facts: null };
  let shown: AgencyCustomerFacts = policy.customerDetails === 'all'
    ? facts
    : policy.customerDetails === 'card_facts'
      ? { ...facts, more: [] }
      : { ...(facts.name !== undefined ? { name: facts.name } : {}), tiles: [], more: [] };
  if (policy.phone === 'masked') {
    const name = maskedText(shown.name);
    const place = maskedText(shown.place);
    shown = {
      ...shown,
      ...(name !== undefined ? { name } : {}),
      ...(place !== undefined ? { place } : {}),
      tiles: shown.tiles.map((t) => maskedTile(t, display)),
      ...(shown.more ? { more: shown.more.map((t) => maskedTile(t, display)) } : {}),
    };
  }
  return { context: out, facts: shown };
}

/** A lineage row as `findPriorForContactLineage` reads it, with who took it and its own campaign's setting. */
export type PriorAttemptRow = Parameters<typeof projectPriorAttempt>[0] & {
  id: string;
  webrtc_call_id: string | null;
  agent_user_id?: string | null;
  agent_name?: string | null;
  /** The row's own campaign's stored setting (AV5, AV6 per call); absent: judged by the panel's policy. */
  campaign_agent_visibility?: unknown;
  campaign_record_calls?: boolean | null;
  campaign_phone_display?: string | null;
};

/**
 * The policy an earlier call's outcome, notes and recording are judged by: its OWN campaign's
 * (the lineage crosses retry campaigns, and a supervisor may set a retry differently), when the
 * row carries it; else the panel's. How many rows are sent stays the panel's campaign's (AV4).
 */
function rowPolicy(
  row: PriorAttemptRow,
  panel: Pick<AgentVisibilityPolicy, 'pastOutcomes' | 'recordings'>,
  viewerUserId: string | null,
): Pick<AgentVisibilityPolicy, 'pastOutcomes' | 'recordings'> {
  if (row.campaign_agent_visibility === undefined) return panel;
  return resolveAgentVisibility({
    agent_visibility: row.campaign_agent_visibility,
    record_calls: row.campaign_record_calls ?? false,
    phone_display: row.campaign_phone_display ?? null,
  }, { userId: viewerUserId });
}

/**
 * The panel's earlier calls as the agent may see them (AV4, AV5, AV6), newest first as read:
 *  - `off`: none; `last_3`: the newest 3; `full`: as read (the read's own cap, 20), by the panel's
 *    campaign's setting;
 *  - each says who took it (`agent_name`, and `by_me` for the agent the panel is for: "You") and
 *    its id and type;
 *  - another agent's call loses its outcome code, notes and promise where ITS campaign hides past
 *    outcomes (the agent's own keep theirs); the call's own result (`outcome`: answered, no
 *    answer, ...) stays, as it is the network's, not anyone's write-up;
 *  - `can_play` where its campaign's policy lets this agent play it and a media leg was placed.
 *    `staffed` (AV7, "All calls with this customer") is whether the agent is staffed on the call's
 *    campaign now; unknown (absent) is false: the hint is then the agent's own calls, and the
 *    route judges every play again.
 * `viewerUserId` is null when no agent is known yet (a pooled dial before its pick): no call is
 * then "theirs".
 */
export function agentPriorAttempts(
  rows: readonly PriorAttemptRow[],
  policy: Pick<AgentVisibilityPolicy, 'callHistory' | 'pastOutcomes' | 'recordings'>,
  viewerUserId: string | null,
  opts: { staffedCampaignIds?: ReadonlySet<string> } = {},
): AgencyPriorAttempt[] {
  const limit = callHistoryLimit(policy);
  if (limit === 0) return [];
  return rows.slice(0, limit).map((row) => {
    const byMe = viewerUserId !== null && row.agent_user_id === viewerUserId;
    const own = rowPolicy(row, policy, viewerUserId);
    const base = projectPriorAttempt(row);
    const seen = maySeeOutcomeOf(own, byMe);
    const { promise_date: _d, promise_amount: _a, ...withoutPromise } = base;
    void _d; void _a;
    const shown: AgencyPriorAttempt = seen
      ? base
      : { ...withoutPromise, disposition_code: null, auto_disposition_code: null, notes: null };
    const staffed = opts.staffedCampaignIds?.has(row.campaign_id) ?? false;
    return {
      ...shown,
      attempt_id: row.id,
      call_type: 'dialler',
      agent_name: row.agent_name ?? null,
      by_me: byMe,
      can_play: row.webrtc_call_id !== null && mayPlayRecording(own, { byMe, staffed }),
    };
  });
}

/**
 * The reserved attempt (the station panel) as the agent may see it. `prior_attempts` is already
 * the agent's ({@link agentPriorAttempts}); when past outcomes are off the contact's latest
 * promise goes (it may be another agent's write-up) and so does a `callback` the agent did not
 * book (an inbound one stays: nobody's outcome). Every key an old build requires stays.
 */
export function agentReservedAttempt(
  panel: AgencyReservedAttempt,
  display: Display,
  policy: Pick<AgentVisibilityPolicy, 'customerDetails' | 'phone' | 'pastOutcomes'>,
): AgencyReservedAttempt {
  const view = agentCustomerView(panel.context, display, panel.facts ?? null, policy);
  const { promise: _promise, callback, ...rest } = panel;
  void _promise;
  // AV5: a call-later another agent's outcome booked (`outcome`, or a promise's follow-up) tells
  // that outcome: not sent where past outcomes are off. The agent's own, and a customer's missed
  // inbound call (`inbound`: nobody's outcome), stay.
  const keepCallback = callback !== undefined && (callback.booked_by_me || callback.source === 'inbound');
  return {
    ...(policy.pastOutcomes ? panel : { ...rest, ...(keepCallback ? { callback } : {}) }),
    phone_e164: agentPhone(panel.phone_e164, policy),
    context: view.context,
    ...(view.facts ? { facts: view.facts } : {}),
  };
}

/** The inbound call's matched contact as its agent may see it: `context` reduced and masked, the history already the agent's. */
export function agentInboundMatch(
  match: AgencyInboundCallMatch,
  policy: Policy,
): AgencyInboundCallMatch {
  return { ...match, context: agentCustomerView(match.context, match.context_display, null, policy).context };
}

/** A soft-phone call's matched contact as its agent may see it (`context` only when it was sent). */
export function agentSoftphoneContact(
  contact: AgencyManualCallContact,
  display: Display,
  policy: Policy,
): AgencyManualCallContact {
  if (contact.context === undefined) return contact;
  return { ...contact, context: agentCustomerView(contact.context, display, null, policy).context };
}

/**
 * The hero columns of My customers an agent may see (AV2), or null for all of them: under "All the
 * details" every one; under "Only the facts on the card" the name, the line under it and the
 * card's tiles, by the panel's own rule ({@link keptColumns} over the campaign's hero columns);
 * under "Only the name" the name alone. Judged per campaign (the columns, not a row's values), so
 * the rows shown and the columns `q` searches are cut by the same rule.
 */
export function myContactHeroColumns(hero: readonly string[], display: Display, policy: Policy): string[] | null {
  if (policy.customerDetails === 'all') return null;
  // The columns as a row: the card's rule reads column names (and whether a value is there).
  const row = Object.fromEntries(hero.map((c) => [c, 'x']));
  const kept = keptColumns(row, display, customerFacts(row, display), policy) ?? new Set(hero);
  return hero.filter((c) => kept.has(c));
}

/**
 * A row of My customers as the agent may see it (AV2, AV3, AV5): the number masked by the
 * campaign's rule (the key is always sent: old app builds require it); every hero value that is a
 * phone number by {@link isPhoneValue} masked; the hero list cut to the columns
 * {@link myContactHeroColumns} keeps (`heroColumns`: the campaign's hero columns; absent, the
 * row's); where other agents' outcomes are hidden and the latest attempt was not this agent's
 * (`last_by_me`), the latest outcome code and the override it granted are null.
 */
export function agentMyContact<R extends {
  phone_e164: string;
  hero: Array<{ name: string; value: string }>;
  last_disposition?: string | null;
  override?: unknown;
  last_by_me?: boolean;
}>(
  row: R,
  display: Display,
  policy: Policy & Pick<AgentVisibilityPolicy, 'pastOutcomes'>,
  heroColumns?: readonly string[],
): R {
  const phone = agentPhone(row.phone_e164, policy);
  let hero = policy.phone === 'masked'
    ? row.hero.map((h) => (isPhoneValue(h.name, h.value, display) ? { name: h.name, value: maskFactPhone(h.value) } : h))
    : row.hero;
  const visible = myContactHeroColumns(heroColumns ?? row.hero.map((h) => h.name), display, policy);
  if (visible) {
    const keep = new Set(visible);
    hero = hero.filter((h) => keep.has(h.name));
  }
  const outcomes = maySeeOutcomeOf(policy, row.last_by_me === true);
  return {
    ...row,
    phone_e164: phone,
    hero,
    ...(outcomes ? {} : { last_disposition: null, override: null }),
  };
}

/**
 * AV14: the hero columns My customers' `q` may search for an agent: those
 * {@link myContactHeroColumns} keeps; on a campaign that masks numbers, none typed `phone`. Null:
 * every hero column (as before). (On a masking campaign the route also refuses a `q` with a digit
 * in it: a text column may hold a number the rows mask, `isPhoneValue`, which SQL cannot judge.)
 */
export function myContactQColumns(hero: readonly string[], display: Display, policy: Policy): string[] | null {
  let columns = myContactHeroColumns(hero, display, policy) ?? [...hero];
  if (policy.phone === 'masked') columns = columns.filter((c) => declaredColumnType(c, display?.types) !== 'phone');
  return columns.length === hero.length ? null : columns;
}

/** AV14: whether a My customers `q` must be refused on this campaign: it has a digit and numbers are masked. */
export function maskedDigitSearch(q: string | undefined, policy: Pick<AgentVisibilityPolicy, 'phone'>): boolean {
  return q !== undefined && policy.phone === 'masked' && /\p{Nd}/u.test(q);
}
