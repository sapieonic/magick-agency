import { S3Client } from '@aws-sdk/client-s3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRecordingAccessResolver, recordingAccessDepsFromConfig } from '../../../../src/telephony/recording-access.js';
import { gossipRecordingStore, gossipRecordingUrl, isGossipRecordingUrl } from '../../../../src/telephony/gossip/gossip-recording-url.js';
import { deleteGossipRecording, signGossipRecordingUrl } from '../../../../src/telephony/gossip/gossip-recordings.js';
import { fetchRecordingBytes } from '../../../../src/transcription/recording-fetcher.js';
import { fetchWithAllowedRedirects, RecordingHostRefusedError } from '../../../../src/utils/recording-proxy.js';

/** docs/gossip.md GS11: which files in the edge's bucket are ours, and how one is read. */
const CALL = 'call_01JZ8Q4W7N2M5K9T3V6X0Y1ABC';
const STORE = { bucket: 'edge-recordings', region: 'ap-south-1', prefix: 'agency/' };
const KEY = `agency/2027/01/01/${CALL}.wav`;
const URL_ = `https://edge-recordings.s3.ap-south-1.amazonaws.com/${KEY}`;
const AWS = { accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'not-a-real-secret' };

afterEach(() => { vi.unstubAllGlobals(); });

describe('where our recordings are', () => {
  it('the bucket set, with our consumer id as the prefix unless one is given', () => {
    const g = { consumer: 'agency', recordingBucket: 'edge-recordings', recordingRegion: 'ap-south-1', recordingPrefix: '' };
    expect(gossipRecordingStore(g)).toEqual(STORE);
    expect(gossipRecordingStore({ ...g, recordingPrefix: 'calls/agency/' })?.prefix).toBe('calls/agency/');
    expect(gossipRecordingStore({ ...g, recordingBucket: '' })).toBeNull();
    expect(gossipRecordingStore(undefined)).toBeNull();
  });

  it('the address of a call`s own file, and of nothing else', () => {
    const object = { bucket: STORE.bucket, region: STORE.region, key: KEY };
    expect(gossipRecordingUrl(object, CALL, STORE)).toBe(URL_);
    expect(isGossipRecordingUrl(URL_, STORE)).toBe(true);
    for (const wrong of [
      { ...object, bucket: 'another-bucket' }, { ...object, region: 'us-east-1' },
      { ...object, key: KEY.replace('agency/', 'another/') }, { ...object, key: `agency/${CALL}.wav` },
      { ...object, key: `agency/../other/2027/01/01/${CALL}.wav` }, { ...object, key: `agency/2027/01/01/${CALL}.wav?x=1` },
      { ...object, key: `agency/2027/01/01/../01/${CALL}.wav` }, { ...object, key: 'agency/' },
    ]) expect(gossipRecordingUrl(wrong, CALL, STORE), JSON.stringify(wrong)).toBeNull();
    // Another call's file, named in this call's callback.
    expect(gossipRecordingUrl(object, CALL.replace(/C$/, 'D'), STORE)).toBeNull();
  });
});

describe('reading one', () => {
  const access = () => createRecordingAccessResolver(recordingAccessDepsFromConfig({
    voicelinkRecording: { allowedHosts: [] }, plivoRecording: { redirectHosts: [] }, twilioRecording: { redirectHosts: [] },
    telephony: { twilio: { accountSid: '', authToken: '' }, gossip: { consumer: 'agency', recordingBucket: STORE.bucket, recordingRegion: STORE.region } },
    s3: AWS,
  }, () => { throw new Error('no credential is opened'); }))({ provider: 'gossip', telephony_credential_id: null, tenant_id: 't1' });

  it('is signed for a minute, for that one file', async () => {
    const signed = new URL(await signGossipRecordingUrl(URL_, AWS));
    expect(signed.origin + signed.pathname).toBe(URL_);
    expect(signed.searchParams.get('X-Amz-Expires')).toBe('60');
    expect(signed.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
    await expect(signGossipRecordingUrl('https://evil.example/x', AWS)).rejects.toThrow('not the address');
  });

  it('the analysis fetch sends the signed address, and no login header', async () => {
    const fetched = vi.fn(async (_url: string, _init?: RequestInit) => new Response(Buffer.from('RIFF'), { headers: { 'content-type': 'audio/wav' } }));
    vi.stubGlobal('fetch', fetched);
    const { allowedHosts, exactHosts, urlAllowed, signUrl } = await access();
    await expect(fetchRecordingBytes(URL_, { maxBytes: 100, timeoutMs: 1_000, allowedHosts, exactHosts, urlAllowed: urlAllowed!, signUrl: signUrl! }))
      .resolves.toMatchObject({ mimeType: 'audio/wav' });
    expect(fetched.mock.calls[0]![0]).toContain('X-Amz-Signature=');
    expect(new Headers(fetched.mock.calls[0]![1]?.headers).get('authorization')).toBeNull();
  });

  it('nothing is signed or sent for an address outside our part of the bucket, and no redirect is followed elsewhere', async () => {
    const a = await access();
    const signUrl = vi.fn(a.signUrl!);
    const fetched = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } }));
    vi.stubGlobal('fetch', fetched);
    const read = (url: string) => fetchWithAllowedRedirects(url, {}, a.allowedHosts, { exactHosts: a.exactHosts, urlAllowed: a.urlAllowed!, signUrl });
    for (const url of [URL_.replace('/agency/', '/another/'), URL_.replace('edge-recordings', 'other'), 'https://evil.example/a.wav']) {
      await expect(read(url), url).rejects.toBeInstanceOf(RecordingHostRefusedError);
    }
    expect(signUrl).not.toHaveBeenCalled();
    expect(fetched).not.toHaveBeenCalled();
    await expect(read(URL_)).rejects.toMatchObject({ reason: 'off_list', hop: 1 });
    expect(fetched).toHaveBeenCalledTimes(1);
  });
});

it('a file whose whole bucket is gone is done with; any other refusal is not', async () => {
  const send = vi.spyOn(S3Client.prototype, 'send');
  const url = 'https://old-recordings.s3.ap-south-1.amazonaws.com/agency/2027/01/01/call_01JZ8Q4W7N2M5K9T3V6X0Y1ABC.wav';
  send.mockRejectedValueOnce(Object.assign(new Error('gone'), { name: 'NoSuchBucket' }) as never);
  await expect(deleteGossipRecording(url, undefined)).resolves.toBeUndefined();
  send.mockRejectedValueOnce(Object.assign(new Error('no'), { name: 'AccessDenied' }) as never);
  await expect(deleteGossipRecording(url, undefined)).rejects.toThrow('no');
  send.mockRestore();
});
