import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Tenant access, gate 1 (docs/tenant-access.md TA3–TA5, TA14, TA17) through the REAL app
 * (`buildApp` with a real context: the agency runtime, real Redis and Postgres), with the real
 * session → tenant-context → gate → RBAC chain (Firebase's token check is the one stub) and
 * this process's tenant access service loaded from the table.
 *
 * What it pins:
 *  1. A tenant on hold is refused 423 with the exact body on a write that is not allow-listed
 *     (resume, a manual call, an invite), and nothing is written. A new join or soft-phone
 *     session is refused 423 by its route; the agent's live one is rehydrated (TA48).
 *  2. The allow-listed writes reach their handlers and succeed (an outcome on a call in
 *     wrap-up, pause, customer search and export); every GET is served.
 *  3. `x-tenant-access` is on the allowed and the refused answers alike; an active tenant reads
 *     `active` and is not affected.
 *  4. Invite claim into a held tenant is 423 and the invite stays pending (TA17).
 *  5. The sweep: every expected-denied write answers 423 and no allow-listed write does, for a
 *     tenant owner of a held tenant (the classification in
 *     `test/helpers/tenant-access-write-classification.ts` is true of the real app).
 *  6. `/auth/me` carries `access` in each user's audience (TA13).
 * Mutation-checked: without the gate call in `tenantContextMiddleware` (1), (3) and (5) go red.
 */

const mocks = vi.hoisted(() => {
  process.env['SUPER_ADMIN_JWT_SECRET'] = 'tenant-access-gate-secret-0123456789';
  return { verifyIdToken: vi.fn() };
});

vi.mock('../../../src/auth/firebase.js', () => ({
  initFirebase: vi.fn(),
  verifyIdToken: mocks.verifyIdToken,
}));

import { randomUUID } from 'node:crypto';
import type { FastifyInstance, RouteOptions } from 'fastify';
import { closePool, getPool, initDbPool } from '@magick-agency/db';
import { TenantAccessRepository } from '@magick-agency/db/repositories/tenant-access.repository';
import {
  TENANT_ACCESS_HEADER,
  TENANT_ACCESS_REFUSAL_MESSAGE,
  TENANT_ACCESS_STANDARD_AGENT_MESSAGE,
} from '@magick-agency/contracts/api/platform/tenant-access';
import { TEST_DB_URL, closeTestPool, getTestPool, truncateAll } from '../../../../../packages/db/test/helpers/test-db.js';
import {
  insertAccount,
  insertMembership,
  insertMembershipInvite,
  insertTenant,
  insertUser,
} from '../../../../../packages/db/test/integration/setup/platform-factories.js';
import { closeTestRedis, flushTestRedis, getTestRedis } from '../../helpers/test-redis.js';
import { insertAgencyAttempt, insertAgencyCampaign, insertAgencyContact, insertAgentSession } from '../agency/agency-factories.js';
import { config } from '../../../src/config/index.js';
import { buildApp } from '../../../src/app.js';
import type { AppContext } from '../../../src/app-context.js';
import { resetAgencyRuntimeForTests } from '../../../src/bootstrap/agency.js';
import { resetVoiceEngineForTests } from '../../../src/bootstrap/voice.js';
import { redisCache } from '../../../src/cache/redis-cache.js';
import { mintInviteToken } from '../../../src/notifications/invite-token.js';
import { PENDING_UID_PREFIX } from '../../../src/auth/firebase-identity.js';
import {
  initTenantAccessService,
  resetTenantAccessServiceForTests,
  type TenantAccessService,
} from '../../../src/tenant-access/index.js';
import { TENANT_WRITE_ALLOW_LIST } from '../../../src/tenant-access/write-allow-list.js';
import { setTenantAccessGate } from '../../../src/seams/tenant-access-gate.js';
import { DENIED_EXPECTED } from '../../helpers/tenant-access-write-classification.js';

const CATALOG = JSON.stringify([
  { code: 'interested', label: 'Interested', is_success: true, terminal: true },
]);
const HOLD_MESSAGE = 'Your account is on hold because a payment is due.';
const REFUSAL = { error: 'Locked', code: 'tenant_read_only', message: TENANT_ACCESS_REFUSAL_MESSAGE };

let app: FastifyInstance;
let svc: TenantAccessService;
/** Every registered route's exact pattern, by key, for the sweep. */
const registered = new Set<string>();

interface Who { id: string; tok: string; uid: string }
interface W {
  held: string; heldAccount: string;
  active: string; activeAccount: string;
  owner: Who; agent: Who; activeOwner: Who;
  campaign: string; pausedCampaign: string; activePausedCampaign: string;
  session: string; attempt: string;
}
let w: W;

async function flag(tenantId: string) {
  await getTestPool().query(
    `INSERT INTO feature_flag_overrides (flag_key, scope_type, tenant_id, value)
     VALUES ('agency_dialer_enabled', 'tenant', $1, 'true'::jsonb)`,
    [tenantId],
  );
}

async function user(tenant: string, account: string | null, role: string): Promise<Who> {
  const u = await insertUser();
  await insertMembership({ user_id: u.id, tenant_id: tenant, account_id: account, role });
  return { id: u.id as string, uid: u.firebase_uid as string, tok: `tok:${u.firebase_uid as string}` };
}

/** Put a tenant on hold the way the service's set leaves it: a row, then the cache reloaded. */
async function hold(tenantId: string) {
  await getTestPool().query(
    `INSERT INTO tenant_access (tenant_id, level, reason, message, agent_message, internal_note)
     VALUES ($1, 'read_only', 'payment_due', $2, NULL, 'Finance ticket 12')`,
    [tenantId, HOLD_MESSAGE],
  );
  await svc.load();
}

beforeAll(async () => {
  initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 6 });
  mocks.verifyIdToken.mockImplementation(async (token: string) => {
    if (!token.startsWith('tok:')) throw new Error('bad token');
    return { uid: token.slice(4), email: 'gate@example.com', email_verified: true };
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
  // The seam reads this service, as `bootstrap/platform.ts` wires it (the join routes' TA48 check).
  setTenantAccessGate(svc);
  const ctx: AppContext = { config, pool: getPool(), redis: getTestRedis() };
  app = await buildApp({
    ctx,
    onRoute: (r: RouteOptions) => {
      const methods = Array.isArray(r.method) ? r.method : [r.method];
      for (const m of methods) registered.add(`${m} ${r.url}`);
    },
  });
  await app.ready();
});

beforeEach(async () => {
  await truncateAll();
  await flushTestRedis();
  const held = (await insertTenant()).id as string;
  const heldAccount = (await insertAccount({ tenant_id: held })).id as string;
  const active = (await insertTenant()).id as string;
  const activeAccount = (await insertAccount({ tenant_id: active })).id as string;
  await flag(held);
  await flag(active);
  const owner = await user(held, null, 'tenant_owner');
  const agent = await user(held, heldAccount, 'agent');
  const activeOwner = await user(active, null, 'tenant_owner');

  const base = { disposition_catalog: CATALOG };
  const campaign = (await insertAgencyCampaign({ ...base, status: 'running', tenant_id: held, account_id: heldAccount })).id as string;
  const pausedCampaign = (await insertAgencyCampaign({ ...base, status: 'paused', pause_reason: 'supervisor', paused_at: new Date(), tenant_id: held, account_id: heldAccount })).id as string;
  const activePausedCampaign = (await insertAgencyCampaign({ ...base, status: 'paused', pause_reason: 'supervisor', paused_at: new Date(), tenant_id: active, account_id: activeAccount })).id as string;
  await getTestPool().query(
    `INSERT INTO agency_campaign_agents (tenant_id, account_id, campaign_id, user_id) VALUES ($1, $2, $3, $4)`,
    [held, heldAccount, campaign, agent.id],
  );
  // The agent is in wrap-up on a bridged call: the outcome is "finishing a call in progress".
  const session = (await insertAgentSession(campaign, { tenant_id: held, account_id: heldAccount, agent_user_id: agent.id, state: 'wrapup' })).id as string;
  const contact = await insertAgencyContact(campaign, { tenant_id: held, account_id: heldAccount, phone_e164: '+919811100001', state: 'connected' });
  const attempt = (await insertAgencyAttempt(campaign, contact.id, {
    tenant_id: held, account_id: heldAccount, state: 'ended', outcome: 'connected',
    reserved_agent_id: session, bridged_at: new Date(Date.now() - 60_000), ended_at: new Date(),
  })).id as string;

  // The previous case's hold is gone with the truncate; the reload forgets it.
  await svc.load();
  w = { held, heldAccount, active, activeAccount, owner, agent, activeOwner, campaign, pausedCampaign, activePausedCampaign, session, attempt };
  await hold(held);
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

function headers(who: Who, tenant = w.held, account: string | null = w.heldAccount) {
  return {
    authorization: `Bearer ${who.tok}`,
    'x-tenant-id': tenant,
    ...(account ? { 'x-account-id': account } : {}),
    'content-type': 'application/json',
  };
}

function send(method: string, url: string, who: Who, body: unknown = {}, tenant = w.held, account: string | null = w.heldAccount) {
  // A GET or DELETE carries no body, so no JSON content type (an empty JSON body is a 400).
  const bodyless = method === 'GET' || method === 'DELETE';
  const { 'content-type': _json, ...plain } = headers(who, tenant, account);
  return app.inject({
    method: method as 'POST',
    url,
    headers: bodyless ? plain : headers(who, tenant, account),
    ...(bodyless ? {} : { payload: JSON.stringify(body) }),
  });
}

const heldHeader = () => `read_only; v=${svc.get(w.held)!.updatedAt.getTime()}`;

async function count(sql: string, params: unknown[]): Promise<number> {
  const { rows } = await getTestPool().query<{ n: number }>(sql, params);
  return rows[0]!.n;
}

describe('a tenant on hold: refused writes', () => {
  it('join a campaign anew: 423 from the route (TA48), the exact body, the header, no session written', async () => {
    const before = await count('SELECT count(*)::int AS n FROM agency_agent_sessions WHERE tenant_id = $1', [w.held]);
    // Live on another campaign, so this is a new session, not a rehydrate: refused before the
    // staffing check (the agent is not staffed here), so the reason given is the hold.
    const res = await send('POST', '/proxy/agency/sessions', w.agent, { campaign_id: w.pausedCampaign });
    expect(res.statusCode, res.body).toBe(423);
    expect(res.json()).toEqual(REFUSAL);
    expect(res.body).not.toContain(HOLD_MESSAGE);
    expect(res.headers[TENANT_ACCESS_HEADER]).toBe(heldHeader());
    expect(await count('SELECT count(*)::int AS n FROM agency_agent_sessions WHERE tenant_id = $1', [w.held])).toBe(before);
  });

  it('resume a campaign: 423 and the campaign stays paused (TA8)', async () => {
    const res = await send('POST', `/proxy/agency/campaigns/${w.pausedCampaign}/resume`, w.owner);
    expect(res.statusCode, res.body).toBe(423);
    expect(res.json()).toEqual(REFUSAL);
    expect(res.headers[TENANT_ACCESS_HEADER]).toBe(heldHeader());
    const { rows } = await getTestPool().query('SELECT status FROM agency_campaigns WHERE id = $1', [w.pausedCampaign]);
    expect(rows[0].status).toBe('paused');
  });

  it('open a soft-phone session anew: 423 from the route (TA48), no session written', async () => {
    const before = await count('SELECT count(*)::int AS n FROM agency_agent_sessions WHERE tenant_id = $1', [w.held]);
    const res = await send('POST', '/proxy/agency/softphone/sessions', w.agent, {});
    expect(res.statusCode, res.body).toBe(423);
    expect(res.json()).toEqual(REFUSAL);
    expect(res.headers[TENANT_ACCESS_HEADER]).toBe(heldHeader());
    expect(await count('SELECT count(*)::int AS n FROM agency_agent_sessions WHERE tenant_id = $1', [w.held])).toBe(before);
  });

  it('place a manual call: 423 (TA6)', async () => {
    const res = await send('POST', '/proxy/agency/softphone/calls', w.agent, { session_id: w.session, phone: '+919811100009' });
    expect(res.statusCode, res.body).toBe(423);
    expect(res.json()).toEqual(REFUSAL);
    expect(res.headers[TENANT_ACCESS_HEADER]).toBe(heldHeader());
  });

  it('invite a user: 423 and no invite written', async () => {
    const res = await send('POST', '/users/invite', w.owner, { email: 'new@corp.test', role: 'agent', account_id: w.heldAccount }, w.held, null);
    expect(res.statusCode, res.body).toBe(423);
    expect(res.json()).toEqual(REFUSAL);
    expect(res.headers[TENANT_ACCESS_HEADER]).toBe(heldHeader());
    expect(await count('SELECT count(*)::int AS n FROM membership_invites WHERE tenant_id = $1', [w.held])).toBe(0);
  });
});

/**
 * Postgres reads `{uuid}`, the hyphen-less form and other spellings as the same uuid. The membership
 * lookup on such an X-Tenant-Id used to succeed while the gate keyed the raw string, missed the held
 * tenant's entry and let the write through. Mutation-checked: without the shape check in
 * `tenantContextMiddleware` these go red on the gate's 423 (it keys on the canonical id); without
 * that as well, the braced invite answers 201.
 */
describe('a held tenant\'s id in another spelling', () => {
  const spellings = () => [
    ['braced', `{${w.held}}`],
    ['hyphen-less', w.held.replace(/-/g, '')],
    ['upper-case braced', `{${w.held.toUpperCase()}}`],
  ] as const;
  const MALFORMED_TENANT = { error: 'Bad Request', message: 'X-Tenant-Id must be a UUID' };

  it('an invite with the X-Tenant-Id in another spelling is refused as malformed, and nothing is written', async () => {
    for (const [name, spelt] of spellings()) {
      const res = await send('POST', '/users/invite', w.owner, { email: `new-${name.replace(/\W/g, '')}@corp.test`, role: 'agent', account_id: w.heldAccount }, spelt, null);
      expect(res.statusCode, `${name}: ${res.body}`).toBe(400);
      expect(res.json()).toEqual(MALFORMED_TENANT);
    }
    expect(await count('SELECT count(*)::int AS n FROM membership_invites WHERE tenant_id = $1', [w.held])).toBe(0);
  });

  it('the canonical id of the held tenant is 423, and so is its upper-case hyphenated spelling (lower-cased)', async () => {
    for (const tenant of [w.held, w.held.toUpperCase()]) {
      const res = await send('POST', '/users/invite', w.owner, { email: 'canon@corp.test', role: 'agent', account_id: w.heldAccount }, tenant, null);
      expect(res.statusCode, res.body).toBe(423);
      expect(res.json()).toEqual(REFUSAL);
    }
  });

  it('an X-Account-Id in another spelling is refused as malformed too', async () => {
    const res = await send('POST', '/users/invite', w.owner, { email: 'acct@corp.test', role: 'agent', account_id: w.heldAccount }, w.held, `{${w.heldAccount}}`);
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json()).toEqual({ error: 'Bad Request', message: 'X-Account-Id must be a UUID' });
  });

  it('the platform plugin and the agency plugin answer a malformed id identically', async () => {
    for (const [tenant, account] of [
      [`{${w.held}}`, null], [w.held.replace(/-/g, ''), null], ['not-a-uuid', null],
      [w.held, `{${w.heldAccount}}`], [w.held, 'not-a-uuid'],
    ] as const) {
      const platform = await send('POST', '/users/invite', w.owner, { email: 'same@corp.test', role: 'agent', account_id: w.heldAccount }, tenant, account);
      const agency = await send('POST', '/proxy/agency/sessions', w.owner, { campaign_id: w.campaign }, tenant, account);
      expect(platform.statusCode, `${tenant} ${account}: ${platform.body}`).toBe(400);
      expect(agency.statusCode, `${tenant} ${account}: ${agency.body}`).toBe(400);
      expect(agency.json()).toEqual(platform.json());
    }
  });
});

describe('a tenant on hold: allowed writes and reads', () => {
  it('the outcome of a call in wrap-up is saved (TA3)', async () => {
    const res = await send('POST', `/proxy/agency/attempts/${w.attempt}/disposition`, w.agent, { disposition_code: 'interested' });
    expect(res.statusCode, res.body).toBeLessThan(300);
    expect(res.headers[TENANT_ACCESS_HEADER]).toBe(heldHeader());
    const { rows } = await getTestPool().query('SELECT disposition_code FROM agency_call_attempts WHERE id = $1', [w.attempt]);
    expect(rows[0].disposition_code).toBe('interested');
  });

  it('pause a running campaign (TA3)', async () => {
    const res = await send('POST', `/proxy/agency/campaigns/${w.campaign}/pause`, w.owner);
    expect(res.statusCode, res.body).toBeLessThan(300);
    expect(res.headers[TENANT_ACCESS_HEADER]).toBe(heldHeader());
    const { rows } = await getTestPool().query('SELECT status, pause_reason FROM agency_campaigns WHERE id = $1', [w.campaign]);
    expect(rows[0]).toEqual({ status: 'paused', pause_reason: 'supervisor' });
  });

  it('customer search and its export, reads that are POSTs (TA3)', async () => {
    const search = await send('POST', '/proxy/agency/customers/search', w.owner, { by: 'phone', value: '9811100001', country: 'IN' });
    expect(search.statusCode, search.body).toBe(200);
    expect(search.headers[TENANT_ACCESS_HEADER]).toBe(heldHeader());
    const exported = await send('POST', '/proxy/agency/customers/export', w.owner, { search_id: search.json().search_id });
    expect(exported.statusCode, exported.body).toBe(200);
    expect(exported.headers[TENANT_ACCESS_HEADER]).toBe(heldHeader());
  });

  it('taking an away ring offered before the hold is not refused (TA3: finishing a call in progress)', async () => {
    const res = await send('POST', `/proxy/agency/inbound/calls/${randomUUID()}/ring/accept`, w.agent, {});
    // A made-up call: the route answers what it answers for one, but never the hold's refusal.
    expect(res.statusCode, res.body).not.toBe(423);
    expect(res.body).not.toContain('tenant_read_only');
    expect(res.headers[TENANT_ACCESS_HEADER]).toBe(heldHeader());
  });

  it('a station reloaded in wrap-up rejoins its live session to finish the call (TA48)', async () => {
    const res = await send('POST', '/proxy/agency/sessions', w.agent, { campaign_id: w.campaign });
    expect(res.statusCode, res.body).toBeLessThan(300);
    expect(res.json().session_id).toBe(w.session);
    expect(res.headers[TENANT_ACCESS_HEADER]).toBe(heldHeader());
    expect(await count('SELECT count(*)::int AS n FROM agency_agent_sessions WHERE tenant_id = $1 AND left_at IS NULL', [w.held])).toBe(1);
  });

  it('a console reloaded on the soft phone rehydrates its live soft-phone session (TA48)', async () => {
    const caller = await user(w.held, w.heldAccount, 'agent');
    const live = (await insertAgentSession(null as unknown as string, {
      tenant_id: w.held, account_id: w.heldAccount, campaign_id: null, agent_user_id: caller.id,
      kind: 'softphone', state: 'break', break_reason: 'soft_phone',
    })).id as string;
    const res = await send('POST', '/proxy/agency/softphone/sessions', caller, {});
    expect(res.statusCode, res.body).toBeLessThan(300);
    expect(res.json()).toMatchObject({ session_id: live, kind: 'softphone' });
    expect(res.headers[TENANT_ACCESS_HEADER]).toBe(heldHeader());
  });

  it('every GET is served, with the header', async () => {
    for (const url of [`/proxy/agency/campaigns/${w.campaign}`, '/proxy/agency/campaigns']) {
      const res = await send('GET', url, w.owner);
      expect(res.statusCode, `${url}: ${res.body}`).toBe(200);
      expect(res.headers[TENANT_ACCESS_HEADER]).toBe(heldHeader());
    }
  });
});

describe('an active tenant', () => {
  it('is not affected, and its header says active', async () => {
    const res = await send('POST', `/proxy/agency/campaigns/${w.activePausedCampaign}/resume`, w.activeOwner, {}, w.active, w.activeAccount);
    expect(res.statusCode, res.body).not.toBe(423);
    expect(res.statusCode, res.body).toBeLessThan(300);
    expect(res.headers[TENANT_ACCESS_HEADER]).toBe('active');
    const read = await send('GET', '/proxy/agency/campaigns', w.activeOwner, {}, w.active, w.activeAccount);
    expect(read.headers[TENANT_ACCESS_HEADER]).toBe('active');
  });

  it('a restored tenant is served again (the reload drops the hold)', async () => {
    await getTestPool().query('DELETE FROM tenant_access WHERE tenant_id = $1', [w.held]);
    await svc.load();
    const res = await send('POST', `/proxy/agency/campaigns/${w.pausedCampaign}/resume`, w.owner);
    expect(res.statusCode, res.body).toBeLessThan(300);
    expect(res.headers[TENANT_ACCESS_HEADER]).toBe('active');
  });
});

describe('invite claim into a held tenant (TA17)', () => {
  it('is 423 with the gate\'s body, and the invite stays pending', async () => {
    const email = `stub-${randomUUID().slice(0, 8)}@corp.test`;
    const stub = await insertUser({ firebase_uid: `${PENDING_UID_PREFIX}${randomUUID()}`, email, display_name: null });
    const membership = await insertMembership({ user_id: stub.id, tenant_id: w.held, account_id: w.heldAccount, role: 'agent' });
    const minted = await mintInviteToken();
    const invite = await insertMembershipInvite({
      membership_id: membership.id, tenant_id: w.held, email, role: 'agent',
      token_hash: minted.tokenHash, expires_at: minted.expiresAt, invited_by: w.owner.id,
    });
    const res = await app.inject({
      method: 'POST', url: `/invites/${minted.token}/claim`,
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ id_token: `tok:claimer-${randomUUID()}` }),
    });
    expect(res.statusCode, res.body).toBe(423);
    expect(res.json()).toEqual(REFUSAL);
    expect(res.headers[TENANT_ACCESS_HEADER]).toBe(heldHeader());
    // Refused before the identity check: nothing spent, nothing bound.
    expect(mocks.verifyIdToken).not.toHaveBeenCalledWith(expect.stringMatching(/^tok:claimer-/));
    const { rows } = await getTestPool().query('SELECT claimed_at, revoked_at FROM membership_invites WHERE id = $1', [invite.id]);
    expect(rows[0]).toEqual({ claimed_at: null, revoked_at: null });
  });
});

describe('the sweep: the classification is true of the real app', () => {
  /** A registered pattern with each param a fresh UUID (the gate runs before any lookup). */
  const urlOf = (pattern: string) => pattern.replace(/:[A-Za-z_][A-Za-z0-9_]*/g, () => randomUUID());

  it('every expected-denied write answers 423 for a tenant owner of a held tenant', async () => {
    const notRefused: string[] = [];
    for (const key of DENIED_EXPECTED.keys()) {
      const [method, pattern] = key.split(' ') as [string, string];
      const res = await send(method, urlOf(pattern), w.owner);
      if (res.statusCode !== 423 || res.json().code !== 'tenant_read_only') notRefused.push(`${key} → ${res.statusCode}`);
    }
    expect(notRefused).toEqual([]);
  });

  /**
   * The gate lets these through and the route itself refuses a NEW session 423 (TA48): the owner
   * here has no live session, so they answer 423 by design. Their rehydrate is pinned above.
   */
  const ROUTE_DECIDES = new Set(['POST /proxy/agency/sessions', 'POST /proxy/agency/softphone/sessions']);

  it('no allow-listed write answers 423 (but the two routes that refuse a new session themselves)', async () => {
    const refused: string[] = [];
    for (const key of TENANT_WRITE_ALLOW_LIST) {
      expect(registered.has(key), key).toBe(true);
      const [method, pattern] = key.split(' ') as [string, string];
      const res = await send(method, urlOf(pattern), w.owner);
      expect(res.headers[TENANT_ACCESS_HEADER], key).toBe(heldHeader());
      if (res.statusCode === 423 && !ROUTE_DECIDES.has(key)) refused.push(key);
    }
    expect(refused).toEqual([]);
    for (const key of ROUTE_DECIDES) expect(TENANT_WRITE_ALLOW_LIST.has(key), key).toBe(true);
  });
});

describe('the session payload (TA13, TA14)', () => {
  it('/auth/me carries the staff view to an owner and the agent view to an agent', async () => {
    const me = async (who: Who) => (await app.inject({ method: 'GET', url: '/auth/me', headers: { authorization: `Bearer ${who.tok}` } })).json();
    const owner = await me(w.owner);
    expect(owner.access[w.held]).toMatchObject({ level: 'read_only', audience: 'staff', message: HOLD_MESSAGE, reason: 'payment_due' });
    const agent = await me(w.agent);
    expect(agent.access[w.held]).toMatchObject({ level: 'read_only', audience: 'agent', message: TENANT_ACCESS_STANDARD_AGENT_MESSAGE, reason: null });
    expect(JSON.stringify(owner)).not.toContain('Finance ticket 12');
    const activeOwner = await me(w.activeOwner);
    expect(activeOwner.access).toEqual({});
  });
});
