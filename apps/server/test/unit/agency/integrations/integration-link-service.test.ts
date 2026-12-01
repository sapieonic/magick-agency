import { randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * `IntegrationLinkService`'s observability (docs/integrations.md §2, MV14): every key check
 * counted by kind and outcome (`agency_integration_checks_total`), and every transport failure
 * logged at warn with its code, status, request id, the link and the tenant, never the key.
 * The repository is an in-memory stand-in; its SQL is the integration suite's.
 */

const mocks = vi.hoisted(() => ({ warn: vi.fn(), track: vi.fn() }));
vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createChildLogger: () => ({ warn: mocks.warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('@magick-agency/observability/metrics/agency', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  trackIntegrationCheck: mocks.track,
}));

import { DISPLAY_NAME_MAX, IntegrationLinkService, displayName, signingSecretFingerprint } from '../../../../src/agency/integrations/integration-link-service.js';
import { FakeIntegrationTransport, fakeTransportError } from '../../../../src/agency/integrations/fake-integration-transport.js';
import { CredentialSealer, EnvKeyringWrapper } from '../../../../src/telephony/credentials/credential-sealer.js';
import type { AgencyIntegrationLinkRecord } from '../../../../src/db/repositories/agency.repository.js';

const KEY = `mvk_live_${'a1'.repeat(20)}`;
const OTHER = `mvk_live_${'b2'.repeat(20)}`;
const actor = { tenantId: '00000000-0000-4000-8000-000000000001', accountId: '00000000-0000-4000-8000-000000000002', userId: '00000000-0000-4000-8000-000000000003' };

function memoryRepo() {
  let row: AgencyIntegrationLinkRecord | null = null;
  return {
    findLive: vi.fn(async () => row),
    insert: vi.fn(async (i: { id: string; identity: { externalIntegrationId: string; externalAccountId: string; keyPrefix: string }; sealed: { kekId: string; wrappedDek: Buffer; ciphertext: Buffer } }) => {
      row = {
        id: i.id, tenant_id: actor.tenantId, account_id: actor.accountId, provider: 'magickvoice', status: 'connected',
        external_integration_id: i.identity.externalIntegrationId, external_integration_name: 'Agency link',
        external_account_id: i.identity.externalAccountId, external_account_name: 'Collections', external_tenant_id: 't',
        external_tenant_name: 'T', external_key_id: 'k', key_prefix: i.identity.keyPrefix, key_version: 1,
        key_ciphertext: i.sealed.ciphertext, key_wrapped_dek: i.sealed.wrappedDek, key_kek_id: i.sealed.kekId,
        scopes: [], capabilities: {}, last_verified_at: new Date(), last_checked_at: new Date(), last_error_code: null,
        created_by: actor.userId, updated_by: actor.userId, created_at: new Date(), updated_at: new Date(),
        disconnected_at: null, disconnected_by: null,
        webhook_secret_ciphertext: null, webhook_secret_wrapped_dek: null, webhook_secret_kek_id: null,
        webhook_secret_fingerprint: null, webhook_secret_set_at: null, webhook_secret_version: 0,
        webhook_previous_secret_ciphertext: null, webhook_previous_secret_wrapped_dek: null, webhook_previous_secret_kek_id: null,
        webhook_previous_secret_version: null, webhook_previous_secret_until: null,
      };
      return { ok: true as const, row };
    }),
    recordCheck: vi.fn(async () => ({ ok: true as const, row: row! })),
    replaceKey: vi.fn(async () => ({ ok: true as const, row: row! })),
    disconnect: vi.fn(async () => row),
    // The secret's writes as the repository makes them (0086): the previous secret kept on a replace.
    setWebhookSecret: vi.fn(async (
      s: { expectedSecretVersion: number },
      sealed: { kekId: string; wrappedDek: Buffer; ciphertext: Buffer },
      fingerprint: string,
      graceUntil: Date,
    ) => {
      if (!row || row.webhook_secret_version !== s.expectedSecretVersion) return { ok: false as const, reason: 'changed' as const };
      const had = row.webhook_secret_ciphertext !== null;
      row = {
        ...row,
        webhook_previous_secret_ciphertext: row.webhook_secret_ciphertext,
        webhook_previous_secret_wrapped_dek: row.webhook_secret_wrapped_dek,
        webhook_previous_secret_kek_id: row.webhook_secret_kek_id,
        webhook_previous_secret_version: had ? row.webhook_secret_version : null,
        webhook_previous_secret_until: had ? graceUntil : null,
        webhook_secret_ciphertext: sealed.ciphertext, webhook_secret_wrapped_dek: sealed.wrappedDek, webhook_secret_kek_id: sealed.kekId,
        webhook_secret_fingerprint: fingerprint, webhook_secret_set_at: new Date(), webhook_secret_version: row.webhook_secret_version + 1,
      };
      return { ok: true as const, row };
    }),
    clearWebhookSecret: vi.fn(async () => {
      if (!row || row.webhook_secret_ciphertext === null) return null;
      row = {
        ...row, webhook_secret_ciphertext: null, webhook_secret_wrapped_dek: null, webhook_secret_kek_id: null,
        webhook_secret_fingerprint: null, webhook_secret_set_at: null, webhook_previous_secret_ciphertext: null,
        webhook_previous_secret_wrapped_dek: null, webhook_previous_secret_kek_id: null, webhook_previous_secret_version: null,
        webhook_previous_secret_until: null,
      };
      return row;
    }),
    /** Tests: the row as it stands. */
    current: () => row,
    /** Tests: write over the row (an aged grace). */
    patch: (p: Partial<AgencyIntegrationLinkRecord>) => { row = { ...row!, ...p }; },
  };
}

let fake: FakeIntegrationTransport;
let repo: ReturnType<typeof memoryRepo>;
let service: IntegrationLinkService;
let sealerOn: CredentialSealer | null;

beforeEach(() => {
  mocks.warn.mockReset();
  mocks.track.mockReset();
  fake = new FakeIntegrationTransport();
  sealerOn = new CredentialSealer(new EnvKeyringWrapper(`u1:${randomBytes(32).toString('base64')}`, 'u1'));
  repo = memoryRepo();
  service = new IntegrationLinkService({ repo: repo as never, sealer: () => sealerOn, transport: () => fake });
});

describe('IntegrationLinkService: what it counts and logs', () => {
  it('counts a good connect as ok and logs nothing', async () => {
    expect((await service.connect(actor, KEY)).ok).toBe(true);
    expect(mocks.track.mock.calls).toEqual([['connect', 'ok']]);
    expect(mocks.warn).not.toHaveBeenCalled();
  });

  it('logs a refused connect at warn with its code, status, request id and tenant, never the key', async () => {
    fake.failKey(KEY, 'unauthenticated');
    await service.connect(actor, KEY);
    expect(mocks.track.mock.calls).toEqual([['connect', 'refused']]);
    expect(mocks.warn).toHaveBeenCalledTimes(1);
    const [fields, message] = mocks.warn.mock.calls[0]!;
    expect(fields).toEqual({
      kind: 'connect', code: 'unauthenticated', status: 401, requestId: 'req_fake', retryable: false,
      linkId: null, tenantId: actor.tenantId, accountId: actor.accountId,
    });
    expect(message).toBe('MagickVoice key check failed');
    expect(JSON.stringify(mocks.warn.mock.calls)).not.toContain(KEY.slice(9));
  });

  it('counts a passing failure as unavailable', async () => {
    fake.failKey(KEY, 'timeout');
    await service.connect(actor, KEY);
    expect(mocks.track.mock.calls).toEqual([['connect', 'unavailable']]);
    fake.clearKey(KEY);
    fake.failNext(fakeTransportError('unexpected_response', { status: 200 }));
    await service.connect(actor, KEY);
    expect(mocks.track.mock.calls.at(-1)).toEqual(['connect', 'unavailable']);
  });

  it('counts each re-check outcome, and logs the link it was about', async () => {
    await service.connect(actor, KEY);
    const link = (await service.get(actor))!;
    mocks.track.mockReset();
    await service.verify(actor);
    fake.failKey(KEY, 'permission_denied');
    await service.verify(actor);
    fake.failKey(KEY, 'service_unavailable');
    await service.verify(actor);
    fake.setIdentity(KEY, { integration: { id: 'int_other', name: 'Other' } });
    await service.verify(actor);
    expect(mocks.track.mock.calls).toEqual([['verify', 'ok'], ['verify', 'refused'], ['verify', 'unavailable'], ['verify', 'mismatch']]);
    expect(mocks.warn.mock.calls.map(([f]) => [f.code, f.linkId])).toEqual([['permission_denied', link.id], ['service_unavailable', link.id]]);
  });

  it('counts a key that no longer opens as unreadable, and logs it without the key', async () => {
    await service.connect(actor, KEY);
    sealerOn = new CredentialSealer(new EnvKeyringWrapper(`u2:${randomBytes(32).toString('base64')}`, 'u2'));
    mocks.track.mockReset();
    await service.verify(actor);
    expect(mocks.track.mock.calls).toEqual([['verify', 'unreadable']]);
    expect(mocks.warn.mock.calls[0]![0]).toMatchObject({ kind: 'verify', tenantId: actor.tenantId });
  });

  it('counts Replace key: ok, refused, mismatch', async () => {
    await service.connect(actor, KEY);
    mocks.track.mockReset();
    await service.rotate(actor, KEY);
    fake.failKey(OTHER, 'unauthenticated');
    const refused = await service.rotate(actor, OTHER);
    expect(!refused.ok && refused.refusal.linkId).toBe((await service.get(actor))!.id);
    fake.setIdentity(OTHER, { integration: { id: 'int_other', name: 'Other' } });
    await service.rotate(actor, OTHER);
    expect(mocks.track.mock.calls).toEqual([['rotate', 'ok'], ['rotate', 'refused'], ['rotate', 'mismatch']]);
  });
});

describe('IntegrationLinkService: long MagickVoice names (MV4)', () => {
  it('cuts a name past 200 characters with an ellipsis, and leaves a shorter one as it is', () => {
    expect(displayName('Collections')).toBe('Collections');
    expect(displayName('n'.repeat(DISPLAY_NAME_MAX))).toBe('n'.repeat(DISPLAY_NAME_MAX));
    const cut = displayName('n'.repeat(DISPLAY_NAME_MAX + 1));
    expect(Array.from(cut)).toHaveLength(DISPLAY_NAME_MAX);
    expect(cut.endsWith('…')).toBe(true);
    // By code point: an emoji at the cut is kept whole or left out, never halved.
    const emoji = displayName(`${'a'.repeat(DISPLAY_NAME_MAX - 2)}😀😀😀`);
    expect(emoji).toBe(`${'a'.repeat(DISPLAY_NAME_MAX - 2)}😀…`);
  });

  it('connects a key whose tenant, account and integration have long names, storing them cut', async () => {
    const long = (what: string) => `${what} `.repeat(200).slice(0, 900);
    fake.setIdentity(KEY, {
      integration: { id: 'int_1', name: long('Integration') },
      account: { id: 'acc_1', name: long('Account') },
      tenant: { id: 'ten_1', name: long('Tenant') },
    });
    expect((await service.connect(actor, KEY)).ok).toBe(true);
    const identity = repo.insert.mock.calls[0]![0].identity as unknown as Record<string, string>;
    for (const key of ['externalIntegrationName', 'externalAccountName', 'externalTenantName']) {
      expect(Array.from(identity[key]!).length, key).toBeLessThanOrEqual(DISPLAY_NAME_MAX);
      expect(identity[key]!.endsWith('…'), key).toBe(true);
    }
  });
});

describe('IntegrationLinkService.openKey: the key, or why there is none (MV41)', () => {
  it('no live link: not_linked', async () => {
    expect(await service.openKey(actor)).toEqual({ kind: 'not_linked' });
  });

  it('a connected link: its key, opened', async () => {
    await service.connect(actor, KEY);
    const row = await repo.findLive();
    // MV81: the key's reference is the link and its version, never the key.
    expect(await service.openKey(actor)).toEqual({ kind: 'key', apiKey: KEY, keyRef: `${row!.id}:${row!.key_version}` });
  });

  it('a link whose last check failed: link_failed, the key not opened', async () => {
    await service.connect(actor, KEY);
    const row = await repo.findLive();
    repo.findLive.mockResolvedValue({ ...row!, status: 'failed', last_error_code: 'insufficient_credits' });
    const open = vi.spyOn(sealerOn!, 'open');
    expect(await service.openKey(actor)).toEqual({ kind: 'link_failed' });
    expect(open).not.toHaveBeenCalled();
  });

  it('a key that does not open here, or no keyring: key_unreadable', async () => {
    await service.connect(actor, KEY);
    // Another keyring cannot open what this one sealed.
    sealerOn = new CredentialSealer(new EnvKeyringWrapper(`u1:${randomBytes(32).toString('base64')}`, 'u1'));
    expect(await service.openKey(actor)).toEqual({ kind: 'key_unreadable' });
    sealerOn = null;
    expect(await service.openKey(actor)).toEqual({ kind: 'key_unreadable' });
  });
});

describe('IntegrationLinkService: the signing secret (MV108–MV110)', () => {
  const SECRET = 'whsec_first_secret_00000000000000';
  const NEXT = 'whsec_second_secret_0000000000000';

  it('checks the shape first: too short, spaces or nothing are refused, nothing stored', async () => {
    await service.connect(actor, KEY);
    for (const bad of ['', 'short', `${SECRET} `, 'has spaces in the middle of it ok', 'x'.repeat(257)]) {
      const r = await service.setSigningSecret(actor, bad);
      expect(r.ok, bad).toBe(false);
      if (!r.ok) expect(r.refusal.code).toBe('integration_signing_secret_invalid');
    }
    expect(repo.setWebhookSecret).not.toHaveBeenCalled();
  });

  it('no link: integration_not_found; no keyring: integration_store_unavailable', async () => {
    expect(await service.setSigningSecret(actor, SECRET)).toMatchObject({ ok: false, refusal: { code: 'integration_not_found' } });
    await service.connect(actor, KEY);
    sealerOn = null;
    expect(await service.setSigningSecret(actor, SECRET)).toMatchObject({ ok: false, refusal: { code: 'integration_store_unavailable' } });
  });

  it('seals it under its own context: it opens as the secret, and the sealed key never opens as a secret', async () => {
    await service.connect(actor, KEY);
    const saved = await service.setSigningSecret(actor, SECRET);
    expect(saved).toMatchObject({ ok: true, value: { replaced: false, unchanged: false } });
    const row = repo.current()!;
    expect(row.webhook_secret_fingerprint).toMatch(/^[0-9a-f]{12}$/);
    expect(row.webhook_secret_version).toBe(1);
    expect(await service.openSigningSecrets(row)).toEqual({ kind: 'secrets', current: SECRET, previous: null });
    // A secret sealed under the KEY's context (same link, same version 1, the key's provider): the
    // secret's own context refuses it, so a sealed key can never open as a secret.
    const underKeyContext = await sealerOn!.seal({ signing_secret: SECRET }, {
      tenantId: row.tenant_id, credentialId: row.id, provider: 'magickvoice', secretVersion: 1,
    });
    repo.patch({
      webhook_secret_ciphertext: underKeyContext.ciphertext, webhook_secret_wrapped_dek: underKeyContext.wrappedDek, webhook_secret_kek_id: underKeyContext.kekId,
    });
    expect(await service.openSigningSecrets(repo.current()!)).toEqual({ kind: 'unreadable' });
  });

  it('a replace keeps the old secret for 24 hours; past them only the new one is offered', async () => {
    await service.connect(actor, KEY);
    await service.setSigningSecret(actor, SECRET);
    const replaced = await service.setSigningSecret(actor, NEXT);
    expect(replaced).toMatchObject({ ok: true, value: { replaced: true } });
    const row = repo.current()!;
    expect(row.webhook_secret_version).toBe(2);
    const grace = row.webhook_previous_secret_until!.getTime() - Date.now();
    expect(grace).toBeGreaterThan(23.9 * 3600 * 1000);
    expect(grace).toBeLessThanOrEqual(24 * 3600 * 1000);
    expect(await service.openSigningSecrets(row)).toEqual({ kind: 'secrets', current: NEXT, previous: SECRET });
    repo.patch({ webhook_previous_secret_until: new Date(Date.now() - 1000) });
    expect(await service.openSigningSecrets(repo.current()!)).toEqual({ kind: 'secrets', current: NEXT, previous: null });
  });

  it('the same secret saved again changes nothing', async () => {
    await service.connect(actor, KEY);
    await service.setSigningSecret(actor, SECRET);
    expect(await service.setSigningSecret(actor, SECRET)).toMatchObject({ ok: true, value: { unchanged: true } });
    expect(repo.setWebhookSecret).toHaveBeenCalledTimes(1);
  });

  it('"the same" is the whole secret, never its fingerprint: another secret with the same fingerprint is saved', async () => {
    await service.connect(actor, KEY);
    await service.setSigningSecret(actor, SECRET);
    // A different secret whose 48-bit fingerprint collides with the saved one (forced here).
    repo.patch({ webhook_secret_fingerprint: signingSecretFingerprint(NEXT) });
    expect(await service.setSigningSecret(actor, NEXT)).toMatchObject({ ok: true, value: { unchanged: false, replaced: true } });
    expect(repo.setWebhookSecret).toHaveBeenCalledTimes(2);
    expect(await service.openSigningSecrets(repo.current()!)).toMatchObject({ kind: 'secrets', current: NEXT });
  });

  it('a replace answers the replaced secret\'s fingerprint, for the audit', async () => {
    await service.connect(actor, KEY);
    await service.setSigningSecret(actor, SECRET);
    const before = repo.current()!.webhook_secret_fingerprint;
    expect(await service.setSigningSecret(actor, NEXT)).toMatchObject({ ok: true, value: { replaced: true, previousFingerprint: before } });
  });

  it('a save raced by another is integration_changed', async () => {
    await service.connect(actor, KEY);
    repo.setWebhookSecret.mockResolvedValueOnce({ ok: false, reason: 'changed' });
    expect(await service.setSigningSecret(actor, SECRET)).toMatchObject({ ok: false, refusal: { code: 'integration_changed' } });
  });

  it('remove erases both; with none it is integration_signing_secret_not_found; none saved opens as none', async () => {
    await service.connect(actor, KEY);
    expect(await service.openSigningSecrets(repo.current()!)).toEqual({ kind: 'none' });
    expect(await service.clearSigningSecret(actor)).toMatchObject({ ok: false, refusal: { code: 'integration_signing_secret_not_found' } });
    await service.setSigningSecret(actor, SECRET);
    await service.setSigningSecret(actor, NEXT);
    expect((await service.clearSigningSecret(actor)).ok).toBe(true);
    expect(await service.openSigningSecrets(repo.current()!)).toEqual({ kind: 'none' });
  });
});
