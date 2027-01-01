import { getPool } from '../connection.js';

/** A failed deletion waits twice as long each time, up to an hour; it is never given up. */
const RETRY_FIRST_SECONDS = 60;
const RETRY_MAX_SECONDS = 3_600;

/**
 * The recordings to delete from GosSIP's bucket (0129, docs/gossip.md GS11). The triggers on
 * `agency_calls` add a call's recording when the call goes; `claimOrphan` adds one that arrives for
 * a call that may not keep it.
 */
export class GossipRecordingDeletionRepository {
  /**
   * After an arrived recording was offered to its call: list it for deletion unless that call now
   * has it and may. True when it was listed (the call is deleted or erased, or did not ask for a
   * recording). One statement, run after the write: a call deleted in between either had the
   * address, and its trigger listed it, or never did, and this does.
   */
  async claimOrphan(callId: string, recordingUrl: string): Promise<boolean> {
    const { rowCount } = await getPool().query(
      `INSERT INTO gossip_recording_deletions (recording_url)
       SELECT $2::text
        WHERE NOT EXISTS (
          SELECT 1 FROM agency_calls
           WHERE id = $1::uuid AND recording_url = $2 AND recording_requested
             AND analysis_status IS DISTINCT FROM 'deleted')
       ON CONFLICT (recording_url) DO NOTHING`, [callId, recordingUrl]);
    return (rowCount ?? 0) > 0;
  }

  /** The next files to delete: those never tried first, so files that cannot be deleted hold up no new one. */
  async due(limit: number): Promise<string[]> {
    const { rows } = await getPool().query<{ recording_url: string }>(
      `SELECT recording_url FROM gossip_recording_deletions
        WHERE next_attempt_at <= now() ORDER BY (attempts > 0), next_attempt_at LIMIT $1`, [limit]);
    return rows.map((r) => r.recording_url);
  }

  /** The file is gone. */
  async done(recordingUrl: string): Promise<void> {
    await getPool().query('DELETE FROM gossip_recording_deletions WHERE recording_url = $1', [recordingUrl]);
  }

  /** The file could not be deleted: try again later. */
  async failed(recordingUrl: string): Promise<void> {
    await getPool().query(
      `UPDATE gossip_recording_deletions
          SET attempts = attempts + 1,
              next_attempt_at = now() + make_interval(secs => LEAST($3::int, $2::int * power(2, LEAST(attempts, 10))))
        WHERE recording_url = $1`, [recordingUrl, RETRY_FIRST_SECONDS, RETRY_MAX_SECONDS]);
  }

  /** How long the oldest file has waited to be deleted, in seconds; 0 when none waits. */
  async oldestWaitSeconds(): Promise<number> {
    const { rows } = await getPool().query<{ s: number }>(
      `SELECT COALESCE(EXTRACT(EPOCH FROM now() - min(requested_at)), 0)::float8 AS s FROM gossip_recording_deletions`);
    return rows[0]?.s ?? 0;
  }
}

export const gossipRecordingDeletionRepository = new GossipRecordingDeletionRepository();
