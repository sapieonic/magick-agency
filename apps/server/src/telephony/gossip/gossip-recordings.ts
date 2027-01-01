// A GosSIP call's recording (docs/gossip.md GS11): one WAV file in the edge's bucket, which Agency reads
// and deletes there and never copies. `agency_calls.recording_url` holds its plain address, which
// opens nothing by itself: each fetch signs it afresh, for a minute.
import { DeleteObjectCommand, GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createChildLogger } from '@magick-agency/observability';
import { staticAwsCredentials } from '../../storage/s3.js';
import { readAddress } from './gossip-recording-url.js';

const log = createChildLogger({ component: 'gossip-recordings' });

/** Long enough to start a download; one under way is not cut off when it ends. */
const SIGNED_FOR_SECONDS = 60;

type AwsConfig = Parameters<typeof staticAwsCredentials>[0];

const clients = new Map<string, S3Client>();

/** One client a region, with the server's own AWS identity (SEC125). */
function s3(region: string, aws: AwsConfig): S3Client {
  const key = `${region} ${aws?.accessKeyId ?? ''}`;
  let client = clients.get(key);
  if (!client) {
    client = new S3Client({ region, ...staticAwsCredentials(aws) });
    clients.set(key, client);
  }
  return client;
}

/** The stored address, signed for one short read. Whoever has the result can download the file: never log or store it. */
export async function signGossipRecordingUrl(url: string, aws: AwsConfig): Promise<string> {
  const o = readAddress(url);
  if (!o) throw new Error('not the address of a GosSIP recording');
  return getSignedUrl(s3(o.region, aws), new GetObjectCommand({ Bucket: o.bucket, Key: o.key }), { expiresIn: SIGNED_FOR_SECONDS });
}

/**
 * Delete the file. One already gone is done, as is one whose whole bucket is. The address was checked when it was stored, so it is
 * deleted where it is, whatever the settings say now.
 */
export async function deleteGossipRecording(url: string, aws: AwsConfig, signal?: AbortSignal): Promise<void> {
  const o = readAddress(url);
  if (!o) throw new Error('not the address of a GosSIP recording');
  const timeout = AbortSignal.timeout(20_000);
  try {
    await s3(o.region, aws).send(new DeleteObjectCommand({ Bucket: o.bucket, Key: o.key }),
      { abortSignal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  } catch (err) {
    if ((err as { name?: string } | null)?.name !== 'NoSuchBucket') throw err;
    log.warn({ bucket: o.bucket, region: o.region }, 'The bucket of a GosSIP recording to delete no longer exists, so neither does the recording');
  }
}
