import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/** What agents can see AV6: the agent's recording fetcher, and the words for each refusal. */

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), createObjectURL: vi.fn(() => 'blob:made') }));
vi.stubGlobal('fetch', mocks.fetch);
vi.mock('firebase/auth', () => ({ getAuth: () => ({ currentUser: null, signOut: vi.fn() }) }));

import { fetchMyRecording, MY_RECORDING_COPY } from '../../api/myRecordings';

const response = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers({ 'content-type': status === 200 ? 'audio/mpeg' : 'application/json' }),
  json: async () => body,
  blob: async () => new Blob(['ID3'], { type: 'audio/mpeg' }),
}) as unknown as Response;

let original: typeof URL.createObjectURL | undefined;
beforeEach(() => {
  vi.clearAllMocks();
  original = URL.createObjectURL;
  URL.createObjectURL = mocks.createObjectURL as unknown as typeof URL.createObjectURL;
});
afterEach(() => { if (original) URL.createObjectURL = original; });

describe('fetchMyRecording', () => {
  it('asks the agent\'s own route for the call and makes a blob URL', async () => {
    mocks.fetch.mockResolvedValue(response(200, null));
    expect(await fetchMyRecording('soft_phone', 'call-1', 't1', 'a1')).toEqual({ status: 'ready', url: 'blob:made' });
    expect(mocks.fetch.mock.calls[0]![0]).toMatch(/\/proxy\/agency\/my-recordings\/soft_phone\/call-1$/);
  });

  it.each([
    [403, { code: 'recording_not_allowed' }, MY_RECORDING_COPY.notAllowed],
    [403, { code: 'capability_disabled' }, MY_RECORDING_COPY.recordingOff],
    [404, { code: 'call_purged' }, MY_RECORDING_COPY.gone],
    [404, { code: 'no_recording' }, MY_RECORDING_COPY.notRecorded],
    [404, { code: 'call_never_placed' }, MY_RECORDING_COPY.neverPlaced],
    [404, { code: 'recording_unavailable' }, MY_RECORDING_COPY.cannotPlayHere],
    [404, { code: 'call_not_found' }, MY_RECORDING_COPY.gone],
    // The recording proxy's own "no recording for this call" carries no code: not recorded.
    [404, { error: 'Not Found', message: 'No recording available for this call' }, MY_RECORDING_COPY.notRecorded],
    [500, null, MY_RECORDING_COPY.failed],
  ])('a %s answer says why in words', async (status, body, message) => {
    mocks.fetch.mockResolvedValue(response(status, body));
    expect(await fetchMyRecording('dialler', 'a-1', 't1', 'a1')).toEqual({ status: 'unavailable', message });
  });

  it('a network failure never throws', async () => {
    mocks.fetch.mockRejectedValue(new Error('offline'));
    expect(await fetchMyRecording('dialler', 'a-1', 't1', 'a1')).toEqual({ status: 'unavailable', message: MY_RECORDING_COPY.failed });
  });
});
