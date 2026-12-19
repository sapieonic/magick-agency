import { describe, it, expect, vi, afterEach } from 'vitest';

/*
 * The guard of docs/twilio.md TW14: a recording access may carry `urlAllowed`, a check of the
 * FIRST URL as a whole beyond its host (for a carrier whose recording host also answers its API,
 * so a forged `recording_url` cannot aim the credentialed GET at account data). Every path that
 * sends a first request applies it before anything is sent:
 *
 *  - `fetchWithAllowedRedirects` (hop 0), which both fetches below go through;
 *  - the playback proxy's fetch (`proxyCallRecording`), for every carrier: a VoiceLink call
 *    pinned to a tenant's credential is fetched too, no longer redirected to the carrier (CR12,
 *    superseded by docs/security.md SEC81);
 *  - the analysis fetch (`fetchRecordingBytes`; the runner hands it the access's check,
 *    `dialer-analysis-runner.test.ts`).
 *
 * A refusal is the host refusal's (`host_not_allowed`, permanent), with no request made. Redirect
 * hops are not asked: they never carry the credential and are held to the host lists.
 *
 * Twilio sets `urlAllowed` (`telephony/recording-access.ts`: only a recording of the call's own
 * account; bound by `test/unit/telephony/twilio/twilio-recording-access.test.ts`, end to end by
 * `twilio-call-e2e.test.ts` (l)). These run the guard itself on a resolver double, so each path
 * that sends a first request is held to it whatever carrier sets it.
 */
vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const { fetchWithAllowedRedirects, proxyCallRecording, RecordingHostRefusedError, recordingFetchErrorReason, recordingFirstUrlAllowed } = await import(
  '../../../src/utils/recording-proxy.js'
);
const { fetchRecordingBytes } = await import('../../../src/transcription/recording-fetcher.js');
const { TranscriptionError } = await import('../../../src/transcription/types.js');

const HOST = 'rec.carrier.test';
const GOOD = `https://${HOST}/Accounts/acct-1/Recordings/r-1.mp3`;
const FORGED = `https://${HOST}/Accounts/acct-1/Calls.json`;

/** The recording's own shape: this account's recording path, no query. */
const urlAllowed = (url: URL): boolean => /^\/Accounts\/acct-1\/Recordings\/[a-z0-9-]+\.mp3$/.test(url.pathname) && url.search === '';

const ok = () => ({ ok: true, status: 200, body: 'bytes', headers: { get: (k: string) => (k === 'content-type' ? 'audio/mpeg' : null) } });

function reply() {
  const sent: { code?: number; body?: unknown; headers: Record<string, string> } = { headers: {} };
  const r: any = {
    code(c: number) { sent.code = c; return r; },
    send(b: unknown) { sent.body = b; return r; },
    header(k: string, v: string) { sent.headers[k] = v; return r; },
    sent,
  };
  return r;
}

afterEach(() => vi.unstubAllGlobals());

describe('recordingFirstUrlAllowed', () => {
  it('needs the host on the list AND the URL passing the access`s check, when it has one', () => {
    expect(recordingFirstUrlAllowed(GOOD, { allowedHosts: [HOST] })).toBe(true);
    expect(recordingFirstUrlAllowed(FORGED, { allowedHosts: [HOST] })).toBe(true);
    expect(recordingFirstUrlAllowed(GOOD, { allowedHosts: [HOST], urlAllowed })).toBe(true);
    expect(recordingFirstUrlAllowed(FORGED, { allowedHosts: [HOST], urlAllowed })).toBe(false);
    expect(recordingFirstUrlAllowed(`${GOOD}?x=1`, { allowedHosts: [HOST], urlAllowed })).toBe(false);
    // The host check still comes first: a matching path on another host is refused.
    expect(recordingFirstUrlAllowed('https://other.test/Accounts/acct-1/Recordings/r-1.mp3', { allowedHosts: [HOST], urlAllowed })).toBe(false);
  });

  it('a check that throws refuses', () => {
    expect(recordingFirstUrlAllowed(GOOD, { allowedHosts: [HOST], urlAllowed: () => { throw new Error('boom'); } })).toBe(false);
  });
});

describe('fetchWithAllowedRedirects with urlAllowed', () => {
  it('refuses a first URL the check refuses, before any request, as a host refusal at hop 0', async () => {
    const fetchMock = vi.fn(async () => ok());
    vi.stubGlobal('fetch', fetchMock);
    const err = await fetchWithAllowedRedirects(FORGED, { headers: { Authorization: 'Basic x' } }, [HOST], { urlAllowed })
      .then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(RecordingHostRefusedError);
    expect((err as InstanceType<typeof RecordingHostRefusedError>).reason).toBe('url_not_allowed');
    expect((err as InstanceType<typeof RecordingHostRefusedError>).hop).toBe(0);
    expect((err as InstanceType<typeof RecordingHostRefusedError>).host).toBe(HOST);
    // Hosts only in the message, never the URL.
    expect((err as Error).message).not.toContain('Calls.json');
    expect(recordingFetchErrorReason(err)).toBe('host_not_allowed');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fetches a first URL the check allows, and does not ask it of a redirect hop', async () => {
    const check = vi.fn(urlAllowed);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ status: 302, headers: new Headers({ location: `https://${HOST}/signed/blob?sig=abc` }), body: null })
      .mockResolvedValueOnce(ok());
    vi.stubGlobal('fetch', fetchMock);
    const res = await fetchWithAllowedRedirects(GOOD, {}, [HOST], { urlAllowed: check });
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(check).toHaveBeenCalledTimes(1);
    expect(check.mock.calls[0]![0].href).toBe(GOOD);
  });
});

describe('proxyCallRecording with urlAllowed', () => {
  const call = (recording_url: string, telephony_credential_id: string | null = 'cred-1', provider = 'carrier-x') => ({
    id: 'c', recording_url, provider, telephony_credential_id, tenant_id: 't-1',
  });
  const resolver = (check: (url: URL) => boolean) => async () => ({
    allowedHosts: [HOST], headers: { Authorization: 'Basic secret' }, exactHosts: true, urlAllowed: check,
  });

  it('the fetch: a forged URL on the recording host is a 502, never fetched, the credential never sent', async () => {
    const fetchMock = vi.fn(async () => ok());
    vi.stubGlobal('fetch', fetchMock);
    const r = reply();
    await proxyCallRecording(call(FORGED), { headers: {} } as any, r, resolver(urlAllowed));
    expect(r.sent.code).toBe(502);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('the fetch: the recording`s own URL is fetched with the credential', async () => {
    const fetchMock = vi.fn(async () => ok());
    vi.stubGlobal('fetch', fetchMock);
    const r = reply();
    await proxyCallRecording(call(GOOD), { headers: {} } as any, r, resolver(urlAllowed));
    expect(r.sent.code).toBe(200);
    expect(fetchMock).toHaveBeenCalledWith(GOOD, expect.objectContaining({ headers: { Authorization: 'Basic secret' } }));
  });

  it('a VoiceLink call pinned to a tenant credential (once redirected, CR12) is held to the same check (SEC81)', async () => {
    const fetchMock = vi.fn(async () => ok());
    vi.stubGlobal('fetch', fetchMock);
    const r = reply();
    await proxyCallRecording(call(FORGED, 'cred-1', 'voicelink'), { headers: {} } as any, r, resolver(urlAllowed));
    expect(r.sent.code).toBe(502);
    expect(r.sent.headers['Location']).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();

    const allowed = reply();
    await proxyCallRecording(call(GOOD, 'cred-1', 'voicelink'), { headers: {} } as any, allowed, resolver(urlAllowed));
    expect(allowed.sent.code).toBe(200);
    expect(allowed.sent.headers['Location']).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[0] as unknown[])[0]).toBe(GOOD);
  });
});

describe('fetchRecordingBytes (analysis) with urlAllowed', () => {
  const OPTS = { maxBytes: 1000, timeoutMs: 5000, allowedHosts: [HOST], headers: { Authorization: 'Basic secret' } };

  it('a forged URL on the recording host is a permanent failure, with no request made', async () => {
    const fetchMock = vi.fn(async () => ok());
    vi.stubGlobal('fetch', fetchMock);
    const err = await fetchRecordingBytes(FORGED, { ...OPTS, urlAllowed }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(TranscriptionError);
    expect((err as InstanceType<typeof TranscriptionError>).retryable).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('the recording`s own URL is fetched', async () => {
    const body = new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1, 2, 3])); c.close(); } });
    const fetchMock = vi.fn(async () => new Response(body, { status: 200, headers: { 'content-type': 'audio/mpeg' } }));
    vi.stubGlobal('fetch', fetchMock);
    const got = await fetchRecordingBytes(GOOD, { ...OPTS, urlAllowed });
    expect(got.bytes.length).toBe(3);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
