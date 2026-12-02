-- 0091_coaching_plans.sql — talking style coaching: coaching plans (docs/talking-style.md §8.7, §8.8,
-- §10.2, TS28, D1, D11, D14; wire shape `AgencyCoachingPlan`, packages/contracts/src/api/agency/
-- coaching.ts). 0090 is applied with it and is not edited.
--
-- ── agency_coaching_plans ───────────────────────────────────────────────────────────────────────
-- One row per plan: one to three focus facets for one agent on one campaign, with the figures at the
-- start, what was on screen when it was made, a review date and a note. Supervisors only in this
-- release (D1): no `shared_at`, no `acknowledged_at`; the agent's view adds them in a migration of
-- its own.
--
--  - `campaign_id`: FK to agency_campaigns ON DELETE CASCADE, the house rule for a campaign's
--    satellite rows (0064, 0080). No code path deletes a campaign; the cascade states what one would mean.
--  - `tenant_id`: FK to tenants ON DELETE CASCADE. `account_id`, `agent_user_id`, `created_by`: no
--    FK, as the agency tables' actor columns (the row outlives the user, whose name then resolves to null).
--  - `status`: `active` until a review completes it or it is cancelled (`completed`, `cancelled`).
--    `closed_at` is set exactly when it is not active (`ck_agency_coaching_plans_closed`).
--    One ACTIVE plan per agent and campaign (D11): `uq_agency_coaching_plans_active`, so two
--    supervisors saving at once get one plan and one `409 coaching_plan_exists`.
--  - `focus_facets`: 1 to 3 distinct JUDGED facet keys (the contract's `TALKING_STYLE_FACETS`,
--    kind judged), in the supervisor's order. A new judged facet needs a migration to be planned on,
--    as it needs one to be stored (0090's columns).
--  - `aims` (JSONB array of at most 3 `{ facet, target }`), `baseline` (an object: the window, each
--    facet's figure and counts, the result, the rubric version), `shown` (an object: the verdict,
--    findings and pointers on screen when it was made, codes and numbers only, CP4), `evidence`
--    (JSONB array of at most 12 `{ call_id, call_kind, facet, turn_index, start_seconds, kind }`, the
--    calls to go through together; no text). The server writes `baseline` and `shown` from its own
--    read; the CHECKs hold the outer shapes only.
--  - `note`, `review_note`: trimmed, 1 to 500 characters, or NULL (`STYLE_PLAN_NOTE_MAX`).
--  - `review_on`: the local date of the review (default 14 days on, the server's). `reviewed_at`:
--    the last review. `updated_at`: no trigger; the repository's UPDATEs set it.
--  - Retention (D14): the purge deletes a plan `AGENCY_RETENTION_DAYS` after `closed_at`, or after
--    `review_on` when never closed. A small table (a few plans per agent); no purge index.
--
-- Indexes: the partial unique index above (also the read of an agent's active plan on a campaign);
-- `idx_agency_coaching_plans_account` (tenant_id, account_id, created_at DESC), the Plans list;
-- `idx_agency_coaching_plans_agent` (tenant_id, agent_user_id, created_at DESC), the list filtered by
-- agent; `idx_agency_coaching_plans_campaign` (campaign_id), the list filtered by campaign and the
-- campaign FK's cascade.
--
-- ── Locking ─────────────────────────────────────────────────────────────────────────────────────
-- A new, empty table. Its FKs take SHARE ROW EXCLUSIVE on agency_campaigns and tenants (which the
-- live server writes) until commit: a short transaction, so `SET LOCAL lock_timeout = '10s'` first
-- (db-hygiene.md).
--
-- ── Down ────────────────────────────────────────────────────────────────────────────────────────
-- Drops the table: every plan is lost. The server code that reads it must be rolled back with it.

-- Up Migration

SET LOCAL lock_timeout = '10s';

CREATE TABLE agency_coaching_plans (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  account_id      UUID NOT NULL,
  campaign_id     UUID NOT NULL REFERENCES agency_campaigns(id) ON DELETE CASCADE,
  agent_user_id   UUID NOT NULL,
  created_by      UUID NOT NULL,
  status          VARCHAR(16) NOT NULL DEFAULT 'active',
  focus_facets    TEXT[] NOT NULL,
  aims            JSONB NOT NULL DEFAULT '[]'::jsonb,
  baseline        JSONB NOT NULL,
  shown           JSONB NOT NULL,
  note            TEXT,
  evidence        JSONB NOT NULL DEFAULT '[]'::jsonb,
  review_on       DATE NOT NULL,
  review_note     TEXT,
  reviewed_at     TIMESTAMPTZ,
  closed_at       TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ck_agency_coaching_plans_status CHECK (status IN ('active', 'completed', 'cancelled')),
  CONSTRAINT ck_agency_coaching_plans_closed CHECK ((status = 'active') = (closed_at IS NULL)),
  -- STYLE_PLAN_FOCUS_MAX (3) distinct judged facets, a plain one-dimensional list with no NULL.
  CONSTRAINT ck_agency_coaching_plans_focus CHECK (
    cardinality(focus_facets) BETWEEN 1 AND 3
    AND array_ndims(focus_facets) = 1
    AND array_lower(focus_facets, 1) = 1
    AND array_position(focus_facets, NULL) IS NULL
    AND focus_facets <@ ARRAY[
      'opening_complete', 'right_party', 'talk_share', 'longest_stretch', 'open_question_early',
      'acknowledged', 'empathy_shown', 'objections_answered', 'language_match', 'commitment_asked',
      'next_step_confirmed'
    ]::text[]
    AND (cardinality(focus_facets) < 2 OR focus_facets[1] <> focus_facets[2])
    AND (cardinality(focus_facets) < 3 OR (focus_facets[1] <> focus_facets[3] AND focus_facets[2] <> focus_facets[3]))
  ),
  -- A CASE, not AND: jsonb_array_length raises on a non-array.
  CONSTRAINT ck_agency_coaching_plans_aims CHECK (
    CASE WHEN jsonb_typeof(aims) = 'array'
      THEN jsonb_array_length(aims) <= 3 AND NOT jsonb_path_exists(aims, 'strict $[*] ? (@.type() != "object")')
      ELSE false
    END
  ),
  CONSTRAINT ck_agency_coaching_plans_baseline CHECK (jsonb_typeof(baseline) = 'object'),
  CONSTRAINT ck_agency_coaching_plans_shown CHECK (jsonb_typeof(shown) = 'object'),
  CONSTRAINT ck_agency_coaching_plans_evidence CHECK (
    CASE WHEN jsonb_typeof(evidence) = 'array'
      THEN jsonb_array_length(evidence) <= 12 AND NOT jsonb_path_exists(evidence, 'strict $[*] ? (@.type() != "object")')
      ELSE false
    END
  ),
  CONSTRAINT ck_agency_coaching_plans_note CHECK (
    note IS NULL OR (note = btrim(note) AND char_length(note) BETWEEN 1 AND 500)
  ),
  CONSTRAINT ck_agency_coaching_plans_review_note CHECK (
    review_note IS NULL OR (review_note = btrim(review_note) AND char_length(review_note) BETWEEN 1 AND 500)
  )
);

-- One active plan per agent and campaign (D11, TS28).
CREATE UNIQUE INDEX uq_agency_coaching_plans_active
  ON agency_coaching_plans (tenant_id, campaign_id, agent_user_id)
  WHERE status = 'active';

-- The Plans list, newest first.
CREATE INDEX idx_agency_coaching_plans_account
  ON agency_coaching_plans (tenant_id, account_id, created_at DESC);

-- The list filtered by agent.
CREATE INDEX idx_agency_coaching_plans_agent
  ON agency_coaching_plans (tenant_id, agent_user_id, created_at DESC);

-- The list filtered by campaign, and the campaign FK's cascade.
CREATE INDEX idx_agency_coaching_plans_campaign
  ON agency_coaching_plans (campaign_id);

COMMENT ON TABLE agency_coaching_plans IS
  'Talking style coaching plans: one to three focus facets for one agent on one campaign, with the figures at the start and what was shown (docs/talking-style.md TS28). Supervisors only (D1).';
COMMENT ON COLUMN agency_coaching_plans.focus_facets IS
  '1 to 3 distinct judged facet keys (TALKING_STYLE_FACETS, packages/contracts/src/api/agency/coaching.ts).';
COMMENT ON COLUMN agency_coaching_plans.shown IS
  'What was on screen when the plan was made: verdict, findings and pointers as codes and numbers (CP4). Written by the server.';

-- Down Migration

SET LOCAL lock_timeout = '10s';

DROP TABLE IF EXISTS agency_coaching_plans;
