import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';

/*
 * Tenant access, gate 1 (docs/tenant-access.md TA3–TA5, TA14): the request gate's decision
 * table, and `applyTenantAccessGate` on a real Fastify route (so the key is built from the real
 * `routeOptions.url`): the header on every answer it sees, 423 with the exact body for a write
 * a held tenant may not make, and allow-everything when no service runs.
 */

import {
  TENANT_ACCESS_HEADER,
  TENANT_ACCESS_REFUSAL_MESSAGE,
} from '@magick-agency/contracts/api/platform/tenant-access';
import type { TenantAccessRow } from '@magick-agency/db/models/tenant-access.model';
import {
  applyTenantAccessGate,
  evaluateTenantRequest,
  routeKeyOf,
} from '../../../src/tenant-access/request-gate.js';
import { initTenantAccessService, resetTenantAccessServiceForTests } from '../../../src/tenant-access/index.js';

const HELD = '11111111-1111-4111-8111-111111111111';
const ACTIVE = '22222222-2222-4222-8222-222222222222';
const UPDATED = new Date('2026-12-01T04:30:00Z');

function heldRow(): TenantAccessRow {
  return {
    tenant_id: HELD, level: 'read_only', reason: 'payment_due', message: 'Payment is overdue.', agent_message: null,
    internal_note: 'Finance ticket 12', since: UPDATED, set_by: null, set_by_email: null,
    created_at: UPDATED, updated_at: UPDATED,
  };
}

describe('evaluateTenantRequest', () => {
  it.each([
    ['active', 'POST', 'POST /proxy/agency/sessions', 'allow'],
    ['active', 'DELETE', 'DELETE /users/:id/membership', 'allow'],
    ['read_only', 'GET', 'GET /proxy/agency/campaigns', 'allow'],
    ['read_only', 'HEAD', 'HEAD /proxy/agency/campaigns', 'allow'],
    ['read_only', 'OPTIONS', 'OPTIONS /proxy/agency/campaigns', 'allow'],
    ['read_only', 'get', 'GET /proxy/agency/campaigns', 'allow'],
    ['read_only', 'POST', 'POST /proxy/agency/attempts/:id/disposition', 'allow'],
    ['read_only', 'POST', 'POST /proxy/agency/campaigns/:id/pause', 'allow'],
    ['read_only', 'POST', 'POST /proxy/agency/customers/search', 'allow'],
    // Through the gate to the route, which only rehydrates the agent's live session (TA48).
    ['read_only', 'POST', 'POST /proxy/agency/sessions', 'allow'],
    ['read_only', 'POST', 'POST /proxy/agency/sessions/:id/available', 'refuse'],
    ['read_only', 'POST', 'POST /proxy/agency/campaigns/:id/resume', 'refuse'],
    ['read_only', 'PATCH', 'PATCH /proxy/agency/campaigns/:id', 'refuse'],
    // The key is exact: another param name is another route, refused by default.
    ['read_only', 'POST', 'POST /proxy/agency/attempts/:attemptId/disposition', 'refuse'],
    ['read_only', 'PUT', 'PUT /some/unknown/write', 'refuse'],
  ] as const)('%s %s %s → %s', (level, method, key, expected) => {
    expect(evaluateTenantRequest(level, method, key)).toBe(expected);
  });
});

describe('applyTenantAccessGate on a route', () => {
  let app: FastifyInstance;
  let reached: string[];

  async function build(): Promise<void> {
    reached = [];
    app = Fastify();
    const gate = async (request: FastifyRequest, reply: FastifyReply) => {
      request.tenantId = request.headers['x-tenant-id'] as string | undefined;
      if (!(await applyTenantAccessGate(request, reply))) return reply;
      return undefined;
    };
    const handler = async (request: FastifyRequest) => {
      reached.push(routeKeyOf(request));
      return { ok: true };
    };
    app.get('/proxy/agency/campaigns/:id', { preHandler: gate }, handler);
    app.post('/proxy/agency/campaigns/:id/pause', { preHandler: gate }, handler);
    app.post('/proxy/agency/campaigns/:id/resume', { preHandler: gate }, handler);
    await app.ready();
  }

  afterEach(async () => {
    await app.close();
    resetTenantAccessServiceForTests();
  });

  describe('with no service in the process (unit tests, an unwired process)', () => {
    beforeEach(async () => {
      resetTenantAccessServiceForTests();
      await build();
    });

    it('allows every request and adds no header', async () => {
      const res = await app.inject({ method: 'POST', url: `/proxy/agency/campaigns/${HELD}/resume`, headers: { 'x-tenant-id': HELD } });
      expect(res.statusCode).toBe(200);
      expect(res.headers[TENANT_ACCESS_HEADER]).toBeUndefined();
    });
  });

  describe('with the service holding one tenant', () => {
    beforeEach(async () => {
      resetTenantAccessServiceForTests();
      const svc = initTenantAccessService({
        repo: { listAll: vi.fn(async () => [heldRow()]), lockByTenant: vi.fn(), upsert: vi.fn(), delete: vi.fn() },
        pool: { connect: vi.fn() } as never,
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      });
      await svc.load();
      await build();
    });

    it('refuses a write that is not allow-listed: 423, the exact body, the header, the handler never runs', async () => {
      const res = await app.inject({ method: 'POST', url: `/proxy/agency/campaigns/${HELD}/resume`, headers: { 'x-tenant-id': HELD } });
      expect(res.statusCode).toBe(423);
      expect(res.json()).toEqual({ error: 'Locked', code: 'tenant_read_only', message: TENANT_ACCESS_REFUSAL_MESSAGE });
      expect(res.body).not.toContain('Payment is overdue');
      expect(res.headers[TENANT_ACCESS_HEADER]).toBe(`read_only; v=${UPDATED.getTime()}`);
      expect(reached).toEqual([]);
    });

    it('allows an allow-listed write and every GET, with the header', async () => {
      const pause = await app.inject({ method: 'POST', url: `/proxy/agency/campaigns/${HELD}/pause`, headers: { 'x-tenant-id': HELD } });
      expect(pause.statusCode).toBe(200);
      expect(pause.headers[TENANT_ACCESS_HEADER]).toBe(`read_only; v=${UPDATED.getTime()}`);
      const read = await app.inject({ method: 'GET', url: `/proxy/agency/campaigns/${HELD}`, headers: { 'x-tenant-id': HELD } });
      expect(read.statusCode).toBe(200);
      expect(read.headers[TENANT_ACCESS_HEADER]).toBe(`read_only; v=${UPDATED.getTime()}`);
      // The key is the registered pattern, not the URL.
      expect(reached).toEqual(['POST /proxy/agency/campaigns/:id/pause', 'GET /proxy/agency/campaigns/:id']);
    });

    it('leaves an active tenant alone, saying so in the header', async () => {
      const res = await app.inject({ method: 'POST', url: `/proxy/agency/campaigns/${ACTIVE}/resume`, headers: { 'x-tenant-id': ACTIVE } });
      expect(res.statusCode).toBe(200);
      expect(res.headers[TENANT_ACCESS_HEADER]).toBe('active');
    });

    it('keys on the canonical id: a held tenant in another spelling is still refused (belt and braces)', async () => {
      for (const spelt of [`{${HELD}}`, HELD.replace(/-/g, ''), HELD.toUpperCase()]) {
        const res = await app.inject({ method: 'POST', url: `/proxy/agency/campaigns/${HELD}/resume`, headers: { 'x-tenant-id': spelt } });
        expect(res.statusCode, spelt).toBe(423);
        expect(res.headers[TENANT_ACCESS_HEADER]).toBe(`read_only; v=${UPDATED.getTime()}`);
      }
      expect(reached).toEqual([]);
    });

    it('refuses a write for a tenant id that is not a uuid at all, and lets a read through', async () => {
      const write = await app.inject({ method: 'POST', url: `/proxy/agency/campaigns/${HELD}/resume`, headers: { 'x-tenant-id': 'not-a-uuid' } });
      expect(write.statusCode).toBe(423);
      const read = await app.inject({ method: 'GET', url: `/proxy/agency/campaigns/${HELD}`, headers: { 'x-tenant-id': 'not-a-uuid' } });
      expect(read.statusCode).toBe(200);
    });

    it('does nothing for a request with no tenant (it never reaches the gate in the app)', async () => {
      const res = await app.inject({ method: 'POST', url: `/proxy/agency/campaigns/${HELD}/resume` });
      expect(res.statusCode).toBe(200);
      expect(res.headers[TENANT_ACCESS_HEADER]).toBeUndefined();
    });
  });
});
