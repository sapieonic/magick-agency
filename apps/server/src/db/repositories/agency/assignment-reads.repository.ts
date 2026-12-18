/**
 * Contact assignment reads: the supervisor's progress per agent and the agent's own contacts
 * (list and summary). Every bucket, due and retry answer is built from `assignment-sql.ts`,
 * the one definition, so the agent's numbers and the supervisor's agree.
 *
 * "Due now" everywhere here: open (`pending`, not DNC) and `next_attempt_at <= now()`.
 *
 * Plans: the agent reads probe `idx_agency_contacts_assignee` (campaign, owner, ...); the
 * progress read is one grouped pass over the campaign's contacts plus one grouped join of
 * its attempts to their owners (`last_activity_at`): a supervisor screen, not a hot path.
 */
import { getPool } from '@magick-agency/db';
import { configuredHeroNames } from '@magick-agency/domain/context-hero';
import { maskFactPhone } from '@magick-agency/domain/fact-phone';
import { factTypeOf } from '@magick-agency/domain/fact-tiles';
import { keysetAtSql, type AgencyKeysetPosition } from '@magick-agency/domain/keyset-cursor';
import type { AgencyKeysetPage } from '@magick-agency/contracts/agency';
import {
  AGENCY_MY_CONTACT_BUCKETS,
  type AgencyAgentRetryBlock,
  type AgencyContactBucketCounts,
  type AgencyMyContact,
  type AgencyMyContactBucket,
} from '@magick-agency/contracts/api/agency/assignment';
import type { AgencyCampaignRecord } from '../../models/agency.model.js';
import type { PhoneFilter } from '../../../agency/spine-filters.js';
import { phoneDisplayOf } from '../../../agency/station-tiles.js';
import {
  agentRetryAvailableAtSql,
  agentRetryBlockSql,
  agentRetrySettingsOf,
  bindAgentRetrySettings,
  callbackCodes,
  contactBucketSql,
  openContactSql,
  presentSessionSql,
} from './assignment-sql.js';
import { iso } from './projections.js';
import { params, phoneCondition, toKeysetPage } from './query-builders.js';

export function emptyBucketCounts(): AgencyContactBucketCounts {
  return Object.fromEntries(AGENCY_MY_CONTACT_BUCKETS.map((b) => [b, 0])) as AgencyContactBucketCounts;
}

/**
 * The campaign's configured hero columns, in order, minus hidden ones (`configuredHeroNames`,
 * the hero rule's first stage in `@magick-agency/domain/context-hero`, read without a row). The
 * own-contacts list matches them to each row in SQL, by exact key, and neither guesses nor caps.
 */
export function heroColumns(campaign: Pick<AgencyCampaignRecord, 'context_display'>): string[] {
  return configuredHeroNames(campaign.context_display);
}

/**
 * A row's hero values as the agent may see them (AS19 S3(d)): on a campaign that hides customers'
 * numbers (`phone_display: 'masked'`, AS9), a column `context_display.types` reads as a phone
 * number (matched ignoring case, `factTypeOf`) is masked by the domain's one phone rule
 * (`maskFactPhone`: `98••• ••210`), here on the server, so every client and every older build shows
 * it masked. Every other value, and every value on a `full` campaign, as stored. The list's `q`
 * search still reads the stored value in SQL.
 */
export function ownContactHero(
  hero: ReadonlyArray<{ name: string; value: string }>,
  campaign: Pick<AgencyCampaignRecord, 'context_display' | 'phone_display'>,
): Array<{ name: string; value: string }> {
  if (phoneDisplayOf(campaign.phone_display) !== 'masked') return [...hero];
  const types = campaign.context_display?.types;
  return hero.map((h) => (factTypeOf(h.name, types) === 'phone' ? { name: h.name, value: maskFactPhone(h.value) } : h));
}

/** One owner's (or the pool's) contacts, folded. */
export interface OwnerTally {
  total: number;
  counts: AgencyContactBucketCounts;
  attempted: number;
  due_now: number;
}

export interface ProgressRaw {
  /** Keyed by owner user id; the pool is `null`'s entry, under `pool`. */
  owners: Map<string, OwnerTally>;
  pool: OwnerTally;
  /**
   * Per agent: whether a session is present on the campaign (`presentSessionSql`, the rule the
   * callback fallback reads: a closed station's `offline` row is not present), and when last seen.
   */
  sessions: Map<string, { live: boolean; last_seen_at: Date | null }>;
  /** Per agent: the latest attempt on one of their contacts. */
  lastActivity: Map<string, Date>;
}

export interface MyContactsTally {
  own: OwnerTally & { eligible: number; next_open_at: Date | null };
  /**
   * The contacts nobody owns: their open count in strict mode (`unassigned_open`; null
   * otherwise), and in pool mode the earliest `next_attempt_at` among the campaign's open
   * contacts, for `poolModeQueueState` (null otherwise: strict and preferred read the queue
   * from the pacing probe, `readAgentQueueState`).
   */
  pool: { open: number | null; next_open_at: Date | null };
}

interface MyContactRaw {
  id: string;
  campaign_id: string;
  phone_e164: string;
  bucket: AgencyMyContactBucket;
  state: AgencyMyContact['state'];
  attempt_count: number;
  last_outcome: string | null;
  last_disposition: string | null;
  next_attempt_at: Date;
  last_attempt_at: Date | null;
  /** The latest attempt was this agent's (AV5); absent on a row read by another statement. */
  last_by_me?: boolean;
  hero: Array<{ name: string; value: string }>;
  retry_blocked: AgencyAgentRetryBlock | null;
  agent_retry_rounds_used: number;
  retry_available_at: Date | null;
  override_disposition: string | null;
  override_extra_attempts: number;
  override_retry_delay: boolean;
  override_calling_hours: boolean;
  override_granted_at: Date | null;
  cursor_at: string;
}

/**
 * Whether an agent is away for `due_while_absent`: no present session, and last seen longer than
 * `absentAfterMinutes` ago (or never). The progress read's rule and the insights allocation's.
 */
export function agentAbsent(
  session: { live: boolean; last_seen_at: Date | null } | undefined,
  nowMs: number,
  absentAfterMinutes: number,
): boolean {
  const lastSeen = session?.last_seen_at ?? null;
  return !(session?.live ?? false)
    && (lastSeen === null || nowMs - new Date(lastSeen).getTime() > absentAfterMinutes * 60_000);
}

function emptyTally(): OwnerTally {
  return { total: 0, counts: emptyBucketCounts(), attempted: 0, due_now: 0 };
}

export class AgencyAssignmentReadRepository {
  /** Counts per owner and bucket, sessions, and last activity for one campaign. */
  async progress(campaign: Pick<AgencyCampaignRecord, 'id' | 'disposition_catalog'>): Promise<ProgressRaw> {
    const pool = getPool();
    const bind = params();
    const id = bind.add(campaign.id);
    const codes = bind.add(callbackCodes(campaign.disposition_catalog));
    const bucket = contactBucketSql('c', codes);
    const [counts, sessions, activity] = await Promise.all([
      pool.query<{ uid: string | null; bucket: AgencyMyContactBucket; n: number; attempted: number; due: number }>(
        `SELECT c.assigned_user_id::text AS uid, ${bucket} AS bucket, count(*)::int AS n,
                (count(*) FILTER (WHERE c.attempt_count > 0))::int AS attempted,
                (count(*) FILTER (WHERE ${openContactSql('c')} AND c.next_attempt_at <= now()))::int AS due
           FROM agency_contacts c
          WHERE c.campaign_id = ${id}::uuid
          GROUP BY 1, 2`,
        bind.values,
      ),
      this.presence(campaign.id),
      pool.query<{ uid: string; last: Date }>(
        `SELECT c.assigned_user_id::text AS uid, max(a.created_at) AS last
           FROM agency_contacts c JOIN agency_call_attempts a ON a.contact_id = c.id
          WHERE c.campaign_id = $1::uuid AND c.assigned_user_id IS NOT NULL
          GROUP BY 1`,
        [campaign.id],
      ),
    ]);
    const owners = new Map<string, OwnerTally>();
    const poolTally = emptyTally();
    for (const r of counts.rows) {
      let t = poolTally;
      if (r.uid !== null) {
        t = owners.get(r.uid) ?? emptyTally();
        owners.set(r.uid, t);
      }
      t.total += r.n;
      t.counts[r.bucket] += r.n;
      t.attempted += r.attempted;
      t.due_now += r.due;
    }
    return {
      owners,
      pool: poolTally,
      sessions,
      lastActivity: new Map(activity.rows.map((r) => [r.uid, r.last])),
    };
  }

  /**
   * Per agent with a session on the campaign: whether one is present (`presentSessionSql`) and
   * when last seen. The progress read's `live` / `last_seen_at`, and the insights allocation's.
   */
  async presence(campaignId: string): Promise<ProgressRaw['sessions']> {
    const { rows } = await getPool().query<{ uid: string; live: boolean; last_seen_at: Date | null }>(
      `SELECT s.agent_user_id::text AS uid, bool_or(${presentSessionSql('s')}) AS live,
              max(GREATEST(s.last_heartbeat, COALESCE(s.left_at, s.last_heartbeat))) AS last_seen_at
         FROM agency_agent_sessions s
        WHERE s.campaign_id = $1::uuid
        GROUP BY 1`,
      [campaignId],
    );
    return new Map(rows.map((r) => [r.uid, { live: r.live, last_seen_at: r.last_seen_at }]));
  }

  /**
   * The agent's own counts on a campaign and what the summary needs of the rest: strict → the
   * pool's open count (it blocks completion); pool mode → the whole campaign's earliest open
   * contact (the owner is ignored there); preferred → nothing (its queue is the pacing probe's).
   */
  async myTally(campaign: AgencyCampaignRecord, userId: string): Promise<MyContactsTally> {
    const pool = getPool();
    const bind = params();
    const id = bind.add(campaign.id);
    const user = bind.add(userId);
    const settings = bindAgentRetrySettings(bind, agentRetrySettingsOf(campaign));
    const block = agentRetryBlockSql('c', settings);
    const own = await pool.query<{ bucket: AgencyMyContactBucket; n: number; attempted: number; due: number; eligible: number; next_open_at: Date | null }>(
      `SELECT b.bucket, count(*)::int AS n,
              (count(*) FILTER (WHERE b.attempt_count > 0))::int AS attempted,
              (count(*) FILTER (WHERE b.bucket IN ('pending', 'callback', 'not_reached') AND b.next_attempt_at <= now()))::int AS due,
              (count(*) FILTER (WHERE b.blocked IS NULL))::int AS eligible,
              min(b.next_attempt_at) FILTER (WHERE b.bucket IN ('pending', 'callback', 'not_reached')) AS next_open_at
         FROM (SELECT c.attempt_count, c.next_attempt_at, ${contactBucketSql('c', settings.callbackCodes)} AS bucket, ${block} AS blocked
                 FROM agency_contacts c
                WHERE c.campaign_id = ${id}::uuid AND c.assigned_user_id = ${user}::uuid) b
        GROUP BY b.bucket`,
      bind.values,
    );
    const tally: MyContactsTally['own'] = { ...emptyTally(), eligible: 0, next_open_at: null };
    for (const r of own.rows) {
      tally.total += r.n;
      tally.counts[r.bucket] += r.n;
      tally.attempted += r.attempted;
      tally.due_now += r.due;
      tally.eligible += r.eligible;
      if (r.next_open_at && (!tally.next_open_at || r.next_open_at < tally.next_open_at)) tally.next_open_at = r.next_open_at;
    }

    const mode = campaign.assignment_mode;
    if (mode !== 'strict' && mode !== 'pool') return { own: tally, pool: { open: null, next_open_at: null } };
    // Strict: the pool's open count (unassigned_open). Pool mode: the campaign's earliest open.
    const { rows } = await pool.query<{ open: number | null; next_open_at: Date | null }>(
      mode === 'strict'
        ? `SELECT count(*)::int AS open, NULL::timestamptz AS next_open_at
             FROM agency_contacts c
            WHERE c.campaign_id = $1::uuid AND c.assigned_user_id IS NULL
              AND ${openContactSql('c')}`
        : `SELECT NULL::int AS open, min(c.next_attempt_at) AS next_open_at
             FROM agency_contacts c
            WHERE c.campaign_id = $1::uuid
              AND ${openContactSql('c')}`,
      [campaign.id],
    );
    return { own: tally, pool: { open: rows[0]!.open, next_open_at: rows[0]!.next_open_at } };
  }

  /**
   * One page of the agent's own contacts, in due order (`next_attempt_at`, then id), keyset
   * paged. `bucket`, `phone` and `q` (text in a hero column, case-insensitive, matched on the
   * stored value) narrow it. A phone-typed hero value is masked when the campaign hides numbers
   * ({@link ownContactHero}).
   */
  async myContacts(input: {
    campaign: AgencyCampaignRecord;
    userId: string;
    buckets?: AgencyMyContactBucket[];
    phone?: PhoneFilter;
    q?: string;
    /** AV8: the contacts whose latest outcome is one of these codes (the route keeps it to the campaign's allowed ones). */
    lastDispositions?: string[];
    /**
     * AV14: the hero columns `q` searches, when the agent may not see them all (the name alone under
     * "Name only", no phone column on a campaign that masks numbers). Absent: every hero column.
     */
    qColumns?: readonly string[];
    after?: AgencyKeysetPosition;
    limit: number;
  }): Promise<AgencyKeysetPage<AgencyMyContact>> {
    const { campaign } = input;
    const bind = params();
    const settings = bindAgentRetrySettings(bind, agentRetrySettingsOf(campaign));
    // The row's latest attempt, read once per row of the page (the lateral `la` below) for the
    // list, the retry block and the cooldown's end.
    const lastAttemptAt = 'la.at';
    const block = agentRetryBlockSql('c', settings, lastAttemptAt);
    const hero = bind.add(heroColumns(campaign));
    const bucket = contactBucketSql('c', settings.callbackCodes);
    // THE OWNER PREDICATE: the caller's contacts on this campaign, never anyone else's.
    const conditions = [
      `c.campaign_id = ${bind.add(campaign.id)}::uuid`,
      `c.assigned_user_id = ${bind.add(input.userId)}::uuid`,
    ];
    if (input.buckets?.length) conditions.push(`${bucket} = ANY(${bind.add(input.buckets)}::text[])`);
    if (input.phone) conditions.push(phoneCondition(input.phone, 'c', bind));
    if (input.lastDispositions?.length) {
      conditions.push(`c.last_disposition = ANY(${bind.add(input.lastDispositions)}::varchar[])`);
    }
    if (input.q) {
      const searched = input.qColumns ? bind.add([...input.qColumns]) : hero;
      conditions.push(`EXISTS (SELECT 1 FROM unnest(${searched}::text[]) AS hq(name)
                        WHERE strpos(lower(c.context ->> hq.name), lower(${bind.add(input.q)}::text)) > 0)`);
    }
    if (input.after) {
      conditions.push(`(c.next_attempt_at, c.id) > (${bind.add(input.after.at)}::timestamptz, ${bind.add(input.after.id)}::uuid)`);
    }
    const { rows } = await getPool().query<MyContactRaw>(
      `SELECT c.id, c.campaign_id, c.phone_e164, ${bucket} AS bucket, c.state, c.attempt_count,
              c.last_outcome, c.last_disposition, c.next_attempt_at,
              ${lastAttemptAt} AS last_attempt_at,
              (ld.by_user IS NOT NULL AND ld.by_user = ${bind.add(input.userId)}::uuid
                 AND ld.code IS NOT DISTINCT FROM c.last_disposition) AS last_by_me,
              (SELECT COALESCE(json_agg(json_build_object('name', h.name, 'value', c.context ->> h.name) ORDER BY h.ord), '[]'::json)
                 FROM unnest(${hero}::text[]) WITH ORDINALITY AS h(name, ord)
                WHERE NULLIF(btrim(c.context ->> h.name), '') IS NOT NULL) AS hero,
              ${block} AS retry_blocked, c.agent_retry_rounds_used,
              ${agentRetryAvailableAtSql('c', settings.cooldownMinutes, lastAttemptAt)} AS retry_available_at,
              c.override_disposition, c.override_extra_attempts, c.override_retry_delay,
              c.override_calling_hours, c.override_granted_at,
              ${keysetAtSql('c.next_attempt_at')} AS cursor_at
         FROM (SELECT c.* FROM agency_contacts c
                WHERE ${conditions.join(' AND ')}
                ORDER BY c.next_attempt_at ASC, c.id ASC
                LIMIT ${bind.add(input.limit + 1)}) c
         LEFT JOIN LATERAL (
           -- The latest attempt (the retry block's and the list's "last called").
           SELECT a.created_at AS at
             FROM agency_call_attempts a
            WHERE a.contact_id = c.id
            ORDER BY a.created_at DESC
            LIMIT 1
         ) la ON true
         LEFT JOIN LATERAL (
           -- AV5: who took the call whose outcome is the contact's latest: the latest outcome
           -- written on any of its calls (dialler, soft phone, inbound), and the agent on that
           -- call. last_by_me holds only when that code is still last_disposition; an
           -- outcome whose call is not found is nobody's (fail closed).
           SELECT x.by_user, x.code
             FROM (
               SELECT a.dispositioned_at AS at, s.agent_user_id AS by_user, a.disposition_code AS code
                 FROM agency_call_attempts a
                 LEFT JOIN agency_agent_sessions s ON s.id = a.reserved_agent_id
                WHERE a.contact_id = c.id AND a.disposition_code IS NOT NULL
               UNION ALL
               SELECT m.dispositioned_at, m.agent_user_id, m.disposition_code
                 FROM agency_manual_calls m
                WHERE m.contact_id = c.id AND m.disposition_code IS NOT NULL
               UNION ALL
               -- By the caller's number first (an index), then the matched contact.
               SELECT i.dispositioned_at, si.agent_user_id, i.disposition_code
                 FROM agency_inbound_calls i
                 LEFT JOIN agency_agent_sessions si ON si.id = i.session_id
                WHERE i.tenant_id = c.tenant_id AND i.account_id = c.account_id AND i.from_e164 = c.phone_e164
                  AND i.matched_contact_id = c.id AND i.disposition_code IS NOT NULL
             ) x
            ORDER BY x.at DESC NULLS LAST
            LIMIT 1
         ) ld ON true
        ORDER BY c.next_attempt_at ASC, c.id ASC`,
      bind.values,
    );
    return toKeysetPage(rows, input.limit, (r) => projectMyContact({ ...r, hero: ownContactHero(r.hero, campaign) }));
  }

  /**
   * AV8: how many of the agent's contacts on the campaign have each of `codes` as their latest
   * outcome (`last_disposition`), under the same owner predicate as {@link myContacts}. A code no
   * contact has is absent from the map.
   */
  async myOutcomeCounts(campaign: Pick<AgencyCampaignRecord, 'id'>, userId: string, codes: readonly string[]): Promise<Map<string, number>> {
    if (codes.length === 0) return new Map();
    const { rows } = await getPool().query<{ code: string; n: number }>(
      `SELECT c.last_disposition AS code, count(*)::int AS n
         FROM agency_contacts c
        WHERE c.campaign_id = $1::uuid AND c.assigned_user_id = $2::uuid
          AND c.last_disposition = ANY($3::varchar[])
        GROUP BY c.last_disposition`,
      [campaign.id, userId, [...codes]],
    );
    return new Map(rows.map((r) => [r.code, r.n]));
  }
}

/**
 * Whether a contact's outcome override still grants something. The grant's code
 * (`override_disposition`) is never cleared when it is spent: the dial decrements
 * `override_extra_attempts` and resets `override_retry_delay` / `override_calling_hours` once
 * used, so a grant with all three spent is over.
 */
export function isOverrideUnspent<R extends {
  override_disposition: string | null;
  override_extra_attempts: number;
  override_retry_delay: boolean;
  override_calling_hours: boolean;
}>(r: R): r is R & { override_disposition: string } {
  return r.override_disposition !== null
    && (r.override_extra_attempts > 0 || r.override_retry_delay || r.override_calling_hours);
}

export function projectMyContact(r: MyContactRaw): AgencyMyContact {
  const overrideUnspent = isOverrideUnspent(r);
  return {
    id: r.id,
    campaign_id: r.campaign_id,
    phone_e164: r.phone_e164,
    bucket: r.bucket,
    state: r.state,
    attempt_count: r.attempt_count,
    last_outcome: r.last_outcome,
    last_disposition: r.last_disposition,
    next_attempt_at: iso(r.next_attempt_at)!,
    last_attempt_at: iso(r.last_attempt_at),
    ...(r.last_by_me !== undefined ? { last_by_me: r.last_by_me } : {}),
    hero: r.hero,
    retry: {
      eligible: r.retry_blocked === null,
      blocked: r.retry_blocked,
      rounds_used: r.agent_retry_rounds_used,
      available_at: r.retry_blocked === 'cooldown' ? iso(r.retry_available_at) : null,
    },
    override: overrideUnspent
      ? {
          disposition: r.override_disposition!,
          extra_attempts: r.override_extra_attempts,
          retry_delay: r.override_retry_delay,
          calling_hours: r.override_calling_hours,
          granted_at: iso(r.override_granted_at) ?? '',
        }
      : null,
  };
}

export const agencyAssignmentReadRepository = new AgencyAssignmentReadRepository();
