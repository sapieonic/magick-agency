// Real Postgres: migrations/0115_dnc_source_erasure.sql and 0116_dnc_source_erasure_validate.sql
// (docs/security.md SEC113). globalSetup has applied every migration. Pins the wider source CHECK
// (an erasure's entry is `erasure`, an unknown source still refused), that 0116 left it validated,
// then down (the four older sources only) and up again.
import { readdirSync } from 'node:fs';
import { runner } from 'node-pg-migrate';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../../../src/migrations-dir.js';
import { TEST_DB_URL } from '../../helpers/test-db.js';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { insertRow, insertTenant } from '../fixtures.js';

const pool = () => getTestPool();

beforeEach(truncateAll);
afterAll(closeTestPool);

const migrate = (direction: 'up' | 'down', count = Infinity) =>
  runner({ databaseUrl: TEST_DB_URL, dir: MIGRATIONS_DIR, direction, migrationsTable: 'pgmigrations', count, log: () => {}, noLock: true });

const FILE = '0115_dnc_source_erasure.sql';

/** Roll 0115 (and anything after it) back, run `body`, and always re-apply. */
async function whileDown(body: () => Promise<void>): Promise<void> {
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  await migrate('down', files.length - files.indexOf(FILE));
  try {
    await body();
  } finally {
    await migrate('up');
  }
}

const entry = (tenantId: string, source: string) =>
  insertRow('dnc_entries', { tenant_id: tenantId, phone_e164: '+919876543210', source });

async function constraint(): Promise<{ def: string; validated: boolean }> {
  const { rows } = await pool().query<{ def: string; validated: boolean }>(
    `SELECT pg_get_constraintdef(oid) AS def, convalidated AS validated
       FROM pg_constraint WHERE conrelid = 'dnc_entries'::regclass AND conname = 'ck_dnc_entries_source'`,
  );
  return rows[0]!;
}

describe('0115 / 0116 — the erasure source on a DNC entry', () => {
  it('an entry may be written with source erasure', async () => {
    const tenant = await insertTenant();
    await expect(entry(tenant.id, 'erasure')).resolves.toMatchObject({ source: 'erasure' });
  });

  it('the older sources still go in, and an unknown one is still refused', async () => {
    const tenant = await insertTenant();
    for (const [i, source] of ['agent', 'import', 'api', 'regulator'].entries()) {
      await expect(insertRow('dnc_entries', { tenant_id: tenant.id, phone_e164: `+91987654321${i}`, source }))
        .resolves.toMatchObject({ source });
    }
    await expect(entry(tenant.id, 'purge')).rejects.toMatchObject({ code: '23514', constraint: 'ck_dnc_entries_source' });
  });

  it('0116 left the CHECK validated', async () => {
    const c = await constraint();
    expect(c.validated).toBe(true);
    expect(c.def).toContain("'erasure'");
  });

  it('down refuses an erasure entry again; up allows it', async () => {
    await whileDown(async () => {
      const tenant = await insertTenant();
      await expect(entry(tenant.id, 'erasure')).rejects.toMatchObject({ code: '23514', constraint: 'ck_dnc_entries_source' });
      expect((await constraint()).def).not.toContain("'erasure'");
    });
    const tenant = await insertTenant();
    await expect(entry(tenant.id, 'erasure')).resolves.toMatchObject({ source: 'erasure' });
  });
});
