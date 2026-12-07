import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';

// A tenant-account carrier dials from this server only with its webhook base set (PL12); set
// before the config loads, as `agency-campaign-predictive.test.ts` does.
vi.hoisted(() => { process.env['PLIVO_WEBHOOK_BASE_URL'] = 'https://agency.test/api/v1/webhooks/plivo'; });

/**
 * ─── The account's abandon clips through the real app and Postgres ──────────────────────
 *
 * `GET|POST /proxy/agency/abandon-clips` and `GET /proxy/agency/abandon-clips/:id/audio`
 * (docs/predictive.md PR16): the session (Firebase stubbed), tenant context, real RBAC, real
 * feature flag overrides, the multipart upload, the real decoder (`sndfile-programs` for the WAV),
 * `callCore`, the internal handlers and the repositories on real Postgres, the audit rows; the
 * bucket in memory.
 *
 * What it pins:
 *  1. an upload is stored under a key of the tenant and account and recorded as an audio file AND
 *     an active audio announcement, in one; audited; listed; previewed;
 *  2. a name the account already uses (another clip, or any recording of the account) is 409
 *     `abandon_clip_name_taken`, nothing written, the object deleted again;
 *  3. scoping: another account's clip is not listed, not previewed, and refused by a campaign
 *     PATCH (`announcement_not_found`); an inactive announcement is neither listed nor previewed;
 *  4. the clip is accepted by a campaign PATCH (`abandon_announcement_id`, read back) and makes a
 *     predictive campaign possible (`predictive_needs_clip` without it, 201 with it);
 *  5. access: a viewer lists and previews but cannot upload; an agent reaches none of it; the
 *     dialer flag off is `403 feature_disabled`.
 */

const mocks = vi.hoisted(() => ({ verifyIdToken: vi.fn() }));
vi.mock('../../../src/auth/firebase.js', () => ({ initFirebase: vi.fn(), verifyIdToken: mocks.verifyIdToken }));

/** The app's bucket, in memory. */
const bucket = vi.hoisted(() => ({ files: new Map<string, { body: Buffer; contentType: string }>(), configured: true, writes: 0 }));
vi.mock('../../../src/storage/s3.js', async (orig) => {
  const actual = await orig<typeof import('../../../src/storage/s3.js')>();
  return {
    ...actual,
    isStorageConfigured: () => bucket.configured,
    uploadFile: async (key: string, body: Buffer, contentType: string) => { bucket.writes++; bucket.files.set(key, { body, contentType }); },
    deleteFile: async (key: string) => { bucket.files.delete(key); },
    getFileStream: async (key: string) => {
      const f = bucket.files.get(key);
      if (!f) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
      return { body: Readable.from([f.body]), contentLength: f.body.length, contentType: f.contentType };
    },
  };
});

/** The real decoder, counted: a refused upload must not reach it. */
const decodes = vi.hoisted(() => ({ n: 0 }));
vi.mock('../../../src/agency/inbound/inbound-recordings.js', async (orig) => {
  const actual = await orig<typeof import('../../../src/agency/inbound/inbound-recordings.js')>();
  return {
    ...actual,
    prepareInboundRecording: (...args: Parameters<typeof actual.prepareInboundRecording>) => {
      decodes.n++;
      return actual.prepareInboundRecording(...args);
    },
  };
});

import { closePool, initDbPool } from '@magick-agency/db';
import { phoneNumberRepository } from '@magick-agency/db/repositories/phone-number.repository';
import { TEST_DB_URL, closeTestPool, getTestPool, truncateAll } from '../../../../../packages/db/test/helpers/test-db.js';
import {
  insertAccount,
  insertMembership,
  insertTenant,
  insertUser,
} from '../../../../../packages/db/test/integration/setup/platform-factories.js';
import { insertAgencyCampaign } from '../agency/agency-factories.js';
import { buildApp } from '../../../src/app.js';
import { platformAuditLogger } from '../../../src/audit/platform/audit-logger.js';
import { getFeatureFlagService } from '../../../src/feature-flags/index.js';

initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 4 });

const q = (sql: string, values: unknown[] = []) => getTestPool().query(sql, values);
const WAV = fs.readFileSync(path.resolve(__dirname, '../../../assets/inbound/please-hold.wav'));
const MINE = ['+14155550001', '+14155550002'];
const keyOf = (tenant: string, account: string) => new RegExp(`^inbound-audio/${tenant}/${account}/[0-9a-f-]{36}\\.wav$`);

type Role = 'account_admin' | 'viewer' | 'agent';
interface World {
  tenant: string;
  account: string;
  other: string;
  cred: string;
  uid: Record<Role, string>;
  userId: Record<Role, string>;
  otherAdmin: string;
}

let app: FastifyInstance;
let w: World;

async function setFlag(flag: string, on: boolean): Promise<void> {
  await q('DELETE FROM feature_flag_overrides WHERE flag_key = $1 AND tenant_id = $2', [flag, w.tenant]);
  await q(`INSERT INTO feature_flag_overrides (flag_key, scope_type, tenant_id, value) VALUES ($1, 'tenant', $2, $3::jsonb)`,
    [flag, w.tenant, on ? 'true' : 'false']);
  await getFeatureFlagService().invalidate({ tenantId: w.tenant });
}

function headers(role: Role = 'account_admin', account: string = w.account): Record<string, string> {
  const uid = account === w.other && role === 'account_admin' ? w.otherAdmin : w.uid[role];
  return { authorization: `Bearer tok:${uid}`, 'x-tenant-id': w.tenant, 'x-account-id': account };
}

function multipart(fields: Record<string, string>, file?: { name: string; type: string; body: Buffer }) {
  const boundary = `----abandon${randomUUID().replace(/-/g, '')}`;
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  if (file) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`));
    parts.push(file.body, Buffer.from('\r\n'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

function upload(name: string, role: Role = 'account_admin', account: string = w.account) {
  const body = multipart({ name }, { name: 'sorry.wav', type: 'audio/wav', body: WAV });
  return app.inject({
    method: 'POST', url: '/proxy/agency/abandon-clips',
    headers: { ...headers(role, account), 'content-type': body.contentType }, payload: body.payload,
  });
}

const list = (role: Role = 'account_admin', account: string = w.account) =>
  app.inject({ method: 'GET', url: '/proxy/agency/abandon-clips', headers: headers(role, account) });
const preview = (id: string, role: Role = 'account_admin', account: string = w.account) =>
  app.inject({ method: 'GET', url: `/proxy/agency/abandon-clips/${id}/audio`, headers: headers(role, account) });
const patch = (id: string, payload: Record<string, unknown>) =>
  app.inject({ method: 'PATCH', url: `/proxy/agency/campaigns/${id}`, headers: headers(), payload });

async function counts(account: string = w.account): Promise<{ files: number; announcements: number }> {
  const { rows: [r] } = await q(
    `SELECT (SELECT count(*)::int FROM audio_files WHERE tenant_id = $1 AND account_id = $2) AS files,
            (SELECT count(*)::int FROM announcements WHERE tenant_id = $1 AND account_id = $2) AS announcements`,
    [w.tenant, account]);
  return r as { files: number; announcements: number };
}

beforeAll(async () => {
  mocks.verifyIdToken.mockImplementation(async (token: string) => {
    if (token.startsWith('tok:')) return { uid: token.slice(4), email: `${token.slice(4)}@example.com`, email_verified: true };
    throw new Error('bad token');
  });
  app = await buildApp({ ctx: null });
  await app.ready();
});

beforeEach(async () => {
  bucket.files.clear();
  bucket.configured = true;
  bucket.writes = 0;
  decodes.n = 0;
  await truncateAll();
  await q(`INSERT INTO telephony_providers (name, display_name, status)
           VALUES ('voicelink', 'VoiceLink', 'active'), ('plivo', 'Plivo', 'active')
           ON CONFLICT (name) DO UPDATE SET status = 'active'`);
  const tenant = (await insertTenant()).id as string;
  const account = (await insertAccount({ tenant_id: tenant })).id as string;
  const other = (await insertAccount({ tenant_id: tenant })).id as string;
  const uid = {} as Record<Role, string>;
  const userId = {} as Record<Role, string>;
  for (const role of ['account_admin', 'viewer', 'agent'] as const) {
    const user = await insertUser({ display_name: `Sam ${role}` });
    await insertMembership({ user_id: user.id, tenant_id: tenant, account_id: account, role });
    uid[role] = user.firebase_uid as string;
    userId[role] = user.id as string;
  }
  const otherUser = await insertUser({ display_name: 'Other admin' });
  await insertMembership({ user_id: otherUser.id, tenant_id: tenant, account_id: other, role: 'account_admin' });
  const cred = (await q(
    `INSERT INTO telephony_credentials (tenant_id, provider, label, account_ref) VALUES ($1, 'plivo', 'Main', $2) RETURNING id`,
    [tenant, `MA${randomUUID().replace(/-/g, '').slice(0, 18).toUpperCase()}`])).rows[0].id as string;
  await phoneNumberRepository.syncForCredential(cred, MINE.map((n) => ({ phone_number: n, label: null })), null);
  w = { tenant, account, other, cred, uid, userId, otherAdmin: otherUser.firebase_uid as string };
  await setFlag('agency_dialer_enabled', true);
  await setFlag('agency_contact_assignment_enabled', true);
  await setFlag('agency_predictive_enabled', true);
});

afterAll(async () => {
  await app?.close();
  await closePool();
  await closeTestPool();
});

describe('upload', () => {
  it('stores the file under the account’s key, records the file and an active audio announcement, audits, lists and previews it', async () => {
    const res = await upload('Sorry we missed you');
    expect(res.statusCode, res.body).toBe(201);
    const clip = res.json().clip;
    expect(clip).toEqual({ id: expect.any(String), name: 'Sorry we missed you', duration_seconds: expect.any(Number), created_at: expect.any(String) });
    expect(clip.duration_seconds).toBeGreaterThan(4);
    expect(res.body).not.toContain('inbound-audio');

    const { rows: [ann] } = await q('SELECT * FROM announcements WHERE id = $1', [clip.id]);
    expect(ann).toMatchObject({ tenant_id: w.tenant, account_id: w.account, name: 'Sorry we missed you', type: 'audio', is_active: true });
    const { rows: [file] } = await q('SELECT * FROM audio_files WHERE id = $1', [ann.audio_file_id]);
    expect(file).toMatchObject({ tenant_id: w.tenant, account_id: w.account, name: 'Sorry we missed you', content_type: 'audio/wav', pcm_channels: 1 });
    expect(file.s3_key).toMatch(keyOf(w.tenant, w.account));
    expect(bucket.files.get(file.s3_key)).toEqual({ body: WAV, contentType: 'audio/wav' });

    await platformAuditLogger.shutdown();
    const { rows: audits } = await q(`SELECT user_id, account_id, resource_type, details FROM platform_audit_log WHERE action = 'agency_abandon_clip.uploaded' AND resource_id = $1`, [clip.id]);
    expect(audits).toEqual([{
      user_id: w.userId.account_admin, account_id: w.account, resource_type: 'agency_abandon_clip',
      details: { size_bytes: WAV.length, duration_seconds: clip.duration_seconds },
    }]);

    const listed = await list();
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toEqual({ clips: [clip], upload_available: true });

    const audio = await preview(clip.id);
    expect(audio.statusCode).toBe(200);
    expect(audio.rawPayload.equals(WAV)).toBe(true);
    expect(audio.headers).toMatchObject({ 'content-type': 'audio/wav', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' });
  });

  it('a name taken by another clip, or by any recording of the account, is 409; nothing written, the object deleted again', async () => {
    expect((await upload('Sorry')).statusCode).toBe(201);
    const before = await counts();
    const again = await upload('Sorry');
    expect(again.statusCode, again.body).toBe(409);
    expect(again.json()).toMatchObject({ code: 'abandon_clip_name_taken', message: expect.any(String) });
    expect(await counts()).toEqual(before);
    expect(bucket.files.size).toBe(1);

    // An inbound route's recording (an audio file, no announcement) holds its name too.
    await q(`INSERT INTO audio_files (tenant_id, account_id, name, slug, original_filename, content_type, size_bytes, s3_key)
             VALUES ($1, $2, 'Greeting', 'greeting', 'g.wav', 'audio/wav', 10, 'k/g.wav')`, [w.tenant, w.account]);
    const taken = await upload('Greeting');
    expect(taken.statusCode).toBe(409);
    expect(taken.json().code).toBe('abandon_clip_name_taken');
    expect(await counts()).toEqual({ files: before.files + 1, announcements: before.announcements });

    // An active announcement whose file has another name holds its name too, and the file the
    // upload wrote before the announcement collided is not left behind (one transaction).
    const file = (await q(`INSERT INTO audio_files (tenant_id, account_id, name, slug, original_filename, content_type, size_bytes, s3_key)
             VALUES ($1, $2, 'apology-file', 'apology-file', 'a.wav', 'audio/wav', 10, 'k/a.wav') RETURNING id`, [w.tenant, w.account])).rows[0].id;
    await q(`INSERT INTO announcements (tenant_id, account_id, name, type, audio_file_id) VALUES ($1, $2, 'Apology', 'audio', $3)`,
      [w.tenant, w.account, file]);
    const mid = await counts();
    const apology = await upload('Apology');
    expect(apology.statusCode, apology.body).toBe(409);
    expect(apology.json().code).toBe('abandon_clip_name_taken');
    expect(await counts()).toEqual(mid);

    // Another account may use the name.
    expect((await upload('Sorry', 'account_admin', w.other)).statusCode).toBe(201);
  });

  it('a file that is not audio is refused before anything is stored', async () => {
    const body = multipart({ name: 'Bad' }, { name: 'bad.mp3', type: 'audio/mpeg', body: Buffer.from('not audio, only words '.repeat(50)) });
    const res = await app.inject({
      method: 'POST', url: '/proxy/agency/abandon-clips', headers: { ...headers(), 'content-type': body.contentType }, payload: body.payload,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'inbound_clip_invalid', upload_reason: 'undecodable' });
    expect(bucket.files.size).toBe(0);
    expect(await counts()).toEqual({ files: 0, announcements: 0 });
  });

  it('no audio storage: 503, and the list says uploads are unavailable', async () => {
    bucket.configured = false;
    const res = await upload('Sorry');
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe('inbound_clip_storage_unavailable');
    expect((await list()).json()).toEqual({ clips: [], upload_available: false });
  });
});

describe('scoping', () => {
  it('another account’s clip is not listed, not previewed, and refused by a campaign PATCH', async () => {
    const theirs = (await upload('Theirs', 'account_admin', w.other)).json().clip;
    const mine = (await upload('Mine')).json().clip;
    expect((await list()).json().clips.map((c: { id: string }) => c.id)).toEqual([mine.id]);

    const res = await preview(theirs.id);
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('announcement_not_found');
    for (const id of [randomUUID(), 'not-a-uuid']) {
      const r = await preview(id);
      expect(r.statusCode, id).toBe(404);
      expect(r.json().code, id).toBe('announcement_not_found');
    }

    const campaign = (await insertAgencyCampaign({ tenant_id: w.tenant, account_id: w.account, status: 'draft' })).id as string;
    const refused = await patch(campaign, { abandon_announcement_id: theirs.id });
    expect(refused.statusCode, refused.body).toBe(404);
    expect(refused.json().code).toBe('announcement_not_found');
  });

  it('an inactive announcement is neither listed nor previewed', async () => {
    const clip = (await upload('Old')).json().clip;
    await q('UPDATE announcements SET is_active = false WHERE id = $1', [clip.id]);
    expect((await list()).json().clips).toEqual([]);
    expect((await preview(clip.id)).statusCode).toBe(404);
  });
});

describe('a campaign takes the clip', () => {
  it('a PATCH names it and reads it back; clearing it is null', async () => {
    const clip = (await upload('Sorry')).json().clip;
    const campaign = (await insertAgencyCampaign({ tenant_id: w.tenant, account_id: w.account, status: 'draft' })).id as string;
    const res = await patch(campaign, { abandon_announcement_id: clip.id });
    expect(res.statusCode, res.body).toBe(200);
    const read = await app.inject({ method: 'GET', url: `/proxy/agency/campaigns/${campaign}`, headers: headers() });
    expect(read.json().abandon_announcement_id).toBe(clip.id);
    expect((await patch(campaign, { abandon_announcement_id: null })).statusCode).toBe(200);
    expect((await q('SELECT abandon_announcement_id FROM agency_campaigns WHERE id = $1', [campaign])).rows[0].abandon_announcement_id).toBeNull();
  });

  it('makes a predictive campaign possible: refused without a clip, created with the uploaded one', async () => {
    const body = {
      name: 'Collections', telephony_provider: 'plivo', telephony_credential_id: w.cred, caller_ids: MINE, dialling_mode: 'predictive',
    };
    const without = await app.inject({ method: 'POST', url: '/proxy/agency/campaigns', headers: headers(), payload: body });
    expect(without.statusCode, without.body).toBe(400);
    expect(without.json().code).toBe('predictive_needs_clip');

    const clip = (await upload('Sorry')).json().clip;
    const created = await app.inject({
      method: 'POST', url: '/proxy/agency/campaigns', headers: headers(), payload: { ...body, abandon_announcement_id: clip.id },
    });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json()).toMatchObject({ dialling_mode: 'predictive', no_agent_action: 'static_audio', abandon_announcement_id: clip.id });
  });
});

describe('access', () => {
  it('a viewer lists and previews, but cannot upload', async () => {
    const clip = (await upload('Sorry')).json().clip;
    expect((await list('viewer')).statusCode).toBe(200);
    expect((await preview(clip.id, 'viewer')).statusCode).toBe(200);
    const res = await upload('Viewer’s', 'viewer');
    expect(res.statusCode).toBe(403);
    expect(await counts()).toEqual({ files: 1, announcements: 1 });
  });

  it('an agent reaches none of it', async () => {
    const clip = (await upload('Sorry')).json().clip;
    expect((await list('agent')).statusCode).toBe(403);
    expect((await preview(clip.id, 'agent')).statusCode).toBe(403);
    expect((await upload('Agent’s', 'agent')).statusCode).toBe(403);
    expect(bucket.files.size).toBe(1);
  });

  it('the dialer off: 403 feature_disabled on each, nothing kept', async () => {
    const clip = (await upload('Sorry')).json().clip;
    await setFlag('agency_dialer_enabled', false);
    for (const res of [await list(), await preview(clip.id), await upload('Later')]) {
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json().code).toBe('feature_disabled');
    }
    expect(await counts()).toEqual({ files: 1, announcements: 1 });
    expect(bucket.files.size).toBe(1);
  });

  it('the dialer off: the upload is refused before its body is read, nothing decoded or written', async () => {
    await setFlag('agency_dialer_enabled', false);
    const res = await upload('Later');
    expect(res.statusCode, res.body).toBe(403);
    expect(res.json().code).toBe('feature_disabled');
    expect(decodes.n).toBe(0);
    expect(bucket.writes).toBe(0);
    expect(await counts()).toEqual({ files: 0, announcements: 0 });
  });

  it('no account named: 400 account_scope_required', async () => {
    const { 'x-account-id': _dropped, ...rest } = headers();
    const res = await app.inject({ method: 'GET', url: '/proxy/agency/abandon-clips', headers: rest });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('account_scope_required');
  });
});
