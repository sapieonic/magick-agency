/*
 * The account's link to MagickVoice (docs/integrations.md §2, MV4–MV12): connect, re-check,
 * replace the key, disconnect, and open the key for whoever sends (the automations' outbox).
 *
 * Every check goes through the `IntegrationTransport` port (`me`), never an HTTP client. The key
 * is checked for shape before anything is sent (MV7), checked with MagickVoice before anything is
 * stored (MV8), sealed with the server's credential sealer under a context of the tenant, the
 * link's id, `magickvoice` and the key version (MV5), and never logged or returned: callers see
 * its prefix only. Refusals are values, not throws: the routes turn them into the wire's codes.
 */
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  INTEGRATION_SIGNING_SECRET_PATTERN,
  INTEGRATION_SIGNING_SECRET_SHAPE_MESSAGE,
  MAGICKVOICE_KEY_PATTERN,
  MAGICKVOICE_KEY_PREFIX_LENGTH,
  type AgencyIntegrationCheckErrorCode,
  type AgencyIntegrationErrorCode,
  type AgencyIntegrationLink,
} from '@magick-agency/contracts/api/agency/integrations';
import type { CredentialSealer, SealContext } from '../../telephony/credentials/credential-sealer.js';
import type {
  AgencyIntegrationLinkRecord,
  AgencyIntegrationLinkRepository,
  IntegrationLinkIdentityColumns,
  IntegrationLinkScope,
} from '../../db/repositories/agency.repository.js';
import { createChildLogger } from '@magick-agency/observability';
import { safeEmit } from '../../utils/safe-emit.js';
import { trackIntegrationCheck as trackCheck, type IntegrationCheckKind } from '@magick-agency/observability/metrics/agency';
import { IntegrationTransportError, type IntegrationIdentity, type IntegrationTransport } from './integration-transport.js';
import { INTEGRATION_KEY_SHAPE_MESSAGE, integrationCheckMessage, isRetryableCheckCode } from './integration-messages.js';

export const MAGICKVOICE_PROVIDER = 'magickvoice' as const;

const log = createChildLogger({ component: 'integration-link' });

/** A metric is never worth the answer. */
function trackIntegrationCheck(...args: Parameters<typeof trackCheck>): void {
  safeEmit('integration-link', () => trackCheck(...args));
}

/** A refusal, in the wire's terms. */
export interface IntegrationRefusal {
  code: AgencyIntegrationErrorCode;
  message: string;
  /** The transport's code, on `integration_key_refused` and `integration_unavailable`. */
  reason?: AgencyIntegrationCheckErrorCode;
  retryable?: boolean;
  /** The link the refused request was about, when there is one (a refused Replace key). */
  linkId?: string;
}

/** What {@link IntegrationLinkService.openKey} answers: the key, or why there is none (MV41). */
export type OpenedIntegrationKey =
  /**
   * `keyRef` names the key without being it: `<link id>:<key version>`. A send records it, and a
   * send whose outcome was unclear is never made again under another (MV81).
   */
  | { kind: 'key'; apiKey: string; keyRef: string }
  | { kind: 'not_linked' }
  | { kind: 'link_failed' }
  | { kind: 'key_unreadable' };

export type IntegrationResult<T> = { ok: true; value: T } | { ok: false; refusal: IntegrationRefusal };

export interface IntegrationActor {
  tenantId: string;
  accountId: string;
  userId: string;
}

export interface IntegrationLinkServiceDeps {
  repo: Pick<AgencyIntegrationLinkRepository, 'findLive' | 'insert' | 'recordCheck' | 'replaceKey' | 'disconnect'>
    & Partial<Pick<AgencyIntegrationLinkRepository, 'setWebhookSecret' | 'clearWebhookSecret'>>;
  /** Null when no credential keyring is configured: nothing can be sealed or opened. */
  sealer: () => CredentialSealer | null;
  transport: () => IntegrationTransport;
  now?: () => Date;
}

const refusal = (code: AgencyIntegrationErrorCode, message: string, extra: Partial<IntegrationRefusal> = {}): { ok: false; refusal: IntegrationRefusal } =>
  ({ ok: false, refusal: { code, message, ...extra } });
const refuse = <T>(code: AgencyIntegrationErrorCode, message: string, extra: Partial<IntegrationRefusal> = {}): IntegrationResult<T> =>
  refusal(code, message, extra);

const STORE_UNAVAILABLE = 'Keys cannot be saved on this server yet. Contact support.';
const NOT_FOUND = 'This account is not connected to MagickVoice.';
const ALREADY = 'This account is already connected to MagickVoice. Replace the key or disconnect first.';
const CHANGED = 'The MagickVoice link was changed while this was being saved. Open the page again and retry.';
const NO_SECRET = 'No signing secret is saved for this link.';

/**
 * The seal's provider for a signing secret (MV108): not the key's `magickvoice`, so a sealed key can
 * never open as a secret, nor a secret as a key, even under the same link and version.
 */
export const SIGNING_SECRET_SEAL_PROVIDER = `${MAGICKVOICE_PROVIDER}.signing_secret`;

/** How long a secret a Replace secret displaced is still accepted (MV110). */
export const SIGNING_SECRET_GRACE_MS = 24 * 3600 * 1000;

/** A signing secret's fingerprint (MV108): the first 12 hex characters of its SHA-256. */
export function signingSecretFingerprint(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex').slice(0, 12);
}

/**
 * The prefix MagickVoice's events are posted under (MV106, MV111): the carrier webhooks' (the
 * limiter's `webhook` bucket). The receiver's route is registered under it (`agency.plugin.ts`) and
 * the receiver URL is built from it ({@link receiverUrlOf}): one definition for both.
 */
export const INTEGRATION_WEBHOOK_PREFIX = '/api/v1/webhooks';

/** The receiver's URL under the server's public base (MV106): the route `webhooks/integration-events.ts` serves. */
export function receiverUrlOf(baseUrl: string | null | undefined, linkId: string): string | null {
  return baseUrl ? `${baseUrl.replace(/\/+$/, '')}${INTEGRATION_WEBHOOK_PREFIX}/${MAGICKVOICE_PROVIDER}/${linkId}` : null;
}

/** The secrets a delivery may be signed with now (MV110): the current one, and the previous one in its grace. */
export type OpenedSigningSecrets =
  | { kind: 'secrets'; current: string; previous: string | null }
  | { kind: 'none' }
  | { kind: 'unreadable' };

/**
 * The key's prefix: always the first {@link MAGICKVOICE_KEY_PREFIX_LENGTH} characters of the
 * key that was checked (`mvk_live_` and six hex), whatever `/me` says its prefix is, so a reply
 * can never make the server store or show more of the key.
 */
function keyPrefix(apiKey: string): string {
  return apiKey.slice(0, MAGICKVOICE_KEY_PREFIX_LENGTH);
}

/** The longest a MagickVoice name is kept and shown here; a longer one is cut with an ellipsis. */
export const DISPLAY_NAME_MAX = 200;

/**
 * A name as MagickVoice sent it (an integration's, an account's, a tenant's), cut to
 * {@link DISPLAY_NAME_MAX} characters with an ellipsis for storage and display. MagickVoice
 * allows longer names than a page can show; a long one is never a reason to refuse a key (the
 * adapter refuses only past `MAX_NAME_LENGTH`). Cut by code point, so no half surrogate pair is kept.
 */
export function displayName(name: string): string {
  const chars = Array.from(name);
  return chars.length <= DISPLAY_NAME_MAX ? name : `${chars.slice(0, DISPLAY_NAME_MAX - 1).join('').trimEnd()}…`;
}

function identityColumns(apiKey: string, identity: IntegrationIdentity): IntegrationLinkIdentityColumns {
  return {
    externalIntegrationId: identity.integration.id,
    externalIntegrationName: displayName(identity.integration.name),
    externalAccountId: identity.account.id,
    externalAccountName: displayName(identity.account.name),
    externalTenantId: identity.tenant.id,
    externalTenantName: displayName(identity.tenant.name),
    externalKeyId: identity.key.id,
    keyPrefix: keyPrefix(apiKey),
    scopes: identity.scopes,
    capabilities: identity.capabilities,
  };
}

/**
 * The link as the wire shows it. A disconnected link is never shown. `receiverBaseUrl` is this
 * server's public base for MagickVoice's events (`AGENCY_MAGICKVOICE_WEBHOOK_BASE_URL`, MV106).
 */
export function toWireLink(row: AgencyIntegrationLinkRecord, receiverBaseUrl: string | null = null, now: Date = new Date()): AgencyIntegrationLink {
  const code = row.last_error_code as AgencyIntegrationCheckErrorCode | null;
  return {
    id: row.id,
    provider: row.provider,
    status: row.status === 'failed' ? 'failed' : 'connected',
    integration: { id: row.external_integration_id, name: row.external_integration_name },
    account: { id: row.external_account_id, name: row.external_account_name },
    key_prefix: row.key_prefix,
    key_version: row.key_version,
    scopes: row.scopes,
    capabilities: row.capabilities,
    last_verified_at: row.last_verified_at ? row.last_verified_at.toISOString() : null,
    last_checked_at: row.last_checked_at.toISOString(),
    last_error: code ? { code, message: integrationCheckMessage(code), retryable: isRetryableCheckCode(code) } : null,
    connected_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
    webhook: {
      receiver_url: receiverUrlOf(receiverBaseUrl, row.id),
      secret: row.webhook_secret_fingerprint && row.webhook_secret_set_at
        ? { fingerprint: row.webhook_secret_fingerprint, set_at: row.webhook_secret_set_at.toISOString() }
        : null,
      previous_secret_until: row.webhook_previous_secret_until && row.webhook_previous_secret_until > now
        ? row.webhook_previous_secret_until.toISOString()
        : null,
    },
  };
}

/**
 * A passing failure: MagickVoice unreachable, slow, busy or unreadable; it says nothing about the
 * key. The error's own `retryable`, and `unexpected_response` whatever its status (as
 * `isRetryableCheckCode` reads a stored code, MV10).
 */
export function isPassing(err: IntegrationTransportError): boolean {
  return err.retryable || err.code === 'unexpected_response';
}

/**
 * A failure of a call to MagickVoice, as the link routes and the rule editor's reads refuse it (MV9,
 * MV80): `integration_unavailable` when it is passing, else `integration_key_refused`, with the
 * transport's code as `reason` and the server's own words (never MagickVoice's message). Anything
 * not the port's is an unreadable answer, passing.
 */
export function transportRefusal(err: unknown, extra: Pick<IntegrationRefusal, 'linkId'> = {}): IntegrationRefusal {
  const error = err instanceof IntegrationTransportError
    ? err
    : new IntegrationTransportError({ code: 'unexpected_response', message: 'not the port\'s error', retryable: true });
  const passing = isPassing(error);
  return {
    code: passing ? 'integration_unavailable' : 'integration_key_refused',
    message: integrationCheckMessage(error.code),
    reason: error.code,
    retryable: passing,
    ...extra,
  };
}

/** A transport failure, as a refusal of a key that was pasted (connect, replace). */
function keyRefusal(err: IntegrationTransportError, extra: Pick<IntegrationRefusal, 'linkId'> = {}): { ok: false; refusal: IntegrationRefusal } {
  return { ok: false, refusal: transportRefusal(err, extra) };
}

/** The key a link holds now, named without being it: `<link id>:<key version>` (MV81). */
function keyRefOf(link: AgencyIntegrationLinkRecord): string {
  return `${link.id}:${link.key_version}`;
}

/** Whether MagickVoice places the key on the link's own integration and account (MV10, MV11). */
function sameLink(identity: IntegrationIdentity, link: AgencyIntegrationLinkRecord): boolean {
  return identity.integration.id === link.external_integration_id && identity.account.id === link.external_account_id;
}

export class IntegrationLinkService {
  private readonly now: () => Date;

  constructor(private readonly deps: IntegrationLinkServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  private scope(actor: Pick<IntegrationActor, 'tenantId' | 'accountId'>): IntegrationLinkScope {
    return { tenantId: actor.tenantId, accountId: actor.accountId, provider: MAGICKVOICE_PROVIDER };
  }

  private sealContext(tenantId: string, linkId: string, version: number): SealContext {
    return { tenantId, credentialId: linkId, provider: MAGICKVOICE_PROVIDER, secretVersion: version };
  }

  /**
   * Asks MagickVoice who the key is. A transport failure is logged at warn with its code, status,
   * request id, the link (when there is one) and the tenant and account, never the key. Any other
   * throw is a bug and propagates.
   */
  private async identify(
    apiKey: string,
    context: { kind: IntegrationCheckKind; tenantId: string; accountId: string; linkId: string | null },
  ): Promise<{ ok: true; identity: IntegrationIdentity } | { ok: false; error: IntegrationTransportError }> {
    try {
      return { ok: true, identity: await this.deps.transport().me(apiKey) };
    } catch (err) {
      if (!(err instanceof IntegrationTransportError)) throw err;
      log.warn({
        kind: context.kind,
        code: err.code,
        status: err.status,
        requestId: err.requestId,
        retryable: err.retryable,
        linkId: context.linkId,
        tenantId: context.tenantId,
        accountId: context.accountId,
      }, 'MagickVoice key check failed');
      return { ok: false, error: err };
    }
  }

  /** The account's live link, or null. */
  async get(actor: Pick<IntegrationActor, 'tenantId' | 'accountId'>): Promise<AgencyIntegrationLinkRecord | null> {
    return this.deps.repo.findLive(this.scope(actor));
  }

  /** Connect: check the key's shape, then with MagickVoice, then seal and store it (MV7, MV8). */
  async connect(actor: IntegrationActor, apiKey: string): Promise<IntegrationResult<AgencyIntegrationLinkRecord>> {
    if (!MAGICKVOICE_KEY_PATTERN.test(apiKey)) return refuse('integration_key_invalid', INTEGRATION_KEY_SHAPE_MESSAGE);
    const sealer = this.deps.sealer();
    if (!sealer) return refuse('integration_store_unavailable', STORE_UNAVAILABLE);
    // Cheap early answer; the unique index is the real guard (two connects at once).
    if (await this.deps.repo.findLive(this.scope(actor))) return refuse('integration_already_connected', ALREADY);

    const checked = await this.identify(apiKey, { kind: 'connect', tenantId: actor.tenantId, accountId: actor.accountId, linkId: null });
    if (!checked.ok) {
      trackIntegrationCheck('connect', isPassing(checked.error) ? 'unavailable' : 'refused');
      return keyRefusal(checked.error);
    }
    trackIntegrationCheck('connect', 'ok');

    const id = randomUUID();
    const sealed = await sealer.seal({ api_key: apiKey }, this.sealContext(actor.tenantId, id, 1));
    const inserted = await this.deps.repo.insert({
      id,
      ...this.scope(actor),
      identity: identityColumns(apiKey, checked.identity),
      sealed,
      userId: actor.userId,
      checkedAt: this.now(),
    });
    if (!inserted.ok) return refuse('integration_already_connected', ALREADY);
    return { ok: true, value: inserted.row };
  }

  /**
   * Re-check: the stored key with MagickVoice, the result written onto the link (MV10). Success:
   * `connected`, what MagickVoice said refreshed. MagickVoice refused, or the key is now for
   * another integration or account: `failed`. Unreachable, slow or busy: the status is kept and
   * the error recorded. Always answers the link as it now stands.
   */
  async verify(actor: IntegrationActor): Promise<IntegrationResult<AgencyIntegrationLinkRecord>> {
    const link = await this.deps.repo.findLive(this.scope(actor));
    if (!link) return refuse('integration_not_found', NOT_FOUND);
    const write = { ...this.scope(actor), linkId: link.id, expectedVersion: link.key_version, userId: actor.userId, checkedAt: this.now() };

    const opened = await this.openSealed(link);
    let result;
    if (opened === 'no_store') {
      return refuse('integration_store_unavailable', STORE_UNAVAILABLE);
    } else if (opened === 'unreadable') {
      log.warn({ kind: 'verify', linkId: link.id, tenantId: actor.tenantId, accountId: actor.accountId }, 'MagickVoice key could not be opened (its master key is not in the keyring)');
      trackIntegrationCheck('verify', 'unreadable');
      result = await this.deps.repo.recordCheck(write, { ok: false, errorCode: 'key_unreadable', final: true });
    } else {
      const checked = await this.identify(opened, { kind: 'verify', tenantId: actor.tenantId, accountId: actor.accountId, linkId: link.id });
      if (!checked.ok) {
        const passing = isPassing(checked.error);
        trackIntegrationCheck('verify', passing ? 'unavailable' : 'refused');
        result = await this.deps.repo.recordCheck(write, { ok: false, errorCode: checked.error.code, final: !passing });
      } else if (!sameLink(checked.identity, link)) {
        trackIntegrationCheck('verify', 'mismatch');
        result = await this.deps.repo.recordCheck(write, { ok: false, errorCode: 'integration_mismatch', final: true });
      } else {
        trackIntegrationCheck('verify', 'ok');
        result = await this.deps.repo.recordCheck(write, { ok: true, identity: identityColumns(opened, checked.identity) });
      }
    }
    if (result.ok) return { ok: true, value: result.row };
    // Replaced or disconnected meanwhile: what stands now is the answer.
    const now = await this.deps.repo.findLive(this.scope(actor));
    return now ? { ok: true, value: now } : refuse('integration_not_found', NOT_FOUND);
  }

  /**
   * Replace key: the new key is checked first and must be for the SAME MagickVoice integration
   * and account as the link (MV11); then it is sealed under the next version and replaces the
   * old one. A refused key changes nothing: the old key stays.
   */
  async rotate(actor: IntegrationActor, apiKey: string): Promise<IntegrationResult<{ row: AgencyIntegrationLinkRecord; previousPrefix: string }>> {
    if (!MAGICKVOICE_KEY_PATTERN.test(apiKey)) return refuse('integration_key_invalid', INTEGRATION_KEY_SHAPE_MESSAGE);
    const sealer = this.deps.sealer();
    if (!sealer) return refuse('integration_store_unavailable', STORE_UNAVAILABLE);
    const link = await this.deps.repo.findLive(this.scope(actor));
    if (!link) return refuse('integration_not_found', NOT_FOUND);

    const checked = await this.identify(apiKey, { kind: 'rotate', tenantId: actor.tenantId, accountId: actor.accountId, linkId: link.id });
    if (!checked.ok) {
      trackIntegrationCheck('rotate', isPassing(checked.error) ? 'unavailable' : 'refused');
      return keyRefusal(checked.error, { linkId: link.id });
    }
    if (!sameLink(checked.identity, link)) {
      trackIntegrationCheck('rotate', 'mismatch');
      return refuse(
        'integration_mismatch',
        `This key is for a different MagickVoice integration or account. Paste a key made for ${link.external_integration_name} `
          + `on ${link.external_account_name}, or disconnect and connect again.`,
        { linkId: link.id },
      );
    }
    trackIntegrationCheck('rotate', 'ok');

    const version = link.key_version + 1;
    const sealed = await sealer.seal({ api_key: apiKey }, this.sealContext(actor.tenantId, link.id, version));
    const replaced = await this.deps.repo.replaceKey(
      { ...this.scope(actor), linkId: link.id, expectedVersion: link.key_version, userId: actor.userId, checkedAt: this.now() },
      identityColumns(apiKey, checked.identity),
      sealed,
    );
    if (!replaced.ok) return refuse('integration_changed', CHANGED, { linkId: link.id });
    return { ok: true, value: { row: replaced.row, previousPrefix: link.key_prefix } };
  }

  /** Disconnect: ends the link and erases its key here. It does not revoke the key on MagickVoice (MV12). */
  async disconnect(actor: IntegrationActor): Promise<IntegrationResult<AgencyIntegrationLinkRecord>> {
    const ended = await this.deps.repo.disconnect({ ...this.scope(actor), userId: actor.userId });
    return ended ? { ok: true, value: ended } : refuse('integration_not_found', NOT_FOUND);
  }

  /**
   * Save or replace the signing secret MagickVoice signs this link's events with (MV108, MV110):
   * its shape checked first, then sealed under the link's next secret version with its own seal
   * context ({@link SIGNING_SECRET_SEAL_PROVIDER}). A secret already saved stays accepted for
   * {@link SIGNING_SECRET_GRACE_MS}, so MagickVoice can be changed before or after; only the one just
   * replaced: a second Replace inside the grace drops the first secret at once (MV110). The same
   * secret saved again changes nothing (`unchanged`): the saved one is opened and compared whole, in
   * constant time, never by its short fingerprint. Nothing is sent to MagickVoice.
   * `previousFingerprint`: the replaced secret's fingerprint, for the audit.
   */
  async setSigningSecret(actor: IntegrationActor, secret: string): Promise<IntegrationResult<{
    row: AgencyIntegrationLinkRecord; replaced: boolean; unchanged: boolean; previousFingerprint: string | null;
  }>> {
    if (!INTEGRATION_SIGNING_SECRET_PATTERN.test(secret)) return refuse('integration_signing_secret_invalid', INTEGRATION_SIGNING_SECRET_SHAPE_MESSAGE);
    const sealer = this.deps.sealer();
    if (!sealer) return refuse('integration_store_unavailable', STORE_UNAVAILABLE);
    const link = await this.deps.repo.findLive(this.scope(actor));
    if (!link) return refuse('integration_not_found', NOT_FOUND);
    const fingerprint = signingSecretFingerprint(secret);
    if (await this.isCurrentSigningSecret(link, secret)) {
      return { ok: true, value: { row: link, replaced: false, unchanged: true, previousFingerprint: null } };
    }
    const version = link.webhook_secret_version + 1;
    const sealed = await sealer.seal({ signing_secret: secret }, this.secretContext(link.tenant_id, link.id, version));
    const saved = await this.repo('setWebhookSecret')(
      { ...this.scope(actor), linkId: link.id, expectedSecretVersion: link.webhook_secret_version, userId: actor.userId },
      sealed, fingerprint, new Date(this.now().getTime() + SIGNING_SECRET_GRACE_MS),
    );
    if (!saved.ok) return refuse('integration_changed', CHANGED, { linkId: link.id });
    const replaced = link.webhook_secret_ciphertext !== null;
    return { ok: true, value: { row: saved.row, replaced, unchanged: false, previousFingerprint: replaced ? link.webhook_secret_fingerprint : null } };
  }

  /**
   * Whether `secret` is the link's saved current secret: opened and compared whole with
   * `timingSafeEqual` (equal lengths first). A secret that will not open here is not the same one,
   * so the save goes ahead and seals the new one.
   */
  private async isCurrentSigningSecret(link: AgencyIntegrationLinkRecord, secret: string): Promise<boolean> {
    const opened = await this.openSigningSecrets(link);
    if (opened.kind !== 'secrets') return false;
    const a = Buffer.from(opened.current, 'utf8');
    const b = Buffer.from(secret, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /** Remove secret (MV109): both secrets erased; events are refused until one is saved. Never needs the flag. */
  async clearSigningSecret(actor: IntegrationActor): Promise<IntegrationResult<{ row: AgencyIntegrationLinkRecord; removedFingerprint: string | null }>> {
    const link = await this.deps.repo.findLive(this.scope(actor));
    if (!link) return refuse('integration_not_found', NOT_FOUND);
    const cleared = await this.repo('clearWebhookSecret')({ ...this.scope(actor), userId: actor.userId });
    // The removed secret's fingerprint, for the audit, from the link as it was just read.
    return cleared
      ? { ok: true, value: { row: cleared, removedFingerprint: link.webhook_secret_fingerprint } }
      : refuse('integration_signing_secret_not_found', NO_SECRET, { linkId: link.id });
  }

  /**
   * The secrets a delivery to `link` may be signed with now (MV110): the current one, and the one it
   * replaced while its grace lasts. `none` when no secret is saved; `unreadable` when the keyring
   * cannot open it (no keyring, or its master key left it). Never logged or returned to a client.
   */
  async openSigningSecrets(link: AgencyIntegrationLinkRecord): Promise<OpenedSigningSecrets> {
    if (!link.webhook_secret_ciphertext || !link.webhook_secret_wrapped_dek || !link.webhook_secret_kek_id) return { kind: 'none' };
    const sealer = this.deps.sealer();
    if (!sealer) return { kind: 'unreadable' };
    const open = async (sealed: { kekId: string; wrappedDek: Buffer; ciphertext: Buffer }, version: number): Promise<string | null> => {
      try {
        const value = (await sealer.open(sealed, this.secretContext(link.tenant_id, link.id, version)))['signing_secret'];
        return typeof value === 'string' && INTEGRATION_SIGNING_SECRET_PATTERN.test(value) ? value : null;
      } catch {
        return null;
      }
    };
    const current = await open(
      { kekId: link.webhook_secret_kek_id, wrappedDek: link.webhook_secret_wrapped_dek, ciphertext: link.webhook_secret_ciphertext },
      link.webhook_secret_version,
    );
    if (current === null) return { kind: 'unreadable' };
    const inGrace = link.webhook_previous_secret_until !== null && link.webhook_previous_secret_until > this.now()
      && link.webhook_previous_secret_ciphertext && link.webhook_previous_secret_wrapped_dek && link.webhook_previous_secret_kek_id
      && link.webhook_previous_secret_version !== null;
    const previous = inGrace
      ? await open({
        kekId: link.webhook_previous_secret_kek_id!, wrappedDek: link.webhook_previous_secret_wrapped_dek!, ciphertext: link.webhook_previous_secret_ciphertext!,
      }, link.webhook_previous_secret_version!)
      : null;
    return { kind: 'secrets', current, previous };
  }

  private secretContext(tenantId: string, linkId: string, version: number): SealContext {
    return { tenantId, credentialId: linkId, provider: SIGNING_SECRET_SEAL_PROVIDER, secretVersion: version };
  }

  /** A repository method the secret routes need (optional in the deps so older doubles still fit). */
  private repo<K extends 'setWebhookSecret' | 'clearWebhookSecret'>(name: K): NonNullable<IntegrationLinkServiceDeps['repo'][K]> {
    const fn = this.deps.repo[name];
    if (!fn) throw new Error(`the link repository has no ${name}`);
    return fn.bind(this.deps.repo) as NonNullable<IntegrationLinkServiceDeps['repo'][K]>;
  }

  /**
   * The account's live link as a reference, without opening its key (one indexed read): the same
   * `keyRef` `openKey` answers, or why there is none. The rule editor's cache is keyed on it, so a
   * disconnect, a reconnect or a Replace key is seen at once (MV80).
   */
  async linkRef(actor: Pick<IntegrationActor, 'tenantId' | 'accountId'>): Promise<{ kind: 'ok'; keyRef: string } | { kind: 'not_linked' } | { kind: 'link_failed' }> {
    const live = await this.liveLink(actor);
    return 'kind' in live ? live : { kind: 'ok', keyRef: keyRefOf(live) };
  }

  /**
   * The live, connected link's key in the clear, for whoever sends to MagickVoice (the
   * automations' outbox), or why there is none (MV41): `not_linked` (the account has no live
   * link), `link_failed` (a link whose last check failed: an admin's fix on MagickVoice and a
   * re-check bring it back), `key_unreadable` (no keyring here, or the saved key does not open
   * with it: an operator's fix). The key must not be logged or stored by the caller.
   */
  async openKey(actor: Pick<IntegrationActor, 'tenantId' | 'accountId'>): Promise<OpenedIntegrationKey> {
    const live = await this.liveLink(actor);
    if ('kind' in live) return live;
    const opened = await this.openSealed(live);
    return opened === 'no_store' || opened === 'unreadable'
      ? { kind: 'key_unreadable' }
      : { kind: 'key', apiKey: opened, keyRef: keyRefOf(live) };
  }

  /** The account's live link when it is connected, or why there is none to use. */
  private async liveLink(actor: Pick<IntegrationActor, 'tenantId' | 'accountId'>): Promise<AgencyIntegrationLinkRecord | { kind: 'not_linked' } | { kind: 'link_failed' }> {
    const link = await this.deps.repo.findLive(this.scope(actor));
    if (!link) return { kind: 'not_linked' };
    if (link.status !== 'connected') return { kind: 'link_failed' };
    return link;
  }

  private async openSealed(link: AgencyIntegrationLinkRecord): Promise<string | 'no_store' | 'unreadable'> {
    const sealer = this.deps.sealer();
    if (!sealer) return 'no_store';
    if (!link.key_ciphertext || !link.key_wrapped_dek || !link.key_kek_id) return 'unreadable';
    try {
      const secret = await sealer.open(
        { kekId: link.key_kek_id, wrappedDek: link.key_wrapped_dek, ciphertext: link.key_ciphertext },
        this.sealContext(link.tenant_id, link.id, link.key_version),
      );
      const apiKey = secret['api_key'];
      return typeof apiKey === 'string' && MAGICKVOICE_KEY_PATTERN.test(apiKey) ? apiKey : 'unreadable';
    } catch {
      return 'unreadable';
    }
  }
}
