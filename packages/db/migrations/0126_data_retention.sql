-- 0126_data_retention.sql — customer data is kept for a period, then purged (docs/security.md §6,
-- SEC100, SEC103, SEC107). 0124 and the numbers before it belong to other changes and are not edited.
--
-- ── tenant_data_retention (new table) ─────────────────────────────────────────
-- A super admin's period for one tenant, overriding the deployment's (`AGENCY_RETENTION_DAYS`,
-- default 180 days). No row = the deployment's period. One row per tenant.
--   retention_days  1–3650; the route also holds it at or above RETENTION_MIN_DAYS (a config value
--                   the database cannot see)
--   updated_by      the super admin who set it (SET NULL: the period outlives the admin)
--   updated_at      when
--
-- ── agency_insights_mark_attempt_buckets() (replaced) ────────────────────────
-- The DELETE arm of the attempts' Insights trigger (0012) marks every bucket a deleted attempt
-- was in for a rebuild; the rebuild counts the attempts left, so a bucket whose attempts the
-- retention purge deleted would be rebuilt as empty and a campaign's history would vanish from
-- Insights. The rollup holds no customer data (counts, durations, codes, our own caller IDs), so it
-- is kept (SEC107): a transaction that sets `magick.retention_purge` to `on` (SET LOCAL, the purge
-- and an erasure) deletes attempts without marking. Any other delete marks as before. INSERT and
-- UPDATE are unchanged.
--
-- ── idx_agency_dnc_outbox_settled (new index) ───────────────────────────────
-- The purge's walk of a tenant's settled outbox rows (they carry the number) by when they settled.
-- Partial: pending and sending rows are never purged.
--
-- ── Locking ───────────────────────────────────────────────────────────────────
-- A new table (FKs take SHARE ROW EXCLUSIVE on tenants and super_admins briefly); CREATE OR REPLACE
-- FUNCTION takes no table lock; the index build takes SHARE on agency_dnc_outbox (a small table:
-- one row per DNC mark sent to MagickVoice) for the length of one read of it. `lock_timeout` 10 s.
--
-- ── Down ──────────────────────────────────────────────────────────────────────
-- Drops the table and the index and puts 0012's function back (every delete marks again).
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

CREATE TABLE tenant_data_retention (
  tenant_id       UUID PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  retention_days  INTEGER NOT NULL,
  updated_by      UUID REFERENCES super_admins(id) ON DELETE SET NULL,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ck_tenant_data_retention_days CHECK (retention_days BETWEEN 1 AND 3650)
);

COMMENT ON TABLE tenant_data_retention IS
  'A tenant''s own customer-data retention period, set by a super admin (docs/security.md SEC100). No row: the deployment''s AGENCY_RETENTION_DAYS (default 180).';

CREATE OR REPLACE FUNCTION agency_insights_mark_attempt_buckets() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO agency_insights_rollup_dirty (campaign_id, bucket_start)
    SELECT DISTINCT campaign_id, agency_insights_bucket(dialed_at)
      FROM new_rows WHERE dialed_at IS NOT NULL;
  ELSIF TG_OP = 'UPDATE' THEN
    INSERT INTO agency_insights_rollup_dirty (campaign_id, bucket_start)
    SELECT DISTINCT campaign_id, agency_insights_bucket(dialed_at)
      FROM (SELECT campaign_id, dialed_at FROM old_rows
            UNION ALL
            SELECT campaign_id, dialed_at FROM new_rows) r
     WHERE dialed_at IS NOT NULL;
  ELSIF coalesce(current_setting('magick.retention_purge', true), '') <> 'on' THEN
    INSERT INTO agency_insights_rollup_dirty (campaign_id, bucket_start)
    SELECT DISTINCT campaign_id, agency_insights_bucket(dialed_at)
      FROM old_rows WHERE dialed_at IS NOT NULL;
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;

COMMENT ON FUNCTION agency_insights_mark_attempt_buckets() IS
  'Marks the insights rollup buckets an attempt statement touched (old and new dialed_at), one mark per distinct bucket. A DELETE in a transaction with magick.retention_purge = on (the retention purge, an erasure) marks nothing, so the rollup keeps the deleted attempts'' counts (0126, SEC107). Called only by the three trg_agency_attempts_insights_* statement triggers.';

CREATE INDEX IF NOT EXISTS idx_agency_dnc_outbox_settled
  ON agency_dnc_outbox (tenant_id, updated_at)
  WHERE status IN ('landed', 'abandoned');

COMMENT ON INDEX idx_agency_dnc_outbox_settled IS
  'Settled outbox rows by tenant and when they settled: the retention purge''s walk (SEC103).';

-- Down Migration

SET LOCAL lock_timeout = '10s';

DROP INDEX IF EXISTS idx_agency_dnc_outbox_settled;

CREATE OR REPLACE FUNCTION agency_insights_mark_attempt_buckets() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO agency_insights_rollup_dirty (campaign_id, bucket_start)
    SELECT DISTINCT campaign_id, agency_insights_bucket(dialed_at)
      FROM new_rows WHERE dialed_at IS NOT NULL;
  ELSIF TG_OP = 'UPDATE' THEN
    INSERT INTO agency_insights_rollup_dirty (campaign_id, bucket_start)
    SELECT DISTINCT campaign_id, agency_insights_bucket(dialed_at)
      FROM (SELECT campaign_id, dialed_at FROM old_rows
            UNION ALL
            SELECT campaign_id, dialed_at FROM new_rows) r
     WHERE dialed_at IS NOT NULL;
  ELSE
    INSERT INTO agency_insights_rollup_dirty (campaign_id, bucket_start)
    SELECT DISTINCT campaign_id, agency_insights_bucket(dialed_at)
      FROM old_rows WHERE dialed_at IS NOT NULL;
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;

COMMENT ON FUNCTION agency_insights_mark_attempt_buckets() IS
  'Marks the insights rollup buckets an attempt statement touched (old and new dialed_at), one mark per distinct bucket. Called only by the three trg_agency_attempts_insights_* statement triggers.';

DROP TABLE IF EXISTS tenant_data_retention;
