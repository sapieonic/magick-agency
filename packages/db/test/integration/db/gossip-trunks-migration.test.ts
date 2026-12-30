// Real Postgres: migrations/0128_gossip_trunks.sql (docs/gossip.md GS1–GS7). globalSetup has applied
// every migration. Pins the sealed columns all or none, no password in `config`, the reserved tenant
// that never changes, what deleting a trunk or its tenant does, the lock timeout, and down then up.
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runner } from 'node-pg-migrate';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../../../src/migrations-dir.js';
import { TEST_DB_URL } from '../../helpers/test-db.js';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';

beforeEach(truncateAll);
afterAll(closeTestPool);

const FILE = '0128_gossip_trunks.sql';
const q = (sql: string, values: unknown[] = []) => getTestPool().query(sql, values);
const migrate = (direction: 'up' | 'down', count = Infinity) =>
  runner({ databaseUrl: TEST_DB_URL, dir: MIGRATIONS_DIR, direction, migrationsTable: 'pgmigrations', count, log: () => {}, noLock: true });
const blob = Buffer.from('x');
const UUID = /^[0-9a-f-]{36}$/;

/** Insert one trunk; its id, or the constraint that refused it. */
async function trunk(cols: Record<string, unknown> = {}): Promise<string> {
  const base: Record<string, unknown> = {
    label: randomUUID(), config: '{"auth":{"mode":"ip"}}', created_by: randomUUID(), updated_by: randomUUID(), ...cols,
  };
  const names = Object.keys(base);
  const places = names.map((_, i) => '$' + String(i + 1)).join(', ');
  try {
    const { rows } = await q(`INSERT INTO gossip_trunks (${names.join(', ')}) VALUES (${places}) RETURNING id::text`, Object.values(base));
    return rows[0].id as string;
  } catch (err) {
    return (err as { constraint?: string }).constraint ?? (err as Error).message;
  }
}

/** `ok`, or the constraint that refused the statement. */
const outcome = (p: Promise<unknown>) => p.then(() => 'ok', (e: { constraint?: string }) => e.constraint ?? String(e));

const tenant = async () =>
  (await q(`INSERT INTO tenants (name, slug) VALUES ('T', $1) RETURNING id::text`, [randomUUID()])).rows[0].id as string;

async function numberOn(trunkId: string): Promise<string> {
  const p = await q(`INSERT INTO telephony_providers (name, display_name) VALUES ('gossip', 'GosSIP')
    ON CONFLICT (name) DO UPDATE SET display_name = 'GosSIP' RETURNING id`);
  const n = await q('INSERT INTO phone_numbers (phone_number, provider_id, gossip_trunk_id) VALUES ($1, $2, $3) RETURNING id::text',
    ['+919990000001', p.rows[0].id, trunkId]);
  return n.rows[0].id as string;
}

describe('0128 — gossip trunks', () => {
  it('the seal is whole or absent, and the password is never in the settings', async () => {
    expect(await trunk()).toMatch(UUID);
    const sealed = { password_ciphertext: blob, password_wrapped_dek: blob, password_kek_id: 'env:v1' };
    expect(await trunk({ ...sealed, password_version: 1 })).toMatch(UUID);
    expect(await trunk({ password_ciphertext: blob, password_version: 1 })).toBe('ck_gossip_trunks_sealed');
    expect(await trunk(sealed)).toBe('ck_gossip_trunks_sealed');
    expect(await trunk({ config: '{"auth":{"mode":"digest","password":"x"}}' })).toBe('ck_gossip_trunks_config');
    expect(await trunk({ config: '{}' })).toMatch(UUID);
    expect(await trunk({ config: '[]' })).toBe('ck_gossip_trunks_config');
    expect(await trunk({ label: ' ' })).toBe('ck_gossip_trunks_label');
    await trunk({ label: 'Main' });
    expect(await trunk({ label: 'main' })).toBe('uq_gossip_trunks_label');
  });

  it('a trunk never changes tenant, in any direction; its other columns do', async () => {
    const [a, b] = [await tenant(), await tenant()];
    const shared = await trunk();
    const reserved = await trunk({ tenant_id: a });
    const set = (id: string, t: string | null) => outcome(q('UPDATE gossip_trunks SET tenant_id = $2 WHERE id = $1', [id, t]));
    expect(await set(shared, a)).toBe('ck_gossip_trunks_tenant_immutable');
    expect(await set(reserved, b)).toBe('ck_gossip_trunks_tenant_immutable');
    expect(await set(reserved, null)).toBe('ck_gossip_trunks_tenant_immutable');
    expect(await outcome(q('UPDATE gossip_trunks SET enabled = false, tenant_id = $2 WHERE id = $1', [reserved, a]))).toBe('ok');
    expect(await outcome(q('DELETE FROM tenants WHERE id = $1', [a]))).toBe('gossip_trunks_tenant_id_fkey');
  });

  it('a number lets go of a deleted trunk and stays', async () => {
    const id = await trunk();
    const n = await numberOn(id);
    await q('DELETE FROM gossip_trunks WHERE id = $1', [id]);
    expect((await q('SELECT gossip_trunk_id FROM phone_numbers WHERE id = $1', [n])).rows).toEqual([{ gossip_trunk_id: null }]);
  });

  it('down then up keeps the numbers and their provider row; both take the lock timeout first', async () => {
    const [up, down] = readFileSync(join(MIGRATIONS_DIR, FILE), 'utf8').split(/^-- Up Migration/m)[1]!.split(/^-- Down Migration/m);
    for (const part of [up!, down!]) expect(part.trim().startsWith("SET LOCAL lock_timeout = '10s';")).toBe(true);
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    const n = await numberOn(await trunk());
    await migrate('down', files.length - files.indexOf(FILE));
    try {
      expect((await q(`SELECT to_regclass('gossip_trunks') AS t`)).rows).toEqual([{ t: null }]);
      expect((await q(`SELECT 1 FROM phone_numbers n JOIN telephony_providers p ON p.id = n.provider_id
        WHERE n.id = $1 AND p.name = 'gossip'`, [n])).rowCount).toBe(1);
    } finally {
      await migrate('up');
    }
    expect((await q('SELECT gossip_trunk_id FROM phone_numbers WHERE id = $1', [n])).rows).toEqual([{ gossip_trunk_id: null }]);
  });
});
