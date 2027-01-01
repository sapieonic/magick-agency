-- 0128_campaign_names_unique.sql — no two campaigns of an account share a name
-- (docs/decisions.md "Campaign names (CN)").
--
-- ── agency_campaign_name_key(name) ──────────────────────────────────────────
-- How two names are compared: Unicode-compatibility folded, trimmed, repeated spaces made one, case
-- folded. The rule of account and campaign template names (`nameKey`, apps/server/src/utils/name-key.ts),
-- in SQL because an index holds this one. Built-ins only, so IMMUTABLE holds and a restored dump
-- builds the index with an empty search_path.
--
-- ── uq_agency_campaigns_name ────────────────────────────────────────────────
-- Unique on (tenant, account, key) over the campaigns that are not archived. An index, not a check
-- before the write: two people creating one name at the same moment end as one campaign and one
-- 23505, whatever the isolation level (a retry campaign is created under REPEATABLE READ, where a
-- locked check reads an old snapshot).
--
-- ── agency_campaigns.name_shared_before_rule (new) ──────────────────────────
-- The campaigns that already shared a name when this ran. They keep their names and are left out of
-- the index, so this migration cannot fail on them and nothing is renamed. Every campaign of such a
-- group is marked, not all but one, so none of them is special. The mark is only ever set here:
-- the trigger below clears it when the campaign takes a name again.
--
-- ── trg_agency_campaigns_name ───────────────────────────────────────────────
-- BEFORE INSERT, and BEFORE UPDATE of the columns the rule reads. A campaign takes a name when it is
-- created, renamed to a different key, moved, or restored from the archive. Then it loses the mark,
-- so the index judges it against every unmarked campaign, and the trigger refuses it when a marked
-- one holds the name, as the same violation of the same constraint name. The marked campaigns only
-- ever grow fewer, so reading them from a snapshot is safe: an old snapshot can refuse a name freed
-- a moment ago, never let a second one in. An update that leaves the key as it was (a change of
-- case, a save that sends the same name) takes nothing and always passes.
--
-- ── Locking ─────────────────────────────────────────────────────────────────
-- ADD COLUMN with a constant default is catalogue-only, but holds ACCESS EXCLUSIVE on
-- agency_campaigns to the end of the transaction, so no campaign is written between the marking and
-- the index. The table is small (campaigns, not calls), so the index builds at once. The updated_at
-- trigger is off for the marking: it is not an edit of the campaign. `SET LOCAL lock_timeout` first
-- (db-hygiene.md).
--
-- ── Down ────────────────────────────────────────────────────────────────────
-- Drops the trigger, the index, the column and the functions. No campaign changes. Applied again,
-- the marks are worked out afresh from the names as they then stand.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

CREATE FUNCTION agency_campaign_name_key(name TEXT) RETURNS TEXT
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
  AS $$ SELECT lower(btrim(regexp_replace(normalize($1, NFKC), '\s+', ' ', 'g'))) $$;

COMMENT ON FUNCTION agency_campaign_name_key(TEXT) IS
  'How two campaign names are compared (CN1): compatibility folded, trimmed, repeated spaces made one, case folded.';

ALTER TABLE agency_campaigns ADD COLUMN name_shared_before_rule BOOLEAN NOT NULL DEFAULT false;

COMMENT ON COLUMN agency_campaigns.name_shared_before_rule IS
  'True: already shared its name with another campaign of the account when 0128 made names unique (CN4). Cleared when it takes a name again; never set after 0128.';

ALTER TABLE agency_campaigns DISABLE TRIGGER trg_agency_campaigns_updated_at;

UPDATE agency_campaigns c
   SET name_shared_before_rule = true
  FROM (SELECT tenant_id, account_id, agency_campaign_name_key(name) AS name_key
          FROM agency_campaigns
         WHERE archived_at IS NULL
         GROUP BY 1, 2, 3
        HAVING count(*) > 1) shared
 WHERE c.archived_at IS NULL
   AND c.tenant_id = shared.tenant_id
   AND c.account_id = shared.account_id
   AND agency_campaign_name_key(c.name) = shared.name_key;

ALTER TABLE agency_campaigns ENABLE TRIGGER trg_agency_campaigns_updated_at;

CREATE UNIQUE INDEX uq_agency_campaigns_name
  ON agency_campaigns (tenant_id, account_id, agency_campaign_name_key(name))
  WHERE archived_at IS NULL AND NOT name_shared_before_rule;

CREATE FUNCTION agency_campaign_take_name() RETURNS TRIGGER
  LANGUAGE plpgsql
  AS $$
BEGIN
  -- An archived campaign holds no name; it takes one again when it is restored.
  IF NEW.archived_at IS NOT NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE'
     AND OLD.archived_at IS NULL
     AND NEW.tenant_id = OLD.tenant_id
     AND NEW.account_id = OLD.account_id
     AND agency_campaign_name_key(NEW.name) = agency_campaign_name_key(OLD.name) THEN
    RETURN NEW;
  END IF;
  NEW.name_shared_before_rule := false;
  IF EXISTS (SELECT 1 FROM agency_campaigns c
              WHERE c.tenant_id = NEW.tenant_id
                AND c.account_id = NEW.account_id
                AND c.name_shared_before_rule
                AND c.archived_at IS NULL
                AND c.id <> NEW.id
                AND agency_campaign_name_key(c.name) = agency_campaign_name_key(NEW.name)) THEN
    RAISE EXCEPTION 'duplicate key value violates unique constraint "uq_agency_campaigns_name"'
      USING ERRCODE = 'unique_violation', CONSTRAINT = 'uq_agency_campaigns_name', TABLE = 'agency_campaigns';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_agency_campaigns_name
  BEFORE INSERT OR UPDATE OF name, archived_at, tenant_id, account_id ON agency_campaigns
  FOR EACH ROW EXECUTE FUNCTION agency_campaign_take_name();

-- Down Migration

SET LOCAL lock_timeout = '10s';

DROP TRIGGER IF EXISTS trg_agency_campaigns_name ON agency_campaigns;
DROP FUNCTION IF EXISTS agency_campaign_take_name();
DROP INDEX IF EXISTS uq_agency_campaigns_name;
ALTER TABLE agency_campaigns DROP COLUMN IF EXISTS name_shared_before_rule;
DROP FUNCTION IF EXISTS agency_campaign_name_key(TEXT);
