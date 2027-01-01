import type { AgencyStall, AgencyStallCode } from '../types/agency-campaign';
import { ONE_TO_ONE_ADVICE, oneToOneHeadline } from './agency/predictive';
import { carrierPauseCopy, type CarrierPauseCopy } from './agencyCarriers';
import { ON_HOLD_CAMPAIGN_STATUS, RESTORED_CAMPAIGN_STATUS, RESTORED_CAMPAIGN_TOOLTIP } from './tenantAccessCopy';
import { formatCount, pct, plural } from './format/number';
import { ceilingPctText, rateOverCeilingText } from './agency/abandonmentCeiling';

/**
 * The supervisor health strip and the two read-outs beside it — as pure functions, because every sentence here is derived from wire
 * evidence and every derivation is a place to be confidently wrong.
 *
 * ── Why a module and not JSX ────────────────────────────────────────────────
 * The strip's whole value is that it names the campaign's own numbers back to
 * the supervisor. That makes the copy a *function of the payload*, not a
 * template — and the ranking decides which single sentence they read at all.
 * Both are testable propositions, so they are tested rather than eyeballed.
 *
 * ── One diagnosis ───────────────────────────────────────────────────────────
 * The server sends one `stall` plus the codes that also matched. A supervisor reading
 * five simultaneous problems acts on none of them, so the strip shows the top
 * one and files the rest behind a count.
 */

/**
 * Priority order, first match wins — mirrored from the server's
 * `AGENCY_STALL_PRIORITY` (`src/agency/contracts.ts`).
 *
 * The ranking is by **what a supervisor should do about it**, not by severity: a
 * compliance stop outranks a staffing problem, which outranks a capacity one,
 * because acting on the wrong one wastes the minutes the strip exists to save.
 *
 * This is the console's own copy of the order and it is used to SORT
 * `other_stalls` rather than trusting the array's arrival order. The server does send
 * them ranked; relying on that would mean a producer-side reorder silently
 * changes what a supervisor reads, with nothing here going red.
 */
export const AGENCY_STALL_PRIORITY: readonly AgencyStallCode[] = [
  // The tenant's account is on hold (docs/tenant-access.md TA7): nothing else can be fixed first.
  'auto_paused_account_on_hold',
  'auto_paused_abandonment',
  'auto_paused_carrier',
  'no_dialable_caller_ids',
  'no_carrier_capacity',
  'dnc_unavailable',
  'no_agents_available',
  'caller_ids_waiting',
  'concurrency_saturated',
  'outside_calling_hours',
  'list_exhausted_retries_pending',
  // There is no `credits_low` stall code: there are no credits yet, and it comes
  // back with metering.
  'elevated_failure_rate',
  'predictive_one_to_one',
] as const;

/**
 * Short names for the "more issues" disclosure. One line each, no evidence. Not exported: the
 * account hold's label depends on whether the hold is still on, so read them with {@link stallLabel}.
 */
const AGENCY_STALL_LABELS: Record<Exclude<AgencyStallCode, 'auto_paused_account_on_hold'>, string> = {
  auto_paused_abandonment: 'Paused by the abandonment limit',
  auto_paused_carrier: 'Paused: the carrier account cannot place calls',
  no_dialable_caller_ids: 'No caller ID available on the carrier account',
  no_carrier_capacity: 'No call capacity on this carrier',
  dnc_unavailable: 'Do Not Call check unavailable',
  no_agents_available: 'No agents available',
  caller_ids_waiting: 'Waiting for a free line on the carrier',
  concurrency_saturated: 'All lines in use',
  outside_calling_hours: 'Outside calling hours',
  list_exhausted_retries_pending: 'Waiting on scheduled retries',
  elevated_failure_rate: 'Unusually many failed calls',
  predictive_one_to_one: 'Predictive campaign dialling 1:1',
};

/**
 * A stall's short name. `onHold` is whether the account is on hold now (`useTenantAccess().readOnly`).
 *
 * The server sends `auto_paused_account_on_hold` from the campaign's `pause_reason` alone, so it
 * still sends it after a restore, until someone resumes the campaign. The label then follows the
 * status badge (TA50): "Paused: account on hold" while the hold lasts, "Paused while on hold" once
 * access is restored.
 */
export function stallLabel(code: AgencyStallCode, onHold: boolean): string {
  if (code === 'auto_paused_account_on_hold') return onHold ? ON_HOLD_CAMPAIGN_STATUS : RESTORED_CAMPAIGN_STATUS;
  return AGENCY_STALL_LABELS[code];
}

/**
 * Sort codes into the priority order and drop anything unrecognised.
 *
 * Unknown codes are dropped rather than appended: a code this build has no label
 * for renders as nothing useful, and a supervisor counting "3 more issues" and
 * finding two names would trust the strip less than one that says two. A newer
 * server adding a ninth condition is a console change, not a runtime surprise.
 */
export function sortStallCodes(codes: readonly AgencyStallCode[]): AgencyStallCode[] {
  const rank = new Map(AGENCY_STALL_PRIORITY.map((code, index) => [code, index]));
  return codes
    .filter((code) => rank.has(code))
    .slice()
    .sort((a, b) => rank.get(a)! - rank.get(b)!);
}

/**
 * One fact in the evidence run.
 *
 * `text` is the whole fact and is the only thing anybody READS — `emphasis` is a
 * substring of it that the eye should land on (a count, a rate, an instant), and
 * is presentational only. Deliberately a substring rather than a separate field:
 * it cannot desynchronise from the sentence, and a substring that fails to match
 * degrades to an unemphasised fact rather than to a wrong or missing one.
 */
export interface StallFact {
  text: string;
  emphasis?: string;
}

/** `text` split around its emphasised value, ready to wrap in a `<strong>`. */
export interface EmphasisedFact {
  before: string;
  value: string;
  after: string;
}

/**
 * Split a fact at its emphasised value. An absent or unmatched `emphasis`
 * returns the whole sentence as `before` with an empty `value`, so a renderer
 * never has to decide what to do about a miss.
 */
export function splitFact(fact: StallFact): EmphasisedFact {
  const { text, emphasis } = fact;
  if (!emphasis) return { before: text, value: '', after: '' };
  const at = text.indexOf(emphasis);
  if (at === -1) return { before: text, value: '', after: '' };
  return { before: text.slice(0, at), value: emphasis, after: text.slice(at + emphasis.length) };
}

/**
 * One diagnosis, rendered.
 *
 * `headline` is the sentence; `facts` are the campaign's own numbers restated so
 * the supervisor can check the claim, as a run of short items rather than a
 * paragraph; `advice` is what to do, and is omitted where there is nothing
 * honest to suggest.
 *
 * `evidence` is `facts` joined — the same words, as one string, for a caller
 * that wants a sentence. It is derived from `facts` and can never disagree
 * with them.
 */
export interface StallCopy {
  headline: string;
  facts: StallFact[];
  evidence: string;
  advice?: string;
}

/** The visual gap between facts, as a character, for the joined `evidence`. */
const FACT_JOIN = ' · ';

function joined(facts: StallFact[]): string {
  return facts.map((fact) => fact.text).join(FACT_JOIN);
}

function diagnosis(parts: { headline: string; facts: StallFact[]; advice?: string }): StallCopy {
  return { ...parts, evidence: joined(parts.facts) };
}

/** The emphasised form of a number — the exact substring a fact leads with. */
const num = formatCount;

/** A count and its noun, agreeing (`format/number.ts`'s `plural`). */
const count = plural;

/** Break codes to a readable clause: "5 on break (lunch 3, training 2)". */
function breakClause(byReason: Record<string, number>): string | null {
  const entries = Object.entries(byReason).filter(([, n]) => n > 0);
  if (entries.length === 0) return null;
  const total = entries.reduce((sum, [, n]) => sum + n, 0);
  // Largest first — the reason holding the most agents is the one worth acting
  // on, and a supervisor scanning under pressure reads the head of the list.
  const detail = entries
    .slice()
    .sort((a, b) => b[1] - a[1])
    .map(([reason, n]) => `${reason} ${n}`)
    .join(', ');
  return `${total} on break (${detail})`;
}

/**
 * For a carrier pause reason this build has no copy for (a newer server): still true, still
 * actionable. Every known reason's copy is `CARRIER_PAUSE_COPY`, shared with Insights and Activity.
 */
const CARRIER_PAUSE_FALLBACK: Pick<CarrierPauseCopy, 'cause' | 'action'> = {
  cause: 'this campaign’s carrier account cannot place calls',
  action: 'Contact support about the campaign’s carrier account, then resume the campaign.',
};

/**
 * The same pause on the platform's own trunks (docs/gossip.md §5): the organisation has no account
 * on that carrier to check, and the trunk may have been full, silent or broken, not refusing.
 */
const PLATFORM_TRUNK_PAUSE: Pick<CarrierPauseCopy, 'cause' | 'action'> = {
  cause: 'several calls in a row could not be completed on this campaign’s carrier',
  action: 'Contact support and give them this campaign’s name. Resume it once they say the carrier is working.',
};

/** What {@link stallCopy} needs beyond the stall itself. */
export interface StallCopyOptions {
  /**
   * Whether the account is on hold now (`useTenantAccess().readOnly`). Required, so no caller can
   * forget it: `auto_paused_account_on_hold` outlives the hold (see {@link stallLabel}).
   */
  onHold: boolean;
  agentsOnShift?: number | null;
}

/**
 * The diagnosis for one stall, derived only from that arm's own evidence.
 *
 * `formatInstant` is injected rather than imported so the caller owns the
 * locale/timezone decision (and so a test can pin the output without pinning the
 * host's clock formatting).
 *
 * `agentsOnShift` is the console's own count (`agentsOnShift` over the same payload's
 * floor rows), when the caller has the rows. It replaces the stall's
 * `agents_on_shift`, which the server takes from `agents_live`. The server now counts
 * the same rows (every state but `offline`), so the two agree; the override stays so
 * the banner and the floor beside it are one observation of one payload.
 */
export function stallCopy(
  stall: AgencyStall,
  formatInstant: (iso: string) => string,
  options: StallCopyOptions,
): StallCopy {
  switch (stall.code) {
    case 'auto_paused_account_on_hold': {
      const pausedAt = formatInstant(stall.paused_at);
      // After a restore the campaign is still paused, and nothing resumes it by itself: the strip
      // says access is back, in the badge's own words (TA50), so nobody waits for a restore that
      // has already happened.
      if (!options.onHold) {
        return diagnosis({
          headline: RESTORED_CAMPAIGN_TOOLTIP,
          facts: [{ text: `Paused at ${pausedAt}. No calls are placed until it is resumed.`, emphasis: pausedAt }],
          advice: 'It does not restart by itself.',
        });
      }
      return diagnosis({
        headline: 'Paused automatically — your organisation’s account is on hold.',
        facts: [{ text: `Paused at ${pausedAt}. No calls are placed while the account is on hold.`, emphasis: pausedAt }],
        advice: 'Calls start again only after access is restored and you resume the campaign. It does not restart by itself.',
      });
    }

    case 'auto_paused_abandonment': {
      const pausedAt = formatInstant(stall.paused_at);
      return diagnosis({
        headline: `Paused automatically — abandonment reached ${rateOverCeilingText(stall.measured_pct, stall.ceiling_pct)}, over the ${ceilingPctText(stall.ceiling_pct)} limit.`,
        // "Measured at", never "currently": The server freezes this figure at the
        // instant the guardrail fired (`paused_at` / `pause_abandonment_rate_pct`). Presenting a frozen
        // number as a live one means a supervisor who has since staffed up sees
        // no improvement and concludes the fix did not work.
        facts: [
          {
            text: `Measured at ${pausedAt}, when the limit was hit. It is not a live rate and will not move while the campaign is paused.`,
            emphasis: pausedAt,
          },
        ],
        advice: 'Get more agents on shift before resuming, or the dialler will pause it again.',
      });
    }

    case 'auto_paused_carrier': {
      const pausedAt = formatInstant(stall.paused_at);
      const copy = stall.platform_trunk && stall.reason === 'carrier_refusing_calls'
        ? PLATFORM_TRUNK_PAUSE
        : carrierPauseCopy(stall.reason) ?? CARRIER_PAUSE_FALLBACK;
      return diagnosis({
        headline: `Paused automatically — ${copy.cause}.`,
        facts: [{ text: `Paused at ${pausedAt}. No calls are placed until it is resumed.`, emphasis: pausedAt }],
        advice: copy.action,
      });
    }

    case 'no_dialable_caller_ids':
      return diagnosis({
        headline: 'Not dialling — none of this campaign’s caller IDs is available on its carrier account any more.',
        facts: [
          {
            text: `${count(stall.caller_ids_stored, 'caller ID')} chosen, none still available.`,
            emphasis: num(stall.caller_ids_stored),
          },
        ],
        advice: 'Choose numbers that are still available in the campaign’s settings, or contact support if numbers are missing.',
      });

    case 'no_carrier_capacity':
      return diagnosis({
        headline: 'Not dialling — this account has no call capacity on the campaign’s carrier.',
        facts: [{ text: 'Every call on this carrier is refused until capacity is added.' }],
        advice: 'Contact support to add capacity for this carrier, or move the campaign to another carrier in its settings.',
      });

    case 'dnc_unavailable':
      return diagnosis({
        headline: 'Dialling has stopped — the Do Not Call check is unavailable.',
        facts: [
          {
            text: stall.tenant_wide
              ? 'The Do Not Call list is shared across this whole organisation, so every campaign in it is stopped by the same fault.'
              : 'The Do Not Call list could not be read.',
          },
        ],
        advice: 'Nothing to change here — dialling resumes on its own once the check is back. Contact support if it persists.',
      });

    case 'no_agents_available': {
      const breaks = breakClause(stall.on_break_by_reason);
      const onShift = options.agentsOnShift ?? stall.agents_on_shift;
      const facts: StallFact[] = [
        { text: `${count(onShift, 'agent')} on shift`, emphasis: num(onShift) },
        // `num()` like every other count on this run. A raw interpolation drops
        // the thousands separator, so a large floor read "1234 on a call" beside
        // "1,234 agents on shift" — and the emphasis substring then failed to
        // match the formatted text it was supposed to bolden.
        { text: `${num(stall.on_call)} on a call`, emphasis: num(stall.on_call) },
      ];
      if (breaks) facts.push({ text: breaks, emphasis: breaks.split(' ')[0] });
      // `last_dial_at: null` is "never dialed", which is a different problem
      // from "stopped dialing an hour ago" and points at a different fix.
      //
      // This is EVIDENCE, not advice: it is a fact about the campaign the
      // supervisor can check, and it sat in `advice` — a field whose whole
      // contract is "what to do" — only because there was nowhere else to put
      // it. What to do about an empty floor is now the "Open the floor" link,
      // which is a real affordance rather than a sentence.
      facts.push(
        stall.last_dial_at
          ? {
              text: `Last call placed at ${formatInstant(stall.last_dial_at)}`,
              emphasis: formatInstant(stall.last_dial_at),
            }
          : { text: 'This campaign has never placed a call' },
      );
      return diagnosis({ headline: 'Nobody is free to take a call.', facts });
    }

    case 'caller_ids_waiting':
      return diagnosis({
        headline: 'Waiting for a free line on this campaign’s carrier.',
        facts: [{ text: 'Agents are free, but the carrier cannot take more calls from this campaign’s numbers right now.' }],
        advice: 'Calls start again by themselves. If this goes on for more than a few minutes, contact support.',
      });

    case 'concurrency_saturated':
      return diagnosis({
        headline: `All your lines are in use: ${stall.in_use} of ${stall.limit}.`,
        facts: [
          { text: 'The limit is account-wide, so other calls in this account count against it too.' },
        ],
        // `shift_seconds`: there is no tenant-facing setter, so the honest advice names who
        // can change it rather than implying the supervisor can.
        advice: 'Calls resume as lines free up. Raising the limit is a support request.',
      });

    case 'outside_calling_hours':
      return diagnosis({
        headline: 'Outside calling hours for everyone left on the list.',
        facts: [
          {
            text: `${count(stall.contacts_waiting, 'contact')} waiting for their local calling window.`,
            emphasis: num(stall.contacts_waiting),
          },
        ],
        advice: stall.next_window_opens_at
          ? `The next window opens at ${formatInstant(stall.next_window_opens_at)}.`
          : 'No upcoming window resolves for these contacts — check the campaign’s calling days and timezone.',
      });

    case 'list_exhausted_retries_pending':
      return diagnosis({
        headline: 'Nothing to dial right now — everything left is waiting on a retry.',
        facts: [
          {
            text: `${count(stall.retries_pending, 'retry', 'retries')} scheduled.`,
            emphasis: num(stall.retries_pending),
          },
        ],
        advice: stall.next_retry_at
          ? `The next one is due at ${formatInstant(stall.next_retry_at)}.`
          : 'No retry time is set — add contacts if you need this campaign dialling now.',
      });

    // There is no `credits_low` arm ("Credit is running low.", "Top up before
    // the balance runs out…"): there is no such stall code while there are no
    // credits yet.

    case 'elevated_failure_rate':
      return diagnosis({
        headline: `${pct(stall.failed_pct)} of recent calls failed.`,
        facts: [
          {
            text: `${count(stall.attempts, 'attempt')} in the last ${count(stall.window_minutes, 'minute')}.`,
            emphasis: num(stall.attempts),
          },
        ],
        advice: 'Often a carrier problem rather than the list. Check the caller IDs on this campaign, then contact support.',
      });
    case 'predictive_one_to_one':
      // The reason in plain words, the agents and the minimum named when too few are on
      // (docs/predictive.md PD9, PD10; `utils/agency/predictive.ts`, shared with Live floor and Health).
      return diagnosis({
        headline: oneToOneHeadline(stall),
        facts: [],
        advice: `The campaign keeps dialling, one call for each free agent. ${ONE_TO_ONE_ADVICE[stall.reason] ?? ''}`.trim(),
      });
  }
}
