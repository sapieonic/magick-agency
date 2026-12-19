import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Readable } from 'node:stream';

/*
 * A recording streams through the proxy and the in-process dispatch, never held whole
 * (docs/security.md SEC84). Real Fastify on both sides (the internal handler instance with the
 * real `proxyCallRecording`, and a public route with the real `sendRecordingStream`), the
 * carrier a web stream the test feeds chunk by chunk:
 *  - the first bytes reach the reader while the carrier is still sending;
 *  - a reader that goes away cancels the carrier's body;
 *  - a body past the cap is cut off there and the carrier's body cancelled; a declared length
 *    over it is refused 502 before any byte (both `too_large`);
 *  - `callCoreStream` keeps `callCore`'s tenancy and path rules, and refuses a session-owned route.
 * Mutation-checked: `callCoreStream` reading `rawPayload` (buffering) reds the first-bytes cases;
 * dropping the cap transform reds the cut-off case; dropping the reader-close hook reds the
 * cancel case.
 */

const h = vi.hoisted(() => ({ track: vi.fn() }));
vi.mock('@magick-agency/observability/metrics/voice', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackRecordingFetchFailure: h.track,
}));

const { callCoreStream, setCoreHandlers } = await import('../../../src/api/core-dispatch.js');
const { proxyCallRecording } = await import('../../../src/utils/recording-proxy.js');
const { createRecordingAccessResolver } = await import('../../../src/telephony/recording-access.js');
const { sendRecordingStream } = await import('../../../src/api/routes/proxy-agency-calls.routes.js');

const RECORDING_URL = 'https://recordings.voicelink.test/a/b.mp3';
const MAX_BYTES = 64;
const resolver = createRecordingAccessResolver({
  voicelinkHosts: ['voicelink.test'],
  credentials: () => ({ resolve: vi.fn() }) as never,
});

/** The carrier: a web stream the test writes to, and whether it was cancelled. */
function carrier(headers: Record<string, string> = { 'content-type': 'audio/mpeg' }) {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const state = { cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    start(c) { controller = c; },
    cancel() { state.cancelled = true; },
  });
  vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, { status: 200, headers })));
  return {
    state,
    send: (text: string) => controller.enqueue(new TextEncoder().encode(text)),
    end: () => controller.close(),
  };
}

/** The next chunk the reader gets, as text. */
async function nextChunk(body: Readable): Promise<string> {
  const it = body[Symbol.asyncIterator]();
  const { value, done } = await it.next();
  if (done) throw new Error('the stream ended');
  return Buffer.from(value as Uint8Array).toString();
}

async function readAll(body: Readable): Promise<{ text: string; error: unknown }> {
  const chunks: Buffer[] = [];
  try {
    for await (const c of body) chunks.push(Buffer.from(c as Uint8Array));
    return { text: Buffer.concat(chunks).toString(), error: null };
  } catch (error) {
    return { text: Buffer.concat(chunks).toString(), error };
  }
}

let core: FastifyInstance;
let pub: FastifyInstance;
let seenHeaders: Record<string, unknown> | null = null;

beforeAll(async () => {
  core = Fastify({ logger: false });
  core.get('/api/v1/agency-campaigns/:id/attempts/:attemptId/recording', async (request, reply) => proxyCallRecording(
    { id: 'call-1', recording_url: RECORDING_URL, provider: 'voicelink', telephony_credential_id: null, tenant_id: 't' },
    request, reply, resolver, { maxBytes: MAX_BYTES },
  ));
  core.get('/api/v1/agency-campaigns/:id/echo', async (request) => {
    seenHeaders = request.headers;
    return { ok: true };
  });
  await core.ready();

  pub = Fastify({ logger: false });
  pub.get('/recording', async (_request, reply) => {
    const result = await callCoreStream({
      method: 'GET', path: '/agency-campaigns/c-1/attempts/a-1/recording', tenantId: 't', accountId: 'a',
    });
    return sendRecordingStream(reply, result, () => undefined);
  });
  await pub.ready();
});

afterEach(() => {
  setCoreHandlers(null);
  vi.unstubAllGlobals();
  h.track.mockReset();
  seenHeaders = null;
});

afterAll(async () => {
  await core.close();
  await pub.close();
});

const recording = () => callCoreStream({ method: 'GET', path: '/agency-campaigns/c-1/attempts/a-1/recording', tenantId: 't' });

describe('callCoreStream: a recording is streamed, not buffered (SEC84)', () => {
  it('hands the reader the first bytes while the carrier is still sending', async () => {
    setCoreHandlers(core);
    const c = carrier();
    c.send('ID3-first');
    const result = await recording();
    expect(result.status).toBe(200);
    expect(result.headers.get('content-type')).toBe('audio/mpeg');
    expect(await nextChunk(result.body)).toBe('ID3-first');
    // The carrier has not finished: the rest is still to come.
    expect(c.state.cancelled).toBe(false);
    c.send('-second');
    c.end();
    expect((await readAll(result.body)).text).toBe('-second');
  });

  it('cancels the carrier\'s body when the reader goes away', async () => {
    setCoreHandlers(core);
    const c = carrier();
    c.send('ID3-first');
    const result = await recording();
    expect(await nextChunk(result.body)).toBe('ID3-first');
    result.body.destroy();
    await vi.waitFor(() => expect(c.state.cancelled).toBe(true));
  });

  it('cuts a body off at the cap and cancels the carrier\'s body (too_large)', async () => {
    setCoreHandlers(core);
    const c = carrier();
    c.send('x'.repeat(40));
    const result = await recording();
    expect(result.status).toBe(200);
    c.send('y'.repeat(40)); // 80 > 64
    const { text, error } = await readAll(result.body);
    expect(error).not.toBeNull();
    expect(text.length).toBeLessThanOrEqual(MAX_BYTES);
    await vi.waitFor(() => expect(c.state.cancelled).toBe(true));
    expect(h.track).toHaveBeenCalledWith('voicelink', 'playback', 'too_large');
  });

  it('refuses a declared length over the cap with a 502 before any byte (too_large)', async () => {
    setCoreHandlers(core);
    const c = carrier({ 'content-type': 'audio/mpeg', 'content-length': String(MAX_BYTES + 1) });
    const result = await recording();
    expect(result.status).toBe(502);
    expect(JSON.parse((await readAll(result.body)).text)).toMatchObject({ error: 'Bad Gateway' });
    expect(c.state.cancelled).toBe(true);
    expect(h.track).toHaveBeenCalledWith('voicelink', 'playback', 'too_large');
  });

  it('through the public route: the first bytes reach the client before the carrier has finished', async () => {
    setCoreHandlers(core);
    const c = carrier();
    c.send('ID3-first');
    const res = await pub.inject({ method: 'GET', url: '/recording', payloadAsStream: true });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('audio/mpeg');
    const body = res.stream();
    expect(await nextChunk(body)).toBe('ID3-first');
    expect(c.state.cancelled).toBe(false);
    // The client goes away mid-recording: the carrier's body is released.
    (res.raw.res as unknown as { destroy: () => void }).destroy();
    body.destroy();
    await vi.waitFor(() => expect(c.state.cancelled).toBe(true));
  });
});

describe('callCoreStream: the dispatch rules', () => {
  it('writes tenancy from the typed arguments only, as callCore does', async () => {
    setCoreHandlers(core);
    const result = await callCoreStream({
      method: 'GET', path: '/agency-campaigns/c-1/echo', tenantId: 't-1', accountId: 'a-1',
      headers: { 'x-mgkvc-tenant': 'evil', 'x-mgkvc-account': 'evil', accept: 'audio/*' },
    });
    result.body.resume();
    expect(seenHeaders).toMatchObject({ 'x-mgkvc-tenant': 't-1', 'x-mgkvc-account': 'a-1', accept: 'audio/*' });
  });

  it('refuses a traversal path with the fixed 400, as JSON', async () => {
    setCoreHandlers(core);
    const result = await callCoreStream({ method: 'GET', path: '/agency-campaigns/../internal', tenantId: 't' });
    expect(result.status).toBe(400);
    expect(result.headers.get('content-type')).toBe('application/json');
    expect(JSON.parse((await readAll(result.body)).text)).toMatchObject({ error: 'Bad Request' });
  });

  it('throws for a session-owned route: the media-worker injector cannot stream it', async () => {
    setCoreHandlers(core);
    await expect(callCoreStream({ method: 'POST', path: '/agency/sessions/s-1/available', tenantId: 't' }))
      .rejects.toThrow(/owned by a session/);
  });
});
