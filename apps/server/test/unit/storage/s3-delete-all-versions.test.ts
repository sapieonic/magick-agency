import { describe, it, expect, vi, beforeEach } from 'vitest';

/*
 * `deleteAllVersions` (docs/security.md SEC117): an erased voicemail goes with every version the
 * bucket keeps, not only behind a delete marker. Pinned: each version and delete marker of exactly
 * that key is deleted by its VersionId (a longer key under the same prefix is not); the listing is
 * followed page by page with both markers; a bucket without versioning (`VersionId: 'null'`) still
 * deletes the object; a key with nothing listed deletes nothing; a page delete that reports an
 * error throws, so the erasure counts the file as not deleted. Mutation-checked: deleting without
 * VersionId, dropping the delete markers, or dropping the exact-key filter each reds a case.
 */
const mocks = vi.hoisted(() => ({ send: vi.fn() }));

vi.mock('@aws-sdk/client-s3', () => {
  const S3Client = vi.fn(function (this: { send: typeof mocks.send }) {
    this.send = mocks.send;
  });
  const cmd = (name: string) => vi.fn(function (this: { name: string; input: unknown }, input: unknown) {
    this.name = name;
    this.input = input;
  });
  return {
    S3Client,
    PutObjectCommand: cmd('PutObject'), DeleteObjectCommand: cmd('DeleteObject'), DeleteObjectsCommand: cmd('DeleteObjects'),
    ListObjectsV2Command: cmd('ListObjectsV2'), ListObjectVersionsCommand: cmd('ListObjectVersions'),
    GetObjectCommand: cmd('GetObject'), HeadObjectCommand: cmd('HeadObject'),
  };
});

import { deleteAllVersions, initS3Client } from '../../../src/storage/s3.js';

type Sent = { name: string; input: Record<string, unknown> };
const sent = (): Sent[] => mocks.send.mock.calls.map(([c]) => c as Sent);
const deletes = (): unknown[] => sent().filter((c) => c.name === 'DeleteObjects').map((c) => (c.input['Delete'] as { Objects: unknown[] }).Objects);

const KEY = 'inbound-voicemails/t1/a1/call-1.mp3';

describe('deleteAllVersions (SEC117)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    initS3Client({ audioBucket: 'media', region: 'ap-south-1', accessKeyId: 'AKIA', secretAccessKey: 'secret' });
  });

  it('deletes every version and delete marker of exactly the key, by VersionId', async () => {
    mocks.send.mockImplementation(async (c: Sent) => c.name === 'ListObjectVersions'
      ? {
        IsTruncated: false,
        Versions: [
          { Key: KEY, VersionId: 'v2', IsLatest: true },
          { Key: KEY, VersionId: 'v1', IsLatest: false },
          { Key: `${KEY}.bak`, VersionId: 'x1' },
        ],
        DeleteMarkers: [{ Key: KEY, VersionId: 'm1' }],
      }
      : {});
    await expect(deleteAllVersions(KEY)).resolves.toBe(3);
    const list = sent()[0]!;
    expect(list).toMatchObject({ name: 'ListObjectVersions', input: { Bucket: 'media', Prefix: KEY } });
    expect(deletes()).toEqual([[
      { Key: KEY, VersionId: 'v2' }, { Key: KEY, VersionId: 'v1' }, { Key: KEY, VersionId: 'm1' },
    ]]);
    expect(sent().find((c) => c.name === 'DeleteObjects')!.input['Bucket']).toBe('media');
  });

  it('follows the listing page by page with both markers', async () => {
    mocks.send.mockImplementation(async (c: Sent) => {
      if (c.name !== 'ListObjectVersions') return {};
      return c.input['KeyMarker'] === undefined
        ? { IsTruncated: true, NextKeyMarker: KEY, NextVersionIdMarker: 'v2', Versions: [{ Key: KEY, VersionId: 'v3' }, { Key: KEY, VersionId: 'v2' }] }
        : { IsTruncated: false, Versions: [{ Key: KEY, VersionId: 'v1' }] };
    });
    await expect(deleteAllVersions(KEY)).resolves.toBe(3);
    const lists = sent().filter((c) => c.name === 'ListObjectVersions');
    expect(lists).toHaveLength(2);
    expect(lists[1]!.input).toMatchObject({ KeyMarker: KEY, VersionIdMarker: 'v2' });
    expect(deletes()).toEqual([
      [{ Key: KEY, VersionId: 'v3' }, { Key: KEY, VersionId: 'v2' }],
      [{ Key: KEY, VersionId: 'v1' }],
    ]);
  });

  it('a bucket without versioning: the one version is "null", and the object is deleted', async () => {
    mocks.send.mockImplementation(async (c: Sent) => c.name === 'ListObjectVersions'
      ? { IsTruncated: false, Versions: [{ Key: KEY, VersionId: 'null' }] }
      : {});
    await expect(deleteAllVersions(KEY)).resolves.toBe(1);
    expect(deletes()).toEqual([[{ Key: KEY, VersionId: 'null' }]]);
  });

  it('a key with nothing listed deletes nothing', async () => {
    mocks.send.mockImplementation(async (c: Sent) => c.name === 'ListObjectVersions'
      ? { IsTruncated: false, Versions: [{ Key: `${KEY}.bak`, VersionId: 'x1' }] }
      : {});
    await expect(deleteAllVersions(KEY)).resolves.toBe(0);
    expect(deletes()).toEqual([]);
  });

  it('a version the bucket refuses to delete throws', async () => {
    mocks.send.mockImplementation(async (c: Sent) => c.name === 'ListObjectVersions'
      ? { IsTruncated: false, Versions: [{ Key: KEY, VersionId: 'v1' }] }
      : { Errors: [{ Key: KEY, VersionId: 'v1', Code: 'AccessDenied' }] });
    await expect(deleteAllVersions(KEY)).rejects.toThrow('Failed to delete 1 version(s)');
  });
});
