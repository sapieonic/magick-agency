// The account's abandon clips, public layer (`src/api/routes/proxy-agency-campaigns/abandon-clips.ts`,
// docs/predictive.md PR16): what each route sends the internal handler, what it answers, and what
// it stores, deletes and audits, with `callCore`, the bucket and the decoder as doubles. The RBAC
// floors are pinned from the source by `proxy-agency-campaigns.routes.test.ts` (every campaign
// route carries its permission) and behaviourally, with real RBAC and Postgres, by
// `test/integration/api/abandon-clips-routes.test.ts`; the agent sweep by `agency-agent-reach.test.ts`.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { CoreCallRequest, CoreCallResult } from '../../../../src/api/core-dispatch.js';

const mocks = vi.hoisted(() => ({
  // The answers carry no headers: these routes never read them.
  callCore: vi.fn<(req: CoreCallRequest) => Promise<Omit<CoreCallResult, 'headers'>>>(),
  audit: vi.fn(),
  prepare: vi.fn(),
  dialerEnabled: vi.fn(),
  storage: { configured: true, files: new Map<string, { body: Buffer; type: string }>(), deleted: [] as string[] },
}));

vi.mock('../../../../src/api/core-dispatch.js', async (importOriginal) =>
  (await import('../../../helpers/core-dispatch-double.js')).coreDispatchDouble(await importOriginal(), mocks.callCore as never));
vi.mock('../../../../src/rbac/rbac.middleware.js', () => ({ requirePermission: () => async () => {} }));
vi.mock('../../../../src/api/routes/helpers/dialer-gate.js', () => ({ dialerEnabled: mocks.dialerEnabled }));
vi.mock('../../../../src/audit/platform/audit-logger.js', () => ({ platformAuditLogger: { log: mocks.audit } }));
vi.mock('../../../../src/agency/inbound/inbound-recordings.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/agency/inbound/inbound-recordings.js')>()),
  prepareInboundRecording: mocks.prepare,
}));
vi.mock('../../../../src/storage/s3.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/storage/s3.js')>()),
  isStorageConfigured: () => mocks.storage.configured,
  uploadFile: async (key: string, body: Buffer, type: string) => { mocks.storage.files.set(key, { body, type }); },
  deleteFile: async (key: string) => { mocks.storage.deleted.push(key); mocks.storage.files.delete(key); },
  getFileStream: async (key: string) => {
    const f = mocks.storage.files.get(key);
    if (!f) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
    return { body: Readable.from([f.body]), contentLength: f.body.length, contentType: f.type };
  },
}));

import { registerAbandonClipRoutes } from '../../../../src/api/routes/proxy-agency-campaigns/abandon-clips.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const ACCOUNT = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';
const CLIP_ID = '44444444-4444-4444-8444-444444444444';
const KEY_RE = new RegExp(`^inbound-audio/${TENANT}/${ACCOUNT}/[0-9a-f-]{36}\\.wav$`);
const WAV = Buffer.from('RIFF....WAVEfmt fake audio');
const CLIP = { id: CLIP_ID, name: 'Sorry', duration_seconds: 4.5, created_at: '2026-12-07T10:00:00.000Z' };

let app: FastifyInstance;
let account: string | null;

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
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

const upload = (fields: Record<string, string> = { name: 'Sorry' }, file: { name: string; type: string; body: Buffer } | null = { name: 'sorry.wav', type: 'audio/wav', body: WAV }) =>
  app.inject({ method: 'POST', url: '/proxy/agency/abandon-clips', ...multipart(fields, file ?? undefined) });

function prepared(over: Record<string, unknown> = {}) {
  return {
    ok: true,
    recording: {
      name: 'Sorry', originalFilename: 'sorry.wav', contentType: 'audio/wav', ext: '.wav', bytes: WAV,
      durationSeconds: 4.5, pcmHash: 'a'.repeat(40), pcmSampleRate: 8000, ...over,
    },
  };
}

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.callCore.mockReset();
  mocks.storage.configured = true;
  mocks.storage.files.clear();
  mocks.storage.deleted.length = 0;
  account = ACCOUNT;
  mocks.prepare.mockResolvedValue(prepared());
  mocks.dialerEnabled.mockResolvedValue(true);
  app = Fastify();
  app.addHook('onRequest', async (req) => {
    const r = req as unknown as { tenantId: string; accountId: string | null; user: { id: string } };
    r.tenantId = TENANT;
    r.accountId = account;
    r.user = { id: USER };
  });
  await app.register(registerAbandonClipRoutes, { prefix: '/proxy/agency' });
  await app.ready();
});

afterEach(async () => {
  await app.close();
});

describe('GET /proxy/agency/abandon-clips', () => {
  it('asks the internal handler for the request account’s clips and answers as it came', async () => {
    const body = { clips: [CLIP], upload_available: true };
    mocks.callCore.mockResolvedValue({ status: 200, body });
    const res = await app.inject({ method: 'GET', url: '/proxy/agency/abandon-clips' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(body);
    expect(mocks.callCore).toHaveBeenCalledWith({ method: 'GET', path: '/agency-campaigns/abandon-clips', tenantId: TENANT, accountId: ACCOUNT });
  });

  it('passes a refusal through (the dialer gate’s 403)', async () => {
    mocks.callCore.mockResolvedValue({ status: 403, body: { error: 'Feature Not Enabled', code: 'feature_disabled', message: 'x' } });
    const res = await app.inject({ method: 'GET', url: '/proxy/agency/abandon-clips' });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('feature_disabled');
  });

  it('no account: 400 account_scope_required, nothing asked', async () => {
    account = null;
    const res = await app.inject({ method: 'GET', url: '/proxy/agency/abandon-clips' });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('account_scope_required');
    expect(mocks.callCore).not.toHaveBeenCalled();
  });
});

describe('POST /proxy/agency/abandon-clips', () => {
  it('stores the checked file under the tenant and account, records it, audits it and answers 201 with the clip', async () => {
    mocks.callCore.mockResolvedValue({ status: 201, body: { clip: CLIP } });
    const res = await upload();
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toEqual({ clip: CLIP });
    expect(mocks.prepare).toHaveBeenCalledWith(expect.objectContaining({ filename: 'sorry.wav', mimetype: 'audio/wav', name: 'Sorry' }));

    const [key] = [...mocks.storage.files.keys()];
    expect(key).toMatch(KEY_RE);
    const sent = mocks.callCore.mock.calls[0]![0];
    expect(sent).toMatchObject({ method: 'POST', path: '/agency-campaigns/abandon-clips', tenantId: TENANT, accountId: ACCOUNT });
    expect(sent.body).toEqual({
      name: 'Sorry', slug: 'sorry', original_filename: 'sorry.wav', content_type: 'audio/wav', size_bytes: WAV.length,
      s3_key: key, duration_seconds: 4.5, pcm_audio_hash: 'a'.repeat(40), pcm_sample_rate: 8000,
    });
    // Ids only on the wire: the key never leaves the server.
    expect(res.body).not.toContain('inbound-audio');

    expect(mocks.audit).toHaveBeenCalledTimes(1);
    expect(mocks.audit).toHaveBeenCalledWith({
      tenant_id: TENANT, account_id: ACCOUNT, actor_type: 'human', user_id: USER,
      action: 'agency_abandon_clip.uploaded', resource_type: 'agency_abandon_clip', resource_id: CLIP_ID,
      details: { size_bytes: WAV.length, duration_seconds: 4.5 },
    });
  });

  it('a name taken: the internal handler’s 409 as it came, the object deleted again, nothing audited', async () => {
    const refusal = { error: 'Conflict', code: 'abandon_clip_name_taken', message: 'x' };
    mocks.callCore.mockResolvedValue({ status: 409, body: refusal });
    const res = await upload();
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual(refusal);
    expect(mocks.storage.files.size).toBe(0);
    expect(mocks.storage.deleted).toHaveLength(1);
    expect(mocks.storage.deleted[0]).toMatch(KEY_RE);
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('a record that throws or answers no clip deletes the object again', async () => {
    mocks.callCore.mockRejectedValueOnce(new Error('pool gone'));
    expect((await upload()).statusCode).toBe(500);
    expect(mocks.storage.files.size).toBe(0);
    mocks.callCore.mockResolvedValueOnce({ status: 201, body: { nope: true } });
    const res = await upload();
    expect(res.statusCode).toBe(502);
    expect(res.json().code).toBe('core_response_unrecognised');
    expect(mocks.storage.files.size).toBe(0);
    expect(mocks.storage.deleted).toHaveLength(2);
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('a file that does not decode: 400 inbound_clip_invalid with its reason, nothing stored or recorded', async () => {
    mocks.prepare.mockResolvedValue({ ok: false, reason: 'undecodable', message: 'x' });
    const res = await upload();
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'inbound_clip_invalid', upload_reason: 'undecodable', message: expect.any(String) });
    expect(mocks.storage.files.size).toBe(0);
    expect(mocks.callCore).not.toHaveBeenCalled();
  });

  it('no file: 400 no_file; over the size limit: 413 too_large; neither decoded nor stored', async () => {
    let res = await upload({ name: 'Sorry' }, null);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'inbound_clip_invalid', upload_reason: 'no_file' });
    res = await upload({}, { name: 'big.wav', type: 'audio/wav', body: Buffer.alloc(5 * 1024 * 1024 + 10) });
    expect(res.statusCode).toBe(413);
    expect(res.json()).toMatchObject({ code: 'inbound_clip_invalid', upload_reason: 'too_large' });
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.storage.files.size).toBe(0);
  });

  it('no audio storage: 503 inbound_clip_storage_unavailable before the body is read', async () => {
    mocks.storage.configured = false;
    const res = await upload();
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe('inbound_clip_storage_unavailable');
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.callCore).not.toHaveBeenCalled();
  });

  it('the dialer flag off: its 403 before the body is read, nothing decoded, stored or asked', async () => {
    mocks.dialerEnabled.mockImplementation(async (_req: unknown, reply: { code: (n: number) => { send: (b: unknown) => Promise<unknown> } }) => {
      await reply.code(403).send({ error: 'Feature Not Enabled', code: 'feature_disabled', message: 'x' });
      return false;
    });
    const res = await upload();
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('feature_disabled');
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.storage.files.size).toBe(0);
    expect(mocks.callCore).not.toHaveBeenCalled();
  });

  it('no account: 400 account_scope_required, nothing read or stored', async () => {
    account = null;
    const res = await upload();
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('account_scope_required');
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.storage.files.size).toBe(0);
  });
});

describe('GET /proxy/agency/abandon-clips/:id/audio', () => {
  const KEY = `inbound-audio/${TENANT}/${ACCOUNT}/${randomUUID()}.wav`;

  it('streams the clip the internal handler locates, never cached, never sniffed', async () => {
    mocks.storage.files.set(KEY, { body: WAV, type: 'audio/wav' });
    mocks.callCore.mockResolvedValue({ status: 200, body: { clip_id: CLIP_ID, s3_key: KEY, content_type: 'audio/wav' } });
    const res = await app.inject({ method: 'GET', url: `/proxy/agency/abandon-clips/${CLIP_ID}/audio` });
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.equals(WAV)).toBe(true);
    expect(res.headers).toMatchObject({
      'content-type': 'audio/wav', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff', 'content-length': String(WAV.length),
    });
    expect(mocks.callCore).toHaveBeenCalledWith({
      method: 'GET', path: `/agency-campaigns/abandon-clips/${CLIP_ID}/audio`, tenantId: TENANT, accountId: ACCOUNT,
    });
  });

  it('a malformed id is not found before anything is asked; the handler’s not-found passes through', async () => {
    let res = await app.inject({ method: 'GET', url: '/proxy/agency/abandon-clips/not-a-uuid/audio' });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('announcement_not_found');
    expect(mocks.callCore).not.toHaveBeenCalled();
    mocks.callCore.mockResolvedValue({ status: 404, body: { error: 'Not Found', code: 'announcement_not_found', message: 'x' } });
    res = await app.inject({ method: 'GET', url: `/proxy/agency/abandon-clips/${CLIP_ID}/audio` });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('announcement_not_found');
  });

  it('an object gone from the bucket is not found; no storage is a 503', async () => {
    mocks.callCore.mockResolvedValue({ status: 200, body: { clip_id: CLIP_ID, s3_key: KEY, content_type: 'audio/wav' } });
    let res = await app.inject({ method: 'GET', url: `/proxy/agency/abandon-clips/${CLIP_ID}/audio` });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('announcement_not_found');
    mocks.storage.configured = false;
    res = await app.inject({ method: 'GET', url: `/proxy/agency/abandon-clips/${CLIP_ID}/audio` });
    expect(res.statusCode).toBe(503);
  });

  it('a stored type that is not audio is served as bytes, never markup', async () => {
    mocks.storage.files.set(KEY, { body: WAV, type: 'text/html' });
    mocks.callCore.mockResolvedValue({ status: 200, body: { clip_id: CLIP_ID, s3_key: KEY, content_type: 'text/html' } });
    const res = await app.inject({ method: 'GET', url: `/proxy/agency/abandon-clips/${CLIP_ID}/audio` });
    expect(res.headers['content-type']).toBe('application/octet-stream');
  });

  it('no automatic HEAD', async () => {
    const res = await app.inject({ method: 'HEAD', url: `/proxy/agency/abandon-clips/${CLIP_ID}/audio` });
    expect(res.statusCode).toBe(404);
    expect(mocks.callCore).not.toHaveBeenCalled();
  });
});
