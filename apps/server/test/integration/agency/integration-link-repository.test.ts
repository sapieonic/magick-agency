import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';

/**
 * `AgencyIntegrationLinkRepository` on real Postgres (0078, docs/integrations.md §2): the rules it
 * owns whatever the service checked first. Tenant and account in every statement (a link of
 * another tenant or account is never read or written); one live link per account (a second insert
 * answers `already_connected`, also when two race); a check or a Replace key writes only over the
 * key version it read; Disconnect erases the sealed key and frees the account for a new link.
 */

import { closePool, initDbPool } from '@magick-agency/db';
import { closeTestPool, getTestPool, TEST_DB_URL, truncateAll } from '../../../../../packages/db/test/helpers/test-db.js';
import { FAKE_CAPABILITIES } from '../../../src/agency/integrations/fake-integration-transport.js';
import {
  agencyIntegrationLinkRepository as repo,
  type IntegrationLinkIdentityColumns,
  type IntegrationLinkInsert,
} from '../../../src/db/repositories/agency.repository.js';

const tenant = randomUUID();
const otherTenant = randomUUID();
const account = randomUUID();
const otherAccount = randomUUID();
const admin = randomUUID();
const scope = { tenantId: tenant, accountId: account, provider: 'magickvoice' as const };

const identity = (o: Partial<IntegrationLinkIdentityColumns> = {}): IntegrationLinkIdentityColumns => ({
  externalIntegrationId: 'int_1',
  externalIntegrationName: 'Agency link',
  externalAccountId: 'acc_1',
  externalAccountName: 'Collections',
  externalTenantId: 'ten_1',
  externalTenantName: 'Acme',
  externalKeyId: 'key_1',
  keyPrefix: 'mvk_live_3fa9c1',
  scopes: ['messaging.send'],
  capabilities: { ...FAKE_CAPABILITIES },
  ...o,
});

const sealed = (tag = 'one') => ({ kekId: 'env:v1', wrappedDek: Buffer.from(`dek-${tag}`), ciphertext: Buffer.from(`ct-${tag}`) });

const insertInput = (o: Partial<IntegrationLinkInsert> = {}): IntegrationLinkInsert => ({
  id: randomUUID(),
  ...scope,
  identity: identity(),
  sealed: sealed(),
  userId: admin,
  checkedAt: new Date('2026-11-28T10:00:00Z'),
  ...o,
});

async function connected() {
  const result = await repo.insert(insertInput());
  if (!result.ok) throw new Error('already connected');
  return result.row;
}

beforeAll(async () => {
  initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 10 });
});

beforeEach(async () => {
  await truncateAll();
  const q = (sql: string, v: unknown[]) => getTestPool().query(sql, v);
  for (const t of [tenant, otherTenant]) {
    await q(`INSERT INTO tenants (id, name, slug, settings, status) VALUES ($1, 'T', $2, '{}', 'active')`, [t, `t-${t.slice(0, 8)}`]);
  }
});

afterAll(async () => {
  await closePool();
  await closeTestPool();
});

describe('insert and read', () => {
  it('stores the link as connected, with its sealed key and what MagickVoice said', async () => {
    const row = await connected();
    expect(row).toMatchObject({
      tenant_id: tenant, account_id: account, provider: 'magickvoice', status: 'connected', key_version: 1,
      external_integration_id: 'int_1', external_account_name: 'Collections', key_prefix: 'mvk_live_3fa9c1',
      scopes: ['messaging.send'], capabilities: { ...FAKE_CAPABILITIES }, last_error_code: null,
      created_by: admin, updated_by: admin, disconnected_at: null,
    });
    expect(row.key_ciphertext).toEqual(Buffer.from('ct-one'));
    expect(row.last_verified_at).toEqual(new Date('2026-11-28T10:00:00Z'));
    expect(await repo.findLive(scope)).toMatchObject({ id: row.id });
  });

  it('one live link per account: a second insert answers already_connected, also when two race', async () => {
    await connected();
    expect(await repo.insert(insertInput())).toEqual({ ok: false, reason: 'already_connected' });
    await truncateAll();
    await getTestPool().query(`INSERT INTO tenants (id, name, slug, settings, status) VALUES ($1, 'T', $2, '{}', 'active')`, [tenant, `t-${tenant.slice(0, 8)}`]);
    const results = await Promise.all(Array.from({ length: 5 }, () => repo.insert(insertInput())));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });

  it('reads only the tenant and account it is asked for', async () => {
    await connected();
    expect(await repo.findLive({ ...scope, accountId: otherAccount })).toBeNull();
    expect(await repo.findLive({ ...scope, tenantId: otherTenant })).toBeNull();
    // Another account, or the same account id under another tenant, links on its own.
    expect((await repo.insert(insertInput({ accountId: otherAccount }))).ok).toBe(true);
    expect((await repo.insert(insertInput({ tenantId: otherTenant }))).ok).toBe(true);
  });
});

describe('recordCheck', () => {
  const at = new Date('2026-11-28T11:00:00Z');

  it('a success refreshes what MagickVoice said and clears the error', async () => {
    const row = await connected();
    await repo.recordCheck({ ...scope, linkId: row.id, expectedVersion: 1, userId: admin, checkedAt: at }, { ok: false, errorCode: 'unauthenticated', final: true });
    const ok = await repo.recordCheck(
      { ...scope, linkId: row.id, expectedVersion: 1, userId: admin, checkedAt: at },
      { ok: true, identity: identity({ externalAccountName: 'Collections North', scopes: ['messaging.send', 'events.read'] }) },
    );
    expect(ok.ok && ok.row).toMatchObject({
      status: 'connected', external_account_name: 'Collections North', scopes: ['messaging.send', 'events.read'],
      last_error_code: null, last_verified_at: at, last_checked_at: at,
    });
  });

  it('a final failure makes it failed; a passing one keeps its status; both record the code', async () => {
    const row = await connected();
    const passing = await repo.recordCheck({ ...scope, linkId: row.id, expectedVersion: 1, userId: admin, checkedAt: at }, { ok: false, errorCode: 'timeout', final: false });
    expect(passing.ok && passing.row).toMatchObject({ status: 'connected', last_error_code: 'timeout', last_checked_at: at });
    expect(passing.ok && passing.row.last_verified_at).toEqual(new Date('2026-11-28T10:00:00Z'));
    const final = await repo.recordCheck({ ...scope, linkId: row.id, expectedVersion: 1, userId: admin, checkedAt: at }, { ok: false, errorCode: 'unauthenticated', final: true });
    expect(final.ok && final.row).toMatchObject({ status: 'failed', last_error_code: 'unauthenticated' });
  });

  it('writes nothing over another key version, another account or another tenant', async () => {
    const row = await connected();
    const check = { ok: false as const, errorCode: 'unauthenticated', final: true };
    expect(await repo.recordCheck({ ...scope, linkId: row.id, expectedVersion: 2, userId: admin, checkedAt: at }, check)).toEqual({ ok: false, reason: 'changed' });
    expect(await repo.recordCheck({ ...scope, accountId: otherAccount, linkId: row.id, expectedVersion: 1, userId: admin, checkedAt: at }, check)).toEqual({ ok: false, reason: 'changed' });
    expect(await repo.recordCheck({ ...scope, tenantId: otherTenant, linkId: row.id, expectedVersion: 1, userId: admin, checkedAt: at }, check)).toEqual({ ok: false, reason: 'changed' });
    expect(await repo.findLive(scope)).toMatchObject({ status: 'connected', last_error_code: null });
  });
});

describe('replaceKey', () => {
  const at = new Date('2026-11-28T12:00:00Z');

  it('seals the new key under the next version and makes the link connected', async () => {
    const row = await connected();
    await repo.recordCheck({ ...scope, linkId: row.id, expectedVersion: 1, userId: admin, checkedAt: at }, { ok: false, errorCode: 'unauthenticated', final: true });
    const other = randomUUID();
    const replaced = await repo.replaceKey(
      { ...scope, linkId: row.id, expectedVersion: 1, userId: other, checkedAt: at },
      identity({ externalKeyId: 'key_2', keyPrefix: 'mvk_live_77aa00' }),
      sealed('two'),
    );
    expect(replaced.ok && replaced.row).toMatchObject({
      status: 'connected', key_version: 2, external_key_id: 'key_2', key_prefix: 'mvk_live_77aa00',
      last_error_code: null, updated_by: other, created_by: admin,
    });
    expect(replaced.ok && replaced.row.key_ciphertext).toEqual(Buffer.from('ct-two'));
  });

  it('two Replace keys from one read: one wins, the other is changed', async () => {
    const row = await connected();
    const input = { ...scope, linkId: row.id, expectedVersion: 1, userId: admin, checkedAt: at };
    const [a, b] = await Promise.all([repo.replaceKey(input, identity(), sealed('a')), repo.replaceKey(input, identity(), sealed('b'))]);
    expect([a.ok, b.ok].sort()).toEqual([false, true]);
    expect((await repo.findLive(scope))!.key_version).toBe(2);
  });

  it('never replaces the key of another tenant or account', async () => {
    const row = await connected();
    for (const s of [{ ...scope, tenantId: otherTenant }, { ...scope, accountId: otherAccount }]) {
      expect(await repo.replaceKey({ ...s, linkId: row.id, expectedVersion: 1, userId: admin, checkedAt: at }, identity(), sealed('x')))
        .toEqual({ ok: false, reason: 'changed' });
    }
    expect((await repo.findLive(scope))!.key_ciphertext).toEqual(Buffer.from('ct-one'));
  });
});

describe('distinctKekIds', () => {
  it('lists the master keys of the live links once each, every tenant\'s, and not a disconnected link\'s', async () => {
    await repo.insert(insertInput({ sealed: { ...sealed(), kekId: 'env:v7' } }));
    await repo.insert(insertInput({ accountId: otherAccount, sealed: { ...sealed(), kekId: 'env:v1' } }));
    await repo.insert(insertInput({ tenantId: otherTenant, sealed: { ...sealed(), kekId: 'env:v7' } }));
    const third = randomUUID();
    await repo.insert(insertInput({ accountId: third, sealed: { ...sealed(), kekId: 'env:v9' } }));
    await repo.disconnect({ ...scope, accountId: third, userId: admin });
    expect(await repo.distinctKekIds()).toEqual(['env:v1', 'env:v7']);
  });
});

describe('disconnect', () => {
  it('ends the link, erases its sealed key and frees the account for a new one', async () => {
    const row = await connected();
    const ended = await repo.disconnect({ ...scope, userId: admin });
    expect(ended).toMatchObject({ id: row.id, status: 'disconnected', key_ciphertext: null, key_wrapped_dek: null, key_kek_id: null, disconnected_by: admin });
    expect(ended!.disconnected_at).toBeInstanceOf(Date);
    expect(await repo.findLive(scope)).toBeNull();
    expect(await repo.disconnect({ ...scope, userId: admin })).toBeNull();
    expect((await repo.insert(insertInput())).ok).toBe(true);
  });

  it('never ends the link of another tenant or account', async () => {
    await connected();
    expect(await repo.disconnect({ ...scope, tenantId: otherTenant, userId: admin })).toBeNull();
    expect(await repo.disconnect({ ...scope, accountId: otherAccount, userId: admin })).toBeNull();
    expect(await repo.findLive(scope)).toMatchObject({ status: 'connected' });
  });
});
