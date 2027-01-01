// Where a GosSIP call's recording is (docs/gossip.md GS11), and which addresses are ours: the edge's
// bucket, our prefix in it, the day, the edge's call id. Pure; `gossip-recordings.ts` reads and deletes.
import type { AppConfig } from '../../config/index.js';
import { GOSSIP_CALL_ID } from './gossip-ids.js';

export interface GossipRecordingStore {
  bucket: string;
  region: string;
  /** Ends with `/`. */
  prefix: string;
}

/** Where the edge writes our recordings, or null when it records nothing for us. */
export function gossipRecordingStore(gossip: Partial<AppConfig['telephony']['gossip']> | undefined): GossipRecordingStore | null {
  if (!gossip?.recordingBucket || !gossip.recordingRegion) return null;
  return { bucket: gossip.recordingBucket, region: gossip.recordingRegion, prefix: gossip.recordingPrefix || `${gossip.consumer}/` };
}

const ADDRESS = /^https:\/\/([a-z0-9-]+)\.s3\.([a-z0-9-]+)\.amazonaws\.com\/([A-Za-z0-9._/-]+)$/;
/** What the edge names a file under the prefix: the day, then its call id. */
const DATED_CALL = /^\d{4}\/\d{2}\/\d{2}\/(call_[0-9A-Z]+)\.wav$/;

export interface StoredObject { bucket: string; region: string; key: string }

const addressOf = (o: StoredObject): string => `https://${o.bucket}.s3.${o.region}.amazonaws.com/${o.key}`;

/** The bucket, region and key an address names, or null when it is not one of S3's. */
export function readAddress(url: string): StoredObject | null {
  const m = ADDRESS.exec(url);
  return m ? { bucket: m[1]!, region: m[2]!, key: m[3]! } : null;
}

/** The edge's call id in a key of ours, or null when the key is not one. */
function callIdInKey(key: string, store: GossipRecordingStore): string | null {
  if (!key.startsWith(store.prefix)) return null;
  const id = DATED_CALL.exec(key.slice(store.prefix.length))?.[1];
  return id !== undefined && GOSSIP_CALL_ID.test(id) ? id : null;
}

/** Whether the address is a recording in our part of the bucket: nothing else is ever read. */
export function isGossipRecordingUrl(url: string, store: GossipRecordingStore): boolean {
  const o = readAddress(url);
  return o !== null && o.bucket === store.bucket && o.region === store.region && callIdInKey(o.key, store) !== null;
}

/**
 * The address of the file the edge names for `edgeCallId`, or null when it is not that call's file in
 * our part of the bucket: a wrong setting on one side, and never to be read or deleted.
 */
export function gossipRecordingUrl(
  object: StoredObject, edgeCallId: string, store: GossipRecordingStore,
): string | null {
  if (object.bucket !== store.bucket || object.region !== store.region) return null;
  return callIdInKey(object.key, store) === edgeCallId ? addressOf(object) : null;
}
