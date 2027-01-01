// Deletes the recordings whose call is gone from the edge's bucket (docs/gossip.md GS11): the list is
// `gossip_recording_deletions`, written in the transaction that took the call. Main process only.
import { createChildLogger } from '@magick-agency/observability';
import { setGossipRecordingDeletionWait, trackGossipRecording } from '@magick-agency/observability/metrics/voice';
import { gossipRecordingDeletionRepository } from '@magick-agency/db/repositories/gossip-recording-deletion.repository';
import type { AppConfig } from '../../config/index.js';
import { deleteGossipRecording } from './gossip-recordings.js';

const log = createChildLogger({ component: 'gossip-recordings' });

export const GOSSIP_RECORDING_SWEEP_INTERVAL_MS = 60_000;
const BATCH = 20;

const noteWait = async (): Promise<void> => setGossipRecordingDeletionWait(await gossipRecordingDeletionRepository.oldestWaitSeconds());

/**
 * One pass: every file that is due, a few at a time. A file that cannot be deleted stays on the list
 * and is tried again later, for as long as it takes. It ends early after a minute, or when a whole
 * batch fails (S3 is away or refuses us), and the next pass goes on. Resolves how many were deleted.
 */
export async function sweepGossipRecordings(aws: AppConfig['s3'], opts: { signal?: AbortSignal } = {}): Promise<number> {
  const stopAt = Date.now() + GOSSIP_RECORDING_SWEEP_INTERVAL_MS;
  let deleted = 0;
  let failed = 0;
  let lastError: unknown;
  await noteWait();
  while (!opts.signal?.aborted && Date.now() < stopAt) {
    // A failed one is no longer due, so each round reads on.
    const due = await gossipRecordingDeletionRepository.due(BATCH);
    const done = await Promise.all(due.map(async (url) => {
      try {
        await deleteGossipRecording(url, aws, opts.signal);
      } catch (err) {
        if (opts.signal?.aborted) return false; // Ours to stop, not a failure: due at the next start.
        failed += 1;
        lastError = err;
        await gossipRecordingDeletionRepository.failed(url);
        return false;
      }
      await gossipRecordingDeletionRepository.done(url);
      deleted += 1;
      trackGossipRecording('deleted');
      return true;
    }));
    if (due.length > 0) await noteWait();
    if (due.length < BATCH || !done.includes(true)) break;
  }
  if (failed > 0) log.warn({ err: lastError, failed }, 'Could not delete some GosSIP recordings, trying again later');
  if (deleted > 0) log.info({ deleted }, 'GosSIP recordings of calls that are gone deleted');
  return deleted;
}

/** Run the passes until the returned function is called, which resolves once one under way has ended. */
export function startGossipRecordingSweep(aws: AppConfig['s3'], intervalMs = GOSSIP_RECORDING_SWEEP_INTERVAL_MS): () => Promise<void> {
  const stopping = new AbortController();
  let running: Promise<void> | null = null;
  const pass = (): void => {
    if (running || stopping.signal.aborted) return;
    running = sweepGossipRecordings(aws, { signal: stopping.signal })
      .then(() => undefined, (err: unknown) => { log.warn({ err }, 'GosSIP recording sweep failed'); })
      .finally(() => { running = null; });
  };
  const timer = setInterval(pass, intervalMs);
  timer.unref();
  pass();
  return async () => {
    clearInterval(timer);
    stopping.abort();
    await running;
  };
}
