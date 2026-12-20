import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { sessionMiddleware } from '../../auth/session.middleware.js';
import { tenantContextMiddleware } from '../middleware/tenant-context.middleware.js';
import { requirePermission } from '../../rbac/rbac.middleware.js';
import { accountRepository } from '@magick-agency/db/repositories/account.repository';
import { dncPhoneSearch, dncService, DNC_ADD_MAX_NUMBERS } from '../../dnc/dnc.service.js';
import { DNC_SOURCES, DncEntryLockedError, dncScopeLabel, dncScopeUuid } from '../../dnc/dnc.repository.js';
import {
  DNC_ENTRY_SCOPES,
  DNC_ERASURE_LOCKED_CODE,
  DNC_ERASURE_LOCKED_MESSAGE,
  DNC_WRITABLE_SOURCES,
  type DncEntryScope,
} from '@magick-agency/contracts/api/agency/dnc';
import { agencyCampaignRepository } from '../../db/repositories/agency.repository.js';
import { createChildLogger } from '@magick-agency/observability';
import { platformAuditLogger } from '../../audit/platform/audit-logger.js';
import { requestAuditActor } from '../../audit/platform/audit-actor.js';
import { parseOr400 } from './helpers/parse-or-400.js';
import { getPool } from '@magick-agency/db';
import { withTransaction } from '@magick-agency/db/utils/transaction';
import { auditNumberHash } from '../../audit/number-hash.js';

const log = createChildLogger({ component: 'dnc-routes' });

/**
 * `/dnc` — the Do Not Call list.
 *
 * **Served directly, not through `callCore`.** DNC is compliance state in
 * `dnc_entries`, and the dial-time check reads that table directly
 * (`DncRegistry.check`, decision B8), so every scope written here is enforced at
 * dial time.
 *
 * ── Two floors, not one ─────────────────────────────────────────────────────
 * Read is `viewer`; add and delete are `account_admin` (`agency.dnc.manage`).
 * Where they reach is the caller's MEMBERSHIP (DS2, DS3, DS6): a member of the whole
 * organisation reaches every scope; an account-scoped member reaches only what belongs
 * to their account (its account entries and its campaigns' entries) and can never add
 * or remove a tenant-wide ("every campaign") entry.
 * The agent-facing path is a different route entirely
 * (`POST /proxy/agency/attempts/:id/dnc`, floored at `agent`) and is
 * attempt-scoped: an agent suppresses the number on their own line, never an
 * arbitrary one, and never removes anything. See `@magick-agency/contracts/rbac`.
 *
 * The RBAC floors are the gate here; there is no product-level capability to
 * check, since every tenant here is an agency tenant.
 */

/**
 * Numbers arrive as an array even for a single add.
 *
 * One shape rather than two routes because the bulk path is the one that will be
 * used against a regulator list, and a separate single-number route is where the
 * two implementations drift — the single one grows normalisation the bulk one
 * lacks, or vice versa, and the difference is invisible until a number silently
 * fails to suppress.
 */
const addSchema = z.object({
  phone_numbers: z.array(z.string().min(1).max(40)).min(1).max(DNC_ADD_MAX_NUMBERS),
  /**
   * The scope, stated (DS1). The console always sends it; present, it must agree with the ids
   * below or the request is refused `invalid_dnc_scope`, so a client that lost a `campaign_id`
   * on the way cannot turn a one-campaign add into an every-campaign one. Absent, the ids decide
   * as they always did (neither ⇒ tenant-wide), for a caller that predates it.
   */
  scope: z.enum(DNC_ENTRY_SCOPES).optional(),
  /**
   * Omitted ⇒ tenant-wide. Every scope is enforced at dial time by the
   * `dnc_entries` read.
   *
   * BOTH scope fields use `dncScopeUuid()` rather than a bare `.uuid()`, and both
   * halves matter: `uq_dnc_scope` COALESCEs `account_id` and `campaign_id` to the
   * same sentinel, so either one spelled as the nil UUID produces an index key
   * identical to a tenant-wide row's while the row is not tenant-wide. A later
   * genuine tenant-wide add for that number then collides, writes nothing, and is
   * reported as an idempotent success. This is the bulk path too —
   * `phone_numbers` takes up to `DNC_ADD_MAX_NUMBERS` — so one sentinel scope on
   * one import can bury a whole regulator list's worth of numbers in a scope
   * nothing enforces at dial time.
   */
  account_id: dncScopeUuid().nullish(),
  campaign_id: dncScopeUuid().nullish(),
  // Never `erasure`: only an erasure writes it (SEC113).
  source: z.enum(DNC_WRITABLE_SOURCES).default('api'),
  reason: z.string().max(1000).optional(),
});

/**
 * `account_id` / `campaign_id` accept the literal string `'tenant'` to mean "rows
 * with a NULL scope". Absent means "any scope".
 *
 * A bare `?account_id=` (empty) would otherwise be indistinguishable from absent,
 * and "show me the tenant-wide rows" — the ones that block the number in every
 * campaign — is the single most useful filter here.
 */
const listSchema = z.object({
  /**
   * Typed text: a whole number in any common form, its last digits (at least 4), or a `+` (or
   * `00`) number cut short (`dncPhoneSearch`; too few digits is a 400 `search_too_short`, or
   * `search_prefix_too_short` for a `+` number short of its calling code and 4 more digits).
   */
  phone: z.string().min(1).max(40).optional(),
  account_id: z.union([z.literal('tenant'), z.string().uuid()]).optional(),
  campaign_id: z.union([z.literal('tenant'), z.string().uuid()]).optional(),
  /** Only entries of this reach (`dncEntryScope`): every campaign, an account, one campaign. */
  scope: z.enum(DNC_ENTRY_SCOPES).optional(),
  source: z.enum(DNC_SOURCES).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

/** `'tenant'` → null (IS NULL), a uuid → itself, absent → undefined (no filter). */
function scopeFilter(value: string | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  return value === 'tenant' ? null : value;
}

/**
 * The account this caller's membership is scoped to — `null` for tenant-wide
 * (or a key/membership that carries no per-account restriction at all).
 *
 * ── The hole this closes ────────────────────────────────────────────────────
 * `requirePermission('agency.dnc.manage'|'agency.dnc.read')` proves the
 * caller's ROLE and never looks at which account they belong to, and neither
 * `POST /dnc`'s body nor `GET /dnc`'s query is bound to the caller's own
 * membership anywhere else. An `account_admin` scoped to account A could
 * therefore: omit `account_id` to write a TENANT-WIDE suppression that blocks
 * dialing for every account, not just theirs; name account B to plant a
 * suppression there; or `GET /dnc?account_id=B` to read B's compliance list.
 *
 * `request.membership.account_id` is the authority, exactly as
 * `auditAccountScope` in `audit.routes.ts` uses it for `GET /audit-log` — never
 * `request.accountId`/`X-Account-Id`, which `tenantContextMiddleware` accepts
 * from an unauthenticated header and which an account-scoped membership need
 * not even have been asked to name (the tenant-context fallback resolves an
 * account-scoped caller's own membership even with no header at all).
 */
function callerAccountScope(request: FastifyRequest): string | null {
  return request.membership?.account_id ?? null;
}

/**
 * Does an account-scoped caller's own account match what they asked for?
 *
 * `requested` is `undefined` for "did not name a scope" (POST's default body,
 * GET's absent filter), `null` for an explicit tenant-wide ask (`account_id:
 * null`, or `?account_id=tenant`), or a uuid for a specific account.
 *
 * A tenant-wide membership (`callerAccountScope` returns `null`) may ask for
 * anything, including nothing — that is what "tenant-wide" means. An
 * account-scoped membership may ask for ONLY its own account: asking for
 * nothing, for the tenant, or for a sibling account are all refused, because
 * "say nothing" on the write path silently produces the tenant-wide row this
 * guards against, and the other two are exactly the cross-account read/write.
 */
function accountScopeAllows(request: FastifyRequest, requested: string | null | undefined): boolean {
  const callerAccountId = callerAccountScope(request);
  return callerAccountId === null || requested === callerAccountId;
}

/**
 * Does a stated `scope` agree with the ids sent beside it (DS1)? `tenant` names neither,
 * `account` an account and no campaign, `campaign` a campaign (an account beside it is checked
 * against the campaign's own below). Absent: nothing to agree with.
 */
function dncScopeAgrees(
  scope: DncEntryScope | undefined,
  ids: { account_id?: string | null | undefined; campaign_id?: string | null | undefined },
): boolean {
  const account = ids.account_id != null;
  const campaign = ids.campaign_id != null;
  switch (scope) {
    case undefined: return true;
    case 'tenant': return !account && !campaign;
    case 'account': return account && !campaign;
    case 'campaign': return campaign;
  }
}

/** The answer for a campaign the caller may not add to: the same as one that does not exist. */
const CAMPAIGN_NOT_FOUND = { error: 'Not Found', code: 'campaign_not_found', message: 'Campaign not found' } as const;

export async function dncRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', sessionMiddleware);
  app.addHook('preHandler', tenantContextMiddleware);

  /** GET /dnc — the list, newest first. */
  app.get('/', {
    preHandler: requirePermission('agency.dnc.read'),
  }, async (request, reply) => {
    const parsed = parseOr400(listSchema, request.query ?? {}, reply, 'agency');
    if (!parsed) return reply;
    const q = parsed.data;

    // An account-scoped caller may only ever list their OWN account's rows —
    // `?account_id=<sibling>` or `?account_id=tenant` (the raw tenant-wide set)
    // are refused rather than silently narrowed, so the caller learns their
    // filter was rejected instead of quietly seeing a different account's data
    // than the one they asked for. Omitting the filter is not a mismatch: it is
    // FORCED to the caller's own account below, which is what makes a plain
    // `GET /dnc` safe for an account-scoped viewer to call at all.
    //
    // What the list FORCES for an account-scoped caller is ownership (DS6): the entries that
    // belong to their account, i.e. its account entries AND its campaigns' entries (a campaign
    // entry is stored with no account, so a forced `account_id = <own>` hid every mark made on
    // the account's own campaigns). Tenant-wide entries are not theirs to list (`scope=tenant` is
    // refused like `account_id=tenant`).
    const callerAccountId = callerAccountScope(request);
    const requestedAccountId = scopeFilter(q.account_id);
    if (callerAccountId !== null && requestedAccountId !== undefined && requestedAccountId !== callerAccountId) {
      return reply.code(403).send({
        error: 'Forbidden',
        message: 'account_id does not match your account-scoped membership',
      });
    }
    if (callerAccountId !== null && q.scope === 'tenant') {
      return reply.code(403).send({
        error: 'Forbidden',
        message: 'Entries for every campaign are listed only for members of the whole organisation',
      });
    }

    // Too few digits is refused rather than run: one digit read a tenth of the list.
    const phone = q.phone !== undefined ? dncPhoneSearch(q.phone) : undefined;
    if (phone && !phone.ok) {
      return reply.code(400).send({ error: 'Bad Request', code: phone.code, message: phone.message });
    }

    const { entries, total } = await dncService.list({
      tenantId: request.tenantId!,
      ...(phone ? { phone: phone.search } : {}),
      ...(callerAccountId !== null ? { ownerAccountId: callerAccountId } : {}),
      ...(requestedAccountId !== undefined ? { accountId: requestedAccountId } : {}),
      ...(scopeFilter(q.campaign_id) !== undefined ? { campaignId: scopeFilter(q.campaign_id) } : {}),
      ...(q.scope !== undefined ? { scope: q.scope } : {}),
      ...(q.source !== undefined ? { source: q.source } : {}),
      limit: q.limit,
      offset: q.offset,
    });

    return reply.code(200).send({ entries, total, limit: q.limit, offset: q.offset });
  });

  /**
   * POST /dnc — add numbers.
   *
   * Answers **200, not 201**, and always with a per-number breakdown, because a
   * bulk add is normally partially redundant: an operator re-uploading a
   * regulator list wants "412 added, 88 already on the list, 3 invalid", and a
   * bare 201 would tell them nothing about the 91 rows that did not change.
   * Invalid numbers do not fail the request — they are reported, so one
   * mistyped row cannot discard 999 good ones.
   */
  app.post('/', {
    preHandler: requirePermission('agency.dnc.manage'),
  }, async (request, reply) => {
    const parsed = parseOr400(addSchema, request.body ?? {}, reply, 'agency');
    if (!parsed) return reply;
    const body = parsed.data;

    if (!dncScopeAgrees(body.scope, body)) {
      return reply.code(400).send({
        error: 'Bad Request',
        code: 'invalid_dnc_scope',
        message: 'scope must agree with account_id and campaign_id: tenant names neither, account names an account, campaign names a campaign',
      });
    }

    /**
     * Where the rows go, decided ONCE here from the request and the caller's membership.
     *
     * - **One campaign** (`campaign_id`, DS2): one of this tenant's campaigns, in an account the
     *   caller manages (any, for a member of the whole organisation). Anything else, a foreign
     *   tenant's id, a sibling account's campaign or an id that names nothing, is the same 404,
     *   so the answer never says whether such a campaign exists. Stored the way an agent's mark
     *   is (`account_id NULL, campaign_id <id>`, `markDnc`), so the page and the station write one
     *   row for one scope and a re-add from either is `already_present`; an `account_id` sent
     *   beside it must be the campaign's own and is not stored (the campaign already names it).
     * - **One account** (`account_id`): the caller's own, or any of this tenant's for a member of
     *   the whole organisation.
     * - **Every campaign** (neither): only a member of the whole organisation (DS3). An
     *   account-scoped caller is refused, never narrowed: saying nothing must not write the
     *   widest row there is, and silently writing a narrower one would be a scope they did not ask
     *   for either.
     */
    const callerAccountId = callerAccountScope(request);
    let stored: { accountId: string | null; campaignId: string | null; coverAccountId: string | null | undefined };
    if (body.campaign_id != null) {
      const campaign = await agencyCampaignRepository.findById(body.campaign_id);
      if (
        !campaign
        || campaign.tenant_id !== request.tenantId
        || (callerAccountId !== null && campaign.account_id !== callerAccountId)
        || (body.account_id != null && body.account_id !== campaign.account_id)
      ) {
        return reply.code(404).send(CAMPAIGN_NOT_FOUND);
      }
      stored = { accountId: null, campaignId: campaign.id, coverAccountId: campaign.account_id };
    } else if (body.account_id != null) {
      if (!accountScopeAllows(request, body.account_id)) {
        return reply.code(403).send({
          error: 'Forbidden',
          message: 'account_id must match your account-scoped membership',
        });
      }
      /**
       * `account_id` must belong to THIS tenant. `dnc_entries.account_id` is
       * `REFERENCES accounts(id)` with no composite FK back to `tenant_id`
       * — the same shape `POST /users/invite`, credits
       * allocate, and the phone-number tag routes already document and fix.
       * A tenant-wide caller naming a foreign tenant's account id would write
       * a `dnc_entries` row this tenant does not own; dial-time suppression
       * lookups are tenant-scoped so it cannot suppress the OTHER tenant's
       * numbers, but it is the identical write-hygiene gap, so it gets the same guard.
       */
      const targetAccount = await accountRepository.findByIdInTenant(body.account_id, request.tenantId!);
      if (!targetAccount) {
        return reply.code(404).send({ error: 'Not Found', message: 'Account not found' });
      }
      stored = { accountId: body.account_id, campaignId: null, coverAccountId: body.account_id };
    } else {
      if (callerAccountId !== null) {
        return reply.code(403).send({
          error: 'Forbidden',
          message: 'Only a member of the whole organisation can block a number in every campaign: '
            + 'choose your account or one of its campaigns',
        });
      }
      stored = { accountId: null, campaignId: null, coverAccountId: undefined };
    }

    const storedRow = { account_id: stored.accountId, campaign_id: stored.campaignId };
    const auditAccountId = stored.accountId ?? stored.coverAccountId ?? null;

    // The rows and their audit row in ONE transaction (SEC104): a DNC add is security-critical,
    // so it never commits without its row, nor its row without it.
    const summary = await withTransaction(async (client) => {
      const written = await dncService.add({
        tenantId: request.tenantId!,
        ...(stored.accountId !== null ? { accountId: stored.accountId } : {}),
        ...(stored.campaignId !== null ? { campaignId: stored.campaignId } : {}),
        // DS4: a narrower add skips a number a wider entry already blocks there.
        ...(stored.coverAccountId !== undefined ? { coverAccountId: stored.coverAccountId } : {}),
        phoneNumbers: body.phone_numbers,
        source: body.source,
        ...(body.reason !== undefined ? { reason: body.reason } : {}),
        // Attribution is derived from the session, never from the body. A
        // client-supplied `added_by` would make the audit trail of who suppressed
        // a number self-reported.
        ...(request.user?.id ? { addedBy: request.user.id } : {}),
      }, { client });

      // Platform audit trail, distinct from the DNC-specific log line
      // above. No phone numbers in `details` — `phone_numbers` is PII and
      // `summary.results` carries `phone_e164` per row; only the count and the
      // per-outcome breakdown are recorded.
      await platformAuditLogger.logInTransaction(client, {
        tenant_id: request.tenantId!,
        ...(auditAccountId !== null
          ? { account_id: auditAccountId }
          : request.accountId ? { account_id: request.accountId } : {}),
        ...requestAuditActor(request),
        action: 'dnc_entry.created',
        resource_type: 'dnc_entry',
        ...(stored.campaignId !== null ? { campaign_id: stored.campaignId } : {}),
        details: {
          // The STORED scope, via the shared helper, never the request's ids: a campaign add
          // that named its account too stores the campaign alone, and the audit records the
          // reach the rows have. See `dncScopeLabel`.
          scope: dncScopeLabel(storedRow),
          source: body.source,
          requested: body.phone_numbers.length,
          added: written.added,
          already_present: written.already_present,
          already_covered: written.already_covered,
          invalid: written.invalid,
          ...(stored.campaignId !== null ? { campaign_id: stored.campaignId } : {}),
        },
      });
      return written;
    }, { pool: getPool() });

    return reply.code(200).send(summary);
  });

  /**
   * DELETE /dnc/:id — remove one entry, making the number dialable again.
   *
   * 404 rather than 403 for another tenant's id, OR for an entry outside an
   * account-scoped caller's own account (including a tenant-wide entry) — the
   * id is not a capability and whether it exists elsewhere is not this
   * caller's business to learn. An account-scoped caller un-suppressing a
   * TENANT-WIDE entry would make a number dialable for every account, not just
   * theirs, which is exactly the compliance-dangerous direction this route's
   * `account_admin` floor exists to gate.
   *
   * 409 `dnc_erasure_locked` for an entry an erasure keeps (SEC9a): one it wrote (`source:
   * 'erasure'`) or one it found already there and held (`erasure_held_at`, 0120). It keeps an erased
   * customer blocked, and nothing on this page takes it away. Only within the caller's
   * reach: a locked entry they could not remove anyway is the same 404 as any other.
   */
  app.delete<{ Params: { id: string } }>('/:id', {
    preHandler: requirePermission('agency.dnc.manage'),
  }, async (request, reply) => {
    const callerAccountId = callerAccountScope(request);
    // The soft delete (SEC101) and its audit row in ONE transaction (SEC104). The row carries a
    // keyed hash of the number (SEC102), never the number, so a later complaint can be matched to
    // this removal without the trail holding it.
    let removed: Awaited<ReturnType<typeof dncService.remove>>;
    try {
      removed = await withTransaction(async (client) => {
        const entry = await dncService.remove(
          request.params.id,
          request.tenantId!,
          callerAccountId ?? undefined,
          { client, removedBy: request.user?.id ?? null },
        );
        if (!entry) return null;
        await platformAuditLogger.logInTransaction(client, {
          tenant_id: request.tenantId!,
          ...(entry.account_id
            ? { account_id: entry.account_id }
            : request.accountId ? { account_id: request.accountId } : {}),
          ...requestAuditActor(request),
          action: 'dnc_entry.deleted',
          resource_type: 'dnc_entry',
          resource_id: entry.id,
          ...(entry.campaign_id ? { campaign_id: entry.campaign_id } : {}),
          details: {
            // Read from the deleted ROW, not from a request that carries no scope —
            // and through the same helper as the add, so an un-suppression can never
            // be recorded at a different reach than the suppression it reverses.
            scope: dncScopeLabel(entry),
            source: entry.source,
            number_hash: auditNumberHash(entry.phone_e164),
            ...(entry.campaign_id ? { campaign_id: entry.campaign_id } : {}),
          },
        });
        return entry;
      }, { pool: getPool() });
    } catch (err) {
      // An entry an erasure keeps holds the erased customer blocked (SEC9a): never removed here.
      if (err instanceof DncEntryLockedError) {
        return reply.code(409).send({ error: 'Conflict', code: DNC_ERASURE_LOCKED_CODE, message: DNC_ERASURE_LOCKED_MESSAGE });
      }
      throw err;
    }
    if (!removed) {
      return reply.code(404).send({ error: 'Not Found', message: 'DNC entry not found' });
    }

    log.info(
      { tenantId: request.tenantId, entryId: removed.id, actor: request.user?.id },
      'DNC entry removed via API',
    );

    return reply.code(200).send({ removed });
  });
}
