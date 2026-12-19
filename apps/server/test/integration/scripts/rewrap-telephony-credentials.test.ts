import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import crypto, { randomUUID } from 'node:crypto';
import { closePool, getPool, initDbPool } from '@magick-agency/db';
import { TEST_DB_URL } from '../../../../../packages/db/test/helpers/test-db.js';
import { closeTestPool, truncateAll } from '../setup/test-utils.js';
import { findSealed, rewrapAll } from '../../../scripts/rewrap-telephony-credentials.js';
import { CredentialSealer, EnvKeyringWrapper, type SealContext } from '../../../src/telephony/credentials/credential-sealer.js';
import { MAGICKVOICE_PROVIDER, SIGNING_SECRET_SEAL_PROVIDER } from '../../../src/agency/integrations/integration-link-service.js';
import { mfaSealContext } from '../../../src/auth/super-admin-mfa-seal.js';

/**
 * The one-off re-wrap of sealed secrets under the active master key (SEC128, docs/security.md
 * §7). Real Postgres; the move here is env:v1 → env:v2, the same path as env → KMS (the sealer
 * picks the wrapper; tests/unit/telephony/kms-key-wrapper.test.ts covers KMS). Every seal the
 * server keeps moves (a carrier secret, a MagickVoice key, its signing secret and the previous
 * one, a super-admin's two-step secret: SEC53), each still opens under its own context afterwards, and a row rotated between the read
 * and the write is left alone.
 */

const v1 = crypto.randomBytes(32).toString('base64');
const v2 = crypto.randomBytes(32).toString('base64');
const oldSealer = new CredentialSealer(new EnvKeyringWrapper(`v1:${v1}`, 'v1'));
const newSealer = new CredentialSealer(new EnvKeyringWrapper(`v1:${v1},v2:${v2}`, 'v2'));
const v2Only = new CredentialSealer(new EnvKeyringWrapper(`v2:${v2}`, 'v2'));

let tenant: string;
let credential: string;
let link: string;
let admin: string;

async function q<T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await getPool().query<T>(sql, params)).rows;
}

const credCtx = (version: number): SealContext => ({ tenantId: tenant, credentialId: credential, provider: 'plivo', secretVersion: version });
const keyCtx = (): SealContext => ({ tenantId: tenant, credentialId: link, provider: MAGICKVOICE_PROVIDER, secretVersion: 1 });
const secretCtx = (version: number): SealContext => ({ tenantId: tenant, credentialId: link, provider: SIGNING_SECRET_SEAL_PROVIDER, secretVersion: version });

beforeAll(() => { initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 4 }); });
beforeEach(async () => {
  await truncateAll();
  tenant = randomUUID();
  await q(`INSERT INTO tenants (id, name, slug) VALUES ($1, 'Sharma Finance', $2)`, [tenant, `t-${tenant.slice(0, 8)}`]);
  await q(`INSERT INTO telephony_providers (name, display_name, status) VALUES ('plivo', 'Plivo', 'active') ON CONFLICT (name) DO NOTHING`);
  [{ id: credential }] = await q<{ id: string }>(
    `INSERT INTO telephony_credentials (tenant_id, provider, label, account_ref, secret_version) VALUES ($1, 'plivo', 'Main', 'MAXXXX', 2) RETURNING id`,
    [tenant],
  ) as [{ id: string }];
  for (const version of [1, 2]) {
    const s = await oldSealer.seal({ auth_token: `tok_${version}` }, credCtx(version));
    await q(
      `INSERT INTO telephony_credential_secrets (credential_id, secret_version, secret_ciphertext, wrapped_dek, kek_id, retired_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [credential, version, s.ciphertext, s.wrappedDek, s.kekId, version === 1 ? new Date() : null],
    );
  }
  link = randomUUID();
  const key = await oldSealer.seal({ api_key: 'mv_key' }, keyCtx());
  const cur = await oldSealer.seal({ signing_secret: 'whsec_2' }, secretCtx(2));
  const prev = await oldSealer.seal({ signing_secret: 'whsec_1' }, secretCtx(1));
  await q(
    `INSERT INTO agency_integration_links (id, tenant_id, account_id, provider, external_integration_id, external_integration_name,
        external_account_id, external_account_name, external_tenant_id, external_tenant_name, external_key_id, key_prefix,
        key_ciphertext, key_wrapped_dek, key_kek_id, created_by, updated_by,
        webhook_secret_ciphertext, webhook_secret_wrapped_dek, webhook_secret_kek_id, webhook_secret_version,
        webhook_secret_fingerprint, webhook_secret_set_at,
        webhook_previous_secret_ciphertext, webhook_previous_secret_wrapped_dek, webhook_previous_secret_kek_id,
        webhook_previous_secret_version, webhook_previous_secret_until)
     VALUES ($1, $2, $3, 'magickvoice', 'i', 'I', 'a', 'A', 't', 'T', 'k', 'mv_', $4, $5, $6, $3, $3, $7, $8, $9, 2, 'fp', now(), $10, $11, $12, 1, now() + interval '1 day')`,
    [link, tenant, randomUUID(), key.ciphertext, key.wrappedDek, key.kekId, cur.ciphertext, cur.wrappedDek, cur.kekId, prev.ciphertext, prev.wrappedDek, prev.kekId],
  );
  // A super-admin enrolled in two-step sign-in, sealed as the sign-in seals it (version 3), and
  // one without it (nothing to move).
  admin = randomUUID();
  const totp = await oldSealer.seal({ totp: 'dG90cC1zZWNyZXQ=' }, mfaSealContext(admin, 3));
  await q(
    `INSERT INTO super_admins (id, email, password_hash, name, mfa_kek_id, mfa_wrapped_dek, mfa_secret_ciphertext, mfa_secret_version, mfa_enabled_at)
     VALUES ($1, $2, 'x', 'Asha Rao', $3, $4, $5, 3, now())`,
    [admin, `asha-${admin.slice(0, 8)}@example.in`, totp.kekId, totp.wrappedDek, totp.ciphertext],
  );
  await q(`INSERT INTO super_admins (email, password_hash, name) VALUES ($1, 'x', 'Ravi Kumar')`, [`ravi-${admin.slice(0, 8)}@example.in`]);
});
afterAll(async () => {
  await closePool();
  await closeTestPool();
});

describe('scripts/rewrap-telephony-credentials (integration)', () => {
  it('a dry run counts every seal under another key and writes nothing', async () => {
    expect(await rewrapAll(newSealer, { dryRun: true })).toEqual({ found: 6, moved: 0, skipped: 0, failed: [] });
    expect((await findSealed(getPool(), 'env:v2')).map((s) => s.kekId)).toEqual(Array(6).fill('env:v1'));
    expect((await findSealed(getPool(), 'env:v2')).map((s) => s.label)).toContain(`super-admin ${admin} two-step secret v3`);
    const [a] = await q<{ mfa_kek_id: string }>(`SELECT mfa_kek_id FROM super_admins WHERE id = $1`, [admin]);
    expect(a!.mfa_kek_id).toBe('env:v1');
  });

  it('moves every seal under the active key; each opens under its own context with only that key', async () => {
    expect(await rewrapAll(newSealer)).toEqual({ found: 6, moved: 6, skipped: 0, failed: [] });
    expect(await findSealed(getPool(), 'env:v2')).toEqual([]);

    const secrets = await q<{ secret_version: number; secret_ciphertext: Buffer; wrapped_dek: Buffer; kek_id: string }>(
      `SELECT secret_version, secret_ciphertext, wrapped_dek, kek_id FROM telephony_credential_secrets ORDER BY secret_version`,
    );
    for (const r of secrets) {
      expect(await v2Only.open({ kekId: r.kek_id, wrappedDek: r.wrapped_dek, ciphertext: r.secret_ciphertext }, credCtx(r.secret_version)))
        .toEqual({ auth_token: `tok_${r.secret_version}` });
    }
    const [l] = await q<Record<string, Buffer | string>>(`SELECT * FROM agency_integration_links WHERE id = $1`, [link]);
    const open = (p: string, ctx: SealContext) => v2Only.open(
      { kekId: l![`${p}_kek_id`] as string, wrappedDek: l![`${p}_wrapped_dek`] as Buffer, ciphertext: l![`${p}_ciphertext`] as Buffer }, ctx);
    expect(await open('key', keyCtx())).toEqual({ api_key: 'mv_key' });
    expect(await open('webhook_secret', secretCtx(2))).toEqual({ signing_secret: 'whsec_2' });
    expect(await open('webhook_previous_secret', secretCtx(1))).toEqual({ signing_secret: 'whsec_1' });
    // The super-admin's TOTP secret opens with v2 alone under the sign-in's own context, so the
    // keyring's v1 can go without locking the admin out.
    const [sa] = await q<{ mfa_kek_id: string; mfa_wrapped_dek: Buffer; mfa_secret_ciphertext: Buffer }>(
      `SELECT mfa_kek_id, mfa_wrapped_dek, mfa_secret_ciphertext FROM super_admins WHERE id = $1`, [admin],
    );
    expect(sa!.mfa_kek_id).toBe('env:v2');
    expect(await v2Only.open({ kekId: sa!.mfa_kek_id, wrappedDek: sa!.mfa_wrapped_dek, ciphertext: sa!.mfa_secret_ciphertext }, mfaSealContext(admin, 3)))
      .toEqual({ totp: 'dG90cC1zZWNyZXQ=' });

    // A second run finds nothing.
    expect(await rewrapAll(newSealer)).toEqual({ found: 0, moved: 0, skipped: 0, failed: [] });
  });

  it('leaves a row whose key changed between the read and the write', async () => {
    const [first] = await findSealed(getPool(), 'env:v2');
    const to = await newSealer.rewrap(first!, first!.ctx);
    // Meanwhile a rotation (or another run) wrote the row under v2 already.
    await q(`UPDATE telephony_credential_secrets SET kek_id = 'env:v2' WHERE credential_id = $1 AND secret_version = $2`, [credential, first!.ctx.secretVersion]);
    const client = await getPool().connect();
    try {
      expect(await first!.write(client, first!.kekId, to!)).toBe(false);
    } finally {
      client.release();
    }
  });

  it('leaves a super-admin secret re-enrolled between the read and the write', async () => {
    const row = (await findSealed(getPool(), 'env:v2')).find((s) => s.label.startsWith('super-admin'))!;
    const to = await newSealer.rewrap(row, row.ctx);
    // Meanwhile the admin's two-step sign-in was reset and set up again: a new version.
    await q(`UPDATE super_admins SET mfa_secret_version = 4 WHERE id = $1`, [admin]);
    const client = await getPool().connect();
    try {
      expect(await row.write(client, row.kekId, to!)).toBe(false);
    } finally {
      client.release();
    }
    const [a] = await q<{ mfa_kek_id: string }>(`SELECT mfa_kek_id FROM super_admins WHERE id = $1`, [admin]);
    expect(a!.mfa_kek_id).toBe('env:v1');
  });

  it('reports a seal it cannot open and moves the rest', async () => {
    await q(`UPDATE telephony_credential_secrets SET kek_id = 'env:v9' WHERE secret_version = 1`);
    const s = await rewrapAll(newSealer);
    expect(s).toMatchObject({ found: 6, moved: 5, skipped: 0 });
    expect(s.failed).toEqual([{ label: `telephony credential ${credential} v1`, error: expect.stringMatching(/^CredentialSealError/) }]);
  });
});
