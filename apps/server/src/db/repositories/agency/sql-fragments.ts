/**
 * The agency repository's shared SQL fragments: every spelling more than one
 * repository file must emit byte-identically (the phone-digits prefilter, the
 * resolved campaign zone, the occupancy intervals, the five attempt metrics, the
 * campaign INSERT column list, a session's unsettled inbound call, a session's open Need
 * help). A leaf: it imports nothing from this folder.
 */
// What counts as a conversion, as SQL. A leaf module for the same reason
// `ABANDONED_ATTEMPT_PREDICATE_SQL` is one: the campaign roll-up and the agent
// record must count the SAME thing, and two spellings of a JSONB predicate is how
// two screens come to disagree about how many sales there were.
import { successDispositionSql } from '@magick-agency/domain/success-disposition';
import { MEASURED_WRAPUP_RESOLUTIONS } from '@magick-agency/domain/predictive/estimates';
import { AGENCY_REDIALED_DISPOSITION_CODE } from '@magick-agency/contracts/agency';
import { AUTO_DISPOSITION_CODE } from '../../../agency/disposition.js';
import { NAME_GUESS_COLUMNS, squashColumnName } from '@magick-agency/domain/customer-name';

/** Need help (LF4): the session row's request is open, raised and not answered. Bare column names. */
export const HELP_OPEN_SQL = 'help_raised_at IS NOT NULL AND help_answered_at IS NULL';

/**
 * A session's Need help request is open and fresh: raised less than `$n` ms (the expiry) ago, on
 * the database's clock. Over the session row's bare column names: the rule every read applies (the
 * station's `ready.help`, `floor-assist.repository.ts`; the floor's rows, `floor.repository.ts`).
 */
export const helpOpenSql = (param: string): string =>
  `${HELP_OPEN_SQL} AND help_raised_at > now() - ${param}::bigint * interval '1 millisecond'`;

/**
 * "This roster row's number, digits only" — the PREFILTER for
 * {@link AgencyContactRepository.suppressByPhone}, and nothing more.
 *
 * ⚠️ It is **not** a normalizer and must never be used as one. Every string
 * `normalizeE164` accepts is made of digits plus characters this drops, so a row
 * that normalizes to a given number always survives this filter — the converse
 * does not hold (`1a4155550100` passes here and is `null` there), which is why the
 * exact decision stays in TypeScript. Being deliberately looser is what makes it
 * safe: a prefilter that could reject a real match would be a fail-open.
 *
 * A literal fragment with no interpolated input, and it must stay byte-identical
 * to the expression indexed by `idx_agency_contacts_campaign_phone_digits` and
 * `idx_agency_contacts_account_live_digits` (0015, the account-wide busy probe, MC4)
 * — Postgres matches expression indexes structurally, so a stray
 * space or a `'[^\d]'` spelling costs the index and turns an agent's button press
 * into a scan of every contact in the campaign, silently.
 */
export const CONTACT_PHONE_DIGITS_SQL = "regexp_replace(phone_e164, '[^0-9]', '', 'g')";

/**
 * {@link CONTACT_PHONE_DIGITS_SQL} on the `phone_e164` of table alias `alias`. Only the column
 * is qualified, so the expression still matches `idx_agency_contacts_campaign_phone_digits`
 * and `idx_agency_contacts_account_live_digits`
 * (the planner compares parsed expressions, and an alias does not change one).
 */
export function contactPhoneDigitsSql(alias: string): string {
  return CONTACT_PHONE_DIGITS_SQL.replace('phone_e164', `${alias}.phone_e164`);
}

/**
 * An OPEN Missed row (docs/inbound.md §7): the call reached nobody and nobody has marked it handled
 * or reached the customer since. One spelling for the Missed list's badge
 * (`AgencyInboundCallRepository.countMissed`) and the campaign Call log's To follow up
 * (`listCallLogForCampaign`), so the two cannot disagree about who is still owed a call.
 */
export function inboundMissedOpenSql(alias: string): string {
  return `${alias}.follow_up_status = 'open'`;
}

/**
 * What an inbound call must be to be one of a campaign's calls (`docs/call-log.md` §4, CL16),
 * beside being filed under it (`campaign_id`) in its tenant: ENDED (a live call has no outcome;
 * Live calls has it) and SERVED (never `rejected`, turned away at the answer). Two terms, each
 * its own: a live call's NULL outcome must not be let in by how a NULL compares. One spelling for
 * the campaign Call log's rows and counts (`inboundLogConditions`) and the campaign's inbound
 * figures (`inbound-campaign-sql.ts`: Insights, `/stats`, the report), so a figure and the list
 * it counts cannot disagree about what a row is.
 */
export function inboundCampaignRowConditions(alias: string): string[] {
  return [`${alias}.state = 'ended'`, `${alias}.outcome IS DISTINCT FROM 'rejected'`];
}

/** An inbound call an agent answered: the Call log's "Connected" on an inbound row, and the figures' `answered`. */
export function inboundAnsweredSql(alias: string): string {
  return `${alias}.outcome = 'answered'`;
}

/**
 * An inbound call that reached nobody and left a Missed row, open or handled since: the Call
 * log's "Missed" filter and the figures' `missed`. {@link inboundMissedOpenSql} is the open ones.
 */
export function inboundMissedSql(alias: string): string {
  return `${alias}.follow_up_status IS NOT NULL`;
}

/** Answered with the closed message, whatever the cause (the call's outcome, or its voicemail's reason; docs/inbound.md §11). */
export function inboundClosedSql(alias: string): string {
  return `(${alias}.outcome = 'closed' OR (${alias}.outcome = 'voicemail' AND ${alias}.follow_up_reason = 'closed'))`;
}

/**
 * A caller who rang while the line was open and was not refused at the answer: the inbound
 * summary's "open-hours calls" (docs/inbound.md §11), the denominator of the answer rate there
 * and on a campaign's Calls by type.
 */
export function inboundOpenHoursSql(alias: string): string {
  return `(NOT ${inboundClosedSql(alias)} AND ${alias}.outcome <> 'rejected')`;
}

/**
 * {@link CONTACT_PHONE_DIGITS_SQL} on the CALLER's number (`from_e164`) of the inbound call at
 * table alias `alias`: the key expression of `idx_agency_inbound_calls_live_from_digits`
 * (`0027_inbound_connect.sql`), byte for byte with the column swapped. `from_e164` is stored
 * normalised (`plivoNumberToE164`), so equal digits are the same number.
 */
export function inboundFromDigitsSql(alias: string): string {
  return CONTACT_PHONE_DIGITS_SQL.replace('phone_e164', `${alias}.from_e164`);
}

/**
 * The inbound call at `alias` keeps its caller's number busy for the account (docs/inbound.md
 * §5.4, MC4): it has a number, and it is admitted and live (greeting, waiting, offered,
 * connected; `arrived` is "not admitted", as the account's live count reads it: a call refused at
 * the cap holds no line and ends at once) or was bridged and
 * still owes its outcome. Literally the predicate of `idx_agency_inbound_calls_live_from_digits`,
 * so the planner proves a probe that repeats it may use the partial index. Unparenthesised as a
 * whole: AND it, never OR it.
 */
export function inboundNumberBusySql(alias: string): string {
  return `${alias}.from_e164 IS NOT NULL AND ((${alias}.state <> 'ended' AND ${alias}.state <> 'arrived') OR (${alias}.bridged_at IS NOT NULL AND ${alias}.settled_at IS NULL))`;
}

/**
 * The session's unsettled inbound call, if any, as a `LEFT JOIN LATERAL` aliased `ib`: one probe of
 * `uq_agency_inbound_calls_session_unsettled` (0027), which holds at most one per session.
 * `sessionId` is the caller's session id column (`s.id`). Both floors read it, the campaign's
 * (`campaign-stats.ts` `supervisorAgents`) and the account's (`floor.repository.ts`), so they agree:
 *  - `ib.on_call`: offered to or connected with the session (docs/inbound.md §6);
 *  - `ib.outcome_owed`: the agent took it, it has ended and still owes its outcome (the inbound
 *    wrap-up);
 *  - `ib.wrapup_seconds`: the window captured on the call (IQ52; NULL: none captured).
 * Every column is NULL without such a call: COALESCE the flags.
 */
export function inboundUnsettledCallLateralSql(sessionId: string): string {
  return `LEFT JOIN LATERAL (
      SELECT ib.state IN ('offered', 'connected') AS on_call,
             (ib.state = 'ended' AND ib.bridged_at IS NOT NULL) AS outcome_owed,
             ib.wrapup_seconds
        FROM agency_inbound_calls ib
       WHERE ib.session_id = ${sessionId} AND ib.settled_at IS NULL
       LIMIT 1
    ) ib ON true`;
}

/**
 * The wrap-up resolutions that are evidence of how long wrap-up TAKES.
 *
 * `disposition_submitted` (the agent finished and said so), `auto_return` (the
 * agent used the whole window — the one that says the allotment is too short) and
 * `agent_returned` (the agent finished early and went available without a
 * disposition, the fastest wrap-ups there are). `forced`, `agent_left` and
 * `campaign_stopped` are excluded: each measures a supervisor's patience, an
 * agent vanishing or a campaign ending, and all three move the average toward
 * "shorten the allotment" — the opposite of what those events mean.
 */
export const WRAPUP_MEASURED_RESOLUTIONS_SQL =
  `wrapup_resolution IN (${MEASURED_WRAPUP_RESOLUTIONS.map((r) => `'${r}'`).join(',')})`;

/**
 * A machine connect is an agent who sat through an answering machine, and the
 * only signal for it is the agent's own write-up: AMD is out of scope, so
 * nothing else in the system knows. Kept as one constant because the count, its
 * complement (`human_connects`) and both AHT variants must all agree on the same
 * code — a second spelling would put a voicemail in the human column and in the
 * AHT it is excluded from at the same time. Here rather than in `campaign-stats.ts`
 * because the insights rollup reads count human connects with it too.
 */
export const VOICEMAIL_DISPOSITION_CODE = 'voicemail';

/**
 * The RESOLVED campaign timezone, spelled once for the three statements that cut
 * something in it.
 *
 * Never `c.default_timezone` raw. That column is `VARCHAR(64)` with no constraint,
 * populated from customer-facing config, so it can hold anything — and
 * `some_ts AT TIME ZONE 'Mars/Olympus'` raises `22023 invalid_parameter_value`,
 * which nothing maps to a status. One campaign with a typo would therefore take out
 * every OTHER campaign's numbers in the same statement. The
 * {@link AGENCY_RESOLVED_ZONE_JOIN_SQL} that every caller carries turns that into a
 * per-row fallback: a zone Postgres will not resolve yields NULL, and this COALESCE
 * buckets those rows in UTC.
 *
 * `pg_timezone_names` carries zone NAMES, not the abbreviations in
 * `pg_timezone_abbrevs`, so a bare `IST` falls back to UTC — deliberately as strict
 * as `calling-hours.ts`'s `isUsableTimezone`, which refuses the same input.
 *
 * Shared rather than re-spelled at each site for the same reason
 * {@link AGENCY_ATTEMPT_METRICS_SQL} is: the per-agent record's buckets, its
 * occupancy intervals and the grouped read's time dimensions must fall on the SAME
 * boundaries, and three copies of one fallback is how one of them comes to bucket
 * an unresolvable zone somewhere else.
 */
export const AGENCY_RESOLVED_ZONE_SQL = "COALESCE(z.name, 'UTC')";

/**
 * The join that RESOLVES that zone, in one spelling for the three statements that
 * carry it — and it is a LATERAL with `LIMIT 1` rather than a plain equi-join.
 *
 * ── Why LATERAL, when a plain LEFT JOIN read more simply ────────────────────
 *
 * The three call sites put this join inside an AGGREGATE's FROM clause, so its
 * cardinality is not a presentation detail: if `lower(z.name) = lower(...)` ever
 * matched TWO rows of `pg_timezone_names` for one campaign, that campaign's
 * attempts would be duplicated and every counter selected beside it —
 * {@link AGENCY_ATTEMPT_METRICS_SQL}'s five, and the roster's `campaigns` — would
 * double. Nothing in `pg_timezone_names` declares `lower(name)` unique; it is a
 * view over tzdata, whose contents change with the platform's zone files, so the
 * property is an assumption about data we do not own rather than a constraint we
 * enforce. No case-colliding pair is known in shipped tzdata and no failure could
 * be constructed — but `rosterAttemptTotals` has a byte-identical FROM and WHERE
 * clause EXCEPT this join, and the whole reason the metric expressions are shared
 * is that a supervisor subtracting the roster from the grouped read must get zero.
 * That property should not rest on an unasserted uniqueness claim.
 *
 * `LEFT JOIN LATERAL (… LIMIT 1) z ON true` removes the assumption outright: at
 * most one row, by construction, whatever tzdata holds. It preserves both
 * properties the plain join was carrying — a zone Postgres cannot resolve still
 * yields NULL for {@link AGENCY_RESOLVED_ZONE_SQL} to COALESCE to UTC, so one
 * campaign's typo still cannot raise `22023` and take out every other campaign's
 * numbers in the same statement.
 *
 * ⚠️ Which row `LIMIT 1` keeps is unordered, and that is deliberate rather than
 * overlooked: the only way two rows can match is a pair of names differing in case
 * alone, which are the same zone, so either row resolves to the same offsets. An
 * `ORDER BY` would be picking between two spellings of one answer.
 *
 * ✅ **EXECUTED.** No longer a claim about text: this join runs against Postgres 16
 * in `agent-stats-timezone-buckets.test.ts` (per-campaign bucketing, DST days, and
 * the unresolvable-zone fallback) and in `agent-grouped-read.test.ts` (the grouped
 * read's time dimensions, and `resolved_timezone` reading the join back out). The
 * uniqueness assumption the lateral removes was also checked directly —
 * `SELECT lower(name), count(*) FROM pg_timezone_names GROUP BY 1 HAVING count(*) > 1`
 * returns no rows on this platform's tzdata — which is evidence that no collision
 * exists today, not that none can, so the lateral stays.
 */
export const AGENCY_RESOLVED_ZONE_JOIN_SQL =
  'LEFT JOIN LATERAL (SELECT z.name FROM pg_timezone_names z'
  + ' WHERE lower(z.name) = lower(c.default_timezone) LIMIT 1) z ON true';

/**
 * ── THE OCCUPANCY INTERVALS, IN ONE SPELLING ────────────────────────────────
 *
 * The `sess` / `in_window` / `carried` / `events` / `intervals` CTEs both occupancy
 * reads open with: `occupancyBuckets` (one agent, bucketed in the campaign's zone)
 * and `rosterOccupancyTotals` (a known set of agents, no buckets). The two must
 * agree — the roster's `shift_seconds` and the per-agent record's buckets are one
 * measurement asked at two altitudes, and a supervisor comparing them is entitled
 * to one answer — so the clips, the tiebreaks and the carried-in bound are written
 * ONCE, here. `occupancy-ctes.test.ts` asserts the two variants differ only in the
 * places listed in {@link OCCUPANCY_VARIANTS}.
 *
 * Both bind the same five values at the same positions: `$1` the agent selector,
 * `$2`/`$3` the window, `$4`/`$5` tenant and account. A swapped from/to would
 * survive review because `WHERE i.ended > i.started` absorbs an inverted window as
 * an empty result rather than as an error. `campaignFilter` is the optional
 * `AND s.campaign_id = $n::uuid` line, appended to `sess`. A third variant,
 * `campaign`, serves the insights page: its selector is a campaign and it binds
 * four (no account); the shared part is the same text.
 *
 * Callers append their own outer SELECT over `intervals i` (columns `session_id`, `state`,
 * `break_reason`, `started`, `ended`, plus the variant's key).
 */
const OCCUPANCY_VARIANTS = {
  // The per-agent record: one agent, and the campaign's resolved zone carried down
  // to the buckets.
  agent: {
    eventMatch: 'e.agent_user_id = $1',
    intervalKey: 'sess.zone',
    sess: `         -- The agent's sessions that OVERLAP the window, never all of them. A
         -- session's life is [joined_at, left_at), the window is [$2, $3), and two
         -- half-open intervals overlap iff each starts before the other ends.
         --
         -- Unbounded, this CTE is what makes the whole read scale with the agent's
         -- TENURE rather than with the window: every closed session the agent has
         -- ever had still has a terminal event before $2, so carried hands each one
         -- a carried-in interval that, having no successor inside the window, runs
         -- the full width of it. Sixty past shifts become sixty full-window offline
         -- intervals -- about 42 days of "offline" inside a 24-hour bucket -- and a
         -- session abandoned in a non-offline state inflates shift_seconds by the
         -- same construction.
         --
         -- The campaign join is LEFT: a soft-phone session (kind softphone,
         -- campaign_id NULL, docs/softphone.md §2) is shift time on the soft_phone
         -- break, and the roster variant counts it, so an INNER join here made the
         -- two reads disagree for any agent who used the soft phone. With no campaign
         -- there is no zone to resolve: the lateral finds nothing and
         -- AGENCY_RESOLVED_ZONE_SQL buckets the session in UTC, the same fallback an
         -- unresolvable campaign zone gets. A campaign filter still drops it
         -- (s.campaign_id = $n is never true of NULL), as it does in the roster.
         SELECT s.id, s.left_at, s.joined_at, ${AGENCY_RESOLVED_ZONE_SQL} AS zone
           FROM agency_agent_sessions s
           LEFT JOIN agency_campaigns c ON c.id = s.campaign_id
           ${AGENCY_RESOLVED_ZONE_JOIN_SQL}
          WHERE s.agent_user_id = $1
            AND s.tenant_id = $4
            AND s.account_id = $5
            AND s.joined_at < $3
            AND (s.left_at IS NULL OR s.left_at > $2)\${campaignFilter}
`,
  },
  // The roster: a known SET of agents, and no zone (a duration is
  // zone-independent, and nothing here buckets).
  roster: {
    eventMatch: 'e.agent_user_id = ANY($1::uuid[])',
    intervalKey: 'sess.agent_user_id',
    sess: `         -- The sessions that OVERLAP the window, never all of them. A session's
         -- life is [joined_at, left_at), the window is [$2, $3), and two half-open
         -- intervals overlap iff each starts before the other ends.
         --
         -- Unbounded, this CTE is what would make the read scale with TENURE
         -- rather than with the window: every closed session still has a terminal
         -- event before $2, so carried hands each one an interval that, having no
         -- successor inside the window, runs the window's full width. Sixty past
         -- shifts become sixty full-window offline intervals per agent.
         SELECT s.id, s.agent_user_id, s.left_at, s.joined_at
           FROM agency_agent_sessions s
          WHERE s.tenant_id = $4
            AND s.account_id = $5
            AND s.agent_user_id = ANY($1::uuid[])
            AND s.joined_at < $3
            AND (s.left_at IS NULL OR s.left_at > $2)\${campaignFilter}
`,
  },
  // One campaign's floor, for the insights page (`insights-range-reads.ts`): every agent's
  // sessions on the campaign, and the event log read by campaign through
  // idx_agency_session_events_campaign_at (campaign_id, at) instead of by agent. Binds FOUR
  // values: `$1` the campaign, `$2`/`$3` the window, `$4` the tenant (the campaign row already
  // fixes the account). `campaignFilter` is unused (the campaign is the selector).
  campaign: {
    eventMatch: 'e.campaign_id = $1::uuid',
    intervalKey: 'sess.agent_user_id',
    sess: `         -- The campaign's sessions that OVERLAP the window, as the other variants
         -- bound theirs: [joined_at, left_at) against [$2, $3).
         SELECT s.id, s.agent_user_id, s.left_at, s.joined_at
           FROM agency_agent_sessions s
          WHERE s.campaign_id = $1::uuid
            AND s.tenant_id = $4
            AND s.joined_at < $3
            AND (s.left_at IS NULL OR s.left_at > $2)\${campaignFilter}
`,
  },
} as const;

type OccupancyVariant = keyof typeof OCCUPANCY_VARIANTS;

/** The shared occupancy CTEs for `variant`; see {@link OCCUPANCY_VARIANTS}. */
export function occupancyIntervalsCtes(variant: OccupancyVariant, campaignFilter: string): string {
  const v = OCCUPANCY_VARIANTS[variant];
  return `WITH sess AS (
${v.sess.replace('${campaignFilter}', campaignFilter)}       ), in_window AS (
         -- The predicate on e.agent_user_id is the denormalised copy the event
         -- log carries, and it is what makes idx_agency_session_events_agent
         -- (agent_user_id, at) usable: without it the planner has no predicate on
         -- the index's leading column, so the range on at cannot be driven from it,
         -- and session_id is indexed by nothing at all. The join to sess stays --
         -- it applies the tenant/account scope and the optional campaign narrowing.
         -- e.id rides along for the lead() tiebreak in intervals, for the same
         -- reason carried's ORDER BY carries it: at alone is not unique.
         -- (The campaign variant predicates on e.campaign_id instead, the same
         -- denormalised copy, for idx_agency_session_events_campaign_at.)
         -- break_reason rides along for the readers that split break by reason; it
         -- is carried at the transition, never read off the session later.
         SELECT e.session_id, e.to_state, e.break_reason, e.at, e.id
           FROM agency_agent_session_events e
           JOIN sess ON sess.id = e.session_id
          WHERE ${v.eventMatch}
            AND e.at >= $2 AND e.at < $3
       ), carried AS (
         -- e.id DESC breaks a tie on at. DISTINCT ON returns whichever row the
         -- executor reached first among rows equal on the ORDER BY, so two events
         -- on one session sharing a timestamp make the state carried into the
         -- window non-reproducible between two runs of the same query -- one run
         -- reports the agent went on break at 08:55, the next reports available.
         -- Ties are real in rows already in the table: before at was carried from
         -- the mutation, the batch INSERT took the column's DEFAULT now(), which
         -- is the transaction timestamp and therefore identical for every row of a
         -- markAllOffline sweep of the whole floor.
         SELECT DISTINCT ON (e.session_id) e.session_id, e.to_state, e.break_reason, e.at, e.id
           FROM agency_agent_session_events e
           JOIN sess ON sess.id = e.session_id
          WHERE ${v.eventMatch}
            AND e.at < $2
            -- The lower bound is what stops this range scan reading the agent's
            -- whole tenure, and it is EXACT: a session's events never predate its
            -- joined_at. recordTransitions is the only writer of this table and
            -- stamps clock_timestamp() from the statement that moved the session,
            -- which (on a server clock that does not step backwards) reads no
            -- earlier than the INSERT that set joined_at (DEFAULT now(), never
            -- updated). So every row DISTINCT ON could pick for a
            -- session in sess is at or after the earliest joined_at in sess.
            -- agent-occupancy-carried-bound.test.ts carries a month-old state.
            AND e.at >= (SELECT MIN(joined_at) FROM sess)
          ORDER BY e.session_id, e.at DESC, e.id DESC
       ), events AS (
         SELECT * FROM in_window
         UNION ALL
         SELECT * FROM carried
       ), intervals AS (
         -- Three clips on the close, and the third is not decoration.
         --
         -- lead() gives the next event on the same SESSION; its absence means the
         -- newest event, i.e. the state the agent is in now, which has no end.
         -- now() closes that, $3 closes it again for a historical window -- and
         -- sess.left_at closes it for a session that ENDED. leave() sets left_at
         -- and writes the closing offline event in the same call, but that write is
         -- the best-effort one recordTransitions swallows with a warn: drop it and
         -- a session closed at 11:30 in state available credits every remaining
         -- second of the window to available, inflating shift_seconds and
         -- deflating the occupancy read that divides by it. left_at is the one
         -- clip whose source is the sessions table rather than the log, so it
         -- survives exactly the failure the other two cannot see.
         --
         -- LEAST already ignores NULLs, so the COALESCE is for the reader: a live
         -- session has no left_at and must not be clipped at all, and 'infinity'
         -- says that rather than leaving it to a function's null semantics.
         --
         -- ev.id breaks a tie on ev.at, the same tie carried breaks above and for
         -- the same reason -- markAllOffline's batch INSERT shares one transaction
         -- timestamp across the whole floor. Where two tied events are followed by
         -- a third, lead() without the tiebreak leaves it undefined WHICH of the
         -- tied states keeps the surviving interval, so two reads of one window can
         -- attribute the same seconds to different states. id is a random uuid, so
         -- the order it imposes on a tie is arbitrary -- but it is TOTAL and it is
         -- STABLE, which is the whole ask: tied events have no chronology to
         -- recover, and the failure being fixed is a number that moves between
         -- reads, not a number that is wrong.
         SELECT ${v.intervalKey},
                -- The session each interval belongs to, for the readers that group by it (the
                -- report builders' per-session and per-day reads, agency/reports/datasets/).
                ev.session_id,
                ev.to_state AS state,
                ev.break_reason,
                GREATEST(ev.at, $2::timestamptz) AS started,
                LEAST(
                  COALESCE(lead(ev.at) OVER (PARTITION BY ev.session_id ORDER BY ev.at, ev.id), now()),
                  $3::timestamptz,
                  -- The left_at clip applies to every state EXCEPT offline, and
                  -- that exception is the point of the clip rather than a
                  -- softening of it.
                  --
                  -- What the clip defends is shift_seconds, which foldOccupancy
                  -- sums over the NON-offline states only. A session closed in
                  -- 'available' -- because leave()'s closing write is the
                  -- best-effort one recordTransitions swallows with a warn --
                  -- would credit every remaining second of the window to
                  -- 'available' and inflate the shift. That failure is a failure
                  -- of a SHIFT state, by construction.
                  --
                  -- offline cannot commit it. It is excluded from the shift, so
                  -- extending it past left_at adds nothing to the denominator
                  -- occupancy divides by. And extending it is the DOCUMENTED
                  -- contract on this method: "a session that ended hours ago
                  -- cannot dilute occupancy merely by having its final offline
                  -- interval run to the end of the window" -- a sentence that is
                  -- only true of a read where that interval DOES run to the
                  -- window's end.
                  --
                  -- Clipping offline too made by_state.offline 0 for every
                  -- properly closed session, because leave() writes the offline
                  -- event AT left_at: the interval then starts and ends on one
                  -- instant. agent-occupancy-window.test.ts pins the 12:00 to
                  -- 24:00 tail and is what caught it. A unit test over a mocked
                  -- pool never could -- the bug was in what the SQL MEANS, not in
                  -- what it says.
                  CASE
                    WHEN ev.to_state = 'offline' THEN 'infinity'::timestamptz
                    ELSE COALESCE(sess.left_at, 'infinity'::timestamptz)
                  END
                ) AS ended
           FROM events ev
           JOIN sess ON sess.id = ev.session_id
       )
`;
}

/**
 * The attempt (aliased `a`) that stands for ONE CONVERSATION in every connect and
 * conversion count: a bridged paced attempt, or the last attempt of a wrap-up redial
 * chain.
 *
 * A conversation the agent redialled from wrap-up is two or three attempts: the
 * original (bridged, closed with the system code `redialed` when the redial was placed)
 * and its redials (`redial_number > 0`, each but the last also `redialed`). Counted per
 * bridged attempt, one conversation was two or three connects, and the original,
 * carrying `redialed`, was booked a HUMAN connect whatever the conversation turned out
 * to be. So it is counted once, at the attempt that carries its outcome: the one not
 * closed `redialed`. That attempt is a redial whether or not it bridged itself (one that
 * rang out still carries the conversation's write-up).
 *
 * Talk time is NOT gated on this: every bridged leg is agent talk time, redial or not.
 */
export const CONVERSATION_ATTEMPT_SQL = `((a.bridged_at IS NOT NULL AND a.redial_number = 0) OR a.redial_number > 0)
                AND a.disposition_code IS DISTINCT FROM '${AGENCY_REDIALED_DISPOSITION_CODE}'`;

/**
 * ── The connect rate: ONE definition for the whole product ──────────────────
 *
 * HUMAN CONNECTS over PLACED FIRST DIALS. `/stats` `connect_rate_pct`, the agent record
 * (scorecard, roster, grouped cells, best hours) and the Insights page all divide these two,
 * spelled here once:
 *
 *  - {@link HUMAN_CONNECT_ATTEMPT_SQL}, the numerator: a conversation
 *    ({@link CONVERSATION_ATTEMPT_SQL}, a redial chain once) written up with a code that is
 *    neither voicemail nor the reaper's auto-stamp. A machine or an unclassified connect is not
 *    a person reached.
 *  - {@link PLACED_FIRST_DIAL_SQL}, the denominator: a dial that was PLACED (`dialed_at` set:
 *    a queued row that never left the building is not a dial, IN6's `dials_placed` and the
 *    drill-downs' `placed=1`) and was not a wrap-up redial (a redial continues a conversation
 *    already counted; it is not another try at reaching someone).
 *
 * Both name the attempt as `a`, like every fragment here.
 */
export const HUMAN_CONNECT_ATTEMPT_SQL = `${CONVERSATION_ATTEMPT_SQL}
                AND a.disposition_code IS NOT NULL
                AND a.disposition_code <> '${VOICEMAIL_DISPOSITION_CODE}'
                AND a.disposition_code <> '${AUTO_DISPOSITION_CODE}'`;

/** The connect rate's denominator: placed, and not a wrap-up redial. See {@link HUMAN_CONNECT_ATTEMPT_SQL}. */
export const PLACED_FIRST_DIAL_SQL = `(a.dialed_at IS NOT NULL AND a.redial_number = 0)`;

/**
 * A dial pacing placed (`AttemptTiming.paced` in `@magick-agency/domain/predictive/estimates`): not
 * an agent's own dial (`agent_manual`) and not a wrap-up redial (`redial_of_attempt_id`). Names the
 * attempt `a`. The predictive estimates' window, the go/no-go and their test read it.
 */
export const PACED_ATTEMPT_SQL = `(a.agent_manual = false AND a.redial_of_attempt_id IS NULL)`;

/**
 * The attempts whose `ended_at - bridged_at` is the AGENT's talk time: bridged, ended, and not
 * `orphaned` (the reaper stamps an orphan's `ended_at` at sweep time). The talk filter of
 * {@link AGENCY_ATTEMPT_METRICS_SQL}, exported for the reads that show one row's talk time (the
 * report detail sheets, `report-dataset-reads.ts`). Names the attempt `a`.
 */
export const AGENT_LEG_TALK_ATTEMPT_SQL = `a.bridged_at IS NOT NULL
                  AND a.ended_at IS NOT NULL
                  AND a.outcome IS DISTINCT FROM 'orphaned'`;

/**
 * The attempts whose `wrapup_ended_at - wrapup_started_at` is MEASURED wrap-up (both stamps, and
 * one of {@link WRAPUP_MEASURED_RESOLUTIONS_SQL}). The wrap-up filter of
 * {@link AGENCY_ATTEMPT_METRICS_SQL}, exported as {@link AGENT_LEG_TALK_ATTEMPT_SQL} is. Names the
 * attempt `a`.
 */
export const MEASURED_WRAPUP_ATTEMPT_SQL = `a.wrapup_started_at IS NOT NULL
                  AND a.wrapup_ended_at IS NOT NULL
                  AND ${WRAPUP_MEASURED_RESOLUTIONS_SQL.replace('wrapup_resolution', 'a.wrapup_resolution')}`;

/**
 * The four expressions every attempts aggregate shares, campaign or agent: conversations,
 * successes, the agent's talk and measured wrap-up. One text, interpolated by both
 * {@link AGENCY_ATTEMPT_METRICS_SQL} and {@link AGENCY_AGENT_ATTEMPT_METRICS_SQL}, so they are the
 * same bytes wherever a call handled is counted (a predictive call the agent took included).
 */
const HANDLED_METRICS_SQL = `-- Conversations, not bridged legs: a redialled conversation counts once
              -- (CONVERSATION_ATTEMPT_SQL). attempts counts every dial, redials included.
              COUNT(*) FILTER (WHERE ${CONVERSATION_ATTEMPT_SQL})::text AS connected,
              COUNT(*) FILTER (WHERE ${CONVERSATION_ATTEMPT_SQL}
                AND ${successDispositionSql({ attempt: 'a', catalog: 'c.disposition_catalog' })})::text
                AS successes,
              -- The AGENT's leg: ended_at - bridged_at, never the persisted
              -- talk_seconds column (anchored on the carrier's answer, and nonzero
              -- even when no agent bridged -- an abandoned attempt settles carrying
              -- the apology clip's talk time). Orphans are excluded: the reaper
              -- stamps ended_at at SWEEP time, so one crashed conversation would
              -- contribute its whole time-until-sweep to whichever group it lands
              -- in -- an agent's day, their roster line, or a grouped cell.
              COALESCE(SUM(EXTRACT(EPOCH FROM (a.ended_at - a.bridged_at))) FILTER (
                WHERE ${AGENT_LEG_TALK_ATTEMPT_SQL}), 0)::text AS talk_seconds,
              -- MEASURED wrap-up, never the wrapup_seconds allotment copied from
              -- the campaign at wrap-up entry (averaging that hands
              -- the operator their own setting back as if it were evidence), and
              -- only the three resolutions that are evidence of how long wrap-up
              -- takes.
              COALESCE(SUM(EXTRACT(EPOCH FROM (a.wrapup_ended_at - a.wrapup_started_at))) FILTER (
                WHERE ${MEASURED_WRAPUP_ATTEMPT_SQL}), 0)::text
                AS wrapup_seconds`;

/**
 * The FIVE metric expressions every agency attempts aggregate selects, in ONE
 * spelling.
 *
 * ── Why this is a frozen string and not a function taking aliases ────────────
 *
 * The property being protected is that a supervisor's roster line, an agent's own
 * scorecard and a grouped cell all report the SAME five numbers for the same
 * attempts — so a supervisor who subtracts one from the other gets zero. That
 * property is byte-equality of the emitted SQL, and a builder taking `attempt` /
 * `catalog` aliases could be called with different ones and emit two different
 * texts, i.e. it would hand back exactly the freedom this exists to remove. All
 * three call sites alias `agency_call_attempts` as `a` and `agency_campaigns` as
 * `c` — the joins are identical because the metrics are only defined over that
 * join — so there is nothing left to parameterise.
 *
 * Interpolated at column 14 in all three statements, which is why the
 * continuation lines carry their own indentation and the last line has no
 * trailing comma: a caller with further columns appends one.
 *
 * ── What each expression is, and the trap it avoids ─────────────────────────
 *
 * `attempts` / `connected` are plain counts; `successes` goes through
 * {@link successDispositionSql} so the campaign roll-up and every agent read
 * count the same conversion. The two durations are the ones with history, and both
 * comments below are load-bearing rather than decorative — see
 * the reaper.
 *
 * ⚠️ Every column is cast `::text`. That is not cosmetic: node-pg returns `bigint`
 * and `numeric` as strings anyway, and the cast makes the `::text` → `Number()`
 * hop explicit at both ends. A caller that wants to ORDER BY one of these has to
 * cast it back to `numeric` — text ordering would rank `'9'` above `'400'`.
 */
export const AGENCY_ATTEMPT_METRICS_SQL = `COUNT(*)::text AS attempts,
              ${HANDLED_METRICS_SQL},
              -- The connect rate's two counts (HUMAN_CONNECT_ATTEMPT_SQL): every
              -- connect_rate_pct the agent record serves is human_connects / first_dials.
              COUNT(*) FILTER (WHERE ${HUMAN_CONNECT_ATTEMPT_SQL})::text AS human_connects,
              COUNT(*) FILTER (WHERE ${PLACED_FIRST_DIAL_SQL})::text AS first_dials`;

/** The five {@link AGENCY_ATTEMPT_METRICS_SQL} counters, as numbers. */
export interface AgencyAttemptMetrics {
  attempts: number; connected: number; successes: number;
  talk_seconds: number; wrapup_seconds: number;
}

/**
 * The connect rate's two {@link AGENCY_ATTEMPT_METRICS_SQL} columns
 * ({@link HUMAN_CONNECT_ATTEMPT_SQL}, {@link PLACED_FIRST_DIAL_SQL}), read apart from the five so
 * a payload that spreads those (the campaign series' buckets) does not grow two fields.
 */
export function readConnectCounts(row: { human_connects: string; first_dials: string }): { human_connects: number; first_dials: number } {
  return { human_connects: Number(row.human_connects), first_dials: Number(row.first_dials) };
}

/**
 * Read {@link AGENCY_ATTEMPT_METRICS_SQL}'s five `::text` columns off a row — the
 * other half of that frozen string, shared by every statement that selects it.
 */
export function readAttemptMetrics(row: {
  attempts: string; connected: string; successes: string; talk_seconds: string; wrapup_seconds: string;
}): AgencyAttemptMetrics {
  return {
    attempts: Number(row.attempts),
    connected: Number(row.connected),
    successes: Number(row.successes),
    talk_seconds: Number(row.talk_seconds),
    wrapup_seconds: Number(row.wrapup_seconds),
  };
}

/**
 * ── Per-agent figures: a pooled call is a call the agent TOOK, never a dial placed for them ──
 *
 * A predictive campaign rings first with no agent (`agency_call_attempts.pooled`, 0097,
 * `createPooled`) and writes `reserved_agent_id` only when a customer answers and an agent is
 * picked. Read by `reserved_agent_id`, such an attempt is in the agent's rows only because it was
 * answered, so counting it as one of their dials put every predictive agent's dials at their
 * answered calls and their connect rate near 100% (docs/compare-agents.md CP19,
 * docs/team-performance.md TP21, docs/reports.md RP17). Per call, not per campaign, so an agent
 * who worked a power and a predictive campaign in one window is counted right on both.
 *
 * {@link AGENCY_AGENT_ATTEMPT_METRICS_SQL} is {@link AGENCY_ATTEMPT_METRICS_SQL} for a read grouped
 * by the reserved agent (the agent record, the roster and Compare and Team performance through it,
 * the grouped cells, My day, the agent report):
 *
 *  - `attempts` (Dials): the dials placed FOR the agent, `NOT pooled` (wrap-up redials included:
 *    the agent placed those, whatever call they continue);
 *  - `first_dials` and `human_connects`, the connect rate's two counts: over the same dials only,
 *    so a connect rate is over dials the agent was reserved for before the customer answered.
 *    An agent who only took pooled calls has no first dial: their rate is null ("—"), never 100%;
 *  - `calls_taken`: the pooled calls put through to the agent at the answer;
 *  - `connected`, `successes`, `talk_seconds`, `wrapup_seconds` (and so the success rate, the
 *    average call and the time to choose): unchanged, every call the agent handled, pooled ones
 *    included, since those are calls they spoke on.
 *
 * Rows written before 0097 carry `pooled = false` (no backfill; staging's pilot only): a pooled
 * call of then still reads as a dial.
 *
 * Campaign figures (`/stats`, the series, the rollup, the campaign and account reports' campaign
 * rows) keep {@link AGENCY_ATTEMPT_METRICS_SQL}: every dial of the campaign is a dial, whoever took
 * it. A surplus-cancelled ring and an answer with no agent free carry no agent at all, so no
 * per-agent figure can count them.
 */
export const POOLED_ATTEMPT_SQL = 'a.pooled';
export const AGENCY_AGENT_ATTEMPT_METRICS_SQL = `COUNT(*) FILTER (WHERE NOT ${POOLED_ATTEMPT_SQL})::text AS attempts,
              ${HANDLED_METRICS_SQL},
              -- The connect rate's two counts, over the dials placed for the agent only.
              COUNT(*) FILTER (WHERE ${HUMAN_CONNECT_ATTEMPT_SQL}
                AND NOT ${POOLED_ATTEMPT_SQL})::text AS human_connects,
              COUNT(*) FILTER (WHERE ${PLACED_FIRST_DIAL_SQL} AND NOT ${POOLED_ATTEMPT_SQL})::text AS first_dials,
              COUNT(*) FILTER (WHERE ${POOLED_ATTEMPT_SQL})::text AS calls_taken`;

/** {@link AGENCY_AGENT_ATTEMPT_METRICS_SQL}'s `calls_taken`, as a number. */
export function readCallsTaken(row: { calls_taken?: string | null }): { calls_taken: number } {
  return { calls_taken: Number(row.calls_taken ?? 0) };
}

/**
 * The thirty-eight columns a campaign is created with, in the order `create()` and
 * `retryFromCampaign` bind `$1..$38`. A retry appends its five lineage columns
 * after them. One list, so a column added to the config is added to both writers or
 * to neither — an optional input field beside an explicit column list typechecks
 * and silently drops the value.
 */
export const CAMPAIGN_INSERT_COLUMNS_SQL = `tenant_id, account_id, name, caller_ids, telephony_provider,
          calling_window_start, calling_window_end, calling_days, default_timezone,
          wrapup_seconds, wrapup_auto_return, retry_policy, disposition_catalog,
          context_display, break_reasons, record_calls, analysis_profile_id, created_by,
          abandon_announcement_id, abandonment_ceiling_pct, allow_wrapup_redial,
          assignment_mode, on_unstaff, callback_owner_grace_minutes, callback_fallback,
          allow_agent_retry, agent_retry_rounds, agent_retry_cooldown_minutes, telephony_credential_id,
          outcome_dispositions, inbound_sticky_enabled, abandonment_grace_ms,
          dialling_mode, predictive_ceiling, predictive_target_abandoned_pct, predictive_min_agents,
          no_agent_action, machine_detection`;

/**
 * A campaign's average handle time in seconds over its attempts (unqualified columns of
 * `agency_call_attempts`): the agent's leg, `ended_at - bridged_at`, of its ended, bridged
 * attempts, orphans and voicemails (the code bound at `voicemailCodeParam`) left out. The one
 * definition of the campaign stats' `aht_seconds` (`campaign-stats.ts`, where the choices are
 * argued) and the live list's (`live-call.repository.ts`), so the two never disagree.
 */
export function ahtSecondsSql(voicemailCodeParam: string): string {
  return `AVG(EXTRACT(EPOCH FROM (ended_at - bridged_at))) FILTER (
                  WHERE state = 'ended'
                    AND bridged_at IS NOT NULL
                    AND outcome IS DISTINCT FROM 'orphaned'
                    AND disposition_code IS DISTINCT FROM ${voicemailCodeParam})`;
}

/** The guess's column names squashed (`customer_name` is `customername`), as SQL string literals. */
const NAME_GUESS_SQUASHED_SQL = NAME_GUESS_COLUMNS.map((c) => `'${squashColumnName(c)}'`).join(', ');

/**
 * The part of a roster contact's `context` its name can be read from (AS19 S1), as one JSONB object
 * (NULL when the join found no contact): what `matchName` (`customerNameFrom`) reads in TypeScript,
 * beside the campaign's `context_display`, which the caller selects too. Only those columns leave
 * the database, never the rest of the row's CSV columns:
 *  - every column whose name, lower-cased with everything but `a-z` and `0-9` taken out, is one of
 *    the guess's names (`NAME_GUESS_COLUMNS`). A superset of the domain's match (which ignores only
 *    case, spaces, `_`, `-` and `.`): TypeScript makes the exact choice;
 *  - the column the campaign's `name` role names, matched ignoring case and surrounding spaces.
 * `contactAlias` is the `agency_contacts` row's alias in the caller's query, `campaignAlias` its
 * campaign's (`agency_campaigns`, possibly LEFT joined: no campaign is the guess alone); the
 * caller names the column.
 */
export function contactNameContextSql(contactAlias: string, campaignAlias: string): string {
  return `CASE WHEN ${contactAlias}.id IS NULL THEN NULL
       WHEN jsonb_typeof(${contactAlias}.context) <> 'object' THEN '{}'::jsonb
       ELSE (SELECT COALESCE(jsonb_object_agg(nc.key, nc.value), '{}'::jsonb)
               FROM jsonb_each(${contactAlias}.context) AS nc
              WHERE regexp_replace(lower(nc.key), '[^a-z0-9]+', '', 'g') IN (${NAME_GUESS_SQUASHED_SQL})
                 OR lower(btrim(nc.key)) = lower(btrim(${campaignAlias}.context_display #>> '{roles,name}'))) END`;
}
