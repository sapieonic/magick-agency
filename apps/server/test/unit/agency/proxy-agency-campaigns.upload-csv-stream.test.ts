import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import http from 'node:http';
import { once } from 'node:events';

/*
 * The CSV upload streams to S3 and the uploads in flight are capped (docs/security.md SEC87,
 * SEC88):
 *  - a CSV reaches S3 while its body is still arriving: it is never held whole (it used to
 *    be read into memory, up to 512 MiB a request);
 *  - a CSV past the size limit while it streams is a 413 and nothing is kept;
 *  - a third upload while a tenant has two in flight is 429 `uploads_busy`; a seventh on the
 *    server is 503 `server_busy`, both in plain words with `Retry-After`; a slot is given back
 *    whatever the answer.
 */
const mocks = vi.hoisted(() => ({
  tenant: 'tenant-1',
  uploadStream: vi.fn(),
  deleteFile: vi.fn(),
  fileSizeLimit: 64 * 1024 * 1024,
}));

vi.mock('../../../src/auth/session.middleware.js', () => ({
  sessionMiddleware: async (request: FastifyRequest) => {
    (request as { user?: { id: string } }).user = { id: 'user-1' };
  },
}));
vi.mock('../../../src/api/middleware/tenant-context.middleware.js', () => ({
  tenantContextMiddleware: async (request: FastifyRequest) => {
    (request as { tenantId?: string }).tenantId = String(request.headers['x-test-tenant'] ?? mocks.tenant);
    (request as { accountId?: string }).accountId = 'account-1';
  },
}));
vi.mock('../../../src/rbac/rbac.middleware.js', () => ({ requirePermission: () => async () => {} }));
vi.mock('../../../src/audit/platform/audit-logger.js', () => ({ platformAuditLogger: { log: vi.fn() } }));
vi.mock('../../../src/storage/s3.js', () => ({
  getFileStream: vi.fn(),
  getFile: vi.fn(),
  uploadFile: vi.fn(),
  uploadStream: mocks.uploadStream,
  deleteFile: mocks.deleteFile,
  isS3NotFound: () => false,
}));
vi.mock('../../../src/agency/agency-ingest-job.repository.js', () => ({
  agencyIngestJobRepository: { create: vi.fn(), findById: vi.fn(), requestCancel: vi.fn() },
}));
vi.mock('../../../src/agency/agency-ingest.service.js', () => ({ agencyIngestService: { run: vi.fn() } }));
vi.mock('../../../src/config/index.js', () => ({ config: { agency: { rosterReplaceEnabled: false } } }));
vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/observability')>()),
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('@fastify/multipart', async (importOriginal) => {
  const real = await importOriginal<typeof import('@fastify/multipart')>();
  type Options = { limits?: Record<string, number> };
  const plugin = real.default as unknown as (f: unknown, o: Options, done: (err?: Error) => void) => void;
  const wrapped = (f: unknown, o: Options, done: (err?: Error) => void) =>
    plugin(f, { ...o, limits: { ...o.limits, fileSize: mocks.fileSizeLimit } }, done);
  for (const key of Object.getOwnPropertySymbols(plugin)) {
    (wrapped as unknown as Record<symbol, unknown>)[key] = (plugin as unknown as Record<symbol, unknown>)[key];
  }
  return { ...real, default: wrapped };
});

import { proxyAgencyCampaignsRoutes } from '../../../src/api/routes/proxy-agency-campaigns.routes.js';

const PREFIX = '/proxy/agency/campaigns';
const BOUNDARY = '----csvStream';

async function listening(): Promise<{ app: FastifyInstance; port: number }> {
  const app = Fastify({ logger: false });
  app.decorate('chargeUserRateLimit', async (_r: FastifyRequest, _p: FastifyReply) => {});
  await app.register(proxyAgencyCampaignsRoutes, { prefix: PREFIX });
  await app.listen({ host: '127.0.0.1', port: 0 });
  return { app, port: (app.server.address() as { port: number }).port };
}

type Outcome = { status: number; headers: http.IncomingHttpHeaders; body: string } | { error: string };

/**
 * A multipart CSV upload over a real connection, written in 64 KiB chunks. With `holdAfter`,
 * the client stops after that many bytes of the file until `release()` is called.
 */
function send(port: number, file: Buffer, opts: { tenant?: string; holdAfter?: number } = {}) {
  const head = Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="customers.csv"\r\nContent-Type: text/csv\r\n\r\n`);
  const tail = Buffer.from(`\r\n--${BOUNDARY}--\r\n`);
  const req = http.request({
    host: '127.0.0.1', port, method: 'POST', path: `${PREFIX}/ingest/upload`,
    headers: {
      'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
      'content-length': head.length + file.length + tail.length,
      ...(opts.tenant ? { 'x-test-tenant': opts.tenant } : {}),
    },
  });
  let release!: () => void;
  const released = new Promise<void>((r) => { release = r; });
  const outcome = new Promise<Outcome>((resolve) => {
    req.on('response', (res) => {
      let body = '';
      res.on('data', (c: Buffer) => { body += c.toString('utf8'); });
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
      res.on('error', (err: NodeJS.ErrnoException) => resolve({ error: err.code ?? err.message }));
    });
    req.on('error', (err: NodeJS.ErrnoException) => resolve({ error: err.code ?? err.message }));
  });
  void (async () => {
    try {
      req.write(head);
      let held = false;
      for (let at = 0; at < file.length; at += 64 * 1024) {
        if (req.destroyed) return;
        if (!held && opts.holdAfter !== undefined && at >= opts.holdAfter) {
          held = true;
          await released;
        }
        if (!req.write(file.subarray(at, at + 64 * 1024))) await once(req, 'drain');
      }
      if (!held && opts.holdAfter !== undefined) await released;
      req.end(tail);
    } catch { /* the outcome says what happened */ }
  })();
  return { req, outcome, release };
}

const csv = (rows: number) => Buffer.from(`Name,Mobile\n${'Asha,9876500001\n'.repeat(rows)}`);

async function until(check: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

let real: Awaited<ReturnType<typeof listening>>;
/** Bytes each `uploadStream` call has read so far, in call order. */
let readSoFar: number[];

beforeEach(async () => {
  mocks.fileSizeLimit = 64 * 1024 * 1024;
  readSoFar = [];
  mocks.deleteFile.mockReset().mockResolvedValue(undefined);
  mocks.uploadStream.mockReset().mockImplementation(async (_key: string, body: AsyncIterable<Buffer>) => {
    const i = readSoFar.push(0) - 1;
    for await (const chunk of body) readSoFar[i]! += chunk.length;
    return readSoFar[i]!;
  });
  real = await listening();
});
afterEach(async () => {
  real.app.server.closeAllConnections();
  await real.app.close();
});

/** The multipart plugin reads its file limit when it is registered: a fresh app with this one. */
async function withFileLimit(bytes: number): Promise<void> {
  real.app.server.closeAllConnections();
  await real.app.close();
  mocks.fileSizeLimit = bytes;
  real = await listening();
}

describe('a CSV streams to S3 (SEC87)', () => {
  it('reaches S3 while its body is still arriving, and is stored whole', async () => {
    const file = csv(200_000); // about 3 MiB
    const sending = send(real.port, file, { holdAfter: 1024 * 1024 });
    // S3 is being written before the client has sent the rest: the route holds no whole file.
    await until(() => (readSoFar[0] ?? 0) > 0);
    expect(readSoFar[0]!).toBeLessThan(file.length);
    sending.release();
    const result = await sending.outcome;
    expect(result).toMatchObject({ status: 201 });
    const body = JSON.parse((result as { body: string }).body) as { file_size_bytes: number; format: string };
    expect(body).toMatchObject({ file_size_bytes: file.length, format: 'csv' });
    expect(readSoFar[0]).toBe(file.length);
  }, 30_000);

  it('a file shorter than the format check is stored whole too', async () => {
    const result = await send(real.port, Buffer.from('Mobile')).outcome;
    expect(result).toMatchObject({ status: 201 });
    expect(JSON.parse((result as { body: string }).body)).toMatchObject({ file_size_bytes: 6, format: 'csv' });
  });

  it('past the size limit while it streams: 413 file_too_large, and the upload never completes', async () => {
    await withFileLimit(512 * 1024);
    const result = await send(real.port, csv(100_000)).outcome;
    expect(result).toMatchObject({ status: 413 });
    expect(JSON.parse((result as { body: string }).body)).toMatchObject({ code: 'file_too_large' });
    expect(mocks.uploadStream.mock.settledResults.every((r) => r.type === 'rejected')).toBe(true);
  }, 30_000);
});

describe('uploads in flight are capped (SEC88)', () => {
  it('a third upload while the tenant has two in flight: 429 uploads_busy, in plain words; another tenant is not held up', async () => {
    const a = send(real.port, csv(100_000), { holdAfter: 256 * 1024 });
    const b = send(real.port, csv(100_000), { holdAfter: 256 * 1024 });
    await until(() => readSoFar.length === 2);

    const third = await send(real.port, csv(10)).outcome;
    expect(third).toMatchObject({ status: 429 });
    expect((third as { headers: http.IncomingHttpHeaders }).headers['retry-after']).toBe('30');
    expect(JSON.parse((third as { body: string }).body)).toEqual({
      error: 'Too Many Requests',
      code: 'uploads_busy',
      message: 'Your organisation is already uploading two files. Wait for one to finish, then upload this one again.',
      retry_after_seconds: 30,
    });
    expect(await send(real.port, csv(10), { tenant: 'tenant-2' }).outcome).toMatchObject({ status: 201 });

    a.release();
    b.release();
    expect(await a.outcome).toMatchObject({ status: 201 });
    expect(await b.outcome).toMatchObject({ status: 201 });
    // The slots came back.
    expect(await send(real.port, csv(10)).outcome).toMatchObject({ status: 201 });
  }, 30_000);

  it('a seventh upload on the server: 503 server_busy, its words not masked', async () => {
    const held = Array.from({ length: 6 }, (_, i) => send(real.port, csv(100_000), { tenant: `tenant-${i % 3}`, holdAfter: 256 * 1024 }));
    await until(() => readSoFar.length === 6);

    const seventh = await send(real.port, csv(10), { tenant: 'tenant-9' }).outcome;
    expect(seventh).toMatchObject({ status: 503 });
    expect(JSON.parse((seventh as { body: string }).body)).toEqual({
      error: 'Service Unavailable',
      code: 'server_busy',
      message: 'Many files are being uploaded just now. Upload this one again in a minute.',
      retry_after_seconds: 30,
    });

    for (const h of held) h.release();
    for (const h of held) expect(await h.outcome).toMatchObject({ status: 201 });
    expect(await send(real.port, csv(10), { tenant: 'tenant-9' }).outcome).toMatchObject({ status: 201 });
  }, 30_000);

  it('a refused upload gives its slot back too', async () => {
    await withFileLimit(64 * 1024);
    for (let i = 0; i < 3; i++) expect(await send(real.port, csv(10_000)).outcome).toMatchObject({ status: 413 });
    expect(await send(real.port, csv(10)).outcome).toMatchObject({ status: 201 });
  }, 30_000);
});
