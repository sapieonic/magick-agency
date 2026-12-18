/**
 * Postgres and Redis for an e2e run, and a fresh, migrated database.
 *
 * In order of preference: the project's own infra already up on 5436 / 6383 (`pnpm infra:up`,
 * or CI's service containers); else `docker compose` with `docker/docker-compose.dev.yml`; else
 * local `postgres` / `redis-server` binaries started under `apps/e2e/.run/` on the same ports.
 * The local binaries this run started are stopped at the end; containers `docker compose`
 * started stay up, as `pnpm infra:up` leaves them (`pnpm infra:down` stops them).
 *
 * A run takes a lock (`takeRunLock`) before it drops its database, so two runs on one database
 * (two worktrees, two terminals) cannot wipe each other: the second refuses to start.
 */
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import net from 'node:net';
import { delimiter, dirname, join } from 'node:path';
import pg from 'pg';
import { Redis } from 'ioredis';
import { PG, REDIS, REPO_ROOT, RUN_DIR, databaseUrl } from './env.js';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * The programs the server decodes an uploaded recording with (`apps/server/src/audio/decode.ts`:
 * WAV and OGG through `sndfile-convert`, MP3 through `mpg123`), each with the package that has it.
 * The server finds them on its PATH, the only part of the caller's environment it gets
 * (`startServer` in `run.ts`). Without them every upload is refused as "could not be read as
 * audio", which fails `19-predictive` at its clip, far from the cause.
 */
export const AUDIO_DECODERS = [
  { bin: 'sndfile-convert', apt: 'sndfile-programs', brew: 'libsndfile' },
  { bin: 'mpg123', apt: 'mpg123', brew: 'mpg123' },
] as const;

function onPath(bin: string, path: string): boolean {
  return path.split(delimiter).some((dir) => {
    if (dir === '') return false;
    const file = join(dir, bin);
    try {
      accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch {
      return false;
    }
  });
}

/** Refuses a run whose server could not decode an uploaded recording, saying what to install. */
export function assertAudioDecoders(path = process.env['PATH'] ?? ''): void {
  const missing = AUDIO_DECODERS.filter((d) => !onPath(d.bin, path));
  if (missing.length === 0) return;
  throw new Error(
    `${missing.map((d) => d.bin).join(' and ')} not found on PATH: the server decodes uploaded recordings with them. ` +
      `Install ${missing.map((d) => d.apt).join(' ')} (apt) or ${missing.map((d) => d.brew).join(' ')} (brew).`,
  );
}

export function portOpen(port: number, host = '127.0.0.1', timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ port, host });
    const done = (ok: boolean) => { s.destroy(); resolve(ok); };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

async function waitFor(what: string, check: () => Promise<boolean>, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(500);
  }
}

async function pgReady(): Promise<boolean> {
  const c = new pg.Client({ connectionString: databaseUrl('postgres'), connectionTimeoutMillis: 2000 });
  try {
    await c.connect();
    await c.query('select 1');
    return true;
  } catch {
    return false;
  } finally {
    await c.end().catch(() => undefined);
  }
}

function dockerUsable(): boolean {
  return spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;
}

function pgBinDir(): string | null {
  const onPath = spawnSync('sh', ['-c', 'command -v pg_ctl'], { encoding: 'utf8' }).stdout.trim();
  if (onPath) return dirname(onPath);
  const base = '/usr/lib/postgresql';
  if (!existsSync(base)) return null;
  const versions = readdirSync(base).sort((a, b) => Number(b) - Number(a));
  for (const v of versions) if (existsSync(join(base, v, 'bin', 'pg_ctl'))) return join(base, v, 'bin');
  return null;
}

export interface Infra {
  stop(): Promise<void>;
}

/** Make sure Postgres and Redis answer on the project's ports, starting them if needed. */
export async function ensureInfra(log: (m: string) => void): Promise<Infra> {
  const stops: Array<() => Promise<void> | void> = [];
  const pgUp = await portOpen(PG.port, PG.host);
  const redisUp = await portOpen(REDIS.port, REDIS.host);

  if ((!pgUp || !redisUp) && dockerUsable()) {
    log('infra: starting Postgres and Redis with docker compose');
    execFileSync('docker', ['compose', '-f', join(REPO_ROOT, 'docker', 'docker-compose.dev.yml'), 'up', '-d', '--wait'], { stdio: 'inherit' });
  } else {
    if (!pgUp) stops.push(await startLocalPostgres(log));
    if (!redisUp) stops.push(await startLocalRedis(log));
  }
  await waitFor('Postgres', pgReady);
  await waitFor('Redis', () => portOpen(REDIS.port, REDIS.host));
  return {
    async stop() {
      for (const s of stops.reverse()) await s();
    },
  };
}

async function startLocalPostgres(log: (m: string) => void): Promise<() => void> {
  const bin = pgBinDir();
  if (!bin) throw new Error(`no Postgres on ${PG.port}, no usable docker and no local Postgres binaries: run pnpm infra:up`);
  const dataDir = join(RUN_DIR, 'pgdata');
  mkdirSync(RUN_DIR, { recursive: true });
  // Postgres refuses to run as root; run it as the `postgres` user when we are root.
  const asRoot = process.getuid?.() === 0;
  const run = (cmd: string, args: string[]) => {
    if (asRoot) {
      execFileSync('chown', ['-R', 'postgres:postgres', dataDir]);
      execFileSync('su', ['postgres', '-c', [join(bin, cmd), ...args].map((a) => `'${a}'`).join(' ')], { stdio: 'inherit' });
    } else {
      execFileSync(join(bin, cmd), args, { stdio: 'inherit' });
    }
  };
  mkdirSync(dataDir, { recursive: true });
  if (!existsSync(join(dataDir, 'PG_VERSION'))) {
    log(`infra: initdb ${dataDir}`);
    run('initdb', ['-D', dataDir, '-U', PG.user, '--auth=trust']);
  }
  log(`infra: starting local Postgres on ${PG.port}`);
  run('pg_ctl', ['-D', dataDir, '-o', `-p ${PG.port} -c max_connections=300 -k /tmp`, '-l', join(dataDir, 'server.log'), '-w', 'start']);
  return () => {
    try { run('pg_ctl', ['-D', dataDir, '-m', 'fast', 'stop']); } catch { /* already down */ }
  };
}

async function startLocalRedis(log: (m: string) => void): Promise<() => void> {
  log(`infra: starting local redis-server on ${REDIS.port}`);
  const child: ChildProcess = spawn('redis-server', ['--port', String(REDIS.port), '--save', '', '--appendonly', 'no'], { stdio: 'ignore' });
  child.on('error', (err) => log(`infra: redis-server failed: ${err.message}`));
  return () => { child.kill('SIGTERM'); };
}

export interface RunLock {
  release(): Promise<void>;
}

/**
 * A session-level advisory lock, keyed on the e2e database's name and held on the maintenance
 * database (`postgres`, which a run never drops) until the run ends. A second run against the
 * same database refuses instead of dropping it under the first (`DROP … WITH (FORCE)` would
 * cut the live run's connections).
 */
export async function takeRunLock(): Promise<RunLock> {
  const c = new pg.Client({ connectionString: databaseUrl('postgres') });
  await c.connect();
  const key = `magick-agency-e2e:${PG.database}`;
  const { rows } = await c.query<{ ok: boolean }>('SELECT pg_try_advisory_lock(hashtext($1)) AS ok', [key]);
  if (!rows[0]?.ok) {
    await c.end();
    throw new Error(`another e2e run is using ${PG.database} on ${PG.host}:${PG.port}: wait for it to finish (or give this one E2E_DB_NAME=${PG.database}_<x> and its own ports)`);
  }
  return {
    async release() {
      await c.query('SELECT pg_advisory_unlock(hashtext($1))', [key]).catch(() => undefined);
      await c.end().catch(() => undefined);
    },
  };
}

/**
 * Drop and recreate the e2e database, migrate it, and empty the e2e Redis db. Redis is checked
 * first, so a refusal leaves both stores as they were.
 */
export async function freshDatabase(log: (m: string) => void): Promise<void> {
  const redis = new Redis({ host: REDIS.host, port: REDIS.port, db: REDIS.db, lazyConnect: true, maxRetriesPerRequest: 2 });
  await redis.connect();
  try {
    // Never flush a db another client is on (an integration worker configured onto it, a
    // server left running): refuse, naming them.
    const me = Number(await redis.client('ID'));
    const others = String(await redis.client('LIST'))
      .split('\n')
      .filter((line) => new RegExp(`\\bdb=${REDIS.db}\\b`).test(line) && !new RegExp(`^id=${me}\\b`).test(line));
    if (others.length > 0) {
      throw new Error(`e2e refuses to flush Redis db ${REDIS.db}: ${others.length} other client(s) are on it (${others.map((l) => /addr=(\S+)/.exec(l)?.[1]).join(', ')})`);
    }

    const admin = new pg.Client({ connectionString: databaseUrl('postgres') });
    await admin.connect();
    try {
      log(`db: recreating ${PG.database}`);
      await admin.query(`DROP DATABASE IF EXISTS ${PG.database} WITH (FORCE)`);
      await admin.query(`CREATE DATABASE ${PG.database}`);
    } finally {
      await admin.end();
    }
    log('db: migrating');
    // node-pg-migrate prints a line per migration (and timestamp notes on stderr): shown only on failure.
    const migrate = spawnSync('pnpm', ['--filter', '@magick-agency/db', 'run', 'migrate:up'], {
      cwd: REPO_ROOT,
      env: { ...process.env, DATABASE_URL: databaseUrl() },
      encoding: 'utf8',
    });
    if (migrate.status !== 0) {
      process.stderr.write(`${migrate.stdout}\n${migrate.stderr}\n`);
      throw new Error(`migrations failed (exit ${migrate.status})`);
    }
    await redis.flushdb();
  } finally {
    await redis.quit().catch(() => undefined);
  }
}
