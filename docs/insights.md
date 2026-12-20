# Campaign insights

The Insights tabs (Overview, Calls, Agents, Callbacks, Health since IN13): the pages per campaign that tell a supervisor or tenant owner the campaign's
whole health in every status. ClickUp ticket "Campaign insights page"; the data mapping and the
eight decisions (IN1–IN8 below) were signed off by Manas on 2026-11-04. The wire contract is
`packages/contracts/src/api/agency/insights.ts`; read its header first.

## Decisions (IN1–IN8)

| ID | Ruling |
|---|---|
| IN1 | Insights is a tab of the campaign shell at `/agency/campaigns/:id/insights` and replaces Overview and Performance; their URLs redirect to it. Agents, Contacts, Call attempts, Activity and Settings stay. Split into five tabs by IN13. |
| IN2 | Pacing history that was Prometheus-only (idle reasons, calling-hours deferrals, concurrency hits) is persisted per campaign per minute. |
| IN3 | No target date in v1; "pace vs needed pace" is dropped. |
| IN4 | A callback is kept on time when the follow-up dial is by `callback_at` + 15 min (inclusive; an early dial counts as on time), late when after that, missed when never dialled and the contact has closed (any state but pending, in flight or in wrap-up) whatever `callback_at` says, or `callback_at` has passed, or the campaign has ended. |
| IN5 | One minimum-sample floor, 25, for every rate on the page. |
| IN6 | Attempts per contact counts every dial, wrap-up redials included (attempt rows). |
| IN7 | The launch checklist warns while calling hours are still the 09:00–20:00 default. |
| IN8 | The defects found during the mapping and the start-recording writes ship first, ahead of the page. |

IN9–IN12 (the waiting buckets, the connect rate, whose an allocation dial is, what "Lifetime" serves)
are the build's own calls where the mapping left a definition open, recorded in
[`decisions.md`](decisions.md) §4 as defaults pending Manas.

IN13 (Manas, 2026-11-07) split the one long Insights scroll into a tab per question: **Overview**
(status headline, six figures marked "now" or the range, "Needs your attention", the roster, and a
card per detail tab), **Calls** (outcomes, dispositions, trends), **Agents** (the floor and staffing,
then the leaderboard, allocation and overrides), **Callbacks** and **Health** (compliance, stalls,
caller IDs, recording). They are one `InsightsPanel` with a `view`, so the five tabs share one set
of reads; each tab loads only the range reads it shows. The as-of-now reads poll on every tab but
Agents, which has the floor's own stats poll. Print still prints the whole report: every tab's
sections render, print-only, for the printout. A stall going on now is the health strip's, not the
attention list's (the health read's stall episodes follow the range). Lifecycle and upload history
moved to Settings. `…/insights` redirects to Overview. Detail in [`decisions.md`](decisions.md) §4.

IN14 (2026-11-11, the navigation redesign) groups the campaign's bar without nesting it: **Monitor**
(Overview, Calls, Agents, Callbacks, Health), **Data** (Contacts, Call log) and **Set up**
(Settings), each still one tab per question. Call attempts is now **Call log** (still `/attempts`),
one list of the campaign's dialler, soft-phone and inbound calls with type chips since CL11
([`call-log.md`](call-log.md); it had two views, Dialler calls and Soft-phone calls at
`/manual-calls`, which now redirects); Activity left the bar for a **History** button in the campaign header (still `/activity`).
Settings is split into anchored sections (`utils/campaignSettingsSections.ts`, `…/settings#<id>`),
with Lifecycle and uploads the last.

IN15 (predictive phase 3, 2026-12-07; a default pending Manas; Compare's CP19) is the Agents tab's
rule for predictive calls. A predictive campaign rings first with no agent (`pooled`, 0097) and puts
a free agent through at the answer; the rollup attributes such a call to that agent, so their row
read every answered call as a dial and the connect rate near 100%. Each agent's row now counts as
**Dials** the dials placed for them and shows a **Calls taken** column (only where some agent took
such a call): the pooled calls put through to them, in their Connected, Successes, talk and handle
time, and in neither the dials nor the connect rate. An agent with calls taken, no dial of their own
and so no rate to quote reads "— rung for the team" (its tooltip: "No connect rate: predictive calls
are rung for the whole team, not dialled for one agent."), never 100%; one with a few dials of their
own under the floor beside calls taken reads "Not enough of their own dials" (CP19, amended
2026-12-08), and the campaign report's agents table "Not enough calls to rate" (RP17, amended
2026-12-09); a note under the table says what a call taken is. **Amended 2026-12-09 (review):** an
agent's work is their dials and their calls taken together wherever the tab or the Overview weighs
it. The Overview's Agents card counts an agent who took calls and placed no dial (it used to keep
only rows with `dials > 0`, so a predictive campaign's card said "No agent dials in this range."
however many calls its agents took) and names the busiest by dials + calls taken, in words true to
their work: "made the most dials (40)" on power, "took the most calls (40)" with calls taken only,
"had the most calls (42: 12 dialled, 30 taken)" with both; with neither, "No agent calls in this
range." (`agentsTeaser`). The leaderboard's last tie-break is the same sum (`leaderboard`).
The "No agent" row holds the dials nobody took (on a predictive campaign: rings unanswered, cancelled
as surplus, or answered with no agent free); Σ (dials + calls taken) over the rows is the campaign's
dials. The campaign's own figures (Calls, Overview, the health strip) count every dial, whoever took
it. **How it is read, without a migration:** the rollup has no measure for a pooled call, so
`computeActivity` takes the calls each agent took live (`insightsCallsTaken`,
`repositories/agency/insights-calls-taken.ts`: the campaign's sessions overlapping the range, then
each session's pooled attempts on `idx_agency_attempts_agent_dialed`, so it reads the answered calls
and never the campaign's unanswered rings; its plan is held by a test) and moves them out of the
rollup's dials and human connects (`withCallsTaken`, never below 0). **Amended (2026-12-08,
review):** the read runs inside the rollup read's own `REPEATABLE READ` snapshot and skips any
attempt whose 15-minute bucket is marked pending (`agency_insights_rollup_dirty`), so it counts only
the calls the rollup has folded in. It used to read `[from, to)` live beside the snapshot: while the
rollup lagged, a pooled call not yet rolled up was taken out of the agent's own rolled-up dials.
While a bucket is pending its pooled calls are in neither the agent's dials nor their calls taken;
a bucket already built and marked again by a later write keeps its old pooled calls in the dials
until it is rebuilt (seconds; shown as dials, never a dial of theirs taken away). It runs only where a pooled dial can be in the range
(`campaignMayHavePooledDials`: the campaign dials predictively now, or the rollup holds dials with no
agent in it); a power campaign's read is as before. Stated limits: a campaign switched back to power
whose every pooled dial in the range was answered is not detected (its calls taken read as dials);
rows before 0097 read as dials (no backfill, staging only). The exact, cheaper fix is a rollup
measure (`pooled_dials`, `pooled_human_connects` on `agency_insights_rollup_agents`), a migration
left for the lead. Allocation by agent is unchanged: a predictive campaign uses the shared list
(PD4), and its dial counters attribute a call to the agent who took it.

## Shape

```
console Insights tab ──► GET /proxy/agency/campaigns/:id/insights/{summary,readiness,allocation,
                         activity,trends,health,uploads}   (agency.supervise, ownership probe)
                              │
        ┌─────────────────────┼────────────────────────────┐
  as-of-now reads       range reads (rollup)         pacing history
  agency_contacts        agency_insights_rollup        agency_campaign_pacing_minutes
  (covering index)       (recomputed from attempts)    (written by pacing, per minute)
```

**As-of-now numbers** (roster buckets, allocation, headline) read `agency_contacts` through a
covering index on `(campaign_id, state)` and the assignment index from 0010, in one statement per
section so every `reconciliation` block is computed at one instant.

**Range numbers** (calls, outcomes, agents, trends, caller IDs, recording) read a rollup, never the
attempt table. The rollup is a function of `agency_call_attempts`: a statement trigger marks
the 15-minute buckets an attempt write touches as dirty, and a background job (agency bootstrap,
main process only, so once per deployment) recomputes each dirty bucket from the attempts in it,
plus what the retention purge and erasures carried out before deleting attempts
(`agency_insights_carried_*`, 0121, docs/security.md SEC107: counts only, so a campaign's history
survives the deletion of its customers' rows). Recompute, never increment:
dispositions arrive after the call ends, the reaper rewrites outcomes, and an incremental counter
drifts the first time one path forgets it. Backfill is marking every bucket dirty. Freshness is
the `as_of` field on each range read.

**Pacing history** is aggregated in memory by the pacing leader per campaign per minute and
flushed as one additive upsert every 15 s (and when a campaign is given up, and at shutdown); the
events outside the tick (a wrap-up redial refused at the limit, an our-fault retirement) are one
single-row upsert each (`agency/pacing/pacing-history.ts`). It starts the day it ships;
`pacing_history_since` tells the page.

**Stalls** (`health.stalls`), computed from those minutes by
`AgencyInsightsPacingRepository.pacingHistory` (the rule is its module header): a minute is
stalled when at least half of its ticks on a running campaign dialled nothing; its reason is
`outside_calling_hours` when the campaign's own window was closed for at least half of them, else
the idle reason with the most ticks. Consecutive minutes stalled for the same reason are one
episode, cut at the range edges, open (`ended_at` null) while its last minute is the newest and
current. `concurrency_limit_minutes` counts the minutes with any `no_slots` tick, stalled or not.
The read returns at most the 500 newest episodes and says when it cut older ones
(`stalls.episodes_truncated`).

## The rollup (migration 0012)

**Tables.** Every row is keyed by campaign and a 15-minute UTC bucket of `dialed_at`
(`agency_insights_bucket()`, `date_bin` from 2000-01-01; `INSIGHTS_BUCKET_MINUTES` in the server).
Every measure is a count or a sum, so a range is the SUM of its buckets.

| Table | Key | Holds |
|---|---|---|
| `agency_insights_rollup_buckets` | campaign, bucket | the bucket's totals (every measure below), `source_updated_at` (the newest attempt `updated_at` folded in: "as of"), and the row the job locks |
| `agency_insights_rollup_agents` | + agent (`agency_agent_sessions.agent_user_id` of the reserved session; NULL without one) | every measure, per agent |
| `agency_insights_rollup_codes` | + agent, disposition code | conversations and dials per code, so successes and override grants are filtered by the caller's current code lists at read time |
| `agency_insights_rollup_facets` | + facet, key (+ agent for `override`) | `outcome` (dials), `caller_id` and `local_hour` (dials, first dials, connected, human connects; the last two with 0014), `no_outcome` (by wrap-up resolution), `override` (dials that spent an override, by the granting code), `carrier_error` (failed dials by `agency_calls.error_code`, NULL for none; 0014) |
| `agency_insights_rollup_dirty` | append-only marks | "this bucket changed", written by triggers, deleted by the job |

**Measures** (`insights-rollup-sql.ts`), each spelled from `/stats`' definition and held to it by
`insights-rollup-oracle.test.ts`, which computes every read from the attempts with `/stats`'
own expressions:

| Measure | Definition |
|---|---|
| `dials` | every placed attempt (`dialed_at` in the bucket), wrap-up redials included |
| `connected` | `/stats` `attempts_connected`: `outcome = 'connected' AND redial_number = 0`; the Connected figure and its link, not the connect rate's numerator |
| first dials | `PLACED_FIRST_DIAL_SQL` (`dialed_at` set and `redial_number = 0`): the connect rate's denominator. Buckets and agents derive it as dials − redials placed; the `caller_id` and `local_hour` facets store it (0014) |
| `conversations` | `CONVERSATION_ATTEMPT_SQL` (a redial chain once): the series' `connected` and the success denominator |
| successes | conversations whose code is in the caller's `successCodes` (the `successDispositionSql` predicate, with the catalog read by the caller) |
| `abandoned` / `answered` | `ABANDONED_ATTEMPT_PREDICATE_SQL` / `state = 'ended' AND answered_at IS NOT NULL` |
| talk, wrap-up, measured | `AGENCY_ATTEMPT_METRICS_SQL`'s: `ended_at - bridged_at` without orphans; measured wrap-up (`WRAPUP_MEASURED_RESOLUTIONS_SQL`), and how many; stored in microseconds |
| redials | placed (`redial_number > 0`), connected, chains at `AGENCY_WRAPUP_REDIAL_LIMIT` |
| agent retries | `agent_reopened` and `agent_manual` dials, and their connected |
| overrides used | `override_applied` non-empty; the granting code is the contact's latest dispositioned attempt before the dial |
| recorded | `connected` calls whose `agency_calls` row (`webrtc_call_id`) asked for a recording and has a `recording_url` (`hasRecordingSql`, RC1: a link the carrier sent for a call that did not ask is not a recording; `0043_recording_honours_request.sql` recounted the buckets that held one) |
| callbacks booked | `callback_at` set, at the booking dial's bucket |
| human connects | `HUMAN_CONNECT_ATTEMPT_SQL` (`sql-fragments.ts`): conversations coded neither `voicemail` nor `no_disposition`; a stored measure on buckets, agents and the `caller_id` / `local_hour` facets (0014); the connect rate's numerator |
| no outcome | conversations coded NULL or `no_disposition` (`/stats` `unclassified_connects`), by wrap-up resolution |
| local hour | `dialed_at` in the contact's zone, else the campaign's, else UTC (an unresolvable name falls through) |

**Marking.** Statement triggers on `agency_call_attempts` (INSERT, UPDATE, DELETE) mark the old
and new bucket of every placed attempt the statement touched, once per bucket; row triggers with
WHEN clauses mark on `agency_calls.recording_url`, `agency_contacts.timezone` and
`agency_campaigns.default_timezone`. Marks are appended, never upserted (0012's header: an upsert
either loses a write or queues the dialler on one row lock). The overhead is ~85 µs per
single-row attempt UPDATE (BASELINE.md).

**The job** (`agency/insights-rollup-job.ts`, started by `bootstrap/agency.ts` in the main
process only): every `AGENCY_INSIGHTS_ROLLUP_INTERVAL_MS` (15 s) it claims up to
`AGENCY_INSIGHTS_ROLLUP_BATCH_SIZE` (200) marks oldest first (`MATERIALIZED` + `SKIP LOCKED`),
collapses every other mark of those buckets, locks their header rows in key order, deletes and
rebuilds their rows from the attempts in one statement, and commits; it keeps batching while
batches are full, for at most half an interval. A failed batch rolls back with its marks. Two
jobs would only share the work. Metrics: `agency_insights_rollup_dirty_buckets`,
`_oldest_dirty_seconds`, `_recompute_seconds`, `_buckets_total`, `_failures_total`. Backfill is the
migration marking every bucket that has a placed attempt.

**Reads** (`agencyInsightsRollupRepository`, from the `agency.repository.ts` barrel). Each takes
`campaignId`, `tenantId` and a half-open `[from, to)` of bucket starts: pass 15-minute-aligned
instants (an unaligned `from` drops the bucket it falls in, an unaligned `to` keeps it). Each
returns null (or `[]`) for a campaign outside the tenant.

| Method | Returns | For |
|---|---|---|
| `activity({ successCodes, overrideCodes })` | calls (dials, connected, conversations, human connects, successes, by outcome with `null_outcome`, redials, agent retries, talk, wrap-up, measured, callbacks booked, recorded), outcomes by code, overrides by granting code and agent, no outcome by resolution, per agent, `reconciliation`, `as_of` | `activity` |
| `trends({ bucket, timezone, successCodes })` | every bucket zero-filled (dials, connected, conversations, successes, abandoned, answered; ISO instants, `YYYY-MM-DD` for day; hour and day in `timezone`, DST-aware), `best_hours` 0–23, the resolved zone, `as_of` | `trends` |
| `callerIds`, `recording`, `carrierFailures` | dials/first dials/connected per caller ID; connected/recorded; `failed` dials, in total and by `agency_calls.error_code` (`by_code`, 0014) | `health` (the abandonment series is the trend buckets' abandoned/answered) |
| `asOf` | `as_of` and `pending_buckets` (marked, not yet recomputed) | every range section |
| `agentStateSeconds` | per agent: online, available (reserved folded in), on call, wrap-up, break by reason | `activity.agents` (not rollup: events) |
| `agentsOnlinePeak({ bucket, timezone })` | peak agents online per trend bucket, zero-filled | `trends` (not rollup: events) |
| `callbackTiming({ now })` | for callbacks whose booked time is in range: on time (follow-up dial by `callback_at` + 15 min, early included), late, missed (never dialled and the contact closed first, or `callback_at` passed, or the campaign ended), pending future and pending due, open and overdue by owner (a closed contact's callback is never open) | `activity.callbacks` (not rollup: the callback index) |

**At scale** (`test/integration/load/insights-rollup-scale.test.ts`, `LOAD_SCALE=20`: one
campaign, 1,000,000 attempts over 30 days, 50 agents with a state change every 10 minutes; shared
dev host, best of three, 2026-11-04). The backfill marked 2,880 buckets in 0.8–1.0 s; the job drained
them in 62 s (15 batches of 200, the slowest 8.1 s); the rollup holds 2,880 headers, 143,856 agent
rows, 245,325 code rows and 41,672 facet rows. Lifetime reads: activity 250 ms, trends 241 ms
(quarter hour), 182 ms (hour), 155 ms (day), caller IDs 13 ms, recording 7 ms, carrier failures
9 ms, as-of 2 ms: each under the 300 ms budget, which the test asserts only in a `LOAD_SCALE` > 1 soak
(at the default scale it checks correctness). With one campaign in the
tables the plans are parallel sequential scans; among several campaigns each read is a range of
its table's unique index (pinned in `insights-rollup-oracle.test.ts`). The reads that are not the
rollup scale with what they read: callback timing over a lifetime of 60,000 callbacks 1.6 s,
agent state seconds over 216,000 state changes 0.8 s, the online peak by day 1.9 s. Over the
page's usual ranges (a day, a week) they read a thirtieth or a quarter of that; over 92 days of
a large floor they are the slow sections.

## Workstreams and ownership

Each runs in its own git worktree with its own `.test-env.local.json`. Migration numbers are
assigned here so parallel work never collides.

| WS | Owns | Migration |
|---|---|---|
| 0 foundation | `agent_reopened` on attempts, `dials_placed` on contacts and its trigger, the read indexes | 0011 |
| A defects and start-recording | stats `contacts_connected`, `created_by` from the actor, config-change and upload audit, stale comments | none |
| B rollup | the rollup tables, the dirty-bucket trigger and job, backfill, the range read functions | 0012 |
| C pacing history | `agency_campaign_pacing_minutes`, the pacing writer, redial-limit refusals, the reopen flag on attempts | 0013 |
| D console | the Insights tab, redirects, drill-down links, CSV, print stylesheet | none |
| E insights API | `proxy-agency-insights.routes.ts`, summary, readiness, allocation, uploads; then activity, trends, health on B and C | none |
| F drill-downs | list filters and totals so every number opens a list whose count matches | none |

## Drill-downs (WS F)

Every number links to the Contacts or Call attempts list (`apps/console/src/utils/agency/insights/links.ts`),
and both lists take `?include_total=1` (an exact `total`, counted with the list's own predicate), so the
list says "N contacts" / "N attempts" and that is the number clicked. The predicates are defined once, in
`apps/server/src/db/repositories/agency/drilldown-sql.ts` (re-exported from the repository barrel), and the
insights reads import them rather than respelling them:

- Contacts `waiting=due_now|retry|callback` (`waitingContactSql`), a partition of `pending`: due now is
  `next_attempt_at <= now()` (a due callback included); callback is later and waiting on a callback
  (`isCallbackSql`, the campaign's `callbackCodes`); retry is later and not a callback.
  `attempted=1|0` is `dials_placed > 0` (`attemptedContactSql`).
- Call attempts: `placed=1`, `dialed_from` / `dialed_to` (half-open on `dialed_at`, placed dials only,
  `dialedRangeSql`), `redial`, `agent_manual`, `agent_reopened`, `caller_id`, `outcome`,
  `disposition_code`, `agent_user_id` (through the attempt's session, `attemptAgentUserSql`),
  `override_applied=1|0` (`overrideAppliedAttemptSql`; the agents table's and the allocation's
  overrides link to it). The list's
  own `from` / `to` stay inclusive on `created_at`; every insights link uses the `dialed_*` pair and
  `placed=1`.

## API (as-of-now reads)

Served by `apps/server/src/api/routes/proxy-agency-insights.routes.ts` (routes in
`proxy-agency-insights/`), assembled in `apps/server/src/agency/insights/` from
`apps/server/src/db/repositories/agency/insights-reads.repository.ts`. The roster buckets are one
definition, `insights-sql.ts`, for the summary and the contacts list's drill-down filters alike.

| Route | What | Cached |
|---|---|---|
| `GET /proxy/agency/campaigns/:id/insights/summary` | header, settings, status headline, roster | yes |
| `GET /proxy/agency/campaigns/:id/insights/readiness` | the draft checklist | no |
| `GET /proxy/agency/campaigns/:id/insights/allocation` | per-agent allocation, imbalance, at risk, history | yes |
| `GET /proxy/agency/campaigns/:id/insights/uploads` | committed uploads, newest first (at most 200), with `skipped` (rows already in the campaign, IM3) beside accepted and rejected | no |

The range reads (`activity`, `trends`, `health`) are the next section.

**Guards, in order:** session and tenant context; `agency.supervise` (account admin and up; agents
and viewers get the RBAC 403); the dialer flag `agency_dialer_enabled` (`403 feature_disabled`, the
internal handlers' body); the id is a UUID (else `404 campaign_not_found`, the same body as an
unknown id); the ownership probe (tenant and account, its 404 forwarded). The contact-assignment
flag is not checked: pacing reads the stored `assignment_mode` and owners whatever the flag says
(CA9), so the allocation shows them as stored.

**Roster buckets** (a partition; each its own predicate, `insights-sql.ts`; the principal's rule,
which WS F's drill-down filters, `drilldown-sql.ts`, also follow): due now = `pending` and
`next_attempt_at <= now()`, a callback whose time has come included; callback = `pending`,
`next_attempt_at > now()`, latest disposition a callback code that is still the latest outcome
(`isCallbackSql`); retry = `pending`, later, not a callback (`COALESCE`d, so a connected contact
with no write-up is a retry). The three sum to the pending count. On a call = `in_flight`; in
wrap-up = `connected`; completed; exhausted; suppressed (`state = 'suppressed'`) by reason: DNC,
invalid, other. `attempted` = `dials_placed > 0` (decision IN6: a ringing first dial and an
our-fault dial count). `eta_seconds` is dialling time: pending contacts ÷ contacts dialled in the
last hour that are now finished × 3600, so the clock stops while the calling window is shut.

**Reconciliation identifiers** (`check`): summary roster `contact_states_vs_total` (the ten buckets
vs `count(*)`), `attempts_per_contact_vs_attempted` (1 + 2 + 3 + 4+ vs attempted),
`waiting_vs_pending` (due now + retry + callback vs pending contacts); allocation
`allocated_plus_unassigned_vs_total` (the agent rows and the pool, as served, vs the statement's
total), `agent_buckets_vs_allocated` (every owner's roster partition vs their allocation).

**Allocation dial counters** (`redials`, `retries_reopened`, `retries_manual`, `overrides_used`,
`last_activity_at`) are the rollup's per-agent rows over the campaign's lifetime
(`allocationCountersStatement`), attributed to the agent who PLACED the dial: the rollup's attribution and
the Call attempts list's `agent_user_id` filter, so each opens a list of exactly its dials. The contact
columns are by owner; in strict mode owners dial their own contacts and the two agree (the old per-attempt
query, by owner, is kept in `insights-reads.test.ts` as the oracle they were checked equal against). The
Unassigned row's dial counters are the dials with no reserved session; an agent who dialled without being
staffed or an owner gets a row (allocated 0), so the Total row is every dial. `last_activity_at` is the
agent's newest placed dial, exact to the dial and as fresh as the rollup: the newest bucket the rollup
holds for the agent, then the newest `dialed_at` among that one bucket's dials
(`idx_agency_attempts_campaign_dialed`, walked backwards).

**Readiness `detail` keys:** `roster_uploaded` `{ rejected, duplicates, dedupe_column }` (the
latest completed non-dry-run upload; nulls without one; `dedupe_column` is the upload's duplicate
key as one label, its columns joined ` + `, null for the phone); `phone_column_mapped` `{ phone_column }`;
`outcomes_configured` `{ overrides }` (catalog entries carrying one); `calling_hours_set`
`{ window: 'HH:MM–HH:MM', timezone }`; every other check `{}`. Results: roster, phone column,
outcomes, caller IDs and staffed agents fail at none; calling hours warn while the window and the
days are still 0001's column defaults (09:00–20:00, Mon–Fri; IN7);
`contacts_allocated` passes in pool mode (count null), else counts open unassigned contacts and
fails in strict, warns in preferred; the abandonment clip warns when absent or retired; contacts on
DNC (pending contacts on a tenant-wide, account or campaign entry, the pre-dial gate's predicate)
warn above 0.

**Cost, measured** (1M-contact campaign in a 1.2M table, 900k attempts, 200k DNC entries; shared
dev host, warm cache): roster statement 0.56–0.9 s (the planner's parallel seq scan; a 200k
campaign is a Parallel Index Only Scan on `idx_agency_contacts_insights`, 0.12 s); allocation
statement 0.8 s; `allocationAttemptCounters` 1.1 s when it read every attempt (it now reads the rollup: "API (range
reads)", "Cost");
contacts on DNC 0.3 s; dial pace 0.04 s (`idx_agency_attempts_campaign_dialed`); the stats strip's
repository half 1.6–2.0 s. End to end: summary running 2.9 s, paused 0.8 s, stopped 1.3 s;
allocation 1.8 s; readiness 0.8 s. The retry preview itself (fingerprint DISTINCT) takes 5.0 s, so
`retry_matched` counts the same selection without it (0.3 s, the same answer; they differ only for
legacy rows with no stored fingerprint that duplicate one another).

**Cache** (`agency/insights/cache.ts`): in process (HTTP is served by one process, `scaling.md`),
single flight, keyed by section, campaign id, status and `updated_at` (a transition or a settings
edit misses), fresh for 5 s or four times the answer's compute time when longer (so one campaign's
insights keep the database busy at most a quarter of the time; a 1M running summary, measured at
2.5–2.9 s, is reused for ~10–12 s), at most 500 entries. The guards run on every request before it is consulted.
The allocation is read through it by one helper (`cachedAllocation` in `allocation.ts`), shared
by the allocation route, the activity read and Home's board (`GET /proxy/agency/home`, decision
B28a, `agency/home-board.ts`), which serves each campaign's `attentionAllocation` of it (overdue
callbacks, contacts held by away agents) and keeps it a minute, its staffing (`campaignStaffing`:
the allocation's own staffing and state reads, counted by `attentionStaffing`) and today's carrier
failures and recording (`rangeAttentionFigures` over `todayRange`, the console's "Today"). Those
projections live beside the board's wire in `contracts/api/agency/home.ts`, and the Overview's
attention rules read the same ones (`attentionFrom` in the console's `insights/overview.ts`), so
Home's list is the Overview's.

## API (range reads)

Served by the same family (`proxy-agency-insights/range.ts`), assembled in
`apps/server/src/agency/insights/{activity,trends,health}.ts`, the query parsed by
`agency/insights/range.ts`.

| Route | Params | What | Cached |
|---|---|---|---|
| `GET /proxy/agency/campaigns/:id/insights/activity` | `from`, `to` | calls, outcomes, callbacks, overrides, no-outcome, DNC marks, per agent | yes |
| `GET /proxy/agency/campaigns/:id/insights/trends` | `from`, `to`, `bucket` | the series (zeros included) with the online peak, best hours | yes |
| `GET /proxy/agency/campaigns/:id/insights/health` | `from`, `to` | abandonment, pre-dial blocks, caller IDs, stalls, concurrency minutes, carrier failures, recording | yes |

**Guards** are the as-of-now routes' chain, in the same order; the query is parsed AFTER it, so a
caller who may not read the campaign learns nothing from a 400.

**The range.** `from` / `to` are ISO-8601 instants with a zone (`Z` or `±HH:MM`), half-open. Both
absent is the lifetime: `created_at` to now when that is at most 92 days, else the last 92 × 24 h
ending at the served `to`, with `range.clamped: true` (decision IN12); the console labels it "Last 92
days" and its links carry that window. An explicit range over 92 days is refused. One alone keeps the
other's default. Both ends are rounded OUT to the rollup's 15-minute bucket (`from` down, `to` up:
the rollup cannot cut inside a bucket, and the bucket a mid-bucket `to` falls in is counted anyway),
`to` never past the bucket now falls in, and the served range is echoed in `range`. Every zone's
offset is a multiple of 15 minutes, so a local-day range from the console is served exactly as
asked. `range.timezone` is the campaign's zone (trends: the zone Postgres resolved).

**`bucket`** (trends only): `quarter_hour | hour | day`; absent, `hour` up to 48 h and `day` beyond
(the console's default). A series is at most 92 days of quarter hours (8,832 buckets).

**Refused** `400 { error: 'Bad Request', code: 'invalid_insights_query', message }`
(`AGENCY_INSIGHTS_QUERY_ERROR_CODE`): a malformed instant (a bare date, a wall-clock time, a day
that does not exist), `from` not before `to`, a range starting in the future, a range wider than 92
calendar days (92 × 24 h plus the hour a clock change adds), an unknown or repeated parameter, a
`bucket` outside the list or on a read that takes none, a series over the bucket limit.

**Cache:** `insights/cache.ts`, keyed as the as-of-now sections plus the served range and bucket (a
"today" whose `to` is now hits the same entry for the rest of its 15 minutes). The range reads are
not polled; the cache shares one computation between supervisors and Refresh clicks, fresh for 5 s
or four times its compute time.

**Where each block comes from:**

| Block | Source |
|---|---|
| `activity.calls`, `outcomes`, `overrides`, `no_outcome`, the agents' dial columns, `reconciliation`, `as_of` | the rollup's `activity` read: ONE `REPEATABLE READ` snapshot, so every reconciliation is checked against the numbers served beside it |
| `calls.redials.refused_at_limit` | the pacing history |
| `calls.softphone` (and `calls.softphone_calls`, its `placed`) | `agency_manual_calls` tagged to the campaign, `created_at` in range: placed, connected, reached a person and the placed calls' talk time, by the soft phone's one definition (`softphone-campaign-sql.ts`, SR2), one statement on `idx_agency_manual_calls_campaign`. Beside the dialler's figures, never in them (SR1): the console shows them as the Soft phone column of **Calls by type**, while the soft phone is on or the range holds any (SR5). Read live, not from the rollup: All calls adds these to the rollup's counts as of its `as_of`, normally seconds older |
| `calls.inbound` | `agency_inbound_calls` filed under the campaign (`campaign_id`), ended and served, `arrived_at` in range: received, answered, missed, talk time and the calls that arrived in open hours; and `open_follow_ups`, the campaign's open Missed rows **as of now, whatever the range** (the Call log's To follow up, CL27). One statement (`inbound-campaign-sql.ts`) in the Call log's own SQL for what an inbound row is (CL16), the window on `idx_agency_inbound_calls_campaign`. Beside the dialler's and the soft phone's, in neither and in no connect rate (CL7): the Inbound column of Calls by type, shown while inbound is on, the range holds any, or the campaign has calls still to follow up. Read live: the rollup is the dialler's alone (CL25) |
| `outcomes_by_type` | `outcomes` (the rollup's conversations by code, the Dialler column) beside the same codes on the soft-phone calls put through and the inbound calls answered in range (`outcomesByTypeStatement`), labelled from the campaign's current catalog (CL28). `outcomes` itself is unchanged |
| `callbacks.booked` | the rollup (by the booking dial's time) |
| `callbacks` timing classes, `by_owner` | `callbackTiming` (IN4), the callbacks whose booked time is in range |
| `callbacks.open_due_today`, `open_overdue` | as of now: the allocation's totals, through the cache under the allocation's own key (the polled allocation and this read share one computation) |
| `activity.agents[].calls_taken`, and their `dials` and `human_connects` less those calls | `insightsCallsTaken` (IN15), in the rollup read's snapshot over the buckets it holds, on a campaign that can hold pooled dials |
| `activity.agents` state seconds, `never_joined` | `agentStateSeconds` (the occupancy intervals); never joined = staffed with neither state time nor a dial in range |
| `dnc_marked` | agent DNC entries from the campaign, created in range (`idx_dnc_entries_tenant_created`): scoped to it, or the account's marks whose `origin_campaign_id` is it (SEC5, 0106: an agent's mark is the account's since then); Mark DNC presses on the station, the soft phone's and inbound's marks (a soft-phone or inbound call whose number is on the campaign's list), and (since DS8) every station outcome that suppresses, which writes the same entry; an agent's tenant-wide escalation names no campaign and is not counted, nor is an account mark of a number the account already held (no row is written) |
| `trends.buckets`, `best_hours` | the rollup's `trends` read; `agents_online_peak` from `agentsOnlinePeak`, joined on the bucket label |
| `health.abandonment.rolling_24h` | the guardrail's window for this campaign (`abandonmentWindowStatement`: ended, answered in the last 24 h; read as a day of the campaign's dials) |
| `health.abandonment.auto_pauses` | the guardrail's `agency_campaign.auto_paused` audit rows in range (at most 200): reason `abandonment_ceiling`, or none (its oldest rows); the carrier-account pause's rows (`carrier_auth`, `carrier_account_unavailable`, `carrier_refusing_calls`) share the event and are left out, as are the account hold's (`account_on_hold`, `tenant-access.md` TA7) |
| `predial_blocks`, `concurrency_limit_minutes`, `our_fault_retired`, `stalls`, `pacing_history_since` | `pacingHistory` |
| `caller_ids`, `carrier_failures`, `recording` | the rollup |
| `health.analysis` | null: not served (no index-driven read of a range's analysed calls exists; a rollup facet or an index on `agency_calls (campaign_id, created_at)` would make one) |
| `pending_buckets` (all three) | the rollup's `asOf` |

Success and override-granting codes are the campaign's CURRENT catalog (`successCodes`,
`overrideCodes` in `insights/shared.ts`), so a catalog edit re-labels history.

**System dispositions.** Two codes record an event, never the customer's outcome, and no catalog
may list them: `redialed` (a wrap-up redial moved the write-up to the redial) and `inbound_call`
(a ringing dial cancelled because its customer rang in, docs/inbound.md §5.4). An `inbound_call`
attempt was placed and rang, so it is counted wherever a placed dial is, as every other dial we
stopped before an answer is: `dials` and `/stats` `attempts`, the outcome split under `canceled`,
the caller-ID and local-hour facets, the connect rate's placed first dials, on the reserved agent's
row (the dial was theirs; nobody wrote it up). It is never an answer (so never in the abandonment
ceiling's denominator or numerator), a conversation, a human connect, a success or an outcome row
(those read conversations only). The override facet's granting code skips both system codes: the
override a later dial spent was granted by the contact's last real write-up, not by the dial its
customer superseded or the call redialled. Excluding it from the connect rate's denominator instead
would need a stored measure the rollup does not have (its first dials are `dials -
redials_placed`), and it is one dial per clash, which is rare.

**Activity reconciliation identifiers:** `outcomes_vs_dials`, `agents_dials_vs_dials`,
`agents_connected_vs_connected`, `outcome_codes_vs_conversations`,
`agents_overrides_vs_overrides_used`, `no_outcome_vs_unclassified_codes`.

**Contract changes made with these routes:**

- `running.concurrency_in_use: number | null`: null when Redis did not answer. E1's fallback (this
  campaign's live calls) is gone: a different number (one campaign, not the account) that, beside
  the account's limit, read as headroom that was not there.
- `stalls.episodes_truncated` (the newest 500 are served).
- Agent ids nullable: `activity.agents[].agent_user_id` and `overrides[].by_agent[].agent_user_id` are
  `string | null`, null being the dials with no reserved session. Null rather than a sentinel "no
  agent" row: a sentinel id would be sent as an `agent_user_id` filter (and refused as not a UUID),
  null is how `callbacks.by_owner` and `dnc_marked.by_agent` already spell "nobody", and keeping the
  row keeps `agents_dials_vs_dials` true.
- Callbacks: `pending` replaced by `pending_future` and `pending_due`, with IN4's definitions on the type.
- Freshness: `pending_buckets` beside `as_of` on all three; the page says "updating" above 0.
- "Connected": `calls.conversations`, `agents[].conversations`, `buckets[].conversations` added.
  `connected` is `/stats`' `attempts_connected` (outcome connected, not a redial), the Connected
  figure; `conversations` (a redial chain once) is the SUCCESS rate's denominator. The console's
  `successRate` takes conversations. `calls.successes` added.
- The connect rate (decision IN10) is the product's one definition, the same as `/stats`
  `connect_rate_pct` and the agent record's: human connects ÷ placed first dials. Calls and agent rows
  carry `human_connects` (first dials = dials − redials placed); trend buckets, best hours and caller
  IDs carry `human_connects` and `first_dials`. `test/integration/api/agency-connect-rate.test.ts`
  pins Insights, `/stats`, the roster and the scorecard to one number on a seed with voicemail,
  no-disposition and unwritten connects, redial chains and never-placed queued attempts.
- `range.clamped` (IN12) and `health.carrier_failures_by_code` (0014) added.
- **Calls by type** (call log P4, 2026-11-22, [`call-log.md`](call-log.md) §6): `calls.inbound`
  `{ received, answered, missed, open_follow_ups, talk_seconds, open_hours }`, `talk_seconds` on
  `calls.softphone`, and `outcomes_by_type`. The Overview and the Calls tab draw a **Calls by
  type** table (Dialler · Soft phone · Inbound · All calls), with a bar of the split above it, once a second type shows: counts,
  people reached and talk time add up, and no rate is added. The dialler and the soft phone
  together are the **Outbound connect rate** (it was "All calls connect rate", CL7). Every
  dialler figure, drill-down and reconciliation is as it was.
  `test/integration/api/agency-calls-by-type.test.ts` holds the figures to the Call log's chip
  counts for the same campaign and window.
- `calls.softphone` `{ placed, connected, human_connects }` (SR1–SR3, 2026-11-15): the tagged
  soft-phone calls by their one definition; `softphone_calls` stays, equal to `placed`.
  `test/integration/api/agency-softphone-campaign-results.test.ts` checks the counts on real rows
  (placed, ringing, never placed, voicemail, lapsed, unwritten, untagged, another campaign's,
  another tenant's, the range's two edges) and that the dialler's connect rate does not move.

**Drill-downs, end to end.** `apps/server/test/fixtures/insights-drilldowns.json` lists every number
that opens a list, the list, and its params. `test/integration/api/agency-insights-drilldowns.test.ts`
seeds a campaign in every bucket, runs the rollup job, reads the sections through `buildApp` and checks
each list's `include_total=1` total equals its number; the console's `insightsDrilldowns.test.tsx`
checks its builders send exactly those params and the sections, rendered from that run's real
responses (`insights-responses.json`), carry the link. The Connected tile's link sends `redial=0`
(outcome connected, wrap-up redials left out). The By outcome row is labelled "Connected (including
wrap-up redials)" and its link sends `outcome=connected` with no `redial` filter, so the list is every
connected dial, redials included; adding `redial=0` there would open a shorter list than the number
beside it. The line under that tile, and under the Overview connect-rate tile, is the rate's own
fraction in the Performance card's words (IN10): "N people answered, of M first dials placed", one
person and one dial agreeing, not the tile's count over dials.
The Callbacks tab links outside that table, to the account's Callbacks list (LF22, LF32), not a
contacts or attempts list: "Overdue now" opens it on the campaign's Overdue tab
(`/agency/callbacks?campaign=<id>`), the line's "due later today" on its Due later today tab
(`&due=today`), and "See the callbacks" on Overdue, or on Due later today when nothing is overdue and
something is due later. Both figures are the polled allocation's `callbacks_overdue` and
`callbacks_due_today` (the tab badge's read, every 10 s; the range read's copy only until it is in),
and the list's rows are those same sets as of its own read:
`apps/server/test/integration/agency/callbacks-list.test.ts` pages the list for each campaign and
checks it against the allocation. None of them links unless the campaign is running, stopping or
paused (`callbacksListCovers`), the only campaigns the list holds. Numbers
with no list whose total is theirs are not linked: the allocation table's callbacks per agent, today
(due before local midnight) and overdue (the Callbacks list has no owner filter),
the callbacks' open-by-owner counts and "Not dialled yet" (booked in range, due ones included), the Unassigned row's dial
counters (dials with no session), overrides by outcome (counted by the granting outcome, which no
filter selects) and carrier failures by error code (the Call attempts list has no error-code filter).
The table includes disposition rows (a redial chain carries its code only on its last attempt, so
the code's conversations and its placed attempts are the same set), caller IDs, carrier failures,
`held_by_absent` due, and the agents' and allocation's overrides. Roster "suppressed, other" sends
`suppressed_reason=max_attempts,manual,none` (`none` is a NULL reason; never stored, refused by retry
selectors). Allocation `dnc` counts `suppressedDncSql` (suppressed AND dnc), the roster's rule.

Drill-down totals at 1M attempts in one campaign, with no window and one filter (`outcome`,
`disposition_code`, `caller_id`, `redial`, `agent_manual`, `agent_reopened`, `override_applied`):
0.10–0.25 s warm or from the OS cache, so no further index is needed.

**Cost, measured** (`test/integration/load/insights-range-routes-scale.test.ts`,
`INSIGHTS_RANGE_SCALE=1 LOAD_SCALE=20`: one strict campaign, 1,000,000 attempts over 30 days by 50
agents on 200,000 owned contacts, ~60,000 callbacks, a state change every ten minutes per agent;
tables ANALYZEd as autovacuum leaves them; cold cache, best of three, shared dev host,
2026-11-04). The assembly below the guards, every read in parallel:

| Read | Lifetime (30 d) | Last 7 days | Its slow part |
|---|---|---|---|
| `activity` | 1.19 s | 0.70 s | callback timing 0.94 s / 0.28 s; agent state seconds 0.43 s / 0.43 s; the rollup read 0.11 s / 0.05 s |
| `trends` (day) | 0.97 s | 0.53 s | the online peak 1.05 s / 0.49 s (the rollup series ~0.2 s beside it) |
| `health` | 18 ms | 9 ms | none: rollup, pacing history (primary key), a day of dials |
| `allocation` | 108 ms | | the dial counters 32 ms (they replaced a 1.1 s read of every attempt) |

Every route is under 1.5 s at 1M over the lifetime, so nothing is narrowed: the slow reads run in
parallel with the rest and the answer is cached for four times its cost. They are the ones that
scale with the range (callbacks and state changes in it); over 92 days of a large floor they are
what grows. The campaign variant of the occupancy intervals plans as hash joins on analysed
tables (a seq scan of the events when one campaign is the whole table, `idx_agency_session_events_campaign_at`
among several, 0.40 s at 216,000 state changes): the nested-loop plan B saw on unanalysed tables
does not appear once statistics exist. The allocation counters' plan: the campaign's rollup agent
rows, then per agent one bucket of `idx_agency_attempts_campaign_dialed` walked backwards
(`insights-reads.test.ts` pins it).

## Predictive dialling (the Health tab)

A predictive campaign's engine, for its supervisor (`docs/predictive.md` §11's observability, read
on screen). Not a range read and not the rollup: the figures are "now" and "today", from the
campaign stats the page already polls every 10 s (`GET /proxy/agency/campaigns/:id/stats`, its
`predictive` block, `AgencyPredictiveStats` in `packages/contracts/src/agency/campaign-stats.ts`).
`null` for a power campaign, and then nothing new is shown anywhere.

**The block** (`agency/predictive/predictive-stats.ts`, assembled by the internal stats route):
- `ratio`: the brake's calls per free agent now (`PredictivePacingState.ratioNow`, 1 on a 1:1
  path), from the pacing engine of the process that serves the request; `null` when that process
  does not lead the campaign or it is not running (the brake lives in the leader's memory, PR18).
  `ceiling`, `target_abandoned_pct`, `min_agents` are the campaign's settings as the brake reads
  them; `agents_on_campaign` the floor's tally of PD9's states.
- `one_to_one_reason`: why it dials 1:1 (PD9, PD10), the stall's own reading, served here too
  because the strip shows only its top stall. The stall `predictive_one_to_one` itself now carries
  `agents_on_campaign` and `min_agents`, so the strip says "Dialling 1:1: 6 agents on the campaign,
  predictive needs 10."
- `hold_reason` (optional; added 2026-12-08, review): why the brake ITSELF holds the ratio back now
  (`PredictivePacingState.holdReasonNow`, the leader's brake state): `day_over_target` while
  today's abandoned rate is over the target (held at 1:1 until it is back under, PD8), `burst` from
  a minute check that halved the ratio (more than half of the last minute's answers abandoned,
  shown until the next check judges the minute again; an unreadable check leaves it standing);
  `null` when nothing holds it, the campaign is not running, or the process does not lead it. Before
  it, a supervisor saw a ratio of 1 with no reason and could not tell the brake's hold from a
  slow climb.
- `today`: one statement (`predictive-today.repository.ts`) over the campaign's attempts created
  since an hour before the day began, an index range on `idx_agency_attempts_keyset`
  (`predictive-today-plan.test.ts`). "Today" is the brake's day (PR19): midnight in the campaign's
  zone as Postgres names it, UTC when unusable (`brakeDayZones`), and answered and abandoned are
  the brake's counts (an integration test holds them equal to the brake's statement). Answered,
  abandoned, `abandoned_pct` (`null` under the brake's 50 answered, PD8), `no_agent_abandoned`
  (`abandon_reason = no_agent_available`), `rings_cancelled` (`surplus_cancelled`, by `dialed_at`),
  `pooled_dials` (ring first, by `dialed_at`), `pooled_bound` and `answer_to_agent_ms` (p50 and p90
  of `bridged_at − answered_at` over today's ring-first calls joined to an agent; `null` with none).
  Measured on 336,000 attempts (10 campaigns, 30 days, about 4,300 of the campaign's rows in the
  range): 11 ms warm, 21 ms cold. Read per request, not shared like the stats' SQL half.

It only reports. The campaign's dials, connect rate and 24-hour guardrail count as before: a ring
cancelled as surplus is a placed dial (PR21), a no-agent abandon an abandoned call (PD7). The
surplus dials counter (`agency_predictive_surplus_dials_total{event="placed"}`) is not on screen:
it lives in Prometheus, and the process's own count resets at a restart.

**Where it shows** (`utils/agency/predictive.ts`, one set of words for all three):
- The health strip: the 1:1 line in plain words ("Dialling 1:1: this service cannot dial
  predictively yet."). Each reason is worded once (`PREDICTIVE_REASON_CLAUSE`), and the setup's
  disabled Predictive card says the same sentence (`docs/campaign-setup.md` CS43).
- Live floor's campaign card: "Predictive · 1.6 calls per free agent (most 2)", or "Predictive,
  dialling 1:1: …" when the card's stall line names another stall (Home's board carries `predictive`,
  `AGENCY_HOME_STATS_FIELDS`); with the brake's hold after the ratio ("… (most 2). Holding back: …").
- **The brake's hold** (`holdReasonText`), under the ratio on the panel and after it on the card,
  only while running and only when no 1:1 reason outside the brake is said (that one explains the
  1:1 first): "Holding at 1:1: today’s abandoned rate is above the 2% target. It climbs again once
  the rate is back under." or "Holding back: more than half of the last minute’s answers found
  nobody free." Not on the health strip: the strip shows stalls, and a brake doing its job is not a
  stall.
- The Health tab's **Predictive dialling** panel, above Health and compliance
  (`insights/PredictiveSection.tsx`): calls per free agent (and the most; "It adjusts itself every 15
  seconds."), today's abandoned rate on the abandonment meter with the TARGET as its line, drawn in
  the meter's `target` tone: a neutral marker with no red tint past it, since a rate over the target
  is not about to pause the campaign; a rate over the target is filled amber (`--warning`, the
  brake's warning: it is holding the campaign at 1:1), never the pause limit's red ("Not judged yet" and the counts so far under 50 answered, no
  meter), the pause limit as words with its own window ("Pause limit 3%, judged over the last 24
  hours (now 1.2%), not today": a different window, never drawn on the same meter; Health and
  compliance's own meter is named the same way, "Abandonment vs 3% pause limit", and so is the
  Trends chart's line), "No agent free", "Rings
  cancelled" with how the campaign's figures count them (`RINGS_CANCELLED_COUNTING`, one line to
  change if PR21 is ruled otherwise), "Calls rung for the team" ("Rung before an agent was chosen:
  the first free agent takes the customer who answers.") and "Answer to agent" ("Usually 420 ms; 9 in
  10 within 1.3 s.": the median and the p90). The panel's words avoid the engine's own terms ("the brake", "ring first").
