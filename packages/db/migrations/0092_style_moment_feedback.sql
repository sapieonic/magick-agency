-- 0092_style_moment_feedback.sql — talking style coaching: "Not right?", a supervisor saying a reading
-- is wrong (docs/talking-style.md §8.6, §10.2, TS24; wire shape `AgencyStyleMomentFeedbackRequest`,
-- packages/contracts/src/api/agency/coaching.ts), and the demotions it leads to.
--
-- ── agency_style_moment_feedback ────────────────────────────────────────────────────────────────
-- One row per call, facet and supervisor: the latest of their answers (`uq_agency_style_moment_feedback`;
-- a second answer replaces the first, an upsert). Read per tenant and rubric version to demote a
-- facet that supervisors often mark wrong (TS24).
--
--  - `call_id`: FK to agency_call_style ON DELETE CASCADE: feedback is only ever on a call that was
--    read, and goes when its reading goes (the retention purge and the erasure path delete the style
--    row with its call, §10.8). The unique index leads with it, so the cascade has its index.
--  - `facet`: a facet the model reads and cites (`TALKING_STYLE_MODEL_FACET_KEYS`);
--    `turn_index`: the line the moment cited, 0 or more; `verdict`: `looks_right` (agrees with the
--    reading) or a "Not right?": `did_happen`, `did_not_happen` or `wrong_line`. The disagreement rate
--    of TS24 is the three "Not right?" answers over all four.
--  - `rubric_version`: the checklist the reading came from; demotion lasts until it changes (TS24).
--  - `tenant_id` (FK to tenants ON DELETE CASCADE), `account_id`, `created_by` (no FK, as the
--    agency tables' actor columns). `created_at`: when the answer was last given.
--
-- Indexes: the unique index above; `idx_agency_style_moment_feedback_tenant` (tenant_id,
-- rubric_version, facet), the demotion count.
--
-- ── agency_style_facet_demotions ────────────────────────────────────────────────────────────────
-- A facet demoted to "shown only" for a tenant and checklist version (TS24), recorded when its
-- "Not right?" answers first pass the threshold (more than 20% of at least 30). Sticky: the answers
-- go with their readings (the retention purge, an erasure), but the demotion stays until the
-- checklist version changes (a new version is a new key). One row per (tenant_id, rubric_version,
-- facet), the primary key; `demoted_at` when it was recorded. FK to tenants ON DELETE CASCADE.
-- Amended in place with 0090 and 0091 (none has left this branch).
--
-- ── Locking ─────────────────────────────────────────────────────────────────────────────────────
-- A new, empty table. Its FKs take SHARE ROW EXCLUSIVE on agency_call_style and tenants until commit:
-- a short transaction, so `SET LOCAL lock_timeout = '10s'` first (db-hygiene.md).
--
-- ── Down ────────────────────────────────────────────────────────────────────────────────────────
-- Drops both tables: every answer and every demotion is lost. The server code that writes them must
-- be rolled back with them.

-- Up Migration

SET LOCAL lock_timeout = '10s';

CREATE TABLE agency_style_moment_feedback (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  account_id      UUID NOT NULL,
  call_id         UUID NOT NULL REFERENCES agency_call_style(call_id) ON DELETE CASCADE,
  facet           VARCHAR(32) NOT NULL,
  turn_index      INTEGER NOT NULL,
  verdict         VARCHAR(16) NOT NULL,
  rubric_version  SMALLINT NOT NULL,
  created_by      UUID NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ck_agency_style_moment_feedback_facet CHECK (facet IN (
    'opening_complete', 'right_party', 'open_question_early', 'acknowledged', 'empathy_shown',
    'objections_answered', 'language_match', 'commitment_asked', 'next_step_confirmed'
  )),
  CONSTRAINT ck_agency_style_moment_feedback_turn CHECK (turn_index >= 0),
  CONSTRAINT ck_agency_style_moment_feedback_verdict CHECK (verdict IN ('looks_right', 'did_happen', 'did_not_happen', 'wrong_line')),
  CONSTRAINT ck_agency_style_moment_feedback_version CHECK (rubric_version >= 1)
);

-- One answer per call, facet and supervisor; leads with call_id for the cascade.
CREATE UNIQUE INDEX uq_agency_style_moment_feedback
  ON agency_style_moment_feedback (call_id, facet, created_by);

-- The demotion count: a tenant's answers per checklist version and facet (TS24).
CREATE INDEX idx_agency_style_moment_feedback_tenant
  ON agency_style_moment_feedback (tenant_id, rubric_version, facet);

COMMENT ON TABLE agency_style_moment_feedback IS
  'Talking style coaching: a supervisor''s "Not right?" on a call''s cited moment, one per call, facet and supervisor (docs/talking-style.md TS24).';

CREATE TABLE agency_style_facet_demotions (
  tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  rubric_version  SMALLINT NOT NULL,
  facet           VARCHAR(32) NOT NULL,
  demoted_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT pk_agency_style_facet_demotions PRIMARY KEY (tenant_id, rubric_version, facet),
  CONSTRAINT ck_agency_style_facet_demotions_facet CHECK (facet IN (
    'opening_complete', 'right_party', 'open_question_early', 'acknowledged', 'empathy_shown',
    'objections_answered', 'language_match', 'commitment_asked', 'next_step_confirmed'
  )),
  CONSTRAINT ck_agency_style_facet_demotions_version CHECK (rubric_version >= 1)
);

COMMENT ON TABLE agency_style_facet_demotions IS
  'Talking style coaching: a facet demoted to shown only for a tenant and checklist version once its "Not right?" answers passed the threshold (TS24). Lasts until the checklist version changes, whatever becomes of the answers.';

-- Down Migration

SET LOCAL lock_timeout = '10s';

DROP TABLE IF EXISTS agency_style_facet_demotions;
DROP TABLE IF EXISTS agency_style_moment_feedback;
