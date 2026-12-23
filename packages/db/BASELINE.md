# Baseline schema — `migrations/0001_baseline.sql`

The database schema of Magick Agency is the baseline migration plus the numbered migrations listed
under [Later migrations](#later-migrations). This file is their inventory: the rules
they follow, every table with its purpose and columns, the unique indexes that carry invariants, the
triggers and functions, how it is tested, and the schema questions still open. Read it before
writing a repository, a migration or an import script. Column lists are generated from the SQL;
the SQL is the authority. As of 2026-11-09.

## Rules

- **One file, one transaction.** node-pg-migrate splits SQL files on
  `/^\s*--[\s-]*(up|down)\s+migration/im`; the file has exactly one of each marker, and a test
  asserts that. Later schema changes go in new numbered migrations; never edit an applied one.
- **Ids.** Every tenant, account and user id column is `UUID`. Free-form actor labels (for example
  `dnc_entries.added_by`, `agency_dnc_outbox.added_by`, `agency_calls.initiated_by`) are text.
- **Foreign keys** only where the table pairs need them; see the open questions for candidates.
- **Seed.** One reference row, `telephony_providers ('voicelink', 'VoiceLink')`. No super-admin.
  (0002 adds `plivo`, inactive; 0019 activates it; 0094 adds `twilio`, inactive; 0095 activates
  it; see below.)
- **Extension** `uuid-ossp` for `uuid_generate_v4()` defaults (`audit_logs`, `audio_files`,
  `announcements`); other ids use the built-in `gen_random_uuid()`.

## Tables

33 tables in the baseline (35 with 0002, 37 with 0005, 38 with 0009, 43 with 0012, 44 with 0013, 45 with 0018, 47 with 0023, 50 with 0024), plus monthly partitions 2026-01 to 2027-12 and a DEFAULT partition for each of the two audit tables.

| Group | Tables |
|---|---|
| Identity | `tenants`, `accounts`, `users`, `memberships`, `membership_invites`, `super_admins`, `super_admin_audit_log` |
| Phone inventory | `telephony_providers`, `phone_numbers`, `tenant_phone_assignments`, `phone_account_tags` |
| Notifications | `user_notification_preferences`, `notification_deliveries` |
| Audit | `platform_audit_log`, `audit_logs` |
| Campaign management | `dnc_entries`, `agency_ingest_jobs`, `agency_campaign_agents` |
| Settings, guard and flags | `account_settings`, `account_provider_concurrency_allocations`, `feature_flag_overrides` |
| Clips | `audio_files`, `announcements` |
| Analysis | `call_analysis_profiles`, `dialer_analysis_jobs` |
| Dialer | `agency_campaigns`, `agency_contacts`, `agency_agent_sessions`, `agency_agent_session_events`, `agency_call_attempts`, `agency_ingest_chunks`, `agency_dnc_outbox`, `agency_calls` |
| Insights rollup (0012) | `agency_insights_rollup_dirty`, `agency_insights_rollup_buckets`, `agency_insights_rollup_agents`, `agency_insights_rollup_codes`, `agency_insights_rollup_facets` |
| Pacing history (0013) | `agency_campaign_pacing_minutes` |
| Inbound calls (0024) | `agency_inbound_routes`, `agency_inbound_route_numbers`, `agency_inbound_calls` |

### Identity

**`tenants`**. A customer organisation.

Columns: `id`, `name`, `slug`, `settings`, `status`, `created_at`, `updated_at`.

**`accounts`**. An account (workspace) inside a tenant. Slug unique per tenant among active accounts (`idx_accounts_tenant_slug_active`).

Columns: `id`, `tenant_id`, `name`, `slug`, `settings`, `status`, `created_at`, `updated_at`.

**`users`**. A person, linked to Firebase by `firebase_uid`. `email_unverified` marks an address that no lookup by email may bind. `phone_number` has a placeholder default `'0000000000'`.

Columns: `id`, `firebase_uid`, `email`, `display_name`, `avatar_url`, `status`, `created_at`, `updated_at`, `phone_number`, `email_unverified`.

**`memberships`**. A user's role in a tenant, optionally scoped to one account. Revoked rows are kept (`status = 'revoked'`).

Columns: `id`, `user_id`, `tenant_id`, `account_id`, `role`, `status`, `invited_by`, `created_at`, `updated_at`.

**`membership_invites`**. An invite to a membership: sha256 `token_hash`, expiry, claim and revoke.

Columns: `id`, `membership_id`, `tenant_id`, `email`, `role`, `token_hash`, `expires_at`, `claimed_at`, `claimed_by_user_id`, `revoked_at`, `invited_by`, `created_at`.

**`super_admins`**. Super-admin accounts (own login, bcrypt hash). `is_system` admins cannot be removed. No seed row: create the first with `apps/server/scripts/create-super-admin.ts`. Two-step sign-in, the token version and the recovery codes: 0110.

Columns: `id`, `email`, `password_hash`, `name`, `status`, `created_at`, `updated_at`, `is_system`.

**`super_admin_audit_log`**. Every super-admin action.

Columns: `id`, `admin_id`, `admin_email`, `action`, `resource_type`, `resource_id`, `details`, `created_at`.

### Phone inventory

**`telephony_providers`**. Carrier providers. Seeded with one row, `('voicelink', 'VoiceLink')`.

Columns: `id`, `name`, `display_name`, `status`, `created_at`, `updated_at`.

**`phone_numbers`**. The phone-number inventory: numbers on the service's own VoiceLink account (added by a super-admin), and, from 0019, numbers synced from a tenant's own carrier account (`telephony_credential_id`).

Columns: `id`, `phone_number`, `provider_id`, `label`, `capabilities`, `region`, `max_concurrent_calls`, `status`, `notes`, `created_by`, `created_at`, `updated_at`, `pool_eligible`.

**`tenant_phone_assignments`**. Numbers assigned to tenants.

Columns: `id`, `tenant_id`, `phone_number_id`, `is_default`, `assigned_by`, `assigned_at`.

**`phone_account_tags`**. Account tags and defaults on an assignment.

Columns: `id`, `assignment_id`, `account_id`, `is_default`, `tagged_by`, `tagged_at`.

### Notifications

**`user_notification_preferences`**. Per-user overrides of the notification catalog.

Columns: `id`, `user_id`, `tenant_id`, `event_key`, `channel`, `enabled`, `frequency`, `created_at`, `updated_at`.

**`notification_deliveries`**. Claim-before-send ledger: one row per notification and recipient, so an at-least-once trigger sends one mail. `tenant_id` is in the unique key, so a person in two tenants gets both.

Columns: `id`, `event_key`, `dedupe_key`, `recipient`, `tenant_id`, `account_id`, `status`, `error`, `sent_at`, `created_at`.

### Audit

**`platform_audit_log`**. Console and admin actions (the "Console" half of the activity trail). Monthly partitions plus a DEFAULT partition. `ip_address` is `TEXT`; the timestamp column is `created_at`. Partitioned `PARTITION BY RANGE (created_at)`.

Columns: `id`, `tenant_id`, `user_id`, `action`, `resource_type`, `resource_id`, `details`, `ip_address`, `created_at`, `account_id`, `campaign_id`, `actor_type`.

**`audit_logs`**. Dialer events (the "Dialer" half). Monthly partitions plus a DEFAULT partition. `ip_address` is `INET`; the timestamp column is `timestamp`. `call_id` has no FK. Partitioned `PARTITION BY RANGE (timestamp)`.

Columns: `id`, `call_id`, `tenant_id`, `event_type`, `event_category`, `severity`, `event_data`, `request_id`, `actor`, `ip_address`, `timestamp`, `duration_ms`, `account_id`.

### Campaign management

**`dnc_entries`**. The DNC list, scoped to a tenant, an account or a campaign (decision B8).

Columns: `id`, `tenant_id`, `account_id`, `campaign_id`, `phone_e164`, `source`, `reason`, `added_by`, `created_at`; 0106 adds `origin_campaign_id`.

**`agency_ingest_jobs`**. CSV roster ingest jobs: the S3 object, column mapping, progress counters, rejected-rows export, status and errors. 0007 adds `dedupe_column` (the column whose value marks a duplicate row; see below), superseded by 0031's `dedupe_columns` (up to three columns combined).

Columns: `id`, `tenant_id`, `account_id`, `campaign_id`, `s3_key`, `file_name`, `file_size_bytes`, `phone_column`, `timezone_column`, `ignore_columns`, `default_country_code`, `dedupe_phones`, `dry_run`, `status`, `cancel_requested`, `rows_read`, `accepted`, `rejected`, `duplicates`, `rejected_by_reason`, `bytes_read`, `chunks_sent`, `chunks_total`, `headers`, `context_columns`, `rejected_s3_key`, `rejected_row_count`, `rejected_truncated`, `error_code`, `error_message`, `created_by`, `created_at`, `started_at`, `finished_at`, `updated_at`, `core_rejected_duplicate_rows`, `core_duplicate_source_rows`, `core_rejected_duplicate_rows_may_undercount`, `mode`, `replace_superseded_contacts`, `replace_superseded_uncertain`.

**`agency_campaign_agents`**. Staffing: which agents are assigned to which campaign, and when.

Columns: `id`, `tenant_id`, `account_id`, `campaign_id`, `user_id`, `assigned_by`, `assigned_at`, `unassigned_at`, `created_at`, `updated_at`.

**`agency_campaign_agent_caller_ids`** (0018). Dedicated caller IDs: one of a campaign's caller IDs given to an agent, so every dial to a contact they own on it goes out from that number (see below).

Columns: `id`, `tenant_id`, `account_id`, `campaign_id`, `user_id`, `caller_id`, `set_by_user_id`, `set_at`.

### Settings, guard and flags

**`account_settings`**. Per-account settings: `max_concurrent_calls`, `analyze_calls`, `allow_recording` (no row or NULL = off; the column comment saying NULL inherits true is superseded, see `docs/decisions.md` §4, 2026-10-10), `webrtc_max_duration_seconds` (NULL = process default; CHECK `> 0`), and the concurrency allocation mode and version.

Columns: `id`, `tenant_id`, `account_id`, `max_concurrent_calls`, `created_at`, `updated_at`, `analyze_calls`, `allow_recording`, `concurrency_allocation_mode`, `concurrency_allocation_version`, `webrtc_max_duration_seconds`.

**`account_provider_concurrency_allocations`**. Per-provider concurrency allocations for an account. Composite FK to `account_settings (tenant_id, account_id) ON DELETE RESTRICT`.

Columns: `id`, `tenant_id`, `account_id`, `telephony_provider`, `max_concurrent_calls`, `created_at`, `updated_at`.

**`feature_flag_overrides`**. Super-admin flag overrides by scope (global, tenant, account), with reason and expiry.

Columns: `id`, `flag_key`, `scope_type`, `tenant_id`, `account_id`, `value`, `reason`, `expires_at`, `created_by`, `updated_by`, `created_at`, `updated_at`.

### Clips

**`audio_files`**. Uploaded audio (abandon clips): S3 key, content type, and the PCM cache hash, rate and channels.

Columns: `id`, `tenant_id`, `name`, `slug`, `original_filename`, `content_type`, `size_bytes`, `s3_key`, `duration_seconds`, `created_at`, `updated_at`, `account_id`, `pcm_audio_hash`, `pcm_sample_rate`, `pcm_channels`.

**`announcements`**. A named clip pointing at an audio file. `type` is CHECKed to `'audio'` only (no TTS).

Columns: `id`, `tenant_id`, `name`, `type`, `audio_file_id`, `is_active`, `created_at`, `updated_at`, `account_id`.

### Analysis

**`call_analysis_profiles`**. Analysis profiles: context, custom dimensions, language hint, default and active flags, version.

Columns: `id`, `tenant_id`, `account_id`, `name`, `description`, `context`, `custom_dimensions`, `language_hint`, `is_default`, `is_active`, `version`, `created_at`, `updated_at`.

**`dialer_analysis_jobs`**. One analysis job per call: profile snapshot, status machine, attempt counters, `claim_generation` fencing, heartbeat, `analysis_audio_seconds`. Cascades from `agency_calls`. 0054 adds `vendor_refused_at` and `completed_at` (the summary delay's two sides; see below).

Columns: `id`, `call_id`, `tenant_id`, `account_id`, `profile_id`, `profile_snapshot`, `analysis_language`, `status`, `attempts`, `attempts_total`, `claim_generation`, `claimed_at`, `heartbeat_at`, `next_attempt_at`, `analysis_audio_seconds`, `error_code`, `error_message`, `created_at`, `updated_at`.

### Dialer

**`agency_campaigns`**. A campaign: caller IDs, calling window and days, timezone, wrap-up, retry policy, disposition catalog, recording, analysis profile, context display, status, break reasons, abandon announcement, abandonment ceiling and pause reason, retry lineage. `telephony_provider` defaults to `'voicelink'`. The baseline allows one running campaign per account (`uq_agency_campaign_running`); 0015 drops that index, so an account may run several (see below). 0008 adds `allow_wrapup_redial` (the wrap-up redial setting, off by default; see below). 0009 adds the contact-assignment and agent-retry settings (see below). 0019 lets `pause_reason` be `carrier_auth`, 0020 `carrier_account_unavailable`, 0021 `carrier_refusing_calls`. 0051 adds `stopping_at` (when Stop was pressed; see below).

Columns: `id`, `tenant_id`, `account_id`, `name`, `caller_ids`, `telephony_provider`, `calling_window_start`, `calling_window_end`, `calling_days`, `default_timezone`, `wrapup_seconds`, `wrapup_auto_return`, `retry_policy`, `disposition_catalog`, `record_calls`, `analysis_profile_id`, `context_display`, `status`, `contacts_total`, `created_by`, `started_at`, `completed_at`, `created_at`, `updated_at`, `break_reasons`, `abandon_announcement_id`, `abandonment_ceiling_pct`, `pause_reason`, `paused_at`, `pause_abandonment_rate_pct`, `ended_at`, `last_transition_by_user_id`, `last_transition_by_name`, `parent_campaign_id`, `root_campaign_id`, `retry_generation`, `retry_selector`, `retry_idempotency_key`.

**`agency_contacts`**. Roster contacts: E.164 phone, context, timezone, state, attempt counts, last outcome and disposition, next attempt, DNC suppression, row fingerprint, and retry lineage (`source_contact_id`, `root_contact_id`). `source_row_number` is a legacy column, not written. 0011 adds `dials_placed` (every placed dial, kept by a trigger on `agency_call_attempts`; see below).

Columns: `id`, `campaign_id`, `tenant_id`, `account_id`, `phone_e164`, `context`, `source_row_number`, `timezone`, `state`, `attempt_count`, `last_outcome`, `last_disposition`, `next_attempt_at`, `suppressed_reason`, `created_at`, `updated_at`, `our_fault_attempts`, `row_fingerprint`, `csv_line_number`, `source_contact_id`, `root_contact_id`.

**`agency_agent_sessions`**. An agent's session on a campaign: state mirror, break reason, owning replica, heartbeat. One live session per agent per tenant (`uq_agency_agent_live_tenant`); since 0035 one per agent across every tenant (`uq_agency_agent_live_agent`; 0035 also adds `station_device_id` and keeps the per-tenant index for rollback). 0005 adds `kind` and makes `campaign_id` nullable (a soft-phone session; see below). 0006 adds `client_kind` (`web | mobile`, the app the station last attached from). 0052 adds the Need help request (`help_raised_at`, `help_call_id`, `help_answered_at`, `help_answered_by`; see below).

Columns: `id`, `tenant_id`, `account_id`, `campaign_id`, `agent_user_id`, `state`, `break_reason`, `state_since`, `owner_replica`, `last_heartbeat`, `joined_at`, `left_at`, `created_at`, `updated_at`, `kind`, `client_kind`, `station_device_id`.

**`agency_agent_session_events`**. Agent state transitions, for seat-time reporting. `campaign_id` is nullable since 0005.

Columns: `id`, `session_id`, `tenant_id`, `account_id`, `campaign_id`, `agent_user_id`, `from_state`, `to_state`, `break_reason`, `at`.

**`agency_call_attempts`**. One row per dial: reserved agent, state, outcome, disposition, callback, `dialed_at` / `answered_at` / `bridged_at` / `ended_at`, talk and wrap-up seconds. One live attempt per contact (`uq_agency_attempt_live`). 0008 adds `redial_of_attempt_id` and `redial_number` (the wrap-up redial chain, one redial per attempt by `uq_agency_attempt_redial_of`) and `redialed` to `ck_agency_wrapup_resolution` (see below). 0011 adds `agent_reopened` (see below).

`outcome` has no CHECK; its vocabulary is `AgencyAttemptOutcome` (`packages/contracts/src/agency/enums.ts`): `connected`, `no_answer`, `busy`, `failed`, `machine`, `invalid`, `abandoned`, `agent_disconnected`, `orphaned`, `canceled`. **The trailing comment on the column in `0001_baseline.sql` is stale** (`connected|no_answer|busy|failed|machine|invalid|abandoned`): it omits `agent_disconnected`, `orphaned` and `canceled`, all produced, and lists `machine`, which nothing produces while answering-machine detection is out of scope. The migration is applied and is not edited; this paragraph and the union are the vocabulary.

Columns: `id`, `campaign_id`, `contact_id`, `tenant_id`, `account_id`, `attempt_number`, `webrtc_call_id`, `caller_id`, `reserved_agent_id`, `state`, `outcome`, `disposition_code`, `notes`, `callback_at`, `dialed_at`, `answered_at`, `bridged_at`, `ended_at`, `talk_seconds`, `wrapup_seconds`, `created_at`, `updated_at`, `dispositioned_by_user_id`, `dispositioned_at`, `dispositioned_on_behalf`, `wrapup_started_at`, `wrapup_ended_at`, `wrapup_resolution`, `abandon_reason`, `wrapup_resolution`.

**`agency_ingest_chunks`**. Idempotent roster chunks applied by an ingest job.

Columns: `id`, `campaign_id`, `ingest_job_id`, `chunk_index`, `idempotency_key`, `chunk_count`, `row_count`, `applied_at`, `created_at`, `rejected_duplicate_rows`, `duplicate_source_rows`.

**`agency_dnc_outbox`**. Reserved for mirroring DNC changes to the previous platform during a launch rollback window. Nothing writes it (decision B8).

Columns: `id`, `tenant_id`, `phone_e164`, `reason`, `added_by`, `status`, `attempts`, `attempts_total`, `claim_generation`, `claimed_at`, `heartbeat_at`, `next_attempt_at`, `pending_since`, `landed_at`, `error_code`, `error_message`, `created_at`, `updated_at`, `campaign_id`.

**`agency_calls`**. A bridged call: carrier ids, status and outcome, timings, recording, analysis status and result, conversation log, transcript metadata. `provider` defaults to `'voicelink'`.

Columns: `id`, `tenant_id`, `account_id`, `caller_id`, `destination_phone`, `provider`, `provider_call_id`, `status`, `outcome`, `error_code`, `error_message`, `initiated_by`, `metadata`, `answered_at`, `ended_at`, `duration_seconds`, `talk_time_seconds`, `created_at`, `updated_at`, `recording_requested`, `recording_url`, `recording_duration_seconds`, `analysis_profile_id`, `analysis_language`, `analysis_status`, `call_analysis`, `conversation_log`, `transcript_meta`, `analysis_consent`, `analysis_consent_at`, `campaign_id`, `agency_attempt_id`, `status`, `analysis_status`.

0002 adds `telephony_credential_id` and `provider_request_id`; 0005 adds `origin` and `manual_call_id`.

## Unique indexes

| Index | Table |
|---|---|
| `idx_accounts_tenant_slug_active` | `accounts` |
| `idx_memberships_user_tenant_level` | `memberships` |
| `uq_membership_invites_live` | `membership_invites` |
| `idx_tenant_phone_default` | `tenant_phone_assignments` |
| `idx_phone_account_default` | `phone_account_tags` |
| `uq_notification_deliveries_claim` | `notification_deliveries` |
| `uq_dnc_scope` | `dnc_entries` |
| `uq_agency_campaign_agent_active_campaign` | `agency_campaign_agents` |
| `uq_ff_global` | `feature_flag_overrides` |
| `uq_ff_tenant` | `feature_flag_overrides` |
| `uq_ff_account` | `feature_flag_overrides` |
| `idx_announcements_tenant_name_active` | `announcements` |
| `uq_analysis_profiles_name` | `call_analysis_profiles` |
| `uq_analysis_profiles_default` | `call_analysis_profiles` |
| `uq_agency_campaign_running` (dropped by 0015) | `agency_campaigns` |
| `uq_agency_campaign_retry_idempotency` | `agency_campaigns` |
| `uq_agency_contacts_source_row` | `agency_contacts` |
| `uq_agency_contacts_row_fingerprint` | `agency_contacts` |
| `uq_agency_agent_live_tenant` (kept by 0035 for rollback) | `agency_agent_sessions` |
| `uq_agency_agent_live_agent` (0035) | `agency_agent_sessions` |
| `uq_agency_attempt_number` | `agency_call_attempts` |
| `uq_agency_attempt_live` | `agency_call_attempts` |
| `uq_agency_ingest_chunk` | `agency_ingest_chunks` |
| `uq_dialer_analysis_jobs_call` | `dialer_analysis_jobs` |
| `uq_agency_manual_call_unsettled` (0005) | `agency_manual_calls` |
| `uq_agency_softphone_settings_account` (0005) | `agency_softphone_settings` |
| `uq_agency_call_settings_account` (0071) | `agency_call_settings` |
| `uq_agency_attempt_redial_of` (0008) | `agency_call_attempts` |
| `uq_agency_agent_caller_id_agent` (0018) | `agency_campaign_agent_caller_ids` |
| `uq_agency_agent_caller_id_number` (0018) | `agency_campaign_agent_caller_ids` |
| `uq_agency_campaign_templates_default` (0067) | `agency_campaign_templates` |

## Triggers and functions

| Trigger | When | Table | Function |
|---|---|---|---|
| `tenants_updated_at` | BEFORE UPDATE | `tenants` | `update_updated_at()` |
| `accounts_updated_at` | BEFORE UPDATE | `accounts` | `update_updated_at()` |
| `users_updated_at` | BEFORE UPDATE | `users` | `update_updated_at()` |
| `memberships_updated_at` | BEFORE UPDATE | `memberships` | `update_updated_at()` |
| `trg_telephony_providers_updated` | BEFORE UPDATE | `telephony_providers` | `update_updated_at()` |
| `trg_phone_numbers_updated` | BEFORE UPDATE | `phone_numbers` | `update_updated_at()` |
| `user_notification_preferences_updated_at` | BEFORE UPDATE | `user_notification_preferences` | `update_updated_at()` |
| `agency_ingest_jobs_updated_at` | BEFORE UPDATE | `agency_ingest_jobs` | `update_updated_at()` |
| `agency_campaign_agents_updated_at` | BEFORE UPDATE | `agency_campaign_agents` | `update_updated_at()` |
| `set_feature_flag_overrides_updated_at` | BEFORE UPDATE | `feature_flag_overrides` | `update_updated_at()` |
| `audio_files_updated_at` | BEFORE UPDATE | `audio_files` | `update_updated_at()` |
| `announcements_updated_at` | BEFORE UPDATE | `announcements` | `update_updated_at()` |
| `trg_analysis_profiles_updated_at` | BEFORE UPDATE | `call_analysis_profiles` | `update_updated_at()` |
| `trg_agency_campaigns_updated_at` | BEFORE UPDATE | `agency_campaigns` | `update_updated_at()` |
| `trg_agency_contacts_updated_at` | BEFORE UPDATE (0011: WHEN not the `dials_placed` counter's nested update) | `agency_contacts` | `update_updated_at()` |
| `trg_agency_contacts_root` | BEFORE INSERT | `agency_contacts` | `agency_contact_stamp_root()` |
| `trg_agency_agent_sessions_updated_at` | BEFORE UPDATE | `agency_agent_sessions` | `update_updated_at()` |
| `trg_agency_call_attempts_updated_at` | BEFORE UPDATE | `agency_call_attempts` | `update_updated_at()` |
| `trg_agency_dnc_outbox_updated_at` | BEFORE UPDATE | `agency_dnc_outbox` | `update_updated_at()` |
| `trg_agency_calls_updated_at` | BEFORE UPDATE | `agency_calls` | `update_updated_at()` |
| `trg_dialer_analysis_jobs_updated_at` | BEFORE UPDATE | `dialer_analysis_jobs` | `update_updated_at()` |
| `trg_agency_manual_calls_updated_at` (0005) | BEFORE UPDATE | `agency_manual_calls` | `update_updated_at()` |
| `trg_agency_softphone_settings_updated_at` (0005) | BEFORE UPDATE | `agency_softphone_settings` | `update_updated_at()` |
| `trg_agency_call_settings_updated_at` (0071) | BEFORE UPDATE | `agency_call_settings` | `update_updated_at()` |
| `trg_agency_attempts_dial_placed_insert` (0011) | AFTER INSERT, WHEN `NEW.dialed_at IS NOT NULL` | `agency_call_attempts` | `agency_attempt_count_placed_dial()` |
| `trg_agency_attempts_dial_placed_update` (0011) | AFTER UPDATE OF `dialed_at`, WHEN `OLD.dialed_at IS NULL AND NEW.dialed_at IS NOT NULL` | `agency_call_attempts` | `agency_attempt_count_placed_dial()` |
| `trg_agency_attempts_insights_insert` (0012) | AFTER INSERT, FOR EACH STATEMENT, `NEW TABLE AS new_rows` | `agency_call_attempts` | `agency_insights_mark_attempt_buckets()` |
| `trg_agency_attempts_insights_update` (0012) | AFTER UPDATE, FOR EACH STATEMENT, `OLD TABLE AS old_rows NEW TABLE AS new_rows` | `agency_call_attempts` | `agency_insights_mark_attempt_buckets()` |
| `trg_agency_attempts_insights_delete` (0012) | AFTER DELETE, FOR EACH STATEMENT, `OLD TABLE AS old_rows` | `agency_call_attempts` | `agency_insights_mark_attempt_buckets()` |
| `trg_agency_calls_insights_recording_insert` (0012) | AFTER INSERT, WHEN `NEW.recording_url IS NOT NULL` | `agency_calls` | `agency_insights_mark_call_recording()` |
| `trg_agency_calls_insights_recording_update` (0012) | AFTER UPDATE OF `recording_url`, WHEN it changed | `agency_calls` | `agency_insights_mark_call_recording()` |
| `trg_agency_calls_insights_error_insert` (0014) | AFTER INSERT, WHEN `NEW.error_code IS NOT NULL` | `agency_calls` | `agency_insights_mark_call_error()` |
| `trg_agency_calls_insights_error_update` (0014) | AFTER UPDATE OF `error_code`, WHEN it changed | `agency_calls` | `agency_insights_mark_call_error()` |
| `trg_agency_contacts_insights_zone` (0012) | AFTER UPDATE OF `timezone`, WHEN it changed | `agency_contacts` | `agency_insights_mark_contact_zone()` |
| `trg_agency_campaigns_insights_zone` (0012) | AFTER UPDATE OF `default_timezone`, WHEN it changed | `agency_campaigns` | `agency_insights_mark_campaign_zone()` |
| `trg_agency_attempts_inbound_reached` (0028, 0030) | AFTER UPDATE OF `disposition_code`, WHEN it changed to a code other than `voicemail`, `no_disposition`, `redialed` on a conversation (`bridged_at IS NOT NULL OR redial_number > 0`) | `agency_call_attempts` | `agency_attempt_inbound_reached()` |
| `trg_agency_manual_calls_inbound_reached` (0028, 0030) | AFTER UPDATE OF `disposition_code`, WHEN it changed to such a code on a bridged call | `agency_manual_calls` | `agency_manual_call_inbound_reached()` |
| `trg_agency_inbound_calls_inbound_reached` (0028) | AFTER UPDATE OF `bridged_at`, WHEN it is first set | `agency_inbound_calls` | `agency_inbound_call_inbound_reached()` |

Functions:

- `update_updated_at()`: stamps `updated_at` on every update.
- `agency_contact_stamp_root()`: on insert, sets `root_contact_id = id` when the row has none, so a
  retry lineage always has a root.
- `agency_contact_row_fingerprint(VARCHAR, JSONB, VARCHAR)`: called by the ingest INSERT to fingerprint
  a roster row. It is a function only; no trigger calls it.
- `agency_attempt_count_placed_dial()` (0011): adds one to the attempt's contact's `dials_placed`.
  The two `trg_agency_attempts_dial_placed_*` triggers' WHEN clauses decide that a dial was placed.
- `agency_insights_bucket(TIMESTAMPTZ)` (0012): the insights rollup bucket of an instant, its
  15-minute UTC boundary (`date_bin` from `2000-01-01T00:00:00Z`). `IMMUTABLE`; the rollup CHECKs,
  the triggers and the server's recompute all bin with it.
- `agency_insights_mark_attempt_buckets()`, `agency_insights_mark_call_recording()`,
  `agency_insights_mark_contact_zone()`, `agency_insights_mark_campaign_zone()` (0012): append a
  dirty mark per insights bucket the write touched (see 0012 below).
- `agency_inbound_close_reached_missed(tenant, account, phone, reached_at, user)` (0028, 0030):
  closes the account's open Missed inbound rows from `phone` (matched on its digits since 0030;
  nothing for a number with no digits) that arrived by `reached_at` (`handled`,
  `handled_reason = 'reached'`, handled by `user`). Its three callers, `agency_attempt_inbound_reached()`,
  `agency_manual_call_inbound_reached()` and `agency_inbound_call_inbound_reached()`, pass the
  conversation's account, number, start and agent (see 0028 and 0030 below).

`super_admins` and `account_settings` have `updated_at` columns but no trigger.

## Partition maintenance

The migration creates monthly partitions to 2027-12 and a DEFAULT partition on each audit table.
Creating later months and dropping aged months is the runtime job
`apps/server/src/audit/audit-partition-maintenance.ts` (daily; `AUDIT_RETENTION_DAYS`, default 85).
Rows for a month with no partition land in DEFAULT; a month whose rows are already in DEFAULT cannot
be attached as a partition until those rows are moved.

## Later migrations

### 0002 — `migrations/0002_telephony_credentials.sql`

Per-tenant carrier credentials (bring-your-own-carrier, decisions B18–B22).

- **Seed.** `telephony_providers ('plivo', 'Plivo', status 'inactive')`. It exists so credentials
  can reference it; it stays inactive (hidden from number creation and the concurrency editor)
  until the Plivo dial path ships.
- **`telephony_credentials`**: one row per carrier account a tenant dials on. `id`, `tenant_id`
  (→ `tenants`, RESTRICT), `provider` (→ `telephony_providers.name`), `label`, `status`
  (`active | disabled | invalid | revoked`), `account_ref` (the carrier's public account id),
  `public_config` (JSONB object, never a URL or host), `secret_version`, `secret_hint` (last four
  characters), `verified_at`, `last_error`, `created_by` / `updated_by` (→ `super_admins`),
  `created_at`, `updated_at`, `revoked_at`, `shredded_at`. CHECKs: `revoked_at` set exactly when
  revoked; a shredded row is revoked with no hint; non-blank label and account_ref; JSONB object.
  Rows are never deleted.
- **`telephony_credential_secrets`**: the sealed secret, one row per version. PK
  `(credential_id, secret_version)`; `secret_ciphertext`, `wrapped_dek`, `kek_id`
  (scheme-prefixed, e.g. `env:v1`), `created_at`, `retired_at` (NULL = current). Retired versions
  are pruned after the rotation grace; a revoked credential's rows are deleted (crypto-shred).
- **Repository** (`src/repositories/telephony-credential.repository.ts`). `shredIfIdle(id,
  postEndHoldSeconds)` refuses while any call pinned to the credential is non-terminal
  (`WEBRTC_NON_TERMINAL_STATUSES`, bound as a parameter) or ended (`COALESCE(ended_at,
  updated_at)`) within the hold; the server passes `WEBHOOK_TOKEN_POST_END_GRACE_SECONDS` (2 h,
  Q6). `findRevokedUnshredded(hold, limit)` lists only credentials that pass the same check, so
  ones a call still needs cannot fill the page and starve the rest. `markVerified(id, version,
  updatedBy)` is one statement pinned to the checked version: it re-activates `invalid`, leaves
  `disabled` disabled but clears its `last_error`, and is a no-op (null) on a revoked row or a
  replaced version. `findOpenableVersions` lists the versions `findOpenableSecrets` would return,
  without the ciphertext.
- **Unique indexes**: `uq_telephony_credentials_scope (id, tenant_id, provider)` (FK target);
  `uq_telephony_credentials_account (provider, account_ref) WHERE status <> 'revoked'` (one live
  registration per carrier account, across tenants); `uq_telephony_credentials_label (tenant_id,
  lower(label)) WHERE status <> 'revoked'`; `uq_telephony_credential_secrets_current
  (credential_id) WHERE retired_at IS NULL`.
- **Trigger**: `trg_telephony_credentials_updated` (`update_updated_at`).
- **New columns and composite FKs** (both `ON DELETE RESTRICT`, so a row can only pin a credential
  of its own tenant and provider):
  - `agency_campaigns.telephony_credential_id` →
    `telephony_credentials (id, tenant_id, provider)` via `(telephony_credential_id, tenant_id,
    telephony_provider)`. NULL = the service's own VoiceLink account.
  - `agency_calls.telephony_credential_id` → the same, via `(telephony_credential_id, tenant_id,
    provider)`; the credential a call was placed on, pinned at dial time.
  - `agency_calls.provider_request_id`: the carrier's dial-request id when it differs from the
    call id (Plivo `request_uuid`).
- **Down** drops the columns, FKs and tables, and deletes the `plivo` row unless a phone number
  references it.
- **Tests**: `test/integration/repositories/telephony-credential.repository.test.ts` (repository,
  CHECKs, composite FKs, rotation, revoke, the shred hold and its sweep, `markVerified`,
  `findOpenableVersions`) and the baseline suites, which pin the table
  set, the trigger list and the seed rows after both migrations.

### 0003 — `migrations/0003_agency_attempt_indexes.sql`

Indexes for the dialer's periodic reads. Checked with `EXPLAIN ANALYZE` on a seeded copy of the
schema (50 campaigns, 200k contacts, 265k attempts over 60 days, 40 live, 50 contacts in
`connected`, about 6k answered in the last 24 h):

| Change | Query | Before | After |
|---|---|---|---|
| `idx_agency_attempts_live (campaign_id)`: predicate `state IN (5 live states)` → `state <> 'ended'` | `countLive` (every pacing tick), `stats().attempts_live`, `liveByState` | BitmapAnd of `idx_agency_attempts_agent` and `idx_agency_attempts_reporting` (4,040 index rows read for 40 live) | Index Only Scan on `idx_agency_attempts_live` (40 rows) |
| new `idx_agency_attempts_answered (answered_at) WHERE answered_at IS NOT NULL` | `window24h` (every 60 s) | Parallel Seq Scan of all attempts | Bitmap Index Scan on `idx_agency_attempts_answered` |
| new `idx_agency_contacts_connected (id) WHERE state = 'connected'` | `findLapsedWrapups` (every reaper sweep) | Parallel Seq Scan of all contacts (200k), then `uq_agency_attempt_number` | Bitmap Index Scan on `idx_agency_contacts_connected` (50 rows), then `uq_agency_attempt_number` |
| drop `idx_agency_attempts_reporting (campaign_id, created_at DESC)` | everything filtering `campaign_id` (+ `created_at`) | used by the spine and by created_at range counts | the same plans on `idx_agency_attempts_keyset (campaign_id, created_at DESC, id DESC)`, same index condition |

The reaper's `state = ANY(<the five live states>)` still implies the new live predicate and keeps
using `idx_agency_attempts_live`. Plain `CREATE INDEX` (node-pg-migrate runs each file in one
transaction, where `CONCURRENTLY` is not allowed): each build holds a SHARE lock on its table,
blocking writes for the build; migrations run at container start, before the server. **Down**
restores the baseline's live predicate and `idx_agency_attempts_reporting` and drops the two new
indexes. **Tests**: `test/integration/db/attempt-indexes-migration.test.ts` (each definition, and
that the planner can use each index for its query) and the down → up inventory suite.

### 0004 — `migrations/0004_agency_contacts_in_flight_index.sql`

One index, for the reaper's stranded-contact sweep (`AgencyContactRepository.findStrandedInFlight`,
every 60 s): `idx_agency_contacts_in_flight (id) WHERE state = 'in_flight'`, the same shape as
0003's `idx_agency_contacts_connected`. The sweep drives from the few contacts in `in_flight` (one
per live call) and reads their attempts through `uq_agency_attempt_number`; without the index it
would scan every contact. Keyed on `id` rather than `updated_at`, so contact writes that only move
`updated_at` stay HOT-eligible. Plain `CREATE INDEX`, as in 0003. **Down** drops it. **Tests**:
`test/integration/db/contacts-in-flight-index-migration.test.ts` (the definition, and that the
planner can use it and `uq_agency_attempt_number` for the sweep's query) and the down → up
inventory suite.

### 0005 — `migrations/0005_softphone.sql`

The soft phone (`docs/softphone.md` §3; rulings SP1–SP7, Manas 2026-10-30): an agent dials a
typed number outside pacing, optionally logged ("tagged") to one of their campaigns.

- **`agency_agent_sessions`**: `kind VARCHAR(16) NOT NULL DEFAULT 'campaign'`; `campaign_id` DROP
  NOT NULL (the campaign FK and its cascade stay). CHECKs: `ck_agency_agent_session_kind` (`campaign
  | softphone`); `ck_agency_agent_session_kind_campaign` (`(kind = 'campaign') = (campaign_id IS NOT
  NULL)`); `ck_agency_agent_session_softphone_state` (a soft-phone session is only ever `break` or
  `offline`, so pacing can never reserve it). `uq_agency_agent_live_tenant` is unchanged and spans
  both kinds.
- **`agency_agent_session_events.campaign_id`**: DROP NOT NULL (copied from the session).
- **`agency_manual_calls`**: one row per soft-phone dial, the soft phone's audit spine. `id`,
  `tenant_id`, `account_id`, `session_id` (→ `agency_agent_sessions`, no cascade, like
  `agency_call_attempts.reserved_agent_id`), `agent_user_id`, `campaign_id` (the tag), `contact_id`
  (the roster match), `contact_claimed`, `contact_prior_state`, `webrtc_call_id`, `destination_e164`,
  `caller_id`, `state`, `outcome`, `end_reason`, `disposition_code`, `disposition_source`, `notes`,
  `callback_at`, `fields` (JSONB object), `recording_requested`, `analysis_profile_id`,
  `dnc_override_note`, `dnc_override_entry_id`, `hours_override_note`, `dialed_at`, `answered_at`,
  `bridged_at`, `ended_at`, `talk_seconds`, `dispositioned_by_user_id`, `dispositioned_at`,
  `dispositioned_on_behalf`, `settled_at`, `created_at`, `updated_at`. No FK on the tag, contact,
  leg, profile or DNC entry ids (each side purges or is deleted independently). CHECKs: `state`,
  `outcome`, `end_reason`, `disposition_source` and `contact_prior_state` vocabularies (the
  contract's `AGENCY_MANUAL_CALL_*` lists); `disposition_source = 'campaign'` exactly on a tagged
  call; a contact match only on a tag, a claim only with a contact and a prior state; override
  notes 10–500 characters after trimming, a DNC note only with its entry id; `ended_at` set exactly
  when `ended`; `settled_at` only once `ended`; `talk_seconds >= 0`. Indexes:
  `uq_agency_manual_call_unsettled (session_id) WHERE settled_at IS NULL` (one live or
  outcome-awaiting call per session; the lapse sweep reads it too); `idx_agency_manual_calls_agent
  (tenant_id, account_id, agent_user_id, created_at DESC, id DESC)` and
  `idx_agency_manual_calls_account (tenant_id, account_id, created_at DESC, id DESC)` (the two
  keyset lists); `idx_agency_manual_calls_live (account_id) WHERE state <> 'ended'` (pacing headroom
  across the account, the reapers); `idx_agency_manual_calls_campaign (campaign_id, created_at
  DESC) WHERE campaign_id IS NOT NULL`; `idx_agency_manual_calls_contact (contact_id) WHERE
  contact_id IS NOT NULL AND settled_at IS NULL` (the stranded-contact sweep and the pre-dial
  match); `idx_agency_manual_calls_contact_history (contact_id, created_at DESC, id DESC) WHERE
  contact_id IS NOT NULL` (a contact's soft-phone calls, settled included: `GET
  /softphone/calls?contact_id=`). No index on `webrtc_call_id`: nothing looks a manual call up by
  its leg. Trigger `trg_agency_manual_calls_updated_at`.
- **`agency_call_attempts`**: `idx_agency_attempts_account_live (tenant_id, account_id) WHERE state
  <> 'ended'`, the attempt half of pacing's account-wide headroom (`countLiveForAccount`, every
  tick): an index-only scan of the account's live attempts instead of a probe per campaign the
  account has ever had (~1.5 ms / 164 buffers → ~0.2 ms / 16 at 2,010 campaigns). Built with a
  plain `CREATE INDEX` over the existing rows, as 0003's.
- **`agency_calls`**: `origin VARCHAR(16) NOT NULL DEFAULT 'campaign'` (`campaign | manual`) and
  `manual_call_id UUID` (correlation, no FK). CHECKs: `ck_agency_calls_origin`;
  `ck_agency_calls_manual_correlation` (`manual_call_id` set exactly on a manual leg, whose
  `campaign_id` and `agency_attempt_id` are NULL, so no campaign aggregation counts it). Index
  `idx_agency_calls_manual_call (manual_call_id) WHERE manual_call_id IS NOT NULL`. A manual leg is
  still an agency call (SP5); `WebRtcCallScope`'s `'agency'` predicate must take it in before
  soft-phone calls are placed.
- **`agency_softphone_settings`**: one optional row per (tenant, account), for untagged calls (call
  fields apply to every call). `id`, `tenant_id`, `account_id`, `disposition_catalog` (JSONB array,
  `[]` = the built-in catalog), `call_fields` (JSONB array, at most 20), `analysis_profile_id`,
  `record_calls` (default false), `default_caller_id`, `created_at`, `updated_at`.
  `uq_agency_softphone_settings_account (tenant_id, account_id)`; trigger
  `trg_agency_softphone_settings_updated_at`. No FK to tenants/accounts, as `account_settings`.
- **Down** raises, before changing anything, while any session or session event has a NULL
  `campaign_id` (deleting soft-phone sessions would take their calls' audit trail), and while any
  manual call or `origin = 'manual'` leg exists (calls made from a campaign session switched to the
  soft phone leave no soft-phone session behind); otherwise it drops the attempts' account index,
  the settings table, the `agency_calls` columns and index, the manual-calls table, and restores
  `campaign_id NOT NULL` and drops `kind` with its CHECKs.
- **Tests**: `test/integration/db/softphone-migration.test.ts` (every CHECK from both sides, each
  vocabulary against the contract's list, the unsettled-call index, the FKs, the index definitions
  and three plans) and the baseline suites (table set, triggers, the down → up inventory, and the
  Down refusal while a soft-phone session or a switched campaign session's manual call exists).

### 0006 — `migrations/0006_agent_session_client_kind.sql`

The agent mobile app. **`agency_agent_sessions.client_kind`** `VARCHAR(16) NOT NULL DEFAULT 'web'`,
CHECK `ck_agency_agent_session_client_kind` (`web | mobile`, the contract's `AGENCY_CLIENT_KINDS`):
which app the session's station socket last attached from. Written by every station attach
(`AgencyAgentSessionRepository.readForStationAttach`, folded into the attach's own session read, and
only when it changes), so a session continued on another device follows the device. Read by the
supervisor's floor (a phone marker); station liveness reads the in-memory station entry, never this
column. Client-declared and never verified, so nothing security-relevant reads it. Every existing row
is `web`. No index (nothing filters on it). Adding a column with a constant DEFAULT does not rewrite
the table. **Down** drops the CHECK and the column. **Tests**:
`test/integration/db/agent-session-client-kind-migration.test.ts` (the column, its default, the
CHECK against the contract's list) and the down → up inventory suite.

### 0007 — `migrations/0007_ingest_dedupe_column.sql`

Roster upload, choosing the duplicate column. **`agency_ingest_jobs.dedupe_column`** `TEXT NULL`:
the header whose value marks a duplicate row in the file (for example a loan number, so one
borrower with two loans on one phone keeps both rows). Compared trimmed and case-insensitive; a
blank value is never a duplicate. NULL keeps the earlier behaviour, which `dedupe_phones` decides
(normalised phone, or none). Superseded by 0031's `dedupe_columns`, which the Up backfills from it:
nothing reads `dedupe_column` any more, and the server writes it only for a one-column key, so a
server rolled back past 0031 keeps that key. No index, no rewrite. **Down** drops the column. **Tests**:
`test/integration/db/ingest-dedupe-column-migration.test.ts` and the down → up inventory suite.

### 0008 — `migrations/0008_wrapup_redial.sql`

Wrap-up redial: an agent in wrap-up after a connected call, before saving the outcome, redials
the same customer (`POST /proxy/agency/sessions/:id/redial`, `apps/server/src/agency/wrapup-redial.ts`).

- **`agency_campaigns.allow_wrapup_redial`** `BOOLEAN NOT NULL DEFAULT false`: the campaign
  setting. Copied to a retry campaign like the other config columns.
- **`agency_call_attempts.redial_of_attempt_id`** `UUID NULL REFERENCES agency_call_attempts(id)
  ON DELETE SET NULL`: the attempt this one redials. That attempt keeps its outcome
  (`connected`) and is closed with the reserved system disposition `redialed` and
  `wrapup_resolution = 'redialed'`.
- **`agency_call_attempts.redial_number`** `SMALLINT NOT NULL DEFAULT 0`: 0 for a paced dial,
  1 and 2 for the redials of one call. The limit (`AGENCY_WRAPUP_REDIAL_LIMIT`, 2) lives in the
  contract and the server enforces it; `ck_agency_attempt_redial_number` only refuses a negative
  number, and `ck_agency_attempt_redial_link` requires a link to carry a number above 0 (the
  converse is not checked: a purged original leaves the link NULL and the number).
- **Unique index `uq_agency_attempt_redial_of`** `(redial_of_attempt_id) WHERE redial_of_attempt_id
  IS NOT NULL`: one redial per attempt, the backstop behind `beginWrapupRedial`'s row lock.
- **`ck_agency_wrapup_resolution`** re-created with `redialed`. The supervisor's average wrap-up
  does not count it.
- A redial attempt is otherwise an ordinary row: `uq_agency_attempt_live` and
  `uq_agency_attempt_number` apply, and the abandonment predicate counts it. The campaign stats
  count a redialled conversation once (at the attempt not closed `redialed`) and its redials as
  `attempts_redialed`, never as retries (`apps/server/src/db/repositories/agency/sql-fragments.ts`,
  `CONVERSATION_ATTEMPT_SQL`).

**Down** maps `redialed` resolutions to `agent_left`, restores the old CHECK, and drops the index,
the two CHECKs and the three columns. A `redialed` disposition code is left as it is (an ordinary
string to the schema). **Tests**: `test/integration/db/wrapup-redial-migration.test.ts` and the
down → up suite (`test/integration/baseline-down-up.test.ts`, including a Down over a redial chain).

### 0009 — `migrations/0009_contact_assignment.sql`

Contact assignment (supervisors assign roster contacts to agents), agent-led retry and
outcome-granted overrides.

- **`agency_campaigns`**: `assignment_mode` (`pool` default | `strict` | `preferred`), `on_unstaff`
  (`return_to_pool` default | `keep`), `callback_owner_grace_minutes` (0–10080, default 30),
  `callback_fallback` (`pool` default | `wait`), `allow_agent_retry` (default false),
  `agent_retry_rounds` (1–10, default 1), `agent_retry_cooldown_minutes` (0–10080, default 30).
  Each CHECKed (`ck_agency_campaign_*`). The defaults are today's behaviour.
- **`agency_contacts.assigned_user_id`** `UUID NULL`: the owning agent (NULL: the shared pool).
  No FK to `users`, as `agency_agent_sessions.agent_user_id`: user ids are opaque to the dialer
  and an FK would scan the roster on every user delete. `assigned_at` / `assigned_by_user_id`
  stamp it; `ck_agency_contact_assigned_at` requires `assigned_at` with an owner.
- **`agency_contacts.agent_retry_rounds_used`** `SMALLINT NOT NULL DEFAULT 0`: reopens an agent
  spent on the contact (bounded by `agent_retry_rounds`).
- **`agency_contacts.override_*`**: the latest override-granting outcome (`override_disposition`),
  what is left of it (`override_extra_attempts` 0–5, `override_retry_delay`,
  `override_calling_hours`) and `override_granted_at`. DNC has no column: never overridable.
- **Index `idx_agency_contacts_assignee`**: built by 0010 (below), not here.
- **`agency_contact_assignment_events`**: one row per contact per owner change (`from_user_id`,
  `to_user_id`, NULL = pool; `actor_user_id`, NULL = system; `reason`, CHECKed; `batch_id`
  shared by one operation, whose `platform_audit_log` row carries the same id). Cascades from the
  contact and the campaign. `ck_agency_assignment_event_moves` refuses a row that moves nothing.
- **`agency_call_attempts`**: `agent_manual` (an agent dialled the contact from their own list),
  `override_applied TEXT[]` (subset of `extra_attempts`, `retry_delay`, `calling_hours`) and
  `override_note` (10–500 characters, the calling-hours note).
- The bucket and retry-eligibility rules every read uses are SQL fragments in
  `apps/server/src/db/repositories/agency/assignment-sql.ts`.
- **Locking.** Catalog changes only, so its ACCESS EXCLUSIVE on `agency_contacts`,
  `agency_call_attempts` and `agency_campaigns` lasts milliseconds (~25 ms on 1M contacts with 1M
  attempts, against ~2 s with the scans and the index build in it). The five CHECKs on
  `agency_contacts` and `agency_call_attempts` (`ck_agency_contact_assigned_at`,
  `ck_agency_contact_agent_retry_rounds_used`, `ck_agency_contact_override_extra_attempts`,
  `ck_agency_attempt_override_applied`, `ck_agency_attempt_override_note`) are added `NOT
  VALID`: enforced on every new write, the existing rows satisfying them through the column
  defaults. The `agency_campaigns` CHECKs are validated here (one row per campaign).

**Down** drops the three attempt columns and their CHECKs, the history table, the contact columns
and the campaign settings with their CHECKs; contacts and their attempts survive, unowned.
**Tests**: `test/integration/db/contact-assignment-migration.test.ts` and the down → up suite
(`test/integration/baseline-down-up.test.ts`, including a Down with assigned contacts and their
history present, and 0009 applied alone: the five CHECKs not validated yet refusing bad writes).

### 0010 — `migrations/0010_contact_assignment_index_and_checks.sql`

The work over contact assignment's existing rows, kept out of 0009's ACCESS EXCLUSIVE. Its own
transaction: the image's runner (`apps/server/src/migrate.ts`) commits each file separately. The
node-pg-migrate CLI (`pnpm migrate:up`) puts every pending file in one transaction by default;
pass `--no-single-transaction` to it on a large roster.

- **`VALIDATE CONSTRAINT`** for the five `NOT VALID` CHECKs of 0009. Each scans its table under
  SHARE UPDATE EXCLUSIVE (reads and writes proceed); afterwards `pg_constraint.convalidated` is
  true for all. Cannot fail: rows written since 0009 were checked, older rows hold the defaults.
- **Index `idx_agency_contacts_assignee`** `(campaign_id, assigned_user_id, state,
  next_attempt_at)`: the per-agent claim, the preferred-mode pool claim (`assigned_user_id IS
  NULL`) and per-agent counts. `idx_agency_contacts_dialable` still serves the pool-mode claim.
  Plain `CREATE INDEX`, as 0003's: SHARE on `agency_contacts` while it builds (reads proceed,
  writes wait). ~0.6 s on 1M contacts, plus ~0.12–0.18 s per VALIDATE.

**Down** drops the index. The CHECKs stay validated (a constraint cannot be marked `NOT VALID`
again; 0009's Down drops them). **Tests**: `test/integration/db/contact-assignment-migration.test.ts`
(every 0009 CHECK validated, the index definition) and the down → up suite (0009 alone, then 0010
over rows that predate both).

### 0011 — `migrations/0011_insights_foundation.sql`

The shared schema of the campaign insights page (`docs/insights.md`).

- **`agency_call_attempts.agent_reopened`** `BOOLEAN NOT NULL DEFAULT false`: the dial came from
  an agent-led reopen ("Retry not reached") placed through pacing. Written by the pacing writer
  (insights workstream C); 0011 only adds the column.
- **`agency_contacts.dials_placed`** `INTEGER NOT NULL DEFAULT 0`, CHECK
  `ck_agency_contact_dials_placed` (`>= 0`): every placed dial on the contact, wrap-up redials and
  our-fault redials included (IN6). Not `attempt_count` (the customer's retry allowance) nor
  `our_fault_attempts` (the our-fault ledger). Application code never writes it.
- **Triggers** `trg_agency_attempts_dial_placed_insert` (AFTER INSERT, WHEN `NEW.dialed_at IS NOT
  NULL`) and `trg_agency_attempts_dial_placed_update` (AFTER UPDATE OF `dialed_at`, WHEN `OLD.dialed_at
  IS NULL AND NEW.dialed_at IS NOT NULL`), both calling `agency_attempt_count_placed_dial()`. One
  increment per attempt that is placed: a second write of `dialed_at` (setState's `COALESCE`) does
  not count again, an attempt never placed never counts, a deleted attempt does not decrement. The
  WHEN clauses run without calling the function, so the attempt writes that place nothing pay one
  comparison. `agency_call_attempts` is not partitioned.
- **`trg_agency_contacts_updated_at`** re-created with `WHEN (pg_trigger_depth() = 0 OR
  NEW.dials_placed IS NOT DISTINCT FROM OLD.dials_placed)`: the increment (a nested update that
  changes `dials_placed`) does not move the contact's `updated_at`, because counting a dial is not
  an edit and the reaper's stranded-contact sweep reads `updated_at` ("untouched since"). Every
  statement the server sends runs at depth 0 and is stamped as before. Down restores 0001's
  trigger.
- **Backfill**: `dials_placed` = the contact's attempts with `dialed_at` set, run between dropping
  and re-creating that trigger, so the filled contacts keep their `updated_at` too.
- **Indexes**, each with a `COMMENT ON INDEX`:
  - `idx_agency_contacts_insights` `(campaign_id, state) INCLUDE (next_attempt_at, suppressed_reason,
    attempt_count, dials_placed, last_outcome, last_disposition, assigned_user_id)`: the as-of-now
    roster buckets, allocation and headline for one campaign, as an Index Only Scan.
  - `idx_agency_attempts_campaign_dialed` `(campaign_id, dialed_at) WHERE dialed_at IS NOT NULL`:
    ranged attempt reads within one campaign and the rollup recompute. `idx_agency_attempts_billing`
    leads with `dialed_at` (a range across campaigns) and does not serve this.
  - `idx_agency_attempts_campaign_callback` `(campaign_id, callback_at) WHERE callback_at IS NOT
    NULL`: callback timing (IN4).
  - `idx_agency_session_events_campaign_at` `(campaign_id, at)` on `agency_agent_session_events`:
    the per-campaign agent state history (`idx_agency_session_events_agent` leads with the agent).
- **Locking.** One transaction, everything under ACCESS EXCLUSIVE on `agency_contacts` and
  `agency_call_attempts` (ADD COLUMN, CHECK, triggers), including the backfill and four plain
  `CREATE INDEX` builds. Production has no data yet (`docs/status.md`). Measured on 1.2M contacts
  with 1.2M attempts (800k placed), shared dev host: CHECK ~0.3 s, backfill ~115 s, builds ~4.1 s
  (contacts), ~1.0 s and ~0.2 s (attempts). On a populated database the backfill and the builds
  go in a file of their own first, as 0010 did for 0009.
- **Plans** on that seed (`EXPLAIN ANALYZE`): the bucket count for a 50k-contact campaign is an
  Index Only Scan on `idx_agency_contacts_insights` (56 ms); for the 1M-contact campaign, 83% of
  the table, the planner prefers a parallel seq scan (279 ms; the index-only scan, forced, 392 ms);
  a day of one campaign's dials in 15-minute buckets is an Index Only Scan on
  `idx_agency_attempts_campaign_dialed` (2.7 ms); a week of callbacks is a bitmap scan on
  `idx_agency_attempts_campaign_callback` (32 ms). The two dial triggers add ~0.33 ms per placed
  dial (10k `dialed_at` stamps: 4.2 s, against 0.95 s for an update that places nothing).

**Down** drops the indexes, both triggers, the function, restores 0001's
`trg_agency_contacts_updated_at`, and drops the CHECK and both columns. **Tests**:
`test/integration/db/insights-foundation-migration.test.ts` (columns and defaults, the CHECK, one
increment per placed dial including a wrap-up redial, counting leaving `updated_at` alone, the index definitions and comments, the
roster count as an Index Only Scan, the range plans, the backfill keeping `updated_at`, down then
up), the trigger list in `baseline.test.ts`, and the down → up suite.

### 0012 — `migrations/0012_insights_rollup.sql`

The campaign insights rollup (`docs/insights.md` "The rollup"): the range sections read it, never
the attempt table. A pure function of `agency_call_attempts` (plus each attempt's session agent,
contact zone and call recording), rebuilt per 15-minute UTC bucket of `dialed_at` by the server's
job, never incremented. The recompute SQL is the server's (`insights-rollup-sql.ts`), because it
is spelled from the domain's TypeScript definitions.

- **`agency_insights_bucket(TIMESTAMPTZ)`**: `date_bin('15 minutes', ts, '2000-01-01T00:00:00Z')`,
  `IMMUTABLE`, SQL-standard body. The one definition of a bucket.
- **`agency_insights_rollup_dirty`** (`id` identity PK, `campaign_id`, `bucket_start`, `marked_at`;
  CHECK `ck_agency_insights_dirty_bucket` that the bucket is aligned; index
  `idx_agency_insights_rollup_dirty_bucket (campaign_id, bucket_start)`): append-only marks. No FK
  (a campaign DELETE cascades to its attempts, whose DELETE trigger marks after the campaign row is
  gone; the job drops marks of a campaign that no longer exists). **Never upserted**: an `ON
  CONFLICT DO NOTHING` mark loses a write whose transaction commits after the job's recompute
  snapshot, and `ON CONFLICT DO UPDATE` makes every attempt write in one campaign's quarter hour
  queue on one row lock. The job deletes exactly the marks its claim saw, in the transaction that
  recomputes from a later snapshot.
- **`agency_insights_rollup_buckets`** (PK `(campaign_id, bucket_start)`, FK to `agency_campaigns`
  ON DELETE CASCADE, CHECK `ck_agency_insights_rollup_bucket`): the bucket's totals (19 BIGINT
  measures, durations in microseconds), `source_updated_at` (newest attempt `updated_at` folded
  in) and `computed_at`. Also the job's lock: two recomputes of one bucket serialize on this row.
- **`agency_insights_rollup_agents`** (`uq_… (campaign_id, bucket_start, agent_user_id) NULLS NOT
  DISTINCT`), **`agency_insights_rollup_codes`** (`uq_… (campaign_id, bucket_start, agent_user_id,
  disposition_code) NULLS NOT DISTINCT`), **`agency_insights_rollup_facets`** (`facet` CHECK
  `ck_agency_insights_rollup_facet` in `outcome`, `caller_id`, `local_hour`, `no_outcome`,
  `override`; `uq_… (campaign_id, facet, bucket_start, key, agent_user_id) NULLS NOT DISTINCT`):
  the breakdowns, each with an FK `(campaign_id, bucket_start)` to the header ON DELETE CASCADE.
  No primary keys: the unique indexes carry the invariant (one row per key) and serve the reads
  (campaign and bucket range, the facets' by facet first).
- **Triggers** (all AFTER, all appending marks): `trg_agency_attempts_insights_insert` /
  `_update` / `_delete` on `agency_call_attempts`, FOR EACH STATEMENT with transition tables (a
  trigger with transition tables takes one event and no column list), one function
  `agency_insights_mark_attempt_buckets()`: the DISTINCT old and new buckets of the statement's
  placed attempts, so moving `dialed_at` marks both and a bulk sweep writes one mark per bucket.
  `trg_agency_calls_insights_recording_insert` / `_update` (WHEN `recording_url` is set / changed;
  the attempt by `idx_agency_attempts_webrtc`), `trg_agency_contacts_insights_zone` (WHEN
  `timezone` changed; the contact's attempts by `uq_agency_attempt_number`),
  `trg_agency_campaigns_insights_zone` (WHEN `default_timezone` changed; every rolled-up bucket of
  the campaign). Sessions need none: `agent_user_id` never changes.
- **Backfill**: one mark per distinct bucket with a placed attempt, oldest first.
- **Cost**, shared dev host: the attempt triggers add ~85 µs per single-row attempt UPDATE (5,000
  updates run server-side, median of five: 0.84 s without, 1.27 s with); a 5,000-row UPDATE in one
  statement writes one mark per bucket. The backfill marked 2,880 buckets of a 1M-attempt campaign
  in 0.8–1.0 s, and the job drained them in 62 s.
- **Locking.** One transaction; CREATE TRIGGER takes SHARE ROW EXCLUSIVE on `agency_call_attempts`,
  `agency_calls`, `agency_contacts` and `agency_campaigns` until commit, with the backfill read
  under it. Production has no data yet (`docs/status.md`).
- **Tests rely on**: `test/helpers/test-db.ts`'s `truncateAll` deletes the marks its attempt
  DELETE leaves (a second statement, after the attempts DELETE trigger fires).

**Down** drops the triggers, functions, the five tables and the bucket function. **Tests**:
`test/integration/db/insights-rollup-migration.test.ts` (the bucket function, the keys and CHECKs,
each trigger marking exactly the buckets its write touched and the writes that mark nothing, a
campaign delete cascading, down then up with the backfill), the table and trigger lists in
`baseline.test.ts`, and the down → up suite. The recompute and the reads are pinned on Postgres
in `apps/server/test/integration/agency/insights-rollup-{oracle,job}.test.ts`, and at scale in
`apps/server/test/integration/load/insights-rollup-scale.test.ts`.

### 0013 — `migrations/0013_insights_pacing_history.sql`

Pacing history (IN2, `docs/insights.md`) and the reopen marker. It does not depend on 0012 (the
rollup).

- **`agency_campaign_pacing_minutes`**, primary key `(campaign_id, minute_start)`, `tenant_id`
  `UUID NOT NULL`, FK `campaign_id → agency_campaigns(id) ON DELETE CASCADE`. Fifteen additive
  `INTEGER NOT NULL DEFAULT 0` counters per campaign per UTC minute: `ticks` (pacing ticks, full or
  skipped, on a `running` campaign), `outside_hours_ticks` (of those, the campaign's own window was
  closed), `idle_no_agents | idle_no_slots | idle_no_contacts | idle_no_reservations |
  idle_no_caller_ids | idle_nothing_due` (`agency_tick_idle_total`'s reasons; one per tick, so
  their sum is at most `ticks`), `calling_hours_deferrals`, `dnc_unavailable_halts`,
  `dials_placed` (paced dials handed to the dialer), `predial_dnc_suppressed`,
  `predial_invalid_suppressed`, `our_fault_retired`, `redials_refused_at_limit`. CHECKs
  `ck_agency_pacing_minute_whole` (a whole UTC minute) and `ck_agency_pacing_minute_counts` (no
  negative counter). Written only by additive upserts (`ON CONFLICT … DO UPDATE SET x = t.x +
  EXCLUDED.x`): the pacing leader's batch every ~15 s, and single-row upserts outside the tick.
  A minute with no row was not recorded (absent, not zero). The primary key serves both reads (a
  range of one campaign's minutes; its first minute, `history_since`).
- **`agency_contacts.agent_reopen_pending`** `BOOLEAN NOT NULL DEFAULT false`: set by an agent's
  reopen, consumed by the first paced attempt insert (which is stamped `agent_reopened`, 0011),
  cleared by the agent's own dial of the contact, restored when a paced attempt is abandoned before
  its dial.
- **Locking.** A new table and one constant-default ADD COLUMN: catalog only.

**Down** drops the column and the table. **Tests**:
`test/integration/db/insights-pacing-history-migration.test.ts` (columns, key, CHECKs, the additive
upsert, the cascade, both read plans on the primary key, the marker's default, down then up), the
table list in `baseline.test.ts`, and the down → up suite.


### 0014 — `migrations/0014_insights_rollup_first_dials_carrier_errors.sql`

The rollup's connect-rate measures (decision IN10: human connects ÷ placed first dials, the same
number as `/stats` and the agent record) and carrier failures by error code (the mapping's §9).
Additive to 0012.

- **Columns**, all `BIGINT NOT NULL DEFAULT 0`: `human_connects` on
  `agency_insights_rollup_buckets` and `agency_insights_rollup_agents`; `first_dials` and
  `human_connects` on `agency_insights_rollup_facets` (the `caller_id` and `local_hour` facets;
  0 on every other facet). Buckets and agents derive first dials as dials − redials placed.
- **CHECK** `ck_agency_insights_rollup_facet` gains `carrier_error`: failed dials keyed by
  `agency_calls.error_code` (NULL key for no call row or no code).
- **Triggers** `trg_agency_calls_insights_error_insert` (WHEN `NEW.error_code IS NOT NULL`) and
  `trg_agency_calls_insights_error_update` (AFTER UPDATE OF `error_code`, WHEN it changed), function
  `agency_insights_mark_call_error()`: mark the bucket of the attempt whose `webrtc_call_id` is the
  call (`idx_agency_attempts_webrtc`). Cost: ~15 µs per error-code-changing call update (5,000
  updates, median of five: 536 ms with, 459 ms without); every other call write is excluded by the
  WHEN clauses.
- **Backfill**: one mark per existing rollup header, so the job recomputes every bucket with the
  new measures.
- **Locking.** ACCESS EXCLUSIVE on `agency_insights_rollup_facets` for the CHECK swap, SHARE ROW
  EXCLUSIVE on `agency_calls` for the triggers; one transaction.

**Down** drops the triggers and the function, deletes the `carrier_error` rows, restores the
CHECK and drops the four columns. **Tests**: `test/integration/db/insights-rollup-facets-migration.test.ts`
(the columns, the CHECK, both triggers marking the right bucket, the backfill, down then up), the
trigger list in `baseline.test.ts`, the down → up suite, and the server's rollup oracle.

### 0015 — `migrations/0015_multiple_running_campaigns.sql`

Several running campaigns per account (`docs/decisions.md`, "Several running campaigns per
account", MC4 and MC6).

- **Drops `uq_agency_campaign_running`**, the baseline's one running campaign per account. The
  account's `max_concurrent_calls` is shared between its running campaigns by the pacing round;
  Start and Resume no longer answer 409 `another_campaign_running` (the code is retired from
  `packages/contracts`). Agent exclusivity is unchanged (`uq_agency_agent_live_tenant`).
- **`idx_agency_contacts_account_live_digits`** `(tenant_id, account_id, regexp_replace(phone_e164,
  '[^0-9]', '', 'g')) WHERE state IN ('in_flight', 'connected')`: the claims' busy probe
  (`numberLiveSql`), widened from the campaign to the account so a number on a call on any of the
  account's campaigns (a retry child and its parent, two rosters sharing a number) is not
  claimed again. The key expression is `CONTACT_PHONE_DIGITS_SQL` byte for byte and the predicate
  is `LIVE_STATES_SQL`'s list, so the planner uses it for the probe; partial on the live states,
  it holds about one entry per live call.
- **Locking.** Plain `CREATE INDEX` (SHARE on `agency_contacts`, one scan of the table) and a
  catalog-only `DROP INDEX` on `agency_campaigns`; one transaction, at container start.

**Down** refuses (RAISE, nothing changed) while any account has more than one running campaign;
otherwise it drops the live-number index and recreates `uq_agency_campaign_running`. **Tests**:
`test/integration/db/multiple-running-campaigns-migration.test.ts` (the unique index gone, the new
index's definition and that the planner uses it for the probe, the refused down, down then up), the
`uq_agency_campaign_running` case in `baseline.test.ts`, and the down → up suite.

### 0016 — `migrations/0016_customer_history_indexes.sql`

Customer history: one number searched across the tenant's campaigns (`docs/customer-history.md`,
CH9).

- **`idx_agency_manual_calls_destination`** `(tenant_id, account_id, destination_e164,
  created_at DESC, id DESC)`: every soft-phone call to one number in the accounts the caller can
  see, logged to a campaign or not (an untagged call has no contact, only `destination_e164`).
  The history's timeline walks it once per visible account, keyset on `(created_at, id)` with the
  cursor in the index condition and no sort (`CUSTOMER_HISTORY_SQL.pageManualCalls`; pinned by
  `test/integration/db/customer-history-indexes-migration.test.ts` and EXPLAINed whole by the
  server's `test/integration/api/customer-history.test.ts`). `destination_e164` is already
  normalised to E.164 at pre-dial, the form the search produces.
- **Locking.** Plain `CREATE INDEX` (SHARE on `agency_manual_calls`, one scan); one transaction, at
  container start.

**Down** drops the index. **Tests**: `test/integration/db/customer-history-indexes-migration.test.ts`
(definition, the planner using it for the history's read, down then up) and the down → up suite.

### 0017 — `migrations/0017_customer_history_contacts_index.sql`

Customer history: every read bounded to a number's newest 2,000 roster rows
(`docs/customer-history.md`, CH9 and CH14).

- **`idx_agency_contacts_customer_history`** `(tenant_id, account_id, phone_e164, created_at DESC,
  id DESC) INCLUDE (campaign_id)`: a placeholder number pasted down a roster made every
  customer-history read O(roster rows). The history now covers the newest
  `CUSTOMER_HISTORY_MAX_CONTACT_ROWS` (2,000) rows of the number in the visible accounts, chosen by
  walking this index once per account newest first under a `LIMIT` (`newestContacts`,
  `CUSTOMER_HISTORY_SQL`): the walk stops at the cap, with no sort of every match. `campaign_id` is
  included so the walk can be answered from the index. `idx_agency_contacts_phone` stays (the DNC
  sweeps and the dialer's cross-campaign lookups).
- **Locking.** Plain `CREATE INDEX` (SHARE on `agency_contacts`, one scan); one transaction, at
  container start.

**Down** drops the index. **Tests**: `test/integration/db/customer-history-contacts-index-migration.test.ts`
(definition, the walk stopping at the cap on a 5,000-row placeholder among 200,000 rows, down then
up) and the down → up suite.

### 0018 — `migrations/0018_agent_caller_ids.sql`

Dedicated caller ID per agent on a campaign (`docs/decisions.md`, "Dedicated caller ID per agent",
DN1–DN10).

- **`agency_campaign_agent_caller_ids`**: `tenant_id` (FK `tenants`, CASCADE), `account_id` (the
  campaign's; no FK, as `agency_campaigns.account_id`), `campaign_id` (no FK, as
  `agency_campaign_agents.campaign_id`), `user_id` (FK `users`, CASCADE), `caller_id VARCHAR(20)`,
  `set_by_user_id` (FK `users`, SET NULL), `set_at`. `user_id` is FK'd, unlike
  `agency_contacts.assigned_user_id`: 0009's reason (a user delete scanning a million-row roster)
  does not apply to a table of one row per staffed agent per campaign, and the staffing row it
  follows cascades the same way.
- **`uq_agency_agent_caller_id_agent`** `(campaign_id, user_id)`: one number per agent on a
  campaign; the PUT replaces an agent's number with an UPSERT on it, and the dial paths' map
  read (`WHERE campaign_id = $1`) uses it. **`uq_agency_agent_caller_id_number`** `(campaign_id,
  caller_id)`: one agent per number on a campaign; a set that trips it is `caller_id_taken`.
  The same number may be dedicated on other campaigns.
- **`ck_agency_agent_caller_id_trimmed`**: stored trimmed and non-empty, so it compares with
  `usableCallerIds` (trimmed) as is.
- **`idx_agency_agent_caller_ids_user`** `(user_id)`: the user cascade and the unstaff release
  (DN7, a CTE of `returnOnUnstaff`, by agent across the campaigns whose staffing closed).
- A stored number the campaign no longer has is kept but not used: every dial re-checks it
  against the campaign's usable caller IDs (`resolveCallerId`).
- **Locking.** A new, empty table: no existing table is altered.

**Down** drops the table (every dedication is lost; contacts dial from the rotation again).
**Tests**: `test/integration/db/agent-caller-ids-migration.test.ts` (both uniqueness rules and a
number free on another campaign, the trimmed CHECK and the length, the cascades and SET NULL, the
index definitions, down then up) and the down → up suite.

### 0019 — `migrations/0019_plivo_numbers_and_carrier_pause.sql`

The Plivo dial path's schema (decisions B18–B22; docs/status.md Plivo step 4).

- **Activates** the `plivo` provider row 0002 seeded inactive: numbers, concurrency allocations
  and campaigns may name it.
- **`phone_numbers.telephony_credential_id`** (nullable UUID, FK `fk_phone_numbers_telephony_credential`
  → `telephony_credentials (id)`, RESTRICT) and the partial index
  `idx_phone_numbers_telephony_credential WHERE telephony_credential_id IS NOT NULL`: a number synced
  from a tenant's own carrier account names its credential; NULL is the service's own account. A
  plain FK, not a composite one: this table names its carrier by `provider_id` (uuid) and has no
  tenant column, so no key of `telephony_credentials` matches without a denormalised copy. The one
  writer, `phoneNumberRepository.syncForCredential`, reads the number's provider off the credential
  in SQL; it inserts the account's numbers pinned to the credential and assigns them to the
  credential's tenant with no account tag (every account of the tenant may use them, B20), refuses a
  number already registered on another credential or the service's own account (a conflict, never
  taken over), reactivates the credential's retired numbers the account lists again, and retires
  (never deletes) the ones it no longer lists; all under a `FOR NO KEY UPDATE` lock on an `active`
  credential row. `tenantPhoneAssignmentRepository.findCredentialNumbersForAccount` answers which
  caller IDs a campaign pinned to the credential may use; the account-number reads return the column.
- **`ck_agency_campaign_pause_reason`** gains `carrier_auth`: the carrier refused the campaign's
  credential.
- **Call insert** (repository, no schema change): `webrtcCallRepository.create` with a non-null
  `telephony_credential_id` writes the row only while that credential is `active`, in the INSERT
  itself (`INSERT … SELECT … WHERE EXISTS (… status = 'active' FOR SHARE)`), and otherwise throws
  `TelephonyCredentialNotActiveError` with nothing written; it also takes `provider_request_id`.
- **Locking.** A catalog-only `ADD COLUMN`, a plain `CREATE INDEX` on `phone_numbers` (small), and
  the CHECK swap on `agency_campaigns` (ACCESS EXCLUSIVE, one scan of a small table); one
  transaction, at container start.

**Down** rewrites `carrier_auth` pauses to `supervisor` (the campaign stays paused), restores the
CHECK, drops the index and the column (synced numbers stay, unlinked) and makes `plivo` inactive
again. **Tests**: `test/integration/db/plivo-numbers-migration.test.ts` (the column, its FK and
index, the CHECK, down then up), `test/integration/repositories/phone-number-sync.repository.test.ts`,
`test/integration/repositories/credential-call-insert.repository.test.ts` (including a disable and a
revoke committing while the insert waits), the seed-row case and the down → up suite.

### 0020 — `migrations/0020_carrier_account_unavailable_pause.sql`

A campaign whose carrier account went away (decisions B18–B20).

- **`ck_agency_campaign_pause_reason`** gains `carrier_account_unavailable`: the campaign's pinned
  tenant credential was disabled, marked invalid, revoked or could not be opened after the campaign
  started, so its dial was refused before the carrier (the bridge's `telephony_credential_unavailable`).
  The dialler pauses the campaign on that first refusal (`pauseForCarrierAccount`, running campaigns
  only) instead of holding the contact and cycling the roster; resume stays refused until the
  credential is active again. `carrier_auth` (0019) stays the carrier's own 401.
- **Locking.** The CHECK swap on `agency_campaigns` (ACCESS EXCLUSIVE, one scan of a small table);
  one transaction, at container start.

**Down** rewrites `carrier_account_unavailable` pauses to `carrier_auth` (still paused, still a
carrier-account pause) and restores 0019's CHECK. **Tests**:
`test/integration/db/carrier-account-unavailable-migration.test.ts` (the CHECK, down then up) and the
down → up suite.

### 0021 — `migrations/0021_carrier_refusing_calls_pause.sql`

A campaign whose carrier account keeps refusing its dials (decisions B18–B20, PL11).

- **`ck_agency_campaign_pause_reason`** gains `carrier_refusing_calls`: a campaign pinned to a
  tenant credential whose dials the carrier refused (any status but 401 and 429), or that could not
  be sent for the carrier's configuration, five times in a row with no call placed in between
  (`agency/carrier-refusal-breaker.ts`), is paused (`pauseForCarrierAccount`, running campaigns
  only) instead of spending the roster on refusals. A supervisor resumes it once the account is
  fixed at the carrier; nothing about the credential blocks the resume.
- **Locking.** The CHECK swap on `agency_campaigns` (ACCESS EXCLUSIVE, one scan of a small table);
  one transaction, at container start.

**Down** rewrites `carrier_refusing_calls` pauses to `supervisor` (still paused, resumable) and
restores 0020's CHECK. **Tests**: `test/integration/db/carrier-refusing-calls-migration.test.ts` (the
CHECK, down then up) and the down → up suite.

### 0022 — `migrations/0022_outcome_dispositions.sql`

Automatic outcomes for unanswered calls (`docs/decisions.md`, "Automatic outcomes for unanswered
calls", OD1–OD8).

- **`agency_campaigns.outcome_dispositions`** `JSONB NOT NULL DEFAULT '{}'`: outcome
  (`no_answer | busy | failed | invalid | abandoned`, `AGENCY_AUTO_DISPOSITION_OUTCOMES`) → a
  `disposition_catalog` code. `{}` maps nothing, so every existing campaign is unchanged.
  **`ck_agency_campaign_outcome_dispositions`**: a JSON object. Keys and codes are the server's
  to validate (each code names a catalog entry that neither suppresses nor is terminal).
- **`agency_call_attempts.auto_disposition_code`** `VARCHAR(50)` NULL: the code the dialer stamped
  when the attempt ended with a mapped outcome. Separate from `disposition_code` (what a person
  recorded), which every rate, agent count and wrap-up rule reads (OD4).
  **`ck_agency_attempt_auto_disposition`**: only on an attempt whose `outcome` is one of the five
  (a NULL outcome is refused too; 0098 adds `machine`, the sixth). Added **NOT VALID**: every existing row is NULL, so validating
  would scan the largest table under ACCESS EXCLUSIVE to prove nothing; enforced on every write.
- **Locking.** ADD COLUMN without a rewrite on both tables; the campaigns CHECK scans
  `agency_campaigns` once.

**Down** drops both columns and their CHECKs (mappings and stamped automatic outcomes are lost).
**Tests**: `test/integration/db/outcome-dispositions-migration.test.ts` (column shapes and
defaults, both CHECKs including the NULL outcome, a write-up beside an automatic outcome, the
NOT VALID attempts CHECK, down then up) and the down → up suite.

### 0023 — `migrations/0023_reports.sql`

Agent, campaign and account reports (`docs/reports.md`, RP1–RP16).

- **`report_runs`**: one row per run, a PDF and/or workbook about one subject over one window.
  `id`, `tenant_id` (FK `tenants`, CASCADE), `account_id` (nullable, no FK; v1 always sets it),
  `kind` (`agent | campaign | account`), `subject_id` (agent user id, campaign id or account id;
  no FK), `campaign_ids UUID[]` (account runs only, NULL = every campaign), the window twice:
  `local_from` / `local_to` (`DATE`, inclusive, in `timezone`) and `range_from` / `range_to`
  (the half-open instants read), `formats TEXT[]`, `audience` (`supervisor | self`),
  `requested_by` (no FK; NULL for a subscription's run), `email_me`, `subscription_id` (no FK:
  runs outlive their subscription) with `period_start`, `status` (`queued | assembling |
  rendering | ready | failed | expired`), `claim_generation` / `claimed_at` (assembler claim and
  fence), `render_attempt` / `sent_at` (renderer send and callback fence, RP13), `dataset_key`,
  `detail_files` (JSONB array), `files` (JSONB array of `{format, key, bytes}`), `truncated`
  (RP12), `renderer_version`, `error_code` / `error_message`, `notified_at`, `created_at`,
  `finished_at`, `expires_at`.
  CHECKs: kind, status; `self` only on an agent run (RP5); `campaign_ids` only on an account run,
  never empty; **`ck_report_runs_window`**: `range_to > range_from`, `range_to - range_from <=
  745 hours` (31 days plus the hour a clock change adds, RP2, `REPORT_MAX_STORED_WINDOW_MS`) and
  `local_to >= local_from`; formats non-empty within `pdf, xlsx`; a trimmed zone; subscription and
  period set together; non-negative counters; JSONB arrays; an error (a `ReportFailureCode`)
  exactly on a failed run; `finished_at` exactly when terminal, `expires_at` exactly when ready or
  expired.
- **`uq_report_runs_subscription_period`** `(subscription_id, period_start) WHERE subscription_id
  IS NOT NULL`: one run per subscription period (RP14); the tick inserts `ON CONFLICT DO NOTHING`
  on it, and the subscription's newest run is one backward step of it.
- **`idx_report_runs_pending`** `(status, created_at)` partial on the three pending statuses: the
  assembler's claim, the tick's reconcile, the per-tenant pending limit and the gauges.
  **`idx_report_runs_history`** `(tenant_id, account_id, created_at DESC, id DESC)`: the history
  page's keyset. **`idx_report_runs_requester`** `(requested_by, created_at DESC, id DESC)`: a
  caller's own runs and the per-user rate. **`idx_report_runs_unnotified`** `(finished_at)` on
  finished runs that email someone and are not yet handled. **`idx_report_runs_expiry`**
  `(expires_at) WHERE status = 'ready'` (RP8).
- **`report_subscriptions`**: `id`, `tenant_id` (FK, CASCADE), `account_id`, `kind`,
  `subject_id`, `cadence` (`daily | weekly | monthly`), `send_local_time TIME(0)`,
  `send_weekday` (ISO 1–7, weekly only), `send_monthday` (1–28, monthly only), `timezone`,
  `formats`, `recipient_user_ids UUID[]` (1–20), `enabled`, `next_run_at` (NULL exactly when
  disabled, `ck_report_subscriptions_enabled`), `created_by` (no FK), `created_at`,
  `updated_at` (set by the repository's UPDATE; no trigger). **`idx_report_subscriptions_due`**
  `(next_run_at) WHERE enabled`; **`idx_report_subscriptions_account`** `(tenant_id, account_id,
  created_at DESC, id DESC)`.
- **Agent-first read index** for the agent review, which reads one agent's sessions across every
  campaign: **`idx_agency_agent_sessions_agent`** `(agent_user_id, joined_at)`. No agent-first
  rollup index: the review's call figures come from the agent record's attempt reads, and such an
  index draws the allocation counters' campaign-first plan off the unique index.
- **Repositories** (server, B12): `apps/server/src/db/repositories/agency/report-run.repository.ts`
  (claims with `MATERIALIZED` + `SKIP LOCKED`, the per-tenant pending limit under a per-tenant
  advisory lock, every pipeline write fenced on `claim_generation` or `render_attempt`) and
  `report-subscription.repository.ts` (the due claim advances `next_run_at` in the transaction
  that creates the run).
- **Locking.** Two new tables; plain `CREATE INDEX` on `agency_agent_sessions` (SHARE, one
  scan); one transaction, at container start.

**Down** drops the index and both tables (every run record and subscription is lost; files stay
in S3 until their lifecycle). **Tests**: `test/integration/db/reports-migration.test.ts` (columns,
every CHECK including the 745-hour cap at its boundary, the unique period, the cascade, index
definitions, the planner using the agent-first index, down then up), the server's
`test/integration/agency/report-run-repository.test.ts` and
`report-subscription-repository.test.ts`, the table set in `baseline.test.ts` and the down → up
suite.

### 0024 — `migrations/0024_inbound.sql`

Inbound calls on Plivo numbers (`docs/inbound.md` §9, IB1–IB8): everything P1 and the spine need.

- **`agency_inbound_routes`**: an account's route. `id`, `tenant_id` (FK `tenants`, CASCADE),
  `account_id` (no FK, as campaigns'), `name` (trimmed, 1–100), `timezone` (trimmed; a usable IANA
  zone is the server's check), `weekly_hours` / `holidays` (JSONB arrays, at most 50 / 100; elements
  are the server's to validate), six clip ids `greeting_audio_id`, `hold_audio_id`,
  `closed_audio_id`, `busy_audio_id`, `recording_notice_audio_id`, `callback_audio_id` (FK
  `audio_files` ON DELETE SET NULL: a deleted clip puts the slot back on the built-in clip),
  `sticky_mode` (`off | loose | strict`, default `loose`), `sticky_wait_seconds` (5–300, default 30,
  at most `queue_max_wait_seconds`), `sticky_lookback_days` (1–365, default 30), `pool_campaign_ids`
  (UUID[], at most 50, empty = the whole account), `queue_max_wait_seconds` (10–1800, default 120),
  `max_waiting` (0–100, default 10, at most `max_concurrent`), `max_concurrent` (1–500, default
  20), `after_hours_action` / `overflow_action` (`callback | voicemail`, default `callback`),
  `record_calls` (false), `recording_notice` (true, IB7), `analysis_profile_id` (no FK),
  `disposition_catalog` (JSONB array, `[]` = built-in), `created_by`, `updated_by`, `created_at`,
  `updated_at`, `deleted_at` (soft delete), `deleted_by`. **`uq_agency_inbound_routes_name`**
  `(tenant_id, account_id, lower(name)) WHERE deleted_at IS NULL`; `idx_agency_inbound_routes_account`
  `(tenant_id, account_id, created_at) WHERE deleted_at IS NULL`; trigger
  `trg_agency_inbound_routes_updated_at`.
- **`agency_inbound_route_numbers`**: `id`, `route_id` (FK, CASCADE), `phone_number_id` (FK
  `phone_numbers`, RESTRICT), `attached_by`, `attached_at`, `detached_at`, `detached_by`,
  `detached_reason` (`detached | route_deleted | number_unlinked`, set exactly with `detached_at`).
  **`uq_agency_inbound_route_numbers_active`** `(phone_number_id) WHERE detached_at IS NULL`: one
  route answers a number. `idx_agency_inbound_route_numbers_route (route_id) WHERE detached_at IS
  NULL`.
- **`agency_inbound_calls`**, the spine and the Missed inbound row: `id`, `tenant_id`, `account_id`
  (NULL = the tenant default), `route_id`, `phone_number_id`, `provider` (default `plivo`),
  `telephony_credential_id` (composite FK `(credential, tenant, provider)`, RESTRICT, as
  `agency_calls`'), `provider_call_id`, `from_e164` (NULL = withheld), `to_e164`,
  `matched_contact_id`, `matched_campaign_id`, `caller_dnc`, `sticky_user_id`, `sticky_reason`,
  `state` (`arrived | greeting | queued | offered | connected | ended`), `outcome` (`answered |
  abandoned_in_queue | overflow | overflow_no_capacity | closed | voicemail | rejected | failed`),
  `arrived_at`, `answered_at`, `bridged_at`, `answered_by_user_id`, `ended_at`, `talk_seconds`,
  `webrtc_call_id`, `voicemail_key`, `callback_due_at`, `follow_up_status` (`open | handled`),
  `follow_up_reason` (`closed | abandoned_in_queue | overflow | overflow_no_capacity | failed`),
  `follow_up_assignee_user_id`, `handled_by_user_id`, `handled_at`, `created_at`, `updated_at`. No
  FK but the credential's (an audit spine). CHECKs: each vocabulary (the contract's lists in
  `packages/contracts/src/agency/inbound.ts`); E.164 numbers; a route, a match or a leg only with an
  account; a match is contact and campaign together, a callback only on a match; ended exactly with
  an outcome and `ended_at`; bridged exactly with its agent, `connected` and `answered` only once
  bridged; the sticky pair together; the follow-up only on an ended call that is not `answered` or
  `rejected`, status and reason together, an assignee only with one, `handled_at` exactly when
  handled. **`uq_agency_inbound_calls_provider_call`** `(provider, provider_call_id)` (a retried
  answer webhook finds its row); `idx_agency_inbound_calls_missed` `(tenant_id, account_id,
  follow_up_status, arrived_at DESC, id DESC)` and `idx_agency_inbound_calls_missed_assignee` (with
  the assignee after the account), both `WHERE follow_up_status IS NOT NULL`;
  `idx_agency_inbound_calls_open (arrived_at) WHERE state <> 'ended'` (the sweep). Trigger
  `trg_agency_inbound_calls_updated_at`.
- **`agency_calls`**: `inbound_call_id` (no FK); `ck_agency_calls_origin` rewritten to `campaign |
  manual | inbound`; `ck_agency_calls_inbound_correlation` (`inbound_call_id` exactly on an inbound
  leg). `ck_agency_calls_manual_correlation` is unchanged: its arms already keep an inbound leg's
  `campaign_id`, `agency_attempt_id` and `manual_call_id` NULL. No new index: the baseline's
  `idx_agency_calls_provider_call_id` serves the status webhook.
- **`agency_contacts`**: `callback_source` (`inbound`) and `callback_due_at`, together
  (`ck_agency_contact_callback_source`).
- **`agency_campaigns`**: `inbound_sticky_enabled BOOLEAN NOT NULL DEFAULT true`.
- **`telephony_credentials`**: `inbound_app_id`, `inbound_answer_url`, `inbound_hangup_url`,
  `inbound_fallback_answer_url` (without the token query), `inbound_token_hash` (sha256 hex),
  `inbound_previous_token_hash` with `inbound_previous_token_expires_at` (the Re-point grace),
  `inbound_enabled_at`. CHECKs: all of the enabled set or none; hashes are 64 lower-case hex; the
  previous pair together and only beside a current token; a revoked credential has no Application.
- **`phone_numbers`**: `inbound_linked_at` (only on a synced number) and `inbound_previous_app_id`
  (only while linked); `idx_phone_numbers_inbound_linked (telephony_credential_id) WHERE
  inbound_linked_at IS NOT NULL`.
- **Locking**: the `agency_calls` and `agency_contacts` CHECKs are added `NOT VALID` (no scan under
  ACCESS EXCLUSIVE; 0025 validates them). The small tables' CHECKs are validated here.
- **Down** raises, before changing anything, while any inbound call or `origin = 'inbound'` leg
  exists, or while a number is linked or a credential has inbound enabled; otherwise it drops the
  columns and tables and restores the two-value origin CHECK.

### 0025 — `migrations/0025_inbound_checks_validate.sql`

Validates 0024's three `NOT VALID` CHECKs (`ck_agency_calls_origin`,
`ck_agency_calls_inbound_correlation`, `ck_agency_contact_callback_source`) in its own transaction
under SHARE UPDATE EXCLUSIVE (0010's pattern). Down is a no-op.

**Tests** for both: `test/integration/db/inbound-migration.test.ts` (columns and defaults against
`AGENCY_INBOUND_ROUTE_DEFAULTS`, every CHECK from both sides, each vocabulary against the contract's
list, every limit, the unique indexes, the FKs and their ON DELETE, the indexes and that the planner
uses them, NOT VALID then validated, the Down's refusals, down then up), the server's
`test/integration/agency/inbound-route-repository.test.ts` and `inbound-call-repository.test.ts`,
`test/integration/repositories/telephony-credential.repository.test.ts` (the inbound storage), the
table set and triggers in `baseline.test.ts` and the down → up suite.

### 0026 — `migrations/0026_inbound_live_indexes.sql`

Inbound calls counted in their account's live-call total (`docs/inbound.md` §5.3, decision IB5),
and the inbound callbacks the callback fallback reads (§7, CA5). (Numbered 0026 after review: it was
first written as 0027 and never applied outside development databases; the next migration is 0027.)

- **`idx_agency_inbound_calls_account_live`** `(tenant_id, account_id) WHERE state <> 'ended' AND
  state <> 'arrived'`: the third arm of pacing's per-account live read (`countLiveForAccount`,
  every pacing round), partial on the arm's literal predicate. Only admitted calls count: one still
  `arrived` was turned away (the route at its `max_concurrent`, or the bridge's global or carrier
  scope full, whose admission is taken back) and holds no line. 0024's
  `idx_agency_inbound_calls_open` is keyed on `arrived_at` alone and would walk every tenant's
  live inbound calls each round. The answer webhook's per-route admission count (once per call,
  the same predicate) stays on `idx_agency_inbound_calls_open`.
- **`idx_agency_contacts_inbound_callback`** `(campaign_id) WHERE callback_source IS NOT NULL`: a
  campaign's open inbound callbacks. CA5's fallback sweep runs on every running owner-mode
  campaign every 30 s; on a catalog with no callback code its pick adds `callback_source IS NOT
  NULL` (implied by the bucket there, so the same rows move) and reads this index instead of the
  campaign's pending roster. Empty for a tenant with no inbound; its columns are already indexed
  elsewhere, so it costs no HOT update.
- **`idx_agency_contacts_insights`** (0011) rebuilt with `callback_source` added to its INCLUDE
  list: the inbound follow-up widens `isCallbackSql` to read it, and the insights as-of-now reads
  bucket every contact through that fragment, so without it they would leave their index-only
  scan. Same name, key and comment.
- **Locking.** Plain `CREATE INDEX` (SHARE on the table, one scan each; `agency_contacts` scanned
  twice, each of the size 0011 measured for the insights index, ~4 s on 1.2M contacts); the
  insights index is built under a temporary name, then the old one dropped and the new one
  renamed, so ACCESS EXCLUSIVE is held only from the swap to the commit. One transaction, at
  container start, with no writer running: a deploy stops the one server, then the new container
  migrates before it listens (`DEPLOYMENT.md`), the model 0003, 0004, 0015, 0016 and 0017 rely on.
  A deploy that overlapped the old process would have pacing's contact writes wait for the scans;
  that layout is not supported by these files.

**Down** drops both partial indexes and rebuilds the insights index exactly as 0011 made it (the
same swap). **Tests**: `test/integration/db/inbound-live-indexes-migration.test.ts` (the three
definitions, the planner using the live index on a large history with a busy floor elsewhere and
the callback index for the code-less fallback pick on a large pending roster, down restoring
0011's insights index, up again), `insights-foundation-migration.test.ts` (the definition after
every migration), the down → up suite, the server's `test/integration/agency/insights-reads.test.ts`
(the as-of-now reads still covered) and `inbound-follow-up.test.ts` (the count itself).

### 0027 — `migrations/0027_inbound_connect.sql`

Connecting agents to inbound calls (`docs/inbound.md` §2, §6, P2): the agent side of the spine.

- **`agency_inbound_calls`** gains `session_id` (the agent session it is offered to or connected
  with; no FK; cleared by a requeue), `queued_at` (first queueing: the maximum wait counts from it),
  `offered_at` (the latest offer), `offer_count` (`SMALLINT NOT NULL DEFAULT 0`),
  `recording_requested` (`BOOLEAN NOT NULL DEFAULT false`, the leg's, mirrored at arrival), the
  outcome as the soft phone's (`disposition_code` VARCHAR(64), `disposition_source` `campaign |
  route`, `notes`, `callback_at`, `dispositioned_by_user_id`, `dispositioned_at`,
  `dispositioned_on_behalf` `BOOLEAN NOT NULL DEFAULT false`), `settled_at`, `voicemail_seconds`
  and `clash_attempt_id` (the ringing attempt the call cancelled, §5.4; no FK).
- **CHECKs**: `ck_agency_inbound_calls_session` (`offered` / `connected` ⇒ a session, `offered_at`
  and an offer; `arrived` / `greeting` / `queued` ⇒ no session; `offer_count >= 0`);
  `ck_agency_inbound_calls_settled` (settled only once ended; an ended call offered to a session
  but never bridged is settled, so the session is free); `ck_agency_inbound_calls_disposition` (an outcome only on a bridged call, with its
  source and time; the source only with a code, `campaign` exactly when the call matched a
  campaign; who saved it and on behalf only with a code); `ck_agency_inbound_calls_voicemail` (a
  length only with the voicemail, never negative). Added validated (the table is small, and the
  file already holds ACCESS EXCLUSIVE for the columns).
- **`uq_agency_inbound_calls_session_unsettled`** `(session_id) WHERE session_id IS NOT NULL AND
  settled_at IS NULL`: one unsettled inbound call per agent session (the soft phone's
  `uq_agency_manual_call_unsettled` rule).
- **`idx_agency_inbound_calls_live_from_digits`** `(tenant_id, account_id,
  regexp_replace(from_e164, '[^0-9]', '', 'g')) WHERE from_e164 IS NOT NULL AND ((state <> 'ended'
  AND state <> 'arrived') OR (bridged_at IS NOT NULL AND settled_at IS NULL))`: the inbound arm of
  the account's busy probe (`numberLiveSql`, MC4) and the soft phone's pre-dial; the key is
  `CONTACT_PHONE_DIGITS_SQL` with the column swapped. `arrived` is "not admitted" (0026's rule).
- **`idx_agency_inbound_calls_unsettled_lapse`** `(ended_at) WHERE bridged_at IS NOT NULL AND
  settled_at IS NULL`: the outcome-lapse sweep.
- **Backfill**: every row 0024 ended is settled at its `ended_at` (P1 connected nobody), and
  `recording_requested` is copied from the leg; `updated_at` is kept (the trigger is disabled
  around the two UPDATEs).

**Down** refuses while any call is with an agent or owes its outcome (`session_id` set and
unsettled), or carries an outcome, notes or a callback; otherwise drops the indexes, CHECKs and
columns. **Tests**: `test/integration/db/inbound-connect-migration.test.ts` (columns and defaults,
every CHECK from both sides, the disposition sources against the contract's list, the unique
index, both partial indexes by definition and by the planner on a large history, the backfill,
the Down's refusals, down then up), the down → up suite, and the server's
`test/integration/agency/inbound-connect-repository.test.ts`.

### 0028 — `migrations/0028_inbound_missed_follow_up.sql`

The Missed inbound row's follow-up and the inbound summary (`docs/inbound.md` §7, §11).

- **`agency_inbound_calls.handled_reason`** VARCHAR(16): how a Missed row was handled, `marked`
  (a person) or `reached` (the customer was put through to an agent afterwards). NULL while open,
  and on a row handled before 0028 (read as `marked`). `ck_agency_inbound_calls_handled_reason`:
  NULL, or the row is `handled` and the reason is one of the contract's
  `AGENCY_INBOUND_HANDLED_REASONS`.
- **The reached triggers**: when `bridged_at` is first set on a campaign attempt, a soft-phone
  call or an inbound call, `agency_inbound_close_reached_missed` closes the open Missed rows of
  the same account from that number (the contact's `phone_e164`, the soft-phone call's
  `destination_e164`, the caller's `from_e164`) that arrived no later than the conversation began,
  handled by its agent (the attempt's session's `agent_user_id`, the soft-phone call's
  `agent_user_id`, the inbound call's `answered_by_user_id`). In the transaction that records the
  conversation; `follow_up_status = 'open'` in the UPDATE's WHERE, so two conversations at once,
  or one beside a person's Mark handled, close a row once. The contact is never touched (its
  inbound callback is settled by the call that reaches it).
- **`idx_agency_inbound_calls_missed_open_from`** `(tenant_id, account_id, from_e164) WHERE
  follow_up_status = 'open' AND from_e164 IS NOT NULL`: the triggers' probe, the size of the open
  follow-ups.
- **`idx_agency_inbound_calls_account_arrived`** `(tenant_id, account_id, arrived_at) WHERE state =
  'ended'`: the inbound summary's range read (ended calls only, the predicate repeated literally).
  Partial so it never offers the Missed list a backward scan to prefer over
  `idx_agency_inbound_calls_missed`.

**Down** drops the triggers, the functions, the indexes and the column (a reached row stays
handled, with no reason). **Tests**: `test/integration/db/inbound-missed-follow-up-migration.test.ts`
(the CHECK against the contract's list, each trigger and what it leaves alone, two closes at once
and a close beside a Mark handled, both indexes by definition and by the planner over a 40-account
history, down then up), the trigger list in `baseline.test.ts`, the down → up suite, and the
server's `test/integration/api/inbound-missed-work.test.ts`.

### 0029 — `migrations/0029_inbound_reach_settles.sql`

A reached inbound call settles the callback a missed call booked, and the spine keeps what the
carrier bills (`docs/inbound.md` §6, §7, §9).

- **`agency_contacts.callback_reopened`** BOOLEAN NOT NULL DEFAULT false (a constant default:
  catalog-only, no rewrite): the contact's inbound callback (`callback_source`) reopened it from
  `exhausted` (IB4). Written by `bookInboundCallback` (true when it reopens; a second booking keeps
  it; any other booking false), cleared by `settleFromInbound`, whose `none` arm (a retry or plain
  outcome, or the outcome lapsing) puts such a contact back to `exhausted`. Meaningful only while
  `callback_source` is set (other writers that clear the callback leave it; the next booking
  rewrites it). No index: read on a row already locked by primary key.
- **`agency_inbound_calls.carrier_seconds`** INTEGER, NULL until known:
  the carrier's duration of the call from its hangup callback (Plivo `Duration`).
  `ck_agency_inbound_calls_carrier_seconds`: NULL or ≥ 0. The usage report's `inbound_seconds`
  sums it when set, else `ended_at - answered_at` (a spoken answer ends on our side at the answer).

**Down** drops both columns and the CHECK. **Tests**:
`test/integration/db/inbound-reach-settles-migration.test.ts` (the columns, the CHECK, no rewrite
of `agency_contacts`, down then up), `test/integration/repositories/usage-counts-inbound-carrier.test.ts`,
the down → up suite, and the server's `inbound-agent-return.test.ts` (SWE-F2) and
`inbound-follow-up.test.ts`.

### 0030 — `migrations/0030_inbound_reached_on_outcome.sql`

A Missed inbound row closes as `reached` only when a person was reached, matched on the number's
digits; and why a call was answered closed (`docs/inbound.md` §7, §11).

- **The outbound reached triggers move to the outcome.** `trg_agency_attempts_inbound_reached` and
  `trg_agency_manual_calls_inbound_reached` are dropped and re-created `AFTER UPDATE OF
  disposition_code`: they fire when the outcome is written or changed to a code other than
  `voicemail` (a machine answered), `no_disposition` (the outcome lapsed) and `redialed` (a wrap-up
  redial carries the outcome), the connect rate's human connect, on a conversation (an attempt
  bridged or a wrap-up redial; a bridged soft-phone call). The attempt's conversation began at
  `COALESCE(bridged_at, dialed_at, created_at)`. The WHEN carries the whole rule, so every other
  write to the hot tables queues nothing. The inbound call's trigger is unchanged (at its bridge).
- **Digits.** `agency_inbound_close_reached_missed` compares `regexp_replace(…, '[^0-9]', '', 'g')`
  of both sides; `idx_agency_inbound_calls_missed_open_from` is replaced by
  **`idx_agency_inbound_calls_missed_open_digits`** `(tenant_id, account_id, <digits of from_e164>)
  WHERE follow_up_status = 'open' AND from_e164 IS NOT NULL` (CONTACT_PHONE_DIGITS_SQL with the
  column swapped, byte for byte).
- **`agency_inbound_calls.closed_cause`** VARCHAR(24): `hours`, `switched_off`, `no_route`,
  `credential_inactive` (the contract's `AGENCY_INBOUND_CLOSED_CAUSES`,
  `ck_agency_inbound_calls_closed_cause`), stamped by the router at arrival; NULL when the route
  was open. Backfill (the `updated_at` trigger disabled around it): a closed call (outcome `closed`,
  or a voicemail whose Missed reason is `closed`) is `no_route` without a route, else `hours`.

**Down** restores 0028 exactly (the bridge triggers and their function bodies, the text match, the
text index) and drops the column. **Tests**:
`test/integration/db/inbound-reached-on-outcome-migration.test.ts` (each trigger's rule and what it
leaves alone, a redial, a changed and a replayed outcome, digits, two closes at once and a close
beside a Mark handled, the index by definition and by the planner, the CHECK against the contract's
list, the backfill, down then up), the down → up suite, and the server's
`test/integration/agency/inbound-missed-reached.test.ts` (the no-contact codes are the server's
constants) and `test/integration/api/inbound-missed-work.test.ts`.

### 0031 — `migrations/0031_ingest_dedupe_columns.sql`

Roster upload, combining duplicate columns. **`agency_ingest_jobs.dedupe_columns`** `TEXT[] NULL`,
`ck_agency_ingest_jobs_dedupe_columns` (NULL, or 1 to 3 elements: the contract's
`AGENCY_MAX_DEDUPE_COLUMNS`; no NULL or empty element): the headers that together mark a duplicate row, in the operator's
order. A row is a duplicate only when every one matches an earlier accepted row (each trimmed and
case-insensitive; the phone column by its normalised number); a row with any of them blank is never
a duplicate. NULL: `dedupe_phones` decides, as before. The Up backfills it from 0007's
`dedupe_column`, which is superseded and no longer read, but still written for a one-column key
(NULL for a combination or no key): a rollback does not undo a migration, and a server rolled back
past 0031 reads only `dedupe_column`. The backfill and the Down's copy
run with `agency_ingest_jobs_updated_at` disabled, so no job's `updated_at` (the running job's
heartbeat, `reapStaleJobs`) moves. Written by
`POST /proxy/agency/ingest/jobs` (`dedupe_columns`, or the single `dedupe_column`), read by the
ingest service, the job payload, the audit row and the insights reads. No index; the table holds
one row per upload. **Down** first fails every unfinished job (`pending`, `running`) whose key
combines columns (`error_code` `interrupted`, as the stale-job reaper writes, and a message to
upload the file again; its `updated_at` moves, a change of state), because the server before 0031
would run it on one of its columns alone and reject as duplicates rows the operator's key keeps.
It then writes the first column back to `dedupe_column` where it is NULL (a single key exactly; a
combination keeps its first column, a record of a finished upload) with the trigger off, and drops
the CHECK and the column. **Tests**: `test/integration/db/ingest-dedupe-columns-migration.test.ts`
(shape, the CHECK, the backfill, `updated_at` left alone by the copies, the Down failing unfinished
combined-key jobs and leaving single-key and finished ones, down then up) and the down → up
inventory suite.

### 0032 — `migrations/0032_inbound_route_wrapup.sql`

The inbound wrap-up window is the route's (IQ52, replacing IQ32's window: the matched campaign's
auto-return rule, 120 s unmatched). **`agency_inbound_routes.wrapup_seconds`** `SMALLINT NOT NULL
DEFAULT 30`, `ck_agency_inbound_routes_wrapup` (10..600: the contract's
`AGENCY_INBOUND_ROUTE_LIMITS.WRAPUP_SECONDS`, default `AGENCY_INBOUND_ROUTE_DEFAULTS.wrapup_seconds`):
every inbound call on the route takes it, always with auto-return. **`agency_inbound_calls.wrapup_seconds`**
`SMALLINT NULL`, `ck_agency_inbound_calls_wrapup` (the same range when set): the route's window
CAPTURED by the router at arrival, read by the outcome-lapse sweep (`lapseUnsettled`, no campaign
join) and the panel's `outcome_due_at`, so an edit or delete of the route never moves a countdown
already shown. NULL on a call with no route (the tenant default's, never bridged); the server reads
NULL as 30 s. The 30-minute lapse stays the backstop. The Up backfills every call with a route from
it (the `updated_at` trigger disabled around it). **Down** drops both columns and CHECKs.
**Tests**: `test/integration/db/inbound-route-wrapup-migration.test.ts` (shape, defaults, both CHECKs
against the contract's bounds, the backfill with `updated_at` kept, down then up), the down → up
inventory suite, and the server's `test/integration/agency/inbound-agent-return.test.ts` (the lapse
at each call's window, the campaign's rule ignored), `inbound-closed-cause.test.ts` (the router's
capture) and `test/integration/api/inbound-routes.test.ts` (validation and audit).

### 0033 — `migrations/0033_inbound_answered_from_index.sql`

An answered inbound call is a sticky signal (IQ49). **`idx_agency_inbound_calls_answered_from`**
`(tenant_id, account_id, from_e164, arrived_at DESC, id DESC) WHERE bridged_at IS NOT NULL AND
from_e164 IS NOT NULL`: the caller identification's inbound arm
(`AgencyInboundAnswerRepository.findCallSignals`), one walk per account of the tenant, newest first,
stopped at `INBOUND_CALLS_PER_ACCOUNT`. The agent who answered (`answered_by_user_id`) of the latest
such call inside the lookback is a `last_connected` candidate ("the latest connected call, in either
direction"); the matched campaign's `inbound_sticky_enabled` applies. Exact `from_e164` (the answer
webhook's normalised form, which the read is given). **Down** drops it. **Tests**:
`test/integration/db/inbound-answered-from-index-migration.test.ts` (the definition, down then up),
the down → up inventory suite, and the server's `test/integration/agency/inbound-follow-up.test.ts`
(the read and the plan).

### 0034 — `migrations/0034_dnc_phone_ending_index.sql`

The Do Not Call list searched by the end of a number. **`idx_dnc_entries_tenant_phone_reversed`**
`(tenant_id, reverse(phone_e164) text_pattern_ops)`: `GET /dnc?phone=` reads a whole number by the
customer-history search's rule (an exact match on `idx_dnc_entries_tenant_phone`) and also matches
the digits typed as the number's ending, as the soft phone's call log does; an ending is a prefix
of the reversed number, so both arms are index scans (`phoneSearchCondition` in
`apps/server/src/dnc/dnc.repository.ts`, which must spell the expression `reverse(phone_e164)`).
Stored numbers are E.164, so no digits expression. **Down** drops it. **Tests**:
`test/integration/db/dnc-phone-ending-index-migration.test.ts` (the definition, down then up), the
down → up inventory suite, and the server's `test/integration/dnc/dnc-list-search.test.ts` (the
search and its plan).

### 0035 — `migrations/0035_one_station_per_agent.sql`

One station per agent (OS1, OS3, OS8). **`uq_agency_agent_live_agent`** `(agent_user_id) WHERE
left_at IS NULL`: one live session per agent across every tenant, the join upsert's arbiter (its
`DO UPDATE` also requires the same tenant). `uq_agency_agent_live_tenant` is **kept**, redundant:
the server image before 0035 names it as its `ON CONFLICT` arbiter, so an image-only rollback still
joins (OS8); a same-tenant duplicate reports either index's name, and the join upsert treats a
race's 23505 on it as its empty answer. Before the index is built,
every live session of an agent live in more than one but the newest heartbeat (ties: newest join,
then id) is left (`offline`, `left_at = now()`), with an `offline` transition logged for one that
was not already offline. **`station_device_id`** `VARCHAR(64)` NULL: the client-generated id of the
device holding the session's station (`claimStationDevice`); NULL is none. **Down** drops the
column and the agent index; the per-tenant index stays (recreated if missing, always buildable). **Tests**:
`test/integration/db/one-station-per-agent-migration.test.ts` (the definitions, the clean-up, down
then up), `baseline.test.ts`, the down → up inventory suite, and the server's
`test/integration/agency/agency-session-tenant-unique.test.ts` (the join and the claim).

### 0036 — `migrations/0036_inbound_ring.sql`

Mode B: ring an away agent's phone for inbound calls (IQ58–IQ74). **`agency_push_devices`** (new):
one row per (agent, device), `UNIQUE (user_id, device_id)` (**`uq_agency_push_devices_user_device`**,
the register's arbiter and the ring's join from a session on `(agent_user_id, station_device_id)`);
`device_id` `VARCHAR(64)` is the app's station device id (OS3), so the phone rung for a session is the
one holding its station (IQ60). Per user, not per tenant (OS1): `tenant_id` is the tenant it last
registered from and scopes nothing the ring reads. `platform` (`android` | `ios`,
`AGENCY_PUSH_PLATFORMS`), `fcm_token` / `voip_token` `TEXT` (device addresses: plain text, never
served, never logged), `app_build`, `ring_enabled` (default false: the agent's opt-in for this
device), `last_seen_at`, `revoked_at`, `last_failure_at` + `last_failure_reason`
(`AGENCY_PUSH_FAILURE_REASONS`, both or neither). User and tenant FKs `ON DELETE CASCADE` (a device
address is no record to keep). **`uq_agency_push_devices_fcm_token`** / **`_voip_token`**, partial on
live rows (`revoked_at IS NULL`): one live row per push address. CHECKs `ck_agency_push_devices_platform`,
`_device_id` (non-blank), `_tokens` (non-empty when set), `_failure`. `trg_agency_push_devices_updated_at`.
**`agency_inbound_calls`**: `offer_channel` `VARCHAR(8)` (`station` | `push`,
`AGENCY_INBOUND_OFFER_CHANNELS`; NULL before any offer, and on an offer written before Mode B's
writers, read as `station`), `ringing_at`, `accepted_at`, `ring_result` `VARCHAR(24)`
(`AGENCY_INBOUND_RING_RESULTS`), `ring_count` `SMALLINT NOT NULL DEFAULT 0`;
`ck_agency_inbound_calls_offer_channel`, `_ring_result`, and `_ring` (a `push` offer has its
`ringing_at`, an answer only after a ring, `ring_count >= 0`). **`agency_agent_sessions`**:
`ring_misses` `SMALLINT NOT NULL DEFAULT 0` (`ck_agency_agent_sessions_ring_misses`, never negative;
IQ62) and `away_ring_since` `TIMESTAMPTZ` (when this absence on `away_ring` began, kept across rings
that rewrite `state_since`; the reconcile's key, N1). **Down** drops the CHECKs, the columns and the
table (nothing an agent wrote: devices re-register). No repository yet (the row type is
`src/models/push-device.model.ts`). **Tests**: `test/integration/db/inbound-ring-migration.test.ts`
(the shapes and defaults, every CHECK from both sides, each stored vocabulary against the contract's
list, the keys and partial indexes, the cascades and trigger, down then up), `baseline.test.ts` and
the down → up inventory suite.

### 0037 — `migrations/0037_away_ring_sessions_index.sql`

Mode B: the sessions on an away break whose phone rings. **`idx_agency_agent_sessions_away_ring`**
`(tenant_id, account_id) WHERE away_ring_since IS NOT NULL AND left_at IS NULL`: partial, so it
holds only the agents away right now, for the inbound connector's search of an account
(`findRingableInAccount`) and the away-ring reconcile (`findAwayRingCandidates`), which otherwise
scanned every session row. **Down** drops it. **Tests**:
`test/integration/db/away-ring-sessions-index-migration.test.ts` (the definition, the search's plan,
down then up) and the down → up inventory suite.

### 0038 — `migrations/0038_table_storage_settings.sql`

Database hygiene (`db-hygiene.md`): storage parameters only, no shape change. **Autovacuum**:
`agency_call_attempts` and `agency_contacts` vacuum at 2% dead rows and re-analyse at 2% changed
(`autovacuum_vacuum_scale_factor`, `autovacuum_analyze_scale_factor` = 0.02); `agency_calls`,
`agency_agent_sessions` and the rollup breakdowns (`agency_insights_rollup_agents`, `_codes`,
`_facets`) vacuum at 5%. The defaults (20% / 10%) let the big tables carry millions of dead rows
between clean-ups. **Fillfactor**: `agency_agent_sessions` 80 (the heartbeat touches no indexed
column, so it can be a HOT update when its page has room) and `agency_campaign_pacing_minutes` 85
(counter upserts on a table indexed only by its key). Attempts and contacts stay at 100 until the
HOT ratio is measured. SHARE UPDATE EXCLUSIVE, no rewrite. **Down** resets every parameter.
**Tests**: `test/integration/db/table-storage-settings-migration.test.ts` (exactly these
parameters on exactly these tables, down then up) and the down → up inventory suite.

### 0039 — `migrations/0039_retention_purge_indexes.sql`

The retention purge's time indexes (`apps/server/src/maintenance/retention-purge.ts`), which
otherwise read whole tables daily. **`idx_agency_calls_transcript_pending`** `(created_at) WHERE
conversation_log IS NOT NULL OR transcript_meta IS NOT NULL` (the transcript step, on by default;
the predicate is the purge's `hasTranscript`, spelled the same so the planner can use it);
**`idx_agency_inbound_calls_voicemail`** `(arrived_at, id) WHERE voicemail_key IS NOT NULL` (the
voicemail walk's keyset order). Deliberately no plain `(created_at)` index on `agency_calls` or
`dialer_analysis_jobs` for the row purge (off until `AGENCY_RETENTION_DAYS` is set): reads that
`ORDER BY created_at LIMIT n` with a filter, such as the analysis sweeps, could switch to walking it
and read most of the table; that index comes with the purge window. `IF NOT EXISTS`, so a
deployment can build them `CONCURRENTLY` first (`db-hygiene.md`); a `DO` block at the end of Up
fails the migration if either is left invalid by a failed concurrent build. **Down** drops them.
**Tests**: `test/integration/db/retention-purge-indexes-migration.test.ts` (the definitions, each
purge read's plan, no plain `created_at` index, the invalid-index refusal, down then up) and the
down → up inventory suite.

### 0040 — `migrations/0040_drop_duplicate_indexes.sql`

Seven indexes from 0001 that repeated a unique index (an exact copy or its leading columns) are
dropped: `idx_super_admins_email`, `idx_account_settings_tenant_account`,
`idx_account_settings_tenant`, `idx_account_provider_concurrency_account`,
`idx_memberships_user_id`, `idx_tenant_phone_tenant`, `idx_phone_account_tags_assignment`. Each
lookup they served is an index scan on the covering unique index. `uq_agency_agent_live_tenant`
stays (0035 keeps it for rollback). **Down** re-creates them as 0001 defined them. **Tests**:
`test/integration/db/drop-duplicate-indexes-migration.test.ts` (gone, each lookup's plan on its
covering index, down then up) and the down → up inventory suite.

### 0041 — `migrations/0041_promise_to_pay.sql`

Promise to pay (decisions PT1–PT14). `agency_call_attempts`, `agency_manual_calls` and
`agency_inbound_calls` each get **`promise_date DATE`** and **`promise_amount NUMERIC(14,2)`**
(exact, no currency), recorded with the call's outcome; `ck_agency_attempt_promise`,
`ck_agency_manual_call_promise`, `ck_agency_inbound_call_promise`: a promise needs an outcome, an
amount needs a date and is not negative. `agency_contacts` carries its **latest**
promise, denormalised so the Contacts list reads it without the calls: `promise_date`,
`promise_amount`, **`promise_due_from` / `promise_due_until`** (the promised day's start and the
next day's start in the customer's zone, computed by the server, so the list's state is a
comparison of instants with no zone arithmetic in SQL), **`promise_call_at`** (when the recording
call started: a later call's promise replaces it, the same call's replay corrects it) and
**`promise_followed_up_at`** (a later call's outcome on or after the day: "followed up", else
"missed"; a replay of the promise's own call that keeps its date keeps the mark);
`ck_agency_contact_promise` keeps them all-or-none. All four CHECKs are added NOT VALID
(new NULL columns; enforced on writes, no scan), so the file is catalogue changes only under
ACCESS EXCLUSIVE; 0044 validates the CHECKs and 0045 builds the list's index (the list filters by
promise, it is not ordered by it). **Down** drops the CHECKs and columns (the promises are lost;
outcomes stay). **Tests**: `test/integration/db/promise-to-pay-migration.test.ts` (column types,
each CHECK, NOT VALID, no index of its own, down then up) and the down → up inventory suite.

### 0042 — `migrations/0042_ingest_check_and_skipped.sql`

Contact import, check then import, and the rows a re-import skips (rulings IM1–IM7). On
**`agency_ingest_jobs`**: `skipped` `BIGINT NOT NULL DEFAULT 0` (rows the campaign already held,
skipped rather than rejected: `accepted + skipped + rejected = rows_read`), `skipped_s3_key`
`TEXT NULL`, `skipped_row_count` `INTEGER NOT NULL DEFAULT 0`, `skipped_truncated` `BOOLEAN NOT
NULL DEFAULT FALSE` (the skipped-rows download, as for the rejected rows), `dnc_by_scope` `JSONB NOT
NULL DEFAULT '{}'` (Do Not Call rejections by the widest scope that suppressed them),
`rejected_sample` `JSONB NOT NULL DEFAULT '[]'` (the first 20 rejected rows for the review screen:
line, column, the phone cell, code, reason), and `check_job_id` `UUID NULL` → `agency_ingest_jobs(id)
ON DELETE SET NULL` (the check an import was started from). CHECKs
`ck_agency_ingest_jobs_skipped` (non-negative), `ck_agency_ingest_jobs_dnc_by_scope` (an object),
`ck_agency_ingest_jobs_rejected_sample` (an array). **`uq_agency_ingest_jobs_check_job`** on
`(check_job_id) WHERE check_job_id IS NOT NULL AND status IN ('pending', 'running', 'completed')`:
one import holds a check at a time; a failed or cancelled import lets it go (it keeps its
`check_job_id`), so the check can be imported again while valid. Every existing row reads as an
import that skipped nothing. Written only through the widest tier of the repository's write
ladders, so the server runs on a schema without them, except importing a checked file, which
refuses 409 `check_import_unavailable` there; a server before 0042 names none of them.
**Down** drops the index, the CHECKs and the columns. **Tests**:
`test/integration/db/ingest-check-and-skipped-migration.test.ts` (shapes and defaults, the CHECKs,
the unique index and the `SET NULL`, down then up) and the down → up inventory suite.

### 0043 — `migrations/0043_recording_honours_request.sql`

No schema change (RC1). From this release a call whose `recording_requested` is false has no
recording: `agency-call.repository.ts`'s `update` stores a non-null `recording_url` only on a row
that asked for one, and every read takes the URL through one predicate (`recordingUrlSql`,
`hasRecordingSql`, `honourRecordingRequest`). The Insights rollup had already counted such calls
as recorded, so the Up marks the bucket of every attempt whose call holds a URL it did not ask
for in `agency_insights_rollup_dirty`, and the job recomputes it. The migration writes no URL; the
retention purge clears them (RC5, `docs/operations.md`; its index is 0046's). One read of
`agency_calls`.
**Down** is a no-op. **Tests**: `test/integration/db/recording-honours-request-migration.test.ts`
(only those buckets marked, the URLs kept, down then up) and the down → up inventory suite.

### 0044 — `migrations/0044_promise_checks_validate.sql`

Validates 0041's four `NOT VALID` CHECKs (`ck_agency_attempt_promise`,
`ck_agency_manual_call_promise`, `ck_agency_inbound_call_promise`, `ck_agency_contact_promise`) in
its own transaction under SHARE UPDATE EXCLUSIVE (0010's and 0025's pattern). Down is a no-op.
**Tests**: `test/integration/db/promise-to-pay-migration.test.ts` (NOT VALID after 0041 alone,
validated after 0044), `contact-assignment-migration.test.ts` (no CHECK on the contact tables left
unvalidated) and the down → up inventory suite.

### 0045 — `migrations/0045_promise_contacts_index.sql`

**`idx_agency_contacts_promise`** `(campaign_id, promise_date) WHERE promise_date IS NOT NULL`:
the Contacts list's promise filter and "Promised for" order (PT6), the size of the promises rather
than the roster. Its own transaction, after 0041's ACCESS EXCLUSIVE is released: a plain build
(a SQL migration runs in a transaction, where `CONCURRENTLY` is refused) under SHARE, reads
proceed; on the release that adds 0041 every `promise_date` is NULL, so it is one read of the roster
writing an empty index. It cannot be built beforehand on a database without 0041 (the column is
0041's). `IF NOT EXISTS`, and a `DO` block fails the migration on an invalid index left by a failed
concurrent build (0039's pattern). **Down** drops it. **Tests**:
`test/integration/db/promise-to-pay-migration.test.ts` (the definition, 0041 alone builds none, the
invalid-index refusal, down then up) and the down → up inventory suite.

### 0046 — `migrations/0046_unrequested_recordings_index.sql`

**`idx_agency_calls_recording_unrequested`** `(id) WHERE recording_url IS NOT NULL AND NOT
recording_requested`: the retention purge's recording step (RC5, `purgeUnrequestedRecordings`), a
keyset walk by id over the calls still holding a link they did not ask for; partial, so after the
first run clears the rows from before RC1 it holds none. The predicate is spelled as the purge's.
`IF NOT EXISTS`, so a deployment with a large `agency_calls` can build it `CONCURRENTLY` first
(`db-hygiene.md` §2); a `DO` block fails the migration on an invalid one. **Down** drops it.
**Tests**: `test/integration/db/unrequested-recordings-index-migration.test.ts` (the definition,
the purge's batch read on it in its keyset order, the invalid-index refusal, down then up) and the
down → up inventory suite.

### 0047 — `migrations/0047_listen_sessions.sql`

Live call listening (`docs/listening.md`, LS1–LS14). **`agency_listen_sessions`** (new): one row per
listen session, a supervisor listening in to a call in progress, written before any audio flows
(LS7) and closed when it ends; the record of who listened, kept for the audit log's horizon (LS12,
LS16 s: the audit maintenance deletes rows started before the first instant of the UTC month of
the `AUDIT_RETENTION_DAYS` cutoff, the boundary below which it has dropped every audit partition,
so a row goes the same day as its month's audit rows). `id` (the listen id,
minted with the grant), `tenant_id`, `account_id`, `call_id` (`agency_calls.id`), `origin`
`VARCHAR(16)` (`AGENCY_CALL_ORIGINS`, the same list as `ck_agency_calls_origin`), `campaign_id`,
`correlation_id` (the spine row: attempt, manual call or inbound call), `agent_session_id`,
`agent_user_id`, `listener_user_id`, `started_at` (default now), `ended_at` and `end_reason`
`VARCHAR(32)` (`AGENCY_LISTEN_END_REASONS`, both or neither), `frames_sent` and `frames_dropped`
`INTEGER` (default 0), `replica_id` `VARCHAR(100)` (the process that owns the session; the reaps
close a dead process's open rows `server_restarted` by it). **No foreign keys**: the row outlives
its call, campaign and users. CHECKs `ck_agency_listen_sessions_origin`, `_end_reason`, `_ended`
(both or neither, never before the start), `_campaign` (a dialler call names its campaign),
`_frames` (never negative), `_not_own_call` (`listener_user_id <> agent_user_id`, LS3).
**`idx_agency_listen_sessions_open`** `(tenant_id, account_id) WHERE ended_at IS NULL` (the live
list, the caps, the reaps), **`idx_agency_listen_sessions_call`** `(call_id)` ("Listened to by"),
**`idx_agency_listen_sessions_listener`** `(tenant_id, listener_user_id, started_at DESC)`. The
retention delete has no index of its own (a daily scan of a small table). **Down** refuses while
any row exists (the record of who listened), else drops the table. Repository
`apps/server/src/db/repositories/agency/listen-session.repository.ts`. **Tests**:
`test/integration/db/listen-sessions-migration.test.ts` (the shape, every CHECK both ways, each
stored list against the contract's and `ck_agency_calls_origin`, the indexes and the plans that read
them on analysed data, the Down's refusal, down then up), `baseline.test.ts` and the down → up
inventory suite.

### 0048 — `migrations/0048_listen_sessions_unverified.sql`

Live call listening's review fixes (`docs/listening.md`, LS21, LS22). **`agency_listen_sessions`**:
`ck_agency_listen_sessions_end_reason` re-created with `access_unverified` appended (the periodic
re-check could not verify a session for 2 × `AGENCY_LISTEN_RECHECK_MS`, or a revocation's immediate
re-check could not read it: not "no longer allowed", LS21); **`live_at`** `TIMESTAMPTZ` (new,
nullable, no default): when the session went live (admitted, `ready` sent), NULL for a row the
upgrade wrote and then refused, which "Listened to by" leaves out (LS22); CHECK
`ck_agency_listen_sessions_live` (never before the start). Rows written before it are backfilled
with their start. The Up starts with `SET LOCAL lock_timeout = '10s'` (ACCESS EXCLUSIVE on a table
the live server writes; small, so the CHECKs validate in place). **Down** refuses while any row
ended `access_unverified` (0047's CHECK cannot hold it), else drops `live_at` and its CHECK and
restores 0047's CHECK. **Tests**: `test/integration/db/listen-sessions-unverified-migration.test.ts`
(the CHECK equal to the contract's list both ways, `live_at` and its CHECK, the backfill of rows
from before it, the Down's refusal, down then up), `listen-sessions-migration.test.ts` (the column
set) and the down → up inventory suite.

### 0049 — `migrations/0049_listen_history_index.sql`

Live call listening's account history (`docs/listening.md` §12, LS19, LS22 t).
**`idx_agency_listen_sessions_account_started`** `(tenant_id, account_id, started_at DESC, id DESC)
WHERE live_at IS NOT NULL` on `agency_listen_sessions`: an account's live sessions newest first, in
the history's keyset order, which `LISTEN_HISTORY_SQL` walks from the cursor to find one page's
visits (before it, every page windowed every session the account had kept). `CREATE INDEX IF NOT
EXISTS` after `SET LOCAL lock_timeout = '10s'`, so a deployment may build it `CONCURRENTLY` first;
an invalid index left under the name by a failed concurrent build fails the migration. **Down**
drops it. **Tests**: `test/integration/db/listen-history-index-migration.test.ts` (the definition,
the invalid-index refusal, down then up), the server's
`test/integration/agency/listen-history-plan.test.ts` (the walk on the index by tenant and account,
no sequential scan, a page reading under 1,000 rows of 20,000 seeded sessions, first page and from a
cursor) and the down → up inventory suite.

### 0050 — `migrations/0050_promise_summary_indexes.sql`

The promises summary (decision B28b, the Live floor's "Will pay"): an account's promises to pay by
when the outcome carrying them was written. **`idx_agency_attempts_promise_written`** on
`agency_call_attempts`, **`idx_agency_manual_calls_promise_written`** on `agency_manual_calls` and
**`idx_agency_inbound_calls_promise_written`** on `agency_inbound_calls`, each `(tenant_id,
account_id, dispositioned_at) WHERE promise_date IS NOT NULL`: the size of the promises, not of the
calls; `PROMISE_SUMMARY_SQL` reads one range of each (before them, no index served an account's
outcomes by time on any of the three). `CREATE INDEX IF NOT EXISTS` after `SET LOCAL lock_timeout =
'10s'`, so a deployment may build them `CONCURRENTLY` first; an invalid index left under one of the
names by a failed concurrent build fails the migration. **Down** drops them. **Tests**:
`test/integration/db/promise-summary-indexes-migration.test.ts` (the definitions, the invalid-index
refusal, down then up), the server's `test/integration/agency/promise-summary-repository.test.ts`
(the summary on each index by tenant and account) and the down → up inventory suite.

### 0051 — `migrations/0051_campaign_stopping_at.sql`

When Stop moved a campaign to `stopping` (decision B28b: Home's "Stopping, by … at …").
**`agency_campaigns.stopping_at`** `TIMESTAMPTZ` (new, nullable, no default, so the ADD COLUMN is
catalog-only): stamped by `transitionStatus` on the way into `stopping`, first-write-wins
(`COALESCE(stopping_at, now())`, the statement's instant, so equal to that transition's
`updated_at`), left alone by every other transition, so a second Stop would not move it and
`stopping → stopped` keeps it. Home's board reads it instead of the Stop's `agency_campaign.stopped`
audit row, which the route writes after the transition without waiting for it. No backfill: a
campaign already `stopping` when it is applied reads null, and Home shows that stop with no time (a
drain of the calls in flight, so it is `stopped` soon after). The column flows onto the campaign
response like every other (`formatAgencyCampaignResponse` derives from the row); no wire type
declares it. The Up starts with `SET LOCAL lock_timeout = '10s'` (ACCESS EXCLUSIVE on a table the
live server writes, for the moment the catalog change takes). **Down** drops it. **Tests**:
`test/integration/db/campaign-stopping-at-migration.test.ts` (the column and its comment, the Up's
lock timeout before the ADD COLUMN, down then up leaving the rows there null), the server's
`test/integration/agency/home-status-change.test.ts` (the stamp, a second Stop, `stopped`, the
board straight after Stop) and the down → up inventory suite.

### 0052 — `migrations/0052_floor_assist.sql`

The Live floor's Phase 3, floor assist (decisions LF4, LF5, LF11 onwards). **`agency_agent_sessions`**
gains the session's Need help request: **`help_raised_at`** `TIMESTAMPTZ` (when the agent raised it;
NULL when none: a cancel, an expiry or the session ending clears it), **`help_call_id`** `UUID` (the
call it was raised on, `agency_calls.id`; NULL in wrap-up), **`help_answered_at`** `TIMESTAMPTZ` and
**`help_answered_by`** `UUID` (a supervisor's answer: a listen going live, or a message reaching the
station; kept with the raise after it), all nullable with no default, so the ADD COLUMNs are
catalog-only; no foreign keys (`agency_calls` rows are purged; `users` as `agent_user_id`). A request is
open while raised, not answered and under `AGENCY_HELP_EXPIRY_MS` (15 minutes) old: every read applies
the expiry against `now()`, and the server's sweep clears the expired, which sends the frame and writes
the audit row. Each transition is one conditional `UPDATE`, so a request ends exactly once. CHECK
**`ck_agency_agent_sessions_help`** (answered with its answerer, an answer and a call only on a raised
request, never answered before the raise) is added **NOT VALID**: it reads only the new columns, NULL on
every row already there, so validating would read the table under ACCESS EXCLUSIVE to prove nothing; it
is enforced on every write. **`idx_agency_agent_sessions_help_open`** `(tenant_id, account_id,
help_raised_at) WHERE help_raised_at IS NOT NULL AND help_answered_at IS NULL`: the requests not
answered (a handful), read by the floor per account and by the sweep across the deployment; none of its
columns changes on a heartbeat or a state change, so those updates stay HOT (0038). It cannot be built
beforehand (its columns are new): the build reads the sessions table once and writes an empty index.
**`agency_supervisor_messages`** (new): one row per message a supervisor sent to an agent's station
(Talk to agent, Send reminder, LF5): `id`, `tenant_id`, `account_id`, `session_id`, `agent_user_id`,
`sender_user_id`, `text` (CHECK **`ck_agency_supervisor_messages_text`**: 1 to 500 characters, already
trimmed), `sent_at` (default now), `delivered` (default false; set true once the frame was written to the
station socket, so a row left false is a message the route answered `409 agent_not_live`). No foreign
keys. **`idx_agency_supervisor_messages_sent_at`** `(sent_at)`: the retention purge deletes rows older
than `AGENCY_SUPERVISOR_MESSAGE_RETENTION_DAYS` (90) on every run. The Up starts with `SET LOCAL
lock_timeout = '10s'` (ACCESS EXCLUSIVE on a table the live server writes). **Down** drops the table, the
index, the CHECK and the columns. Repository
`apps/server/src/db/repositories/agency/floor-assist.repository.ts`. **Tests**:
`test/integration/db/floor-assist-migration.test.ts` (the columns, the CHECKs both ways, the index and the
plan that reads it, the table, the lock timeout, down then up), the server's
`test/integration/agency/floor-assist-repository.test.ts` (every transition exactly once, the expiry, the
floor's read, the plans) and the down → up inventory suite.

### 0053 — `migrations/0053_account_callbacks_index.sql`

The account's callbacks list (decisions LF1, LF22: the Live floor's Callbacks page,
`GET /proxy/agency/callbacks`). **`idx_agency_contacts_callbacks`** `(campaign_id,
next_attempt_at, id) WHERE state = 'pending' AND (last_outcome = 'connected' OR callback_source IS
NOT NULL)` on `agency_contacts`: the pending contacts whose last call was a conversation or that an
inbound miss booked, a superset of the callbacks (`isCallbackSql`) and the size of the callbacks,
not of the rosters. Each campaign's page of the list (`callbacksPageStatement`, which repeats the
predicate byte for byte as `CALLBACK_CANDIDATE_SQL`) is one range of it; before it, the overdue
page walked `idx_agency_contacts_dialable` over every pending contact due before now, the whole
undialled roster (25 campaigns of 40,000 contacts: 3.4 s, against 38 ms on this index). `CREATE
INDEX IF NOT EXISTS` after `SET LOCAL lock_timeout = '10s'`, so a deployment may build it
`CONCURRENTLY` first; an invalid index left under the name by a failed concurrent build fails the
migration. **Down** drops it, after the same `SET LOCAL lock_timeout = '10s'` (the drop takes
ACCESS EXCLUSIVE on `agency_contacts`). **Tests**:
`test/integration/db/account-callbacks-index-migration.test.ts` (the definition, the lock timeout
on both sides, the invalid-index refusal, down then up), the server's `test/integration/agency/callbacks-list.test.ts` (each
campaign's page on the index, never the dialable index, on seeded rosters) and the down → up
inventory suite.

### 0054 — `migrations/0054_analysis_vendor_answers.sql`

When the AI vendor last refused an analysis job and when a job last completed (decision AD1: a
call's summary reads "delayed" while the vendor's newest answer is a refusal).
**`dialer_analysis_jobs.vendor_refused_at`** `TIMESTAMPTZ` (new, nullable, no default): written only
by `requeueRateLimited` (`now()`, beside `error_code = 'RATE_LIMITED'`), cleared by
`completeWithAnalysis`, `requeueForManualRetry` and `requeueFailedForRetry`, left as it was by `gracefulRequeue` and
`recoverStale` (so a deploy does not make an old refusal new). **`completed_at`** `TIMESTAMPTZ`
(new, nullable, no default): written only by `completeWithAnalysis`. `analysisDelaySql` compares
the newest refusal of a queued job with the newest completion; a rule on queued `RATE_LIMITED`
rows alone would keep the delay on through a whole post-outage drain (refused jobs are claimed
last) and walk the queue on every read. `updated_at` could not serve: every write
moves it, a heartbeat included. No backfill: a job refused before 0054 does not count (the breaker's
state is in memory, so after the deploy a vendor still refusing is recorded again within seconds),
and the first completion after the deploy writes the first `completed_at`. The Up starts with `SET
LOCAL lock_timeout = '10s'` (ACCESS EXCLUSIVE on a table the live server writes, for the moment the
catalog change takes); no index here (0055 builds them out of this lock, 0041 / 0045's split).
**Down** drops both. **Tests**: `test/integration/db/analysis-vendor-answers-migration.test.ts`, the
repository's `test/integration/repositories/dialer-analysis-job.repository.test.ts` (the writers,
the outage, the drain, a later refusal, a requeue of an old refusal) and the down → up inventory
suite.

### 0055 — `migrations/0055_analysis_vendor_answer_indexes.sql`

The summary delay's two sides, each one probe of the end of a partial index rather than a walk.
**`idx_dialer_analysis_jobs_vendor_refused`** `(vendor_refused_at) WHERE status = 'queued' AND
error_code = 'RATE_LIMITED'` (the queued refused jobs: an outage's backlog, empty otherwise; the
predicate spelled as `VENDOR_REFUSING_SQL` spells it, so the planner can prove the read implies it);
**`idx_dialer_analysis_jobs_completed`** `(completed_at) WHERE completed_at IS NOT NULL` (one entry
per job completed since 0054; no other read filters on `completed_at`, so no sweep can switch to
walking it). Plain `CREATE INDEX IF NOT EXISTS` after `SET LOCAL lock_timeout = '10s'`: SHARE on
`dialer_analysis_jobs` for one read of it per index on the release that adds 0054 (the columns are
new, NULL on every row): the completions index is built empty, the refusals index takes the queued
`RATE_LIMITED` rows already there under a NULL key (its predicate is on `status` and `error_code`:
none normally, about a backlog's worth during an outage). Neither can be built beforehand on a
database without 0054; a database
already on 0054 may build them `CONCURRENTLY` first, and an invalid index left under a name by a
failed concurrent build fails the migration. **Down** drops them; the read falls back to the queued
refused rows and the completed jobs (correct, slower). **Tests**:
`test/integration/db/analysis-vendor-answers-migration.test.ts` (the definitions, the delay read's
plan on a seeded queue probing each index backward with no table scan, the invalid-index refusal,
down then up) and the down → up inventory suite.

### 0056 — `migrations/0056_campaign_station_settings.sql`

The agent station redesign's campaign settings (docs/agent-station.md). **`daily_target_calls`**
`INTEGER NULL`, `ck_agency_campaign_daily_target_calls` 1–2000 (BE-2, AS6: each agent's daily
target in conversations; NULL is no target, served on the campaign and in My day, not on the
bootstrap); **`agent_script`** `JSONB NOT NULL DEFAULT '{}'`, `ck_agency_campaign_agent_script` an
object (BE-8: `{ opening?, steps?: [{ text }] }`, `'{}'` is no script; the write holds the steps,
lengths and placeholders); **`phone_display`** `VARCHAR(10) NOT NULL DEFAULT 'full'`,
`ck_agency_campaign_phone_display` `full` / `masked` (AS9). Catalog-only adds on a small table, the
three CHECKs validated, after `SET LOCAL lock_timeout = '10s'`. **Down** drops the three columns.
**Tests**: `test/integration/db/agent-station-migrations.test.ts` and the down → up inventory suite.

### 0057 — `migrations/0057_contact_callback_booker.sql`

Who booked a contact's call-later (BE-3, AS8). **`agency_contacts.callback_booked_by_user_id`**
`UUID NULL` (no foreign key, as `assigned_user_id`) and **`callback_booked_at`** `TIMESTAMPTZ NULL`:
stamped by the disposition write that books the call-later (the agent who took the call, never a
supervisor on their behalf; a promise follow-up too), cleared by the contact's next settled call.
`ck_agency_contact_callback_booked` (both set or both NULL) added NOT VALID. Nullable with no
default: catalog-only on a large table, after `SET LOCAL lock_timeout = '10s'`. No backfill. The
index is 0058's (0041 / 0045's split). **Down** drops the CHECK and the columns. **Tests**:
`test/integration/db/agent-station-migrations.test.ts` and the down → up inventory suite.

### 0058 — `migrations/0058_contact_callback_booker_index.sql`

**`idx_agency_contacts_my_callbacks`** `(campaign_id, callback_booked_by_user_id, next_attempt_at)
WHERE state = 'pending' AND callback_booked_by_user_id IS NOT NULL`: My day's call-later list, one
agent's pending booked call-laters on a campaign by due time (the read repeats the predicate byte
for byte). Then `VALIDATE CONSTRAINT ck_agency_contact_callback_booked` (cannot fail: every older
row is NULL). Plain `CREATE INDEX IF NOT EXISTS` after `SET LOCAL lock_timeout = '10s'`: SHARE on
`agency_contacts` for one read of the roster that writes an empty index on the release that adds
0057; it cannot be built beforehand on a database without 0057, a database already on 0057 may
build it `CONCURRENTLY` first, and an invalid index left under the name fails the migration.
**Down** drops the index (0057's Down drops the CHECK). **Tests**:
`test/integration/db/agent-station-migrations.test.ts` (the definition, the read shape's plan on a
seeded roster, the invalid-index refusal, one built beforehand, down then up) and the down → up
inventory suite.

### 0059 — `migrations/0059_session_help_state.sql`

Need help in every state (BE-9, AS5). **`agency_agent_sessions.help_state`** `VARCHAR(20) NULL`: the
agent's state when the open request was raised, served as `AgencySessionHelp.state_at_raise`;
written with `help_raised_at` and cleared with it. `ck_agency_agent_sessions_help_state` (NOT VALID,
0052's reasoning): a state only on a raised request, one of the six agent states, so clearing
`help_raised_at` without it is refused. Catalog-only on a small table after
`SET LOCAL lock_timeout = '10s'`. **Down** drops the CHECK and the column. **Tests**:
`test/integration/db/agent-station-migrations.test.ts` and the down → up inventory suite.

### 0060 — `migrations/0060_session_event_break_overrun.sql`

A break over its limit (BE-12, AS12), on the session event that ended it.
**`agency_agent_session_events.break_limit_minutes`** `SMALLINT NULL` (the reason's limit as the
campaign's break catalog stood when the break ended; 0060's own comment said "when the break began",
corrected by 0061) and **`break_overrun_seconds`** `INTEGER NULL` (how far past it, > 0): both set on the
transition out of `break` that ended a break that ran over, both NULL on every other event.
`ck_agency_session_event_break_overrun` (NOT VALID: the event log is large and the columns new):
set together, only with `from_state = 'break'`, the limit 1–240, the overrun positive. No index (the
report reads the events by agent and by campaign already). Catalog-only after
`SET LOCAL lock_timeout = '10s'`. **Down** drops the CHECK and the columns. **Tests**:
`test/integration/db/agent-station-migrations.test.ts` and the down → up inventory suite.

### 0061 — `migrations/0061_session_event_break_limit_comment.sql`

No schema change: one `COMMENT ON COLUMN`. 0060 described **`break_limit_minutes`** as the
reason's limit "when the break began"; the server writes the limit as the campaign's break catalog
stands when the break ends (the transition out of `break` reads the catalog in the same statement),
so a limit changed during a break is the one judged. The comment now says so. Catalog only (it
writes `pg_description`) after `SET LOCAL lock_timeout = '10s'`. **Down** puts 0060's comment back
word for word. **Tests**: `test/integration/db/agent-station-migrations.test.ts` (the comment, an
Up of comments only, down then up) and the down → up inventory suite.

### 0062 — `migrations/0062_session_suspended_break.sql`

A break split by a station drop is one break (BE-12, AS12). **`agency_agent_sessions.suspended_break_since`**
`TIMESTAMPTZ NULL`: the start of the break the session was on when its station went (the
reason-keeping `offline` that `setState` writes from `break`, truncated to the millisecond), kept by
another such write and NULL after every other one. The rehydrate that restores the same named break,
while it is under 4 hours old, carries it as `state_since`, so the break is judged once at its real
end; any other move out of the suspension judges the break as ended at the drop, on the drop's own
event. No CHECK (a constraint here could only fail a state transition) and no index (read only on
the row a transition locks). Catalog-only on a small table after `SET LOCAL lock_timeout = '10s'`.
**Down** drops the column. **Tests**: `test/integration/db/agent-station-migrations.test.ts` and the
down → up inventory suite.

### 0063 — `migrations/0063_campaign_archive.sql`

Archived campaigns (AR1–AR7). **`agency_campaigns.archived_at`** `TIMESTAMPTZ NULL` (NULL = not
archived), **`archived_by_user_id`** `UUID NULL` and **`archived_by_name`** `VARCHAR(255) NULL` (who
archived it, the same snapshot pair as `last_transition_by_*`), written together by the archive route
and cleared together by restore. Archiving is not a status: the campaign stays `draft` or `stopped`.
**`ck_agency_campaign_archived_status`** `CHECK (archived_at IS NULL OR status IN ('draft','stopped'))`,
added validated (the table is small and every row is NULL), backs the routes' refusals and
`transitionStatus`'s `archived_at IS NULL`: an archived campaign cannot be started. No index: the
Campaigns list reads an account's few campaigns. Catalog-only after `SET LOCAL lock_timeout = '10s'`.
**Down** drops the CHECK and the columns. **Tests**: `test/integration/db/campaign-archive-migration.test.ts`
and the down → up inventory suite.

### 0064 — `migrations/0064_compare_views.sql`

Compare agents' saved views (docs/compare-agents.md; wire shape `AgencyCompareView`,
`packages/contracts/src/api/agency/compare.ts`). **`agency_compare_views`** (new): `id`, `tenant_id`
(FK `tenants` ON DELETE CASCADE), `account_id` (no FK, the context account), `owner_user_id` (no FK,
as the actor columns: only the owner edits or deletes), `name` (CHECK **`ck_agency_compare_views_name`**:
trimmed, 1–80 characters), `lens` (CHECK **`ck_agency_compare_views_lens`**: `collections`, `sales`,
`verification`), `metrics` JSONB (CHECK **`ck_agency_compare_views_metrics`**: an array of 1–6 objects,
the metric refs; the server validates each against the contract and the campaign's catalog), `trend`
JSONB NULL (CHECK **`ck_agency_compare_views_trend`**: an object or NULL), `campaign_id` NULL (FK
`agency_campaigns` ON DELETE CASCADE, the house rule for a campaign's satellite rows: a view's outcome
sets name that campaign's codes), `shared` (default false), `is_campaign_default` (default false; CHECK
**`ck_agency_compare_views_default`**: needs `campaign_id` and `shared`), `created_at`, `updated_at` (no
trigger; the repository sets it). **`uq_agency_compare_views_campaign_default`** `(campaign_id) WHERE
is_campaign_default`: at most one default per campaign (the server clears the old one in the same
transaction). **`idx_agency_compare_views_owner`** `(tenant_id, account_id, owner_user_id, updated_at
DESC)` (the caller's own, and the 50-per-owner limit's count), **`idx_agency_compare_views_shared`**
`(tenant_id, account_id, updated_at DESC) WHERE shared`, **`idx_agency_compare_views_campaign`**
`(campaign_id) WHERE campaign_id IS NOT NULL` (the list by campaign, the cascade). A new, empty table;
the FK takes SHARE ROW EXCLUSIVE on `agency_campaigns`, so the Up starts with `SET LOCAL lock_timeout =
'10s'`. **Down** drops the table (every saved view is lost). **Tests**:
`test/integration/db/compare-views-migration.test.ts` (the columns, every CHECK both ways, the unique
index, both cascades, the listing indexes and their plans, the lock timeout, down then up) and the down →
up inventory suite.

### 0065 — `migrations/0065_session_events_offline_index.sql`

Compare agents' trend days (docs/compare-agents.md §7). **`idx_agency_session_events_offline`**
`(session_id, at) WHERE to_state = 'offline' OR from_state = 'offline'` on
`agency_agent_session_events`: a session's offline boundaries, by session. A live session goes
`offline` without `left_at` and the agent's next join reuses the row, so a session row is not one
stretch of logged-in time; the trend's `COMPARE_LOGGED_IN_DAYS_SQL` finds the online spans from the
session's start and these boundaries (two or three a session a day) instead of every state change.
Its predicate repeats the index's (`OFFLINE_BOUNDARY_EVENT_SQL`). `CREATE INDEX IF NOT EXISTS` after
`SET LOCAL lock_timeout = '10s'`, so a deployment may build it `CONCURRENTLY` first on a large table;
an invalid index left under the name by a failed concurrent build fails the migration. **Down** drops
it. **Tests**: `test/integration/db/session-events-offline-index-migration.test.ts` (the definition,
a statement repeating the predicate uses it, the invalid-index refusal, down then up), the server's
`test/integration/api/compare-agents.test.ts` (the days, open sessions with offline gaps) and the
down → up inventory suite.

### 0066 — `migrations/0066_session_events_break_overrun_index.sql`

Compare agents' breaks over their limit (docs/compare-agents.md §7).
**`idx_agency_session_events_break_overrun`** `(campaign_id, at) WHERE break_overrun_seconds IS NOT
NULL` on `agency_agent_session_events`: the events that ended a break over its limit (0060's column,
at most one per break), by campaign and time. `COMPARE_BREAK_OVERRUNS_SQL` read them through
`idx_agency_session_events_campaign_at`, every state change of the window (on a month of 100 agents,
1.4M events: 86 ms and 28,000 buffers; on this index 1.8 ms and 3,100). `CREATE INDEX IF NOT EXISTS`
after `SET LOCAL lock_timeout = '10s'`, so a deployment may build it `CONCURRENTLY` first on a large
table; an invalid index left under the name by a failed concurrent build fails the migration.
**Down** drops it. **Tests**: `test/integration/db/session-events-break-overrun-index-migration.test.ts`
(the definition and comment, a statement repeating the predicate uses it, the invalid-index refusal,
down then up), the server's `test/integration/agency/compare-break-overrun-index.test.ts` (the read's
own statement is planned on it) and the down → up inventory suite.

### 0067 — `migrations/0067_campaign_templates.sql`

Campaign templates (docs/campaign-templates.md, CT1–CT21; wire shapes in
`packages/contracts/src/api/agency/campaign-templates.ts`). **`agency_campaign_templates`** (new): `id`,
`tenant_id`, `account_id` NULL (NULL = an organisation template, shared by the tenant's accounts; no FK on
either, as `account_settings`, open question 2), `name` `VARCHAR(80)`, `description` `VARCHAR(280)` NULL,
`based_on_template_id` NULL (self FK, no cascade: templates are archived, never deleted; CHECK
**`ck_agency_campaign_templates_based_on`**: an organisation template is based on none), `sections` JSONB
(default `{}`; CHECK **`ck_agency_campaign_templates_sections`**: an object, keyed by section, an absent key
following the next level; the server checks each section as a campaign create would), `is_default`,
`version` (default 1, bumped by every content save), `created_by`, `updated_by`, `archived_by` (user ids,
no FK), `created_at`, `updated_at` (no trigger; the repository's content writes set it), `archived_at`.
**`uq_agency_campaign_templates_default`** `(tenant_id, account_id) NULLS NOT DISTINCT WHERE is_default AND
archived_at IS NULL`: one live default per scope, the organisation scope included; an archived default is
not counted. **`idx_agency_campaign_templates_scope`** `(tenant_id, account_id) WHERE archived_at IS NULL`:
the list, the name check and the in-use check. Name uniqueness (CT13: case and repeated spaces folded) is
NOT an index: the write's transaction checks it under a transaction advisory lock on the scope.
**`agency_campaign_template_versions`** (new): `(template_id, version)` primary key, `template_id` FK ON
DELETE CASCADE, `name`, `based_on_template_id`, `sections`, `saved_by`, `saved_at`: every saved state,
written in the transaction that bumps the version. **`agency_campaigns.template_source`** JSONB NULL: the
template a campaign was made from and each section's source (CT9), a record never read at run time; NULL
without one (and on a retry campaign, CT7). Two new empty tables; the ADD COLUMN is catalog-only but takes
ACCESS EXCLUSIVE on `agency_campaigns`, so the Up starts with `SET LOCAL lock_timeout = '10s'`. **Down**
drops the column and both tables (every template, its history and every campaign's record of it).
**Tests**: `test/integration/db/campaign-templates-migration.test.ts` (both tables' columns, both CHECKs
both ways, the default index per scope including the organisation's and an archived default, the
versions' key and cascade, `template_source`, the lock timeout, down then up), the server's
`test/integration/agency/campaign-template-repository.test.ts` (the repository, and the contract's column
defaults pinned to `agency_campaigns`' DEFAULTs) and the down → up inventory suite.

### 0068 — `migrations/0068_campaign_templates_archived_index.sql`

Campaign templates' Archived list (docs/campaign-templates.md CT14).
**`idx_agency_campaign_templates_archived`** `(tenant_id, account_id) WHERE archived_at IS NOT NULL` on
`agency_campaign_templates`: the twin of 0067's live `idx_agency_campaign_templates_scope`, so
`GET /proxy/agency/campaign-templates?archived=true` reads one scope's archive instead of scanning every
tenant's templates. The repository's list names `archived_at IS NOT NULL` (or `IS NULL`) in its statement,
so the planner proves which index applies. `CREATE INDEX IF NOT EXISTS` after `SET LOCAL lock_timeout =
'10s'`, so a deployment may build it `CONCURRENTLY` first; an invalid index left under the name by a failed
concurrent build fails the migration. **Down** drops it. **Tests**:
`test/integration/db/campaign-templates-archived-index-migration.test.ts` (the definition and comment, the
list's statement uses it, the invalid-index refusal, down then up) and the down → up inventory suite.

### 0069 — `migrations/0069_call_log_inbound_campaign.sql`

One call log per campaign, P2 (docs/call-log.md §4).
**`agency_inbound_calls.campaign_id`** (UUID, nullable, no FK) is the campaign the call is filed
under, the column the campaign Call log reads; **`campaign_source`** (VARCHAR(16), nullable) says how
it came by it: `contact` (its number is on the campaign's list), `route`, `agent`, `supervisor`
(contract `AGENCY_INBOUND_CAMPAIGN_SOURCES`; the last three are written by a later phase).
**`ck_agency_inbound_calls_campaign_source`**: both NULL, or both set with a source of the list;
added `NOT VALID` here and validated by 0070 (0057 / 0058's split).
**Backfill**: every call with a `matched_campaign_id` is filed under it (`contact`), `updated_at`
kept (the trigger is disabled around it); an unmatched call stays NULL (CL10). The arrival writes
both from now on (`insertArrival`). **A large table** adds the columns and backfills in batches
before the deploy (the file's header, DEPLOYMENT.md 12): the columns are `ADD COLUMN IF NOT
EXISTS`, their types are checked (a column pre-added with another type fails the migration), and
the UPDATE files only what is still unfiled. The same UPDATE repairs the calls that arrived
under an older image after a rollback.
**`agency_manual_calls.callback_of_inbound_call_id`** (UUID, nullable, no FK): the Missed inbound
call a soft-phone call was placed from (its Call back, CL1). `SET LOCAL lock_timeout = '10s'`.
**Down** drops the CHECK and the three columns; the call-back links are lost.
**Tests**: `test/integration/db/call-log-inbound-migration.test.ts` (the columns, the CHECK from
every side, the backfill with `updated_at` kept, the documented pre-deploy path: columns added
and a batch run first, then the migration; the wrong-type refusal; the CHECK `NOT VALID` after
0069 and validated after 0070; down then up) and the down → up inventory suite.

### 0070 — `migrations/0070_call_log_inbound_indexes.sql`

0069's indexes and the validation of its CHECK (`VALIDATE CONSTRAINT
ck_agency_inbound_calls_campaign_source`), out of its ACCESS EXCLUSIVE.
**`idx_agency_inbound_calls_campaign`** `(campaign_id, arrived_at DESC, id DESC) WHERE campaign_id IS
NOT NULL` on `agency_inbound_calls`: the campaign Call log's inbound branch
(`listCallLogForCampaign`), a keyset range per campaign.
**`idx_agency_manual_calls_callback_of`** `(callback_of_inbound_call_id) WHERE
callback_of_inbound_call_id IS NOT NULL` on `agency_manual_calls`: the call backs of a page's missed
calls. `CREATE INDEX IF NOT EXISTS` after `SET LOCAL lock_timeout = '10s'`; an invalid index left
under either name by a failed concurrent build fails the migration. On a large table the inbound
index can be built `CONCURRENTLY` before the deploy once 0069's two columns are added by hand and its
backfill batches run (`DEPLOYMENT.md` 12); the call-backs one cannot (its column is 0069's own) and
needs none, being empty on that release. **Down** drops both.
**Tests**: `test/integration/db/call-log-inbound-migration.test.ts` (both definitions and comments,
the invalid-index refusal, down then up), the server's
`test/integration/api/agency-call-log-inbound.test.ts` (the inbound branch is planned on the
index) and the down → up inventory suite.

### 0071 — `migrations/0071_call_settings.sql`

One call log per campaign, P3 (docs/call-log.md §5).
**`agency_call_settings`**: the account's call settings, one optional row per (tenant, account)
(`uq_agency_call_settings_account`); no row reads as the defaults. `require_campaign` (BOOLEAN, default
false) is the setting "Every call must belong to a campaign"; `require_campaign_since` (TIMESTAMPTZ) is
when it was last switched on, set exactly while it is on (`ck_agency_call_settings_since`): a call that
began before it may finish as it is. `updated_by` (no FK). No FK to tenants or accounts, as
`agency_softphone_settings` and `account_settings`. `trg_agency_call_settings_updated_at`. Its own table
rather than a column of either of those: the rule governs inbound calls as much as the soft phone, and
`account_settings` is the operator's row, cached and versioned (docs/call-log.md §5 "Where the setting
lives"). The repository is the server's (`AgencyCallSettingsRepository`, B12).
**`agency_inbound_routes.default_campaign_id`** (UUID, nullable, no FK, as `pool_campaign_ids`): the
campaign a caller on no list is filed under at arrival (`agency_inbound_calls.campaign_id`,
`campaign_source = 'route'`). The server checks it names a campaign of the account that is not archived,
and requires it while the account's setting is on.
**`idx_agency_inbound_routes_default_campaign`** `(default_campaign_id) WHERE default_campaign_id IS NOT
NULL AND deleted_at IS NULL`: the live routes that file callers under a campaign, asked before that
campaign completes itself, is started with nothing to dial, stopped or archived.
`SET LOCAL lock_timeout = '10s'`: one ADD COLUMN with no default and one index on a table of a few rows
per account that every inbound arrival reads. **Down** drops the index, the column and the table: the
setting and every route's default campaign are lost; calls already filed keep their `campaign_id`.
**Tests**: `test/integration/db/call-settings-migration.test.ts` (the columns, one row per account, the
CHECK both ways, the trigger, the route column, the index's definition and a statement that uses it, the
lock timeout, down then up), `inbound-migration.test.ts` (the route's column inventory) and the down → up
inventory suite.

### 0072 — `migrations/0072_attempts_account_created_index.sql`

One call log per campaign, P5 (docs/call-log.md §7).
**`idx_agency_attempts_account_created`** `(tenant_id, account_id, created_at DESC, id DESC)` on
`agency_call_attempts`: an account's dialler attempts, newest first, the dialler branch of the account's
All calls and the agent's My calls (`listCallLog` at the account's and an agent's scope), a keyset range
as `idx_agency_attempts_keyset` is within one campaign. Not partial: an attempt that never dialled is a
row of the list. The other two types already had theirs (`idx_agency_manual_calls_account`,
`idx_agency_manual_calls_agent`, `idx_agency_inbound_calls_account_arrived`,
`idx_agency_inbound_calls_missed_assignee`). One more index written on every dial, the size of
`idx_agency_attempts_keyset`. `CREATE INDEX IF NOT EXISTS`, so a large table can have it built
`CONCURRENTLY` before the deploy (`db-hygiene.md` §2); Up refuses an invalid index left under the name.
`SET LOCAL lock_timeout = '10s'`. **Down** drops the index. **Tests**:
`test/integration/db/attempts-account-index-migration.test.ts` (the definition, an account's keyset page
planned on it with no sort, the invalid-index refusal, down then up).

### 0073 — `migrations/0073_inbound_calls_from_index.sql`

One call log per campaign, P6: inbound calls in customer history (docs/call-log.md §8,
docs/customer-history.md).
**`idx_agency_inbound_calls_from`** `(tenant_id, account_id, from_e164, arrived_at DESC, id DESC)
WHERE from_e164 IS NOT NULL` on `agency_inbound_calls`: an account's inbound calls from one number,
newest first, the customer history's inbound reads (`CUSTOMER_HISTORY_SQL.pageInboundCalls` and the
inbound arms of `callStats` and `pageCallbacks`), walked per visible account in keyset order as
`idx_agency_manual_calls_destination` (0016) is. Partial: a withheld number is never searched for.
`idx_agency_inbound_calls_answered_from` (0033: the same keys, answered calls only) is a subset of it
and is left in place: on analysed calls, answered and missed, a statement that asks for a caller's
answered calls is still planned on 0033's (smaller, and it needs no filter); with every call answered
the planner takes this one. Whether 0033's is still worth its write is open (docs/call-log.md §9).
One more index written on every inbound arrival. `CREATE INDEX IF NOT EXISTS`, so a large table can
have it built `CONCURRENTLY` before the deploy (`db-hygiene.md` §2); Up refuses an invalid index left
under the name. `SET LOCAL lock_timeout = '10s'`. **Down** drops the index. **Tests**:
`test/integration/db/inbound-from-index-migration.test.ts` (the definition, a number's keyset page of
missed calls planned on it with no sort, the invalid-index refusal, down then up).

### 0074 — `migrations/0074_abandonment_grace_rollup_rebuild.sql`

No schema change (AG1). `ABANDONMENT_BRIDGE_GRACE_MS` went from 1000 ms to 3000 ms, so
`ABANDONED_ATTEMPT_PREDICATE_SQL` no longer counts a call bridged up to 3 s after the carrier's
answer. Every read of the predicate changes with the deploy; the Insights rollup's stored
`abandoned` does not, so the Up marks every bucket in `agency_insights_rollup_buckets` in
`agency_insights_rollup_dirty`, newest bucket first, and the job recomputes it (0014's backfill;
about 45 buckets a second, so Insights says "updating" for a while on a large database). `abandon_reason` on
attempts settled before the deploy keeps `bridge_late` for a 1–3 s bridge: diagnosis only, read by
nothing. **Down** is a no-op. **Tests**: `test/integration/db/abandonment-grace-rollup-migration.test.ts`
(every held bucket marked, no rollup row changed, down then up) and the down → up inventory suite.

### 0075 — `migrations/0075_abandonment_grace_setting.sql`

The abandonment grace per campaign (AG1–AG5: "configurable, but default to 3").
**`agency_campaigns.abandonment_grace_ms`** (INTEGER NOT NULL DEFAULT 3000): how long after the
carrier's answer the agent's audio may connect before a call counts as abandoned, in ms.
`ck_agency_campaign_abandonment_grace`: exactly 1000, 2000, 3000, 4000 or 5000 (whole seconds, each a
bucket boundary of `agency_answer_to_bridge_seconds`), validated here (a small table).
**`agency_call_attempts.bridge_grace_ms`** (INTEGER NOT NULL DEFAULT 3000): the grace the attempt is
judged by, stamped from its campaign's setting when the row is created (`AgencyAttemptRepository.create`
and `.beginWrapupRedial` read it from the campaign in the INSERT) and never rewritten.
`ABANDONED_ATTEMPT_PREDICATE_SQL` compares `bridged_at - answered_at` with it, so the predicate stays
one row of one table (no join), and a change to the campaign's setting applies to new calls only.
Named apart from the campaign's column because the predicate's names are unqualified. Rows before 0075
read 3000, the grace AG1 counts them with: no figure changes. `ck_agency_attempt_bridge_grace` (the same
five values) is added `NOT VALID`; 0076 validates it. Both ADD COLUMNs have a constant default
(catalogue only on Postgres 11+, no rewrite) under `SET LOCAL lock_timeout = '10s'`. The attempts
column is `IF NOT EXISTS` and its CHECK is added only when missing, so a large table can have both
added and validated before the deploy (`DEPLOYMENT.md` 12); one found with another definition is
refused. **Down** drops both CHECKs and columns. **Tests**:
`test/integration/db/abandonment-grace-setting-migration.test.ts` (types and defaults, the CHECKs both
ways, NOT VALID after 0075 alone and validated after 0076, a row from before 0075 reading 3000, the
pre-run found and a wrong one refused, down then up) and the down → up inventory suite.

### 0076 — `migrations/0076_abandonment_grace_check_validate.sql`

Validates 0075's `ck_agency_attempt_bridge_grace` in its own transaction (0041 / 0044's split): one scan
of `agency_call_attempts` under SHARE UPDATE EXCLUSIVE, reads and writes proceeding; every older row
holds the default, so it cannot fail. **Down** is a no-op (0075's Down drops the CHECK). **Tests**: as
0075.

### 0077 — `migrations/0077_credential_concurrency_cap.sql`

A concurrency cap per carrier account (docs/carriers.md CR13).
**`telephony_credentials.max_concurrent_calls`** (INTEGER, nullable, no default): at most this many live
calls on the tenant's carrier account at once, across every account of the tenant (a credential serves
them all, B20). NULL is no cap of its own, so every existing credential keeps none. In addition to the
global, account and per-account carrier scopes (B22); the server takes it in the same Redis transaction as
those, keyed by the credential id, and reads it here (cached a few seconds). Set at create or by the
super-admin's `PATCH /telephony-credentials/:id/concurrency` (`setConcurrencyCap`, refused once revoked);
read by `getConcurrencyCap`. **`chk_telephony_credentials_max_concurrent_calls`**: NULL or > 0 (the API
bounds it at 1000). A catalogue-only ADD COLUMN on a table of a few rows per tenant, under `SET LOCAL
lock_timeout = '10s'` (every tenant dial reads it). **Down** drops the CHECK and the column: every cap is
lost. **Tests**: `test/integration/db/credential-concurrency-cap-migration.test.ts` (the column, the CHECK
both ways, the lock timeout, down then up), `repositories/telephony-credential.repository.test.ts` (create,
set, clear, the revoked refusal, the read) and the down → up inventory suite.

### 0078 — `migrations/0078_integration_links.sql`

An account's link to MagickVoice (docs/integrations.md §2, MV4–MV12). **`agency_integration_links`**: one
row per link an account admin made; `tenant_id` (FK `tenants` ON DELETE CASCADE), `account_id` (no FK,
the request's context account), `provider` (`magickvoice` only, `ck_agency_integration_links_provider`),
`status` (`connected`, `failed`, `disconnected`, `ck_agency_integration_links_status`), MagickVoice's ids
and names for the integration, account, tenant and key as `GET /integrations/v1/me` returned them
(`external_*`, TEXT), `key_prefix` (the only part of the key ever shown), `key_version` (1, then one more
per Replace key, `ck_agency_integration_links_key_version`), the key sealed by the server's credential
sealer (`key_ciphertext`, `key_wrapped_dek`, `key_kek_id`; bound to tenant, row id, provider and version),
`scopes` (JSONB array) and `capabilities` (JSONB object) at the last successful check
(`ck_agency_integration_links_scopes` / `_capabilities`), `last_verified_at`, `last_checked_at`,
`last_error_code`, the actors (`created_by`, `updated_by`, `disconnected_by`; no FK) and `disconnected_at`.
**`ck_agency_integration_links_sealed`**: all three sealed parts while live, none once disconnected
(Disconnect erases the key). **`ck_agency_integration_links_disconnected`**: `disconnected_at` set exactly
when disconnected, `disconnected_by` only with it. **`uq_agency_integration_links_live`** (tenant_id,
account_id, provider) WHERE status <> 'disconnected': one live link per account and provider, and the
index the live link's reads and writes use. `updated_at` has no trigger (the repository sets it). A new,
empty table under `SET LOCAL lock_timeout = '10s'` (its tenant FK locks `tenants`). **Down** drops the
table: every link and sealed key is lost. **Tests**: `test/integration/db/integration-links-migration.test.ts`
(columns, every CHECK both ways, the unique index and its plan, the tenant cascade, the lock timeout, down
then up), the server's `test/integration/agency/integration-link-repository.test.ts` and the down → up
inventory suite.

### 0079 — `migrations/0079_campaign_automation_rules.sql`

A campaign's automation rules (`docs/integrations.md` §6, MV20–MV29). **`agency_campaigns.automation_rules`**
(JSONB NOT NULL DEFAULT `'[]'`): a list of `AgencyAutomationRule` (trigger, conditions, action), `[]` for
none. **`ck_agency_campaign_automation_rules`**: a JSON array of at most 20 (validated here: a small table);
the rule model and the codes against the outcome list are the campaign write's (`campaign-config.ts`).
Inherited by a retry campaign (appended to the INSERT after the shared column list, as the station's
settings are), held by an account template's `automations` section. A constant default (catalogue only,
no rewrite) under `SET LOCAL lock_timeout = '10s'`. (0078 is the MagickVoice link's.) **Down** drops the
CHECK and the column. **Tests**: `test/integration/db/automation-rules-migrations.test.ts` (the column and
its default, the CHECK both ways, the lock timeout, down then up) and the down → up inventory suite.

### 0080 — `migrations/0080_agency_action_runs.sql`

The automation rules' run log and outbox (`docs/integrations.md` §7–§8, MV30–MV39).
**`agency_action_runs`**: one row per firing of a rule, for one call (`attempt_id`, no FK: the run log
outlives the call's purge) or one transition (`transition_at`); `campaign_id` an FK to `agency_campaigns`
ON DELETE CASCADE. The rule's id and a copy (`rule`), `trigger`, `call_type`, `action_kind`, the rendered
`payload`, `status` (`pending`, `sending`, `sent`, `delivered`, `read`, `failed`, `skipped`, `cancelled`),
`reason` / `detail`, `tries` (bumped at the claim, the fence of every later write), `next_attempt_at`,
`claimed_at` (the lease), `external_id`, and **`idempotency_key`**, generated as `'run_' || id`, unique because the id is (no index of its own).
CHECKs: the status, trigger, call type (`campaign`) and action lists; the subject (a call trigger names an
attempt and no transition, a campaign trigger the reverse); `tries` 0–100; a `sending` row has a claim; the
payload and rule are objects. **Unique indexes that carry invariants**: `uq_agency_action_runs_attempt`
`(rule_id, attempt_id) WHERE attempt_id IS NOT NULL` and `uq_agency_action_runs_transition`
`(campaign_id, rule_id, transition_at) WHERE transition_at IS NOT NULL`, the de-dup keys the enqueue's
`ON CONFLICT DO NOTHING` relies on. The claim reads `idx_agency_action_runs_due` `(next_attempt_at, id)
WHERE status = 'pending'` and `idx_agency_action_runs_lease` `(claimed_at) WHERE status = 'sending'`;
`idx_agency_action_runs_campaign` `(campaign_id, created_at)` serves a campaign's runs and the cascade. `idx_agency_action_runs_finished` `(finished_at) WHERE status IN (the finished statuses)` is the retention purge's walk (MV39). A
new, empty table; its FK takes SHARE ROW EXCLUSIVE on `agency_campaigns` for the moment it takes, under
`SET LOCAL lock_timeout = '10s'`. No `updated_at` trigger: every write sets it. **Down** drops the table.
**Tests**: `test/integration/db/automation-rules-migrations.test.ts` (defaults and the generated key, the
de-dup keys, every CHECK, the indexes, the cascade, down then up), the server's
`test/integration/agency/action-runs.test.ts` (the enqueue, the claim under two claimers, the lease and
the fence, the worker end to end) and the down → up inventory suite.

### 0081 — `migrations/0081_agency_action_runs_attempt_index.sql`

One call's automation runs (`docs/integrations.md` §7, MV61), for the attempt's Call page.
**`idx_agency_action_runs_attempt_created`** `(attempt_id, created_at DESC, id DESC) WHERE attempt_id IS NOT
NULL`: the run log's read with `attempt_id` walks one call's runs (at most the campaign's 20 rules) in the
log's own order, where 0080's `uq_agency_action_runs_attempt` leads with `rule_id` and
`idx_agency_action_runs_campaign` would walk the campaign's every run. A plain `CREATE INDEX IF NOT EXISTS`
under `SET LOCAL lock_timeout = '10s'` (a deployment may build it `CONCURRENTLY` first; an invalid index
under the name fails the Up). **Down** drops it. **Tests**:
`test/integration/db/action-runs-attempt-index-migration.test.ts` (the definition, the invalid-index
refusal, down then up), the plan in the server's `test/integration/api/automation-runs-routes.test.ts` and
the down → up inventory suite.

### 0082 — `migrations/0082_action_run_safety_indexes.sql`

The two reads of the automation runs' safety checks (`docs/integrations.md` §8, MV53, MV54).
**`idx_agency_action_runs_contact_cap`** `(tenant_id, account_id, (payload->>'to'), (payload->>'templateName'))
WHERE action_kind = 'whatsapp_template'`: the per-contact cap, one template to one number per linked
account in the window, counted before a WhatsApp run is written and again just before its send (the
number and the template are only in the rendered payload). **`idx_agency_action_runs_pace`**
`(tenant_id, account_id, sent_at) WHERE sent_at IS NOT NULL`: the worker's sends per account in the last
minute and the oldest of them. Both `IF NOT EXISTS` under `SET LOCAL lock_timeout = '10s'` (a new, small
table). **Down** drops both. **Tests**: `test/integration/db/action-run-safety-indexes-migration.test.ts`
(both definitions, the plans that read them, the lock timeout, down then up), the server's
`test/integration/agency/action-run-safety.test.ts` and the down → up inventory suite.

### 0083 — `migrations/0083_action_run_sends.sql`

What a run's send and its status checks keep (`docs/integrations.md` §8, MV69–MV74), on
`agency_action_runs`: the last try's answer (`request_id`, `error_code` the transport's code beside
`reason`, `retryable`), the key the last send went under (`key_ref`, `<link id>:<key version>`) and
whether its outcome is still unclear (`send_unclear BOOLEAN NOT NULL DEFAULT false`, MV81), MagickVoice's word for the message (`external_status`, CHECKed to v1's five:
`queued`, `sent`, `delivered`, `read`, `failed`), `delivered_at`, `read_at`, and the status check's
schedule (`next_check_at`, NULL when not followed; `checks SMALLINT NOT NULL DEFAULT 0`, 0–1000, the
check's fence). `ck_agency_action_runs_next_check`: only a `sent` or `delivered` run with an
`external_id` is followed. The three CHECKs are added `NOT VALID` (0084 validates them).
**`idx_agency_action_runs_check_due`** `(tenant_id, account_id, next_check_at, id) WHERE
next_check_at IS NOT NULL AND status IN ('sent', 'delivered')`: the check's claim, a loose index scan
of the accounts with followed runs and each account's oldest due runs (MV82). Catalogue-only column
adds under `SET LOCAL lock_timeout = '10s'`; the index is on columns 0083 adds, so it cannot be built
beforehand, and is empty when built.
**Down** drops the index and the columns. **Tests**: `test/integration/db/action-run-sends-migration.test.ts`
(the columns, every CHECK both ways, the index and the due read's plan, the lock timeout, down then
up), the server's `test/integration/agency/action-run-sends.test.ts` and the down → up inventory suite.

### 0084 — `migrations/0084_action_run_sends_validate.sql`

Validates 0083's three CHECKs (`ck_agency_action_runs_external_status`, `_checks`, `_next_check`)
under SHARE UPDATE EXCLUSIVE, as 0076 validates 0075's. **Down** is a no-op (`SELECT 1`): 0083's Down
drops them. **Tests**: `test/integration/db/action-run-sends-migration.test.ts` (each CHECK added NOT
VALID by 0083, validated by 0084) and the down → up inventory suite.

### 0085 — `migrations/0085_action_run_unclear_index.sql`

The automation worker's sweep after a campaign's Stop (`docs/integrations.md` MV98).
**`idx_agency_action_runs_unclear`** `(campaign_id) WHERE send_unclear AND status IN ('pending',
'sending')`: the runs whose last send is unclear and not finished, a handful at any moment, which the
sweep reads every pass to cancel those whose campaign stopped longer ago than
`AGENCY_AUTOMATION_UNCLEAR_AFTER_STOP_HOURS`. `IF NOT EXISTS` under `SET LOCAL lock_timeout = '10s'`, as
0082. **Down** drops it. **Tests**: `test/integration/db/action-run-unclear-index-migration.test.ts`
(the definition, the sweep's plan reads it, the lock timeout, down then up), the server's
`test/integration/agency/action-run-unclear-after-stop.test.ts` and the down → up inventory suite.

### 0086 — `migrations/0086_integration_link_signing_secret.sql`

The signing secret MagickVoice signs a link's events with, on `agency_integration_links`
(docs/integrations.md MV106–MV110): the current secret sealed (`webhook_secret_ciphertext`,
`_wrapped_dek`, `_kek_id`, with its `_fingerprint` and `_set_at`; all or none,
`ck_agency_integration_links_webhook_secret`), its `webhook_secret_version` (0 before any, part of the
seal's context and the save's fence), and the secret a Replace secret displaced with its version and
`webhook_previous_secret_until` (all or none, only beside a current one,
`ck_agency_integration_links_webhook_previous`; an older version, `_webhook_version`). A disconnected
link holds none (`_webhook_disconnected`). The CHECKs are validated in place: a small table.
**Down** drops the columns. **Tests**: `test/integration/db/integration-signing-secret-migration.test.ts`
and the down → up inventory suite.

### 0087 — `migrations/0087_integration_events.sql`

`agency_integration_events`: the webhook receiver's de-dup (MV111–MV114), one row per `(link_id,
event_id)` (`pk_agency_integration_events`), the link's tenant and account, MagickVoice's event type
and what the receiver did (`result`, a CHECK), `received_at` read by the retention purge's batches
(`idx_agency_integration_events_received`, 30 days). Cascades with the link's row. Never the body.
**Down** drops the table. **Tests**: as 0086's.

### 0088 — `migrations/0088_integration_link_events_cursor.sql`

The events sweep's place on `agency_integration_links` (docs/integrations.md MV120–MV125):
`events_cursor` (MagickVoice's opaque cursor, every event before it applied; NULL from the oldest event
MagickVoice keeps; 1–2048 characters, `ck_agency_integration_links_events_cursor`), `events_claimed_at`
(the sweep's claim, to the millisecond: its order and its writes' fence), `events_polled_at` and
`events_poll_error` (the last pass that caught up, and why the last one did not, `behind` included:
whether events flow), `events_apply_failures` (passes in a row whose apply threw at the cursor, 0 or
more, `ck_agency_integration_links_events_apply_failures`; at five the event is gone past, MV121) and
`events_retry_at` (MagickVoice's `Retry-After` on the events read, MV124). No index: a small table.
The CHECKs are validated in place. **Down** drops the columns. **Tests**:
`test/integration/db/integration-events-cursor-migration.test.ts` and the down → up inventory suite.

### 0089 — `migrations/0089_integration_link_events_failed_event.sql`

Which event the events sweep's apply failures belong to (docs/integrations.md MV121 amended, MV157),
on `agency_integration_links`: `events_apply_failed_event_id` (the MagickVoice event whose apply threw
on the passes `events_apply_failures` counts; 1–128 characters or NULL,
`ck_agency_integration_links_events_apply_failed`) and `events_apply_passed_event_ids` (the events at
the cursor the sweep went past, so a pass that reads the page again goes past them uncounted; at most
100, `ck_agency_integration_links_events_apply_passed`). Before it, a fifth failed pass went past every
event on the page whose apply threw; now only the one that built up the count. 0088 is not edited.
The CHECKs are validated in place. **Down** drops the columns and puts back 0088's comment on
`events_apply_failures`. **Tests**: `test/integration/db/integration-events-failed-event-migration.test.ts`
and the down → up inventory suite.

### 0090 — `migrations/0090_call_style.sql`

`agency_call_style` (docs/talking-style.md §10.2, TS22–TS27): one row per dialler or soft-phone call the
talking style sample considered, keyed by the call leg (`call_id`, correlation only, no FK: deleted with
its call by the retention purge and the erasure path). `call_kind` `campaign` (with `attempt_id` and
`attempt_number`) or `manual` (neither), never inbound (D7). `status`: `queued` (taken, counted against
the daily cap), then `scored`, `no_speakers` or `failed`; or `too_short`, `capped`, `not_sampled`, decided at
enqueue. The measured figures (`measureTalk`), the checklist the model read (no conduct flag, D9),
`mood_shift`, `moments` (at most 16 cited lines, never text) and the request's tokens; CHECKs on every
enumeration and count (`objections_answered` ≤ raised, empathy only with a hardship). Indexes: a
campaign's window over scored rows (`idx_agency_call_style_campaign_scored`) and over the rest
(`…_campaign_unscored`), an agent's calls (`…_agent`), the daily cap's count of calls taken by
`created_at` (`…_taken`), the retention purge's cutoff on `call_started_at` (`…_started`). **Down** drops the table. **Tests**:
`test/integration/db/talking-style-migrations.test.ts` and the down → up inventory suite.

### 0091 — `migrations/0091_coaching_plans.sql`

`agency_coaching_plans` (TS28, D1, D11, D14): one to three distinct judged focus facets for one agent on
one campaign (`ck_agency_coaching_plans_focus`), aims, the server's `baseline` and `shown` records (CP4),
a note, the evidence calls, the review date and note; `status` `active` / `completed` / `cancelled` with
`closed_at` set exactly when not active. One active plan per agent and campaign
(`uq_agency_coaching_plans_active`). No `shared_at` or `acknowledged_at` (D1). Campaign and tenant FKs
cascade. **Down** drops the table. **Tests**: as 0090's.

### 0092 — `migrations/0092_style_moment_feedback.sql`

`agency_style_moment_feedback` (TS24): a supervisor's "Not right?" on a call's cited moment, one per
call, facet and supervisor (`uq_agency_style_moment_feedback`); `facet` a model facet, `verdict`
`did_happen` / `did_not_happen` / `wrong_line`, the `rubric_version` it was read with. FK to
`agency_call_style` ON DELETE CASCADE (it goes with the reading) and to tenants;
`idx_agency_style_moment_feedback_tenant` serves the demotion count. `agency_style_facet_demotions`
(primary key tenant, `rubric_version`, `facet`; `demoted_at`; FK to tenants ON DELETE CASCADE, none to
the answers): a facet recorded as demoted to shown only when its answers first pass the threshold, so
the demotion stays when the answers go with their readings, until the checklist version changes.
**Down** drops both tables. **Tests**: as 0090's.

### 0093 — `migrations/0093_call_style_erasure.sql`

A data-subject erasure takes the call's talking style with it (docs/talking-style.md §10.8, TS26). The
trigger `trg_agency_calls_style_erasure` (AFTER UPDATE OF `analysis_status` ON `agency_calls`, for a row
that BECOMES `deleted`) runs `agency_call_style_erasure()` in the erasure's own transaction: it deletes
the call's `agency_call_style` row (its 0092 answers cascade) and removes the call from every coaching
plan's `evidence` in the tenant, keeping the rest of the plan. The erasure is an operator's statement
today, so the rule lives in the database where no path can miss it. `SET LOCAL lock_timeout = '2s'`
(CREATE TRIGGER takes SHARE ROW EXCLUSIVE on the hot `agency_calls`: it fails fast and the deploy is
retried rather than stall call writes; `db-hygiene.md`). **Down** drops the trigger and the
function. **Tests**: `test/integration/db/call-style-erasure-migration.test.ts`, the trigger inventory
in `baseline.test.ts` and the down → up suite.

### 0094 — `migrations/0094_twilio_provider.sql`

Twilio's provider row (docs/twilio.md TW1, TW2): `('twilio', 'Twilio', 'inactive')` inserted into
`telephony_providers`, `ON CONFLICT (name) DO NOTHING`, as 0002 seeded Plivo's. Credentials may be
made (`telephony_credentials.provider` references the row by name); numbers, allocations and
campaigns may not use it until 0095 activates it. One row; no lock timeout. **Down** deletes the row
only while no `phone_numbers.provider_id` and no `telephony_credentials.provider` references it.
**Tests**: `test/integration/db/twilio-provider-migration.test.ts`, the seed rows and the down → up
suite in `baseline-down-up.test.ts`.

### 0095 — `migrations/0095_twilio_active.sql`

Twilio's dial path ships (docs/twilio.md TW2, §4 TW-D): the `twilio` provider row 0094 seeded inactive
becomes `active`, as 0019 activated Plivo's, so numbers, concurrency allocations and campaigns may name
it. One row updated in the small provider table; no lock timeout. **Down** sets it back to `inactive`.
**Tests**: `test/integration/db/twilio-active-migration.test.ts`, the seed rows and the down → up suite
in `baseline-down-up.test.ts`.

### 0096 — `migrations/0096_predictive_campaign_settings.sql`

A campaign's dialling mode and its predictive settings (docs/predictive.md §5, phase 2 stage 3):
`dialling_mode` (`power` default, `predictive`), `predictive_ceiling` (1–3, default 2),
`predictive_target_abandoned_pct` (above 0, default 2), `predictive_min_agents` (1–1000, default 10),
`no_agent_action` (`static_audio` only; it plays `abandon_announcement_id`) and `machine_detection`
(stored, off). Every existing campaign is `power`. Two CHECKs bind only a predictive campaign: the
target under the campaign's own `abandonment_ceiling_pct`, and `assignment_mode = 'pool'` (PD4's
backstop; the write paths refuse the conflict with their own codes first). `lock_timeout` 10 s on
the small campaigns table. **Down** drops the constraints and columns. **Tests**:
`test/integration/db/predictive-settings-migration.test.ts` and the down → up suite in
`baseline-down-up.test.ts`.

### 0097 — `migrations/0097_pooled_attempt_markers.sql`

Two markers on `agency_call_attempts` (docs/predictive.md §13, phase 3): `pooled`, a dial placed
ring first with no agent reserved (its agent, if any, picked at the answer), and
`surplus_cancelled`, a ringing dial pacing hung up as surplus to the free agents (outcome
`canceled`, PR21). Both `NOT NULL DEFAULT false`, a catalogue change with no rewrite under
`lock_timeout` 10 s; existing rows are not backfilled. Per-agent figures leave pooled calls out of
an agent's dials, and campaign figures show surplus cancels apart as "Rings cancelled". **Down**
drops both. **Tests**: `test/integration/db/pooled-attempt-markers-migration.test.ts`, the down → up
suite in `baseline-down-up.test.ts`, and the server's `pooled-dialing.test.ts` (written by
`createPooled` and `endCancelledRinging`).

### 0098 — `migrations/0098_machine_auto_disposition.sql`

An automatic outcome on a `machine` attempt (docs/predictive.md stage 8; docs/decisions.md OD2,
amended): `ck_agency_attempt_auto_disposition` is dropped and added back NOT VALID (no scan of the
attempts table, enforced on writes) with six outcomes, `machine` beside 0022's five; the column
comment of `agency_campaigns.outcome_dispositions` names it too. Answering-machine detection
settles a dial a machine answered as `machine` (Plivo and Twilio, `docs/carriers.md`).
`lock_timeout` 10 s. **Down** puts 0022's five back, NOT VALID. **Tests**:
`test/integration/db/machine-auto-disposition-migration.test.ts` and the down → up suite in
`baseline-down-up.test.ts`.

### 0099 — `migrations/0099_analysis_bulk_retry.sql`

A supervisor's bulk summary retry runs on the capacity live calls leave (docs/call-log.md §11,
CL56). **`dialer_analysis_jobs.bulk_retry_at`** `TIMESTAMPTZ` (new, nullable, no default, a
comment): stamped `now()` by `requeueFailedForRetry`, cleared by `requeueForManualRetry` (one call
a supervisor asks for runs at the ordinary priority). `claimRunnable` orders
`(bulk_retry_at IS NOT NULL), next_attempt_at NULLS FIRST, created_at`, so a bulk-retried job is
claimed after every other due job. No index: the claim reaches the queued rows through
`idx_dialer_analysis_jobs_runnable` and sorts the due ones. Catalog-only ADD COLUMN under
`lock_timeout` 10 s. **Down** drops the column. **Tests**:
`test/integration/db/analysis-bulk-retry-migration.test.ts`, the claim order in
`test/integration/repositories/dialer-analysis-bulk-retry.test.ts`, and the down → up suite in
`baseline-down-up.test.ts`.

### 0100 — `migrations/0100_analysis_retry_index.sql`

The index a supervisor's summary retry reads (docs/call-log.md §11), built out of 0099's ACCESS
EXCLUSIVE as 0055 is out of 0054's: **`idx_dialer_analysis_jobs_retryable`**
`(account_id, updated_at) WHERE status IN ('failed', 'expired')`, with a comment. `failedRetryWhere`
spells the same `status IN`, so the count the Call log and All calls show a supervisor and the
bulk press's pick read an account's failed and expired jobs of the window, not every job it ever
had. Plain `CREATE INDEX IF NOT EXISTS` under `lock_timeout` 10 s (SHARE until commit: writes
wait); the Up refuses an invalid index a failed `CONCURRENTLY` build left under the name
(db-hygiene.md §2). **Down** drops it. **Tests**:
`test/integration/db/analysis-bulk-retry-migration.test.ts` (the definition, the count's plan on a
seeded history, the invalid-index refusal, down then up) and `baseline-down-up.test.ts`.

### 0101 — `migrations/0101_tenant_access.sql`

Tenant access controls, phase 1 (docs/tenant-access.md TA1, TA2, TA7, TA9). **`tenant_access`**: one
row per tenant whose account is not active, no row = active; `tenant_id` the key (tenant ON DELETE
CASCADE), `level` (`read_only` only; `notice` and `locked` reserved), `reason` (five codes),
`message` (1–500 after trim), `agent_message` (NULL = the standard line, else 1–300 after trim),
`internal_note` (≤ 2000, super-admins only), `since` (kept when only the text changes), `set_by`
(super-admin, ON DELETE SET NULL), `created_at`, `updated_at` (no trigger: the repository sets it,
at least a millisecond past its previous value, and its epoch ms are the view's `version`). `ck_agency_campaign_pause_reason` gains
`account_on_hold` (plain drop and re-add on the small campaigns table, validated) and
`ck_agency_inbound_calls_closed_cause` gains it NOT VALID (widening, no scan). `lock_timeout` 10 s.
**Down** drops the table, rewrites an `account_on_hold` pause to `supervisor` and an
`account_on_hold` inbound row to `switched_off` (a NOT VALID CHECK still applies on UPDATE), and
puts 0021's and 0030's lists back (the closed cause NOT VALID). **Tests**:
`test/integration/db/tenant-access-migration.test.ts`,
`test/integration/repositories/tenant-access.repository.test.ts` and the down → up suite in
`baseline-down-up.test.ts`.


### 0102 — `migrations/0102_unreachable_outcome.sql`

Switched off or not reachable, and the carrier's cause on every call (docs/decisions.md SO1–SO3).
**`agency_calls`** gains `carrier_hangup_cause` (TEXT: the classifier's raw cause, the carrier's
status, hang-up cause and reason as sent, lower-cased; causes only, never a number) and
`carrier_sip_code` (VARCHAR(10)), both nullable with no default (no rewrite), written on every
carrier-reported terminal. `unreachable` is added, NOT VALID (widening, no scan), to
`ck_webrtc_status`, `ck_agency_attempt_auto_disposition` (0098's six plus it), and
`agency_manual_calls`' `ck_agency_manual_call_outcome` and `ck_agency_manual_call_end_reason`;
`agency_campaigns.outcome_dispositions`' column comment names it. `lock_timeout` 10 s. **Down**
rewrites `unreachable` rows (and a contact's `last_outcome`) to `no_answer` (what a bare 480 is classified as), puts the old lists
back NOT VALID and drops the two columns. Pinned by
`test/integration/db/unreachable-outcome-migration.test.ts`.

### 0103 — `migrations/0103_campaign_call_tones.sql`

A campaign's call tones, on or off (docs/agent-station.md AS24). **`call_tones`** `BOOLEAN NOT NULL
DEFAULT true` on `agency_campaigns`: `true` leaves each agent's own sound setting to decide, `false`
silences the campaign's call tones for every agent on it (served on the session bootstrap). A
catalog-only add on a small table after `SET LOCAL lock_timeout = '10s'`. **Down** drops the column.
**Tests**: `test/integration/db/campaign-call-tones-migration.test.ts` and the down → up suite in
`baseline-down-up.test.ts`.

### 0104 — `migrations/0104_campaign_agent_visibility.sql`

What agents can see, per campaign (docs/decisions.md AV). **`agent_visibility`** `JSONB NOT NULL
DEFAULT '{}'` on `agency_campaigns`, with `chk_agency_campaign_agent_visibility_object` (an object,
never an array, a scalar or JSON null): optional keys `customer_details`, `call_history`,
`past_outcomes`, `recordings`, `outcome_filter`, `outcome_filter_codes`, `number_search`, each read
as its default (today's behaviour) when absent. The number stays `phone_display` (0056). A
catalog-only add on a small table after `SET LOCAL lock_timeout = '10s'`; the CHECK reads the
existing rows once under the same lock.
**Down** drops the column. **Tests**: `test/integration/db/campaign-agent-visibility-migration.test.ts`
and the down → up suite in `baseline-down-up.test.ts`.

### 0105 — `migrations/0105_softphone_dnc_override_policy.sql`

Who may call a do-not-call number from the soft phone (docs/security.md §1.1, SEC1–SEC4).
**`agents_may_override_dnc`** `BOOLEAN NOT NULL DEFAULT false` on `agency_softphone_settings`: off,
only a supervisor (`agency.supervise`) may call a DNC-listed number with an override note.
**`idx_agency_manual_calls_dnc_override`** on `agency_manual_calls (tenant_id, account_id,
created_at DESC) WHERE dnc_override_entry_id IS NOT NULL`: the supervisors' `dnc_override` alerts
(SEC4), and the per-person daily cap (SEC3) until the cap moved to the overrides' audit rows, which a
customer's erasure does not delete. The column add is catalog-only; the index is
`IF NOT EXISTS` (build it `CONCURRENTLY` first on a large table). Both after
`SET LOCAL lock_timeout = '10s'`. **Down** drops the index and the column. **Tests**:
`test/integration/db/softphone-dnc-override-policy-migration.test.ts` and the down → up suite in
`baseline-down-up.test.ts`.

### 0106 — `migrations/0106_dnc_entry_origin_campaign.sql`

The campaign an agent's account-wide Do Not Call mark came from (docs/security.md §1.1, SEC5).
**`origin_campaign_id`** `UUID NULL` on `dnc_entries`, no default and no foreign key: SEC5 writes an
agent's mark for the account (`campaign_id` NULL), so Insights' "Do Not Call marks" of a campaign
(`dncMarkedStatement`) also counts the rows whose origin is that campaign. A count, never a scope:
the dial-time check and `uq_dnc_scope` ignore it, and the DNC routes never answer with it (the
repository names its columns). Catalog-only, after `SET LOCAL lock_timeout = '10s'`. **Down** drops
the column. **Tests**: `test/integration/db/dnc-entry-origin-campaign-migration.test.ts` and the
down → up suite in `baseline-down-up.test.ts`.

### 0107 — `migrations/0107_tenant_dialling_policy.sql`

A tenant's dialling policy, set by a super admin (docs/security.md §1.2, SEC10–SEC19). **`tenant_dialling_policy`**,
one optional row per tenant (`tenant_id` the key, `ON DELETE CASCADE`): `calling_ceiling_start` /
`calling_ceiling_end` (TIME, both or neither, `start < end`, `ck_tenant_dialling_policy_ceiling`: the
hours of the customer's day no call is placed outside, SEC10), `allowed_calling_codes` (TEXT[], 1–50
codes of 1–3 digits, `ck_tenant_dialling_policy_codes`: the countries calls may go to, SEC14),
`max_abandonment_ceiling_pct` (DOUBLE PRECISION in (0, 100], `ck_tenant_dialling_policy_abandonment`,
SEC17), each NULL for the platform's default; `dialled_calling_codes` (TEXT[] NOT NULL DEFAULT '{}', at
most 300: the non-home codes already called, so the first call to each is audited once, SEC16);
`updated_by` (a super admin, `ON DELETE SET NULL`) and the `update_updated_at` trigger. No CHECK on
`agency_campaigns` changes (SEC-D: campaigns above a tenant's maximum are clipped at run time).
`lock_timeout` 10 s. **Down** drops the table. **Tests**:
`test/integration/db/tenant-dialling-policy-migrations.test.ts` and the down → up suite.

### 0108 — `migrations/0108_account_calling_window.sql`

The account's own calling window, for a soft-phone call filed under no campaign (docs/security.md
SEC13). Four columns on **`agency_call_settings`**: `calling_window_start` / `calling_window_end` (TIME
NOT NULL, default `00:00` / `24:00`: the whole day, so the tenant's ceiling alone holds an account
that never set it), `calling_days` (SMALLINT[] NOT NULL, default every day, ISO 1–7 by
`ck_agency_call_settings_calling_days`) and `default_timezone` (VARCHAR(64) NOT NULL, default
`Asia/Kolkata`, non-blank by `ck_agency_call_settings_timezone`). Constant defaults, no rewrite;
`lock_timeout` 10 s. **Down** drops the columns and CHECKs. **Tests**: as 0107's.

### 0109 — `migrations/0109_user_sessions_revoked_at.sql`

The server's per-person sign-out (docs/security.md SEC21). **`sessions_revoked_at`** `TIMESTAMPTZ`
NULL on `users`: every sign-in whose `auth_time` is at or before it is refused 401
`session_revoked` by the session middleware and `POST /auth/session`. Set by Sign out of all
devices (the person, or an admin who manages them), by a removal that leaves the person no active
seat in any organisation (in the removal's transaction) and by deactivating the user row. NULL:
never revoked. A catalog-only add after `SET LOCAL lock_timeout = '10s'`. **Down** drops the
column. **Tests**: `test/integration/db/user-sessions-revoked-at-migration.test.ts` and the down →
up suite in `baseline-down-up.test.ts`.

### 0110 — `migrations/0110_super_admin_mfa.sql`

Super-admin two-step sign-in and revocable sessions (docs/security.md §3, SEC40–SEC48). On
`super_admins`: **`token_version`** `INTEGER NOT NULL DEFAULT 1` (`chk_super_admins_token_version`,
≥ 1), carried in every session as `ver` and bumped to end them all (SEC47); the sealed TOTP secret
**`mfa_kek_id`** `TEXT`, **`mfa_wrapped_dek`** and **`mfa_secret_ciphertext`** `BYTEA`, all set or
all null (`chk_super_admins_mfa_sealed_together`, SEC42); **`mfa_secret_version`** `INTEGER NOT NULL
DEFAULT 0` (≥ 0), bound into the seal so an earlier secret does not open as the current one;
**`mfa_enabled_at`** `TIMESTAMPTZ`, set when set-up is confirmed, and only with a sealed secret
(`chk_super_admins_mfa_enabled_has_secret`); **`mfa_last_used_step`** `BIGINT`, the last TOTP step
accepted (the replay guard, SEC41). New table **`super_admin_recovery_codes`** (`id`, `admin_id` →
`super_admins` `ON DELETE CASCADE`, `code_hash` 64 lowercase hex (`chk_sa_recovery_code_hash`),
`used_at`, `created_at`; `uq_sa_recovery_code` on `(admin_id, code_hash)`): ten per admin, stored as
SHA-256, each used once (SEC43). Every existing admin starts without two-step sign-in and sets it up
at the next sign-in. Catalog-only adds on a small table after `SET LOCAL lock_timeout = '10s'`.
**Down** drops the table, the constraints and the columns. **Tests**:
`test/integration/db/super-admin-mfa-migration.test.ts` and the down → up suite in
`baseline-down-up.test.ts`.

### 0111 — `migrations/0111_inbound_caller_id_verification.sql`

Whether the carrier vouched for an inbound caller's number (docs/security.md SEC93, SEC94).
**`caller_id_verification`** `VARCHAR(16) NOT NULL DEFAULT 'unknown'` on `agency_inbound_calls`,
with `ck_agency_inbound_calls_caller_id_verification` (`verified`, `unverified`, `unknown`) added
NOT VALID: written once by the answer webhook's `insertArrival` (Twilio's `StirVerstat`; `unknown`
for Plivo, which sends nothing this repo reads), shown on the agent's panel, never used for routing.
A catalog-only add after `SET LOCAL lock_timeout = '10s'`. **Down** drops the column.
**Tests**: `test/integration/db/inbound-caller-id-verification-migration.test.ts` and the down → up
suite in `baseline-down-up.test.ts`.

### 0112 — `migrations/0112_inbound_caller_id_verification_validate.sql`

Validates 0111's CHECK in its own transaction (0024 / 0025's split), under SHARE UPDATE EXCLUSIVE;
every older row holds the default, so it cannot fail. **Down** is a no-op (0111's Down drops it).
**Tests**: as 0111.

### 0113 — `migrations/0113_dnc_entry_removals.sql`

A removed DNC entry is kept, not deleted (docs/security.md SEC101). **`dnc_entry_removals`**: the
removed `dnc_entries` row copied whole under its own id (`id` PK, `tenant_id` → `tenants` CASCADE,
`account_id` → `accounts` CASCADE, `campaign_id` without FK like the entry's), plus `deleted_at`
(default now()), `deleted_by_user_id` (no FK: the record outlives the user) and `deleted_via`
(`ck_dnc_entry_removals_via`: `dnc_page` or `erasure`). Indexes `idx_dnc_entry_removals_deleted
(tenant_id, deleted_at)` for the retention purge and `idx_dnc_entry_removals_phone (tenant_id,
phone_e164)` for an erasure. The removal is one statement (`WITH gone AS (DELETE … RETURNING *)
INSERT … SELECT FROM gone`) in the transaction that writes its audit row. Every read of the block
list keeps reading `dnc_entries` only, so a removed entry is absent everywhere with no read path
changed, `uq_dnc_scope` keeps one live row per scope and number, and re-adding is an ordinary
insert. A new empty table after `SET LOCAL lock_timeout = '10s'`. **Down** drops the table.
**Tests**: `test/integration/db/dnc-entry-removals-migration.test.ts` and the down → up suite in
`baseline-down-up.test.ts`.

### 0114 — `migrations/0114_data_retention.sql`

Customer data is kept for a period, then purged (docs/security.md SEC100, SEC103, SEC107).
**`tenant_data_retention`**: a super-admin's period for one tenant (`tenant_id` PK → `tenants`
CASCADE, `retention_days` with `ck_tenant_data_retention_days` 1–3650, `updated_by` →
`super_admins` SET NULL, `updated_at`); no row means the deployment's `AGENCY_RETENTION_DAYS`
(default 180). The route also holds a period at or above `RETENTION_MIN_DAYS`, a config value the
database cannot see. **`agency_insights_mark_attempt_buckets()`** is replaced: its DELETE arm no
longer marks buckets dirty in a transaction that has set `magick.retention_purge` to `on`
(`SET LOCAL`, the purge and an erasure), so a campaign's Insights history (counts, no customer
data) survives the purge of its attempts; every other delete, insert and update marks as 0012's
did. A later migration that marks every bucket dirty (as 0074 did) would rebuild buckets purged
before 0120 as empty: it must leave out buckets older than the longest retention period. From 0120
the deleted attempts' counts are carried (`agency_insights_carried_*`) and survive a rebuild.
**`idx_agency_dnc_outbox_settled (tenant_id, updated_at) WHERE status IN ('landed','abandoned')`**:
the purge's walk of a tenant's settled outbox rows. A new table, a function replaced (no table
lock) and a small table's index, after `SET LOCAL lock_timeout = '10s'`. **Down** drops the index,
puts 0012's function back and drops the table. **Tests**:
`test/integration/db/data-retention-migration.test.ts` and the down → up suite in
`baseline-down-up.test.ts`.

### 0115 — `migrations/0115_dnc_source_erasure.sql`

A Do Not Call entry an erasure writes says so (docs/security.md SEC113). **`ck_dnc_entries_source`**
is replaced: 0001's four values (`agent`, `import`, `api`, `regulator`) plus `erasure`, added NOT
VALID (every existing row already holds one of the four). The API's `POST /dnc` still accepts only
the four (`DNC_WRITABLE_SOURCES`): `erasure` is written only by "Erase this number". DROP and ADD
CONSTRAINT with no scan, after `SET LOCAL lock_timeout = '10s'`. **Down** puts the four-value CHECK
back, NOT VALID, so a row an erasure wrote does not fail it. **Tests**:
`test/integration/db/dnc-source-erasure-migration.test.ts` and the down → up suite in
`baseline-down-up.test.ts`.

### 0116 — `migrations/0116_dnc_source_erasure_validate.sql`

Validates 0115's `ck_dnc_entries_source` in its own transaction (0041 / 0044's split):
`VALIDATE CONSTRAINT` scans `dnc_entries` under SHARE UPDATE EXCLUSIVE, which blocks no reads or
writes. **Down** is a no-op (0115's Down replaces the CHECK). **Tests**: as 0115.

### 0117 — `migrations/0117_calls_destination_index.sql`

An erasure finds every call record to the number (docs/security.md SEC112).
**`idx_agency_calls_destination (tenant_id, destination_phone)`**: most of a number's call records
are reached from the attempt, soft-phone call or inbound call that names them, but a record a
process wrote before it stamped its attempt is named by nothing; its `destination_phone` is the
customer's number. Without the index that read is a scan of the tenant's call history. `CREATE
INDEX IF NOT EXISTS` (a large deployment builds it CONCURRENTLY before the deploy, `db-hygiene.md`
§2) and the invalid-index check of 0072, after `SET LOCAL lock_timeout = '10s'`. **Down** drops it.
**Tests**: `test/integration/db/calls-destination-index-migration.test.ts` (definition, the plan
uses it, the invalid-index refusal, down → up) and the down → up suite in `baseline-down-up.test.ts`;
the erasure's own statement is EXPLAINed in
`apps/server/test/integration/maintenance/customer-erasure.test.ts`.

### 0118 — `migrations/0118_tenant_dialling_nanp_areas.sql`

A tenant's allow-list may name a NANP area outside the US and Canada (docs/security.md SEC14a).
The server reads `1` as the US and Canada only; a number in another NANP country or territory is
its own destination, `1-` and its area code (`1-876`). 0107's **`ck_tenant_dialling_policy_codes`**
and **`ck_tenant_dialling_policy_dialled`** are replaced: each element is one to three digits or
`1-` and three digits; which area codes count is the server's rule. After `SET LOCAL
lock_timeout = '10s'` (a table of one row per tenant at most). **Down** puts back 0107's CHECKs
NOT VALID, so a row that names an area keeps it (it only narrows under the older code) and later
writes are checked as before. **Tests**: `test/integration/db/tenant-dialling-policy-migrations.test.ts`
(both lists, the refusals, down with such a row, up) and the down → up suite in
`baseline-down-up.test.ts`.

### 0119 — `migrations/0119_dnc_erasure_hold.sql`

An erasure keeps the number blocked where it was already listed (docs/security.md SEC9a, SEC113).
**`dnc_entries.erasure_held_at`** (TIMESTAMPTZ, NULL): set when "Erase this number" finds an
ordinary entry already at exactly the scope it would write (`uq_dnc_scope` allows no second row),
so the entry keeps its `source`, `reason` and `added_by` and still cannot be removed:
`removeEntrySql` deletes no row with it set, as it deletes no `source = 'erasure'` row. Never
cleared. Not part of `uq_dnc_scope`. Catalog-only ADD COLUMN after `SET LOCAL lock_timeout =
'10s'`. **Down** drops the column (a held entry becomes removable again). **Tests**:
`test/integration/db/dnc-erasure-hold-migration.test.ts` and the down → up suite in
`baseline-down-up.test.ts`; the hold itself in
`apps/server/test/integration/maintenance/customer-erasure.test.ts`.

### 0120 — `migrations/0120_insights_rollup_carried.sql`

The Insights rollup keeps the counts of attempts the retention purge or an erasure deleted, through
every later rebuild of their buckets (docs/security.md SEC107). **`agency_insights_carried_agents`**,
**`agency_insights_carried_codes`**, **`agency_insights_carried_facets`**: each the key and measure
columns of its `agency_insights_rollup_*` table (same unique key, NULLS NOT DISTINCT; the 15-minute
bucket CHECK; `campaign_id` → `agency_campaigns` CASCADE; no header table, since a bucket's totals
are the sum of its agent rows). The purge and an erasure insert into them, adding on conflict, in
the transaction that deletes the attempts (`insightsCarryCtes`); the recompute adds a bucket's
carried rows to what it counts from the attempts left (`INSIGHTS_RECOMPUTE_SQL`). Counts only, no
customer data. Three new empty tables after `SET LOCAL lock_timeout = '10s'`. **Down** drops them.
**Tests**: `test/integration/db/insights-rollup-carried-migration.test.ts` (columns equal to the
rollup's, the key adds, the CHECK, the cascade, down → up), the down → up suite in
`baseline-down-up.test.ts`, and end to end
`apps/server/test/integration/agency/insights-rollup-carried.test.ts`.

### 0121 — `migrations/0121_contacts_source_contact_index.sql`

Deleting a contact finds the retries made from it without reading the whole roster (docs/security.md
SEC112). **`idx_agency_contacts_source_contact (source_contact_id) WHERE source_contact_id IS NOT
NULL`**: the column is a foreign key to the same table, ON DELETE SET NULL (0001), so Postgres looks
its value up once for every contact deleted, and with no index each lookup was a scan of every
tenant's contacts. An erasure of a number in many campaigns ran into the statement timeout and was
rolled back; the retention purge paid the same per contact. Measured on 1,000,000 contacts
(Postgres 16): deleting 50 took 7.9 s before and 4 ms after. `CREATE INDEX IF NOT EXISTS` (a large
deployment builds it CONCURRENTLY before the deploy, `db-hygiene.md` §2) and the invalid-index check
of 0072, after `SET LOCAL lock_timeout = '10s'`. **Down** drops it. **Tests**:
`test/integration/db/contacts-source-contact-index-migration.test.ts` (definition, the foreign key's
own statement is planned on it, 50 contacts deleted with no scan, every foreign key to a table an
erasure or the purge deletes from has an index, the invalid-index refusal, down → up) and the down →
up suite in `baseline-down-up.test.ts`.

### 0123, 0124 — `migrations/0123_action_runs_call_finished.sql`, `0124_action_runs_call_finished_validate.sql`

The run log takes the "any call finishes" trigger (docs/integrations.md MV160).
`ck_agency_action_runs_trigger` (0080) gains `call.finished`, replaced NOT VALID by 0123 (no scan)
and validated by 0124 under SHARE UPDATE EXCLUSIVE, each after `SET LOCAL lock_timeout = '10s'`.
0080's subject CHECK reads `trigger LIKE 'call.%'`, so such a run names its call, and its de-dup key
holds one run per rule per call. **Down** (0123) rewrites a `call.finished` run to
`call.dispositioned`, so the older server can still send a waiting one, and puts 0080's list back NOT
VALID. **Tests**: `test/integration/db/action-runs-call-finished-migration.test.ts` and the down → up
suite in `baseline-down-up.test.ts`. There is no 0122 here.

### 0125 — `migrations/0125_automation_turns.sql`

`agency_automation_turns`: the contact's turn of an automation rule that runs once per contact, or
once in so many hours (docs/integrations.md MV162, MV163). One row per `(contact_id, rule_id)`, its
primary key: a contact belongs to one campaign and a rule id is unique in it. `run_id` names the run
that holds the turn, with no foreign key, since a finished run is purged and its turn is not; whether
that run gave the turn back is read off the run, never stored. `contact_id` cascades, so an erasure and
the purge take a contact's turns with it. `idx_agency_automation_turns_run` serves the run purge. Ids
and times only. A new empty table: its foreign key locks `agency_contacts` against writes for the
moment the transaction lasts, after `SET LOCAL lock_timeout = '10s'`. **Down** drops it, and which
contacts a rule already ran for is forgotten. **Tests**:
`test/integration/db/automation-turns-migration.test.ts`; the server's
`agency/automation-turns.test.ts` and `maintenance/automation-turns-purge.test.ts` for how it is used.

### 0126, 0127 — `migrations/0126_action_runs_steps.sql`, `0127_action_runs_steps_validate.sql`

What a started MagickVoice automation did, and how a run waiting inside it is followed
(docs/integrations.md MV169, MV170). `agency_action_runs` gains **`steps`** (JSONB, NULL or an array:
the automation's send and webhook steps as last reported, no customer data), **`waiting_until`**
(TIMESTAMPTZ, NULL) and **`wait_looks`** (SMALLINT, 0 to 8: the status checks a wait gave the run
beyond 0083's schedule). Catalogue-only ADD COLUMNs with the two CHECKs NOT VALID, validated by 0127
under SHARE UPDATE EXCLUSIVE, each after `SET LOCAL lock_timeout = '10s'`. **Down** (0126) drops the
columns. **Tests**: `test/integration/db/action-runs-steps-migration.test.ts` and the down → up suite
in `baseline-down-up.test.ts`.

### 0128 — `migrations/0128_mobile_number_sign_in.sql`

Agents invited by, and signing in with, a mobile number (docs/mobile-number-sign-in.md).
**`users`**: `email` becomes nullable; `phone_e164` (E.164 CHECK, unique where set:
`uq_users_phone_e164`), `phone_verified_at`, `phone_released_at`; `users_identity_chk` wants an
email address, a number or a released number. **`membership_invites`**: `email` becomes nullable;
`phone_e164` (E.164 CHECK); exactly one of the two (`membership_invites_address_chk`); an invitation
to a number is for an agent (`membership_invites_phone_agent_chk`);
`idx_membership_invites_phone_tenant_created` for the daily limit. **`memberships`**: `paused_at`
(read only with `status = 'inactive'`), `resumed_at`. Starts with `SET LOCAL lock_timeout = '10s'`.
**Down** (development only) deletes invitations to numbers and gives each phone-only person an
address that cannot receive mail, since the older schema cannot hold them. **Tests**:
`test/integration/db/mobile-number-sign-in-migration.test.ts` and the down → up suite in
`baseline-down-up.test.ts`.

### 0129 — `migrations/0129_seat_invitation.sql`

**`memberships.phone_invite_id`** (UUID, FK to `membership_invites`, `ON DELETE SET NULL`): the
invitation to a number a seat was given with (docs/mobile-number-sign-in.md MN6), since one
invitation can give several seats and is issued on one of them. Invitations sent before it are filled
in: a seat's own latest, else the organisation's latest to that person. Starts with
`SET LOCAL lock_timeout = '10s'`. **Down** drops the column. **Tests**:
`test/integration/db/seat-invitation-migration.test.ts` and the down → up suite in
`baseline-down-up.test.ts`.

## Tests

`pnpm test:integration` in `packages/db` runs `test/integration/baseline.test.ts` and
`baseline-down-up.test.ts`. They cover:

- the table set, column shapes, nullability, state CHECKs, JSONB guards and cascades;
- every unique index above, including all live-state pairs of `uq_agency_attempt_live` and its exact
  definition, `uq_agency_campaign_running` (absent after 0015) and `uq_agency_agent_live_tenant` / `uq_agency_agent_live_agent`;
- every `updated_at` trigger firing (with backdated rows, so the check cannot pass vacuously);
- the root-stamping trigger and the retry-lineage columns and indexes;
- the fingerprint function (definition, `NOT STRICT`, `STABLE`, collision behaviour);
- the DNC indexes, the staffing index, the analysis job constraints, the PCM columns;
- UUID typing; enum values and order; audit partition sets and routing for both tables;
- exactly one up and one down marker;
- down then up through node-pg-migrate's runner, comparing a full object inventory (relations,
  functions, enum types, triggers, extensions) before and after;
- the seed rows (asserted only in `baseline-down-up.test.ts`, because `truncateAll` empties
  `telephony_providers`).

## Notes

- `membership_role` values are, in order: `tenant_owner, tenant_admin, account_admin, operator,
  viewer, agent`. The level-5 position of `agent` lives in `packages/contracts/src/rbac.ts`, never
  in enum order.
- The two audit tables differ in shape (`ip_address` `TEXT` vs `INET`; `created_at` vs `timestamp`);
  the merged activity-trail query handles both.
- `uq_agency_agent_live_agent` (one live session per agent across tenants, 0035; `uq_agency_agent_live_tenant` kept beside it for rollback) is the session constraint;
  there is no per-campaign variant.
- `uq_agency_push_devices_user_device` (0036) is the push device's key: one row per agent and
  station device id, across tenants.

## Open questions

1. **Actor-label columns as `UUID`.** `dnc_entries.added_by`, `agency_dnc_outbox.added_by` and
   `agency_ingest_chunks.ingest_job_id` are text. Converting them needs a check that every imported
   value parses.
2. **Foreign-key candidates**, none added yet: `agency_ingest_jobs.campaign_id`,
   `agency_campaign_agents.campaign_id` and `dnc_entries.campaign_id` → `agency_campaigns(id)` (DNC
   must not cascade: the record outlives the campaign); `agency_ingest_chunks.ingest_job_id` →
   `agency_ingest_jobs(id)`; `agency_agent_sessions.agent_user_id`,
   `agency_agent_session_events.agent_user_id`, `agency_call_attempts.dispositioned_by_user_id` →
   `users(id)`; `tenant_id` / `account_id` on `account_settings`, `agency_campaigns`,
   `call_analysis_profiles`, `audio_files`, `announcements`, `feature_flag_overrides` → `tenants` /
   `accounts`. Deliberately without FKs: `agency_call_attempts.webrtc_call_id`,
   `agency_calls.campaign_id` / `agency_attempt_id`, `agency_campaigns.abandon_announcement_id` and
   `analysis_profile_id`, `dialer_analysis_jobs.profile_id`, the `root_*` grouping keys,
   `agency_dnc_outbox.campaign_id`, `membership_invites.claimed_by_user_id` / `invited_by`,
   `audit_logs.call_id`.
3. **`source_row_number`** and `uq_agency_contacts_source_row` are legacy and not written; drop them
   once the launch import has decided whether to keep historic values. Before any roster-replace
   feature (decision B15), the fingerprint index must become partial on liveness.
4. **`users.phone_number`** keeps a placeholder default `'0000000000'`; confirm it is still wanted. It
   is never proved and is not `users.phone_e164` (0128).
5. **Imported clips.** `announcements.type` allows only `'audio'`; at launch, any imported campaign
   whose abandon announcement was text-to-speech needs the clip rendered to a file, or its
   `abandon_announcement_id` set to NULL (the campaign then hangs up silently).
6. **A catalog that already uses the code `redialed`.** 0008 reserves `redialed` as the system
   disposition of a redialled attempt (`AGENCY_REDIALED_DISPOSITION_CODE`), and the campaign config
   validation refuses it from now on. A campaign created before 0008 whose `disposition_catalog`
   already carries `redialed` is NOT migrated: its catalog keeps the entry, and a write that
   re-validates the catalog is refused until it is renamed. Attempts such a campaign dispositioned
   `redialed` by hand read, to the campaign stats, as redialled originals (not counted as a
   conversation). Check imported catalogs for the code before launch.
