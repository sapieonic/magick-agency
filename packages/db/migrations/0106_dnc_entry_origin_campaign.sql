-- 0106_dnc_entry_origin_campaign.sql — the campaign an agent's account-wide Do Not Call mark came
-- from (docs/security.md §1.1, SEC5). 0105 is the last migration before it and is not edited.
--
-- SEC5 makes an agent's mark the account's (`account_id` set, `campaign_id` NULL) where B8 wrote
-- the campaign's. Insights' "Do Not Call marks" for a campaign counted the agent rows scoped to it
-- (`campaign_id = <campaign>`), so without this column every mark made from a campaign's calls
-- would drop out of that campaign's count. The column records which campaign's call the mark was
-- made from, and the read counts it as well. It never widens or narrows the mark: the dial-time
-- check does not read it.
--
-- ── dnc_entries (new column) ──────────────────────────────────────────────────
-- origin_campaign_id UUID NULL   The campaign whose call an agent's account-wide mark came from:
--                                the station's attempt's campaign, a soft-phone call's tag when the
--                                number is on that campaign's list, an inbound call's matched
--                                campaign (the cases B8 and CL6 wrote as the campaign's). NULL on
--                                every other row (imports, the Do Not Call page, tenant-wide marks,
--                                a call on no campaign's list, and every row written before 0106).
--                                No foreign key, as `agency_manual_calls.campaign_id` has none: a
--                                count, never a scope, so a deleted campaign leaves a harmless id.
--
-- ── Locking ───────────────────────────────────────────────────────────────────
-- ADD COLUMN with no default is catalog-only; the ACCESS EXCLUSIVE lock is held for an instant.
-- The Up starts with a lock timeout (db-hygiene.md). No index: the Insights read takes the
-- tenant's entries of the range on `idx_dnc_entries_tenant_created`, as it did.
--
-- ── Down ──────────────────────────────────────────────────────────────────────
-- Drops the column: Insights then counts only campaign-scoped marks again, so the account-wide
-- marks of a release with SEC5 drop out of each campaign's count.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE dnc_entries
  ADD COLUMN IF NOT EXISTS origin_campaign_id UUID;

COMMENT ON COLUMN dnc_entries.origin_campaign_id IS
  'SEC5 (docs/security.md): the campaign whose call an agent''s account-wide mark came from. A count for Insights, never a scope.';

-- Down Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE dnc_entries
  DROP COLUMN IF EXISTS origin_campaign_id;
