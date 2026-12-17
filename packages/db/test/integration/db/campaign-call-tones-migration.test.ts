// Real Postgres: migrations/0102_campaign_call_tones.sql (docs/agent-station.md AS24).
// globalSetup has applied every migration. Pins the column (type, nullability, default, comment),
// the Up's and Down's lock timeout, and down then up with rows in place: a campaign that had
// turned its tones off reads `true` again after a down and up (the choice goes with the column).
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runner } from 'node-pg-migrate';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../../../src/migrations-dir.js';
import { TEST_DB_URL } from '../../helpers/test-db.js';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { insertCampaign } from '../fixtures.js';

const pool = () => getTestPool();

beforeEach(truncateAll);
afterAll(closeTestPool);

// No migration lock: nothing else migrates this file's own database copy.
const migrate = (direction: 'up' | 'down', count = Infinity) =>
  runner({ databaseUrl: TEST_DB_URL, dir: MIGRATIONS_DIR, direction, migrationsTable: 'pgmigrations', count, log: () => {}, noLock: true });

const FILE = '0102_campaign_call_tones.sql';

function stepsDownTo(file: string): number {
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  return files.length - files.indexOf(file);
}

async function column(): Promise<string | undefined> {
  const { rows } = await pool().query<{ data_type: string; is_nullable: string; column_default: string | null }>(
    `SELECT data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'agency_campaigns' AND column_name = 'call_tones'`);
  const r = rows[0];
  return r && `${r.data_type}${r.is_nullable === 'NO' ? ' not null' : ''}${r.column_default ? ` default ${r.column_default}` : ''}`;
}

function section(file: string, which: 'up' | 'down'): string[] {
  const text = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
  const part = which === 'up'
    ? text.split(/^-- Down Migration/m)[0]!.split(/^-- Up Migration/m)[1]!
    : text.split(/^-- Down Migration/m)[1]!;
  return part.replace(/--.*$/gm, '').split(';').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

describe('0102 — a campaign\'s call tones', () => {
  it('Up and Down each start with a lock timeout', () => {
    expect(section(FILE, 'up')[0]).toBe("SET LOCAL lock_timeout = '10s'");
    expect(section(FILE, 'down')[0]).toBe("SET LOCAL lock_timeout = '10s'");
  });

  it('adds call_tones, a boolean not null with default true, commented', async () => {
    expect(await column()).toBe('boolean not null default true');
    expect(await insertCampaign()).toMatchObject({ call_tones: true });
    expect(await insertCampaign({ call_tones: false })).toMatchObject({ call_tones: false });
    await expect(pool().query('UPDATE agency_campaigns SET call_tones = NULL')).rejects.toMatchObject({ code: '23502' });
    const { rows } = await pool().query<{ c: string | null }>(
      `SELECT col_description('agency_campaigns'::regclass, attnum) AS c FROM pg_attribute
        WHERE attrelid = 'agency_campaigns'::regclass AND attname = 'call_tones'`);
    expect(rows[0]!.c).toMatch(/AS24/);
  });

  it('down drops it; up adds it back as true on the rows already there', async () => {
    const c = await insertCampaign({ call_tones: false });
    await migrate('down', stepsDownTo(FILE));
    try {
      expect(await column()).toBeUndefined();
      await migrate('up', 1);
      const { rows } = await pool().query('SELECT call_tones FROM agency_campaigns WHERE id = $1', [c.id]);
      expect(rows).toEqual([{ call_tones: true }]);
    } finally {
      await migrate('up');
    }
    expect(await column()).toBe('boolean not null default true');
  });
});
