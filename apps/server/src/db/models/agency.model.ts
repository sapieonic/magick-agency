// ─── Agency dialer — execution-side row shapes ──────────────────────────────
//
// Persisted shapes for the agency tables. The wire shapes live in
// src/agency/contracts.ts and are frozen; these are internal and may change.
// State vocabularies are imported from the contract rather than re-declared, so
// a DB state and a wire state can never drift apart.

import type { AgencyDiallingMode, AgencyNoAgentAction } from '@magick-agency/contracts/agency';
import type { AgencyCampaignTemplateSource } from '@magick-agency/contracts/api/agency/campaign-templates';
import type {
  AgencyAbandonReason,
  AgencyAgentState,
  AgencyAttemptOutcome,
  AgencyAttemptState,
  AgencyCallField,
  AgencyCallFieldValues,
  AgencyCampaignStatus,
  AgencyContactState,
  AgencyBreakReason,
  AgencyContextDisplay,
  AgencyAgentScript,
  AgencyPhoneDisplay,
  AgencyAgentVisibility,
  AgencyDisposition,
  AgencyManualCallDispositionSource,
  AgencyManualCallEndReason,
  AgencyManualCallOutcome,
  AgencyManualCallState,
  AgencySessionKind,
  AgencyClientKind,
  AgencyAssignmentMode,
  AgencyCallbackFallback,
  AgencyOnUnstaff,
  AgencyOutcomeDispositions,
  AgencyAutomationRule,
  AgencyOverrideKind,
  CarrierAccountPauseReason,
} from '@magick-agency/contracts/agency';

/**
 * The pauses the dialler makes when a campaign's carrier account cannot dial, or keeps
 * refusing its dials (`carrier-account-pause.ts`): `carrier_auth` (0019), the carrier
 * refused the credential; `carrier_account_unavailable` (0020), the credential is no longer
 * active; `carrier_refusing_calls` (0021, PL11), the carrier refused several dials in a row.
 * The contract's single list (`CARRIER_ACCOUNT_PAUSE_REASONS`), re-exported for the
 * model's importers.
 */
export type { CarrierAccountPauseReason };

/**
 * Retry policy keyed by outcome (`machine` included: answering-machine detection, stage 8).
 *
 * ── READ THIS BEFORE CHANGING HOW REAPED ATTEMPTS ARE RETRIED ────────────────
 *
 * **1. `orphaned` is not uniformly "never happened", and the distinction is a
 * customer-facing one.** The reaper sweeps attempts in `ringing`, `answered` and
 * `bridged` as well as `queued`/`dialing`, so a contact carrying
 * `last_outcome: 'orphaned'` may have had their phone ring — or may have held a
 * conversation — before our process died. Reaping overwrites `state`, but
 * `dialed_at`, `answered_at` and `bridged_at` **survive on the attempt row**. Use
 * them: charging a contact an attempt for a dial that never left the building is
 * unfair, and *sparing* one whose phone actually rang means calling a real person
 * more often than `max_attempts` permits.
 *
 * **2. `agency_contacts.attempt_count` is the retry budget and NOTHING else.** It
 * is deliberately **not** bumped by the reaper, because our crash must not consume
 * a customer's retry allowance — with `max_attempts: 3`, three restarts would
 * otherwise exhaust a contact and mark them `exhausted` having never been spoken
 * to. It is also no longer the source of `attempt_number`: that is derived from
 * `MAX(attempt_number)` over the attempts table (see `AgencyAttemptRepository.create`).
 * Conflating those two jobs made every reaper-recovered contact permanently
 * undialable while looking healthy. If a numbering problem ever
 * tempts you to bump this on recovery, that is the bug coming back.
 *
 * **3. A `null` outcome is possible** and is not the same as `failed`: an attempt
 * can end before it was ever classified. Key the policy defensively.
 */

export type AgencyRetryPolicy = Partial<
  Record<AgencyAttemptOutcome, { delay_minutes?: number; max_attempts: number }>
>;

export interface AgencyCampaignRecord {
  id: string;
  tenant_id: string;
  account_id: string;
  name: string;
  caller_ids: string[];
  telephony_provider: string;
  /**
   * The tenant carrier credential the campaign dials on (0002; decisions B18–B22), or
   * null for the service's own account. Held to `telephony_provider` and the tenant by a
   * composite FK; a pinned credential must be active to start or resume.
   */
  telephony_credential_id: string | null;
  calling_window_start: string;
  calling_window_end: string;
  calling_days: number[];
  default_timezone: string;
  wrapup_seconds: number;
  /**
   * Announcement played to an abandoned call before hangup.
   * NULL = hang up without a clip; the attempt is still recorded
   * `abandoned` and still counted against the rate either way.
   *
   * No FK, so a deleted announcement leaves a dangling id — the resolver treats
   * "not found" exactly as it treats NULL rather than failing the call.
   */
  abandon_announcement_id: string | null;
  wrapup_auto_return: boolean;
  /** Wrap-up redial (0008): the agent may redial the customer from wrap-up while the outcome is owed. */
  allow_wrapup_redial: boolean;
  /** Contact assignment (0009): how pacing reads `agency_contacts.assigned_user_id`. */
  assignment_mode: AgencyAssignmentMode;
  /** Contact assignment (0009): an unstaffed agent's open contacts return to the pool, or stay. */
  on_unstaff: AgencyOnUnstaff;
  /** Contact assignment (0009): minutes a due callback waits for its owner. */
  callback_owner_grace_minutes: number;
  /** Contact assignment (0009): after the grace, the callback goes to the pool, or keeps waiting. */
  callback_fallback: AgencyCallbackFallback;
  /** Agent-led retry (0009): agents may reopen the contacts they did not reach. */
  allow_agent_retry: boolean;
  /** Agent-led retry (0009): reopens allowed per contact. */
  agent_retry_rounds: number;
  /** Agent-led retry (0009): minutes since a contact's last attempt before it may be retried. */
  agent_retry_cooldown_minutes: number;
  /** Inbound calls (0024, docs/inbound.md §4.1): this campaign's customers who ring in are put through to their own agent. */
  inbound_sticky_enabled: boolean;
  /**
   * Agent station (0056, BE-2, AS6): each agent's daily target in connected calls, 1 to
   * `AGENCY_DAILY_TARGET_CALLS_MAX`; null: no target. Served on the campaign and in My day.
   */
  daily_target_calls: number | null;
  retry_policy: AgencyRetryPolicy;
  disposition_catalog: AgencyDisposition[];
  /**
   * Automatic outcomes for unanswered calls (0022, OD1–OD8): outcome → a catalog code the
   * dialer stamps on the attempt as `auto_disposition_code`. A label only. `{}` maps nothing.
   */
  outcome_dispositions: AgencyOutcomeDispositions;
  /**
   * Automation rules (0079, `docs/integrations.md` §6, MV20–MV39): what MagickVoice is asked to do
   * when a call ends a certain way or the campaign pauses, stops or completes. `[]` asks for nothing.
   */
  automation_rules: AgencyAutomationRule[];
  /** Operator-configured break codes. Empty ⇒ `DEFAULT_BREAK_REASONS`. */
  break_reasons: AgencyBreakReason[];
  context_display: AgencyContextDisplay;
  /**
   * Agent station (BE-8, 0056): the campaign's script, `{}` when it has none (the column default).
   * Written by the PATCH (`src/agency/agent-script.ts`); served on the bootstrap as `script`.
   */
  agent_script: AgencyAgentScript;
  /**
   * Agent station (AS9, 0056): how the station shows the customer's number, `full` (the column
   * default) or `masked`. Enforced by the server since AV3 (an agent is sent the number masked,
   * `agency/visibility/`). Written by the create and the PATCH (`src/agency/station-tiles.ts` checks it); served on the bootstrap as `phone_display`.
   */
  phone_display: AgencyPhoneDisplay;
  /**
   * Agent station (AS24, 0103): whether the campaign's call tones play, `true` (the column default:
   * each agent's own sound setting decides) or `false` (silent for every agent on it). Written by
   * the create and the PATCH (`src/agency/station-tiles.ts` checks it); served on the bootstrap as
   * `call_tones`.
   */
  call_tones: boolean;
  /**
   * What agents can see (docs/decisions.md AV, 0104): an object of optional keys, each read as its
   * default when absent (`src/agency/visibility/policy.ts` resolves it, the one reader). Written by
   * the create and the PATCH (`agentVisibilityIssues` checks it); `{}` on every older campaign.
   */
  agent_visibility: AgencyAgentVisibility;
  record_calls: boolean;
  analysis_profile_id: string | null;
  status: AgencyCampaignStatus;
  /**
   * Rolling-24h abandonment rate at which this campaign auto-pauses, as a
   * percentage. Defaults to
   * `DEFAULT_ABANDONMENT_CEILING_PCT`, which is the column's DEFAULT.
   *
   * `double precision`, not `numeric`, so this is genuinely a `number` — the driver
   * would otherwise hand back a string.
   */
  abandonment_ceiling_pct: number;
  /**
   * The abandonment grace, in ms (0075, AG2): how long after the carrier's answer the agent's
   * audio may connect before a call counts as abandoned. Whole seconds 1–5 (the column CHECK),
   * `DEFAULT_ABANDONMENT_GRACE_MS` (3000) by default. Stamped on each new attempt as
   * `bridge_grace_ms` (AG3); nothing else reads it to judge a call.
   */
  abandonment_grace_ms: number;
  /**
   * Predictive dialling (0096, `docs/predictive.md` §5): `power` (the default) or `predictive`.
   * The five below are read only on a predictive campaign; the conditions check (stage 3) and
   * the CHECKs hold their bounds.
   */
  dialling_mode: AgencyDiallingMode;
  /** Most calls in flight per free agent, the brake's ceiling, 1–3 (`double precision`). */
  predictive_ceiling: number;
  /** The brake's target abandoned rate, percent, under `abandonment_ceiling_pct` on a predictive campaign. */
  predictive_target_abandoned_pct: number;
  /** Below this many agents on the campaign and not on a break, dial 1:1 (PD9). */
  predictive_min_agents: number;
  /** The no-agent action (PD2): `static_audio` plays `abandon_announcement_id`. */
  no_agent_action: AgencyNoAgentAction;
  /** Answering-machine detection (PD6), off by default: the dialler asks the carrier for it on each dial (stage 8). */
  machine_detection: boolean;
  /**
   * Why the campaign is currently paused, or NULL when it is not paused.
   *
   * Six values are writable (CHECK-constrained): `supervisor`,
   * `abandonment_ceiling`, (0019) `carrier_auth`: the carrier refused the
   * campaign's credential, (0020) `carrier_account_unavailable`: the campaign's
   * credential is no longer active, and (0021) `carrier_refusing_calls`: the carrier
   * refused the campaign's dials several times in a row (PL11), and (0101) `account_on_hold`: the
   * tenant's account was put on hold (docs/tenant-access.md TA7; restore resumes nothing). The WS
   * enum's `auto_paused` is deliberately absent — its two emit sites are transient broadcasts that
   * write no row.
   */
  pause_reason: 'supervisor' | 'abandonment_ceiling' | CarrierAccountPauseReason | 'account_on_hold' | null;
  /** When the current pause began. Cleared on resume/start. */
  paused_at: Date | null;
  /**
   * The abandonment rate as measured at the instant of an auto-pause, frozen.
   * NULL for a supervisor pause.
   *
   * Never recomputed: the campaign stays paused while its 24h
   * window keeps sliding, so a live re-read would eventually render "2.1% is
   * over your 3% limit". The evidence is frozen with the decision that used it.
   */
  pause_abandonment_rate_pct: number | null;
  contacts_total: number;
  created_by: string | null;
  /**
   * The FIRST transition into `running`, ever. NULL = never started.
   *
   * **First-write-wins, enforced in SQL** (`transitionStatus` writes
   * `COALESCE(started_at, now())`), which is the point: were the routes to pass `new Date()` on
   * both `/start` AND `/resume` with `COALESCE($n, started_at)` — new value first —
   * every resume would overwrite it. A campaign paused for lunch
   * and resumed would then report a start time of 14:05 on a run that began at
   * 09:00, and the elapsed-time reading the console draws from it would be short by
   * however long the campaign had been running.
   *
   * The invariant now lives in the one statement that moves a status rather than
   * in what four call sites remember to pass, so a fifth transition route cannot
   * reintroduce it.
   */
  started_at: Date | null;
  /**
   * Entry into a TERMINAL status (`completed` or `stopped`). NULL = still live.
   *
   * It supersedes {@link completed_at} — same instant, honest
   * name. Both are written by the same CASE in the same UPDATE so they cannot
   * drift; `completed_at` is retained only because it is already on the wire.
   */
  ended_at: Date | null;
  /**
   * When Stop moved the campaign to `stopping` (0051). NULL = never stopped, or it entered
   * `stopping` before 0051. First-write-wins on the way into `stopping`, in the same statement as
   * the stamps beside it, and kept on `stopped`, so it is the instant the supervisor pressed Stop,
   * not when the drain finished ({@link ended_at}). Home's `status_changed.at` for a stopping
   * campaign (decision B28b).
   */
  stopping_at: Date | null;
  /**
   * When the campaign was archived (0063, decisions AR1–AR7), or NULL when it is not. Archiving is
   * not a status: only a `draft` or `stopped` campaign is archived (the CHECK
   * `ck_agency_campaign_archived_status`), it keeps that status, and `transitionStatus` refuses it,
   * so an archived draft cannot be started until it is restored. Written and cleared only by
   * `archive` / `unarchive`, with the two actor columns below.
   */
  archived_at: Date | null;
  /** Who archived it (the public layer's user id), or NULL. Served folded into `archived_by`. */
  archived_by_user_id: string | null;
  /** Their display name when they archived it (a snapshot), or NULL. Served folded into `archived_by`. */
  archived_by_name: string | null;
  /**
   * Whether it already shared its name with another campaign of the account when names became unique
   * (0128, CN4). Read and cleared by the database alone; never on the wire.
   */
  name_shared_before_rule?: boolean;
  /**
   * Campaign templates (0067, CT9): the template it was made from, as it was then, and where each
   * section came from (`AgencyCampaignTemplateSource`). NULL on a campaign made without the
   * feature and on a retry campaign, which copies its parent's settings, never a template (CT7):
   * not in {@link AgencyCampaignConfigColumns}. A record only: nothing at run time reads it (CT1).
   */
  template_source: AgencyCampaignTemplateSource | null;
  /**
   * LEGACY spelling of {@link ended_at}. Same value, always.
   *
   * Kept rather than dropped for the reason `agency_contacts.source_row_number`
   * is kept: it is served on a payload the console already read
   * before `ended_at` existed, and removing a field from a shipped response is a
   * breaking change.
   * It is also MISNAMED — it is stamped for `stopped` as well as `completed`, so
   * it says "completed" about a campaign a supervisor stopped, which is the defect
   * `ended_at` fixes. Read `ended_at`; this exists so nothing breaks on the way
   * there.
   */
  completed_at: Date | null;
  /**
   * The `users.id` of whoever caused the CURRENT status, or NULL. No FK: opaque
   * to the dialer tables.
   *
   * Written UNCONDITIONALLY by every transition — never COALESCE'd — because the
   * question is about the current status and "leave whatever was there" is wrong
   * for all of them: a campaign auto-paused by the abandonment guardrail must not
   * keep reporting the supervisor who started it as the cause. Same rule, same
   * reasoning, as the `pause_reason`/`paused_at` pair beside it.
   *
   * NULL means "we do not know who" — see
   * {@link AgencyCampaignTransitionRequest} for the two ways that happens and why
   * they are not separated.
   */
  last_transition_by_user_id: string | null;
  /**
   * Their display name AS THE PUBLIC API LAYER KNEW IT at the transition, or NULL.
   *
   * A snapshot, never refreshed. NULL beside a non-null
   * `last_transition_by_user_id` is a real state — an id-only actor — not a
   * missing row. Both columns are folded into the wire's
   * `last_transition_by` object by `formatAgencyCampaignResponse`.
   */
  last_transition_by_name: string | null;
  /**
   * The campaign this one was retried FROM, or NULL when it is
   * not a retry.
   *
   * `ON DELETE SET NULL`, so a retry can outlive its parent — which is why
   * `retry_generation > 0` with a NULL here is a real state and the bootstrap's
   * `retry_context` has a placeholder name for it.
   */
  parent_campaign_id: string | null;
  /**
   * The FIRST campaign in this retry chain — a denormalised grouping key so the
   * lineage strip is one indexed read rather than a recursive walk.
   *
   * ⚠️ **NULL on every generation-0 campaign**, deliberately (stamping it would need a trigger or a backfill that restamps
   * `updated_at` on every row). Every reader must spell it
   * `COALESCE(root_campaign_id, id)`; reading it bare gives a chain of one for
   * every parent.
   */
  root_campaign_id: string | null;
  /** 0 = not a retry. Bounded at the route by `RETRY_MAX_GENERATION`, not by a CHECK. */
  retry_generation: number;
  /**
   * The contact filter that produced this campaign's roster, frozen as sent:
   * a RECORD, never re-executed. NULL when `retry_generation = 0`.
   *
   * Typed `unknown` rather than `AgencyRetrySelector` on purpose: the column is
   * JSONB and holds whatever a past release wrote, so a reader must narrow it
   * rather than being handed a promise the database cannot keep.
   */
  retry_selector: unknown | null;
  /**
   * The client-minted key that made this retry's creation at-most-once.
   * NULL on every ordinary campaign and on an unkeyed retry.
   *
   * **Internal. Never served.** It is declared here because the row genuinely
   * carries it — `SELECT *` and `RETURNING *` bring it back whether or not this
   * type admits it — and leaving it off the type does not keep it off the wire,
   * it only keeps the leak invisible to the compiler.
   * `formatAgencyCampaignResponse` strips it, and `AgencyCampaignResponse`
   * `Omit`s it so removing that strip is a build error rather than a quiet
   * disclosure. See that file for why an opaque replay token is not a campaign
   * field a client should be able to read back off `GET /:id`.
   */
  retry_idempotency_key: string | null;
  created_at: Date;
  updated_at: Date;
}

/**
 * The campaigns whose imports count as this campaign's roster: itself, and for a retry its
 * lineage root, which its contacts were copied from (`knownContextColumns`).
 */
export function campaignImportLineage(campaign: Pick<AgencyCampaignRecord, 'id' | 'root_campaign_id'>): string[] {
  return campaign.root_campaign_id && campaign.root_campaign_id !== campaign.id
    ? [campaign.id, campaign.root_campaign_id]
    : [campaign.id];
}

/**
 * The campaign columns that describe HOW it dials, as opposed to how its run went.
 *
 * Derived from {@link AgencyCampaignRecord} with a `Pick` rather than written out,
 * so a renamed column is a build error here instead of a field that silently stops
 * being inherited. It exists for the retry create, which copies exactly
 * this set from the parent and then applies `config_overrides` on top.
 *
 * **What is NOT in it is the whole point.** `status`, `started_at`, `ended_at`,
 * `completed_at`, `contacts_total`, `last_transition_by_*`, `pause_reason`,
 * `paused_at` and `pause_abandonment_rate_pct` all describe the PARENT'S RUN.
 * "Copy the config columns" applied naively would carry a stale auto-pause record
 * onto a campaign that has never dialled.
 */
export type AgencyCampaignConfigColumns = Pick<
  AgencyCampaignRecord,
  | 'caller_ids'
  | 'telephony_provider'
  | 'telephony_credential_id'
  | 'calling_window_start'
  | 'calling_window_end'
  | 'calling_days'
  | 'default_timezone'
  | 'wrapup_seconds'
  | 'wrapup_auto_return'
  | 'allow_wrapup_redial'
  | 'assignment_mode'
  | 'on_unstaff'
  | 'callback_owner_grace_minutes'
  | 'callback_fallback'
  | 'allow_agent_retry'
  | 'agent_retry_rounds'
  | 'agent_retry_cooldown_minutes'
  | 'inbound_sticky_enabled'
  | 'retry_policy'
  | 'disposition_catalog'
  | 'outcome_dispositions'
  | 'automation_rules'
  | 'context_display'
  | 'break_reasons'
  | 'record_calls'
  | 'analysis_profile_id'
  | 'abandon_announcement_id'
  | 'abandonment_ceiling_pct'
  | 'abandonment_grace_ms'
  // Predictive dialling (0096, PD12): the mode and its settings.
  | 'dialling_mode'
  | 'predictive_ceiling'
  | 'predictive_target_abandoned_pct'
  | 'predictive_min_agents'
  | 'no_agent_action'
  | 'machine_detection'
>;

export interface AgencyContactRecord {
  id: string;
  campaign_id: string;
  tenant_id: string;
  account_id: string;
  phone_e164: string;
  context: Record<string, unknown>;
  /**
   * LEGACY — **no longer written**, NULL on every ingested row. Provenance is
   * `csv_line_number` because the unique index on
   * `(campaign_id, source_row_number)` (`uq_agency_contacts_source_row`) is
   * partial on NOT NULL and is still in the schema — so new rows leave it NULL
   * to sit outside it, which is what lets a second CSV top up a live campaign.
   * Do not reinstate a write.
   */
  source_row_number: number | null;
  /**
   * The row's line number in the uploaded CSV (`startLine` in `agency-csv-ingest.ts`) —
   * provenance for an operator tracing a contact back to its file line, and
   * nothing else. Never indexed and never an identity: that is `row_fingerprint`.
   * NULL when no file line is known.
   */
  csv_line_number: number | null;
  /**
   * Content identity of the row — md5 of phone + context +
   * timezone, computed in SQL at ingest. This, not `source_row_number`, is the
   * ingest-replay guard: the row number is a position in ONE file, so keying on
   * it made a second CSV's lines collide with the first's and silently discarded
   * every top-up. NULL on rows with no fingerprint and on legacy rows whose
   * content was already ambiguous — those sit outside the unique index.
   */
  row_fingerprint: string | null;
  timezone: string | null;
  state: AgencyContactState;
  /** The CUSTOMER's retry allowance. Never spent on our own faults — see below. */
  attempt_count: number;
  /**
   * Redials caused by OUR faults: an agent's
   * station socket dropping before the call bridged, or the reaper requeueing an
   * attempt whose replica died. Bounded independently of `attempt_count` by
   * `OUR_FAULT_REDIAL_BOUND`, so our failures can neither retire a customer nor
   * redial one without limit.
   */
  our_fault_attempts: number;
  last_outcome: string | null;
  last_disposition: string | null;
  next_attempt_at: Date;
  suppressed_reason: string | null;
  /**
   * The parent campaign's roster row this one was copied from when a retry
   * campaign was created, or NULL for an ordinary ingested row.
   *
   * Provenance, one hop, `ON DELETE SET NULL`. **Do not walk it to build
   * history** — that read is on the dial hot path, which is what
   * {@link root_contact_id} exists to keep cheap.
   */
  source_contact_id: string | null;
  /**
   * The FIRST roster row in this contact's retry chain — its own id for every
   * ordinary contact, stamped by `trg_agency_contacts_root`.
   *
   * The agent panel's prior attempts are read as `WHERE root_contact_id = $1`
   * across the whole lineage. Carries no foreign key on purpose.
   */
  root_contact_id: string | null;
  /** Contact assignment (0009): the owning agent's user id; null is the shared pool. */
  assigned_user_id: string | null;
  assigned_at: Date | null;
  assigned_by_user_id: string | null;
  /** Agent-led retry (0009): reopens an agent spent on this contact. */
  agent_retry_rounds_used: number;
  /**
   * Insights (0013): an agent reopened this contact and no paced dial has followed yet; the
   * next paced attempt consumes it and is stamped `agent_reopened`.
   */
  agent_reopen_pending: boolean;
  /** Outcome override (0009): the code that granted the `override_*` columns, or null. */
  override_disposition: string | null;
  /** Outcome override (0009): dials still allowed past `max_attempts`. */
  override_extra_attempts: number;
  /** Outcome override (0009): one dial before the next scheduled time. */
  override_retry_delay: boolean;
  /** Outcome override (0009): one dial outside calling hours, with a note. */
  override_calling_hours: boolean;
  override_granted_at: Date | null;
  /**
   * Promise to pay (0041, PT6): the contact's latest promise. `promise_date` is a DATE, which
   * `pg` reads as a Date at LOCAL midnight: format it with `promiseDateText`, never
   * `toISOString`. The day bounds are instants in the customer's zone; `promise_call_at` orders
   * promises by the call that recorded them; `promise_followed_up_at` is "followed up" (PT7).
   * All NULL without a promise.
   */
  promise_date: Date | string | null;
  promise_amount: string | null;
  promise_due_from: Date | null;
  promise_due_until: Date | null;
  promise_call_at: Date | null;
  promise_followed_up_at: Date | null;
  /**
   * Inbound calls (0024, docs/inbound.md §7): `'inbound'` while the customer's call-back after
   * an inbound call that reached nobody is booked; NULL otherwise. Cleared by the next settled call.
   */
  callback_source: string | null;
  /**
   * Agent station (0057, BE-3): the agent whose own outcome (or promise follow-up) booked the
   * pending call-later, and when; both NULL when none is recorded. Stamped by the disposition's
   * contact write (`releaseFromDisposition`), never on a supervisor's on-behalf save; cleared by
   * the contact's next settled call.
   */
  callback_booked_by_user_id: string | null;
  callback_booked_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface AgencyAgentSessionRecord {
  id: string;
  tenant_id: string;
  account_id: string;
  /**
   * `campaign` or `softphone` (0005, docs/softphone.md). CHECKed against
   * `campaign_id`: a soft-phone session has none, and stays in `break/soft_phone`.
   */
  kind: AgencySessionKind;
  /**
   * The app the station socket last attached from (0006): `web` or `mobile`, written by
   * every attach (`readForStationAttach`). Client-declared; display only (the floor).
   */
  client_kind: AgencyClientKind;
  /**
   * The device that holds this session's station (0035, OS3): the `device_id` a client sent on
   * the join, the soft-phone open or the token mint that last claimed it. NULL: none known, and
   * any device may claim it. Opaque and client-declared; never sent on the wire.
   */
  station_device_id: string | null;
  /**
   * Mode B (0036, IQ62): missed rings in a row; `AGENCY_INBOUND_RING_MAX_MISSES` of them end
   * `away_ring`. Reset on an answered ring and on `available`.
   */
  ring_misses: number;
  /**
   * Mode B (0036, IQ67, N1): when this absence on `away_ring` began, kept across rings and the
   * returns to `away_ring` after them; NULL off it. The reconcile's key (`away-ring.ts`); cleared on
   * every real end (`available`, `device_away`, any other break, `offline` written by a close, the
   * take-over, leaving).
   */
  away_ring_since: Date | null;
  /**
   * Need help (0052, LF4): when the agent raised the request; NULL when none. Open while
   * `help_answered_at` is NULL and it is under `AGENCY_HELP_EXPIRY_MS` old
   * (`db/repositories/agency/floor-assist.repository.ts`).
   */
  help_raised_at: Date | null;
  /** Need help: the call it was raised on (`agency_calls.id`); NULL in wrap-up. */
  help_call_id: string | null;
  /** Need help: when a supervisor answered it; NULL while open. */
  help_answered_at: Date | null;
  /** Need help: who answered it. */
  help_answered_by: string | null;
  /**
   * Need help (0059, agent station BE-9): the agent's state when the open request was raised
   * (`AgencySessionHelp.state_at_raise`); NULL when none is raised, or raised before 0059. Cleared in
   * every statement that clears `help_raised_at` (`ck_agency_agent_sessions_help_state`).
   */
  help_state: AgencyAgentState | null;
  /**
   * NULL exactly when `kind` is `softphone`. Campaign-scoped code (pacing, staffing,
   * the station join and its break routes) only ever reads campaign sessions;
   * narrow with `isCampaignSession` rather than asserting non-null.
   */
  campaign_id: string | null;
  agent_user_id: string;
  state: AgencyAgentState;
  break_reason: string | null;
  state_since: Date;
  /**
   * Agent station (0062, BE-12): the start of the break the session was on when its station went
   * (the reason-keeping `offline` from `break`), to the millisecond; NULL otherwise. The rehydrate
   * that restores the same named break carries it as `state_since`, so a break split by a drop is
   * judged once (`agent-session.repository.ts`, `sessionTransitionSql`).
   */
  suspended_break_since: Date | null;
  owner_replica: string | null;
  last_heartbeat: Date;
  joined_at: Date;
  left_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

/**
 * The station attach's session read (`readForStationAttach`): the session row, plus its
 * campaign's `assignment_mode` (null for a soft-phone session, which has no campaign), so the
 * attach reads the campaign row only when the mode needs it (contact assignment, CA3), and its
 * `dialling_mode`.
 */
export type AgencyStationAttachRecord = AgencyAgentSessionRecord & {
  campaign_assignment_mode: AgencyAssignmentMode | null;
  /** The campaign's `dialling_mode` (null for a soft-phone session): a predictive one's `ready` says so (AS21). */
  campaign_dialling_mode: AgencyDiallingMode | null;
};

/** A session on a campaign: the kind every campaign-scoped path works with. */
export type AgencyCampaignSessionRecord = AgencyAgentSessionRecord & { kind: 'campaign'; campaign_id: string };

/**
 * Narrows a session to a campaign session. The guard campaign-scoped code uses
 * where a soft-phone session cannot legitimately reach it, so the case where one
 * does is a refusal (`wrong_session_kind`) or a skip, never a NULL campaign id
 * flowing into a campaign query.
 *
 * Keyed on `campaign_id`, not `kind`: `ck_agency_agent_session_kind_campaign` makes
 * the two equivalent on every row, and `campaign_id` is the column the campaign path
 * actually needs, so a projection or a fixture that leaves `kind` out cannot turn a
 * campaign session into a refused one.
 */
export function isCampaignSession(session: AgencyAgentSessionRecord): session is AgencyCampaignSessionRecord {
  return session.campaign_id !== null;
}

export interface AgencyCallAttemptRecord {
  id: string;
  campaign_id: string;
  contact_id: string;
  tenant_id: string;
  account_id: string;
  attempt_number: number;
  webrtc_call_id: string | null;
  caller_id: string;
  reserved_agent_id: string | null;
  state: AgencyAttemptState;
  outcome: AgencyAttemptOutcome | null;
  disposition_code: string | null;
  /** The campaign's automatic outcome for an unanswered attempt (0022, OD1–OD8); not a write-up. */
  auto_disposition_code: string | null;
  notes: string | null;
  callback_at: Date | null;
  /** Promise to pay (0041, PT1): read `promise_date` through `promiseDateText`. NULL: none. */
  promise_date: Date | string | null;
  promise_amount: string | null;
  /**
   * The `users.id` of whoever recorded the disposition.
   *
   * Deliberately not the same fact as `reserved_agent_id`, which is a *session*
   * id for whoever was on the call. A supervisor writing up an agent's call sets
   * this and leaves that alone, so the conversation stays attributed to the agent
   * who had it while the write-up is attributed to whoever made it.
   */
  dispositioned_by_user_id: string | null;
  dispositioned_at: Date | null;
  /** True when the public API layer asserted `on_behalf` — step 3 of `checkActor`'s ownership rule. */
  dispositioned_on_behalf: boolean;
  dialed_at: Date | null;
  answered_at: Date | null;
  bridged_at: Date | null;
  ended_at: Date | null;
  talk_seconds: number | null;
  /** The wrap-up window OWED, copied from campaign config at wrap-up entry. */
  wrapup_seconds: number | null;
  /** When wrap-up actually began — never inferred from `ended_at`. */
  wrapup_started_at: Date | null;
  /** When it actually ended; NULL = never concluded on a seen path. */
  wrapup_ended_at: Date | null;
  /** A `WrapupResolution`; only three of the six feed the average. */
  wrapup_resolution: string | null;
  /**
   * Why an abandoned attempt reached no agent.
   *
   * NULL means **not an abandoned attempt**, not "cause unknown" — so this is
   * never a substitute for `ABANDONED_ATTEMPT_PREDICATE_SQL`, which is the
   * ratified definition and deliberately catches attempts nobody labelled.
   */
  abandon_reason: AgencyAbandonReason | null;
  /** Placed ring first with no agent reserved (predictive, 0097); the agent, if any, was picked at the answer. */
  pooled: boolean;
  /** Hung up by pacing while ringing, as surplus to the free agents (PR21, 0097). */
  surplus_cancelled: boolean;
  /**
   * The abandonment grace this attempt is judged by, in ms (0075, AG3): its campaign's
   * `abandonment_grace_ms` when the row was created, stamped by the INSERT itself and never
   * rewritten. `ABANDONED_ATTEMPT_PREDICATE_SQL` reads it; the settle site's in-process twin reads
   * the same value through `DialCommand.bridgeGraceMs`.
   */
  bridge_grace_ms: number;
  /** Wrap-up redial (0008): the attempt this one redials, or null for a paced dial. */
  redial_of_attempt_id: string | null;
  /** Wrap-up redial (0008): 0 for a paced dial; 1, 2 for the redials of one call. */
  redial_number: number;
  /** Agent-led retry (0009): the agent dialled this contact from their own list. */
  agent_manual: boolean;
  /** Insights (0011, written since 0013): the first paced dial after an agent's reopen. */
  agent_reopened: boolean;
  /** Outcome override (0009): the overrides this dial spent. */
  override_applied: AgencyOverrideKind[];
  /** Outcome override (0009): the agent's calling-hours note, or null. */
  override_note: string | null;
  created_at: Date;
  updated_at: Date;
}

/**
 * An attempt whose wrap-up lapsed with no disposition, joined to the two pieces
 * of campaign config the sweep must consult.
 *
 * The catalog and the policy are carried on the row rather than re-fetched per
 * attempt because both decisions — *was* a disposition owed, and what happens to
 * the contact now — belong to the campaign as it is configured, and one join is
 * cheaper than N lookups on a sweep that may see hundreds of rows.
 */
export interface AgencyLapsedWrapupRow extends AgencyCallAttemptRecord {
  campaign_disposition_catalog: AgencyDisposition[] | null;
  campaign_retry_policy: AgencyRetryPolicy | null;
  /** Whether the campaign has any automation rules: the sweep's hook runs only when it has (MV44). */
  campaign_has_rules: boolean;
  /**
   * The CONTACT's retry budget (`agency_contacts.attempt_count`), which is what the
   * outcome policy is evaluated against — never the attempt's own `attempt_number`.
   * The two are decoupled on purpose: `attempt_number` is derived from the
   * attempts table, so `attempt_count` is purely the budget.
   */
  contact_attempt_count: number;
}

/**
 * `agency_manual_calls`: one soft-phone dial (0005, docs/softphone.md §3). The wire
 * row is `AgencyManualCall`, which the repository builds from this and the joined
 * tag name, contact and agent name.
 */
export interface AgencyManualCallRecord {
  id: string;
  tenant_id: string;
  account_id: string;
  session_id: string;
  agent_user_id: string;
  /** The tag. No FK; NULL = untagged. */
  campaign_id: string | null;
  /** The roster match on the tag. No FK. */
  contact_id: string | null;
  /** This call moved the contact `pending → in_flight`, so its outcome settles it (SP6). */
  contact_claimed: boolean;
  /** What lapse and restart release a claim back to. */
  contact_prior_state: AgencyContactState | null;
  /** The media leg (`agency_calls.id`). No FK. */
  webrtc_call_id: string | null;
  destination_e164: string;
  caller_id: string;
  state: AgencyManualCallState;
  outcome: AgencyManualCallOutcome | null;
  end_reason: AgencyManualCallEndReason | null;
  disposition_code: string | null;
  disposition_source: AgencyManualCallDispositionSource | null;
  notes: string | null;
  callback_at: Date | null;
  /** Promise to pay (0041, PT1): read `promise_date` through `promiseDateText`. NULL: none. */
  promise_date: Date | string | null;
  promise_amount: string | null;
  fields: AgencyCallFieldValues;
  recording_requested: boolean;
  analysis_profile_id: string | null;
  /** SP1: set together with `dnc_override_entry_id` (CHECKed). */
  dnc_override_note: string | null;
  dnc_override_entry_id: string | null;
  /** SP2. */
  hours_override_note: string | null;
  /** The Missed inbound call this call was placed from (its Call back, 0069, CL1). No FK; NULL: not a call back. */
  callback_of_inbound_call_id: string | null;
  dialed_at: Date | null;
  answered_at: Date | null;
  bridged_at: Date | null;
  /** Set exactly when `state` is `ended` (CHECKed). */
  ended_at: Date | null;
  talk_seconds: number | null;
  dispositioned_by_user_id: string | null;
  dispositioned_at: Date | null;
  dispositioned_on_behalf: boolean;
  /** NULL while live or awaiting the outcome; `uq_agency_manual_call_unsettled` allows one such row per session. */
  settled_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

/**
 * `agency_softphone_settings`, one optional row per (tenant, account) (0005). No
 * row reads as the column defaults.
 */
export interface AgencySoftphoneSettingsRecord {
  id: string;
  tenant_id: string;
  account_id: string;
  /** `[]` = the built-in `AGENCY_DEFAULT_DISPOSITION_CATALOG`. JSONB array, elements unconstrained. */
  disposition_catalog: AgencyDisposition[];
  /** `[]` = none; at most `SOFTPHONE_CALL_FIELDS_MAX` (CHECKed). JSONB array, elements unconstrained. */
  call_fields: AgencyCallField[];
  analysis_profile_id: string | null;
  record_calls: boolean;
  default_caller_id: string | null;
  /** SEC1 (0105): agents may call a DNC-listed number with a note; false = supervisors only. */
  agents_may_override_dnc: boolean;
  created_at: Date;
  updated_at: Date;
}

/** One accepted row of a roster-ingest chunk. */
export interface AgencyContactInput {
  phone_e164: string;
  context?: Record<string, unknown>;
  source_row_number?: number | null;
  timezone?: string | null;
}

/** Non-terminal attempt states — what the reaper and the tick both key off. */
export const AGENCY_ATTEMPT_LIVE_STATES: readonly AgencyAttemptState[] = [
  'queued',
  'dialing',
  'ringing',
  'answered',
  'bridged',
];

/**
 * Campaign statuses from which nothing further will ever be dialed.
 *
 * Read off the transition graph in `agency-campaigns.routes.ts`, not off a
 * feeling about the words: `start` accepts `draft`/`paused`, `resume` accepts
 * `paused`, `stop` accepts `running`/`paused` — and NOTHING accepts `completed`
 * or `stopped`. Those two are one-way doors, so whatever config they still point
 * at is a record of how their calls were run, not a dependency on anything.
 *
 * ── Why the TERMINAL set and not the live one ──────────────────────────────
 *
 * The only consumer is a guard (`findLiveDependentsOnAnalysisProfile`), and a
 * guard should fail closed. Written as `NOT (status = ANY(terminal))`, a status
 * added to `AgencyCampaignStatus` tomorrow counts as live and the guard keeps
 * covering it until someone deliberately declares it terminal here. Written as
 * the live list, the same addition would silently fall out of coverage — the
 * quiet direction, and the wrong one for a check whose whole purpose is to stop
 * something breaking quietly.
 *
 * `draft` is deliberately live. Its reference has not been used yet, which makes
 * breaking it worse rather than better: the campaign fails the first time
 * somebody presses start, long after the edit that caused it.
 */
export const AGENCY_CAMPAIGN_TERMINAL_STATUSES: readonly AgencyCampaignStatus[] = [
  'completed',
  'stopped',
];

/**
 * A campaign that depends on some shared primitive.
 *
 * **Deliberately id + status and NOT `name`.** This shape crosses into the
 * `profile_in_use_by_agency_campaign` refusal body on the analysis-profile
 * routes, and campaign names are operator-authored text that discloses the
 * agency's clients and offers. The console resolves names through the campaign
 * routes.
 *
 * Status is included because it carries the severity — "it is running" and "it is
 * still a draft" call for different responses — and is a closed enum rather than
 * operator-authored text.
 *
 * **What crosses, stated exactly.** The id crosses: the refusal hands its
 * reader a UUID per dependent campaign. The judgement is that this is
 * acceptable and worth it: an opaque id discloses
 * that N campaigns exist and nothing about them, which the refusal's own count has
 * already disclosed; a name discloses the agency's clients and offers. And without
 * the ids the refusal has no remedy for a console that IS entitled to resolve
 * them. If a future reader needs the boundary tighter than that, the field to drop
 * is `id`, and the cost is that "which campaigns" becomes unanswerable from the
 * error.
 */
export interface AgencyCampaignDependent {
  id: string;
  status: AgencyCampaignStatus;
  /**
   * Present, `true`, only on an archived campaign (0063, AR1–AR7): an archived draft still
   * depends on the profile (a restore revives it), but it is not on the Campaigns page, so the
   * refusal says so rather than naming a draft nobody can find there.
   */
  archived?: true;
}
