/**
 * `AgencyAbandonClipRepository`: the account's abandon clips, the recordings a campaign may name
 * in `abandon_announcement_id` (`docs/predictive.md` PR5, PR16; `GET|POST /proxy/agency/abandon-clips`).
 *
 * A clip is an ACTIVE audio announcement of the account (`announcements`, type `audio`) over one of
 * the account's `audio_files` rows, the shape the campaign guard (`abandonAnnouncementRejected`)
 * and the dial-time resolver (`agency/abandon-clip.ts`) read. The tables are `packages/db`'s
 * (`announcementRepository`, `audioFileRepository`); what is the agency's is the pair written as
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
import { isUniqueViolation } from '@magick-agency/db/pg-errors';
import type { AgencyAbandonClip } from '@magick-agency/contracts/api/agency/abandon-clips';

type Db = Pick<PoolClient, 'query'>;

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
      const file = await client.query<{ id: string }>(
        `INSERT INTO audio_files (
           tenant_id, account_id, name, slug, original_filename, content_type, size_bytes, s3_key,
           duration_seconds, pcm_audio_hash, pcm_sample_rate, pcm_channels
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 1)
         RETURNING id`,
        [
          input.tenant_id, input.account_id, input.name, input.slug, input.original_filename, input.content_type,
          input.size_bytes, input.s3_key, input.duration_seconds, input.pcm_audio_hash, input.pcm_sample_rate,
        ],
      );
      const { rows } = await client.query<ClipRow>(
        `INSERT INTO announcements (tenant_id, account_id, name, type, audio_file_id)
         VALUES ($1, $2, $3, 'audio', $4)
         RETURNING id, name, created_at, $5::numeric AS duration_seconds`,
        [input.tenant_id, input.account_id, input.name, file.rows[0]!.id, input.duration_seconds],
      );
      return { result: 'created', clip: toClip(rows[0]!) };
    } catch (err) {
      if (NAME_CONSTRAINTS.some((c) => isUniqueViolation(err, c))) return { result: 'name_taken' };
      throw err;
    }
  }

  /** One of the account's active clips as the list shows it, or null. */
  async findClip(tenantId: string, accountId: string, id: string, db: Db = getPool()): Promise<AgencyAbandonClip | null> {
    const { rows } = await db.query<ClipRow>(
      `SELECT ${CLIP_COLUMNS} ${CLIP_FROM}
        WHERE a.id = $3::uuid AND a.tenant_id = $1::uuid AND a.account_id = $2::uuid AND a.is_active AND a.type = 'audio'`,
      [tenantId, accountId, id],
    );
    return rows[0] ? toClip(rows[0]) : null;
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
