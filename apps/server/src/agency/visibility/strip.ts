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
import { callHistoryLimit, mayPlayRecording, maySeeOutcomeOf, type AgentVisibilityPolicy } from './policy.js';

type Display = AgencyContextDisplay | null | undefined;
type Policy = Pick<AgentVisibilityPolicy, 'customerDetails' | 'phone'>;

/** The customer's number as the agent may see it. */
export function agentPhone(phone: string, policy: Pick<AgentVisibilityPolicy, 'phone'>): string {
  return policy.phone === 'masked' ? maskFactPhone(phone) : phone;
}

/** Whether a column's value is a phone number the mask hides: typed `phone`, or looks like one. */
function isPhoneValue(column: string, raw: string, display: Display): boolean {
  const declared = declaredColumnType(column, display?.types);
  if (declared === 'phone') return true;
  if (declared !== undefined && declared !== 'text') return false;
  return looksLikePhoneNumber(raw);
}

/** A tile as a masking campaign sends it: a phone tile's text masked, its parsed value dropped. */
function maskedTile(tile: AgencyFactTile): AgencyFactTile {
  if (tile.type !== 'phone' || tile.raw.length === 0) return tile;
  return { ...tile, raw: maskFactPhone(tile.raw), value: null };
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
    shown = { ...shown, tiles: shown.tiles.map(maskedTile), ...(shown.more ? { more: shown.more.map(maskedTile) } : {}) };
  }
  return { context: out, facts: shown };
}

/** A lineage row as `findPriorForContactLineage` reads it, with who took it. */
export type PriorAttemptRow = Parameters<typeof projectPriorAttempt>[0] & {
  id: string;
  webrtc_call_id: string | null;
  agent_user_id?: string | null;
  agent_name?: string | null;
};

/**
 * The panel's earlier calls as the agent may see them (AV4, AV5, AV6), newest first as read:
 *  - `off`: none; `last_3`: the newest 3; `full`: as read (the read's own cap, 20);
 *  - each says who took it (`agent_name`, and `by_me` for the agent the panel is for: "You") and
 *    its id and type;
 *  - another agent's call loses its outcome code, notes and promise when past outcomes are off
 *    (the agent's own keep theirs); the call's own result (`outcome`: answered, no answer, ...)
 *    stays, as it is the network's, not anyone's write-up;
 *  - `can_play` where the policy lets this agent play it and a media leg was placed.
 * `viewerUserId` is null when no agent is known yet (a pooled dial before its pick): no call is
 * then "theirs".
 */
export function agentPriorAttempts(
  rows: readonly PriorAttemptRow[],
  policy: Pick<AgentVisibilityPolicy, 'callHistory' | 'pastOutcomes' | 'recordings'>,
  viewerUserId: string | null,
  opts: { staffed?: boolean } = {},
): AgencyPriorAttempt[] {
  const limit = callHistoryLimit(policy);
  if (limit === 0) return [];
  return rows.slice(0, limit).map((row) => {
    const byMe = viewerUserId !== null && row.agent_user_id === viewerUserId;
    const base = projectPriorAttempt(row);
    const seen = maySeeOutcomeOf(policy, byMe);
    const { promise_date: _d, promise_amount: _a, ...withoutPromise } = base;
    void _d; void _a;
    const shown: AgencyPriorAttempt = seen
      ? base
      : { ...withoutPromise, disposition_code: null, auto_disposition_code: null, notes: null };
    return {
      ...shown,
      attempt_id: row.id,
      call_type: 'dialler',
      agent_name: row.agent_name ?? null,
      by_me: byMe,
      can_play: row.webrtc_call_id !== null && mayPlayRecording(policy, { byMe, staffed: opts.staffed ?? true }),
    };
  });
}

/**
 * The reserved attempt (the station panel) as the agent may see it. `prior_attempts` is already
 * the agent's ({@link agentPriorAttempts}); the contact's latest promise goes when past outcomes
 * are off (it may be another agent's write-up). Every key an old build requires stays.
 */
export function agentReservedAttempt(
  panel: AgencyReservedAttempt,
  display: Display,
  policy: Pick<AgentVisibilityPolicy, 'customerDetails' | 'phone' | 'pastOutcomes'>,
): AgencyReservedAttempt {
  const view = agentCustomerView(panel.context, display, panel.facts ?? null, policy);
  const { promise: _promise, ...rest } = panel;
  void _promise;
  return {
    ...(policy.pastOutcomes ? panel : rest),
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
 * A row of My customers as the agent may see it (AV2, AV3): the number masked by the campaign's
 * rule (the key is always sent: old app builds require it), and under "Name only" the hero list cut
 * to the customer's name. The hero is already the card's columns (AS19) and its phone values are
 * already masked by the repository (`ownContactHero`).
 */
export function agentMyContact<R extends { phone_e164: string; hero: Array<{ name: string; value: string }> }>(
  row: R,
  display: Display,
  policy: Policy,
): R {
  const phone = agentPhone(row.phone_e164, policy);
  if (policy.customerDetails !== 'name_only') return { ...row, phone_e164: phone };
  const asRow = Object.fromEntries(row.hero.map((h) => [h.name, h.value]));
  const name = customerNameColumn(asRow, display);
  return { ...row, phone_e164: phone, hero: name === undefined ? [] : row.hero.filter((h) => h.name === name) };
}
