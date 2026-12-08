/**
 * `AgencyAbandonClipRepository`: the account's abandon clips, the recordings a campaign may name
 * in `abandon_announcement_id` (`docs/predictive.md` PR5, PR16; `GET|POST /proxy/agency/abandon-clips`).
 *
 * A clip is an ACTIVE audio announcement of the account (`announcements`, type `audio`) over one of
 * the account's `audio_files` rows, the shape the campaign guard (`abandonAnnouncementRejected`)
 * and the dial-time resolver (`agency/abandon-clip.ts`) read. The tables are `packages/db`'s
 * (`announcementRepository`, `audioFileRepository`, whose `create`s write them in the caller's
 * transaction); what is the agency's is the pair written as
 * one, and the list and the preview read with the file's length and location.
 *
 * ── The write ───────────────────────────────────────────────────────────────────
 * The file row and the announcement in one transaction, so no announcement names a file that is
 * not there and no file is left that the upload's caller was told was refused. Two names must be
 * free: the file's (`audio_files_tenant_account_name_key`, every recording of the account, the
 * inbound route editor's included) and the announcement's among the account's active ones
 * (`idx_announcements_tenant_name_active`). Either taken is `name_taken`, nothing written.
 *
 * ── Scope ───────────────────────────────────────────────────────────────────────
 * Every read is tenant AND account scoped on the announcement and on its file. Another account's
 * id is as unknown as one that does not exist. Ids are bound as parameters; callers validate them
 * at the edge (`22P02`).
 */
import type { PoolClient } from 'pg';
import { getPool } from '@magick-agency/db';
import { announcementRepository } from '@magick-agency/db/repositories/announcement.repository';
import { audioFileRepository } from '@magick-agency/db/repositories/audio-file.repository';
import { isUniqueViolation } from '@magick-agency/db/pg-errors';
import type { AgencyAbandonClip } from '@magick-agency/contracts/api/agency/abandon-clips';

/** The unique names a new clip may collide with. */
const NAME_CONSTRAINTS = ['audio_files_tenant_account_name_key', 'idx_announcements_tenant_name_active'] as const;

interface ClipRow {
  id: string;
  name: string;
  duration_seconds: string | number | null;
  created_at: Date;
}

function toClip(row: ClipRow): AgencyAbandonClip {
  return {
    id: row.id,
    name: row.name,
    // NUMERIC(10,2) arrives as a string.
    duration_seconds: row.duration_seconds === null ? null : Number(row.duration_seconds),
    created_at: row.created_at.toISOString(),
  };
}

const CLIP_COLUMNS = 'a.id, a.name, a.created_at, f.duration_seconds';

/** The announcement joined to its file, both of the same tenant and account. */
const CLIP_FROM = `
  FROM announcements a
  JOIN audio_files f ON f.id = a.audio_file_id AND f.tenant_id = a.tenant_id AND f.account_id = a.account_id`;

/** A clip to record: the stored recording's facts and the name the clip is known by. */
export interface AbandonClipInput {
  tenant_id: string;
  account_id: string;
  name: string;
  slug: string;
  original_filename: string;
  content_type: string;
  size_bytes: number;
  s3_key: string;
  duration_seconds: number;
  pcm_audio_hash: string;
  pcm_sample_rate: number;
}

/** Where a clip's bytes are, for the preview stream. */
export interface AbandonClipAudioRow {
  clip_id: string;
  s3_key: string;
  content_type: string;
}

export class AgencyAbandonClipRepository {
  /** The account's active audio announcements, newest first, at most `limit`. */
  async listForAccount(tenantId: string, accountId: string, limit: number): Promise<AgencyAbandonClip[]> {
    const { rows } = await getPool().query<ClipRow>(
      `SELECT ${CLIP_COLUMNS} ${CLIP_FROM}
        WHERE a.tenant_id = $1::uuid AND a.account_id = $2::uuid AND a.is_active AND a.type = 'audio'
        ORDER BY a.created_at DESC, a.id DESC
        LIMIT $3`,
      [tenantId, accountId, limit],
    );
    return rows.map(toClip);
  }

  /**
   * Record a stored recording as a clip, in the caller's transaction: its file row, then its
   * announcement. `name_taken` when the account already has a recording or an active clip of that
   * name (the transaction is then the caller's to roll back: nothing it wrote may stand).
   */
  async create(client: PoolClient, input: AbandonClipInput): Promise<{ result: 'created'; clip: AgencyAbandonClip } | { result: 'name_taken' }> {
    try {
      // The shared repositories' writes, joined to the caller's transaction: one shape of each row.
      const file = await audioFileRepository.create({ ...input, pcm_channels: 1 }, client);
      const announcement = await announcementRepository.create({
        tenant_id: input.tenant_id, account_id: input.account_id, name: input.name, type: 'audio', audio_file_id: file.id,
      }, client);
      return {
        result: 'created',
        clip: toClip({
          id: announcement.id, name: announcement.name, created_at: announcement.created_at, duration_seconds: input.duration_seconds,
        }),
      };
    } catch (err) {
      if (NAME_CONSTRAINTS.some((c) => isUniqueViolation(err, c))) return { result: 'name_taken' };
      throw err;
    }
  }

  /** Where one of the account's active clips is stored, or null. */
  async findAudio(tenantId: string, accountId: string, id: string): Promise<AbandonClipAudioRow | null> {
    const { rows } = await getPool().query<AbandonClipAudioRow>(
      `SELECT a.id AS clip_id, f.s3_key, f.content_type ${CLIP_FROM}
        WHERE a.id = $3::uuid AND a.tenant_id = $1::uuid AND a.account_id = $2::uuid AND a.is_active AND a.type = 'audio'`,
      [tenantId, accountId, id],
    );
    return rows[0] ?? null;
  }
}

export const agencyAbandonClipRepository = new AgencyAbandonClipRepository();
