import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The `tenant_access` station frame (docs/tenant-access.md TA14, TA16) through the REAL app: the
 * real agency runtime and its real `StationRegistry`, the station token minted over HTTP (an
 * allow-listed write, so it works while on hold) and the station socket at the console's path.
 *
 *  1. A station of a held tenant gets `{ event: 'tenant_access', access }` right after `ready`,
 *     always the agent view (the agent message or the standard line, never the reason).
 *  2. A change of the hold (the service's reload sees a new version) reaches the open socket.
 *  3. Restore reaches it as `access: null`.
 *  4. A station of an active tenant is sent no such frame.
 * Each count is exact, read after a ping round trip, so a duplicated frame fails it. The relay is
 * registered twice on the registry, as one process does it (`startAgency`, then the attach).
 * Mutation-checked: without the send after `ready` (1) goes red; without the relay (2) and (3) do;
 * without the relay's once-per-registry check (2) and (3) go red on a second frame.
 */

const mocks = vi.hoisted(() => {
  process.env['SUPER_ADMIN_JWT_SECRET'] = 'tenant-access-frame-secret-0123456789';
  return { verifyIdToken: vi.fn() };
});

vi.mock('../../../src/auth/firebase.js', () => ({
  initFirebase: vi.fn(),
  verifyIdToken: mocks.verifyIdToken,
}));

import type { FastifyInstance } from 'fastify';
import { closePool, getPool, initDbPool } from '@magick-agency/db';
import { TenantAccessRepository } from '@magick-agency/db/repositories/tenant-access.repository';
import { TENANT_ACCESS_STANDARD_AGENT_MESSAGE } from '@magick-agency/contracts/api/platform/tenant-access';
import { TEST_DB_URL, closeTestPool, getTestPool, truncateAll } from '../../../../../packages/db/test/helpers/test-db.js';
import {
  insertAccount,
  insertMembership,
  insertTenant,
  insertUser,
} from '../../../../../packages/db/test/integration/setup/platform-factories.js';
import { closeTestRedis, flushTestRedis, getTestRedis } from '../../helpers/test-redis.js';
import { insertAgencyCampaign, insertAgentSession } from '../agency/agency-factories.js';
import { config } from '../../../src/config/index.js';
import { buildApp } from '../../../src/app.js';
import type { AppContext } from '../../../src/app-context.js';
import { getAgencyRuntime, resetAgencyRuntimeForTests } from '../../../src/bootstrap/agency.js';
import { ensureTenantAccessStationRelay } from '../../../src/agency/station-registry.js';
import { resetVoiceEngineForTests } from '../../../src/bootstrap/voice.js';
import { redisCache } from '../../../src/cache/redis-cache.js';
import {
  initTenantAccessService,
  resetTenantAccessServiceForTests,
  type TenantAccessService,
} from '../../../src/tenant-access/index.js';

/** See `agency-runtime-routes.test.ts`: `injectWS` needs the socket address a real upgrade has. */
const WS_UPGRADE = { socket: { remoteAddress: '127.0.0.1' } } as unknown as Parameters<FastifyInstance['injectWS']>[1];
type Ws = Awaited<ReturnType<FastifyInstance['injectWS']>>;

let app: FastifyInstance;
let svc: TenantAccessService;

interface Floor { tenant: string; account: string; agent: { id: string; tok: string }; session: string }

async function floor(): Promise<Floor> {
  const tenant = (await insertTenant()).id as string;
  const account = (await insertAccount({ tenant_id: tenant })).id as string;
  await getTestPool().query(
    `INSERT INTO feature_flag_overrides (flag_key, scope_type, tenant_id, value) VALUES ('agency_dialer_enabled', 'tenant', $1, 'true'::jsonb)`,
    [tenant],
  );
  const u = await insertUser();
  await insertMembership({ user_id: u.id, tenant_id: tenant, account_id: account, role: 'agent' });
  const campaign = (await insertAgencyCampaign({ tenant_id: tenant, account_id: account, status: 'paused', pause_reason: 'account_on_hold', paused_at: new Date() })).id as string;
  const session = (await insertAgentSession(campaign, { tenant_id: tenant, account_id: account, agent_user_id: u.id, state: 'break', break_reason: 'lunch' })).id as string;
  return { tenant, account, agent: { id: u.id as string, tok: `tok:${u.firebase_uid as string}` }, session };
}

async function hold(tenant: string, agentMessage: string | null) {
  await getTestPool().query(
    `INSERT INTO tenant_access (tenant_id, level, reason, message, agent_message) VALUES ($1, 'read_only', 'payment_due', 'Payment is due.', $2)`,
    [tenant, agentMessage],
  );
  await svc.load();
}

/** Open the floor's station socket, collecting every frame it is sent. */
async function openStation(f: Floor): Promise<{ ws: Ws; frames: Array<Record<string, unknown>> }> {
  const minted = await app.inject({
    method: 'POST', url: `/proxy/agency/sessions/${f.session}/station-token`,
    headers: { authorization: `Bearer ${f.agent.tok}`, 'x-tenant-id': f.tenant, 'x-account-id': f.account, 'content-type': 'application/json' },
    payload: '{}',
  });
  expect(minted.statusCode, minted.body).toBe(200);
  const token = new URL(`http://x${minted.json().station_ws_url}`).searchParams.get('token')!;
  const ws = await app.injectWS(`/proxy/agency/station/${f.session}?token=${token}`, WS_UPGRADE);
  const frames: Array<Record<string, unknown>> = [];
  ws.on('message', (raw: Buffer) => frames.push(JSON.parse(raw.toString()) as Record<string, unknown>));
  await vi.waitFor(() => expect(frames.some((x) => x.event === 'ready')).toBe(true), { timeout: 5_000 });
  return { ws, frames };
}

/** A round trip on the socket: every frame sent before the pong has arrived when this returns. */
async function roundTrip(ws: Ws, frames: Array<Record<string, unknown>>): Promise<void> {
  const before = frames.filter((x) => x.event === 'pong').length;
  ws.send(JSON.stringify({ event: 'ping', ts: Date.now() }));
  await vi.waitFor(() => expect(frames.filter((x) => x.event === 'pong').length).toBe(before + 1), { timeout: 5_000 });
}

async function closeAndSettle(ws: Ws, sessionId: string) {
  const closed = new Promise<void>((resolve) => ws.on('close', () => resolve()));
  ws.close();
  await closed;
  const deadline = Date.now() + 5_000;
  for (;;) {
    const { rows } = await getTestPool().query<{ state: string }>('SELECT state FROM agency_agent_sessions WHERE id = $1', [sessionId]);
    if (rows[0]?.state === 'offline' || Date.now() > deadline) break;
    await new Promise((r) => setTimeout(r, 50));
  }
}

const accessFrames = (frames: Array<Record<string, unknown>>) => frames.filter((x) => x.event === 'tenant_access');

beforeAll(async () => {
  initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 6 });
  mocks.verifyIdToken.mockImplementation(async (token: string) => {
    if (!token.startsWith('tok:')) throw new Error('bad token');
    return { uid: token.slice(4), email: 'frame@example.com', email_verified: true };
  });
  await flushTestRedis();
  redisCache.init(getTestRedis());
  resetVoiceEngineForTests();
  await resetAgencyRuntimeForTests();
  resetTenantAccessServiceForTests();
  svc = initTenantAccessService({
    repo: new TenantAccessRepository(getPool()), pool: getPool(),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });
  const ctx: AppContext = { config, pool: getPool(), redis: getTestRedis() };
  app = await buildApp({ ctx });
  await app.ready();
});

beforeEach(async () => {
  await truncateAll();
  await flushTestRedis();
  await svc.load();
});

afterAll(async () => {
  await app?.close();
  await resetAgencyRuntimeForTests();
  resetVoiceEngineForTests();
  resetTenantAccessServiceForTests();
  await closePool();
  await closeTestPool();
  await closeTestRedis();
});

describe('the tenant_access station frame', () => {
  it('follows `ready` on a held tenant\'s station, in the agent view; then each change; then null on restore', async () => {
    const f = await floor();
    await hold(f.tenant, null);
    // `startAgency`'s registration; the station's attach registers again (one relay must result).
    ensureTenantAccessStationRelay(getAgencyRuntime()!.stations);
    const { ws, frames } = await openStation(f);

    await vi.waitFor(() => expect(accessFrames(frames)).toHaveLength(1), { timeout: 5_000 });
    await roundTrip(ws, frames);
    expect(accessFrames(frames)).toHaveLength(1);
    const readyAt = frames.findIndex((x) => x.event === 'ready');
    const firstAt = frames.findIndex((x) => x.event === 'tenant_access');
    expect(firstAt).toBe(readyAt + 1);
    const first = accessFrames(frames)[0]!;
    expect(first.access).toEqual({
      level: 'read_only',
      since: svc.get(f.tenant)!.since.toISOString(),
      message: TENANT_ACCESS_STANDARD_AGENT_MESSAGE,
      reason: null,
      audience: 'agent',
      version: svc.get(f.tenant)!.updatedAt.getTime(),
    });
    expect(JSON.stringify(first)).not.toContain('Payment is due.');

    // A change of the hold's agent message, seen by the reload (a new version).
    await getTestPool().query(
      `UPDATE tenant_access SET agent_message = 'Calls are paused for now.', updated_at = now() + interval '1 second' WHERE tenant_id = $1`,
      [f.tenant],
    );
    await svc.load();
    await vi.waitFor(() => expect(accessFrames(frames).length).toBeGreaterThanOrEqual(2), { timeout: 5_000 });
    await roundTrip(ws, frames);
    expect(accessFrames(frames)).toHaveLength(2);
    expect(accessFrames(frames)[1]!.access).toMatchObject({ message: 'Calls are paused for now.', audience: 'agent', reason: null });

    // Restore.
    await getTestPool().query('DELETE FROM tenant_access WHERE tenant_id = $1', [f.tenant]);
    await svc.load();
    await vi.waitFor(() => expect(accessFrames(frames).length).toBeGreaterThanOrEqual(3), { timeout: 5_000 });
    await roundTrip(ws, frames);
    expect(accessFrames(frames)).toHaveLength(3);
    expect(accessFrames(frames)[2]).toEqual({ event: 'tenant_access', access: null });

    await closeAndSettle(ws, f.session);
  });

  it('an active tenant\'s station is sent no tenant_access frame, and another tenant\'s hold does not reach it', async () => {
    const f = await floor();
    const g = await floor();
    const { ws, frames } = await openStation(f);
    await roundTrip(ws, frames);
    expect(accessFrames(frames)).toEqual([]);

    await hold(g.tenant, null);
    await roundTrip(ws, frames);
    expect(accessFrames(frames)).toEqual([]);
    await closeAndSettle(ws, f.session);
  });
});
