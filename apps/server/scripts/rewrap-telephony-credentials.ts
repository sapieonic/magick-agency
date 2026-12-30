/**
 * One-off: re-wrap every sealed secret's data key under the active master key (SEC128,
 * docs/security.md §7; docs/operations.md "Moving the credential key to KMS").
 *
 * Moving from the env keyring to KMS (TELEPHONY_CREDENTIAL_KMS_KEY_ID), or from one env key to
 * the next: set the new key active with the old one still configured, restart, then run this.
 * It re-wraps the data key of each tenant carrier credential secret, each MagickVoice link's
 * sealed key and signing secrets (current and previous), each SIP trunk's password (GS6) and each
 * super-admin's two-step sign-in secret (SEC42, SEC53) that names another key. The ciphertexts
 * are untouched, nothing is decrypted beyond the data key, and each row is written only if its
 * key id is still the one read (a secret rotated meanwhile is left as the rotation wrote it).
 * Once it reports nothing left, the old key can leave the env: every super-admin can still sign
 * in.
 *
 *   node dist/rewrap-telephony-credentials.js --dry-run   # count what would move
 *   node dist/rewrap-telephony-credentials.js             # move it
 *
 * Reads DATABASE_URL (it writes rows, not schema: the app role is enough),
 * TELEPHONY_CREDENTIAL_KEYS / TELEPHONY_CREDENTIAL_ACTIVE_KEY / TELEPHONY_CREDENTIAL_KMS_KEY_ID
 * and, for KMS, the server's AWS credentials (the static key, else the instance role).
 *
 * Exit codes: 0 every row is under the active key, 1 a row failed (the others still moved),
 * 2 bad usage or config.
 */
import { closePool, getPool, initDbPool } from '@magick-agency/db';
import type { PoolClient } from 'pg';
import { baseConfigSchema, readBaseEnv } from '../src/config/blocks/base.js';
import { readVoiceEnv, voiceConfigSchema } from '../src/config/blocks/voice.js';
import { dbTlsOptions } from '../src/db-tls.js';
import { DB_APPLICATION_NAMES } from '../src/db-session.js';
import type { Env } from '../src/config/env.js';
import { staticAwsCredentials } from '../src/storage/s3.js';
import type { CredentialSealer, SealContext } from '../src/telephony/credentials/credential-sealer.js';
import { sdkKms, sealerFor } from '../src/telephony/credentials/kms-key-wrapper.js';
import { MAGICKVOICE_PROVIDER, SIGNING_SECRET_SEAL_PROVIDER } from '../src/agency/integrations/integration-link-service.js';
import { trunkSealContext } from '../src/telephony/gossip/gossip-trunk-seal.js';
import { mfaSealContext } from '../src/auth/super-admin-mfa-seal.js';

/** One sealed data key: where it lives, what it is bound to, and how to write it back. */
interface Sealed {
  label: string;
  kekId: string;
  wrappedDek: Buffer;
  ctx: SealContext;
  /** Writes the new wrap if the row still names `fromKekId`; true when it did. */
  write(client: Pick<PoolClient, 'query'>, fromKekId: string, to: { kekId: string; wrappedDek: Buffer }): Promise<boolean>;
}

export interface RewrapSummary {
  /** Rows under another key than the active one, found. */
  found: number;
  moved: number;
  /** Rotated or removed between the read and the write: left as they are. */
  skipped: number;
  failed: Array<{ label: string; error: string }>;
}

/** Every sealed data key not under `activeKeyId`. */
export async function findSealed(client: Pick<PoolClient, 'query'>, activeKeyId: string): Promise<Sealed[]> {
  const out: Sealed[] = [];
  const secrets = await client.query<{ credential_id: string; secret_version: number; tenant_id: string; provider: string; kek_id: string; wrapped_dek: Buffer }>(
    `SELECT s.credential_id, s.secret_version, c.tenant_id, c.provider, s.kek_id, s.wrapped_dek
       FROM telephony_credential_secrets s JOIN telephony_credentials c ON c.id = s.credential_id
      WHERE s.kek_id <> $1 ORDER BY s.credential_id, s.secret_version`,
    [activeKeyId],
  );
  for (const r of secrets.rows) {
    out.push({
      label: `telephony credential ${r.credential_id} v${r.secret_version}`,
      kekId: r.kek_id,
      wrappedDek: r.wrapped_dek,
      ctx: { tenantId: r.tenant_id, credentialId: r.credential_id, provider: r.provider, secretVersion: r.secret_version },
      write: async (c, from, to) => (await c.query(
        `UPDATE telephony_credential_secrets SET wrapped_dek = $1, kek_id = $2
          WHERE credential_id = $3 AND secret_version = $4 AND kek_id = $5`,
        [to.wrappedDek, to.kekId, r.credential_id, r.secret_version, from],
      )).rowCount === 1,
    });
  }
  // A MagickVoice link holds up to three seals, each bound as integration-link-service.ts binds it.
  const slots = [
    { prefix: 'key', version: 'key_version', provider: MAGICKVOICE_PROVIDER, what: 'key' },
    { prefix: 'webhook_secret', version: 'webhook_secret_version', provider: SIGNING_SECRET_SEAL_PROVIDER, what: 'signing secret' },
    { prefix: 'webhook_previous_secret', version: 'webhook_previous_secret_version', provider: SIGNING_SECRET_SEAL_PROVIDER, what: 'previous signing secret' },
  ] as const;
  for (const slot of slots) {
    const links = await client.query<{ id: string; tenant_id: string; version: number; kek_id: string; wrapped_dek: Buffer }>(
      `SELECT id, tenant_id, ${slot.version} AS version, ${slot.prefix}_kek_id AS kek_id, ${slot.prefix}_wrapped_dek AS wrapped_dek
         FROM agency_integration_links
        WHERE ${slot.prefix}_kek_id IS NOT NULL AND ${slot.prefix}_kek_id <> $1 ORDER BY id`,
      [activeKeyId],
    );
    for (const r of links.rows) {
      out.push({
        label: `MagickVoice link ${r.id} ${slot.what} v${r.version}`,
        kekId: r.kek_id,
        wrappedDek: r.wrapped_dek,
        ctx: { tenantId: r.tenant_id, credentialId: r.id, provider: slot.provider, secretVersion: r.version },
        write: async (c, from, to) => (await c.query(
          `UPDATE agency_integration_links SET ${slot.prefix}_wrapped_dek = $1, ${slot.prefix}_kek_id = $2
            WHERE id = $3 AND ${slot.version} = $4 AND ${slot.prefix}_kek_id = $5`,
          [to.wrappedDek, to.kekId, r.id, r.version, from],
        )).rowCount === 1,
      });
    }
  }
  // A SIP trunk's password (docs/gossip.md GS6). `updated_at` stays: a key move is not an edit, and
  // an open form must still save.
  const trunks = await client.query<{ id: string; tenant_id: string | null; version: number; kek_id: string; wrapped_dek: Buffer }>(
    `SELECT id, tenant_id, password_version AS version, password_kek_id AS kek_id, password_wrapped_dek AS wrapped_dek
       FROM gossip_trunks
      WHERE password_kek_id IS NOT NULL AND password_kek_id <> $1 ORDER BY id`,
    [activeKeyId],
  );
  for (const r of trunks.rows) {
    out.push({
      label: `SIP trunk ${r.id} password v${r.version}`,
      kekId: r.kek_id,
      wrappedDek: r.wrapped_dek,
      ctx: trunkSealContext(r.id, r.tenant_id, r.version),
      write: async (c, from, to) => (await c.query(
        `UPDATE gossip_trunks SET password_wrapped_dek = $1, password_kek_id = $2
          WHERE id = $3 AND password_version = $4 AND password_kek_id = $5`,
        [to.wrappedDek, to.kekId, r.id, r.version, from],
      )).rowCount === 1,
    });
  }
  // A super-admin's TOTP secret (SEC42), bound as the sign-in binds it (`mfaSealContext`): an
  // enabled secret and a pending enrolment's alike. Written only while the version is the one
  // read, so a re-enrolment or reset meanwhile is left as it wrote the row.
  const admins = await client.query<{ id: string; version: number; kek_id: string; wrapped_dek: Buffer }>(
    `SELECT id, mfa_secret_version AS version, mfa_kek_id AS kek_id, mfa_wrapped_dek AS wrapped_dek
       FROM super_admins
      WHERE mfa_kek_id IS NOT NULL AND mfa_kek_id <> $1 ORDER BY id`,
    [activeKeyId],
  );
  for (const r of admins.rows) {
    out.push({
      label: `super-admin ${r.id} two-step secret v${r.version}`,
      kekId: r.kek_id,
      wrappedDek: r.wrapped_dek,
      ctx: mfaSealContext(r.id, r.version),
      write: async (c, from, to) => (await c.query(
        `UPDATE super_admins SET mfa_wrapped_dek = $1, mfa_kek_id = $2
          WHERE id = $3 AND mfa_secret_version = $4 AND mfa_kek_id = $5`,
        [to.wrappedDek, to.kekId, r.id, r.version, from],
      )).rowCount === 1,
    });
  }
  return out;
}

/** Re-wraps each found row in its own short transaction; one failure does not stop the rest. */
export async function rewrapAll(sealer: CredentialSealer, opts: { dryRun?: boolean } = {}): Promise<RewrapSummary> {
  const pool = getPool();
  const found = await findSealed(pool, sealer.activeKeyId);
  const summary: RewrapSummary = { found: found.length, moved: 0, skipped: 0, failed: [] };
  if (opts.dryRun) return summary;
  for (const row of found) {
    try {
      const to = await sealer.rewrap({ kekId: row.kekId, wrappedDek: row.wrappedDek }, row.ctx);
      if (!to) continue;
      const client = await pool.connect();
      try {
        if (await row.write(client, row.kekId, to)) summary.moved++;
        else summary.skipped++;
      } finally {
        client.release();
      }
    } catch (err) {
      // Never the secret: the sealer's errors carry no key material.
      summary.failed.push({ label: row.label, error: err instanceof Error ? `${err.name}: ${err.message}` : String(err) });
    }
  }
  return summary;
}

const USAGE = 'usage: rewrap-telephony-credentials [--dry-run]  (DATABASE_URL and the credential key settings required)';

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  if (args.some((a) => a !== '--dry-run')) {
    console.error(USAGE);
    return 2;
  }
  const env = process.env as Env;
  const base = baseConfigSchema.pick({ server: true, db: true }).safeParse(readBaseEnv(env));
  const voice = voiceConfigSchema.pick({ telephonyCredentials: true, s3: true }).safeParse(readVoiceEnv(env));
  if (!base.success || !voice.success) {
    for (const issue of [...(base.success ? [] : base.error.issues), ...(voice.success ? [] : voice.error.issues)]) {
      console.error(`Invalid config: ${issue.path.join('.')}: ${issue.message}`);
    }
    return 2;
  }
  const sealer = sealerFor(voice.data.telephonyCredentials, (arn) => sdkKms(arn, staticAwsCredentials(voice.data.s3)));
  if (!sealer) {
    console.error('No credential key is configured (TELEPHONY_CREDENTIAL_KMS_KEY_ID or TELEPHONY_CREDENTIAL_KEYS).');
    return 2;
  }
  initDbPool({ url: base.data.db.url, poolMin: 0, poolMax: 2, ...dbTlsOptions(base.data), applicationName: DB_APPLICATION_NAMES.cli });
  try {
    const s = await rewrapAll(sealer, { dryRun });
    console.log(`Active key: ${sealer.activeKeyId}`);
    console.log(dryRun
      ? `${s.found} sealed secrets are under another key and would be re-wrapped.`
      : `${s.found} found under another key: ${s.moved} re-wrapped, ${s.skipped} changed meanwhile and left, ${s.failed.length} failed.`);
    for (const f of s.failed) console.error(`  ${f.label}: ${f.error}`);
    return s.failed.length > 0 ? 1 : 0;
  } finally {
    await closePool();
  }
}

if (process.argv[1]?.endsWith('rewrap-telephony-credentials.ts')
  || process.argv[1]?.endsWith('rewrap-telephony-credentials.js')) {
  main().then((code) => process.exit(code), (err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
