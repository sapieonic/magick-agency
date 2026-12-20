import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance, RouteOptions } from 'fastify';

/**
 * Tenant access, the allow-list (docs/tenant-access.md TA3, TA4): the heart of default-deny.
 *
 * The route table is the real app's, enumerated from Fastify's `onRoute` hook (never by grep),
 * with each route's exact registered pattern: that is what the gate's key is built from
 * (`routeKeyOf`: `request.routeOptions.url`), so `:id` and `:callId` are different keys.
 *
 *  1. every allow-list key is a registered route, at that method and exact pattern;
 *  2. no key is a read (GET, HEAD, OPTIONS: allowed anyway, so a key there is a mistake);
 *  3. the list is pinned (hand-written below), so any change to it is reviewed here;
 *  4. every registered write is classified: allowed, expected-denied (with why), or not
 *     tenant-scoped (it never runs the gate); so a new write route fails this test until
 *     someone decides which it is;
 *  5. every served non-GET console path (`test/fixtures/console-paths.json`) is classified.
 * Item 4's denied and allowed sets are checked against the real gate in
 * `test/integration/api/tenant-access-gate.test.ts` (each denied route answers 423).
 */

vi.hoisted(() => {
  process.env['SUPER_ADMIN_JWT_SECRET'] = 'test-super-admin-secret-at-least-16';
});

import { buildApp } from '../../../src/app.js';
import { ROUTES_THAT_DECIDE_ON_HOLD, TENANT_WRITE_ALLOW_LIST } from '../../../src/tenant-access/write-allow-list.js';
import { evaluateTenantRequest } from '../../../src/tenant-access/request-gate.js';
import { DENIED_EXPECTED, NOT_TENANT_SCOPED, isNotTenantScoped } from '../../helpers/tenant-access-write-classification.js';

interface ConsolePath { method: string; path: string; status: 'served' | 'not_served' }

const FIXTURE = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../fixtures/console-paths.json', import.meta.url)), 'utf8'),
) as { paths: ConsolePath[] };

/** The pinned list (item 3). Change it only with a TA3 reason in `write-allow-list.ts`. */
const PINNED = [
  'DELETE /proxy/agency/push-devices/:deviceId',
  'DELETE /proxy/agency/sessions/:id/help',
  'PATCH /proxy/agency/inbound/calls/:id',
  'PATCH /proxy/agency/push-devices/:deviceId',
  'PATCH /proxy/agency/softphone/calls/:id',
  'POST /proxy/agency/attempts/:id/disposition',
  'POST /proxy/agency/attempts/:id/dnc',
  'POST /proxy/agency/attempts/:id/hangup',
  'POST /proxy/agency/attempts/:id/notes',
  'POST /proxy/agency/campaigns/:id/assignments/preview',
  'POST /proxy/agency/campaigns/:id/pause',
  'POST /proxy/agency/campaigns/:id/stop',
  'POST /proxy/agency/coaching/query',
  'POST /proxy/agency/compare/query',
  'POST /proxy/agency/customers/erase',
  'POST /proxy/agency/customers/export',
  'POST /proxy/agency/customers/search',
  'POST /proxy/agency/customers/timeline',
  'POST /proxy/agency/inbound/calls/:id/campaign',
  'POST /proxy/agency/inbound/calls/:id/disposition',
  'POST /proxy/agency/inbound/calls/:id/dnc',
  'POST /proxy/agency/inbound/calls/:id/hangup',
  'POST /proxy/agency/inbound/calls/:id/ring/accept',
  'POST /proxy/agency/live-calls/:callId/listen',
  'POST /proxy/agency/reports',
  'POST /proxy/agency/reports/:id/retry',
  'POST /proxy/agency/sessions',
  'POST /proxy/agency/sessions/:id/break',
  'POST /proxy/agency/sessions/:id/break/cancel',
  'POST /proxy/agency/sessions/:id/help',
  'POST /proxy/agency/sessions/:id/leave',
  'POST /proxy/agency/sessions/:id/messages',
  'POST /proxy/agency/sessions/:id/softphone/return',
  'POST /proxy/agency/sessions/:id/station-token',
  'POST /proxy/agency/softphone/calls/:id/disposition',
  'POST /proxy/agency/softphone/calls/:id/dnc',
  'POST /proxy/agency/softphone/calls/:id/hangup',
  'POST /proxy/agency/softphone/sessions',
  'POST /users/:id/sign-out-everywhere',
  'PUT /notifications/preferences',
  'PUT /proxy/agency/push-devices/:deviceId',
];

const READS = new Set(['GET', 'HEAD', 'OPTIONS']);
const shape = (path: string): string => path.replace(/:[A-Za-z_][A-Za-z0-9_]*/g, ':_').replace(/\/$/, '') || '/';

let app: FastifyInstance;
/** Every registered route, `'<METHOD> <exact pattern>'`; websocket upgrades are left out (GETs). */
const registered = new Set<string>();

beforeAll(async () => {
  app = await buildApp({
    ctx: null,
    onRoute: (r: RouteOptions) => {
      if ((r as { websocket?: boolean }).websocket === true) return;
      const methods = Array.isArray(r.method) ? r.method : [r.method];
      for (const m of methods) registered.add(`${m} ${r.url}`);
    },
  });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

const writes = (): string[] => [...registered].filter((k) => !READS.has(k.split(' ')[0]!)).sort();

describe('the tenant write allow-list', () => {
  it('every key is a registered route, at its method and exact pattern (param names included)', () => {
    expect(registered.size).toBeGreaterThan(200);
    const unregistered = [...TENANT_WRITE_ALLOW_LIST].filter((k) => !registered.has(k));
    expect(unregistered).toEqual([]);
  });

  it('no key is a read: GET, HEAD and OPTIONS are allowed anyway', () => {
    const reads = [...TENANT_WRITE_ALLOW_LIST].filter((k) => READS.has(k.split(' ')[0]!));
    expect(reads).toEqual([]);
  });

  it('is the pinned list: a change to it is reviewed here', () => {
    expect([...TENANT_WRITE_ALLOW_LIST].sort()).toEqual(PINNED);
  });

  it('the routes that decide on hold themselves (TA48) are allow-listed', () => {
    expect(ROUTES_THAT_DECIDE_ON_HOLD.size).toBeGreaterThan(0);
    expect([...ROUTES_THAT_DECIDE_ON_HOLD].filter((k) => !TENANT_WRITE_ALLOW_LIST.has(k))).toEqual([]);
  });

  it('allows nothing that is not tenant-scoped (the gate never sees those) and denies nothing it allows', () => {
    expect([...TENANT_WRITE_ALLOW_LIST].filter((k) => isNotTenantScoped(k))).toEqual([]);
    expect([...TENANT_WRITE_ALLOW_LIST].filter((k) => DENIED_EXPECTED.has(k))).toEqual([]);
  });

  it('the gate refuses every expected-denied write and allows every allow-listed one, while on hold', () => {
    for (const k of DENIED_EXPECTED.keys()) {
      expect(evaluateTenantRequest('read_only', k.split(' ')[0]!, k), k).toBe('refuse');
    }
    for (const k of TENANT_WRITE_ALLOW_LIST) {
      expect(evaluateTenantRequest('read_only', k.split(' ')[0]!, k), k).toBe('allow');
    }
  });
});

describe('every write route is classified', () => {
  it('each registered write is allowed, expected-denied or not tenant-scoped: a new write fails here until classified', () => {
    const unclassified = writes().filter((k) =>
      !TENANT_WRITE_ALLOW_LIST.has(k) && !DENIED_EXPECTED.has(k) && !isNotTenantScoped(k));
    expect(unclassified).toEqual([]);
  });

  it('the expected-denied and not-tenant-scoped lists name registered writes only (they cannot rot)', () => {
    for (const k of DENIED_EXPECTED.keys()) expect(registered.has(k), k).toBe(true);
    for (const k of NOT_TENANT_SCOPED.keys()) expect(registered.has(k), k).toBe(true);
    for (const k of [...DENIED_EXPECTED.keys(), ...NOT_TENANT_SCOPED.keys()]) {
      expect(READS.has(k.split(' ')[0]!), k).toBe(false);
    }
    for (const k of DENIED_EXPECTED.keys()) expect(isNotTenantScoped(k), k).toBe(false);
  });

  it('every reason is written', () => {
    for (const [k, why] of [...DENIED_EXPECTED, ...NOT_TENANT_SCOPED]) expect(why.length, k).toBeGreaterThan(10);
  });

  it('every served non-GET console path is allowed or explicitly expected-denied (or never tenant-scoped)', () => {
    const byShape = new Map(writes().map((k) => {
      const [m, p] = k.split(' ') as [string, string];
      return [`${m} ${shape(p)}`, k];
    }));
    const consoleWrites = FIXTURE.paths.filter((p) => p.status === 'served' && !READS.has(p.method) && p.method !== 'WS');
    expect(consoleWrites.length).toBeGreaterThan(100);
    const unclassified: string[] = [];
    for (const p of consoleWrites) {
      const k = byShape.get(`${p.method} ${shape(p.path)}`);
      // An unregistered served path is the route-table test's failure, not this one's.
      if (k === undefined) continue;
      if (!TENANT_WRITE_ALLOW_LIST.has(k) && !DENIED_EXPECTED.has(k) && !isNotTenantScoped(k)) unclassified.push(k);
    }
    expect(unclassified).toEqual([]);
  });
});
