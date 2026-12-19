import type { PoolClient } from 'pg';
import { defaultPhoneCountryCode, E164_REGEX } from '../utils/phone-normalizer.js';
import { createChildLogger } from '@magick-agency/observability';
import { parseSearchNumber, resolveSearchCountry } from '@magick-agency/domain/customer-search-number';
import {
  dncSearchInternationalDigits,
  dncSearchPrefixMinDigits,
  dncSearchShortfall,
  type DncSearchShortfall,
} from '@magick-agency/domain/dnc-search';
import {
  dncEntryScope,
  dncRepository,
  type DncEntryNames,
  type DncEntryRecord,
  type DncEntryScope,
  type DncListFilter,
  type DncLookupScope,
  type DncPhoneSearch,
  type DncSource,
} from './dnc.repository.js';

const log = createChildLogger({ component: 'dnc-service' });

/**
 * Do-Not-Call list operations.
 *
 * ── Polarity, stated once, because everything else follows from it ───────────
 * DNC is the one control in this system where **unavailability must halt work**.
 * A wrongly-dialed suppressed number is a regulatory event; a paused campaign is
 * an inconvenience. So `filterSuppressed` throws {@link DncUnavailableError}
 * rather than returning an empty set, and its callers are required to abort the
 * work they were doing. Nothing in this module or its repository catches a
 * database error and continues.
 *
 * ── Why input must already be E.164, and why that is the safe strictness ─────
 * The obvious kindness — normalising `9876543210` for the operator via
 * `normalizePhoneToE164` — is a fail-open bug here. That helper applies
 * `DEFAULT_PHONE_COUNTRY_CODE` (platform-wide, `91` by default), while a roster
 * is normalised with the ingest job's **per-campaign** `default_country_code`.
 * A US campaign's `5551234567` becomes `+15551234567` in the roster and
 * `+915551234567` in the DNC list, and the suppression lookup is an exact string
 * match — so the entry silently never matches anything, forever, and the
 * operator sees a number sitting on their DNC list that keeps getting dialed.
 *
 * A rejected entry is visible and fixable in one edit. A mis-normalised one is
 * invisible and permanent. So: separators are stripped, a leading `+` and a
 * country code are REQUIRED, and anything else comes back as `invalid_phone`.
 */

/** Cap on one add request. Bulk regulator lists go through the same route. */
export const DNC_ADD_MAX_NUMBERS = 1_000;

/**
 * Per-number outcome of an add. `already_present` and `already_covered` are successes:
 * `already_present` found the number listed at exactly this scope, `already_covered` found a
 * WIDER entry that already blocks it here (every campaign, or the campaign's account) and wrote
 * nothing (DS4).
 */
export type DncAddOutcome = 'added' | 'already_present' | 'already_covered' | 'invalid_phone';

export interface DncAddResult {
  /** The input string, unchanged, so the caller can point at the row they sent. */
  input: string;
  outcome: DncAddOutcome;
  /** Absent for `invalid_phone`. */
  phone_e164?: string;
  /** Absent for `invalid_phone`. */
  entry_id?: string;
  /**
   * The campaign scope of the row that is actually on the list — `null` for a
   * tenant-wide entry. Absent for `invalid_phone`.
   *
   * ── Read from the ROW, never echoed from the request, and that is the point ──
   * It is a receipt: a caller can compare it against what it sent and treat a
   * mismatch as "not landed". A receipt copied from the request cannot detect the
   * thing it exists to detect: if `add`/`insertMany` ever stopped honouring `campaignId`,
   * a mirrored field would confirm the scope the caller asked for while the row
   * sat at a different one — a silently stripped scope, wearing a confirmation.
   *
   * It is also the value that differs on the idempotent path: `already_present`
   * hands back a PRE-EXISTING row, whose scope is whatever it was written at and
   * need not match this request at all.
   */
  campaign_id?: string | null;
  /**
   * How far that row reaches (`dncEntryScope`), read from the row like `campaign_id`. On
   * `already_covered` it is the WIDER entry's reach, which is what the console names ("already
   * blocked in every campaign"). Absent for `invalid_phone`.
   */
  scope?: DncEntryScope;
}

export interface DncAddRequest {
  tenantId: string;
  /** NULL/undefined ⇒ tenant-wide. */
  accountId?: string | null;
  campaignId?: string | null;
  phoneNumbers: readonly string[];
  source: DncSource;
  reason?: string | null;
  addedBy?: string | null;
  /**
   * The account a narrower add reaches, for the "already covered" check (DS4): the account
   * row's own, or the campaign's account for a campaign row. Absent: no check, every number is
   * written at the scope asked (a tenant-wide add needs none).
   */
  coverAccountId?: string | null;
}

export interface DncAddSummary {
  added: number;
  already_present: number;
  /** Numbers a wider entry already blocks in the scope asked for; nothing was written for them. */
  already_covered: number;
  invalid: number;
  results: DncAddResult[];
}

/** A list entry with the words its scope is named by (DS7). */
export type DncListedEntry = DncEntryRecord & DncEntryNames;

/**
 * The list could not be consulted.
 *
 * A distinct type rather than a bare `Error` so a caller can render honest copy
 * ("we could not check your list, nothing was imported") instead of a generic
 * failure — and so the fail-closed path is greppable.
 */
export class DncUnavailableError extends Error {
  constructor(
    message: string,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'DncUnavailableError';
  }
}

/**
 * Coerce one operator-supplied string to E.164, or reject it.
 *
 * Exported because it is the module's only silent-failure surface and therefore
 * needs its own tests: every rule below is a number that either enters the list
 * or does not, and the wrong answer is invisible at the call site.
 */
export function toDncE164(raw: string): string | null {
  const cleaned = raw.replace(/[\s\-().]/g, '');
  if (!cleaned.startsWith('+')) return null;
  return E164_REGEX.test(cleaned) ? cleaned : null;
}

export { DNC_SEARCH_MIN_DIGITS, DNC_SEARCH_MIN_PREFIX_DIGITS, DNC_SEARCH_TOO_SHORT } from '@magick-agency/domain/dnc-search';

export type DncPhoneSearchResult =
  | { ok: true; search: DncPhoneSearch }
  | ({ ok: false } & DncSearchShortfall);

/**
 * The list search box's text as a {@link DncPhoneSearch}, or a refusal when it has too few digits.
 *
 * Searching is not adding, so the add path's strictness above does not apply: a search that
 * reads too much finds a row the operator can see, never one the dialler skips. The whole number
 * is read by the customer-history search's rule (`parseSearchNumber`, the platform default
 * country), so `9908815060`, `919908815060`, `099088-15060` and `+91 99088 15060` all find
 * `+919908815060`. The digits typed also match as an ENDING, as the soft
 * phone's call log does: `15060` finds it, and so does a national number of another country
 * (`5551234567` finds `+15551234567` where the default would read it as `+915551234567`).
 *
 * What is too broad is refused, not run, by the rule the console's DNC page checks before it
 * sends (`dncSearchShortfall`, `@magick-agency/domain/dnc-search`): an ending needs 4 digits
 * (`0` matched every tenth row, with an unbounded count), `search_too_short`. A `+` number cut
 * short is no ending (`+91 99088` is not "ends in 9199088"); it matches as the START of a number,
 * given its calling code and 4 more digits, `search_prefix_too_short`. Text typed with `00` is
 * an ending as typed (`0060`) and, when what follows the `00` clears the `+` floor, also the start
 * of a number (`0044 2079` finds `+442079…`). Text with letters or other characters matches
 * nothing.
 */
export function dncPhoneSearch(raw: string, defaultCallingCode = defaultPhoneCountryCode()): DncPhoneSearchResult {
  const ok = (search: Partial<DncPhoneSearch>): DncPhoneSearchResult => ({
    ok: true,
    search: { e164: null, endsWith: null, startsWith: null, ...search },
  });
  const parsed = parseSearchNumber(raw, resolveSearchCountry(null, defaultCallingCode));
  if (!parsed.ok && (parsed.code === 'empty' || parsed.code === 'invalid_characters' || parsed.code === 'spreadsheet_number')) {
    return ok({});
  }
  const typed = raw.replace(/\D/g, '');
  if (parsed.ok) {
    // A whole number's leading zeros are a trunk or an international prefix (`0…`, `00…`), never
    // the number's. Its digits are at least seven, so its ending is never too broad.
    return ok({ e164: parsed.e164, endsWith: typed.replace(/^0+/, '') });
  }
  const short = dncSearchShortfall(raw);
  if (short) return { ok: false, ...short };
  const international = dncSearchInternationalDigits(raw);
  if (raw.trim().startsWith('+')) return ok({ startsWith: `+${international}` });
  // A partial number's digits are an ending as typed, zeros included (`0060`); after `00`, what
  // follows may be a number cut short too.
  return international !== null && international.length >= dncSearchPrefixMinDigits(international)
    ? ok({ endsWith: typed, startsWith: `+${international}` })
    : ok({ endsWith: typed });
}

export class DncService {
  /**
   * Add numbers to the list. Never partially fails silently: a number that could
   * not be parsed comes back as `invalid_phone` in `results`, and a database
   * failure propagates (the caller must not report a partial import as a
   * success).
   *
   * Duplicates *within one request* are collapsed before hitting the database —
   * a pasted regulator list routinely repeats numbers, and 400 identical
   * `ON CONFLICT DO NOTHING` inserts followed by 400 fallback SELECTs is a
   * pointless round-trip storm. The collapsed copies report the same outcome as
   * the first, which is what the operator means by "these 400 rows".
   */
  /**
   * `opts.client` joins the caller's transaction (the route writes the add's audit row beside it,
   * SEC104): the rows and their audit row commit together.
   */
  async add(request: DncAddRequest, opts: { client?: PoolClient } = {}): Promise<DncAddSummary> {
    /**
     * Two passes, because the write is one transaction.
     *
     * Pass one resolves and de-duplicates so the repository receives a clean,
     * distinct list; pass two maps the repository's per-number outcomes back onto
     * the rows the operator actually sent. Interleaving them (parse, insert,
     * parse, insert) would force a transaction per row, so a 1,000-number import
     * would take 1,000.
     */
    const parsed: Array<{ input: string; phone: string | null }> = request.phoneNumbers.map(
      (input) => ({ input, phone: toDncE164(input) }),
    );

    const distinct: string[] = [];
    const seen = new Set<string>();
    for (const { phone } of parsed) {
      if (phone && !seen.has(phone)) {
        seen.add(phone);
        distinct.push(phone);
      }
    }

    const written =
      distinct.length > 0
        ? await dncRepository.insertMany({
            tenant_id: request.tenantId,
            account_id: request.accountId ?? null,
            campaign_id: request.campaignId ?? null,
            source: request.source,
            reason: request.reason ?? null,
            added_by: request.addedBy ?? null,
            phones: distinct,
            ...(request.coverAccountId !== undefined ? { coverage: { accountId: request.coverAccountId } } : {}),
          }, opts.client ? { client: opts.client } : {})
        : { results: [] };

    const byPhone = new Map(written.results.map((r) => [r.phone_e164, r]));

    /** Phones already reported as `added` — later copies are `already_present`. */
    const reported = new Set<string>();
    const results: DncAddResult[] = parsed.map(({ input, phone }) => {
      if (!phone) return { input, outcome: 'invalid_phone' as DncAddOutcome };

      const row = byPhone.get(phone)!;
      // `already_present` for every copy after the first, NEVER a repeat of
      // `added`. Echoing `added` three times for three spellings of one number
      // makes the counters claim three suppressions where one happened — and
      // reconciling against the rows the operator sent is the summary's only job.
      // It is also simply true by then: the first copy put it on the list.
      // A covered number is `already_covered` on every copy: nothing was written for it.
      const outcome: DncAddOutcome = row.covered
        ? 'already_covered'
        : row.created && !reported.has(phone) ? 'added' : 'already_present';
      reported.add(phone);
      // `row.entry` is the row that is on the list — the one just inserted, or the
      // pre-existing one the conflict resolved to. Its scope is therefore the
      // written scope, not the requested one, which is what makes `campaign_id`
      // below a receipt rather than an echo.
      return {
        input,
        outcome,
        phone_e164: phone,
        entry_id: row.entry.id,
        campaign_id: row.entry.campaign_id,
        scope: dncEntryScope(row.entry),
      };
    });

    const summary: DncAddSummary = {
      added: results.filter((r) => r.outcome === 'added').length,
      already_present: results.filter((r) => r.outcome === 'already_present').length,
      already_covered: results.filter((r) => r.outcome === 'already_covered').length,
      invalid: results.filter((r) => r.outcome === 'invalid_phone').length,
      results,
    };

    // Nothing to publish after the commit (decision B8): the dial-time check
    // reads `dnc_entries` itself, so the committed row IS the propagation.

    log.info(
      {
        tenantId: request.tenantId,
        accountId: request.accountId ?? null,
        campaignId: request.campaignId ?? null,
        source: request.source,
        added: summary.added,
        alreadyPresent: summary.already_present,
        alreadyCovered: summary.already_covered,
        invalid: summary.invalid,
      },
      'DNC entries added',
    );

    return summary;
  }

  /**
   * Which of `phones` must not be dialed for this scope.
   *
   * **Fail-closed.** Throws {@link DncUnavailableError} when the list cannot be
   * read. The caller's only correct response is to stop — refuse the import,
   * halt the campaign — never to proceed with an unchecked batch.
   *
   * `phones` must already be E.164 (they come from the roster parser, which has
   * normalised them). Nothing is normalised here: normalising on the read side
   * with a different default country code than the write side is how a lookup
   * silently stops matching.
   */
  async filterSuppressed(
    scope: DncLookupScope,
    phones: readonly string[],
  ): Promise<Set<string>> {
    try {
      return await dncRepository.findSuppressed(scope, phones);
    } catch (err) {
      // Logged here rather than only at the caller: the caller reports "the DNC
      // list was unavailable" to an operator, and the underlying cause has to be
      // recoverable from logs or the halt looks arbitrary.
      log.error(
        { err, tenantId: scope.tenantId, phoneCount: phones.length },
        'DNC lookup failed — refusing to treat unchecked numbers as dialable',
      );
      throw new DncUnavailableError(
        'The Do Not Call list could not be checked. No numbers were treated as dialable.',
        err,
      );
    }
  }

  /**
   * Which list each suppressed number is on (its widest entry's scope), for the
   * roster import's wording only. NOT a gate: {@link filterSuppressed} decides; a
   * number it suppressed and this cannot place is still suppressed. Throws on a
   * lookup failure like any read; the caller decides what a missing label costs.
   */
  async suppressionScopes(
    scope: DncLookupScope,
    phones: readonly string[],
  ): Promise<Map<string, 'tenant' | 'account' | 'campaign'>> {
    return dncRepository.findSuppressionScopes(scope, phones);
  }

  /** The list, each entry with the words its scope is named by (DS7). */
  async list(filter: DncListFilter): Promise<{ entries: DncListedEntry[]; total: number }> {
    const { entries, total } = await dncRepository.list(filter);
    const names = entries.length > 0 ? await dncRepository.describeScopes(filter.tenantId, entries) : new Map();
    return {
      entries: entries.map((entry) => ({
        ...entry,
        ...(names.get(entry.id) ?? {
          scope: dncEntryScope(entry), scope_account_id: entry.account_id, account_name: null, campaign_name: null,
        }),
      })),
      total,
    };
  }

  async getById(id: string, tenantId: string): Promise<DncEntryRecord | null> {
    return dncRepository.findById(id, tenantId);
  }

  /**
   * Remove one entry. Returns the removed row, or null when there was nothing to
   * remove for this tenant (or, with `accountScope` set, nothing owned by that
   * account — a tenant-wide or sibling-account entry reports the same "nothing
   * to remove" as a genuinely missing id, which is the point: the route
   * answers both with an identical 404).
   *
   * **Removal is the compliance-dangerous direction** — it makes a number
   * dialable again — which is why its route floors at `account_admin`
   * (`agency.dnc.manage`) while an agent's mark-DNC floors at `agent`. Adding
   * over-blocks at worst; removing under-blocks.
   *
   * `accountScope` is `undefined` for a tenant-wide caller. The removal is a soft delete (SEC101):
   * the row is kept in `dnc_entry_removals` with `opts.removedBy`.
   */
  async remove(
    id: string,
    tenantId: string,
    accountScope?: string,
    opts: { client?: Pick<PoolClient, 'query'>; removedBy?: string | null } = {},
  ): Promise<DncEntryRecord | null> {
    // SEC101: a soft delete, on the caller's transaction when it passes one (the route writes the
    // removal's audit row beside it, SEC104).
    const removed = await dncRepository.deleteById(id, tenantId, accountScope, { ...opts, via: 'dnc_page' });
    if (!removed) return null;

    // Never the number (SEC110): the entry id finds it in `dnc_entry_removals`.
    log.info(
      {
        tenantId,
        entryId: id,
        accountId: removed.entry.account_id,
        campaignId: removed.entry.campaign_id,
      },
      'DNC entry removed',
    );

    return removed.entry;
  }
}

export const dncService = new DncService();
