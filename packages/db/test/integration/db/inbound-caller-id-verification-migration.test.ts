// Real Postgres: migrations/0111_inbound_caller_id_verification.sql and its validation, 0112
// (docs/security.md SEC93). globalSetup has applied every migration. Pins the column (type,
// nullability, default, comment), its CHECK (validated by 0112), the Up's and Down's lock timeout,
// and down then up with rows in place: a verified call reads `unknown` again after a down and up
// (the answer goes with the column).
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runner } from 'node-pg-migrate';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../../../src/migrations-dir.js';
import { TEST_DB_URL } from '../../helpers/test-db.js';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { ACCOUNT, TENANT } from '../fixtures.js';

const pool = () => getTestPool();

beforeEach(truncateAll);
afterAll(closeTestPool);

// No migration lock: nothing else migrates this file's own database copy.
const migrate = (direction: 'up' | 'down', count = Infinity) =>
  runner({ databaseUrl: TEST_DB_URL, dir: MIGRATIONS_DIR, direction, migrationsTable: 'pgmigrations', count, log: () => {}, noLock: true });

const FILE = '0111_inbound_caller_id_verification.sql';
const VALIDATE = '0112_inbound_caller_id_verification_validate.sql';

function stepsDownTo(file: string): number {
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  return files.length - files.indexOf(file);
}

async function column(): Promise<string | undefined> {
  const { rows } = await pool().query<{ data_type: string; is_nullable: string; column_default: string | null; len: number | null }>(
    `SELECT data_type, is_nullable, column_default, character_maximum_length AS len FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'agency_inbound_calls' AND column_name = 'caller_id_verification'`);
  const r = rows[0];
  return r && `${r.data_type}(${r.len})${r.is_nullable === 'NO' ? ' not null' : ''}${r.column_default ? ` default ${r.column_default}` : ''}`;
}

function section(file: string, which: 'up' | 'down'): string[] {
  const text = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
  const part = which === 'up'
    ? text.split(/^-- Down Migration/m)[0]!.split(/^-- Up Migration/m)[1]!
    : text.split(/^-- Down Migration/m)[1]!;
  return part.replace(/--.*$/gm, '').split(';').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

let seq = 0;
async function insertInbound(verification?: string): Promise<string> {
  seq += 1;
  const { rows } = await pool().query<{ id: string }>(
    `INSERT INTO agency_inbound_calls (tenant_id, account_id, provider_call_id, from_e164, to_e164${verification ? ', caller_id_verification' : ''})
     VALUES ($1, $2, $3, '+14155550123', '+14155550100'${verification ? ', $4' : ''}) RETURNING id`,
    verification ? [TENANT, ACCOUNT, `CA-v-${seq}`, verification] : [TENANT, ACCOUNT, `CA-v-${seq}`],
  );
  return rows[0]!.id;
}

describe('0111 / 0112 — whether the carrier vouched for an inbound caller', () => {
  it('Up and Down each start with a lock timeout', () => {
    expect(section(FILE, 'up')[0]).toBe("SET LOCAL lock_timeout = '10s'");
    expect(section(FILE, 'down')[0]).toBe("SET LOCAL lock_timeout = '10s'");
  });

  it('adds caller_id_verification, not null with default unknown, commented, checked and validated', async () => {
    expect(await column()).toBe("character varying(16) not null default 'unknown'::character varying");
    const plain = await insertInbound();
    const verified = await insertInbound('verified');
    await insertInbound('unverified');
    const { rows } = await pool().query<{ id: string; v: string }>(
      'SELECT id, caller_id_verification AS v FROM agency_inbound_calls WHERE id = ANY($1::uuid[])', [[plain, verified]]);
    expect(Object.fromEntries(rows.map((r) => [r.id, r.v]))).toEqual({ [plain]: 'unknown', [verified]: 'verified' });
    await expect(insertInbound('spoofed')).rejects.toMatchObject({ code: '23514' });
    await expect(pool().query('UPDATE agency_inbound_calls SET caller_id_verification = NULL')).rejects.toMatchObject({ code: '23502' });
    const { rows: con } = await pool().query<{ convalidated: boolean }>(
      `SELECT convalidated FROM pg_constraint WHERE conname = 'ck_agency_inbound_calls_caller_id_verification'`);
    expect(con).toEqual([{ convalidated: true }]);
    const { rows: c } = await pool().query<{ c: string | null }>(
      `SELECT col_description('agency_inbound_calls'::regclass, attnum) AS c FROM pg_attribute
        WHERE attrelid = 'agency_inbound_calls'::regclass AND attname = 'caller_id_verification'`);
    expect(c[0]!.c).toMatch(/SEC93/);
  });

  it('0112 only validates; its Down changes nothing', () => {
    expect(section(VALIDATE, 'up')).toEqual([
      'ALTER TABLE agency_inbound_calls VALIDATE CONSTRAINT ck_agency_inbound_calls_caller_id_verification',
    ]);
    expect(section(VALIDATE, 'down')).toEqual(['SELECT 1']);
  });

  it('down drops it; up adds it back as unknown on the rows already there', async () => {
    const id = await insertInbound('verified');
    await migrate('down', stepsDownTo(FILE));
    try {
      expect(await column()).toBeUndefined();
      await migrate('up');
      const { rows } = await pool().query('SELECT caller_id_verification FROM agency_inbound_calls WHERE id = $1', [id]);
      expect(rows).toEqual([{ caller_id_verification: 'unknown' }]);
    } finally {
      await migrate('up');
    }
    expect(await column()).toBe("character varying(16) not null default 'unknown'::character varying");
  });
});
