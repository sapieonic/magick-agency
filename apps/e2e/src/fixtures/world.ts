/**
 * Seeding through the product's own APIs (never SQL, so the seed cannot drift from the schema).
 *
 * `seedWorld()` makes a fresh tenant per test over the super-admin REST API: an owner, a
 * supervisor (`account_admin`), two agents and two VoiceLink caller IDs assigned to it. Each
 * user is also registered with the fake Firebase, so their first console sign-in activates the
 * membership the super-admin created, exactly as a real first sign-in does.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RUN_DIR, SUPER_ADMIN, urls } from '../env.js';
import { sim } from './sim-client.js';
import { totpCode, waitForNextStep } from './totp.js';

export interface WorldUser {
  email: string;
  password: string;
  name: string;
  role: 'tenant_owner' | 'account_admin' | 'agent' | 'tenant_admin' | 'operator' | 'viewer';
}

export interface World {
  tenantId: string;
  tenantName: string;
  accountId: string;
  owner: WorldUser;
  supervisor: WorldUser;
  agents: [WorldUser, WorldUser];
  /** E.164 caller IDs assigned to the tenant (VoiceLink). */
  callerIds: string[];
  /** A short random tag unique to this world, for names and numbers. */
  tag: string;
}

/**
 * One super-admin session for the whole run: `/super-admin/login` allows 5 a minute per IP (fixed
 * in the route), every request of the run comes from 127.0.0.1, and Playwright starts a new
 * worker after each failed test. So the orchestrator (`src/run.ts`) signs in once and hands the
 * token over in E2E_SUPER_ADMIN_TOKEN (and in `.run/stack.json`, for specs run against
 * `pnpm e2e:stack`). Only when neither is there does a worker sign in.
 *
 * Sign-in is in two steps (docs/security.md §3): the first sign-in of a run sets up two-step
 * sign-in, and the authenticator's secret is handed over the same way
 * (E2E_SUPER_ADMIN_TOTP_SECRET, `stack.json`), for the browser sign-in and any later one. A token
 * lasts an hour; `SuperAdminApi` refreshes it while the run goes on (SEC48).
 */
let cachedToken: string | null = null;

interface StackFile { superAdminToken?: string; superAdminTotpSecret?: string }

function stackFile(): StackFile {
  try {
    return JSON.parse(readFileSync(join(RUN_DIR, 'stack.json'), 'utf8')) as StackFile;
  } catch {
    return {};
  }
}

function handedOverToken(): string | null {
  return process.env['E2E_SUPER_ADMIN_TOKEN'] || stackFile().superAdminToken || null;
}

/** The run's super-admin's authenticator secret, once the orchestrator has set it up. */
export function superAdminTotpSecret(): string | null {
  return process.env['E2E_SUPER_ADMIN_TOTP_SECRET'] || stackFile().superAdminTotpSecret || null;
}

async function post(path: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const r = await fetch(`${urls.server}/super-admin${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  return { status: r.status, json: (text ? JSON.parse(text) : {}) as Record<string, unknown> };
}

/**
 * Sends a code for the challenge; a code already used (another sign-in in the same 30 seconds)
 * is refused, so it tries the next step's code, a few times.
 */
async function sendCode(path: string, challenge: string, secret: string): Promise<Record<string, unknown>> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await post(path, { challenge_token: challenge, code: totpCode(secret) });
    if (r.status === 200) return r.json;
    if (r.status !== 401 || r.json['code'] === 'mfa_challenge_expired') {
      throw new Error(`super-admin ${path} -> ${r.status}: ${JSON.stringify(r.json)}`);
    }
    await waitForNextStep();
  }
  throw new Error(`super-admin ${path}: no code was accepted`);
}

/**
 * Sign in as the run's super-admin over REST, both steps (the orchestrator does this once per
 * run). On a fresh database it sets two-step sign-in up and returns the new secret.
 */
export async function superAdminSignIn(
  email = SUPER_ADMIN.email,
  password = SUPER_ADMIN.password,
): Promise<{ token: string; totpSecret: string }> {
  const first = await post('/login', { email, password });
  if (first.status !== 200) throw new Error(`super-admin login -> ${first.status}: ${JSON.stringify(first.json)}`);
  const challenge = first.json['challenge_token'] as string;

  if (first.json['mfa'] === 'enrol') {
    const setup = await post('/login/mfa/enrol', { challenge_token: challenge });
    if (setup.status !== 200) throw new Error(`super-admin enrol -> ${setup.status}: ${JSON.stringify(setup.json)}`);
    const totpSecret = setup.json['secret'] as string;
    const session = await sendCode('/login/mfa/enrol/confirm', challenge, totpSecret);
    return { token: session['token'] as string, totpSecret };
  }

  const totpSecret = superAdminTotpSecret();
  if (!totpSecret) throw new Error('super-admin login: two-step sign-in is on and no secret was handed over (E2E_SUPER_ADMIN_TOTP_SECRET)');
  const session = await sendCode('/login/mfa/verify', challenge, totpSecret);
  return { token: session['token'] as string, totpSecret };
}

/** Seconds left on a session token (its `exp`), read without checking it; 0 if unreadable. */
function secondsLeft(token: string): number {
  try {
    const claims = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as { exp?: number };
    return typeof claims.exp === 'number' ? claims.exp - Math.floor(Date.now() / 1000) : 0;
  } catch {
    return 0;
  }
}

/** A token with under this left is refreshed before it is used. */
const REFRESH_WHEN_LEFT_S = 30 * 60;

async function freshToken(token: string): Promise<string> {
  if (secondsLeft(token) > REFRESH_WHEN_LEFT_S) return token;
  const r = await fetch(`${urls.server}/super-admin/session/refresh`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
  });
  if (!r.ok) throw new Error(`super-admin session refresh -> ${r.status}: ${await r.text()}`);
  return ((await r.json()) as { token: string }).token;
}

export class SuperAdminApi {
  private token: string | null = cachedToken;

  async login(): Promise<void> {
    cachedToken ??= handedOverToken() ?? (await superAdminSignIn()).token;
    this.token = cachedToken;
  }

  /** The run's session token, fresh: for a page already signed in, or a request whose refusal a spec reads. */
  async session(): Promise<string> {
    if (!this.token) await this.login();
    cachedToken = this.token = await freshToken(this.token!);
    return this.token;
  }

  async req<T>(method: string, path: string, body?: unknown): Promise<T> {
    if (!this.token) await this.login();
    cachedToken = this.token = await freshToken(this.token!);
    const r = await fetch(`${urls.server}/super-admin${path}`, {
      method,
      headers: { authorization: `Bearer ${this.token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`super-admin ${method} ${path} -> ${r.status}: ${text}`);
    return (text ? JSON.parse(text) : {}) as T;
  }

  async providerId(name: 'voicelink' | 'plivo'): Promise<string> {
    const { providers } = await this.req<{ providers: Array<{ id: string; name: string }> }>('GET', '/telephony-providers');
    const p = providers.find((x) => x.name === name);
    if (!p) throw new Error(`no telephony provider ${name}`);
    return p.id;
  }
}

/** A strong password that contains nothing of the address (the console refuses ones that do). */
const password = () => `Zx-${randomBytes(6).toString('hex')}-Qv9`;

/** A unique Indian mobile number in E.164 (+91 9xxxxxxxxx). */
export function uniqueE164(): string {
  return `+919${String(Math.floor(Math.random() * 1_000_000_000)).padStart(9, '0')}`;
}

/** One more member with `role`, registered for sign-in: a tenant admin organisation-wide, any other in the world's account. */
export async function addMember(world: World, role: 'tenant_admin' | 'account_admin' | 'operator' | 'viewer' | 'agent', name: string): Promise<WorldUser> {
  const user: WorldUser = { email: `${role}.${randomBytes(3).toString('hex')}@e2e.test`, password: password(), name: `${name} ${world.tag}`, role };
  await new SuperAdminApi().req('POST', `/tenants/${world.tenantId}/users`, {
    email: user.email, role, name: user.name, ...(role === 'tenant_admin' ? {} : { account_id: world.accountId }),
  });
  await sim.registerUser(user.email, user.password, user.name);
  return user;
}

/** A flag set for the world's tenant (the super-admin's Feature Flags), with the reason some flags need. */
export async function setFlag(world: World, flag: string, value: boolean | number): Promise<void> {
  await new SuperAdminApi().req('PUT', `/feature-flags/${flag}/overrides`, {
    scope_type: 'tenant', tenant_id: world.tenantId, value, reason: 'E2E',
  });
}

export async function seedWorld(label = 'World'): Promise<World> {
  const api = new SuperAdminApi();
  await api.login();
  const tag = randomBytes(3).toString('hex');
  const mk = (who: string, role: WorldUser['role'], name: string): WorldUser => ({
    email: `${who}.${tag}@e2e.test`,
    password: password(),
    name,
    role,
  });
  const owner = mk('owner', 'tenant_owner', `Owner ${tag}`);
  const supervisor = mk('super', 'account_admin', `Supervisor ${tag}`);
  const agents: [WorldUser, WorldUser] = [mk('agent1', 'agent', `Asha ${tag}`), mk('agent2', 'agent', `Ravi ${tag}`)];

  const tenantName = `${label} ${tag}`;
  const { tenant } = await api.req<{ tenant: { id: string } }>('POST', '/tenants', {
    name: tenantName,
    owner_email: owner.email,
    owner_name: owner.name,
  });
  const { accounts } = await api.req<{ accounts: Array<{ id: string }> }>('GET', `/tenants/${tenant.id}/accounts`);
  const accountId = accounts[0]!.id;
  for (const u of [supervisor, ...agents]) {
    await api.req('POST', `/tenants/${tenant.id}/users`, { email: u.email, role: u.role, name: u.name, account_id: accountId });
  }
  for (const u of [owner, supervisor, ...agents]) await sim.registerUser(u.email, u.password, u.name);

  const providerId = await api.providerId('voicelink');
  const callerIds: string[] = [];
  for (let i = 0; i < 2; i++) {
    const phone = uniqueE164();
    const { phone_number } = await api.req<{ phone_number: { id: string } }>('POST', '/phone-numbers', {
      phone_number: phone,
      provider_id: providerId,
      label: `E2E caller ${i + 1}`,
      max_concurrent_calls: 10,
    });
    await api.req('POST', `/phone-numbers/${phone_number.id}/assign`, { tenant_id: tenant.id, is_default: i === 0 });
    callerIds.push(phone);
  }
  return { tenantId: tenant.id, tenantName, accountId, owner, supervisor, agents, callerIds, tag };
}
