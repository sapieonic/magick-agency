-- 0101_tenant_access.sql — tenant access controls, phase 1 (docs/tenant-access.md TA1, TA2, TA7, TA9).
--
-- `tenant_access`: one row per tenant whose account is not active; no row = active. The level
-- stored is `read_only` only (TA2: `notice` and `locked` are reserved names, added to this CHECK
-- when they are built). `tenants.status` is never used for this; `suspended` stays a separate
-- thing. History is not kept here: every set and restore writes `super_admin_audit_log` and
-- `platform_audit_log` (TA12). No `updated_at` trigger: the one writer (`TenantAccessRepository`)
-- sets it explicitly, and the server reads it as the view's `version`.
--
-- Also widens two vocabularies, each by `account_on_hold`:
--  - `agency_campaigns.pause_reason` (TA7: a super-admin's hold pauses every running campaign).
--    The table is small (campaigns, not contacts): a plain drop and re-add scans it under the
--    ACCESS EXCLUSIVE the DROP takes anyway, validated, as 0021 did.
--  - `agency_inbound_calls.closed_cause` (TA9: a caller to a held tenant hears the closed
--    message). Re-added NOT VALID, as 0098 replaced its CHECK: widening cannot make an existing
--    row invalid, and NOT VALID spares the scan. Enforced on every write from here.
-- VARCHAR(24) holds `account_on_hold` (15) in both columns.
--
-- Down drops the table and puts 0021's and 0030's lists back (the closed_cause one NOT VALID). A
-- campaign paused `account_on_hold` would block the pause_reason re-add, so Down first rewrites
-- it to `supervisor` (still paused; a supervisor resumes it, as this pause asks too), as 0021's
-- Down does. An inbound row stamped `account_on_hold` is rewritten to `switched_off`, the nearest
-- cause 0030 knows (the tenant's inbound was turned off): NOT VALID would spare it the re-add's
-- scan, but a NOT VALID CHECK is still enforced on every UPDATE, so the row would refuse every
-- later write (Missed's handled, reopen and assign). That UPDATE scans agency_inbound_calls,
-- under the ACCESS EXCLUSIVE the ALTER after it takes anyway; Down is not run on a live server.
--
-- Locks, held to the commit: SHARE ROW EXCLUSIVE on tenants and super_admins (the new FKs), then
-- ACCESS EXCLUSIVE on agency_campaigns and agency_inbound_calls; the window in which campaign
-- reads and inbound answers queue is the small campaigns scan plus at most lock_timeout (10 s)
-- waiting for each lock, after which the migration fails rather than queueing them longer.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

CREATE TABLE tenant_access (
  tenant_id     UUID PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  level         VARCHAR(16) NOT NULL
                CONSTRAINT ck_tenant_access_level CHECK (level IN ('read_only')),
  reason        VARCHAR(24) NOT NULL
                CONSTRAINT ck_tenant_access_reason CHECK (reason IN
                  ('payment_due', 'trial_ended', 'compliance_review', 'customer_request', 'other')),
  message       TEXT NOT NULL
                CONSTRAINT ck_tenant_access_message CHECK (char_length(btrim(message)) BETWEEN 1 AND 500),
  agent_message TEXT NULL
                CONSTRAINT ck_tenant_access_agent_message CHECK (agent_message IS NULL OR char_length(btrim(agent_message)) BETWEEN 1 AND 300),
  internal_note TEXT NULL
                CONSTRAINT ck_tenant_access_internal_note CHECK (internal_note IS NULL OR char_length(internal_note) <= 2000),
  since         TIMESTAMPTZ NOT NULL DEFAULT now(),
  set_by        UUID NULL REFERENCES super_admins(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE tenant_access IS
  'Tenant access level (docs/tenant-access.md). No row = active. History is in super_admin_audit_log and platform_audit_log.';
COMMENT ON COLUMN tenant_access.level IS
  'read_only only (TA2); notice and locked are reserved and get added to the CHECK when built.';
COMMENT ON COLUMN tenant_access.message IS
  'Shown to every non-agent role of the tenant (TA13).';
COMMENT ON COLUMN tenant_access.agent_message IS
  'Shown to agents; NULL = the standard line (TENANT_ACCESS_STANDARD_AGENT_MESSAGE).';
COMMENT ON COLUMN tenant_access.internal_note IS
  'Super-admins only. Never served to a tenant user.';
COMMENT ON COLUMN tenant_access.since IS
  'When the current level began; kept when only the message changes.';
COMMENT ON COLUMN tenant_access.set_by IS
  'Super-admin who last set the row; NULL only if that super-admin was deleted.';
COMMENT ON COLUMN tenant_access.updated_at IS
  'Set by the repository on every write; its epoch milliseconds are the view''s version and the x-tenant-access header''s v=.';

ALTER TABLE agency_campaigns
  DROP CONSTRAINT ck_agency_campaign_pause_reason,
  ADD CONSTRAINT ck_agency_campaign_pause_reason
    CHECK (pause_reason IS NULL OR pause_reason IN (
      'supervisor', 'abandonment_ceiling', 'carrier_auth', 'carrier_account_unavailable', 'carrier_refusing_calls',
      'account_on_hold'
    ));

COMMENT ON COLUMN agency_campaigns.pause_reason IS
  'Why the campaign is paused: supervisor action, the abandonment guardrail, the carrier refusing the campaign''s credential (carrier_auth), the campaign''s carrier credential no longer being active (carrier_account_unavailable), the carrier refusing the campaign''s dials several times in a row (carrier_refusing_calls), or the tenant''s account put on hold (account_on_hold, docs/tenant-access.md TA7). NULL whenever the campaign is not paused.';

ALTER TABLE agency_inbound_calls
  DROP CONSTRAINT IF EXISTS ck_agency_inbound_calls_closed_cause,
  ADD CONSTRAINT ck_agency_inbound_calls_closed_cause CHECK (
    closed_cause IS NULL OR closed_cause IN ('hours', 'switched_off', 'no_route', 'credential_inactive', 'account_on_hold')
  ) NOT VALID;

COMMENT ON COLUMN agency_inbound_calls.closed_cause IS
  'Why the answer treated the caller as closed: hours, switched_off (the kill switch), no_route, credential_inactive, account_on_hold (the tenant''s account on hold, docs/tenant-access.md TA9). NULL: the route was open (0030).';

-- Down Migration

SET LOCAL lock_timeout = '10s';

DROP TABLE IF EXISTS tenant_access;

-- The nearest reason 0021's CHECK knows: a supervisor pause (still paused; a supervisor resumes it).
UPDATE agency_campaigns SET pause_reason = 'supervisor' WHERE pause_reason = 'account_on_hold';
ALTER TABLE agency_campaigns
  DROP CONSTRAINT ck_agency_campaign_pause_reason,
  ADD CONSTRAINT ck_agency_campaign_pause_reason
    CHECK (pause_reason IS NULL OR pause_reason IN (
      'supervisor', 'abandonment_ceiling', 'carrier_auth', 'carrier_account_unavailable', 'carrier_refusing_calls'
    ));
COMMENT ON COLUMN agency_campaigns.pause_reason IS
  'Why the campaign is paused: supervisor action, the abandonment guardrail, the carrier refusing the campaign''s credential (carrier_auth), the campaign''s carrier credential no longer being active (carrier_account_unavailable), or the carrier refusing the campaign''s dials several times in a row (carrier_refusing_calls). NULL whenever the campaign is not paused.';

-- The nearest cause 0030's CHECK knows: the tenant's inbound switched off. NOT VALID spares the
-- re-add's scan, not a later UPDATE of the row, so the row must not keep a cause the CHECK refuses.
UPDATE agency_inbound_calls SET closed_cause = 'switched_off' WHERE closed_cause = 'account_on_hold';
ALTER TABLE agency_inbound_calls
  DROP CONSTRAINT IF EXISTS ck_agency_inbound_calls_closed_cause,
  ADD CONSTRAINT ck_agency_inbound_calls_closed_cause CHECK (
    closed_cause IS NULL OR closed_cause IN ('hours', 'switched_off', 'no_route', 'credential_inactive')
  ) NOT VALID;
COMMENT ON COLUMN agency_inbound_calls.closed_cause IS
  'Why the answer treated the caller as closed: hours, switched_off (the kill switch), no_route, credential_inactive. NULL: the route was open (0030).';
