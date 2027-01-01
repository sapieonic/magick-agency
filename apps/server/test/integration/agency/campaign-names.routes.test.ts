import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { DEFAULTS, OTHER_ACCOUNT, uuidFor } from '../setup/factories.js';
import { insertAgencyCampaign } from './agency-factories.js';

/**
 * ─── Campaign names (docs/decisions.md CN1–CN6), the handlers against a real Postgres ─────
 *
 * Every way a campaign gets a name: the create, the PATCH, the retry and a restore from the archive.
 * The rule is a unique index and a trigger (0128), so only a real database shows what two requests at
 * once are answered. The migration itself: `campaign-names-unique-migration.test.ts` in packages/db.
 */

vi.mock('@magick-agency/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/db')>()),
  getPool: () => getTestPool(),
}));
vi.mock('@magick-agency/db/connection', () => ({ getPool: () => getTestPool() }));
vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/observability')>()),
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../../src/feature-flags/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/feature-flags/index.js')>()),
  getFeatureFlagService: () => ({ isEnabled: vi.fn().mockResolvedValue(true) }),
}));

const { agencyCampaignRoutes } = await import('../../../src/api/routes/agency-campaigns.routes.js');
type AgencyCampaignRouteDeps = import('../../../src/api/routes/agency-campaigns.routes.js').AgencyCampaignRouteDeps;

const BASE = '/api/v1/agency-campaigns';
const OWNER = { 'x-mgkvc-tenant': DEFAULTS.tenantId, 'x-mgkvc-account': DEFAULTS.accountId };
const CALLER_IDS = ['+14155550100'];
const taken = (name: string) => `There is already a campaign called "${name}" in this account. Choose another name.`;
const INVISIBLE = 'Campaign name cannot contain control or invisible characters';

describe('campaign names (integration)', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    await truncateAll();
    app = Fastify({ logger: false });
    await app.register(async (scope) => agencyCampaignRoutes(scope, {} as AgencyCampaignRouteDeps), { prefix: BASE });
    await app.ready();
  });
  afterEach(async () => { await app?.close(); });
  afterAll(closeTestPool);

  const send = (method: 'POST' | 'PATCH' | 'GET', path: string, payload?: Record<string, unknown>, headers: Record<string, string> = OWNER) =>
    app.inject({ method, url: `${BASE}${path}`, headers, ...(payload ? { payload } : {}) });
  const create = (name: string, headers?: Record<string, string>) => send('POST', '/', { name, caller_ids: CALLER_IDS }, headers);
  const names = async () => (await getTestPool().query<{ name: string }>('SELECT name FROM agency_campaigns ORDER BY name')).rows.map((r) => r.name);

  /** Two live campaigns with one name, as the migration left those it found: marked, not renamed. */
  async function existingDuplicates(name: string): Promise<[string, string]> {
    const ids: string[] = [];
    for (const placeholder of ['dup a', 'dup b']) {
      ids.push((await insertAgencyCampaign({ name: placeholder, status: 'draft' })).id as string);
    }
    const client = await getTestPool().connect();
    try {
      await client.query('BEGIN');
      await client.query('ALTER TABLE agency_campaigns DISABLE TRIGGER trg_agency_campaigns_name');
      await client.query('UPDATE agency_campaigns SET name = $1, name_shared_before_rule = true WHERE id = ANY($2::uuid[])', [name, ids]);
      await client.query('ALTER TABLE agency_campaigns ENABLE TRIGGER trg_agency_campaigns_name');
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    return ids as [string, string];
  }

  describe('create', () => {
    it('refuses a name already used, ignoring case and surrounding spaces, and creates nothing', async () => {
      expect((await create('Diwali Offer')).statusCode).toBe(201);
      const res = await create('  diwali OFFER ');
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({
        error: 'Conflict', code: 'campaign_name_taken', message: taken('diwali OFFER'), details: { name: taken('diwali OFFER') },
      });
      expect(await names()).toEqual(['Diwali Offer']);
    });

    it('lets another account of the tenant use it, and a finished campaign keep it', async () => {
      await insertAgencyCampaign({ name: 'Diwali Offer', status: 'completed' });
      expect((await create('Diwali Offer')).statusCode).toBe(409);
      expect((await create('Diwali Offer', { ...OWNER, 'x-mgkvc-account': OTHER_ACCOUNT })).statusCode).toBe(201);
    });

    it('creates one of several sent at once, and refuses the rest', async () => {
      const answers = await Promise.all(Array.from({ length: 8 }, (_, i) => create(i % 2 ? 'Diwali Offer' : 'DIWALI OFFER ')));
      expect(answers.map((a) => a.statusCode).sort()).toEqual([201, 409, 409, 409, 409, 409, 409, 409]);
      expect(await names()).toHaveLength(1);
    });

    it('never serves the mark of a name shared before the rule', async () => {
      expect((await create('Diwali Offer')).json()).not.toHaveProperty('name_shared_before_rule');
    });
  });

  describe('rename', () => {
    it('refuses another campaign\'s name and keeps the rest of the body unsaved', async () => {
      await create('Diwali Offer');
      const other = (await create('Holi Offer')).json();
      const res = await send('PATCH', `/${other.id}`, { name: ' DIWALI offer', wrapup_seconds: 77 });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'campaign_name_taken', details: { name: taken('DIWALI offer') } });
      const now = (await send('GET', `/${other.id}`)).json();
      expect(now.name).toBe('Holi Offer');
      expect(now.wrapup_seconds).not.toBe(77);
    });

    it('refuses it on the locked write too (a PATCH that also names the caller IDs)', async () => {
      await create('Diwali Offer');
      const other = (await create('Holi Offer')).json();
      const res = await send('PATCH', `/${other.id}`, { name: 'Diwali Offer', caller_ids: CALLER_IDS });
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('campaign_name_taken');
    });

    it('lets a campaign keep or respell its own name, stored trimmed', async () => {
      const c = (await create('Diwali Offer')).json();
      const res = await send('PATCH', `/${c.id}`, { name: '  DIWALI Offer ' });
      expect(res.statusCode).toBe(200);
      expect(res.json().name).toBe('DIWALI Offer');
    });

    it.each(['', '   ', null, 7])('refuses %j as a name', async (name) => {
      const c = (await create('Diwali Offer')).json();
      const res = await send('PATCH', `/${c.id}`, { name });
      expect(res.statusCode).toBe(400);
      expect(res.json().details).toEqual({ name: 'name is required' });
    });

    it('refuses a name longer than the column, on a create too, and takes one that fills it', async () => {
      const c = (await create('Diwali Offer')).json();
      for (const res of [await create('x'.repeat(256)), await send('PATCH', `/${c.id}`, { name: 'x'.repeat(256) })]) {
        expect(res.statusCode).toBe(400);
        expect(res.json().details).toEqual({ name: 'name must be at most 255 characters' });
      }
      expect((await send('PATCH', `/${c.id}`, { name: '🪔'.repeat(255) })).statusCode).toBe(200);
    });

    it.each([
      ['a zero-width space', 'Diwali\u200B Offer'],
      ['a text-direction mark', 'Diwali Offer\u202E'],
      ['a line break', 'Diwali\nOffer'],
      ['a line separator', 'Diwali\u2028Offer'],
      ['a NUL', 'Diwali\u0000 Offer'],
    ])('refuses %s in a name, on the create, the rename and the retry: it would look like its twin', async (_what, name) => {
      const c = (await create('Diwali Offer')).json();
      const answers = [
        await create(name), await send('PATCH', `/${c.id}`, { name }),
        await send('POST', `/${c.id}/retry`, { selector: { state: ['completed'] }, name }),
      ];
      for (const res of answers) {
        expect(res.statusCode).toBe(400);
        expect(res.json().details).toEqual({ name: INVISIBLE });
      }
      expect(await names()).toEqual(['Diwali Offer']);
    });

    it('lets a campaign that already has an invisible character in its name save, and be renamed', async () => {
      const stored = 'Diwali\u200B Offer';
      const id = (await insertAgencyCampaign({ name: stored, status: 'draft' })).id as string;
      const same = await send('PATCH', `/${id}`, { name: stored, wrapup_seconds: 45 });
      expect(same.statusCode).toBe(200);
      expect(same.json()).toMatchObject({ name: stored, wrapup_seconds: 45 });
      expect((await send('PATCH', `/${id}`, { name: 'Diwali\u200B Offer 2' })).statusCode).toBe(400);
      expect((await send('PATCH', `/${id}`, { name: 'Diwali Offer' })).statusCode).toBe(200);
    });

    it('answers two campaigns taking each other\'s name at once with refusals, never an error', async () => {
      const [a, b] = [(await create('A')).json().id, (await create('B')).json().id];
      for (let round = 0; round < 15; round += 1) {
        const answers = await Promise.all([
          send('PATCH', `/${a}`, { name: 'B', caller_ids: CALLER_IDS }), send('PATCH', `/${b}`, { name: 'A', caller_ids: CALLER_IDS }),
        ]);
        expect(answers.map((r) => r.statusCode)).toEqual([409, 409]);
      }
    });
  });

  describe('campaigns that already shared a name', () => {
    it('still save every other setting, the unchanged name in the body included', async () => {
      const [a, b] = await existingDuplicates('Diwali Offer');
      for (const id of [a, b]) {
        const res = await send('PATCH', `/${id}`, { name: 'Diwali Offer', wrapup_seconds: 77 });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toMatchObject({ name: 'Diwali Offer', wrapup_seconds: 77 });
      }
    });

    it('may be renamed away, take no new campaign, and then not be renamed back', async () => {
      const [a] = await existingDuplicates('Diwali Offer');
      expect((await create('diwali offer')).statusCode).toBe(409);
      expect((await send('PATCH', `/${a}`, { name: 'Diwali Offer 2' })).statusCode).toBe(200);
      expect((await send('PATCH', `/${a}`, { name: 'Diwali Offer' })).statusCode).toBe(409);
    });
  });

  describe('retry', () => {
    async function parent(name = 'Diwali Offer'): Promise<string> {
      const { id } = await insertAgencyCampaign({ name, status: 'completed' });
      await getTestPool().query(
        `INSERT INTO agency_contacts (campaign_id, tenant_id, account_id, phone_e164, state)
         VALUES ($1, $2, $3, '+14155550123', 'completed')`, [id, DEFAULTS.tenantId, DEFAULTS.accountId]);
      return id as string;
    }
    const retry = (id: string, body: Record<string, unknown> = {}) =>
      send('POST', `/${id}/retry`, { selector: { state: ['completed'] }, ...body });
    const suggested = async (id: string) => (await send('GET', `/${id}/retry/preview?state=completed`)).json().suggested_name;

    it('suggests a free name each time, and the default create takes it', async () => {
      const id = await parent();
      for (const name of ['Diwali Offer — Retry 1', 'Diwali Offer — Retry 1 (2)', 'Diwali Offer — Retry 1 (3)']) {
        expect(await suggested(id)).toBe(name);
        const res = await retry(id);
        expect(res.statusCode).toBe(201);
        expect(res.json().campaign.name).toBe(name);
      }
    });

    it.each([
      ['as it is', 'Diwali Offer', 'Diwali Offer — Retry 1'],
      ['in another case', 'Diwali Offer', 'DIWALI offer — retry 1'],
      ['of a parent stored with outer spaces', ' Diwali Offer ', 'Diwali Offer — Retry 1'],
    ])('numbers the default sent as a name, %s, as a console loaded before the rule sends it', async (_what, parentName, name) => {
      const id = await parent(parentName);
      await retry(id);
      const res = await retry(id, { name });
      expect(res.statusCode).toBe(201);
      expect(res.json().campaign.name).toBe('Diwali Offer — Retry 1 (2)');
    });

    it('answers one key sent three times at once with one campaign, also when the name is the index that refuses', async () => {
      // Postgres checks a table's indexes oldest first: remade, the key's comes after the name's.
      const pool = getTestPool();
      const { rows: [{ def }] } = await pool.query(
        `SELECT pg_get_indexdef('uq_agency_campaign_retry_idempotency'::regclass) AS def`);
      await pool.query('DROP INDEX uq_agency_campaign_retry_idempotency');
      await pool.query(def);
      const id = await parent();
      for (let round = 0; round < 5; round += 1) {
        const body = { name: `Second list ${round}`, idempotency_key: uuidFor(`f${round}`) };
        const answers = await Promise.all([1, 2, 3].map(() => retry(id, body)));
        expect(answers.map((a) => a.statusCode).sort()).toEqual([200, 200, 201]);
        expect(new Set(answers.map((a) => a.json().campaign.id)).size).toBe(1);
      }
    });

    it('leaves the parent\'s invisible characters out of the default, and numbers it beside its twin\'s', async () => {
      await retry(await parent());
      const id = await parent('Diwali\u200B Offer');
      expect(await suggested(id)).toBe('Diwali Offer — Retry 1 (2)');
      expect((await retry(id)).json().campaign.name).toBe('Diwali Offer — Retry 1 (2)');
      // As a console loaded before the rule sends it, with the parent's name as stored.
      const res = await retry(id, { name: 'Diwali\u200B Offer — Retry 1' });
      expect(res.statusCode).toBe(201);
      expect(res.json().campaign.name).toBe('Diwali Offer — Retry 1 (3)');
    });

    it('keeps the suggestion inside the column when the parent\'s name fills it', async () => {
      const id = await parent('x'.repeat(255));
      await retry(id);
      const name = (await retry(id)).json().campaign.name as string;
      expect(name).toHaveLength(255);
      expect(name.endsWith('x — Retry 1 (2)')).toBe(true);
    });

    it('never cuts an emoji of a long parent name in half', async () => {
      const id = await parent(`${'x'.repeat(244)}${'🪔'.repeat(11)}`);
      for (const ending of [' — Retry 1', ' — Retry 1 (2)']) {
        const offered = await suggested(id);
        const name = (await retry(id)).json().campaign.name as string;
        expect(name).toBe(offered);
        expect(name.endsWith(ending)).toBe(true);
        expect(name).not.toContain('\uFFFD');
        expect([...name]).toHaveLength(255);
      }
    });

    it('leaves a name free that only an archived campaign or another account has', async () => {
      const id = await parent();
      const first = (await retry(id)).json().campaign;
      await insertAgencyCampaign({ name: 'Diwali Offer — Retry 1 (2)', account_id: OTHER_ACCOUNT });
      expect(await suggested(id)).toBe('Diwali Offer — Retry 1 (2)');
      await send('POST', `/${first.id}/archive`);
      expect(await suggested(id)).toBe('Diwali Offer — Retry 1');
    });

    it('creates every one of many default retries sent at once', async () => {
      const id = await parent();
      const answers = await Promise.all(Array.from({ length: 40 }, () => retry(id)));
      expect(answers.map((a) => a.statusCode)).toEqual(Array(40).fill(201));
      expect(new Set(answers.map((a) => a.json().campaign.name)).size).toBe(40);
    });

    it('replays one key sent twice at once, named or not, rather than refusing its own name', async () => {
      for (const body of [{ idempotency_key: 'key-0000-0000-0001' }, { idempotency_key: 'key-0000-0000-0002', name: 'Second pass' }]) {
        const id = await parent(`Parent ${body.idempotency_key}`);
        const answers = await Promise.all([retry(id, body), retry(id, body)]);
        expect(answers.map((a) => a.statusCode).sort()).toEqual([200, 201]);
        expect(answers[0]!.json().campaign.id).toBe(answers[1]!.json().campaign.id);
      }
    });

    it('refuses a chosen name that is taken, and seeds nothing', async () => {
      const id = await parent();
      const res = await retry(id, { name: 'DIWALI offer', idempotency_key: 'key-0000-0000-0003' });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'campaign_name_taken', details: { name: taken('DIWALI offer') } });
      expect(await names()).toEqual(['Diwali Offer']);
      // The same key with another name then creates.
      expect((await retry(id, { name: 'Second pass', idempotency_key: 'key-0000-0000-0003' })).statusCode).toBe(201);
    });
  });

  describe('archive and restore', () => {
    it('frees an archived campaign\'s name, and refuses its restore while another has it', async () => {
      const first = (await create('Diwali Offer')).json();
      expect((await send('POST', `/${first.id}/archive`)).statusCode).toBe(200);
      const second = await create('Diwali Offer');
      expect(second.statusCode).toBe(201);

      const refused = await send('POST', `/${first.id}/unarchive`);
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({
        code: 'campaign_name_taken', current_status: 'draft', archived_at: expect.any(String),
        message: 'Another campaign in this account now has the name "Diwali Offer". Rename one of them, then restore this one.',
      });

      // Either can be renamed: an archived campaign's settings still save (AR7).
      expect((await send('PATCH', `/${first.id}`, { name: 'Diwali Offer, last year' })).statusCode).toBe(200);
      expect((await send('POST', `/${first.id}/unarchive`)).statusCode).toBe(200);
    });
  });
});
