// Real Postgres: migrations/0129_gossip_recording_deletions.sql and its repository (docs/gossip.md GS11):
// whichever way a call goes, its recording is listed for deletion, and no other carrier's ever is.
import { randomUUID } from 'node:crypto';
import { runner } from 'node-pg-migrate';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MIGRATIONS_DIR } from '../../../src/migrations-dir.js';
import { gossipRecordingDeletionRepository as repo } from '../../../src/repositories/gossip-recording-deletion.repository.js';
import { TEST_DB_URL } from '../../helpers/test-db.js';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';

vi.mock('../../../src/connection.js', () => ({ getPool: () => getTestPool(), healthCheck: async () => true }));

beforeEach(truncateAll);
afterAll(closeTestPool);

const q = (sql: string, values: unknown[] = []) => getTestPool().query(sql, values);
const URL_ = 'https://edge-recordings.s3.ap-south-1.amazonaws.com/agency/2027/01/01/call_01JZ8Q4W7N2M5K9T3V6X0Y1ABC.wav';
const listed = async () => (await q('SELECT recording_url FROM gossip_recording_deletions ORDER BY 1')).rows.map((r) => r.recording_url as string);

async function call(over: { provider?: string; url?: string | null; requested?: boolean } = {}): Promise<{ id: string; tenant: string }> {
  const tenant = (await q(`INSERT INTO tenants (name, slug) VALUES ('T', $1) RETURNING id::text`, [randomUUID()])).rows[0].id as string;
  const { rows } = await q(
    `INSERT INTO agency_calls (tenant_id, account_id, caller_id, destination_phone, provider, status, recording_requested, recording_url)
     VALUES ($1, $2, '+918035550100', '+919812345678', $3, 'completed', $4, $5) RETURNING id::text`,
    [tenant, randomUUID(), over.provider ?? 'gossip', over.requested ?? true, over.url === undefined ? URL_ : over.url]);
  return { id: rows[0].id as string, tenant };
}

describe('a call goes and its recording is listed', () => {
  it('deleted, or erased in place, or its address changed', async () => {
    for (const gone of [
      'DELETE FROM agency_calls WHERE id = $1',
      `UPDATE agency_calls SET analysis_status = 'deleted' WHERE id = $1`,
      'UPDATE agency_calls SET recording_url = NULL WHERE id = $1',
    ]) {
      await q('DELETE FROM gossip_recording_deletions');
      const { id } = await call();
      await q(gone, [id]);
      expect(await listed(), gone).toEqual([URL_]);
    }
  });

  it('only when the transaction commits', async () => {
    const { id } = await call();
    const client = await getTestPool().connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM agency_calls WHERE id = $1', [id]);
      await client.query('ROLLBACK');
    } finally { client.release(); }
    expect(await listed()).toEqual([]);
  });

  it('not for another carrier, a call with none, or any other change', async () => {
    for (const over of [{ provider: 'twilio' }, { provider: 'plivo' }, { provider: 'voicelink' }, { url: null }]) {
      await q('DELETE FROM agency_calls WHERE id = $1', [(await call(over)).id]);
    }
    const { id } = await call();
    await q(`UPDATE agency_calls SET analysis_status = 'completed', recording_url = recording_url, talk_time_seconds = 5 WHERE id = $1`, [id]);
    expect(await listed()).toEqual([]);
  });
});

describe('a recording that arrives', () => {
  it('stays with the call that has it, and is listed for one that is gone, erased or never asked', async () => {
    const kept = await call();
    expect(await repo.claimOrphan(kept.id, URL_)).toBe(false);
    expect(await listed()).toEqual([]);

    expect(await repo.claimOrphan(randomUUID(), URL_)).toBe(true);
    // Listed once, however often the edge says it.
    expect(await repo.claimOrphan(randomUUID(), URL_)).toBe(false);
    expect(await listed()).toEqual([URL_]);

    const unasked = await call({ requested: false });
    const erased = await call();
    await q(`UPDATE agency_calls SET analysis_status = 'deleted' WHERE id = $1`, [erased.id]);
    for (const { id } of [unasked, erased]) {
      await q('DELETE FROM gossip_recording_deletions');
      expect(await repo.claimOrphan(id, URL_)).toBe(true);
    }
  });
});

describe('the list', () => {
  it('gives what is due, waits longer after each failure, and is never given up', async () => {
    await repo.claimOrphan(randomUUID(), URL_);
    await q(`UPDATE gossip_recording_deletions SET requested_at = now() - interval '2 hours'`);
    expect(await repo.due(10)).toEqual([URL_]);
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      await repo.failed(URL_);
      waits.push(Math.round((await q('SELECT EXTRACT(EPOCH FROM next_attempt_at - now())::float8 AS s FROM gossip_recording_deletions')).rows[0].s as number));
    }
    const fresh = URL_.replace('ABC', 'XYZ');
    await repo.claimOrphan(randomUUID(), fresh);
    await q(`UPDATE gossip_recording_deletions SET next_attempt_at = now() - interval '1 day' WHERE recording_url = $1`, [URL_]);
    expect(await repo.due(1)).toEqual([fresh]);
    await repo.done(fresh);
    await repo.failed(URL_);
    expect(waits.map((w) => Math.round(w / 60))).toEqual([1, 2, 4, 8, 16, 32, 60, 60]);
    expect(await repo.due(10)).toEqual([]);
    expect(await repo.oldestWaitSeconds()).toBeGreaterThanOrEqual(7_200);
    await repo.done(URL_);
    expect(await repo.oldestWaitSeconds()).toBe(0);
  });
});

it('goes down and up again', async () => {
  const migrate = (direction: 'up' | 'down', count = Infinity) =>
    runner({ databaseUrl: TEST_DB_URL, dir: MIGRATIONS_DIR, direction, migrationsTable: 'pgmigrations', count, log: () => {}, noLock: true });
  const { rows } = await q(`SELECT count(*)::int AS n FROM pgmigrations WHERE name >= '0129'`);
  try {
    await migrate('down', rows[0].n as number);
    const { id } = await call();
    await q('DELETE FROM agency_calls WHERE id = $1', [id]);
    expect((await q(`SELECT to_regclass('gossip_recording_deletions') AS t`)).rows[0].t).toBeNull();
  } finally {
    await migrate('up');
  }
  const { id } = await call();
  await q('DELETE FROM agency_calls WHERE id = $1', [id]);
  expect(await listed()).toEqual([URL_]);
}, 60_000);
