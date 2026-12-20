import { describe, it, expect, vi, beforeEach } from 'vitest';

/*
 * `listObjectPages` (docs/security.md SEC103a): the retention purge's listing of `agency-ingest/`.
 * Pinned: it lists the prefix in the configured bucket, follows the continuation token page by page
 * until the listing is no longer truncated, and yields each object's key and last-modified time,
 * leaving out an entry with neither.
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

import { initS3Client, listObjectPages } from '../../../src/storage/s3.js';

type Sent = { name: string; input: Record<string, unknown> };

describe('listObjectPages (SEC103a)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    initS3Client({ audioBucket: 'media', region: 'ap-south-1', accessKeyId: 'AKIA', secretAccessKey: 'secret' });
  });

  it('follows the listing page by page and yields each key with its last-modified time', async () => {
    const t1 = new Date('2026-12-01T00:00:00Z');
    const t2 = new Date('2026-12-02T00:00:00Z');
    mocks.send.mockImplementation(async (c: Sent) => (c.input['ContinuationToken'] === undefined
      ? { IsTruncated: true, NextContinuationToken: 'next', Contents: [{ Key: 'agency-ingest/a', LastModified: t1 }, { Key: undefined }] }
      : { IsTruncated: false, Contents: [{ Key: 'agency-ingest/b', LastModified: t2 }] }));
    const pages = [];
    for await (const page of listObjectPages('agency-ingest/')) pages.push(page);
    expect(pages).toEqual([[{ key: 'agency-ingest/a', lastModified: t1 }], [{ key: 'agency-ingest/b', lastModified: t2 }]]);
    const sent = mocks.send.mock.calls.map(([c]) => c as Sent);
    expect(sent.map((c) => c.input)).toEqual([
      { Bucket: 'media', Prefix: 'agency-ingest/', ContinuationToken: undefined },
      { Bucket: 'media', Prefix: 'agency-ingest/', ContinuationToken: 'next' },
    ]);
    expect(sent.every((c) => c.name === 'ListObjectsV2')).toBe(true);
  });

  it('an empty prefix yields one empty page and stops', async () => {
    mocks.send.mockResolvedValue({ IsTruncated: false });
    const pages = [];
    for await (const page of listObjectPages('agency-ingest/')) pages.push(page);
    expect(pages).toEqual([[]]);
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });
});
