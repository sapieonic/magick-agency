-- 0090_call_style.sql — talking style coaching: what became of each call for talking style, and its
-- reading (docs/talking-style.md §4, §10.2, TS13, TS18, TS22–TS27, D7–D9; wire shape `AgencyCallStyle`,
-- packages/contracts/src/api/agency/coaching.ts). 0089 is applied and is not edited.
--
-- ── agency_call_style ───────────────────────────────────────────────────────────────────────────
-- One row per dialler or soft-phone conversation the talking style sample considered, keyed by its
-- leg (`call_id`, the `agency_calls` / webrtc_calls id). Numbers and pointers to transcript lines,
-- NEVER text (TS26): the excerpts are read from the transcript while it is kept.
--
--  - Keys: `call_id` is the primary key, correlation only with NO foreign key, as the call tables
--    keep theirs (`agency_calls.campaign_id`, `agency_manual_calls.campaign_id`): the retention purge
--    and the erasure path delete the row with its call (TS26, §10.8), and nothing else does. For the
--    same reason `tenant_id`, `account_id`, `campaign_id` and `agent_user_id` carry no FK. A call with
--    no campaign is outside the feature and gets no row (`campaign_id` NOT NULL).
--  - `call_kind`: `campaign` (a dialler attempt: `attempt_id` and its `attempt_number`, which the
--    verdict's call-mix bands read) or `manual` (the soft phone: neither). Never inbound (D7);
--    `ck_agency_call_style_kind` and `ck_agency_call_style_attempt` hold both.
--  - `call_started_at`, `talk_seconds`: the call's, copied so the reads need not join the call
--    tables for the window and the length bands.
--  - `status` (TS25, TS27, §4.1): `queued` (taken into the sample at enqueue: counted against the
--    daily cap from that moment, before the analysis runs), then `scored`, `no_speakers` (diarisation
--    failed or one side never spoke) or `failed` (the style part failed validation; the analysis
--    itself completed); or, decided at enqueue and never read, `too_short` (under 30 s of talk),
--    `capped` (past the tenant's allowance) and `not_sampled` (outside its sample). The non-scored
--    rows are what lets coverage tell "not read" from "not yet". `ck_agency_call_style_status`.
--  - `rubric_version`, `measure_version` (TS34): never mixed by a read. 1 or more.
--  - Measured (`measureTalk`, TS23): `timing_ok`, `agent_talk_seconds`, `customer_talk_seconds`,
--    `agent_words`, `customer_words`, `longest_stretch_seconds`, `longest_stretch_at` (seconds from
--    the recording's start), `long_pauses`. Timing figures NULL when `timing_ok` is false.
--  - Read by the model against the rubric: `greeted`, `gave_name`, `gave_company`, `gave_reason`,
--    `right_party` (1 yes, 0 no, NULL not applicable), `open_questions`, `closed_questions`,
--    `open_question_early`, `acknowledged`, `hardship`, `empathy_shown` (only with a hardship),
--    `objections_raised`, `objections_answered` (never more than raised), `language_match`,
--    `commitment_asked`, `next_step_confirmed`. NULL: not applicable, not read, or a facet whose
--    moment was dropped (TS18). No conduct flag (D9).
--  - `mood_shift`: the customer's last third of turns' mean sentiment minus the first third's, on
--    the analysis's −1 to 1 scale, so −2 to 2.
--  - `moments`: a JSONB array of at most 16 `{ facet, kind, turn_index, start_seconds }` objects, the
--    lines the model cited, validated against the transcript before they are written (TS18). Empty
--    on every row that is not `scored`.
--  - `prompt_tokens`, `completion_tokens`: the analysis request's, for the cost metrics (§10.4).
--  - `created_at`: when the row was first written (the enqueue's decision): the daily cap counts the
--    calls TAKEN today by it. `scored_at`: when the reading was written (NULL until then). Required
--    on a `scored` row with its measured figures (`ck_agency_call_style_scored`).
--
-- Indexes (§10.5): `idx_agency_call_style_campaign_scored` (tenant_id, campaign_id, call_started_at)
-- WHERE status = 'scored', the read's aggregate over a campaign's window; its complement
-- `idx_agency_call_style_campaign_unscored` (the same columns, every other status), for the
-- campaign's coverage counts without walking the scored rows (a low cap makes most rows `capped`);
-- `idx_agency_call_style_agent` (tenant_id, agent_user_id, call_started_at), an agent's coverage, the
-- evidence calls and a plan's weekly figures; `idx_agency_call_style_taken` (tenant_id, created_at)
-- WHERE the call was taken (`queued`, `scored`, `no_speakers`, `failed`), the daily cap's count;
-- `idx_agency_call_style_started` (call_started_at), the retention purge's cutoff across every tenant
-- (`call_started_at < cutoff`, in batches), so each batch reads only the rows past the window.
--
-- ── Locking ─────────────────────────────────────────────────────────────────────────────────────
-- A new, empty table with no foreign key: no lock on any table the server writes. The lock timeout
-- is set all the same, as in every migration (db-hygiene.md §6).
--
-- ── Down ────────────────────────────────────────────────────────────────────────────────────────
-- Drops the table: every talking style reading is lost (the transcripts and analyses are not).
-- 0092 hangs off it, so it is rolled back first. The server code that writes it must be rolled back
-- with it.

-- Up Migration

SET LOCAL lock_timeout = '10s';

CREATE TABLE agency_call_style (
  call_id                   UUID PRIMARY KEY,
  tenant_id                 UUID NOT NULL,
  account_id                UUID NOT NULL,
  campaign_id               UUID NOT NULL,
  agent_user_id             UUID NOT NULL,
  call_kind                 VARCHAR(16) NOT NULL,
  attempt_id                UUID,
  attempt_number            INTEGER,
  call_started_at           TIMESTAMPTZ NOT NULL,
  talk_seconds              INTEGER NOT NULL,
  status                    VARCHAR(16) NOT NULL,
  rubric_version            SMALLINT NOT NULL,
  measure_version           SMALLINT NOT NULL,
  timing_ok                 BOOLEAN,
  detected_language         TEXT,
  -- measured (measureTalk)
  agent_talk_seconds        REAL,
  customer_talk_seconds     REAL,
  agent_words               INTEGER,
  customer_words            INTEGER,
  longest_stretch_seconds   REAL,
  longest_stretch_at        REAL,
  long_pauses               SMALLINT,
  -- read by the model
  greeted                   BOOLEAN,
  gave_name                 BOOLEAN,
  gave_company              BOOLEAN,
  gave_reason               BOOLEAN,
  right_party               SMALLINT,
  open_questions            SMALLINT,
  closed_questions          SMALLINT,
  open_question_early       BOOLEAN,
  acknowledged              BOOLEAN,
  hardship                  BOOLEAN,
  empathy_shown             BOOLEAN,
  objections_raised         SMALLINT,
  objections_answered       SMALLINT,
  language_match            BOOLEAN,
  commitment_asked          BOOLEAN,
  next_step_confirmed       BOOLEAN,
  -- derived from the stored analysis
  mood_shift                REAL,
  moments                   JSONB NOT NULL DEFAULT '[]'::jsonb,
  prompt_tokens             INTEGER,
  completion_tokens         INTEGER,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  scored_at                 TIMESTAMPTZ,
  CONSTRAINT ck_agency_call_style_kind CHECK (call_kind IN ('campaign', 'manual')),
  -- A dialler call names its attempt and the attempt's number (1 is a first dial); a soft-phone call neither.
  CONSTRAINT ck_agency_call_style_attempt CHECK (
    CASE call_kind
      WHEN 'campaign' THEN attempt_id IS NOT NULL AND attempt_number IS NOT NULL AND attempt_number >= 1
      ELSE attempt_id IS NULL AND attempt_number IS NULL
    END
  ),
  CONSTRAINT ck_agency_call_style_status CHECK (
    status IN ('queued', 'scored', 'no_speakers', 'too_short', 'capped', 'not_sampled', 'failed')
  ),
  CONSTRAINT ck_agency_call_style_versions CHECK (rubric_version >= 1 AND measure_version >= 1),
  CONSTRAINT ck_agency_call_style_talk_seconds CHECK (talk_seconds >= 0),
  CONSTRAINT ck_agency_call_style_scored CHECK (
    status <> 'scored'
    OR (timing_ok IS NOT NULL AND agent_words IS NOT NULL AND customer_words IS NOT NULL AND scored_at IS NOT NULL)
  ),
  CONSTRAINT ck_agency_call_style_measured CHECK (
    coalesce(agent_talk_seconds, 0) >= 0 AND coalesce(customer_talk_seconds, 0) >= 0
    AND coalesce(agent_words, 0) >= 0 AND coalesce(customer_words, 0) >= 0
    AND coalesce(longest_stretch_seconds, 0) >= 0 AND coalesce(longest_stretch_at, 0) >= 0
    AND coalesce(long_pauses, 0) >= 0
  ),
  CONSTRAINT ck_agency_call_style_right_party CHECK (right_party IS NULL OR right_party IN (0, 1)),
  CONSTRAINT ck_agency_call_style_counts CHECK (
    coalesce(open_questions, 0) >= 0 AND coalesce(closed_questions, 0) >= 0
    AND coalesce(objections_raised, 0) >= 0 AND coalesce(objections_answered, 0) >= 0
  ),
  CONSTRAINT ck_agency_call_style_objections CHECK (
    objections_answered IS NULL OR (objections_raised IS NOT NULL AND objections_answered <= objections_raised)
  ),
  -- Empathy is read only when the customer mentioned a hardship.
  CONSTRAINT ck_agency_call_style_empathy CHECK (empathy_shown IS NULL OR hardship IS TRUE),
  CONSTRAINT ck_agency_call_style_mood CHECK (mood_shift IS NULL OR mood_shift BETWEEN -2 AND 2),
  -- STYLE_MOMENTS_MAX (16) objects; none but on a scored row. A CASE, not AND: Postgres does not
  -- promise to evaluate AND left to right, and jsonb_array_length raises on a non-array.
  CONSTRAINT ck_agency_call_style_moments CHECK (
    CASE WHEN jsonb_typeof(moments) = 'array'
      THEN jsonb_array_length(moments) <= 16
           AND NOT jsonb_path_exists(moments, 'strict $[*] ? (@.type() != "object")')
           AND (status = 'scored' OR jsonb_array_length(moments) = 0)
      ELSE false
    END
  ),
  CONSTRAINT ck_agency_call_style_tokens CHECK (coalesce(prompt_tokens, 0) >= 0 AND coalesce(completion_tokens, 0) >= 0),
  CONSTRAINT ck_agency_call_style_language CHECK (detected_language IS NULL OR char_length(detected_language) BETWEEN 1 AND 32)
);

-- The read's aggregate over a campaign's window: scored calls only (§10.5).
CREATE INDEX idx_agency_call_style_campaign_scored
  ON agency_call_style (tenant_id, campaign_id, call_started_at)
  WHERE status = 'scored';

-- Its complement: a campaign's coverage counts (capped, not sampled, too short, ...).
CREATE INDEX idx_agency_call_style_campaign_unscored
  ON agency_call_style (tenant_id, campaign_id, call_started_at)
  WHERE status <> 'scored';

-- An agent's calls: coverage, evidence calls, a plan's weekly figures.
CREATE INDEX idx_agency_call_style_agent
  ON agency_call_style (tenant_id, agent_user_id, call_started_at);

-- The daily cap: calls TAKEN by the tenant since local midnight (TS25).
CREATE INDEX idx_agency_call_style_taken
  ON agency_call_style (tenant_id, created_at)
  WHERE status IN ('queued', 'scored', 'no_speakers', 'failed');

-- The retention purge: every tenant's rows past the row window, oldest first, a batch at a time.
CREATE INDEX idx_agency_call_style_started
  ON agency_call_style (call_started_at);

COMMENT ON TABLE agency_call_style IS
  'Talking style coaching: what became of each dialler or soft-phone call for talking style, and its reading (numbers and cited line numbers, never text). Deleted with its call (docs/talking-style.md §10.2, TS26).';
COMMENT ON COLUMN agency_call_style.call_id IS
  'The call leg (agency_calls id). Correlation only, no FK, as the call tables keep theirs.';
COMMENT ON COLUMN agency_call_style.status IS
  'queued (taken, counted against the daily cap) → scored | no_speakers | failed; or too_short | capped | not_sampled, decided at enqueue and never read.';
COMMENT ON COLUMN agency_call_style.right_party IS
  '1 the agent confirmed who they were speaking to before any account detail, 0 they did not, NULL not applicable.';
COMMENT ON COLUMN agency_call_style.moments IS
  'JSONB array of at most 16 { facet, kind, turn_index, start_seconds }: the transcript lines the model cited, validated before they were written (TS18). Never text.';
COMMENT ON COLUMN agency_call_style.created_at IS
  'When the enqueue decided the call: the daily cap counts the calls taken today by it.';

-- Down Migration

SET LOCAL lock_timeout = '10s';

DROP TABLE IF EXISTS agency_call_style;
