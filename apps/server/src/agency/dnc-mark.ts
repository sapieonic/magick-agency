import type { PoolClient } from 'pg';
import { createChildLogger } from '@magick-agency/observability';
import { normalizeE164 } from './dnc-registry.js';
import { dncRepository, dncScopeLabel, SCOPE_SENTINEL } from '../dnc/dnc.repository.js';
import { platformAuditLogger, type PlatformCreateAuditLogInput } from '../audit/platform/audit-logger.js';

const log = createChildLogger({ component: 'agency-dnc-mark' });

/**
 * ─── AGENCY DIALER — AN AGENT MARKING A CONTACT DNC ─────────────────────────
 *
 * Decision B8: the mark is ONE write of the `dnc_entries` row the dial-time check
 * ({@link DncRegistry.check}) reads, made by {@link markDnc} inside the same
 * transaction as the agent's attempt bookkeeping on `POST /agency/attempts/:id/dnc`
 * (the roster suppression and the optional disposition). There is one table and one
 * writer, so there is nothing to forward, retry or reconcile, and the written row is
 * read back rather than echoed. The `agency_dnc_outbox` table stays in the schema
 * unused; nothing here writes it.
 *
 * Every decision below is about the customer.
 *
 * ── The mark is ACCOUNT-SCOPED BY DEFAULT (SEC5, docs/security.md §1.1) ─────
 *
 * B8 made an agent's mark campaign-scoped by default; SEC5 supersedes that. A
 * customer who asks not to be called means us, not one campaign, and a
 * campaign-only row left every other campaign of the account free to ring them.
 * So every agent surface (the station's mark and its suppress outcomes, the soft
 * phone, inbound) passes {@link DncMarkRequest.accountScope}, the account the call
 * belongs to, and the row is written `account_id = <id>, campaign_id IS NULL`.
 * The dial-time check ({@link DncRegistry.check}) widens by scope, so the row
 * stops every campaign of that account dialling the number.
 *
 * A campaign-scoped row (`campaignId`, `account_id IS NULL, campaign_id = <id>`)
 * is still written when the station's request asks for `scope: 'campaign'`
 * explicitly (an older agent app, an API caller).
 *
 * ── …and the tenant-wide ESCALATION is still reachable, deliberately ─────────
 *
 * Omitting both `campaignId` and `accountScope` writes the tenant-wide row
 * (`account_id IS NULL AND campaign_id IS NULL`): the number is blocked in every
 * campaign the tenant runs, now and in future. The station's route allows it only
 * under `agency.dnc.manage` on a membership of the whole organisation (DS3); the
 * promise and the write have to be the same thing. Which scope happens is decided
 * ONCE, at the route, from the request's `scope` (absent ⇒ `account`, SEC5).
 *
 * ── The account is named by the SERVER, through `accountScope` only ─────────
 *
 * A caller that supplies an `accountId` is REFUSED (`refused: 'invalid_dnc_scope'`,
 * which the route maps to its 400 of the same name): the account a mark covers is
 * always the one the server resolved the call to, passed as
 * {@link DncMarkRequest.accountScope}, never a field a client could set. It is the
 * scope the untagged soft-phone pre-dial reads, and every campaign dial of that
 * account reads it too (`findSuppressed` widens by account). `accountScope` together
 * with a `campaignId` is refused (one scope per mark), and so is an `accountScope`
 * that is not a non-empty string: a row with no account and no campaign is the
 * tenant-wide escalation, which an empty account must never become (SEC5).
 *
 * The reserved nil UUID (`SCOPE_SENTINEL`) is refused as a campaign or account id
 * for the reason `dncScopeUuid` documents: it is the value `uq_dnc_scope`
 * COALESCEs a NULL scope to, so a row carrying it would collide with the
 * tenant-wide row and swallow a later escalation.
 *
 * ── The one thing that must not drift ────────────────────────────────────────
 *
 * The phone is normalized with {@link normalizeE164} — the SAME function
 * `DncRegistry.check` runs on both sides of its comparison, and the same one
 * `suppressByPhone` matches roster rows with — before it is stored. `+14155550100`
 * and `14155550100` are different strings to every index that stores them, so
 * writing a roster row's raw text would put a row on the list that nothing ever
 * matches: every log line reads as success and the customer keeps being called. A
 * number that is not usable E.164 is refused HERE and **no row is written**.
 *
 * ── Transaction and failure ──────────────────────────────────────────────────
 *
 * Without `deps.client` the write is its own single transaction and failure is
 * REPORTED, never thrown (`recorded: false`): a caller that has already taken the
 * contact off the roster must not answer a 5xx that tells the agent nothing
 * happened. With `deps.client` — how the station DNC route calls it — the insert
 * joins the CALLER's transaction (the mark beside its attempt bookkeeping,
 * decision B8) and a failure PROPAGATES so the
 * caller's transaction rolls the row back with everything else; swallowing it there
 * would commit a bookkeeping write whose DNC row is missing.
 */

export interface DncMarkRequest {
  tenantId: string;
  /**
   * The campaign the agent marked from — **present for a campaign-scoped mark,
   * absent for a tenant-wide escalation**. There is no third state: this field IS
   * the scope, and it is the only thing that decides it.
   *
   * Optional, and the omission is a STATEMENT rather than an absence of
   * information. `POST /agency/attempts/:id/dnc` always knows the campaign — it
   * resolved the attempt to get here — so a caller never omits this because it
   * could not find out. It omits it because the request asked for `scope:
   * 'tenant'`. The route defaults an ABSENT `scope` to `'campaign'`, so ignorance
   * still narrows rather than escalates. Do not make this required without moving
   * the escalation somewhere else first. (Since SEC5 the route's absent `scope` is
   * `'account'`, {@link accountScope}; this field is the explicit `'campaign'` mark.)
   */
  campaignId?: string;
  /**
   * NOT SUPPORTED on this path — see the module header. Present only so a caller
   * that tries to pass one is refused with `invalid_dnc_scope` rather than having
   * the field silently dropped (the failure class this module exists to avoid).
   * The account-scoped mark is {@link accountScope}.
   */
  accountId?: string | null;
  /**
   * The account the marked call belongs to, as the server resolved it (the module header;
   * every agent surface's default since SEC5). Writes `account_id = <id>, campaign_id IS NULL`.
   * Refused with a `campaignId` beside it, as the nil UUID, or when not a non-empty string.
   */
  accountScope?: string;
  /**
   * With {@link accountScope} only: the campaign whose call the account-wide mark came from
   * (SEC5), stored as `dnc_entries.origin_campaign_id` (0106) so Insights still counts the mark
   * under that campaign. A count, never a scope: the dial-time check does not read it. Ignored on
   * a campaign or tenant-wide mark. Not written when the account already held the number (the
   * existing row is kept as it is).
   */
  originCampaignId?: string;
  /** As stored on the roster row; normalized here, never trusted as-is. */
  phoneE164: string;
  /** Free text, stored on the entry. */
  reason?: string;
  /**
   * The user id of the human who marked it. Optional: this deliberately does NOT
   * substitute the attempt's reserved agent — on an audit record a
   * confidently-wrong actor is worse than a missing one.
   */
  addedBy?: string;
}

export interface DncMarkResult {
  /**
   * Did the `dnc_entries` row land, at whichever scope was asked for? True for an
   * already-present number — a redelivery found the number suppressed, and
   * reporting a failure would have an agent's second press look like it did not
   * work.
   */
  recorded: boolean;
  /** Distinguished for logs only; both outcomes are `recorded: true`. */
  alreadyPresent: boolean;
  /**
   * The normalized number that was actually written, or null when the roster row
   * is not usable E.164 at all (nothing written). The route echoes this to the
   * agent, so it says what was suppressed rather than what was typed.
   */
  phoneE164: string | null;
  /**
   * The row that is actually ON the list, read back from it — its id, and its
   * scope: `campaign_id` is its campaign and `account_id` its account (both null
   * for a tenant-wide entry). `null` for the whole field when nothing was written.
   * It is the row itself, so it cannot be a mirror of the request. On the
   * `alreadyPresent` path it is the PRE-EXISTING row.
   */
  written: { id: string; campaign_id: string | null; account_id: string | null } | null;
  /**
   * Set when the request itself was refused before anything was written.
   *
   * Unreachable from the one caller today. The station DNC route
   * (`api/routes/agency.routes.ts`) never passes an `accountId` and passes the campaign id it
   * resolved from the attempt (never the sentinel), and answers a bad client `scope` with its
   * own `400 invalid_dnc_scope` before calling this; it does not read this field. It is the
   * guard for any future caller (`test/unit/agency/dnc-mark.test.ts`).
   */
  refused?: 'invalid_dnc_scope';
}

export interface DncMarkDeps {
  /**
   * Join the caller's transaction instead of opening one. The caller owns BEGIN /
   * COMMIT / ROLLBACK and release; failures propagate (see the module header).
   */
  client?: PoolClient;
  /**
   * The `dnc_entry.created` row for a NEW entry, written on `client` in the same transaction
   * (docs/security.md SEC104): the entry and the row saying who listed the number commit or roll
   * back together. The caller builds it (each surface says what it was about: the attempt, the
   * soft-phone call, the inbound call); called only with `client` and only when this mark created
   * the entry, never for a number already listed at that scope.
   */
  auditCreated?: (written: NonNullable<DncMarkResult['written']>) => PlatformCreateAuditLogInput;
}

/**
 * Record a DNC entry, at the scope the request states — campaign-scoped when
 * `req.campaignId` is present, account-scoped when `req.accountScope` is (every
 * agent surface's default, SEC5), tenant-wide when neither is. One transaction. See
 * the module header for what happens on failure.
 */
export async function markDnc(
  req: DncMarkRequest,
  deps: DncMarkDeps = {},
): Promise<DncMarkResult> {
  if (
    (req.accountId !== undefined && req.accountId !== null) ||
    req.campaignId === SCOPE_SENTINEL ||
    (req.accountScope !== undefined && (
      req.campaignId !== undefined
      || req.accountScope === SCOPE_SENTINEL
      // SEC5: a null or empty account must never fall through to the tenant-wide row.
      || typeof req.accountScope !== 'string'
      || req.accountScope === ''
    ))
  ) {
    log.warn(
      { tenantId: req.tenantId, campaignId: req.campaignId, accountScoped: req.accountId != null || req.accountScope !== undefined },
      'DNC mark refused: an account mark names its account through accountScope alone, one scope per mark',
    );
    return {
      recorded: false, alreadyPresent: false, phoneE164: null, written: null,
      refused: 'invalid_dnc_scope',
    };
  }

  const phone = normalizeE164(req.phoneE164);

  if (!phone) {
    // Refusing here keeps the "what did we actually write" question answerable and
    // keeps a number nothing can ever match off the list.
    log.error(
      { tenantId: req.tenantId, campaignId: req.campaignId },
      'Contact phone is not usable E.164 — no DNC entry could be written',
    );
    return { recorded: false, alreadyPresent: false, phoneE164: null, written: null };
  }

  try {
    const { results } = await dncRepository.insertMany(
      {
        tenant_id: req.tenantId,
        // NULL unless this is an account-scoped mark (`accountScope`, SEC5).
        account_id: req.accountScope ?? null,
        // `?? null` stores the SCOPE, it does not paper over a missing value: an
        // absent `campaignId` is a tenant-wide escalation, and NULL is how the row
        // says so.
        campaign_id: req.campaignId ?? null,
        // SEC5: Insights' count of the campaign's marks; only beside an account scope.
        origin_campaign_id: req.accountScope !== undefined ? req.originCampaignId ?? null : null,
        source: 'agent',
        reason: req.reason ?? null,
        added_by: req.addedBy ?? null,
        phones: [phone],
      },
      deps.client ? { client: deps.client } : {},
    );
    const row = results[0]!;
    if (deps.client && deps.auditCreated && row.created) {
      await platformAuditLogger.logInTransaction(deps.client, deps.auditCreated({
        id: row.entry.id, campaign_id: row.entry.campaign_id, account_id: row.entry.account_id,
      }));
    }
    log.info(
      {
        tenantId: req.tenantId, campaignId: row.entry.campaign_id, entryId: row.entry.id,
        alreadyPresent: !row.created, scope: dncScopeLabel(row.entry),
      },
      // Inside a caller's transaction the row is not committed yet — the caller's COMMIT
      // (or ROLLBACK) decides — so the line says so.
      deps.client ? 'DNC entry written (in the caller\'s transaction, not yet committed)' : 'DNC entry recorded',
    );
    return {
      recorded: true,
      alreadyPresent: !row.created,
      phoneE164: phone,
      written: { id: row.entry.id, campaign_id: row.entry.campaign_id, account_id: row.entry.account_id },
    };
  } catch (err) {
    if (deps.client) throw err;
    // Postgres is unavailable or the statement failed. Nothing durable can be done
    // from here; say so at error rather than pretending a retry exists.
    log.error(
      { err, tenantId: req.tenantId, campaignId: req.campaignId, phoneE164: phone },
      'Could not write the DNC entry — the compliance entry is NOT recorded and will not be retried',
    );
    return { recorded: false, alreadyPresent: false, phoneE164: phone, written: null };
  }
}
