import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * The account's abandon clips (`docs/predictive.md` PR16) as the console calls them: the list's
 * path, the multipart upload (the name before the file), a refusal read into words (AS15: the
 * console's copy for a code it knows, never the server's message), the size refused before the
 * bytes are sent, and the preview's path.
 */

const mocks = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.stubGlobal('fetch', mocks.fetch);
vi.mock('firebase/auth', () => ({ getAuth: () => ({ currentUser: null, signOut: vi.fn() }) }));
vi.mock('../../api/authHeaders', () => ({ buildAuthHeaders: async () => ({ 'X-Tenant-Id': 't-1', 'X-Account-Id': 'a-1' }) }));

import {
  ABANDON_CLIP_ACCEPT,
  ABANDON_CLIP_FAILED_COPY,
  ABANDON_CLIP_GONE_COPY,
  ABANDON_CLIP_REFUSAL_COPY,
  ABANDON_CLIP_UNKNOWN_REFUSAL_COPY,
  ABANDON_CLIP_UPLOAD_REFUSAL_COPY,
  abandonClipAudioUrl,
  fetchAbandonClipBlobUrl,
  listAbandonClips,
  uploadAbandonClip,
} from '../../api/abandonClips';
import { NETWORK_ERROR_MESSAGE } from '../../api/errorFamily';

function respond(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: 'x',
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => (body === undefined ? Promise.reject(new Error('no body')) : body),
    blob: async () => new Blob(['RIFF']),
  } as unknown as Response;
}

const CLIP = { id: 'c0ffee00-0000-4000-8000-000000000001', name: 'Sorry we missed you', duration_seconds: 4.2, created_at: '2026-12-07T10:00:00Z' };

beforeEach(() => {
  mocks.fetch.mockReset();
});

describe('listAbandonClips', () => {
  it('GETs /proxy/agency/abandon-clips and answers the list as it came', async () => {
    mocks.fetch.mockResolvedValue(respond(200, { clips: [CLIP], upload_available: true }));
    await expect(listAbandonClips('t-1', 'a-1')).resolves.toEqual({ clips: [CLIP], upload_available: true });
    expect(mocks.fetch.mock.calls[0]![0]).toBe('/proxy/agency/abandon-clips');
  });
});

describe('uploadAbandonClip', () => {
  it('POSTs multipart, the name first, and answers the clip', async () => {
    mocks.fetch.mockResolvedValue(respond(201, { clip: CLIP }));
    const result = await uploadAbandonClip(new File(['RIFF'], 'sorry.wav', { type: 'audio/wav' }), '  Sorry we missed you  ', 't-1', 'a-1');
    expect(result).toEqual({ ok: true, value: CLIP });
    const [url, init] = mocks.fetch.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe('/proxy/agency/abandon-clips');
    expect(init.method).toBe('POST');
    const form = init.body as FormData;
    expect([...form.keys()]).toEqual(['name', 'file']);
    expect(form.get('name')).toBe('Sorry we missed you');
    expect((init.headers as Record<string, string>)['Content-Type']).toBeUndefined();
  });

  it('sends no name when none is given (the server names the clip from the file)', async () => {
    mocks.fetch.mockResolvedValue(respond(201, { clip: CLIP }));
    await uploadAbandonClip(new File(['x'], 'a.mp3'), '   ', 't-1', 'a-1');
    expect([...((mocks.fetch.mock.calls[0]![1] as RequestInit).body as FormData).keys()]).toEqual(['file']);
  });

  it('refuses a file over the limit before sending it, in words with the size', async () => {
    const big = new File([new Uint8Array(5 * 1024 * 1024 + 1)], 'big.wav', { type: 'audio/wav' });
    const result = await uploadAbandonClip(big, 'Big', 't-1', 'a-1');
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(result).toEqual({
      ok: false,
      refusal: { code: 'inbound_clip_invalid', status: null, uploadReason: 'too_large', message: 'This file is too large. A clip can be up to 5 MB.' },
    });
  });

  it('a 413 with no body of ours (the size limit answered first) reads as too large', async () => {
    mocks.fetch.mockResolvedValue(respond(413, undefined));
    const result = await uploadAbandonClip(new File(['x'], 'big.wav'), '', 't-1', 'a-1');
    expect(!result.ok && result.refusal).toEqual({
      code: 'inbound_clip_invalid', status: 413, uploadReason: 'too_large', message: ABANDON_CLIP_UPLOAD_REFUSAL_COPY.too_large,
    });
  });

  it('reads why a file was refused, in the console’s words, not the server’s', async () => {
    mocks.fetch.mockResolvedValue(respond(400, {
      error: 'Bad Request', code: 'inbound_clip_invalid', message: 'server words', upload_reason: 'too_long',
    }));
    const result = await uploadAbandonClip(new File(['x'], 'long.mp3'), '', 't-1', 'a-1');
    expect(!result.ok && result.refusal).toEqual({
      code: 'inbound_clip_invalid', status: 400, uploadReason: 'too_long', message: 'This recording is too long. A clip can be up to 2 minutes.',
    });
  });

  it('a name taken and no audio storage each say so', async () => {
    mocks.fetch.mockResolvedValue(respond(409, { error: 'Conflict', code: 'abandon_clip_name_taken', message: 'server words' }));
    let result = await uploadAbandonClip(new File(['x'], 'a.wav'), 'Taken', 't-1', 'a-1');
    expect(!result.ok && result.refusal).toEqual({
      code: 'abandon_clip_name_taken', status: 409, uploadReason: null, message: ABANDON_CLIP_REFUSAL_COPY.abandon_clip_name_taken,
    });
    mocks.fetch.mockResolvedValue(respond(503, { error: 'Service Unavailable', code: 'inbound_clip_storage_unavailable', message: 'x' }));
    result = await uploadAbandonClip(new File(['x'], 'a.wav'), 'Any', 't-1', 'a-1');
    expect(!result.ok && result.refusal.code).toBe('inbound_clip_storage_unavailable');
    expect(!result.ok && result.refusal.message).toBe(ABANDON_CLIP_REFUSAL_COPY.inbound_clip_storage_unavailable);
  });

  it('the dialler off, no permission, and no answer at all are refusals in words, never a throw', async () => {
    mocks.fetch.mockResolvedValue(respond(403, { error: 'Feature Not Enabled', code: 'feature_disabled', message: 'x' }));
    let result = await uploadAbandonClip(new File(['x'], 'a.wav'), '', 't-1', 'a-1');
    expect(!result.ok && result.refusal).toMatchObject({ code: 'feature_disabled', message: 'The dialler isn’t turned on for this account.' });
    mocks.fetch.mockResolvedValue(respond(403, { error: 'Forbidden', message: 'Insufficient permissions' }));
    result = await uploadAbandonClip(new File(['x'], 'a.wav'), '', 't-1', 'a-1');
    expect(!result.ok && result.refusal).toMatchObject({ code: 'unknown', status: 403, message: 'You don’t have permission to add clips. Ask an account admin.' });
    mocks.fetch.mockRejectedValue(new TypeError('Failed to fetch'));
    result = await uploadAbandonClip(new File(['x'], 'a.wav'), '', 't-1', 'a-1');
    expect(!result.ok && result.refusal).toEqual({ code: 'unknown', status: null, uploadReason: null, message: NETWORK_ERROR_MESSAGE });
  });
});

describe('a refusal the console does not know', () => {
  it('says the console’s own words, never the server’s sentence (AS15)', async () => {
    mocks.fetch.mockResolvedValue(respond(500, { error: 'Internal Server Error', code: 'something_new', message: 'server words' }));
    const result = await uploadAbandonClip(new File(['x'], 'a.wav'), '', 't-1', 'a-1');
    expect(!result.ok && result.refusal).toEqual({
      code: 'unknown', status: 500, uploadReason: null, message: 'The clip couldn’t be uploaded. Try again in a moment.',
    });
    expect(!result.ok && result.refusal.message).toBe(ABANDON_CLIP_UNKNOWN_REFUSAL_COPY);
  });
});

describe('the preview', () => {
  it('is our own API path, the id encoded', () => {
    expect(abandonClipAudioUrl(CLIP.id)).toBe(`/proxy/agency/abandon-clips/${CLIP.id}/audio`);
    expect(abandonClipAudioUrl('a/../b')).toBe('/proxy/agency/abandon-clips/a%2F..%2Fb/audio');
  });

  it('fetches the bytes with the console’s headers into a blob URL; a 404 reads as gone, anything else as failed', async () => {
    const created = vi.fn(() => 'blob:clip');
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: created }));
    mocks.fetch.mockResolvedValue(respond(200, {}));
    await expect(fetchAbandonClipBlobUrl(CLIP.id, 't-1', 'a-1')).resolves.toEqual({ status: 'ready', url: 'blob:clip' });
    expect(mocks.fetch.mock.calls[0]![1]).toEqual({ headers: { 'X-Tenant-Id': 't-1', 'X-Account-Id': 'a-1' } });
    mocks.fetch.mockResolvedValue(respond(404, {}));
    await expect(fetchAbandonClipBlobUrl(CLIP.id, 't-1', 'a-1')).resolves.toEqual({ status: 'unavailable', message: ABANDON_CLIP_GONE_COPY });
    mocks.fetch.mockResolvedValue(respond(502, {}));
    await expect(fetchAbandonClipBlobUrl(CLIP.id, 't-1', 'a-1')).resolves.toEqual({ status: 'unavailable', message: ABANDON_CLIP_FAILED_COPY });
  });

  it('the file input accepts the clip types', () => {
    expect(ABANDON_CLIP_ACCEPT).toBe('.wav,.mp3,.ogg');
  });
});
