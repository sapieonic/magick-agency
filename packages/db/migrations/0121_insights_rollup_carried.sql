-- 0121_insights_rollup_carried.sql — the Insights rollup keeps the counts of attempts the
-- retention purge or an erasure deleted, through every later rebuild of their buckets
-- (docs/security.md §6, SEC107; docs/insights.md "Shape").
--
-- The rollup is recomputed from the attempts in a bucket, never incremented (0012). 0114 stopped a
-- purge or erasure from marking the buckets of the attempts it deletes, but any later mark of the
-- same bucket (another attempt in the same 15 minutes ends or is written up, or a mark already
-- waiting when the erasure ran) rebuilt it from the attempts left, and the deleted attempts'
-- counts were gone. So the purge and the erasure now carry those counts here, in the transaction
-- that deletes the attempts, computed by the same measures over the attempts about to go (with
-- their agent, contact zone and call row still readable). The recompute adds a bucket's carried
-- rows to what it counts from the attempts left. Counts, durations, codes, the agent and our own
-- caller IDs only: no customer data (the rollup's own columns, nothing more).
--
-- ── agency_insights_carried_agents, _codes, _facets (new tables) ──────────────
-- One per rollup breakdown table, the same key and measure columns
-- (agency_insights_rollup_agents, _codes, _facets), summed into on conflict: two deletions in a
-- bucket add up. No header table: a bucket's totals are the sum of its agent rows, as the rollup's
-- own are. Rows of a deleted campaign go with it (FK CASCADE); otherwise never deleted, as the
-- rollup's buckets are not.
--
-- ── Locking ───────────────────────────────────────────────────────────────────
-- Three new empty tables; their FKs take SHARE ROW EXCLUSIVE on agency_campaigns for an instant.
-- `SET LOCAL lock_timeout = '10s'` first.
--
-- ── Down ──────────────────────────────────────────────────────────────────────
-- Drops the tables: the next rebuild of a bucket with carried rows loses the deleted attempts'
-- counts again.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

CREATE TABLE agency_insights_carried_agents (
  campaign_id            UUID NOT NULL REFERENCES agency_campaigns(id) ON DELETE CASCADE,
  bucket_start           TIMESTAMPTZ NOT NULL,
  agent_user_id          UUID,
  dials                  BIGINT NOT NULL DEFAULT 0,
  connected              BIGINT NOT NULL DEFAULT 0,
  conversations          BIGINT NOT NULL DEFAULT 0,
  bridged                BIGINT NOT NULL DEFAULT 0,
  abandoned              BIGINT NOT NULL DEFAULT 0,
  answered               BIGINT NOT NULL DEFAULT 0,
  talk_us                BIGINT NOT NULL DEFAULT 0,
  wrapup_us              BIGINT NOT NULL DEFAULT 0,
  wrapup_measured        BIGINT NOT NULL DEFAULT 0,
  redials_placed         BIGINT NOT NULL DEFAULT 0,
  redials_connected      BIGINT NOT NULL DEFAULT 0,
  redial_chains_at_limit BIGINT NOT NULL DEFAULT 0,
  reopened_dials         BIGINT NOT NULL DEFAULT 0,
  reopened_connected     BIGINT NOT NULL DEFAULT 0,
  manual_dials           BIGINT NOT NULL DEFAULT 0,
  manual_connected       BIGINT NOT NULL DEFAULT 0,
  overrides_used         BIGINT NOT NULL DEFAULT 0,
  recorded_connected     BIGINT NOT NULL DEFAULT 0,
  callbacks_booked       BIGINT NOT NULL DEFAULT 0,
  human_connects         BIGINT NOT NULL DEFAULT 0,
  CONSTRAINT ck_agency_insights_carried_agents_bucket CHECK (bucket_start = agency_insights_bucket(bucket_start))
);

CREATE UNIQUE INDEX uq_agency_insights_carried_agents
  ON agency_insights_carried_agents (campaign_id, bucket_start, agent_user_id) NULLS NOT DISTINCT;

CREATE TABLE agency_insights_carried_codes (
  campaign_id       UUID NOT NULL REFERENCES agency_campaigns(id) ON DELETE CASCADE,
  bucket_start      TIMESTAMPTZ NOT NULL,
  agent_user_id     UUID,
  disposition_code  VARCHAR(50),
  conversations     BIGINT NOT NULL DEFAULT 0,
  dials             BIGINT NOT NULL DEFAULT 0,
  CONSTRAINT ck_agency_insights_carried_codes_bucket CHECK (bucket_start = agency_insights_bucket(bucket_start))
);

CREATE UNIQUE INDEX uq_agency_insights_carried_codes
  ON agency_insights_carried_codes (campaign_id, bucket_start, agent_user_id, disposition_code) NULLS NOT DISTINCT;

CREATE TABLE agency_insights_carried_facets (
  campaign_id    UUID NOT NULL REFERENCES agency_campaigns(id) ON DELETE CASCADE,
  bucket_start   TIMESTAMPTZ NOT NULL,
  facet          VARCHAR(16) NOT NULL,
  key            TEXT,
  agent_user_id  UUID,
  n              BIGINT NOT NULL DEFAULT 0,
  connected      BIGINT NOT NULL DEFAULT 0,
  first_dials    BIGINT NOT NULL DEFAULT 0,
  human_connects BIGINT NOT NULL DEFAULT 0,
  CONSTRAINT ck_agency_insights_carried_facet CHECK (facet IN
    ('outcome', 'caller_id', 'local_hour', 'no_outcome', 'override', 'carrier_error')),
  CONSTRAINT ck_agency_insights_carried_facets_bucket CHECK (bucket_start = agency_insights_bucket(bucket_start))
);

CREATE UNIQUE INDEX uq_agency_insights_carried_facets
  ON agency_insights_carried_facets (campaign_id, bucket_start, facet, key, agent_user_id) NULLS NOT DISTINCT;

COMMENT ON TABLE agency_insights_carried_agents IS
  'Insights rollup: per agent, the measures of attempts the retention purge or an erasure deleted (SEC107, 0121), added to what a rebuild counts from the attempts left. No customer data.';
COMMENT ON TABLE agency_insights_carried_codes IS
  'Insights rollup: per agent and disposition code, the conversations and dials of attempts the retention purge or an erasure deleted (SEC107, 0121).';
COMMENT ON TABLE agency_insights_carried_facets IS
  'Insights rollup: the facet counts of attempts the retention purge or an erasure deleted (SEC107, 0121).';

-- Down Migration

SET LOCAL lock_timeout = '10s';

DROP TABLE IF EXISTS agency_insights_carried_facets;
DROP TABLE IF EXISTS agency_insights_carried_codes;
DROP TABLE IF EXISTS agency_insights_carried_agents;
